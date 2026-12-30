const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createGitAdapter } = require('../dist/adapters/git');
const { createRecoveryStore } = require('../dist/adapters/git/recovery');
const childProcess = require('node:child_process');
const { createStashWorkflows } = require('../dist/core/usecases/stashes');

const git = createGitAdapter();
const QUEUE_OBSERVATION_MS = 100;

test('restoring an oversized stashed file reports the limit and preserves the working file', async (t) => {
  const f = await fixture(t);
  const filename = 'large.bin';
  await f.write(filename, '');
  await fs.truncate(path.join(f.root, filename), 65 * 1024 * 1024);
  const stash = await f.stash('large untracked file');
  const [file] = await git.listStashFiles(f.root, stash);
  assert.equal(file.path, filename);
  assert.equal(file.sizeBytes, 65 * 1024 * 1024);
  await f.write(filename, 'local bytes');

  await assert.rejects(
    git.applyStashFile(f.root, stash, file.path, file.status),
    /64 MiB.*Use Git directly/i
  );
  assert.equal((await f.read(filename)).toString(), 'local bytes');
  assert.equal((await git.listStashes(f.root))[0].sha, stash.sha);
});

test('NUL parsers preserve unusual paths and rename statistics', () => {
  assert.deepEqual(git.parseNameStatus('M\0a\tb\nc\0R100\0old\0new\0'), [
    { status: 'M', path: 'a\tb\nc' },
    { status: 'R', oldPath: 'old', path: 'new' }
  ]);
  assert.deepEqual(git.parseNumstat('2\t1\t\0old\0new\0-\t-\tbinary\0').get('new'), {
    binary: false,
    added: 2,
    deleted: 1
  });
  assert.equal(git.parseNumstat('-\t-\tbinary\0').get('binary').binary, true);
});

test('identity survives index shifts; drop removes the selected commit', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'first\n');
  const first = await f.stash('first');
  await f.write('file.txt', 'second\n');
  const second = await f.stash('second');
  await git.dropStash(f.root, first);

  assert.deepEqual(
    (await git.listStashes(f.root)).map((s) => s.sha),
    [second.sha]
  );
  await assert.rejects(git.dropStash(f.root, first), /no longer/);
});

test('apply and pop use immutable content and pop retains conflicts', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'stashed\n');
  const stash = await f.stash('work');
  await git.applyStash(f.root, stash);

  assert.equal(String(await f.read('file.txt')), 'stashed\n');
  assert.equal((await git.listStashes(f.root)).length, 1);

  await f.run('reset', '--hard', 'HEAD');
  await f.write('file.txt', 'committed\n');
  await f.run('commit', '-am', 'different');

  await assert.rejects(git.popStash(f.root, stash), /stash was kept/);
  assert.equal((await git.listStashes(f.root))[0].sha, stash.sha);
  assert.match(await f.run('status', '--porcelain'), /UU/);

  await f.run('reset', '--hard', 'HEAD~1');
  await git.popStash(f.root, stash);

  assert.equal((await git.listStashes(f.root)).length, 0);
});

test('rename keeps contents, moves to top, and refuses duplicate SHA ambiguity', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'one');
  const one = await f.stash('one');
  await f.write('file.txt', 'two');
  const two = await f.stash('two');
  await git.renameStash(f.root, one, 'renamed');
  const list = await git.listStashes(f.root);

  assert.equal(list[1].sha, two.sha);
  assert.equal(
    await f.run('rev-parse', `${list[0].sha}^{tree}`),
    await f.run('rev-parse', `${one.sha}^{tree}`)
  );
  assert.equal(list[0].message, 'renamed');

  await f.run('stash', 'store', '-m', 'original', one.sha);
  await f.run('stash', 'store', '-m', 'other', two.sha);
  await f.run('stash', 'store', '-m', 'duplicate', one.sha);
  for (const operation of [
    git.dropStash,
    git.popStash,
    (root, stash) => git.renameStash(root, stash, 'again')
  ]) {
    await assert.rejects(operation(f.root, one), /identical contents/);
  }

  assert.equal((await git.listStashes(f.root)).length, 5);
});

