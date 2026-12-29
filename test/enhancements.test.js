const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createGitAdapter } = require('../dist/adapters/git');
const { createChangeAdapter } = require('../dist/adapters/git/changes');
const { createRepositoryMetadata } = require('../dist/adapters/storage/metadata');

test('merge apply preserves unrelated working edits and staged index', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'ONE\ntwo\nthree\nfour\nfive\nsix\n');
  const stash = await f.stash('source');
  await f.write('other.txt', 'staged\n');
  await f.run('add', 'other.txt');
  const index = await f.run('write-tree');
  await f.write('file.txt', 'one\ntwo\nthree\nfour\nfive\nSIX\n');
  const change = await f.changes.prepareApply(await f.select(stash));

  assert.equal(change.conflicts.length, 0);

  await f.changes.apply(change.id, async () => {});

  assert.equal(await f.read('file.txt'), 'ONE\ntwo\nthree\nfour\nfive\nSIX\n');
  assert.equal(await f.run('write-tree'), index);
});

test('merge apply combines disjoint edits and preserves CRLF and the index', async (t) => {
  for (const setting of ['attributes', 'autocrlf']) {
    await t.test(setting, async (t) => {
      const f = await fixture(t);

      if (setting === 'attributes') {
        await f.write('.gitattributes', 'file.txt text eol=crlf\n');
        await f.run('add', '.gitattributes');
        await f.run('commit', '-m', 'configure checkout endings');
      } else {
        await f.run('config', 'core.autocrlf', 'true');
      }

      const contents = (first, last) => [first, 'two', 'three', 'four', 'five', last, ''].join('\r\n');
      await f.write('file.txt', contents('ONE', 'six'));
      const stash = await f.stash('first line');
      assert.equal(await f.run('show', `${stash.sha}:file.txt`), 'ONE\ntwo\nthree\nfour\nfive\nsix\n');

      await f.write('file.txt', contents('one', 'SIX'));
      await f.write('other.txt', 'staged\n');
      await f.run('add', 'other.txt');
      const index = await f.run('write-tree');
      const change = await f.changes.prepareApply(await f.select(stash));

      assert.deepEqual(change.conflicts, []);
      await f.changes.apply(change.id, async () => {});

      assert.equal(await f.read('file.txt'), contents('ONE', 'SIX'));
      assert.equal(await f.run('write-tree'), index);
    });
  }
});

test('single-file preparation scopes snapshots and transfers preserve unrelated entries and modes', async (t) => {
  for (const kind of ['apply', 'copy', 'move', 'remove']) {
    await t.test(kind, async (t) => {
      const f = await fixture(t);
      const makeStash = async (name, selected) => {
        if (selected) {
          await f.write('file.txt', 'source selected entry\n');
          await f.run('add', 'file.txt');
        }

        await f.write('other.txt', `${name} staged\n`);
        await f.run('add', 'other.txt');
        await f.run('update-index', '--chmod=+x', 'other.txt');
        await f.write('other.txt', `${name} working\n`);
        await f.write(`${name} extra.bin`, Buffer.from([0, name.length, 0xff]));

        return f.stash(name);
      };
      const source = await makeStash('source', true);
      const target = await makeStash('target', false);
      const selection = await f.select(source);
      const calls = [];
      const git = createGitAdapter({
        execFile(executable, args, options, callback) {
          calls.push(args.slice(1));
          return execFile(executable, args, options, callback);
        }
      });
      const changes = createChangeAdapter(git, async () => {});
      t.after(() => changes.dispose());
      const unrelated = async (stash) => Promise.all(
        [stash.sha, `${stash.sha}^2`, `${stash.sha}^3`].map(async (ref) => {
          const output = await f.run('ls-tree', '-r', '-z', ref);
          return output.split('\0').filter((line) => line && !line.endsWith('\tfile.txt'));
        })
      );
      const originals = await Promise.all([source, target].map(unrelated));
      const prepared = kind === 'apply' ? await changes.prepareApply(selection)
        : await changes.prepareTransfer(selection, kind, target.sha);

      assert.deepEqual(prepared.conflicts, []);
      const listings = calls.filter(([command]) => command === 'ls-tree');
      assert.ok(listings.length > 0);
      assert.ok(listings.every((args) => args.includes('--') && !args.includes('-r')));
      assert.ok(calls.every((args) => !args.includes('--numstat') && !args.includes('--batch')));
      const parentReads = calls.filter(([command]) => command === 'rev-list').map((args) => args.at(-1));
      assert.deepEqual(parentReads, kind === 'copy' || kind === 'move'
        ? [source.sha, target.sha] : [source.sha]);

      if (kind === 'apply') {
        await changes.apply(prepared.id, async () => {});
        assert.equal(await f.read('file.txt'), 'source selected entry\n');
        return;
      }

      await changes.publish(prepared.id);
      const after = await git.listStashes(f.root);
      assert.equal(after.length, 2);
      const updated = [source, target].map(({ message }) => after.find((stash) => stash.message === message));
      assert.deepEqual(await Promise.all(updated.map(unrelated)), originals);
      assert.equal(await f.run('rev-parse', `${updated[0].sha}:file.txt`),
        await f.run('rev-parse', `${kind === 'copy' ? source.sha : 'HEAD'}:file.txt`));
      assert.equal(await f.run('rev-parse', `${updated[1].sha}:file.txt`),
        await f.run('rev-parse', `${kind === 'remove' ? target.sha : source.sha}:file.txt`));
    });
  }
});

