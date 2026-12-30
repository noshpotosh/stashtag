const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createGitAdapter } = require('../dist/adapters/git');
const { createChangeAdapter } = require('../dist/adapters/git/changes');
const { createRecoveryMaintenance } = require('../dist/adapters/git/maintenance');
const { createRecoveryStore, DAY_MS } = require('../dist/adapters/git/recovery');
const {
  markTransferResults, abandonedTransferResults, claimTransferNotification
} = require('../dist/adapters/git/transferResults');
const { createRepositoryMetadata } = require('../dist/adapters/storage/metadata');
const { localOwner } = require('../dist/adapters/storage/ownedLock');
const { createRecoveryCommands } = require('../dist/presentation/commands/recovery');

test('two metadata windows break one dead lock and retain both edits', async (t) => {
  const root = await temp(t);
  const repo = () => Promise.resolve(root);
  const entered = [];
  const dead = await deadOwner();
  let release;
  const barrier = new Promise((resolve) => { release = resolve; });
  const options = {
    confirm: async () => {
      entered.push(true);
      if (entered.length === 2) {
        release();
      }
      await barrier;
      return true;
    },
    locked: (lock) => new Error(lock)
  };
  const first = createRepositoryMetadata(repo, () => [], options);
  const second = createRepositoryMetadata(repo, () => [], options);
  await first.load(root, []);
  await first.setTags(['one', 'two']);
  await second.load(root, []);
  const lock = path.join(root, 'git-stashes', 'metadata.lock');
  await fs.writeFile(lock, JSON.stringify(dead));
  await Promise.all([
    first.assign(root, 'a'.repeat(40), ['one']),
    second.assign(root, 'b'.repeat(40), ['two'])
  ]);
  await first.load(root, []);

  assert.equal(first.matches('a'.repeat(40), 'one'), true);
  assert.equal(first.matches('b'.repeat(40), 'two'), true);
  assert.equal(entered.length, 2);
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
});

test('live, suspended, remote, and legacy metadata locks survive timeouts', async (t) => {
  const root = await temp(t);
  const contender = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  await once(contender, 'spawn');
  t.after(() => contender.kill('SIGKILL'));
  const live = localOwner();
  const dead = await deadOwner();
  const locks = [
    ['live', JSON.stringify(live)], ['remote', JSON.stringify({ ...dead, hostname: 'other-host' })],
    ['legacy', '']
  ];
  if (process.platform !== 'win32') {
    process.kill(contender.pid, 'SIGSTOP');
    locks.push(['suspended', JSON.stringify({ ...live, pid: contender.pid, createdAt: Date.now() - DAY_MS })]);
  }
  await Promise.all(locks.map(async ([name, contents]) => {
    const common = path.join(root, name);
    const options = {
      confirm: async () => assert.fail('Unverifiable owner must not prompt to break'),
      locked: (file) => new Error(file)
    };
    const metadata = createRepositoryMetadata(async () => common, () => [], options);
    await metadata.load(common, []);
    const file = path.join(common, 'git-stashes', 'metadata.lock');
    await fs.writeFile(file, contents);
    await assert.rejects(metadata.setTags(['new']), (error) => error.message === file);
    assert.equal(await fs.readFile(file, 'utf8'), contents);
  }));
});

test('a stale confirmation cannot remove the writer that replaced the dead owner', async (t) => {
  const root = await temp(t);
  const metadata = createRepositoryMetadata(async () => root, () => [], {
    confirm: async (lock) => {
      await fs.unlink(lock);
      await fs.writeFile(lock, JSON.stringify(live));
      return true;
    },
    locked: () => new Error('still locked')
  });
  const live = localOwner();
  await metadata.load(root, []);
  const lock = path.join(root, 'git-stashes', 'metadata.lock');
  await fs.writeFile(lock, JSON.stringify(await deadOwner()));

  await assert.rejects(metadata.setTags(['new']), /still locked/);
  assert.deepEqual(JSON.parse(await fs.readFile(lock, 'utf8')), live);
});

