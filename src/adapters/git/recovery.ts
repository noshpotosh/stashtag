import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { RepositoryBusyError } from '../../core/domain/models';
import { withOwnedLock } from '../storage/ownedLock';
import type { GitAdapter } from './index';

const RECOVERY_PREFIX = 'refs/git-stashes/recovery/';
const JOURNAL_ID = /^[a-f0-9-]+$/;
const STATUSES = new Set(['prepared', 'published', 'complete', 'needs recovery', 'originals restored']);
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export const RECOVERY_RETENTION_DAYS = 30;
export const DAY_MS = 24 * 60 * 60 * 1000;

type RecoveryStatus = 'prepared' | 'published' | 'complete' | 'needs recovery' | 'originals restored';
type Original = { sha: string; message: string };
type Replacement = Original & { original: string };

export interface OperationJournal {
  id: string;
  description: string;
  status: RecoveryStatus;
  originals: Original[];
  replacements: Replacement[];
  dropped: string[];
  completedAt?: number;
}

interface RecoveryEntry {
  journal: OperationJournal;
  revision: string;
  ageFrom: number;
}

interface RecoveryRef {
  sha: string;
  symbolic: boolean;
}

/**
 * Own cross-window coordination, journals, and Git refs shared by linked worktrees.
 *
 * @param git Git directory lookup and command execution for recovery refs.
 * @returns Operations to coordinate, inspect, prepare, and clean up recovery history.
 */
export function createRecoveryStore(git: Pick<GitAdapter, 'commonDirectory' | 'runGit'>) {
  return { exclusive, save, prepare, read, journals, inventory, remove };

  async function directory(root: string) {
    return path.join(await git.commonDirectory(root), 'git-stashes', 'operations');
  }

  /** Hold the shared lock from journal preparation through publication or restoration. */
  async function exclusive<T>(root: string, operation: () => Promise<T>) {
    const lock = path.join(await directory(root), 'recovery.lock');

    return withOwnedLock(lock, operation, {
      failFast: true,
      locked: () => new RepositoryBusyError(
        `Another operation holds the Stashtag lock for ${root}. Nothing changed.`
      )
    });
  }

  /** Replace the journal through a sibling temporary file and date new completions. */
  async function save(root: string, journal: OperationJournal) {
    const dir = await directory(root);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, journal.id + '.json');
    const temp = file + '.tmp';

    if (journal.status === 'complete') {
      journal.completedAt ??= Date.now();
    }

    await fs.writeFile(temp, JSON.stringify(journal, null, 2));
    await fs.rename(temp, file);
  }

  /** Pin original and replacement objects before saving the journal. */
  async function prepare(root: string, journal: OperationJournal) {
    for (const [ref, sha] of expectedRefs(journal)) {
      await git.runGit(root, ['update-ref', ref, sha]);
    }

    await save(root, journal);
  }

  async function read(root: string, id: string) {
    if (!JOURNAL_ID.test(id)) {
      return undefined;
    }

    return readEntry(path.join(await directory(root), id + '.json'), id);
  }

  async function journals(root: string) {
    const dir = await directory(root);
    const files = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return [];
      }
      throw error;
    });
    const entries = new Map<string, RecoveryEntry>();
    const malformed: string[] = [];

    for (const file of files.filter((name) => name.endsWith('.json'))) {
      const id = file.slice(0, -5);
      const entry = await readEntry(path.join(dir, file), id);

      if (entry) {
        entries.set(id, entry);
      } else {
        malformed.push(file);
      }
    }

    return { entries, malformed };
  }

  /** Take an inventory under the recovery lock when using it to authorize deletion. */
  async function inventory(root: string) {
    const { entries, malformed } = await journals(root);
    const refs = new Map<string, Map<string, RecoveryRef>>();
    const output = await git.runGit(root, [
      'for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', RECOVERY_PREFIX
    ], { rejectWarnings: true });

    for (const line of output.split('\n').filter(Boolean)) {
      const [ref, sha, symbolic] = line.split('\t');
      const id = ref.slice(RECOVERY_PREFIX.length).split('/')[0];

      if (!ref.startsWith(RECOVERY_PREFIX) || !OBJECT_ID.test(sha)) {
        throw new Error('Invalid recovery ref inventory.');
      }

      const group = refs.get(id) ?? new Map();
      group.set(ref, { sha, symbolic: Boolean(symbolic) });
      refs.set(id, group);
    }

    return { entries, malformed, refs };
  }

  /** Validate selected refs, delete transactionally, then remove the journal. */
  async function remove(root: string, entry: RecoveryEntry, refs: Map<string, RecoveryRef>) {
    const expected = expectedRefs(entry.journal);
    const commands = [];

    for (const [ref, value] of refs) {
      if (value.symbolic || expected.get(ref) !== value.sha) {
        return false;
      }
    }

    for (const [ref, sha] of expected) {
      commands.push('option no-deref');
      commands.push(refs.has(ref) ? `delete ${ref} ${sha}` : `verify ${ref} ${'0'.repeat(sha.length)}`);
    }

    if (commands.length) {
      await git.runGit(root, ['update-ref', '--stdin'], {
        input: commands.join('\n') + '\n'
      });
    }

    await fs.unlink(path.join(await directory(root), entry.journal.id + '.json'));

    return true;
  }
}

function expectedRefs(journal: OperationJournal) {
  const prefix = RECOVERY_PREFIX + journal.id;
  const refs = new Map<string, string>();
  journal.originals.forEach(({ sha }, index) => refs.set(`${prefix}/original-${index}`, sha));
  journal.replacements.forEach(({ sha }, index) => refs.set(`${prefix}/replacement-${index}`, sha));

  return refs;
}

async function readEntry(file: string, id: string): Promise<RecoveryEntry | undefined> {
  try {
    const stat = await fs.lstat(file);

    if (!stat.isFile() || !JOURNAL_ID.test(id)) {
      return undefined;
    }

    const revision = await fs.readFile(file, 'utf8');
    const journal = JSON.parse(revision) as OperationJournal | null;

    if (validJournal(journal, id)) {
      return { journal, revision, ageFrom: journal.completedAt ?? stat.mtimeMs };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? '';

    if (!(error instanceof SyntaxError) && !['ENOENT', 'EACCES', 'EPERM'].includes(code)) {
      throw error;
    }
  }

  return undefined;
}

function validJournal(journal: OperationJournal | null, id: string): journal is OperationJournal {
  if (!journal || journal.id !== id || typeof journal.description !== 'string') {
    return false;
  }

  const validOriginals = Array.isArray(journal.originals) && journal.originals.length > 0 &&
    journal.originals.every(validOriginal);

  if (!STATUSES.has(journal.status) || !validOriginals) {
    return false;
  }

  const originals = new Set(journal.originals.map(({ sha }) => sha));
  const validReplacements = Array.isArray(journal.replacements) && journal.replacements.every(
    (item) => validOriginal(item) && originals.has(item.original)
  );
  const validDrops = Array.isArray(journal.dropped) &&
    journal.dropped.every((sha) => originals.has(sha));
  const time = journal.completedAt;
  const validTime = time === undefined || (Number.isFinite(time) && time > 0);

  return validReplacements && validDrops && validTime;
}

function validOriginal(item: Original | undefined) {
  return Boolean(item && validSha(item.sha) && typeof item.message === 'string');
}

function validSha(value: unknown) {
  return typeof value === 'string' && OBJECT_ID.test(value);
}