test('rename preserves every remaining stash when the reflog changes after its first listing', async (t) => {
  for (const change of ['push', 'drop', 'duplicate']) {
    await t.test(change, async (t) => {
      const f = await fixture(t);
      await f.write('file.txt', 'selected');
      const selected = await f.stash('selected');
      await f.write('file.txt', 'other');
      const other = await f.stash('other');
      let external;
      let injected = false;
      const adapter = createGitAdapter({
        execFile(executable, args, options, callback) {
          if (injected || args[1] !== 'stash' || args[2] !== 'list') {
            return childProcess.execFile(executable, args, options, callback);
          }

          injected = true;
          return childProcess.execFile(executable, args, options, (error, stdout, stderr) => {
            const edit = async () => {
              if (change === 'push') {
                await f.write('file.txt', 'external work');
                await f.run('stash', 'push', '-m', 'external');
                external = (await git.listStashes(f.root))[0];
              } else if (change === 'drop') {
                await f.run('stash', 'drop', 'stash@{1}');
              } else {
                await f.run('stash', 'store', '-m', 'duplicate', selected.sha);
                external = (await git.listStashes(f.root))[0];
              }
            };
            edit().then(() => callback(error, stdout, stderr), callback);
          });
        }
      });

      await assert.rejects(adapter.renameStash(f.root, selected, 'renamed'), /list changed during rename/);

      const { entries } = await createRecoveryStore(git).journals(f.root);
      assert.equal(entries.size, 1);
      const [{ journal }] = [...entries.values()];
      assert.equal(journal.status, 'needs recovery');
      assert.deepEqual(journal.originals, [{ sha: selected.sha, message: selected.message }]);
      assert.deepEqual(journal.dropped, []);
      const [replacement] = journal.replacements;
      assert.equal(replacement.original, selected.sha);
      assert.equal(replacement.message, 'renamed');
      assert.deepEqual(
        (await git.listStashes(f.root)).map(({ sha, message }) => ({ sha, message })),
        [
          replacement,
          ...[external, other, change === 'drop' ? undefined : selected].filter(Boolean)
        ].map(({ sha, message }) => ({ sha, message }))
      );
    });
  }
});

test('rename rejects already missing or duplicated originals before creating a journal', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'selected');
  const selected = await f.stash('selected');
  await f.run('stash', 'drop', selected.selector);
  await f.write('file.txt', 'other');
  const other = await f.stash('other');

  await assert.rejects(git.renameStash(f.root, selected, 'renamed'), /no longer/);
  assert.deepEqual((await git.listStashes(f.root)).map(({ sha }) => sha), [other.sha]);

  await f.run('stash', 'store', '-m', 'selected', selected.sha);
  await f.run('stash', 'store', '-m', other.message, other.sha);
  await f.run('stash', 'store', '-m', 'duplicate', selected.sha);
  const before = await git.listStashes(f.root);
  await assert.rejects(git.renameStash(f.root, selected, 'renamed'), /identical contents/);
  assert.deepEqual(await git.listStashes(f.root), before);
  assert.equal((await createRecoveryStore(git).journals(f.root)).entries.size, 0);
});

test('single-file replacement preserves index and exact binary/untracked bytes', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'stash\n');
  const binary = Buffer.from([0, 255, 128, 13, 10, 42]);
  await f.write('binary.bin', binary);
  const stash = await f.stash('binary');
  await f.write('file.txt', 'staged\n');
  await f.run('add', 'file.txt');
  await f.write('file.txt', 'working\n');
  const index = await f.run('write-tree');
  await git.applyStashFile(f.root, stash, 'file.txt', 'M');
  await git.applyStashFile(f.root, stash, 'binary.bin', 'U');

  assert.equal(await f.run('write-tree'), index);
  assert.equal(String(await f.read('file.txt')), 'stash\n');
  assert.deepEqual(await f.read('binary.bin'), binary);
  await assert.rejects(
    git.showStashFileContent(f.root, stash, 'binary.bin'),
    /Binary file preview/
  );
});

