import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { errorMessage, type StashIdentity, type WorktreeGuard } from '../../core/domain/models';
import type { GitAdapter } from './index';

const UPDATE_INDEX = 'update-index';
const NAMES_ONLY = '--name-only';
const IGNORE_RENAMES = '--no-renames';

type RestoreGit = Pick<GitAdapter, 'runGit' | 'uniqueEntry' | 'parents' | 'treeEntry' | 'parseNameStatus'> & {
  changedPaths(root: string, from: string, to: string): Promise<Set<string>>;
};

/**
 * Restore both stash layers inside the caller's mutation queue. Never remove a stash.
 *
 * @param git Git operations bound to the current adapter and executable.
 * @returns A guarded restore operation that cleans up private indexes before returning.
 */
export function createLayerRestore(git: RestoreGit) {
  const { runGit, uniqueEntry, parents, treeEntry, changedPaths, parseNameStatus } = git;

  return restoreLayers;

  /** Inspect both saved layers inside the worktree queue, independently of the visible tree. */
  async function restoreLayers(root: string, stash: StashIdentity, guard?: WorktreeGuard): Promise<string> {
    const { sha } = await uniqueEntry(root, stash);
    const [base, index, untracked] = await parents(root, sha);
    const head = (await runGit(root, ['rev-parse', '--verify', 'HEAD'])).trim();
    const [staged, working, extra, conflicts] = await Promise.all([
      changedPaths(root, base, index),
      changedPaths(root, index, sha),
      untracked ? runGit(root, ['ls-tree', '-rz', NAMES_ONLY, untracked]) : '',
      runGit(root, ['ls-files', '-u', '-z'])
    ]);

    if (conflicts) {
      throw new Error('Resolve existing conflicts before applying a stash.');
    }

    const untrackedPaths = extra.split('\0').filter(Boolean);
    const paths = new Set([...staged, ...working, ...untrackedPaths]);

    const diverged = new Set<string>();
    if (head !== base) {
      const changes = await runGit(root, ['diff', '--name-status', '-z', '-M', base, head]);
      for (const file of parseNameStatus(changes)) {
        diverged.add(file.path);
        if (file.oldPath && paths.has(file.oldPath)) {
          diverged.add(file.oldPath);
          paths.add(file.path);
        }
      }
    }

    const duplicates = untrackedPaths.filter(name => staged.has(name));
    const revision = duplicates.length
      ? await combineReplacements(root, sha, [base, index, untracked], duplicates)
      : sha;
    const local = await cachedPaths(root, head);
    rejectOverlap(paths, local);
    const output = local.length
      ? await applyBesideLocalIndex(root, revision, head, paths, guard)
      : await applyToIndex(root, revision, paths, guard);

    // A changed upstream file may legitimately contain a merge. Unchanged paths
    // must match the saved index exactly, even across an unrelated branch edit.
    if (staged.size) {
      const remaining = await cachedPaths(root, index);
      if (remaining.some(name => staged.has(name) && !diverged.has(name))) {
        throw new Error('Staging did not match the saved version. The stash was kept. Inspect your files before retrying.');
      }
    }

    return output;
  }

  /**
   * A staged deletion can put the same replacement in the final and untracked trees.
   * Git refuses to check it out twice. Use an unreferenced commit with one copy and
   * keep the original stash identity for verification and drop.
   */
  async function combineReplacements(root: string, sha: string, refs: string[], names: string[]) {
    const [base, index, untracked] = refs;
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashtag-replacement-'));
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };

    try {
      await runGit(root, ['read-tree', sha], { env });
      for (const name of names) {
        const saved = await treeEntry(root, untracked, name);
        const final = await treeEntry(root, sha, name);
        const deleted = !await treeEntry(root, index, name);
        const matches = !final || (final.sha === saved?.sha && final.mode === saved?.mode);
        if (!deleted || !matches || saved?.type !== 'blob') {
          throw new Error('Ambiguous untracked replacement. Inspect the saved versions before applying.');
        }
        await runGit(root, [UPDATE_INDEX, '--add', '--cacheinfo', `${saved.mode},${saved.sha},${name}`], { env });
      }

      const tree = await indexTree(root, env);
      await runGit(root, ['read-tree', untracked], { env });
      await runGit(root, [UPDATE_INDEX, '--force-remove', '-z', '--stdin'], {
        env, input: names.join('\0') + '\0'
      });
      const extra = await indexTree(root, env);
      const parent = (await runGit(root, ['commit-tree', extra, '-m', 'Remaining untracked files'])).trim();

      return (await runGit(root, [
        'commit-tree', tree, '-p', base, '-p', index, '-p', parent, '-m', 'Apply staged deletion'
      ])).trim();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  async function cachedPaths(root: string, ref: string) {
    const names = await runGit(root, ['diff', '--cached', NAMES_ONLY, IGNORE_RENAMES, '-z', ref]);
    return names.split('\0').filter(Boolean);
  }

  async function applyToIndex(root: string, sha: string, paths: Set<string>, guard?: WorktreeGuard) {
    guard?.([...paths]);
    try {
      return await runGit(root, ['stash', 'apply', '--index', sha]);
    } catch (error) {
      throw applyFailure(error);
    }
  }

  /** Git may reset unrelated staged files during --index. Isolate it, then import only its index delta. */
  async function applyBesideLocalIndex(
    root: string, sha: string, head: string, paths: Set<string>, guard?: WorktreeGuard
  ) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashtag-index-'));
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };

    try {
      await runGit(root, ['read-tree', head], { env });
      const before = await indexTree(root);
      rejectOverlap(paths, [...await changedPaths(root, head, before)]);
      guard?.([...paths]);

      try {
        const output = await runGit(root, ['stash', 'apply', '--index', sha], { env });
        const restored = await indexTree(root, env);
        const changed = await changedPaths(root, head, restored);

        if ([...changed].some(name => !paths.has(name))) {
          throw new Error('Unexpected restored paths. Inspect the working files.');
        }
        if (await indexTree(root) !== before) {
          throw new Error('Staging changed during application. Inspect the working files.');
        }
        if (changed.size) {
          const input = await runGit(root, [
            'diff', '--binary', '--full-index', IGNORE_RENAMES, '--no-ext-diff', '--no-textconv',
            '--src-prefix=a/', '--dst-prefix=b/', head, restored
          ], { binary: true });
          await runGit(root, ['apply', '--cached', '--whitespace=nowarn'], { input });
        }

        return output;
      } catch (error) {
        try {
          await importConflicts(root, env, before, paths);
        } catch (failure) {
          throw applyFailure(failure);
        }
        throw applyFailure(error);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  /** Preserve Git's conflict stages without importing unrelated entries from the temporary index. */
  async function importConflicts(
    root: string, env: NodeJS.ProcessEnv, before: string, paths: Set<string>
  ) {
    const conflicts = await runGit(root, ['ls-files', '-u', '-z'], { env });
    if (!conflicts) {
      return;
    }

    const entries = conflicts.split('\0').filter(Boolean);
    const names = new Set(entries.map(line => line.slice(line.indexOf('\t') + 1)));
    if ([...names].some(name => !paths.has(name)) || await indexTree(root) !== before) {
      throw new Error('Could not safely record conflicts. Inspect the working files and staging.');
    }

    const zero = '0'.repeat(before.length);
    const remove = [...names].map(name => `0 ${zero}\t${name}\0`).join('');
    await runGit(root, [UPDATE_INDEX, '-z', '--index-info'], { input: remove + conflicts });
  }

  async function indexTree(root: string, env?: NodeJS.ProcessEnv) {
    return (await runGit(root, ['write-tree'], { env })).trim();
  }

  function applyFailure(error: unknown) {
    return new Error(
      `Apply did not finish cleanly; the stash was kept. Check working files and staging before retrying. ${errorMessage(error)}`
    );
  }

  /** Check aliases and file/directory collisions without comparing every pair of paths. */
  function rejectOverlap(paths: Set<string>, local: string[]) {
    if (!local.length) {
      return;
    }

    const keys = new Set([...paths].map(name => name.normalize().toLowerCase()));
    const directories = new Set([...keys].flatMap(ancestors));
    for (const name of local) {
      const key = name.normalize().toLowerCase();
      if (keys.has(key) || directories.has(key) || ancestors(key).some(parent => keys.has(parent))) {
        throw new Error(`Already staged: ${name}. Commit or unstage overlapping changes before retrying.`);
      }
    }
  }

  function ancestors(name: string) {
    const result = [];
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
      result.push(name.slice(0, i));
    }
    return result;
  }
}