test('retention across worktrees keeps selected history and prunes external drops', async (t) => {
  const f = await repository(t);
  await f.metadata.setTags(['keep']);
  await f.metadata.assign(f.root, f.stash.sha, ['keep']);
  f.git.setRewriteListener(f.metadata.remap);
  await f.git.renameStash(f.root, f.stash, 'replacement');
  const [replacement] = await f.git.listStashes(f.root);
  const journalDirectory = path.join(await f.metadata.directory(f.root), 'operations');
  const [id] = (await fs.readdir(journalDirectory)).map((file) => file.slice(0, -5));
  const entry = await f.recovery.read(f.root, id);
  assert.ok(entry.journal.completedAt > 0);
  assert.equal(f.metadata.identity(replacement.sha), f.stash.sha);

  const common = await f.git.commonDirectory(f.root);
  const worktree = path.join(f.parent, 'linked');
  await f.git.runGit(f.root, ['worktree', 'add', '--detach', worktree]);
  assert.equal(await f.git.commonDirectory(worktree), common);
  const cutoff = Date.now() - 30 * DAY_MS;
  await saveJournal(f, 'aa', 'complete', cutoff);
  await saveJournal(f, 'bb', 'complete', cutoff + 60_000);
  await saveJournal(f, 'cc', 'prepared', cutoff - DAY_MS);
  await saveJournal(f, 'dd', 'published', cutoff - DAY_MS);
  await saveJournal(f, 'ee', 'needs recovery', cutoff - DAY_MS);
  await saveJournal(f, 'ff', 'originals restored', cutoff - DAY_MS);
  const legacy = await saveJournal(f, '111', 'complete', cutoff - DAY_MS);
  delete legacy.completedAt;
  const legacyFile = path.join(journalDirectory, '111.json');
  await fs.writeFile(legacyFile, JSON.stringify(legacy));
  await fs.utimes(legacyFile, new Date(cutoff - DAY_MS), new Date(cutoff - DAY_MS));
  const orphan = 'refs/git-stashes/recovery/222/original-0';
  const invalidFile = path.join(journalDirectory, '333.json');
  const unrelated = await f.makeStash('external drop');
  await f.metadata.assign(f.root, unrelated.sha, ['keep']);
  await f.git.runGit(worktree, ['stash', 'drop', unrelated.selector]);
  await f.git.runGit(f.root, ['update-ref', orphan, unrelated.sha]);
  await fs.writeFile(invalidFile, '{ malformed');

  const preview = await f.maintenance.preview(worktree, cutoff);
  assert.deepEqual(preview.candidates.map(({ id }) => id).sort(), ['111', 'aa', 'ee', 'ff']);
  assert.deepEqual(preview.active.sort(), ['cc', 'dd']);
  assert.deepEqual(preview.malformed, ['333.json']);
  assert.deepEqual(preview.orphaned, ['222']);
  const disabled = await f.maintenance.run(worktree, undefined);
  assert.equal(disabled.removed, 0);
  assert.equal(disabled.inventoryIncomplete, true);
  assert.equal(disabled.pruned, 0);
  assert.equal((await f.maintenance.run(worktree, cutoff)).removed, 2);
  assert.equal(await fs.readFile(invalidFile, 'utf8'), '{ malformed');
  assert.ok(await f.recovery.read(worktree, 'ee'));
  assert.ok(await f.recovery.read(worktree, 'ff'));

  const changes = createChangeAdapter(f.git, f.metadata.remap);
  await changes.recover(worktree, id);
  await f.metadata.load(f.root, await f.git.listStashes(f.root));
  assert.ok((await f.git.listStashes(f.root)).some(({ sha }) => sha === f.stash.sha));
  assert.equal(f.metadata.matches(f.stash.sha, 'keep'), true);
  assert.equal(f.metadata.identity(f.stash.sha), f.metadata.identity(replacement.sha));

  await fs.unlink(invalidFile);
  assert.equal((await f.maintenance.run(worktree, cutoff)).pruned, 0);
  await f.git.runGit(f.root, ['update-ref', '-d', orphan, unrelated.sha]);
  const unavailable = createRecoveryMaintenance({
    ...f.git,
    async listStashes() {
      throw new Error('stash inventory unavailable');
    }
  }, f.metadata.prune);
  const incomplete = await unavailable.run(worktree, cutoff);
  assert.equal(incomplete.inventoryIncomplete, true);
  assert.equal(incomplete.pruned, 0);
  assert.equal((await f.maintenance.run(worktree, cutoff)).pruned, 1);
  await f.metadata.load(f.root, await f.git.listStashes(f.root));
  assert.deepEqual(f.metadata.getTags(), ['keep']);
  assert.equal(f.metadata.matches(unrelated.sha, 'keep'), false);

  const oldPlan = await f.maintenance.preview(worktree, cutoff);
  await saveJournal(f, 'ee', 'published', cutoff - DAY_MS);
  const manual = await f.maintenance.run(worktree, cutoff, oldPlan.candidates);
  assert.equal(manual.removed, 1);
  assert.deepEqual(manual.skipped, ['ee']);
  assert.equal((await f.recovery.read(worktree, 'ee')).journal.status, 'published');
});