test('added, deleted, empty and unusual filenames restore accurately', async (t) => {
  const f = await fixture(t);
  const unusual = process.platform === 'win32' ? 'café space.txt' : 'café\tline\nname.txt';
  await f.write(unusual, 'no newline');
  await f.write('empty.txt', '');
  await fs.rm(path.join(f.root, 'file.txt'));
  const stash = await f.stash('paths');
  const files = await git.listStashFiles(f.root, stash);

  assert.ok(files.some((file) => file.path === unusual));
  assert.equal(await git.showStashFileContent(f.root, stash, 'file.txt'), '');

  for (const file of files) {
    await git.applyStashFile(f.root, stash, file.path, file.status, file.oldPath);
  }

  assert.equal(String(await f.read(unusual)), 'no newline');
  assert.equal((await f.read('empty.txt')).length, 0);
  await assert.rejects(f.read('file.txt'), { code: 'ENOENT' });
});

test('rename restores destination and removes source without staging', async (t) => {
  const f = await fixture(t);
  await f.run('mv', 'file.txt', 'renamed.txt');
  const stash = await f.stash('rename');
  const file = (await git.listStashFiles(f.root, stash)).find((x) => x.status === 'R');

  assert.ok(file);

  const index = await f.run('write-tree');
  await git.applyStashFile(f.root, stash, file.path, file.status, file.oldPath);

  assert.equal(String(await f.read('renamed.txt')), 'base\n');
  await assert.rejects(f.read('file.txt'), { code: 'ENOENT' });
  assert.equal(await f.run('write-tree'), index);
});

test('guards cancel without writes and detect filesystem changes', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'stash');
  const stash = await f.stash('guard');
  const before = await git.fingerprint(f.root, ['file.txt']);

  await assert.rejects(
    git.applyStashFile(f.root, stash, 'file.txt', 'M', undefined, async () => {
      throw new Error('cancelled');
    }),
    /cancelled/
  );
  assert.equal(await git.fingerprint(f.root, ['file.txt']), before);

  await f.write('file.txt', 'changed');

  assert.notEqual(await git.fingerprint(f.root, ['file.txt']), before);
  await assert.rejects(git.safePath(f.root, '../outside'), /Unsafe/);
  await assert.rejects(git.safePath(f.root, '.git/config'), /Unsafe/);
});

test(
  'symlinks cannot redirect restores; executable modes survive',
  { skip: process.platform === 'win32' },
  async (t) => {
    const f = await fixture(t);
    await f.write('exec.sh', '#!/bin/sh\necho ok\n');
    await fs.chmod(path.join(f.root, 'exec.sh'), 0o755);
    await fs.symlink('file.txt', path.join(f.root, 'link'));
    const stash = await f.stash('modes');
    for (const file of await git.listStashFiles(f.root, stash)) {
      await git.applyStashFile(f.root, stash, file.path, file.status, file.oldPath);
    }

    assert.equal((await fs.stat(path.join(f.root, 'exec.sh'))).mode & 0o111, 0o111);
    assert.equal(await fs.readlink(path.join(f.root, 'link')), 'file.txt');

    await fs.symlink(os.tmpdir(), path.join(f.root, 'escape'));

    await assert.rejects(git.safePath(f.root, 'escape/file'), /parent path is a symlink/);

    await fs.rm(path.join(f.root, 'exec.sh'));
    await fs.symlink('file.txt', path.join(f.root, 'exec.sh'));
    await git.applyStashFile(f.root, stash, 'exec.sh', 'U');

    assert.equal(String(await f.read('file.txt')), 'base\n');
    assert.equal((await fs.lstat(path.join(f.root, 'exec.sh'))).isSymbolicLink(), false);
  }
);

