import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  FileSelection,
  MergeConflict,
  PreparedChange,
  RecoveryOperation,
  Stash
} from '../../core/domain/models';
import type { GitAdapter } from './index';
import { isCaseAlias, replaceFile } from './worktree';
import { createMergeDirectory, markTransferResults } from './transferResults';
import { createRecoveryStore, type OperationJournal as Journal } from './recovery';

const MERGE_CONFLICT_EXIT_CODE_MAX = 127;
// Windows can briefly retain a directory handle after the merge editor closes.
const MERGE_CLEANUP_RETRIES = 6;

interface Entry {
  mode: string;
  sha: string;
  type: string;
}

type Tree = Map<string, Entry>;

interface Snapshot {
  stash: Stash;
  parents: string[];
  index: Tree;
  work: Tree;
  untracked: Tree;
}

interface Conflict extends MergeConflict {
  destination: Tree;
  entryPath: string;
  mode: string;
  currentEntry?: Entry;
  incomingEntry?: Entry;
  choice?: 'current' | 'incoming' | 'delete';
  resolved?: boolean;
}

interface Session extends PreparedChange {
  root: string;
  dir: string;
  conflicts: Conflict[];
  selection: FileSelection;
  parents: string[];
  source?: Snapshot;
  destination?: Snapshot;
  work?: Tree;
  fingerprint?: string;
  paths: string[];
}

/**
 * Own prepared merge sessions and temporary files; publish recoverable stash replacements.
 *
 * @param git Git operations for reading snapshots and serializing writes.
 * @param remap Updates metadata when a stash is replaced.
 * @returns Change preparation, resolution, publication, recovery, and disposal operations.
 */