test('transfer refuses file and directory collisions before publication', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(path.join(f.root, 'collision'));
  await f.write('collision/nested.txt', 'nested');
  await f.run('add', 'collision/nested.txt');
  const directory = await f.stash('directory');
  await fs.rm(path.join(f.root, 'collision'), { recursive: true, force: true });
  await f.write('collision', 'file');
  await f.run('add', 'collision');
  const file = await f.stash('file');
  const before = await f.git.listStashes(f.root);

  for (const [source, name, target] of [
    [file, 'collision', directory],
    [directory, 'collision/nested.txt', file]
  ]) {
    const prepared = await f.changes.prepareTransfer(await f.select(source, name), 'copy', target.sha);
    await assert.rejects(f.changes.publish(prepared.id), /appears as both a file and as a directory/);
    await f.changes.cancel(prepared.id);
    assert.deepEqual(await f.git.listStashes(f.root), before);
    assert.deepEqual(await f.changes.recoveries(f.root), []);
  }
});

test('apply conflict is isolated until chosen, then writes markers without staging', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'incoming\n');
  const stash = await f.stash('source');
  await f.write('file.txt', 'current\n');
  const index = await f.run('write-tree');
  const change = await f.changes.prepareApply(await f.select(stash));

  assert.equal(change.conflicts.length, 1);
  assert.equal(change.conflicts[0].text, true);
  assert.equal(await f.read('file.txt'), 'current\n');

  await f.changes.apply(change.id, async () => {}, true);

  assert.match(await f.read('file.txt'), /<<<<<<< Current/);
  assert.equal(await f.run('write-tree'), index);
  assert.equal((await f.git.listStashes(f.root))[0].sha, stash.sha);
});

test('apply rechecks fingerprint and guard before writing', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'incoming\n');
  const stash = await f.stash('source');
  const change = await f.changes.prepareApply(await f.select(stash));
  await f.write('file.txt', 'later\n');

  await assert.rejects(
    f.changes.apply(change.id, async () => {}),
    /changed/
  );
  assert.equal(await f.read('file.txt'), 'later\n');

  const base = 'one\ntwo\nthree\nfour\nfive\nsix\n';
  await f.write('file.txt', base);
  const guarded = await f.changes.prepareApply(await f.select(stash));

  await assert.rejects(
    f.changes.apply(guarded.id, async () => {
      throw Error('dirty');
    }),
    /dirty/
  );
  assert.equal(await f.read('file.txt'), base);
});

test('copy combines disjoint changes, keeps source, metadata, and real index', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'ONE\ntwo\nthree\nfour\nfive\nsix\n');
  const source = await f.stash('source');
  await f.write('file.txt', 'one\ntwo\nthree\nfour\nfive\nSIX\n');
  const dest = await f.stash('destination');
  await f.metadata.setTags(['a', 'b']);
  await f.metadata.assign(f.root, source.sha, ['a']);
  await f.metadata.assign(f.root, dest.sha, ['b']);
  const status = await f.run('status', '--porcelain');
  const index = await f.run('write-tree');
  const change = await f.changes.prepareTransfer(await f.select(source), 'copy', dest.sha);

  assert.equal(change.conflicts.length, 0);

  await f.changes.publish(change.id);
  const list = await f.git.listStashes(f.root);

  assert.equal(list.length, 2);
  assert.ok(list.some((s) => s.sha === source.sha));

  const updated = list.find((s) => s.sha !== source.sha);

  assert.equal(
    await f.git.showStashFileContent(f.root, updated, 'file.txt'),
    'ONE\ntwo\nthree\nfour\nfive\nSIX\n'
  );

  await f.metadata.load(f.root, list);

  assert.ok(f.metadata.matches(source.sha, 'a'));
  assert.ok(f.metadata.matches(updated.sha, 'b'));
  assert.ok(!f.metadata.matches(updated.sha, 'a'));
  assert.equal(await f.run('status', '--porcelain'), status);
  assert.equal(await f.run('write-tree'), index);
});