test('linked worktrees share the mutation queue, including after failure', async (t) => {
  const f = await fixture(t);
  const linked = path.join(f.root, 'linked');
  await f.run('worktree', 'add', '-b', 'linked', linked);
  const order = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let started;
  const start = new Promise((resolve) => {
    started = resolve;
  });
  const first = git.mutate(f.root, async () => {
    order.push(1);
    started();
    await gate;
    throw new Error('expected');
  });
  const rejected = assert.rejects(first, /expected/);
  await start;
  const second = git.mutate(linked, async () => {
    order.push(2);
  });
  await new Promise((resolve) => setTimeout(resolve, QUEUE_OBSERVATION_MS));

  assert.deepEqual(order, [1]);

  release();
  await rejected;
  await second;

  assert.deepEqual(order, [1, 2]);
});

test('Git failures surface instead of becoming empty states', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'not-repo-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await assert.rejects(git.listStashes(root), /not a git repository/);
});

test('failed rename cleanup leaves both valid snapshots; failed pop cleanup warns against reapply', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'snapshot');
  const stash = await f.stash('original');
  const faulty = gitWithFailedDrop();

  await assert.rejects(faulty.renameStash(f.root, stash, 'replacement'), /renamed copy was saved/);

  const entries = await git.listStashes(f.root);

  assert.equal(entries.length, 2);
  assert.equal(entries[1].sha, stash.sha);
  assert.equal(
    await f.run('rev-parse', `${entries[0].sha}^1`, `${entries[0].sha}^2`),
    await f.run('rev-parse', `${stash.sha}^1`, `${stash.sha}^2`)
  );
  await assert.rejects(faulty.popStash(f.root, stash), /Do not apply it again/);
  assert.equal(String(await f.read('file.txt')), 'snapshot');
  assert.equal((await git.listStashes(f.root)).length, 2);
});

test('renaming the newest stash succeeds without losing any entry', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'newest');
  const stash = await f.stash('old title');
  await git.renameStash(f.root, stash, 'new title');
  const list = await git.listStashes(f.root);

  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'new title');
  assert.equal(await git.showStashFileContent(f.root, list[0], 'file.txt'), 'newest');
});

test('staged deletion plus untracked replacement is one restorable file', async (t) => {
  const f = await fixture(t);
  await f.run('rm', 'file.txt');
  await f.write('file.txt', 'replacement');
  await f.write('extra', 'another');
  const stash = await f.stash('replacement');
  const files = await git.listStashFiles(f.root, stash);

  assert.equal(files.filter((file) => file.path === 'file.txt').length, 1);
  assert.equal(files[0].status, 'U');

  await git.applyStashFile(f.root, stash, 'file.txt', 'U');

  assert.equal(String(await f.read('file.txt')), 'replacement');
});

test('queued file application rechecks the fingerprint before writing', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'stashed\n');
  const stash = await f.stash('guarded');
  const workflows = createStashWorkflows(git, { ensureSaved() {} });
  const prepared = await workflows.prepareFileApplication({
    repoRoot: f.root,
    stash,
    filePath: 'file.txt',
    status: 'M'
  });
  let release;
  let started;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const blocker = git.mutate(f.root, async () => {
    started();
    await gate;
  });
  await entered;
  const applying = workflows.applyStashFile(prepared);
  const rejected = assert.rejects(applying, /changed while confirmation/);
  await f.write('file.txt', 'changed while queued\n');
  release();
  await blocker;
  await rejected;

  assert.equal(String(await f.read('file.txt')), 'changed while queued\n');
});