export function createChangeAdapter(
  git: GitAdapter,
  remap: (root: string, oldSha: string, newSha: string, branch?: string) => Promise<void>
) {
  const sessions = new Map<string, Session>();
  let disposed = false;

  const recovery = createRecoveryStore(git);

  return {
    prepareApply,
    prepareTransfer,
    resolve,
    apply,
    publish,
    cancel,
    recoveries,
    recover,
    /** Cancel registered sessions and remove their temporary directories. */
    async dispose() {
      disposed = true;
      await Promise.all([...sessions.keys()].map(cancel));
    }
  };

  /** Capture working-file fingerprints and prepare merges; remove temporary files on failure. */
  async function prepareApply(selection: FileSelection) {
    const session = await newSession(selection, 'apply');
    selection = session.selection;

    try {
      session.fingerprint = await git.fingerprint(session.root, session.paths);
      const [base, saved, untracked] = await Promise.all([
        tree(session, session.parents[0]),
        tree(session, selection.snapshot ? session.parents[1] : selection.stash.sha),
        tree(session, selection.snapshot ? undefined : session.parents[2])
      ]);
      session.work = new Map();

      for (const name of session.paths) {
        put(session.work, name, await diskEntry(session.root, name));
      }

      if (selection.status === 'R' && selection.oldPath && await isCaseAlias(
        await git.safePath(session.root, selection.filePath),
        await git.safePath(session.root, selection.oldPath)
      )) {
        session.work.delete(selection.filePath);
      }

      if (!(await mergeRename(session, base, saved, session.work, 'Working file'))) {
        for (const name of session.paths) {
          const untrackedEntry = untracked.get(name);
          await merge(
            session,
            name,
            'Working file',
            base.get(name),
            session.work.get(name),
            untrackedEntry || saved.get(name),
            session.work,
            !untrackedEntry
          );
        }
      }

      if (session.fingerprint !== (await git.fingerprint(session.root, session.paths))) {
        throw new Error('Working files changed while preparing the merge. Retry.');
      }

      return publicSession(get(session.id));
    } catch (error) {
      await cancel(session.id);
      throw error;
    }
  }

  /** Prepare separate staged, working, and untracked trees; clean up failed preparation. */
  async function prepareTransfer(
    selection: FileSelection,
    kind: 'remove' | 'copy' | 'move',
    targetSha?: string
  ) {
    const session = await newSession(selection, kind);
    selection = session.selection;

    try {
      const base = await tree(session, session.parents[0]);
      session.source = await snapshot(session, selection.stash.sha, session.parents);

      if (kind !== 'remove') {
        if (!targetSha || targetSha === selection.stash.sha) {
          throw new Error('Choose a different destination stash.');
        }

        session.destination = await snapshot(session, targetSha);
        await mergeTransfer(session, base, session.source, session.destination);
      }

      if (kind === 'remove' || kind === 'move') {
        removePaths(session, base, session.source);
      }

      const results = session.conflicts.filter((conflict) => conflict.text)
        .map((conflict) => conflict.result);

      if (results.length && kind !== 'remove') {
        await markTransferResults(session.dir, await git.commonDirectory(session.root), results);
      }

      return publicSession(get(session.id));
    } catch (error) {
      await cancel(session.id);
      throw error;
    }
  }

  /** Record a conflict choice, writing a Git blob for an edited merge result. */
  async function resolve(
    id: string,
    index: number,
    choice: 'current' | 'incoming' | 'delete' | 'merged'
  ) {
    const session = get(id);
    const conflict = session.conflicts[index];

    if (!conflict) {
      throw new Error('Unknown conflict.');
    }

    if (choice === 'merged') {
      if (!conflict.text) {
        throw new Error('Choose a version for this non-text conflict.');
      }

      const data = await fs.readFile(conflict.result);

      if (/^(<<<<<<< |=======|>>>>>>> )/m.test(data.toString('utf8'))) {
        throw new Error('Resolve all conflict markers and save the result first.');
      }

      put(conflict.destination, conflict.entryPath, await blob(session.root, data, conflict.mode));
    } else {
      conflict.choice = choice;
      let entry: Entry | undefined;

      if (choice === 'current') {
        entry = conflict.currentEntry;
      } else if (choice === 'incoming') {
        entry = conflict.incomingEntry;
      }

      put(conflict.destination, conflict.entryPath, entry);
    }

    conflict.resolved = true;
  }

  /** Recheck the guard and fingerprints inside the mutation queue before writing working files. */
  async function apply(id: string, guard: () => Promise<void>, conflicted = false) {
    const session = get(id);

    if (
      session.kind !== 'apply' ||
      session.conflicts.some((conflict) => !conflict.resolved && !(conflicted && conflict.text))
    ) {
      throw new Error('Resolve conflicts before applying.');
    }

    return git.mutate(session.root, async () => {
      get(id);
      await git.uniqueEntry(session.root, session.selection.stash);
      await guard();

      if (session.fingerprint !== (await git.fingerprint(session.root, session.paths))) {
        throw new Error('Working files changed. Start the operation again.');
      }

      if (conflicted) {
        for (const conflict of session.conflicts) {
          if (!conflict.text) {
            continue;
          }

          put(
            session.work!,
            conflict.path,
            await blob(session.root, await fs.readFile(conflict.result), conflict.mode)
          );
        }
      }

      const recheck = async () => {
        get(id);
        await guard();
        if (session.fingerprint !== await git.fingerprint(session.root, session.paths)) {
          throw new Error('Working files changed. Start the operation again.');
        }
      };
      const [name, old] = session.paths;
      const work = session.work!;
      const source = old ? await git.safePath(session.root, old) : undefined;
      const target = await git.safePath(session.root, name);

      if (old && work.has(name) && !work.has(old)) {
        await writeEntry(session.root, name, work.get(name), recheck, source);
        return;
      }

      if (await isCaseAlias(target, source)) {
        throw new Error('Cannot apply both rename paths to one file. Review the saved changes.');
      }

      for (const file of session.paths) {
        await writeEntry(session.root, file, work.get(file), file === name ? recheck : guard);
      }
    });
  }

  /** Journal replacements before publication; retain recovery evidence if cleanup fails. */
  async function publish(id: string) {
    const session = get(id);

    if (session.conflicts.some((conflict) => !conflict.resolved)) {
      throw new Error('Resolve every conflict before completing this operation.');
    }

    await git.mutate(session.root, async () => {
      get(id);
      const snapshots = [
        session.destination,
        ...(session.kind === 'copy' ? [] : [session.source])
      ].filter((value): value is Snapshot => Boolean(value));

      for (const snapshot of [session.source, session.destination]) {
        if (snapshot) {
          await git.uniqueEntry(session.root, snapshot.stash);
        }
      }

      const replacements = [];
      const emptyTree = (await git.runGit(session.root, ['hash-object', '-t', 'tree', '--stdin'])).trim();

      for (const snapshot of snapshots) {
        replacements.push({ snapshot, sha: await build(session, snapshot, emptyTree) });
      }

      const destination = session.destination ? replacements[0]?.sha : undefined;
      if (session.destination && !destination) {
        throw new Error('No destination stash would remain. Originals were kept.');
      }

      const journal: Journal = {
        id: session.id,
        description: `${session.kind}: ${session.selection.filePath}`,
        status: 'prepared',
        originals: snapshots.map((s) => ({ sha: s.stash.sha, message: s.stash.message })),
        replacements: replacements
          .filter((r) => r.sha)
          .map((r) => ({
            sha: r.sha!,
            original: r.snapshot.stash.sha,
            message: r.snapshot.stash.message
          })),
        dropped: []
      };
      await recovery.prepare(session.root, journal);

      try {
        await publishReplacements(session, replacements);

        journal.status = 'published';
        await recovery.save(session.root, journal);

        for (const replacement of replacements) {
          if (replacement.sha === replacement.snapshot.stash.sha) {
            continue;
          }

          if (destination) {
            await git.uniqueEntry(session.root, destination);
          }
          await git.verifiedDrop(
            session.root,
            await git.uniqueEntry(session.root, replacement.snapshot.stash)
          );
          journal.dropped.push(replacement.snapshot.stash.sha);
          await recovery.save(session.root, journal);
        }

        journal.status = 'complete';
        await recovery.save(session.root, journal);
      } catch (error) {
        journal.status = 'needs recovery';
        await recovery.save(session.root, journal);
        throw new Error(
          `Stash operation ${journal.id} needs review. Saved copies and recovery refs were retained. Use Recover Stash Operation. ${String(error)}`
        );
      }
    });
    await cancel(id);
  }

  /** Publish and verify every replacement before dropping originals, destination first. */
  async function publishReplacements(
    session: Session, replacements: { snapshot: Snapshot; sha?: string }[]
  ) {
    for (const replacement of replacements) {
      if (replacement.sha && replacement.sha !== replacement.snapshot.stash.sha) {
        await git.uniqueEntry(session.root, replacement.snapshot.stash);
        await git.runGit(session.root, [
          'stash',
          'store',
          '-m',
          replacement.snapshot.stash.message,
          replacement.sha
        ]);
        await git.uniqueEntry(session.root, replacement.sha);
        await remap(
          session.root,
          replacement.snapshot.stash.sha,
          replacement.sha,
          replacement.snapshot.stash.branch
        );
      }
    }
  }

  /** Forget the session and remove its temporary directory; repeated cancellation is harmless. */
  async function cancel(id: string) {
    const session = sessions.get(id);

    if (session) {
      sessions.delete(id);
      await fs.rm(session.dir, { recursive: true, force: true, maxRetries: MERGE_CLEANUP_RETRIES });
    }
  }

  /** List readable recovery journals, including operations requiring review. */
  async function recoveries(root: string): Promise<RecoveryOperation[]> {
    const { entries } = await recovery.journals(root);

    return [...entries.values()].map(({ journal: { id, description, status } }) => ({
      id, description, status
    }));
  }

  /** Restore missing originals inside both the worktree queue and shared recovery lock. */
  async function recover(root: string, id: string) {
    await git.mutate(root, async () => {
      const entry = await recovery.read(root, id);

      if (!entry) {
        throw new Error('Recovery operation is missing or invalid.');
      }

      const { journal } = entry;

      for (const original of journal.originals) {
        if (!(await git.listStashes(root)).some((stash) => stash.sha === original.sha)) {
          await git.runGit(root, ['stash', 'store', '-m', original.message, original.sha]);
        }
      }

      journal.status = 'originals restored';
      await recovery.save(root, journal);
    });
  }

  /** Validate the captured selection and register an owned temporary merge directory. */
  async function newSession(selection: FileSelection, kind: Session['kind']): Promise<Session> {
    selection = Object.freeze({ ...selection, stash: Object.freeze({ ...selection.stash }) });
    const { repoRoot, stash, filePath, status, oldPath } = selection;
    const parents = await git.parents(repoRoot, stash.sha);
    const valid = await git.validateFileSelection(
      repoRoot, stash.sha, parents, filePath, status, oldPath, selection.snapshot
    );

    if (!valid) {
      throw new Error('Stale file selection. Refresh and retry.');
    }

    const paths = [
      ...new Set([filePath, ...(status === 'R' && oldPath ? [oldPath] : [])])
    ];

    for (const name of paths) {
      await git.safePath(selection.repoRoot, name);
    }

    const dir = await createMergeDirectory();

    if (disposed) {
      await fs.rm(dir, { recursive: true, force: true });
      throw new Error('Stash change service is closed.');
    }

    const session: Session = {
      id: randomUUID(),
      kind,
      selection,
      parents,
      root: selection.repoRoot,
      dir,
      paths,
      conflicts: []
    };
    sessions.set(session.id, session);

    return session;
  }

  function publicSession(session: Session): PreparedChange {
    return {
      id: session.id,
      kind: session.kind,
      conflicts: session.conflicts.map(
        ({ path, stage, base, current, incoming, result, text }) => ({
          path,
          stage,
          base,
          current,
          incoming,
          result,
          text
        })
      )
    };
  }

  async function snapshot(session: Session, sha: string, capturedParents?: string[]): Promise<Snapshot> {
    const stash = await git.uniqueEntry(session.root, sha);
    const parents = capturedParents ?? await git.parents(session.root, sha);

    if (parents.length < 2) {
      throw new Error('Invalid stash.');
    }

    const [index, work, untracked] = await Promise.all([
      tree(session, parents[1]),
      tree(session, sha),
      tree(session, parents[2])
    ]);

    return { stash, parents, index, work, untracked };
  }

  async function tree(session: Session, ref?: string): Promise<Tree> {
    const entries: Tree = new Map();

    if (ref) {
      for (const name of session.paths) {
        const entry = await git.treeEntry(session.root, ref, name);

        if (entry && entry.type !== 'tree') {
          entries.set(name, entry);
        }
      }
    }

    return entries;
  }

  async function diskEntry(root: string, name: string) {
    const absolute = await git.safePath(root, name);

    try {
      const stat = await fs.lstat(absolute);

      if (stat.isSymbolicLink()) {
        return blob(root, Buffer.from(await fs.readlink(absolute)), '120000');
      }

      return blob(root, await fs.readFile(absolute), stat.mode & 0o111 ? '100755' : '100644');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }

      throw error;
    }
  }

  /** Merge staged and final contents into their respective destination trees. */
  async function mergeTransfer(session: Session, base: Tree, source: Snapshot, destination: Snapshot) {
    const indexRenamed = await mergeRename(
      session,
      base,
      source.index,
      destination.index,
      'Staged changes'
    );
    const workRenamed = await mergeRename(
      session,
      base,
      source.work,
      destination.work,
      'Final contents'
    );

    for (const name of session.paths) {
      const sourceIndex = source.index.get(name);
      const sourceWork = source.untracked.get(name) || source.work.get(name);

      if (!indexRenamed) {
        await merge(
          session,
          name,
          'Staged changes',
          base.get(name),
          destination.index.get(name),
          sourceIndex,
          destination.index
        );
      }

      if (workRenamed) {
        continue;
      }

      const target =
        !destination.index.has(name) && source.untracked.has(name)
          ? destination.untracked
          : destination.work;
      const current = destination.untracked.get(name) || destination.work.get(name);

      put(target, name, current);
      await merge(session, name, 'Final contents', base.get(name), current, sourceWork, target);

      if (target === destination.work) {
        destination.untracked.delete(name);
      } else {
        destination.work.delete(name);
      }
    }
  }

  async function mergeRename(
    session: Session,
    base: Tree,
    incoming: Tree,
    destination: Tree,
    stage: string
  ) {
    const old = session.selection.oldPath;
    const name = session.selection.filePath;

    if (session.selection.status !== 'R' || !old) {
      return false;
    }

    const sourceRenamed = base.has(old) && !incoming.has(old) && incoming.has(name);
    const destinationHasOriginal = destination.has(old) && !destination.has(name);

    if (!sourceRenamed || !destinationHasOriginal) {
      return false;
    }

    const current = destination.get(old);
    destination.set(name, current!);
    await merge(
      session, name, stage, base.get(old), current, incoming.get(name), destination, session.kind === 'apply'
    );
    destination.delete(old);

    return true;
  }

  /** Write merge inputs/results in the session directory and retain unresolved conflicts. */
  async function merge(
    session: Session,
    name: string,
    stage: string,
    base: Entry | undefined,
    current: Entry | undefined,
    incoming: Entry | undefined,
    destination: Tree,
    preserveWorkingEol = false
  ) {
    if (same(base, incoming) || same(current, incoming)) {
      return;
    }

    if (preserveWorkingEol && current && !same(base, current)) {
      [base, incoming] = await withWorkingLineEndings(session.root, name, current, base, incoming);
    }

    if (same(base, current)) {
      put(destination, name, incoming);

      return;
    }

    if ([base, current, incoming].some((entry) => entry && entry.type !== 'blob')) {
      throw new Error('Submodule changes cannot be merged by this extension.');
    }

    const [b, c, i] = await Promise.all([
      bytes(session.root, base),
      bytes(session.root, current),
      bytes(session.root, incoming)
    ]);
    const prefix = path.join(session.dir, String(session.conflicts.length) + '-' + randomUUID());
    const files = {
      base: prefix + '-base',
      current: prefix + '-current',
      incoming: prefix + '-incoming',
      result: prefix + '-result'
    };
    await Promise.all([
      fs.writeFile(files.base, b),
      fs.writeFile(files.current, c),
      fs.writeFile(files.incoming, i),
      fs.writeFile(files.result, c)
    ]);
    const regularFiles = [base, current, incoming].every(
      (entry) => !entry || entry.mode.startsWith('100')
    );
    const compatibleModes =
      current?.mode === incoming?.mode ||
      current?.mode === base?.mode ||
      incoming?.mode === base?.mode;
    const regularFileMerge = current && incoming && regularFiles;
    const text = Boolean(regularFileMerge && compatibleModes && [b, c, i].every(isText));
    const mode = current?.mode === base?.mode ? incoming?.mode : current?.mode;

    if (text) {
      try {
        await git.runGit(session.root, [
          'merge-file',
          '-L',
          'Current',
          '-L',
          'Base',
          '-L',
          'Stashed',
          files.result,
          files.base,
          files.incoming
        ]);
        destination.set(
          name,
          await blob(session.root, await fs.readFile(files.result), mode || '100644')
        );

        return;
      } catch (error) {
        if (
          typeof (error as { code?: unknown }).code !== 'number' ||
          Number((error as { code: number }).code) < 1 ||
          Number((error as { code: number }).code) > MERGE_CONFLICT_EXIT_CODE_MAX
        ) {
          throw error;
        }
      }
    }

    session.conflicts.push({
      ...files,
      path: name,
      stage,
      text,
      destination,
      entryPath: name,
      mode: mode || '100644',
      currentEntry: current,
      incomingEntry: incoming
    });
  }

  /** Project normalized Git text into an existing CRLF checkout before comparing or merging it. */
  async function withWorkingLineEndings(
    root: string, name: string, current: Entry, base?: Entry, incoming?: Entry
  ): Promise<[Entry | undefined, Entry | undefined]> {
    const original: [Entry | undefined, Entry | undefined] = [base, incoming];
    if ([current, ...original].some((entry) => entry && !entry.mode.startsWith('100'))) {
      return original;
    }

    const working = await bytes(root, current);
    const uniformCrlf = working.includes('\r\n') && !/[\r\n]/.test(working.toString().replace(/\r\n/g, ''));
    if (!uniformCrlf || !isText(working)) {
      return original;
    }

    if (!await normalizesLineEndings(root, name)) {
      return original;
    }

    const [baseBytes, incomingBytes] = await Promise.all(original.map((entry) => bytes(root, entry)));
    if ([baseBytes, incomingBytes].some((data) => data.includes('\r') || !isText(data))) {
      return original;
    }

    return Promise.all([
      toWorkingLineEndings(root, baseBytes, base),
      toWorkingLineEndings(root, incomingBytes, incoming)
    ]);
  }

  async function normalizesLineEndings(root: string, name: string) {
    const attributes = await git.runGit(root, ['check-attr', '-z', 'text', 'eol', '--', name]);
    const [, , text, , , eol] = attributes.split('\0');
    if (text === 'unset') {
      return false;
    }

    const textAttributeNormalizes = text === 'set' || text === 'auto';
    const eolAttributeNormalizes = eol === 'crlf' || eol === 'lf';
    if (textAttributeNormalizes || eolAttributeNormalizes) {
      return true;
    }

    const autocrlf = await git.runGit(root, ['config', '--default', 'false', '--get', 'core.autocrlf']);
    return /^(true|yes|on|1|input)$/i.test(autocrlf.trim());
  }

  async function toWorkingLineEndings(root: string, data: Buffer, entry?: Entry) {
    if (!entry || !data.includes('\n')) {
      return entry;
    }

    return blob(root, Buffer.from(data.toString().replace(/\n/g, '\r\n')), entry.mode);
  }

  function same(a?: Entry, b?: Entry) {
    return a?.sha === b?.sha && a?.mode === b?.mode;
  }

  async function bytes(root: string, entry?: Entry) {
    return entry
      ? git.runGit(root, ['cat-file', 'blob', entry.sha], { binary: true })
      : Buffer.alloc(0);
  }

  async function blob(root: string, data: Buffer, mode: string): Promise<Entry> {
    return {
      mode,
      type: 'blob',
      sha: (await git.runGit(root, ['hash-object', '-w', '--stdin'], { input: data })).trim()
    };
  }

  function put(target: Tree, name: string, entry?: Entry) {
    if (entry) {
      target.set(name, entry);
    } else {
      target.delete(name);
    }
  }

  function isText(data: Buffer) {
    return !data.includes(0) && Buffer.from(data.toString('utf8')).equals(data);
  }

  function removePaths(session: Session, base: Tree, source: Snapshot) {
    for (const name of session.paths) {
      put(source.index, name, base.get(name));
      put(source.work, name, base.get(name));
      source.untracked.delete(name);
    }
  }

  function get(id: string) {
    const session = sessions.get(id);

    if (!session) {
      throw new Error('This operation has expired. Start it again.');
    }

    return session;
  }

  /** Delete or replace a working entry through a sibling temporary file, cleaned up on exit. */
  async function writeEntry(
    root: string, name: string, entry: Entry | undefined, guard: () => Promise<void>, source?: string
  ) {
    const absolute = await git.safePath(root, name);

    if (!entry) {
      await guard();
      await fs.rm(absolute, { force: true });

      return;
    }

    if (!['100644', '100755', '120000'].includes(entry.mode) || entry.type !== 'blob') {
      throw new Error('Unsupported file type.');
    }

    const data = await bytes(root, entry);
    await replaceFile(absolute, source, data, entry.mode, async () => {
      await git.safePath(root, name);
      if (source) {
        await git.safePath(root, path.relative(root, source));
      }
      await guard();
    });
  }

  async function build(session: Session, snapshot: Snapshot, emptyTree: string): Promise<string | undefined> {
    for (const name of session.paths) {
      const untracked = snapshot.untracked.get(name);

      if (snapshot.index.has(name) && untracked) {
        snapshot.work.set(name, untracked);
        snapshot.untracked.delete(name);
      }
    }

    const [base, originalIndex, originalUntracked] = snapshot.parents;
    const index = await writeTree(session, snapshot.index, originalIndex);
    const work = await writeTree(session, snapshot.work, snapshot.stash.sha);
    const untracked = originalUntracked || snapshot.untracked.size
      ? await writeTree(session, snapshot.untracked, originalUntracked)
      : emptyTree;
    const baseTree = (
      await git.runGit(session.root, ['rev-parse', `${base}^{tree}`])
    ).trim();

    if (index === baseTree && work === baseTree && untracked === emptyTree) {
      return undefined;
    }

    const ps = [
      base,
      await commit(session, index, [base], 'index: ' + snapshot.stash.title)
    ];

    if (untracked !== emptyTree) {
      ps.push(await commit(session, untracked, [], 'untracked: ' + snapshot.stash.title));
    }

    return commit(session, work, ps, snapshot.stash.message);
  }

  /** Seed a temporary index from the original tree and replace only selected entries. */
  async function writeTree(session: Session, entries: Tree, original?: string) {
    const index = path.join(session.dir, randomUUID() + '.index');
    const env = { GIT_INDEX_FILE: index };
    await git.runGit(session.root, ['read-tree', original ?? '--empty'], { env });
    await git.runGit(session.root, ['update-index', '--force-remove', '--', ...session.paths], { env });

    for (const [name, entry] of entries) {
      // Without --replace, Git refuses to evict a conflicting ancestor or descendant.
      await git.runGit(session.root, [
        'update-index', '--add', '--cacheinfo', `${entry.mode},${entry.sha},${name}`
      ], { env });
    }

    return (await git.runGit(session.root, ['write-tree'], { env })).trim();
  }

  async function commit(session: Session, treeSha: string, parents: string[], message: string) {
    return (
      await git.runGit(
        session.root,
        ['commit-tree', treeSha, ...parents.flatMap((parent) => ['-p', parent])],
        { input: message + '\n' }
      )
    ).trim();
  }
}

export type ChangeAdapter = ReturnType<typeof createChangeAdapter>;