test('move removes empty source only after destination exists and recovery restores it', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'source\n');
  const source = await f.stash('source');
  await f.write('other.txt', 'target\n');
  const dest = await f.stash('destination');
  const change = await f.changes.prepareTransfer(await f.select(source), 'move', dest.sha);
  await f.changes.publish(change.id);
  let list = await f.git.listStashes(f.root);

  assert.equal(list.length, 1);
  assert.equal(await f.git.showStashFileContent(f.root, list[0], 'file.txt'), 'source\n');

  const operations = await f.changes.recoveries(f.root);

  assert.equal(operations[0].status, 'complete');

  await f.changes.recover(f.root, operations[0].id);
  list = await f.git.listStashes(f.root);

  assert.ok(list.some((s) => s.sha === source.sha));
  assert.ok(list.some((s) => s.sha === dest.sha));
  assert.equal(list.length, 3);
});

test('transfer conflicts can cancel or resolve without changing originals prematurely', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'source\n');
  const source = await f.stash('source');
  await f.write('file.txt', 'destination\n');
  const dest = await f.stash('destination');
  const selection = await f.select(source);
  let change = await f.changes.prepareTransfer(selection, 'move', dest.sha);

  assert.equal(change.conflicts.length, 1);

  await f.changes.cancel(change.id);

  assert.deepEqual(
    (await f.git.listStashes(f.root)).map((s) => s.sha),
    [dest.sha, source.sha]
  );

  change = await f.changes.prepareTransfer(selection, 'copy', dest.sha);
  await fs.writeFile(change.conflicts[0].result, 'combined\n');
  await f.changes.resolve(change.id, 0, 'merged');
  await f.changes.publish(change.id);
  const list = await f.git.listStashes(f.root);

  assert.equal(await f.git.showStashFileContent(f.root, list[0], 'file.txt'), 'combined\n');
  assert.equal(list[1].sha, source.sha);
});

test('removal resets the selected file and preserves unrelated saved data', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'staged\n');
  await f.run('add', 'file.txt');
  await f.write('file.txt', 'unstaged\n');
  await f.write('extra.bin', Buffer.from([0, 255, 42]));
  await f.write('other.txt', 'keep\n');
  const source = await f.stash('source');
  const change = await f.changes.prepareTransfer(await f.select(source), 'remove');
  await f.changes.publish(change.id);
  const [updated] = await f.git.listStashes(f.root);

  assert.equal(
    await f.run('show', `${updated.sha}^2:file.txt`),
    'one\ntwo\nthree\nfour\nfive\nsix\n'
  );
  assert.equal(
    await f.git.showStashFileContent(f.root, updated, 'file.txt'),
    'one\ntwo\nthree\nfour\nfive\nsix\n'
  );
  assert.equal(await f.git.showStashFileContent(f.root, updated, 'other.txt'), 'keep\n');
  assert.deepEqual(
    await f.git.runGit(f.root, ['show', `${updated.sha}^3:extra.bin`], { binary: true }),
    Buffer.from([0, 255, 42])
  );

});

test('copy preserves staged versus unstaged layers across different bases', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'ONE\ntwo\nthree\nfour\nfive\nsix\n');
  await f.run('add', 'file.txt');
  await f.write('file.txt', 'ONE\ntwo\nthree\nfour\nfive\nSIX\n');
  const source = await f.stash('source');
  await f.write('other.txt', 'new base\n');
  await f.run('commit', '-am', 'advance');
  await f.write('other.txt', 'dest\n');
  const dest = await f.stash('destination');
  const change = await f.changes.prepareTransfer(await f.select(source), 'copy', dest.sha);
  await f.changes.publish(change.id);
  const [updated] = await f.git.listStashes(f.root);

  assert.equal(
    await f.run('show', `${updated.sha}^2:file.txt`),
    'ONE\ntwo\nthree\nfour\nfive\nsix\n'
  );
  assert.equal(
    await f.run('show', `${updated.sha}:file.txt`),
    'ONE\ntwo\nthree\nfour\nfive\nSIX\n'
  );
  assert.equal(
    await f.run('rev-parse', `${updated.sha}^1`),
    await f.run('rev-parse', `${dest.sha}^1`)
  );
});