test('Git versions are checked once per supported executable and failures remain retryable', async () => {
  const calls = [];
  const versions = {
    legacy: 'git version 2.31.9',
    minimum: 'git version 2.32.0',
    apple: 'git version 2.54.0 (Apple Git-157)',
    windows: 'git version 2.32.0.windows.1',
    git: 'git version 2.42.0'
  };
  const execute = (executable, args, options, callback) => {
    calls.push([executable, args[1]]);
    queueMicrotask(() => {
      const version = versions[executable];
      if (!version) {
        callback(Object.assign(new Error(`spawn ${executable} ENOENT`), { code: 'ENOENT' }), '', '');
      } else {
        callback(null, args[1] === '--version' ? version : 'ok', '');
      }
    });

    return { stdin: { on() {}, end() {} } };
  };
  const a = createGitAdapter({ execFile: execute });
  const b = createGitAdapter({ execFile: execute });
  a.configureGit('legacy');
  await assert.rejects(a.runGit('.', ['status']), /legacy.*requires Git 2\.32.*2\.31\.9/);
  a.configureGit('missing');
  await assert.rejects(a.runGit('.', ['status']), /missing.*requires Git 2\.32.*ENOENT/);
  versions.missing = versions.minimum;
  await a.runGit('.', ['status']);

  a.configureGit('minimum');
  await Promise.all([a.runGit('.', ['status']), a.runGit('.', ['status'])]);
  b.configureGit('apple');
  await b.runGit('.', ['status']);
  a.configureGit('windows');
  await a.runGit('.', ['status']);
  a.configureGit('minimum');
  await a.runGit('.', ['status']);
  a.configureGit();
  await a.runGit('.', ['status']);
  await b.runGit('.', ['status']);

  assert.deepEqual(calls.filter(([, command]) => command === '--version').map(([exe]) => exe), [
    'legacy', 'missing', 'missing', 'minimum', 'apple', 'windows', 'git'
  ]);
  assert.equal(calls.filter(([exe, command]) => exe === 'minimum' && command === 'status').length, 3);
  assert.equal(calls.filter(([exe, command]) => exe === 'apple' && command === 'status').length, 2);
});

test('stash file details retain saved staging, binary sizes, and executable changes', async (t) => {
  const f = await fixture(t);
  const binaryName = process.platform === 'win32' ? 'image odd.bin' : 'image\todd\n.bin';
  await f.write(binaryName, Buffer.from([0, 1, 2]));
  await f.write('removed.bin', Buffer.from([0, 3]));
  await f.write('unstaged.txt', 'before\n');
  await f.write('script.sh', 'echo test\n');
  await f.write('rename.txt', 'rename contents\n');
  await f.run('add', '.');
  await f.run('commit', '-m', 'details base');
  await f.write('file.txt', 'staged\n');
  await f.run('add', 'file.txt');
  await f.write('file.txt', 'staged and unstaged\n');
  await f.write('unstaged.txt', 'after\n');
  await f.write(binaryName, Buffer.from([0, 1, 2, 3, 4]));
  await f.run('add', binaryName);
  await f.run('rm', 'removed.bin');
  // Record the executable bit in Git even on filesystems without POSIX modes.
  await f.run('config', 'core.filemode', 'false');
  await f.run('update-index', '--chmod=+x', 'script.sh');
  await f.run('mv', 'rename.txt', 'renamed.txt');
  await f.write('untracked.bin', Buffer.from([0, 4, 5, 6]));
  const stash = await f.stash('file details');
  // Current disk and index changes must not affect saved tooltip metadata.
  await f.write(binaryName, Buffer.alloc(100));
  await f.run('add', binaryName);
  const files = new Map((await git.listStashFiles(f.root, stash)).map((file) => [file.path, file]));

  assert.equal(files.get('file.txt').staged, true);
  assert.equal(files.get('file.txt').unstaged, true);
  assert.equal(files.get('unstaged.txt').staged, false);
  assert.equal(files.get('unstaged.txt').unstaged, true);
  assert.equal(files.get(binaryName).staged, true);
  assert.equal(files.get(binaryName).unstaged, false);
  assert.equal(files.get(binaryName).sizeBytes, 5);
  assert.equal(files.get('removed.bin').sizeBytes, 2);
  assert.equal(files.get('removed.bin').status, 'D');
  assert.equal(files.get('untracked.bin').sizeBytes, 4);
  assert.equal(files.get('untracked.bin').staged, false);
  assert.equal(files.get('untracked.bin').unstaged, true);
  assert.equal(files.get('script.sh').modeBefore, '100644');
  assert.equal(files.get('script.sh').modeAfter, '100755');
  assert.equal(files.get('renamed.txt').oldPath, 'rename.txt');
  assert.equal(files.get('renamed.txt').staged, true);
  assert.equal(files.get('renamed.txt').unstaged, false);
});