test('cleanup refuses changed refs and retries after an interrupted deletion', async (t) => {
  const f = await repository(t);
  const cutoff = Date.now();
  const journal = await saveJournal(f, 'aa', 'complete', cutoff - DAY_MS);
  const prefix = 'refs/git-stashes/recovery/aa/';
  const originalRef = prefix + 'original-0';
  const replacementRef = prefix + 'replacement-0';
  const unexpected = await f.makeStash('unexpected');
  journal.replacements.push({ sha: unexpected.sha, message: unexpected.message, original: f.stash.sha });
  await f.recovery.prepare(f.root, journal);
  await f.git.runGit(f.root, ['update-ref', originalRef, unexpected.sha]);
  assert.deepEqual((await f.maintenance.run(f.root, cutoff)).skipped, ['aa']);
  assert.ok(await f.recovery.read(f.root, 'aa'));
  await f.git.runGit(f.root, ['update-ref', originalRef, f.stash.sha]);

  const racing = createRecoveryMaintenance({
    ...f.git,
    async runGit(root, args, options) {
      if (args.join(' ') === 'update-ref --stdin') {
        await f.git.runGit(root, ['update-ref', replacementRef, f.stash.sha]);
      }

      return f.git.runGit(root, args, options);
    }
  }, f.metadata.prune);
  await assert.rejects(racing.run(f.root, cutoff), /is at .* but expected/);
  const refs = (await f.recovery.inventory(f.root)).refs.get('aa');
  assert.equal(refs.get(originalRef).sha, f.stash.sha);
  assert.equal(refs.get(replacementRef).sha, f.stash.sha);
  await f.git.runGit(f.root, ['update-ref', replacementRef, unexpected.sha]);

  let interrupted = false;
  const maintenance = createRecoveryMaintenance({
    ...f.git,
    async runGit(root, args, options) {
      const output = await f.git.runGit(root, args, options);
      if (!interrupted && args.join(' ') === 'update-ref --stdin') {
        interrupted = true;
        throw new Error('interrupted after ref deletion');
      }
      return output;
    }
  }, f.metadata.prune);
  await assert.rejects(maintenance.run(f.root, cutoff), /interrupted/);
  assert.ok(await f.recovery.read(f.root, 'aa'));
  assert.equal((await f.recovery.inventory(f.root)).refs.has('aa'), false);
  assert.equal((await maintenance.run(f.root, cutoff)).removed, 1);
  assert.equal(await f.recovery.read(f.root, 'aa'), undefined);
});

test('manual cleanup stays bound to the previewed repository and confirms each sensitive state', async () => {
  let root = '/selected/repo';
  const selected = root;
  const statuses = ['complete', 'needs recovery', 'originals restored'];
  const calls = [];
  const ui = {
    window: {
      async showInputBox({ prompt, value }) {
        assert.equal(prompt, `Enter the minimum age in days for recovery operations in ${selected}.`);
        assert.equal(value, '30');
        return value;
      },
      async showWarningMessage(message, options, choice) {
        calls.push({ message, detail: options.detail });
        root = '/other/repo';
        return message.includes('still need recovery') ? undefined : choice;
      },
      async showInformationMessage(message, action) {
        assert.match(message, /^Removed 2 recovery operations and 0 stale stash records\. Skipped 1 reviewed operations\./);
        assert.match(message, /Preserved: 1 prepared or published, 1 newer than the cutoff, 0 malformed journals, 1 ref groups/);
        return action;
      },
      async showQuickPick(items, { title }) {
        assert.equal(title, `Skipped recovery items for ${selected}`);
        assert.ok(items.some(({ label, description }) => label === 'confirmed-1' && description === 'Deletion declined'));
        assert.ok(items.some(({ label, description }) => label === 'orphan' && description === 'Ref group without a readable journal'));
      }
    }
  };
  const maintenance = {
    async preview(repo) {
      assert.equal(repo, selected);
      return {
        candidates: statuses.map((status, i) => ({ id: 'confirmed-' + i, status })),
        active: ['active'], recent: ['recent'], malformed: [], orphaned: ['orphan']
      };
    },
    async run(repo, cutoff, candidates) {
      assert.equal(repo, selected);
      assert.ok(cutoff < Date.now());
      assert.deepEqual(candidates.map(({ status }) => status), ['complete', 'originals restored']);
      return { removed: 2, skipped: [], pruned: 0 };
    }
  };
  await createRecoveryCommands(ui, maintenance, () => root, () => 30, DAY_MS).cleanUpRecoveryHistory();
  assert.equal(calls.length, 3);
  assert.match(calls[0].message, /selected\/repo/);
  assert.match(calls[0].detail, /Minimum age in days: 30/);
  assert.match(calls[0].detail, /1 complete, 1 needing recovery, 1 with originals restored/);
});