test('repository metadata imports once, shares worktrees, and follows rename', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'source\n');
  const source = await f.stash('feature work');
  // Use fresh metadata directory to exercise migration.
  await fs.rm(path.join(await f.git.commonDirectory(f.root), 'git-stashes'), {
    recursive: true,
    force: true
  });
  const metadata = createRepositoryMetadata(f.git.commonDirectory, () => ['feature', 'work']);
  await metadata.load(f.root, [source]);

  assert.ok(metadata.matches(source.sha, 'feature'));
  assert.ok(metadata.matches(source.sha, 'work'));

  const tagId = metadata.getTagId('feature');
  await metadata.renameTag('feature', 'Feature renamed');

  assert.equal(metadata.getTagId('Feature renamed'), tagId);

  f.git.setRewriteListener(metadata.remap);
  await f.git.renameStash(f.root, source, 'new name');
  const [renamed] = await f.git.listStashes(f.root);
  await metadata.load(f.root, [renamed]);

  assert.ok(metadata.matches(renamed.sha, 'Feature renamed'));
  assert.equal(metadata.branch(renamed.sha), source.branch);

  // Git 2.32 cannot stash untracked nested worktree directories.
  const linked = await fs.mkdtemp(path.join(os.tmpdir(), 'stashes-linked-'));
  t.after(() => fs.rm(linked, { recursive: true, force: true }));
  await f.run('worktree', 'add', '-b', 'linked', linked);
  const another = createRepositoryMetadata(f.git.commonDirectory, () => []);
  await another.load(linked, [renamed]);

  assert.ok(another.matches(renamed.sha, 'work'));

  await f.write('file.txt', 'future\n');
  const future = await f.stash('feature work');
  await metadata.load(f.root, await f.git.listStashes(f.root));

  assert.ok(!metadata.matches(future.sha, 'work'));
});

test('concurrent metadata assignments from separate instances preserve both edits', async (t) => {
  const f = await fixture(t);
  await f.metadata.setTags(['one']);
  const second = createRepositoryMetadata(f.git.commonDirectory, () => []);
  await second.load(f.root, []);
  await Promise.all([
    f.metadata.assign(f.root, 'a'.repeat(40), ['one']),
    second.assign(f.root, 'b'.repeat(40), ['one'])
  ]);
  await f.metadata.load(f.root, []);

  assert.ok(f.metadata.matches('a'.repeat(40), 'one'));
  assert.ok(f.metadata.matches('b'.repeat(40), 'one'));
});

test('unresolved transfer cannot publish and deleted source cannot be moved', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'source\n');
  const source = await f.stash('source');
  await f.write('file.txt', 'target\n');
  const target = await f.stash('target');
  const change = await f.changes.prepareTransfer(await f.select(source), 'move', target.sha);

  await assert.rejects(f.changes.publish(change.id), /Resolve every conflict/);

  await fs.writeFile(change.conflicts[0].result, 'resolved\n');
  await f.changes.resolve(change.id, 0, 'merged');
  await f.git.dropStash(f.root, source);

  await assert.rejects(f.changes.publish(change.id), /no longer/);
  assert.equal((await f.git.listStashes(f.root))[0].sha, target.sha);
});

test('copy staged deletion and untracked replacement preserves separate snapshots', async (t) => {
  const f = await fixture(t);
  await f.run('rm', 'file.txt');
  await f.write('file.txt', 'untracked replacement\n');
  const source = await f.stash('source');
  await f.write('other.txt', 'destination\n');
  const target = await f.stash('target');
  const change = await f.changes.prepareTransfer(await f.select(source), 'copy', target.sha);

  assert.equal(change.conflicts.length, 0);

  await f.changes.publish(change.id);
  const [updated] = await f.git.listStashes(f.root);

  await assert.rejects(f.run('show', `${updated.sha}^2:file.txt`));
  await assert.rejects(f.run('show', `${updated.sha}:file.txt`));
  assert.equal(await f.run('show', `${updated.sha}^3:file.txt`), 'untracked replacement\n');
});

test('binary copy and special conflicts preserve exact bytes and explicit selection', async (t) => {
  const f = await fixture(t);
  const data = Buffer.from([0, 255, 200, 42]);
  await f.write('new.bin', data);
  const source = await f.stash('source');
  await f.write('other.txt', 'destination\n');
  const target = await f.stash('target');
  const change = await f.changes.prepareTransfer(
    await f.select(source, 'new.bin'),
    'copy',
    target.sha
  );
  await f.changes.publish(change.id);
  const [updated] = await f.git.listStashes(f.root);

  assert.deepEqual(
    await f.git.runGit(f.root, ['show', `${updated.sha}^3:new.bin`], { binary: true }),
    data
  );

  await f.write('new.bin', Buffer.from([0, 1]));
  const applied = await f.changes.prepareApply(await f.select(source, 'new.bin'));

  assert.equal(applied.conflicts[0].text, false);

  await f.changes.resolve(applied.id, 0, 'incoming');
  await f.changes.apply(applied.id, async () => {});

  assert.deepEqual(await fs.readFile(path.join(f.root, 'new.bin')), data);
});