test('tracked binary sizes batch unique blobs and use the saved side of each change', async (t) => {
  const f = await fixture(t);
  const renamed = Buffer.alloc(4096, 0x21);
  renamed[0] = 0;
  for (let offset = 63; offset < renamed.length; offset += 64) {
    renamed[offset] = 10;
  }
  await f.write('.gitattributes', '*.bin binary\n');
  await f.write('deleted.bin', Buffer.from([0, ...Buffer.alloc(12, 0x61)]));
  await f.write('old.bin', renamed);
  await f.run('add', '.');
  await f.run('commit', '-m', 'binary baseline');
  await f.run('rm', 'deleted.bin');
  await f.run('mv', 'old.bin', 'renamed.bin');
  // Retain enough identical lines for rename detection while changing the saved size.
  await f.write('renamed.bin', Buffer.concat([renamed, Buffer.alloc(119)]));
  await f.write('added.bin', Buffer.alloc(23));
  await f.write('shared.bin', Buffer.alloc(23));
  await f.run('add', '.');
  const stash = await f.stash('binary operations');
  const calls = [];
  const adapter = createGitAdapter({
    execFile(executable, args, options, callback) {
      const child = childProcess.execFile(executable, args, options, callback);
      const call = { args };
      calls.push(call);

      if (args.includes('--batch-check')) {
        const end = child.stdin.end.bind(child.stdin);
        child.stdin.end = (input) => {
          call.objects = input.trim().split('\n');
          return end(input);
        };
      }

      return child;
    }
  });
  const files = await adapter.listStashFiles(f.root, stash);

  assert.deepEqual(files.map(({ path, status, oldPath, sizeBytes }) => [path, status, oldPath, sizeBytes]), [
    ['added.bin', 'A', undefined, 23],
    ['deleted.bin', 'D', undefined, 13],
    ['renamed.bin', 'R', 'old.bin', 4215],
    ['shared.bin', 'A', undefined, 23]
  ]);
  const batches = calls.filter(({ args }) => args.includes('--batch-check'));
  assert.equal(batches.length, 1);
  assert.equal(batches[0].objects.length, 3);
  assert.equal(new Set(batches[0].objects).size, 3);
  assert.equal(calls.filter(({ args }) =>
    (args[1] === 'ls-tree' && args.includes('--')) || (args[1] === 'cat-file' && args[2] === '-s')
  ).length, 0);
});

/** Initialize a real repository and register recursive cleanup before populating it. */
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stashtag-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const run = (...args) => git.runGit(root, args);
  const write = (name, data) => fs.writeFile(path.join(root, name), data);
  await run('init');
  await run('config', 'user.name', 'Stashtag Test');
  await run('config', 'user.email', 'test@example.invalid');
  await run('config', 'core.autocrlf', 'false');
  await write('file.txt', 'base\n');
  await run('add', '.');
  await run('commit', '-m', 'base');

  return {
    root,
    run,
    write,
    read: (name) => fs.readFile(path.join(root, name)),
    stash: async (message) => {
      await git.createStash(root, message);

      return (await git.listStashes(root))[0];
    }
  };
}

/** Inject asynchronous drop failures while delegating other commands to real Git. */
function gitWithFailedDrop() {
  return createGitAdapter({
    execFile(executable, args, options, callback) {
      if (args.includes('drop')) {
        setImmediate(() =>
          callback(new Error('injected cleanup failure'), '', 'injected cleanup failure')
        );

        return { stdin: { on() {}, end() {} } };
      }

      return childProcess.execFile(executable, args, options, callback);
    }
  });
}

for (const action of ['applyStash', 'popStash']) {
  for (const work of ['base\n', 'final\n']) {
    test(`${action} restores staged bytes separately from ${work.trim()} and preserves unrelated edits`, async (t) => {
      const f = await fixture(t);
      await f.write('file.txt', 'staged\n');
      await f.run('add', 'file.txt');
      await f.write('file.txt', work);
      const stash = await f.stash('layers');
      await f.write('other', 'local index');
      await f.run('add', 'other');
      await f.write('other', 'local disk');
      await git[action](f.root, stash);
      assert.equal(await f.run('show', ':file.txt'), 'staged\n');
      assert.equal(String(await f.read('file.txt')), work);
      assert.equal(await f.run('show', ':other'), 'local index');
      assert.equal(String(await f.read('other')), 'local disk');
      assert.deepEqual((await git.listStashes(f.root)).map(s => s.sha),
        action === 'applyStash' ? [stash.sha] : []);
    });
  }
}