test('clean reload removes edited transfer results while abandoned results are reported once', async (t) => {
  const f = await repository(t);
  const destination = await f.makeStash('destination');
  const selection = { repoRoot: f.root, stash: f.stash, filePath: 'file.txt', status: 'M' };
  const changes = createChangeAdapter(f.git, f.metadata.remap);
  t.after(() => changes.dispose());
  const change = await changes.prepareTransfer(selection, 'copy', destination.sha);
  assert.ok(change.conflicts.length);
  const result = change.conflicts[0].result;
  const directory = path.dirname(result);
  const common = await f.git.commonDirectory(f.root);
  await fs.writeFile(result, 'saved edit\n');
  assert.equal((await abandonedTransferResults(common)).includes(directory), false);
  await changes.dispose();
  await assert.rejects(fs.stat(directory), { code: 'ENOENT' });

  const tempRoot = await temp(t);
  const previous = path.join(tempRoot, 'git-stashes-abandoned');
  const legacy = path.join(tempRoot, 'stashtag-merge-legacy');
  const live = path.join(tempRoot, 'stashtag-merge-live');
  const filename = '0-' + randomUUID() + '-result';
  await Promise.all([previous, legacy, live].map(async (dir) => {
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, filename), 'saved edit\n');
  }));
  await markTransferResults(live, common, [path.join(live, filename)]);
  await fs.writeFile(path.join(previous, '.transfer.json'), JSON.stringify({
    common, owner: await deadOwner(), results: [filename]
  }));
  assert.deepEqual(await abandonedTransferResults('/other/repo', tempRoot), []);
  assert.deepEqual(await abandonedTransferResults(common, tempRoot), [previous]);
  const release = await claimTransferNotification(previous, common);
  assert.ok(release);
  await release();
  assert.deepEqual(await abandonedTransferResults(common, tempRoot), [previous]);
  const claims = await Promise.all([
    claimTransferNotification(previous, common), claimTransferNotification(previous, common)
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.deepEqual(await abandonedTransferResults(common, tempRoot), []);
  assert.equal(await fs.readFile(path.join(previous, filename), 'utf8'), 'saved edit\n');
});

async function temp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stashtag-reliability-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function deadOwner() {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  return { ...localOwner(), pid: child.pid };
}

async function repository(t) {
  const parent = await temp(t);
  const root = path.join(parent, 'main');
  await fs.mkdir(root);
  const git = createGitAdapter();
  const run = (...args) => git.runGit(root, args);
  await run('init');
  await run('config', 'user.name', 'Extension Test');
  await run('config', 'user.email', 'test@example.invalid');
  await fs.writeFile(path.join(root, 'file.txt'), 'base\n');
  await run('add', 'file.txt');
  await run('commit', '-m', 'base');
  async function makeStash(title) {
    await fs.writeFile(path.join(root, 'file.txt'), title + '\n');
    await run('stash', 'push', '-m', title);
    return (await git.listStashes(root))[0];
  }
  const stash = await makeStash('source');
  const metadata = createRepositoryMetadata(git.commonDirectory, () => []);
  await metadata.load(root, [stash]);

  return {
    parent, root, git, metadata, stash, makeStash,
    recovery: createRecoveryStore(git),
    maintenance: createRecoveryMaintenance(git, metadata.prune)
  };
}

async function saveJournal(f, id, status, completedAt) {
  const journal = {
    id, status, description: id, completedAt,
    originals: [{ sha: f.stash.sha, message: f.stash.message }], replacements: [], dropped: []
  };
  await f.recovery.prepare(f.root, journal);
  return journal;
}