test('renamed files move both paths and preserve executable mode', async (t) => {
  const f = await fixture(t);
  await f.run('mv', 'file.txt', 'renamed.txt');
  if (process.platform !== 'win32') {
    await fs.chmod(path.join(f.root, 'renamed.txt'), 0o755);
  }
  const source = await f.stash('rename');
  await f.write('other.txt', 'destination\n');
  const target = await f.stash('target');
  const change = await f.changes.prepareTransfer(
    await f.select(source, 'renamed.txt'),
    'move',
    target.sha
  );
  await f.changes.publish(change.id);
  const [updated] = await f.git.listStashes(f.root);

  await assert.rejects(f.run('show', `${updated.sha}:file.txt`));
  assert.equal(
    await f.run('show', `${updated.sha}:renamed.txt`),
    'one\ntwo\nthree\nfour\nfive\nsix\n'
  );

  if (process.platform !== 'win32') {
    assert.match(await f.run('ls-tree', updated.sha, 'renamed.txt'), /^100755/);
  }
});

test('publication failure retains originals and recovery remains available after restart', async (t) => {
  const f = await fixture(t);
  await f.write('file.txt', 'source\n');
  const source = await f.stash('source');
  await f.write('other.txt', 'destination\n');
  const target = await f.stash('target');
  const failing = createChangeAdapter(f.git, async () => {
    throw Error('metadata unavailable');
  });
  t.after(() => failing.dispose());
  const change = await failing.prepareTransfer(await f.select(source), 'move', target.sha);

  await assert.rejects(failing.publish(change.id), /needs review/);

  const list = await f.git.listStashes(f.root);

  assert.ok(list.some((s) => s.sha === source.sha));
  assert.ok(list.some((s) => s.sha === target.sha));
  assert.equal(list.length, 3);

  const restarted = createChangeAdapter(f.git, f.metadata.remap);
  t.after(() => restarted.dispose());
  const [operation] = await restarted.recoveries(f.root);

  assert.equal(operation.status, 'needs recovery');

  await restarted.recover(f.root, operation.id);

  assert.deepEqual(
    (await f.git.listStashes(f.root)).map((stash) => stash.sha),
    list.map((stash) => stash.sha),
    'Recovery retains the originals and replacement without duplicating entries'
  );
});

test('stale tag catalog edits cannot silently overwrite another window', async (t) => {
  const f = await fixture(t);
  await f.metadata.setTags(['first']);
  const other = createRepositoryMetadata(f.git.commonDirectory, () => []);
  await other.load(f.root, []);
  await f.metadata.setTags(['first', 'second']);

  await assert.rejects(other.setTags(['first', 'third']), /another window/);

  await other.load(f.root, []);

  assert.deepEqual(other.getTags(), ['first', 'second']);
});

test('renamed file merges unrelated old-path edits into destination when applying and copying', async (t) => {
  const f = await fixture(t);
  await f.run('mv', 'file.txt', 'renamed.txt');
  await f.write('renamed.txt', 'ONE\ntwo\nthree\nfour\nfive\nsix\n');
  const source = await f.stash('source');
  await f.write('file.txt', 'one\ntwo\nthree\nfour\nfive\nSIX\n');
  const apply = await f.changes.prepareApply(await f.select(source, 'renamed.txt'));

  assert.equal(apply.conflicts.length, 0);

  await f.changes.apply(apply.id, async () => {});

  assert.equal(await f.read('renamed.txt'), 'ONE\ntwo\nthree\nfour\nfive\nSIX\n');
  await assert.rejects(f.read('file.txt'), { code: 'ENOENT' });

  await fs.rm(path.join(f.root, 'renamed.txt'));
  await f.run('reset', '--hard', 'HEAD');
  await f.write('file.txt', 'one\ntwo\nthree\nfour\nfive\nSIX\n');
  const target = await f.stash('target');
  const copy = await f.changes.prepareTransfer(
    await f.select(source, 'renamed.txt'),
    'copy',
    target.sha
  );

  assert.equal(copy.conflicts.length, 0);

  await f.changes.publish(copy.id);
  const [updated] = await f.git.listStashes(f.root);

  assert.equal(
    await f.run('show', `${updated.sha}:renamed.txt`),
    'ONE\ntwo\nthree\nfour\nfive\nSIX\n'
  );
  await assert.rejects(f.run('show', `${updated.sha}:file.txt`));
});