test('overlapping staging and dirty editor guards stop Pop before a write', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'incoming');
  const stash = await f.stash('incoming');
  await assert.rejects(git.popStash(f.root, stash, paths => {
    assert.deepEqual(paths, ['file.txt']);
    throw Error('dirty editor');
  }), /dirty editor/);
  await f.write('file.txt', 'local');
  await f.run('add', '.');
  await assert.rejects(git.popStash(f.root, stash), /staged/i);
  assert.equal(await f.run('show', ':file.txt'), 'local');
  assert.equal(String(await f.read('file.txt')), 'local');
  assert.equal((await git.listStashes(f.root))[0].sha, stash.sha);
});

test('creation distinguishes an empty checkout from a matching stash name', async (t) => {
  const f = await fixture(t);
  const name = 'No local changes to save';
  let tagged;
  await f.write('file.txt', 'change');
  const result = await git.createStash(f.root, name, async s => {
    tagged = s.sha;
  });
  assert.equal(tagged, (await git.listStashes(f.root))[0].sha);
  assert.equal(result.kind, 'created');
  assert.equal((await git.createStash(f.root, name)).kind, 'empty');
});

test('Pop restores staged additions, deletions and renames', async t => {
  const f = await fixture(t);
  await f.write('gone', 'old');
  await f.run('add', 'gone');
  await f.run('commit', '-m', 'second');
  await f.run('mv', 'file.txt', 'renamed');
  await f.run('rm', 'gone');
  await f.write('added', 'index only');
  await f.run('add', 'added');
  const expected = await f.run('write-tree');
  const stash = await f.stash('operations');
  const files = await git.listStashFiles(f.root, stash);
  assert.equal(files.find(file => file.path === 'added').status, 'A');
  assert.equal(files.find(file => file.path === 'gone').status, 'D');
  await git.popStash(f.root, stash);
  assert.equal(await f.run('write-tree'), expected);
  await assert.rejects(f.read('gone'), { code: 'ENOENT' });
  assert.equal(String(await f.read('added')), 'index only');
  assert.equal(String(await f.read('renamed')), 'base\n');
});

test('the selected staged version previews and restores without changing the index', async t => {
  const f = await fixture(t);
  await f.write('file.txt', 'staged\n');
  await f.run('add', '.');
  await f.write('file.txt', 'base\n');
  const stash = await f.stash('stage');
  const [file] = await git.listStashFiles(f.root, stash);
  assert.equal(file.snapshot, 'staged');
  assert.equal(file.added, 1);
  assert.equal(await git.showStashFileContent(f.root, stash, file.path, file.snapshot), 'staged\n');
  const workflows = createStashWorkflows(git, { ensureSaved() {} });
  const prepared = await workflows.prepareFileApplication({
    stash, repoRoot: f.root, filePath: file.path, status: file.status, snapshot: file.snapshot
  });
  await workflows.applyStashFile(prepared);
  assert.equal(String(await f.read('file.txt')), 'staged\n');
  assert.equal(await f.run('show', ':file.txt'), 'base\n');
});

test('Pop restores a staged deletion and the untracked replacement separately', async t => {
  const f = await fixture(t);
  await f.run('rm', 'file.txt');
  await f.write('file.txt', 'replacement');
  await f.write('extra', 'another');
  const stash = await f.stash('replacement');
  const file = (await git.listStashFiles(f.root, stash)).find(row => row.path === 'file.txt');
  assert.equal(file.status, 'U');
  assert.equal(file.stagedVersion.status, 'D');
  await git.popStash(f.root, stash);
  assert.equal(await f.run('ls-files', 'file.txt'), '');
  assert.equal(String(await f.read('file.txt')), 'replacement');
  assert.equal(String(await f.read('extra')), 'another');
  assert.equal((await git.listStashes(f.root)).length, 0);
});

