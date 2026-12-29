import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  errorMessage,
  type CreationResult,
  type WorktreeGuard,
  type StashIdentity,
  type Stash,
  type StashFile,
  type FileStatus
} from '../../core/domain/models';
import type { GitPort } from '../../core/ports';
import { createLayerRestore } from './restore';
import { replaceFile } from './worktree';
import { createRecoveryStore, type OperationJournal } from './recovery';

const GIT_TIMEOUT_MS = 120000;
const GIT_MAX_OUTPUT_MIB = 64;
const GIT_MAX_OUTPUT_BYTES = GIT_MAX_OUTPUT_MIB * 1024 * 1024;
const LISTING_BLOB_BYTES = 1024 * 1024;
const LISTING_BATCH_BYTES = 8 * 1024 * 1024;
const BLOB_HEADER_BUDGET = 96;
const BINARY_SIZE_BATCH_COUNT = 4096;
const MINIMUM_GIT_VERSION = '2.32';

interface GitOptions {
  input?: Buffer | string;
  env?: NodeJS.ProcessEnv;
  rejectWarnings?: boolean;
  literalPaths?: boolean;
}

/**
 * Own Git configuration and serialize mutations by shared Git directory within this host.
 *
 * @param [options] Overrides for Git process execution.
 * @param [options.execFile] Process runner, which defaults to Node’s execFile.
 * @returns Git operations that share executable configuration and a mutation queue per Git directory.
 */
