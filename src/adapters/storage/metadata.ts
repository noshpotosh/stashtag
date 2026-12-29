import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { RepositoryMetadata, Stash } from '../../core/domain/models';
import type { RepositoryMetadataPort } from '../../core/ports';
import { stashMatchesTag, validateTag } from '../../core/domain/tags';

import { withOwnedLock } from './ownedLock';

/**
 * Persist repository-local tags under a cross-process lock and migrate legacy tags once.
 *
 * @param commonDirectory Resolves the Git directory shared by a repository’s worktrees.
 * @param legacy Reads workspace tags eligible for one-time migration.
 * @param lockOptions User interaction for abandoned metadata locks.
 * @returns Repository metadata operations for loading, matching, and updating tags.
 */
export function createRepositoryMetadata(
  commonDirectory: (root: string) => Promise<string>,
  legacy: () => string[],
  lockOptions: Parameters<typeof withOwnedLock>[2] = {
    confirm: async () => false,
    locked: (lock, legacy) => new Error(legacy
      ? `Stash metadata is locked. If no other window is updating tags, remove ${lock} and retry.`
      : `Stash metadata is locked. Retry when the lock is released. Lock file: ${lock}`)
  }
) {
  let activeRoot: string | undefined;
  let loadGeneration = 0;
  let data: RepositoryMetadata = empty();

  const api = {
    async load(repoRoot: string, stashes: Stash[]) {
      const generation = ++loadGeneration;
      const dir = await directory(repoRoot);
      let next = await read(dir);

      if (!next.migrated) {
        await update(repoRoot, (value) => {
          if (value.migrated) {
            return;
          }

          for (const name of legacy()) {
            if (
              !validateTag(
                name,
                value.tags.map((tag) => tag.name)
              )
            ) {
              value.tags.push({ id: randomUUID(), name: name.trim() });
            }
          }

          for (const stash of stashes) {
            value.stashes[stash.sha] = {
              tags: value.tags
                .filter((tag) => stashMatchesTag(stash, tag.name))
                .map((tag) => tag.id),
              branch: stash.branch,
              logicalId: stash.sha
            };
          }

          value.migrated = true;
        });
        next = await read(dir);
      }

      if (generation === loadGeneration) {
        activeRoot = repoRoot;
        data = next;
      }
    },
    getTags: () => data.tags.map((tag) => tag.name),
    getTagId: (name: string) => data.tags.find((tag) => tag.name === name)?.id || name,
    matches: (sha: string, name: string) =>
      Boolean(data.stashes[sha]?.tags.includes(api.getTagId(name))),
    identity: (sha: string) => data.stashes[sha]?.logicalId || sha,
    branch: (sha: string) => data.stashes[sha]?.branch,
    async setTags(names: string[]) {
      const expected = JSON.stringify(data.tags);
      await update(root(), (value) => {
        if (JSON.stringify(value.tags) !== expected) {
          throw new Error('Tags changed in another window. Refresh and retry.');
        }

        for (let i = 0; i < names.length; i++) {
          const error = validateTag(names[i], names.slice(0, i));

          if (error) {
            throw new Error(error);
          }
        }

        const ids = new Set(value.tags.map((tag) => tag.id));
        value.tags = names.map(
          (name) => value.tags.find((tag) => tag.name === name) || { id: randomUUID(), name }
        );
        const kept = new Set(value.tags.map((tag) => tag.id));

        for (const stash of Object.values(value.stashes)) {
          stash.tags = stash.tags.filter((id) => !ids.has(id) || kept.has(id));
        }
      });
    },
    async assign(repoRoot: string, sha: string, names: string[]) {
      await update(repoRoot, (value) => {
        const tags = names.map((name) => {
          const tag = value.tags.find((tag) => tag.name === name);

          if (!tag) {
            throw new Error('Tag changed. Refresh and retry.');
          }

          return tag.id;
        });
        value.stashes[sha] = {
          ...value.stashes[sha],
          logicalId: value.stashes[sha]?.logicalId || sha,
          tags: [...new Set(tags)]
        };
      });
    },
    async renameTag(oldName: string, newName: string) {
      await update(root(), (value) => {
        const tag = value.tags.find((tag) => tag.name === oldName);

        if (!tag) {
          throw new Error('Tag no longer exists.');
        }

        const error = validateTag(
          newName,
          value.tags.filter((item) => item !== tag).map((item) => item.name)
        );

        if (error) {
          throw new Error(error);
        }

        tag.name = newName.trim();
      });
    },
    async remap(repoRoot: string, oldSha: string, newSha: string, branch?: string) {
      await update(repoRoot, (value) => {
        const previous = value.stashes[oldSha];
        value.stashes[newSha] = {
          ...previous,
          tags: previous?.tags || [],
          branch: previous?.branch || branch,
          logicalId: previous?.logicalId || oldSha
        };
      });
    },
    async prune(repoRoot: string, inventory: () => Promise<Set<string> | undefined>) {
      let removed = 0;
      await update(repoRoot, async (value) => {
        const kept = await inventory();

        if (!kept) {
          return false;
        }

        for (const sha of Object.keys(value.stashes)) {
          if (!kept.has(sha)) {
            delete value.stashes[sha];
            removed++;
          }
        }

        return removed > 0;
      });

      return removed;
    },
    directory
  };

  return api satisfies RepositoryMetadataPort & { directory(root: string): Promise<string> };

  async function directory(root: string) {
    return path.join(await commonDirectory(root), 'git-stashes');
  }

  function empty(): RepositoryMetadata {
    return { version: 1, tags: [], stashes: {}, migrated: false };
  }

  async function read(dir: string): Promise<RepositoryMetadata> {
    try {
      const value = JSON.parse(await fs.readFile(path.join(dir, 'metadata.json'), 'utf8'));

      const hasStashRecords = value.stashes && typeof value.stashes === 'object';

      if (value.version !== 1 || !Array.isArray(value.tags) || !hasStashRecords) {
        throw new Error('Unsupported or damaged stash metadata. Original file was left intact.');
      }

      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return empty();
      }

      throw error;
    }
  }

  /** Lock, reread, and atomically replace metadata; release the lock and temporary file on exit. */
  async function update(
    root: string,
    edit: (value: RepositoryMetadata) => void | boolean | Promise<boolean>
  ) {
    const dir = await directory(root);

    await withOwnedLock(path.join(dir, 'metadata.lock'), async () => {
      const next = await read(dir);

      if (await edit(next) === false) {
        return;
      }

      const temp = path.join(dir, `metadata-${randomUUID()}.tmp`);

      try {
        await fs.writeFile(temp, JSON.stringify(next, null, 2), { flag: 'wx' });
        await fs.rename(temp, path.join(dir, 'metadata.json'));

        if (root === activeRoot) {
          data = next;
        }
      } finally {
        await fs.rm(temp, { force: true });
      }
    }, lockOptions);
  }

  function root() {
    if (!activeRoot) {
      throw new Error('Select a repository first.');
    }

    return activeRoot;
  }
}
