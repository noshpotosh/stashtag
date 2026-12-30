import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { isAbandoned, localOwner } from '../storage/ownedLock';

const TEMP_PREFIX = 'stashtag-merge-';
const RESULT_PREFIXES = [TEMP_PREFIX, 'git-stashes-'];
const MARKER = '.transfer.json';
const NOTIFIED = '.transfer-notified';

/**
 * Create an owned temporary merge directory.
 *
 * @returns The directory path.
 */
export function createMergeDirectory() {
  return fs.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX));
}

/**
 * Record the repository, owner, and result filenames before editors can modify them.
 *
 * @param dir Temporary merge directory.
 * @param common Canonical Git directory shared by worktrees.
 * @param results Paths to text conflict results.
 * @returns Completion of the marker write.
 */
export async function markTransferResults(dir: string, common: string, results: string[]) {
  await fs.writeFile(path.join(dir, MARKER), JSON.stringify({
    common, owner: localOwner(), results: results.map((file) => path.basename(file))
  }), { flag: 'wx' });
}

/**
 * Find marked text results from verified dead owners in this repository.
 *
 * @param common Canonical Git common directory.
 * @param temp Directory containing temporary merge sessions.
 * @returns Unreported result directories that can be shown to the user.
 */
export async function abandonedTransferResults(common: string, temp = os.tmpdir()) {
  const results: string[] = [];

  for (const entry of await fs.readdir(temp, { withFileTypes: true })) {
    if (!entry.isDirectory() || !RESULT_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) {
      continue;
    }

    const dir = path.join(temp, entry.name);

    if (await hasAbandonedResults(dir, common)) {
      results.push(dir);
    }
  }

  return results;
}

/**
 * Claim a notification atomically for a verified abandoned directory.
 *
 * @param dir Temporary result directory.
 * @param common Canonical Git common directory.
 * @returns A release callback if notification was claimed. Release it if the notification is never shown.
 */
export async function claimTransferNotification(dir: string, common: string) {
  if (!await hasAbandonedResults(dir, common)) {
    return undefined;
  }

  const marker = path.join(dir, NOTIFIED);

  try {
    await fs.writeFile(marker, '', { flag: 'wx' });

    return () => fs.rm(marker, { force: true });
  } catch (error) {
    if (['EEXIST', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return undefined;
    }

    throw error;
  }
}

async function hasAbandonedResults(dir: string, common: string) {
  try {
    const file = path.join(dir, MARKER);
    const marker = await fs.lstat(file);

    if (!marker.isFile() || marker.size > 16 * 1024) {
      return false;
    }

    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    const matchesRepository = value?.common === common && isAbandoned(value.owner);

    if (!matchesRepository || !Array.isArray(value.results)) {
      return false;
    }

    const names = (await fs.readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isFile()).map((entry) => entry.name);
    const known = new Set(names);

    return !known.has(NOTIFIED) && value.results.some(
      (name: unknown) => typeof name === 'string' && /^[0-9]+-[a-f0-9-]{36}-result$/.test(name) &&
        known.has(name)
    );
  } catch (error) {
    if (error instanceof SyntaxError ||
        ['ENOENT', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return false;
    }

    throw error;
  }
}