export function createGitAdapter({
  execFile: execute = execFile
}: { execFile?: typeof execFile } = {}) {
  let executable = 'git';
  const versionProbes = new Map<string, Promise<void>>();

  const recovery = createRecoveryStore({ commonDirectory, runGit });

  const restoreLayers = createLayerRestore({
    runGit, uniqueEntry, parents, treeEntry, changedPaths, parseNameStatus
  });
  const queues = new Map<string, Promise<unknown>>();

  let onRewrite:
    ((root: string, oldSha: string, newSha: string, branch?: string) => Promise<void>) | undefined;

  const adapter = {
    configureGit,
    setRewriteListener,
    commonDirectory,
    runGit,
    mutate,
    parents,
    treeEntry,
    fileEntry,
    uniqueEntry,
    verifiedDrop,
    listStashes,
    listStashFiles,
    validateFileSelection,
    showStashPatch,
    showStashFilePatch,
    applyStash,
    popStash,
    dropStash,
    createStash,
    renameStash,
    applyStashFile,
    showStashFileContent,
    parseNameStatus,
    parseNumstat,
    parseStashMessage,
    safePath,
    fingerprint
  };

  return adapter satisfies GitPort;

  function configureGit(value?: string) {
    executable = value || 'git';
  }

  function setRewriteListener(listener: typeof onRewrite) {
    onRewrite = listener;
  }

  async function commonDirectory(root: string) {
    return fs.realpath(
      path.resolve(root, (await runGit(root, ['rev-parse', '--git-common-dir'])).trim())
    );
  }

  /** Execute Git with bounded runtime/output; close stdin after sending optional input. */
  function runGit(
    cwd: string,
    args: string[],
    options: GitOptions & { binary: true }
  ): Promise<Buffer>;

  function runGit(
    cwd: string,
    args: string[],
    options?: GitOptions & { binary?: false }
  ): Promise<string>;

  async function runGit(
    cwd: string,
    args: string[],
    options: GitOptions & { binary?: boolean } = {}
  ): Promise<string | Buffer> {
    const selected = executable;
    await checkVersion(selected, cwd);

    return executeGit(selected, cwd, args, options);
  }

  /** Share successful version probes per executable and let failures be retried. */
  function checkVersion(selected: string, cwd: string) {
    let probe = versionProbes.get(selected);

    if (!probe) {
      probe = executeGit(selected, cwd, ['--version']).then((output) => {
        const detected = String(output).trim();
        const match = /^git version (\d+)\.(\d+)(?:[.\s-]|$)/.exec(detected);
        const major = Number(match?.[1]);
        const minor = Number(match?.[2]);
        const belowMinimum = major < 2 || (major === 2 && minor < 32);

        if (!match || belowMinimum) {
          throw new Error(detected || 'version unavailable');
        }
      }).catch((error) => {
        versionProbes.delete(selected);
        throw new Error(`Git executable "${selected}" requires Git ${MINIMUM_GIT_VERSION} or newer. Detected: ${errorMessage(error)}`);
      });
      versionProbes.set(selected, probe);
    }

    return probe;
  }

  function executeGit(
    selected: string,
    cwd: string,
    args: string[],
    {
      binary = false,
      input,
      env,
      literalPaths = true,
      rejectWarnings = false
    }: GitOptions & { binary?: boolean } = {}
  ): Promise<string | Buffer> {
    return new Promise((resolve, reject) => {
      const child = execute(
        selected,
        literalPaths ? ['--literal-pathspecs', ...args] : args,
        {
          cwd,
          encoding: binary ? null : 'utf8',
          maxBuffer: GIT_MAX_OUTPUT_BYTES,
          timeout: GIT_TIMEOUT_MS,
          windowsHide: true,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...env }
        },
        (error, stdout, stderr) => {
          if (!error) {
            const warnings = rejectWarnings && String(stderr || '').trim();

            if (warnings) {
              return reject(new Error(warnings));
            }

            return resolve(stdout);
          }

          let message = String(stderr).trim() || error.message;

          if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            message = `Git output exceeded the ${GIT_MAX_OUTPUT_MIB} MiB limit. Use Git directly for this operation.`;
          } else if (error.killed) {
            message = 'Git exceeded the two-minute limit. Check the repository and retry.';
          }

          reject(Object.assign(new Error(message), { code: error.code }));
        }
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    });
  }

  /** Serialize shared-worktree mutations and release the queue after success or failure. */
  async function mutate<T>(root: string, operation: () => Promise<T>): Promise<T> {
    const common = (await runGit(root, ['rev-parse', '--git-common-dir'])).trim();
    const key = await fs.realpath(path.resolve(root, common));
    const previous = queues.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(() => recovery.exclusive(root, operation));
    queues.set(key, next);

    try {
      return await next;
    } finally {
      if (queues.get(key) === next) {
        queues.delete(key);
      }
    }
  }

  async function parents(root: string, sha: string) {
    return (await runGit(root, ['rev-list', '--parents', '-n', '1', shaOf(sha)]))
      .trim()
      .split(' ')
      .slice(1);
  }

  async function treeEntry(root: string, tree: string, filePath: string) {
    const out = await runGit(root, ['ls-tree', '-z', tree, '--', filePath]);
    const entries = out.split('\0').filter(Boolean);

    for (const entry of entries) {
      const tab = entry.indexOf('\t');

      if (entry.slice(tab + 1) === filePath) {
        const [mode, type, sha] = entry.slice(0, tab).split(' ');

        return { mode, type, sha };
      }
    }

    return undefined;
  }

  async function fileEntry(root: string, stash: StashIdentity, filePath: string, snapshot?: 'staged') {
    const sha = shaOf(stash);
    if (snapshot === 'staged') {
      return treeEntry(root, `${sha}^2`, filePath);
    }

    const entry = await treeEntry(root, sha, filePath);

    if (entry) {
      return entry;
    }

    const ps = await parents(root, sha);

    return ps[2] ? treeEntry(root, ps[2], filePath) : undefined;
  }

  async function uniqueEntry(root: string, stash: StashIdentity) {
    return resolveEntry(await listStashes(root), stash);
  }

  function resolveEntry(entries: Stash[], stash: StashIdentity) {
    const sha = shaOf(stash);
    const matches = entries.filter((entry) => entry.sha === sha);

    if (matches.length !== 1) {
      throw new Error(
        matches.length
          ? 'Multiple stash entries have identical contents. Refresh and remove duplicates with Git before this operation.'
          : 'This stash is no longer in the stash list. Refresh and try again.'
      );
    }

    return matches[0];
  }

  /** Recheck the reflog selector before dropping the captured stash identity. */
  async function verifiedDrop(root: string, entry: Stash) {
    const actual = (await runGit(root, ['rev-parse', '--verify', entry.selector])).trim();

    if (actual !== entry.sha) {
      throw new Error('The stash list changed. Nothing was dropped; refresh and retry.');
    }

    return runGit(root, ['stash', 'drop', entry.selector]);
  }

  async function listStashes(root: string, rejectWarnings = false): Promise<Stash[]> {
    const output = await runGit(root, ['stash', 'list', '--format=%H%x00%gd%x00%ct%x00%gs'], {
      rejectWarnings
    });

    return output
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, selector, time, message] = line.split('\0');

        return { sha, selector, timestamp: Number(time), message, ...parseStashMessage(message) };
      });
  }

  async function listStashFiles(root: string, stash: StashIdentity): Promise<StashFile[]> {
    const sha = shaOf(stash);
    const ps = await parents(root, sha);

    if (ps.length < 2) {
      throw new Error('The selected object is not a stash.');
    }

    const [raw, stagedRaw, unstaged] = await Promise.all([
      runGit(root, ['diff', '--raw', '--no-abbrev', '-z', '-M', ps[0], sha]),
      runGit(root, ['diff', '--raw', '--no-abbrev', '-z', '-M', ps[0], ps[1]]),
      changedPaths(root, ps[1], sha)
    ]);
    const records = parseRawFiles(raw);
    const staged = parseRawFiles(stagedRaw);
    await addStagedRows(root, ps[0], ps[1], sha, records, staged);

    let files = records.map(({ file }) => file);
    if (ps[2]) {
      files = await addUntrackedFiles(root, ps[2], files);
    }

    const versions = new Map(staged.map(({ file }) => [file.path, file]));
    for (const file of files) {
      const saved = versions.get(file.path);
      file.staged = Boolean(saved);
      file.unstaged = file.status === 'U' || unstaged.has(file.path) ||
        Boolean(file.oldPath && unstaged.has(file.oldPath));

      if (saved && file.unstaged && !file.snapshot) {
        file.stagedVersion = { status: saved.status, oldPath: saved.oldPath };
      }
    }

    return files;
  }

  /** Include edits that exist only in the saved index, counting each displayed path once. */
  async function addStagedRows(
    root: string, base: string, index: string, sha: string,
    records: ReturnType<typeof parseRawFiles>, staged: ReturnType<typeof parseRawFiles>
  ) {
    const finalPaths = new Set(records.map(({ file }) => file.path));
    const hidden = staged.filter(({ file }) => !finalPaths.has(file.path));
    const counts = parseNumstat(await runGit(root, ['diff', '--numstat', '-z', '-M', base, sha]));
    if (hidden.length) {
      const stats = parseNumstat(await runGit(root, ['diff', '--numstat', '-z', '-M', base, index]));
      for (const entry of hidden) {
        entry.file.snapshot = 'staged';
        const stat = stats.get(entry.file.path);
        if (stat) {
          counts.set(entry.file.path, stat);
        }
        records.push(entry);
      }
    }

    const binaries = new Map<string, StashFile[]>();

    for (const { file, beforeSha, afterSha } of records) {
      Object.assign(file, counts.get(file.path));
      const deleted = file.status === 'D';
      const mode = deleted ? file.modeBefore : file.modeAfter;

      if (file.binary && mode !== '160000') {
        const object = deleted ? beforeSha : afterSha;
        const matches = binaries.get(object) ?? [];
        matches.push(file);
        binaries.set(object, matches);
      }
    }

    await loadBinarySizes(root, binaries);
  }

  /** Validate one captured file without loading statistics or listing the untracked tree. */
  async function validateFileSelection(
    root: string, sha: string, ps: string[], filePath: string, status: FileStatus, oldPath?: string,
    snapshot?: 'staged'
  ) {
    if (ps.length < 2) {
      throw new Error('The selected object is not a stash.');
    }

    const untracked = !snapshot && ps[2] ? await treeEntry(root, ps[2], filePath) : undefined;

    if (untracked && untracked.type !== 'tree') {
      return status === 'U' && oldPath === undefined;
    }

    if (status === 'U') {
      return false;
    }

    // Rename pairing depends on the full change set, even for a single selected path.
    const changes = await runGit(root, ['diff', '--name-status', '-z', '-M', ps[0], snapshot ? ps[1] : shaOf(sha)]);

    return parseNameStatus(changes).some((file) =>
      file.path === filePath && file.status === status && file.oldPath === oldPath
    );
  }

  function showStashPatch(root: string, stash: StashIdentity) {
    return runGit(root, ['stash', 'show', '-p', '--stat', '--include-untracked', shaOf(stash)]);
  }

  function showStashFilePatch(root: string, stash: StashIdentity, filePath: string) {
    return runGit(root, ['diff', `${shaOf(stash)}^1`, shaOf(stash), '--', filePath]);
  }

  function applyStash(root: string, stash: StashIdentity, guard?: WorktreeGuard): Promise<string> {
    return mutate(root, () => restoreLayers(root, stash, guard));
  }

  /** Only a verified restoration permits removal of the captured reflog entry. */
  function popStash(root: string, stash: StashIdentity, guard?: WorktreeGuard) {
    return mutate(root, async () => {
      await restoreLayers(root, stash, guard);

      try {
        return await verifiedDrop(root, await uniqueEntry(root, stash));
      } catch (error) {
        throw new Error(
          `Changes were applied, but the stash was kept. Do not apply it again. ${errorMessage(error)}`
        );
      }
    });
  }

  function dropStash(root: string, stash: StashIdentity) {
    return mutate(root, async () => verifiedDrop(root, await uniqueEntry(root, stash)));
  }

  /** Create a stash in the mutation queue and assign metadata only after verifying the list. */
  function createStash(
    root: string, message: string, onCreated?: (stash: Stash) => Promise<void>, guard?: () => void
  ): Promise<CreationResult> {
    return mutate(root, async (): Promise<CreationResult> => {
      const before = await listStashes(root, true);
      guard?.();
      // This whole-tree push has no path arguments. Literal pathspec mode also
      // affects Git's internal cleanup and can leave saved untracked files on disk.
      await runGit(root, ['stash', 'push', '-u', '-m', message], { literalPaths: false });
      const after = await listStashes(root, true);
      const sameAt = (offset: number) => before.every((entry, i) => entry.sha === after[i + offset]?.sha);

      if (after.length === before.length && sameAt(0)) {
        return { kind: 'empty' };
      }

      const created = after[0];
      if (after.length !== before.length + 1 || !sameAt(1) || created.title !== message) {
        throw new Error('Cannot confirm which stash was created. Inspect the list before retrying.');
      }

      if (onCreated) {
        try {
          await onCreated(resolveEntry(after, created));
        } catch (error) {
          throw new Error(`Stash created. Assign tags manually. ${errorMessage(error)}`);
        }
      }

      return { kind: 'created', stash: created };
    });
  }

  /** Journal and publish a replacement before dropping the verified original. */
  function renameStash(root: string, stash: StashIdentity, message: string) {
    return mutate(root, async () => {
      const before = await listStashes(root);
      const original = resolveEntry(before, stash);
      const raw = await runGit(root, ['cat-file', 'commit', original.sha], { binary: true });
      const separator = raw.indexOf(Buffer.from('\n\n'));

      if (separator < 0) {
        throw new Error('Invalid stash commit.');
      }

      const renamed = Buffer.concat([raw.subarray(0, separator + 2), Buffer.from(`${message}\n`)]);
      const replacement = (
        await runGit(root, ['hash-object', '-t', 'commit', '-w', '--stdin'], { input: renamed })
      ).trim();

      if (replacement === original.sha) {
        return;
      }

      const journal: OperationJournal = {
        id: randomUUID(),
        description: `rename: ${original.title}`,
        status: 'prepared',
        originals: [{ sha: original.sha, message: original.message }],
        replacements: [{ sha: replacement, original: original.sha, message }],
        dropped: []
      };
      await recovery.prepare(root, journal);
      let saved = false;

      try {
        await runGit(root, ['stash', 'store', '-m', message, replacement]);
        saved = true;
        journal.status = 'published';
        await recovery.save(root, journal);
        await onRewrite?.(root, original.sha, replacement, original.branch);
        const after = await listStashes(root);

        const newHeadMatches = after[0]?.sha === replacement && after[0]?.message === message;

        if (
          after.length !== before.length + 1 ||
          !newHeadMatches ||
          !before.every(
            (entry, index) =>
              entry.sha === after[index + 1].sha && entry.message === after[index + 1].message
          )
        ) {
          throw new Error('The stash list changed during rename.');
        }

        await verifiedDrop(root, resolveEntry(after, original));
        journal.dropped.push(original.sha);
        journal.status = 'complete';
        await recovery.save(root, journal);
      } catch (error) {
        journal.status = 'needs recovery';
        await recovery.save(root, journal);
        throw new Error(
          `${saved ? 'The renamed copy was saved; cleanup failed,' : 'Rename publication failed;'} so duplicates may remain. No further cleanup was attempted. ${errorMessage(error)}`
        );
      }
    });
  }

  /** Recheck selection and the caller guard in the queue, then replace only the selected paths. */
  function applyStashFile(
    root: string,
    stash: StashIdentity,
    filePath: string,
    status: FileStatus,
    oldPath?: string,
    guard: () => Promise<void> = async () => {},
    snapshot?: 'staged'
  ) {
    return mutate(root, async () => {
      await uniqueEntry(root, stash);
      const sha = shaOf(stash);
      const ps = await parents(root, sha);

      if (!await validateFileSelection(root, sha, ps, filePath, status, oldPath, snapshot)) {
        throw new Error('File selection changed. Refresh and retry.');
      }

      const absolute = await safePath(root, filePath);
      const oldAbsolute = status === 'R' && oldPath ? await safePath(root, oldPath) : undefined;
      const entry = status === 'D' ? undefined : await fileEntry(root, stash, filePath, snapshot);
      const restorable = entry?.type === 'blob' && ['100644', '100755', '120000'].includes(entry.mode);

      if (status !== 'D' && !restorable) {
        throw new Error('This file type cannot be restored safely.');
      }

      const data = entry
        ? await runGit(root, ['cat-file', 'blob', entry.sha], { binary: true })
        : undefined;
      await guard();

      if (status === 'D') {
        await fs.rm(absolute, { force: true });

        return;
      }

      if (!entry || !data) {
        throw new Error('This file type cannot be restored safely.');
      }

      try {
        await replaceFile(absolute, oldAbsolute, data, entry.mode, async () => {
          await safePath(root, filePath);
          if (oldAbsolute && oldPath) {
            await safePath(root, oldPath);
          }
          await guard();
        });
      } catch (error) {
        throw new Error(
          `File restore did not finish; check both paths before retrying. ${errorMessage(error)}`
        );
      }
    });
  }

  async function showStashFileContent(root: string, stash: StashIdentity, filePath: string, snapshot?: 'staged') {
    const entry =
      typeof stash === 'string' && /^[a-f0-9]{40,64}\^1$/.test(stash)
        ? await treeEntry(root, (await parents(root, stash.slice(0, -2)))[0], filePath)
        : await fileEntry(root, stash, filePath, snapshot);

    if (!entry) {
      // A genuinely absent (deleted) side, after successful tree reads.
      return '';
    }

    if (entry.type !== 'blob') {
      throw new Error('Submodule previews are not supported.');
    }

    const data = await runGit(root, ['cat-file', 'blob', entry.sha], { binary: true });

    if (data.includes(0) || !Buffer.from(data.toString('utf8')).equals(data)) {
      throw new Error(
        'Binary file preview is not supported. Apply File can restore its original bytes.'
      );
    }

    return data.toString('utf8');
  }

  function parseNameStatus(output: string): StashFile[] {
    const fields = output.split('\0');
    const result: StashFile[] = [];

    for (let i = 0; i < fields.length && fields[i];) {
      const status = fields[i++][0] as FileStatus;
      const first = fields[i++];

      if (status === 'R' || status === 'C') {
        result.push({ status, oldPath: first, path: fields[i++] });
      } else {
        result.push({ status, path: first });
      }
    }

    return result;
  }

  function parseNumstat(output: string) {
    const fields = output.split('\0');
    const result = new Map<string, Pick<StashFile, 'binary' | 'added' | 'deleted'>>();

    for (let i = 0; i < fields.length && fields[i];) {
      const entry = fields[i++];
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(entry);

      if (!match) {
        throw new Error('Unexpected Git file statistics.');
      }

      let name = match[3];

      if (!name) {
        i++;
        name = fields[i++];
      }

      result.set(name, {
        binary: match[1] === '-',
        added: match[1] === '-' ? undefined : Number(match[1]),
        deleted: match[2] === '-' ? undefined : Number(match[2])
      });
    }

    return result;
  }

  function parseStashMessage(message: string) {
    const match = /^(?:WIP on|On) ([^:]+): (.*)$/.exec(message);

    return match ? { branch: match[1], title: match[2] } : { branch: undefined, title: message };
  }

  /** Reject paths that escape the worktree, traverse symlinks, or replace special files. */
  async function safePath(root: string, filePath: string) {
    const invalidPath = !filePath || filePath.includes('\0') || path.isAbsolute(filePath);

    if (
      invalidPath ||
      filePath.split(/[\\/]/).some((part) => part === '..' || part.toLowerCase() === '.git')
    ) {
      throw new Error('Unsafe stash file path.');
    }

    const absolute = path.resolve(root, filePath);
    const relative = path.relative(path.resolve(root), absolute);

    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('File is outside the repository.');
    }

    let current = path.resolve(root);

    for (const part of relative.split(path.sep).slice(0, -1)) {
      current = path.join(current, part);

      try {
        const stat = await fs.lstat(current);

        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new Error(
            'A parent path is a symlink or is not a directory. Restore it manually with Git.'
          );
        }
      } catch (error) {
        if (!isMissingFile(error)) {
          throw error;
        }
      }
    }

    try {
      const stat = await fs.lstat(absolute);

      if (!stat.isFile() && !stat.isSymbolicLink()) {
        throw new Error('Refusing to replace a directory or special file.');
      }
    } catch (error) {
      if (!isMissingFile(error)) {
        throw error;
      }
    }

    return absolute;
  }

  /** Hash file contents, link targets, and modes to detect edits before a queued write. */
  async function fingerprint(root: string, paths: readonly string[]) {
    const result = [];

    for (const file of paths) {
      const absolute = await safePath(root, file);

      try {
        const stat = await fs.lstat(absolute);
        const data = stat.isSymbolicLink()
          ? Buffer.from(await fs.readlink(absolute))
          : await fs.readFile(absolute);
        result.push([file, stat.dev, stat.ino, stat.mode, createHash('sha256').update(data).digest('hex')]);
      } catch (error) {
        if (!isMissingFile(error)) {
          throw error;
        }

        result.push([file, null]);
      }
    }

    return JSON.stringify(result);
  }

  async function changedPaths(root: string, from: string, to: string) {
    const names = await runGit(root, ['diff', '--name-only', '--no-renames', '-z', from, to]);

    return new Set(names.split('\0').filter(Boolean));
  }

  async function loadBinarySizes(root: string, binaries: Map<string, StashFile[]>) {
    const objects = [...binaries.keys()];

    for (let offset = 0; offset < objects.length; offset += BINARY_SIZE_BATCH_COUNT) {
      const batch = objects.slice(offset, offset + BINARY_SIZE_BATCH_COUNT);
      const output = await runGit(root, ['cat-file', '--batch-check'], {
        input: batch.join('\n') + '\n'
      });
      const lines = output.trimEnd().split('\n');

      if (lines.length !== batch.length) {
        throw new Error('Unexpected Git object size output.');
      }

      for (const [index, object] of batch.entries()) {
        const [sha, type, value] = lines[index].split(' ');
        const size = Number(value);
        const validSize = Number.isSafeInteger(size) && size >= 0;

        if (sha !== object || type !== 'blob' || !validSize) {
          throw new Error('Unexpected Git object size output.');
        }

        for (const file of binaries.get(object)!) {
          file.sizeBytes = size;
        }
      }
    }
  }

  async function addUntrackedFiles(root: string, untrackedSha: string, files: StashFile[]) {
    const untracked = await runGit(root, ['ls-tree', '-r', '-l', '-z', untrackedSha]);
    const byPath = new Map(files.map((file) => [file.path, file]));
    const smallBlobs = new Map<string, { size: number; files: StashFile[] }>();

    for (const record of untracked.split('\0').filter(Boolean)) {
      const separator = record.indexOf('\t');
      const [, type, sha, sizeText] = record.slice(0, separator).trim().split(/ +/);
      const size = Number(sizeText);
      const filePath = record.slice(separator + 1);
      const file: StashFile = { status: 'U', path: filePath };

      byPath.delete(filePath);
      byPath.set(filePath, file);

      if (type !== 'blob' || !Number.isSafeInteger(size) || size < 0) {
        continue;
      }

      if (size > LISTING_BLOB_BYTES) {
        file.sizeBytes = size;
      } else {
        const blob = smallBlobs.get(sha) ?? { size, files: [] };
        blob.files.push(file);
        smallBlobs.set(sha, blob);
      }
    }

    let batch: string[] = [];
    let bytes = 0;

    for (const [sha, blob] of smallBlobs) {
      const cost = blob.size + BLOB_HEADER_BUDGET;

      if (bytes + cost > LISTING_BATCH_BYTES) {
        await readListingBatch(root, batch, smallBlobs);
        batch = [];
        bytes = 0;
      }

      batch.push(sha);
      bytes += cost;
    }

    if (batch.length) {
      await readListingBatch(root, batch, smallBlobs);
    }

    return [...byPath.values()];
  }

  async function readListingBatch(
    root: string,
    batch: string[],
    blobs: Map<string, { size: number; files: StashFile[] }>
  ) {
    const data = await runGit(root, ['cat-file', '--batch'], {
      binary: true,
      input: batch.join('\n') + '\n'
    });
    let offset = 0;

    for (const sha of batch) {
      const blob = blobs.get(sha)!;
      const end = data.indexOf(10, offset);
      const next = end + 1 + blob.size;

      if (end < 0 || data.toString('ascii', offset, end) !== `${sha} blob ${blob.size}` ||
          data[next] !== 10) {
        throw new Error('Unexpected Git blob batch output.');
      }

      const contents = data.subarray(end + 1, next);
      const binary = contents.includes(0);
      const stats = binary
        ? { binary, sizeBytes: blob.size }
        : { binary, added: countContentLines(contents.toString('utf8')), deleted: 0 };

      for (const file of blob.files) {
        Object.assign(file, stats);
      }

      offset = next + 1;
    }
  }

  function shaOf(stash: StashIdentity) {
    const sha = typeof stash === 'string' ? stash : stash?.sha;

    if (!/^[a-f0-9]{40,64}$/.test(sha || '')) {
      throw new Error('Stale stash selection. Refresh and select the stash again.');
    }

    return sha;
  }

  function parseRawFiles(output: string) {
    const fields = output.split('\0');
    const files: { file: StashFile; beforeSha: string; afterSha: string }[] = [];

    for (let i = 0; fields[i];) {
      const [before, after, beforeSha, afterSha, change] = fields[i++].split(' ');
      const status = change[0] as FileStatus;
      const first = fields[i++];
      const renamed = status === 'R' || status === 'C';
      files.push({
        file: {
          status,
          path: renamed ? fields[i++] : first,
          ...(renamed ? { oldPath: first } : {}),
          modeBefore: before.slice(1),
          modeAfter: after
        },
        beforeSha,
        afterSha
      });
    }

    return files;
  }

  function countContentLines(text: string) {
    return text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
  }
}

export type GitAdapter = ReturnType<typeof createGitAdapter>;

function isMissingFile(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