test('transferring a staged deletion with unchanged untracked replacement retains destination edits', async (t) => {
  const f = await fixture(t);
  const base = await f.read('file.txt');
  await f.run('rm', 'file.txt');
  await f.write('file.txt', base);
  const source = await f.stash('source');
  await f.write('file.txt', 'destination edit\n');
  const target = await f.stash('target');
  const change = await f.changes.prepareTransfer(await f.select(source), 'copy', target.sha);

  assert.equal(change.conflicts.length, 0);

  await f.changes.publish(change.id);
  const [updated] = await f.git.listStashes(f.root);

  assert.equal(await f.run('show', `${updated.sha}^3:file.txt`), 'destination edit\n');
  await assert.rejects(f.run('show', `${updated.sha}:file.txt`));
});

/** Create a repository and adapters; dispose changes before removing the repository after the test. */
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stash-enhancements-'));
  const git = createGitAdapter();
  const metadata = createRepositoryMetadata(git.commonDirectory, () => []);
  const changes = createChangeAdapter(git, metadata.remap);
  git.setRewriteListener(metadata.remap);
  t.after(async () => {
    await changes.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const run = (...args) => git.runGit(root, args);
  const write = (name, data) => fs.writeFile(path.join(root, name), data);
  await run('init');
  await run('config', 'user.name', 'Test');
  await run('config', 'user.email', 'test@example.invalid');
  await run('config', 'core.autocrlf', 'false');
  await write('file.txt', 'one\ntwo\nthree\nfour\nfive\nsix\n');
  await write('other.txt', 'other\n');
  await run('add', '.');
  await run('commit', '-m', 'base');
  await metadata.load(root, []);
  const stash = async (name) => {
    await git.createStash(root, name);

    return (await git.listStashes(root))[0];
  };
  const select = async (stash, name = 'file.txt') => {
    const file = (await git.listStashFiles(root, stash)).find((f) => f.path === name);

    assert.ok(file);

    return {
      repoRoot: root,
      stash,
      filePath: file.path,
      snapshot: file.snapshot,
      status: file.status,
      oldPath: file.oldPath
    };
  };

  return {
    root,
    git,
    metadata,
    changes,
    run,
    write,
    stash,
    select,
    read: async (name) => fs.readFile(path.join(root, name), 'utf8')
  };
}

test('another host cannot push between selector verification and drop', async (t) => {
  const f = await fixture(t);
  // Git 2.32 cannot stash untracked nested worktree directories.
  const linked = await fs.mkdtemp(path.join(os.tmpdir(), 'stashes-linked-'));
  t.after(() => fs.rm(linked, { recursive: true, force: true }));
  await f.run('worktree', 'add', '-b', 'linked', linked);
  await f.write('file.txt', 'first');
  const original = await f.stash('first');
  await fs.writeFile(path.join(linked, 'file.txt'), 'second');
  const verified = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const host = createGitAdapter({
    execFile(executable, args, options, callback) {
      return execFile(executable, args, options, (...result) => {
        if (args[1] === 'rev-parse' && args[2] === '--verify' && args.at(-1) === original.selector) {
          verified.resolve();
          void resume.promise.then(() => callback(...result));
        } else {
          callback(...result);
        }
      });
    }
  });
  const drop = host.dropStash(f.root, original);

  try {
    await Promise.race([verified.promise, drop.then(() => assert.fail('verification bypassed'))]);
    await assert.rejects(f.git.createStash(linked, 'second'), { name: 'RepositoryBusyError' });
    await assert.rejects(f.git.popStash(f.root, original), { name: 'RepositoryBusyError' });
    assert.equal(await fs.readFile(path.join(linked, 'file.txt'), 'utf8'), 'second');
    assert.notEqual(await f.read('file.txt'), 'first');
  } finally {
    resume.resolve();
    await drop;
  }

  await f.git.createStash(linked, 'second');
  const list = await f.git.listStashes(f.root);
  assert.deepEqual(list.map((entry) => entry.title), ['second']);
});

for (const method of ['restore', 'merge']) {
  test(method + ' preserves private permissions', { skip: process.platform === 'win32' }, async (t) => {
    const f = await fixture(t);
    const file = path.join(f.root, 'file.txt');
    await f.write('file.txt', 'saved');
    const stash = await f.stash('private');
    await fs.chmod(file, 0o600);
    await applySelected(f, method, await f.select(stash));
    assert.equal(await f.read('file.txt'), 'saved');
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  });

  test(method + ' restores a case-only rename exactly once', async (t) => {
    const f = await fixture(t);
    await f.run('config', 'core.ignorecase', 'false');
    await f.run('mv', 'file.txt', 'temp.txt');
    await f.run('mv', 'temp.txt', 'FILE.txt');
    await f.write('FILE.txt', 'ONE\ntwo\nthree\nfour\nfive\nsix\n');
    await f.run('add', 'FILE.txt');
    // Construct a stash from a case-sensitive index even on a folding volume.
    const tree = (await f.run('write-tree')).trim();
    const staged = (await f.run('commit-tree', tree, '-p', 'HEAD', '-m', 'index')).trim();
    const sha = (await f.run('commit-tree', tree, '-p', 'HEAD', '-p', staged, '-m', 'case')).trim();
    await f.run('stash', 'store', '-m', 'case', sha);
    await fs.rm(path.join(f.root, 'FILE.txt'));
    await f.run('reset', '--hard', 'HEAD');
    const [stash] = await f.git.listStashes(f.root);
    const selected = await f.select(stash, 'FILE.txt');
    assert.equal(selected.status, 'R');
    const index = await f.run('write-tree');
    await applySelected(f, method, selected);
    const names = await fs.readdir(f.root);
    assert.ok(names.includes('FILE.txt'));
    assert.ok(!names.includes('file.txt'));
    assert.match(await f.read('FILE.txt'), /^ONE/);
    assert.equal(await f.run('write-tree'), index);
    assert.equal((await f.git.listStashes(f.root))[0].sha, stash.sha);
  });
}

async function applySelected(f, method, selection) {
  if (method === 'restore') {
    const { stash, filePath, status, oldPath } = selection;
    await f.git.applyStashFile(f.root, stash, filePath, status, oldPath);
  } else {
    const prepared = await f.changes.prepareApply(selection);
    assert.deepEqual(prepared.conflicts, []);
    await f.changes.apply(prepared.id, async () => {});
  }
}

test('both file workflows respect umask and existing executable restrictions', {
  skip: process.platform === 'win32'
}, async (t) => {
  const original = process.umask();
  t.after(() => process.umask(original));

  for (const method of ['restore', 'merge']) {
    const f = await fixture(t);
    const file = path.join(f.root, 'tool.sh');
    await f.write('tool.sh', 'echo saved\n');
    await fs.chmod(file, 0o755);
    const stash = await f.stash('executable');
    const selected = await f.select(stash, 'tool.sh');
    for (const mask of [0o022, 0o077]) {
      process.umask(mask);
      await applySelected(f, method, selected);
      assert.equal((await fs.stat(file)).mode & 0o777, 0o755 & ~mask);
      await fs.rm(file);
    }
    process.umask(0o022);
    await f.write('tool.sh', 'echo saved\n');
    await fs.chmod(file, 0o700);
    await applySelected(f, method, selected);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o700);
  }
});

