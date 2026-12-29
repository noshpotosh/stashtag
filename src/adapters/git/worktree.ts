import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { BigIntStats } from 'node:fs';

/**
 * Distinguish a single directory entry from two paths, including separate hard links.
 *
 * @param target Validated destination path.
 * @param source Validated original path for a rename.
 * @returns Whether the two names resolve to a single case-insensitive entry.
 */
export async function isCaseAlias(target: string, source?: string) {
  if (!source) {
    return false;
  }

  const [before, after] = await Promise.all([inspect(source), inspect(target)]);

  if (!before || !after) {
    return false;
  }

  if (before.ino !== after.ino || before.dev !== after.dev) {
    return false;
  }

  const folder = path.dirname(target);
  const names = await fs.readdir(folder);
  const oldName = path.basename(source);
  const newName = path.basename(target);
  const sameFolder = folder === path.dirname(source);
  const separateEntries = names.includes(oldName) && names.includes(newName);

  if (sameFolder && oldName !== newName && separateEntries) {
    return false;
  }

  const caseOnly = oldName !== newName && oldName.toLowerCase() === newName.toLowerCase();
  const knownSpelling = names.includes(oldName) || names.includes(newName);
  const identifiable = knownSpelling && before.ino !== 0n;

  if (!sameFolder || !caseOnly || !identifiable) {
    throw new Error('Cannot distinguish the rename paths safely. Check their spelling and retry.');
  }

  return true;
}

/**
 * Stage privately, recheck the selection, then replace a file without following symlinks.
 *
 * @param target Validated destination path.
 * @param source Original path to remove after a successful rename.
 * @param data Saved bytes or symlink target.
 * @param mode Git tree mode.
 * @param guard Revalidate both paths and any pending editor or disk changes.
 * @returns Resolves after publication and cleanup.
 */
export async function replaceFile(
  target: string, source: string | undefined, data: Buffer, mode: string,
  guard: () => Promise<void>
) {
  const folder = path.dirname(target);
  const alias = await isCaseAlias(target, source);
  const existing = await inspect(target);
  const original = source ? await inspect(source) : undefined;

  await fs.mkdir(folder, { recursive: true });
  const staging = await fs.mkdtemp(path.join(folder, '.git-stashes-'));
  const temp = path.join(staging, 'content');

  try {
    if (mode === '120000') {
      await fs.symlink(data.toString('utf8'), temp);
    } else {
      await fs.writeFile(temp, data, { flag: 'wx', mode: 0o600 });
      await fs.chmod(temp, permissions(mode, existing, original));
    }

    await guard();

    if (alias !== await isCaseAlias(target, source)) {
      throw new Error('Rename paths changed. Review the files and retry.');
    }

    if (alias && source) {
      // Change only the spelling first. An interruption here leaves the original bytes intact.
      await fs.rename(source, target);
      if (!(await fs.readdir(folder)).includes(path.basename(target))) {
        throw new Error('Could not set the requested filename. Original contents retained.');
      }
    }

    await fs.rename(temp, target);

    if (source && !alias && original) {
      await fs.rm(source, { force: true });
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

async function inspect(file: string) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

function permissions(mode: string, existing?: BigIntStats, original?: BigIntStats) {
  const executable = mode === '100755';
  const files = [existing, original].filter((stat): stat is BigIntStats => Boolean(stat?.isFile()));

  if (!files.length) {
    return (executable ? 0o755 : 0o644) & ~process.umask();
  }

  let allowed = 0o777;

  for (const stat of files) {
    const bits = Number(stat.mode);
    // Git tracks the owner execute bit. Never grant new read or write access.
    const execute = bits & 0o100 ? bits & 0o111 : (bits & 0o444) >> 2;
    allowed &= (bits & 0o666) | (executable ? execute : 0);
  }

  return allowed;
}