test('an unrelated staged edit survives a Pop conflict with normal Git conflict stages', async t => {
  const f = await fixture(t);
  await f.write('file.txt', 'stash\n');
  const stash = await f.stash('conflict');
  await f.write('file.txt', 'branch\n');
  await f.run('commit', '-am', 'branch');
  await f.write('other', 'local index');
  await f.run('add', 'other');
  await f.write('other', 'local disk');
  await assert.rejects(git.popStash(f.root, stash), /stash was kept/);
  assert.equal(await f.run('show', ':other'), 'local index');
  assert.equal(String(await f.read('other')), 'local disk');
  assert.equal((await git.listStashes(f.root))[0].sha, stash.sha);
  assert.equal(await f.run('show', ':2:file.txt'), 'branch\n');
  assert.equal(await f.run('show', ':3:file.txt'), 'stash\n');
});

test('Pop checks an index-only edit even with a clean index and retains an older stash', async t => {
  const f = await fixture(t);
  await f.write('file.txt', 'earlier');
  const earlier = await f.stash('earlier');
  await f.write('file.txt', 'stage');
  await f.run('add', '.');
  await f.write('file.txt', 'base\n');
  const current = await f.stash('index only');
  await git.popStash(f.root, current);
  assert.equal(await f.run('show', ':file.txt'), 'stage');
  assert.equal(String(await f.read('file.txt')), 'base\n');
  assert.deepEqual((await git.listStashes(f.root)).map(s => s.sha), [earlier.sha]);
});

test('Create clears saved untracked files and Pop restores them alongside unrelated work', async t => {
  const f = await fixture(t);
  await f.write('new [1].txt', 'untracked');
  const stash = await f.stash('new file');
  await assert.rejects(f.read('new [1].txt'), { code: 'ENOENT' });
  await f.write('file.txt', 'local staging');
  await f.run('add', 'file.txt');
  await f.write('file.txt', 'local disk');
  await git.popStash(f.root, stash);
  assert.equal(await f.run('show', ':file.txt'), 'local staging');
  assert.equal(String(await f.read('file.txt')), 'local disk');
  assert.equal(String(await f.read('new [1].txt')), 'untracked');
});

test('a queued Pop sees staged edits made after selection and follows a branch rename', async t => {
  const f = await fixture(t);
  await f.write('file.txt', 'saved');
  const stash = await f.stash('renamed upstream');
  await f.run('mv', 'file.txt', 'new.txt');
  await f.run('commit', '-m', 'renamed');
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const holder = git.mutate(f.root, async () => {
    entered.resolve();
    await resume.promise;
  });
  await entered.promise;
  const attempt = git.popStash(f.root, stash);
  try {
    await f.write('new.txt', 'pending');
    await f.run('add', 'new.txt');
  } finally {
    resume.resolve();
    await holder;
  }
  await assert.rejects(attempt, /Already staged: new.txt/);
  assert.equal(await f.run('show', ':new.txt'), 'pending');
  assert.equal(String(await f.read('new.txt')), 'pending');
  assert.equal((await git.listStashes(f.root))[0].sha, stash.sha);
});

test('Pop retains the stash when Git reports success without restoring the staged snapshot', async t => {
  const f = await fixture(t);
  await f.write('file.txt', 'saved');
  await f.run('add', 'file.txt');
  await f.write('file.txt', 'base\n');
  const stash = await f.stash('index');
  const faulty = createGitAdapter({
    execFile(executable, args, options, callback) {
      if (args.includes('apply')) {
        return childProcess.execFile(executable, ['--version'], options, callback);
      }
      return childProcess.execFile(executable, args, options, callback);
    }
  });
  await assert.rejects(faulty.popStash(f.root, stash), /Staging did not match/);
  assert.equal((await git.listStashes(f.root))[0].sha, stash.sha);
});