test('dirty aliases block writes while distinct case-sensitive files remain independent', async (t) => {
  const { createDirtyFiles } = require('../dist/adapters/vscode/dirtyFiles');
  const f = await fixture(t);
  const name = 'File.txt';
  const alternate = path.join(f.root, name);
  const guard = createDirtyFiles({
    textDocuments: [{ isDirty: true, uri: { scheme: 'file', fsPath: alternate } }]
  });
  const check = () => guard.ensureSaved(f.root, ['file.txt']);
  if (await fs.stat(alternate).catch(() => undefined)) {
    assert.throws(check, /unsaved/);
  } else {
    await f.write(name, 'separate file');
    assert.doesNotThrow(check);
  }
});

test('interruption before publication retains original bytes and removes temporary files', async (t) => {
  const { replaceFile } = require('../dist/adapters/git/worktree');
  const f = await fixture(t);
  const target = path.join(f.root, 'FILE.txt');
  const source = path.join(f.root, 'file.txt');
  const original = await f.read('file.txt');
  const rename = fs.rename;
  const patch = t.mock.method(fs, 'rename', async (from, to) => {
    if (path.basename(from) === 'content') {
      throw new Error('interrupted publication');
    }
    return rename(from, to);
  });
  await assert.rejects(replaceFile(target, source, Buffer.from('new'), '100644', async () => {}),
    /interrupted publication/);
  patch.mock.restore();
  const files = await fs.readdir(f.root);
  assert.equal(files.filter((name) => name.toLowerCase() === 'file.txt').length, 1);
  assert.equal(await f.read(files.includes('FILE.txt') ? 'FILE.txt' : 'file.txt'), original);
  assert.ok(files.every((name) => !name.startsWith('.git-stashes-')));
});

test('disposal during a queued merge prevents late writes after the queue resumes', async (t) => {
  const f = await fixture(t);
  const original = await f.read('file.txt');
  await f.write('file.txt', 'queued');
  const stash = await f.stash('queued');
  const prepared = await f.changes.prepareApply(await f.select(stash));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const blocker = f.git.mutate(f.root, async () => {
    entered.resolve();
    await release.promise;
  });
  await Promise.race([entered.promise, blocker]);
  try {
    const rejected = assert.rejects(f.changes.apply(prepared.id, async () => {}), /expired/);
    await f.changes.dispose();
    release.resolve();
    await rejected;
    assert.equal(await f.read('file.txt'), original);
  } finally {
    release.resolve();
    await blocker;
  }
});

test('staged-only apply merges into disk and transfers preserve a changed destination base', async t => {
  const f = await fixture(t);
  const base = await f.read('file.txt');
  await f.write('file.txt', base.replace('one', 'ONE'));
  await f.run('add', 'file.txt');
  await f.write('file.txt', base);
  const source = await f.stash('index only');
  const selected = await f.select(source);
  assert.equal(selected.snapshot, 'staged');
  const changed = base.replace('six', 'SIX');
  await f.write('file.txt', changed);
  await f.run('commit', '-am', 'different base');
  const index = await f.run('write-tree');
  const applied = await f.changes.prepareApply(selected);
  assert.deepEqual(applied.conflicts, []);
  await f.changes.apply(applied.id, async () => {});
  assert.equal(await f.read('file.txt'), changed.replace('one', 'ONE'));
  assert.equal(await f.run('write-tree'), index);
  const final = changed.replace('four', 'FOUR');
  await f.write('file.txt', final);
  const target = await f.stash('target');
  const copy = await f.changes.prepareTransfer(selected, 'copy', target.sha);
  assert.deepEqual(copy.conflicts, []);
  await f.changes.publish(copy.id);
  const [dest, original] = await f.git.listStashes(f.root);
  assert.equal(original.sha, source.sha);
  assert.equal(await f.run('show', dest.sha + '^2:file.txt'), changed.replace('one', 'ONE'));
  assert.equal(await f.run('show', dest.sha + ':file.txt'), final);
  const move = await f.changes.prepareTransfer(selected, 'move', dest.sha);
  await f.changes.publish(move.id);
  const entries = await f.git.listStashes(f.root);
  assert.equal(entries.length, 1);
  assert.equal(await f.run('show', entries[0].sha + '^2:file.txt'), changed.replace('one', 'ONE'));
  assert.equal(await f.run('write-tree'), index);
  assert.equal(await f.read('file.txt'), changed);
});

test('Move keeps the source when the published destination disappears before cleanup', async t => {
  const f = await fixture(t);
  await f.write('file.txt', 'new staged');
  await f.run('add', 'file.txt');
  await f.write('file.txt', await f.run('show', 'HEAD:file.txt'));
  const source = await f.stash('source');
  await f.write('other.txt', 'different');
  const destination = await f.stash('destination');
  const changes = createChangeAdapter(f.git, async (root, old, replacement) => {
    assert.equal(old, destination.sha);
    const entry = await f.git.uniqueEntry(root, replacement);
    await f.run('stash', 'drop', entry.selector);
  });
  t.after(() => changes.dispose());
  const move = await changes.prepareTransfer(await f.select(source), 'move', destination.sha);
  await assert.rejects(changes.publish(move.id), /needs review/);
  assert.deepEqual((await f.git.listStashes(f.root)).map(s => s.sha), [destination.sha, source.sha]);
  assert.equal((await f.changes.recoveries(f.root))[0].status, 'needs recovery');
});

test('removing a staged-only file keeps unrelated layers and recovery restores the original', async t => {
  const f = await fixture(t);
  const base = await f.read('file.txt');
  await f.write('file.txt', 'index only');
  await f.write('other.txt', 'index');
  await f.run('add', '.');
  await f.write('file.txt', base);
  await f.write('other.txt', 'final');
  const stash = await f.stash('remove staged');
  const selected = await f.select(stash);
  const change = await f.changes.prepareTransfer(selected, 'remove');
  await f.changes.publish(change.id);
  const [after] = await f.git.listStashes(f.root);
  assert.equal(await f.run('show', after.sha + '^2:file.txt'), base);
  assert.equal(await f.run('show', after.sha + '^2:other.txt'), 'index');
  assert.equal(await f.run('show', after.sha + ':other.txt'), 'final');
  await f.changes.recover(f.root, change.id);
  assert.equal((await f.git.listStashes(f.root))[0].sha, stash.sha);
});
