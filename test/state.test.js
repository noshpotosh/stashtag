const { test } = require('node:test');
const assert = require('node:assert/strict');
const { StashStore } = require('../dist/core/stashStore');
const {
  stashMatchesTag,
  normalizeTag,
  reorderTags,
  validateTag
} = require('../dist/core/domain/tags');
const { scheduler } = require('../dist/adapters/scheduler');

test('tag normalization, overlapping matches, and stable reordering', () => {
  assert.equal(normalizeTag(' [ＦＯＯ] '), 'foo');
  assert.ok(stashMatchesTag({ title: 'feature foo', branch: 'release' }, '[FOO]'));
  assert.ok(stashMatchesTag({ title: 'feature foo', branch: 'release' }, 'release'));
  assert.ok(!stashMatchesTag('anything', '[]'));
  assert.deepEqual(reorderTags(['a', 'b', 'c'], ['c'], 'a'), ['c', 'a', 'b']);
  assert.deepEqual(reorderTags(['a', 'b', 'c'], ['a', 'c'], undefined), ['b', 'a', 'c']);
});

test('latest repository refresh wins; bursts coalesce; errors are visible', async (t) => {
  const git = {};
  let repo = { repoRoot: 'A', name: 'A' };
  let finishA;
  let startedA;
  const started = new Promise((resolve) => {
    startedA = resolve;
  });
  const waiting = new Promise((resolve) => {
    finishA = resolve;
  });
  const calls = [];
  git.listStashes = async (root) => {
    calls.push(root);
    if (root === 'A') {
      startedA();
      await waiting;
    }

    return [{ sha: root, title: root }];
  };
  const store = new StashStore(
    git,
    { resolve: async () => repo },
    { getTags: () => [] },
    scheduler
  );
  t.after(() => store.dispose());
  const first = store.refresh();
  await started;
  repo = { repoRoot: 'B', name: 'B' };
  await Promise.all([store.refresh(), store.refresh(), store.refresh()]);
  finishA();
  await first;

  assert.equal(store.repoRoot, 'B');
  assert.equal(store.stashes[0].sha, 'B');
  assert.deepEqual(calls, ['A', 'B']);

  git.listStashes = async () => {
    throw new Error('permission denied');
  };
  await store.refresh();

  assert.equal(store.error, 'permission denied');
  assert.equal(store.stashes.length, 0);

  repo = undefined;
  await store.refresh();

  assert.equal(store.repoRoot, undefined);
  assert.equal(store.error, undefined);
});

test('file cache deduplicates by captured repository and SHA, retries errors', async (t) => {
  const git = {};
  const store = new StashStore(
    git,
    { resolve: async () => undefined },
    { getTags: () => [] },
    scheduler
  );
  t.after(() => store.dispose());
  const calls = [];
  const pending = deferred();
  git.listStashFiles = (root, sha) => {
    calls.push([root, sha]);

    return pending.promise;
  };
  const stash = { sha: 'first' };
  const first = store.loadStashFiles(stash, 'A');
  const duplicate = store.loadStashFiles(stash, 'A');

  assert.deepEqual(calls, [['A', 'first']]);

  const files = [{ path: 'first.txt' }];
  pending.resolve(files);

  assert.deepEqual(await Promise.all([first, duplicate]), [files, files]);
  assert.deepEqual(await store.loadStashFiles(stash, 'A'), files);
  assert.equal(calls.length, 1, 'Successful loads remain cached');

  git.listStashFiles = async (root, sha) => {
    calls.push([root, sha]);

    return [{ path: `${root}/${sha}` }];
  };

  assert.deepEqual(await store.loadStashFiles(stash, 'B'), [{ path: 'B/first' }]);
  assert.deepEqual(await store.loadStashFiles({ sha: 'second' }, 'A'), [{ path: 'A/second' }]);
  assert.deepEqual(calls, [['A', 'first'], ['B', 'first'], ['A', 'second']]);

  git.listStashFiles = async (root, sha) => {
    calls.push([root, sha]);
    throw new Error('file read failed');
  };

  await assert.rejects(store.loadStashFiles(stash, 'C'), /file read failed/);
  await assert.rejects(store.loadStashFiles(stash, 'C'), /file read failed/);
  assert.deepEqual(calls.slice(3), [['C', 'first'], ['C', 'first']]);
});

test('background refresh retains existing stash data while loading', async (t) => {
  const started = deferred();
  const pending = deferred();
  const git = {
    listStashes: () => {
      started.resolve();

      return pending.promise;
    },
    listStashFiles: async () => []
  };
  const store = new StashStore(
    git,
    { resolve: async () => ({ repoRoot: 'A', name: 'A' }) },
    { getTags: () => ['feature'] },
    scheduler
  );
  t.after(() => store.dispose());
  store.repoRoot = 'A';
  store.stashes = [{ sha: 'identity', title: 'feature work' }];
  const refreshed = store.refresh();
  await started.promise;

  assert.equal(store.loading, true);
  assert.equal(store.stashes[0].sha, 'identity');

  pending.resolve(store.stashes);
  await refreshed;
});

test('disposal resolves scheduled and in-flight waiters and suppresses late results', async () => {
  let callback;
  let finish;
  const schedule = {
    schedule(fn) {
      callback = fn;

      return {
        dispose() {
          callback = undefined;
        }
      };
    }
  };
  const git = {
    listStashes: () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  };
  const create = () =>
    new StashStore(
      git,
      { resolve: async () => ({ repoRoot: 'A', name: 'A' }) },
      { getTags: () => [] },
      schedule
    );
  const first = create();
  const pending = first.refresh();
  first.dispose();
  first.dispose();
  await pending;

  assert.equal(callback, undefined);

  const second = create();
  let events = 0;
  second.onDidChange(() => events++);
  const active = second.refresh();
  callback();
  await Promise.resolve();
  second.dispose();
  await active;
  const count = events;
  finish([{ sha: 'late' }]);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(events, count);
  assert.deepEqual(second.stashes, []);

  await second.refresh();
});

test('stores and subscriptions are isolated', async (t) => {
  const git = { listStashes: async (root) => [{ sha: root }] };
  const create = (root) =>
    new StashStore(
      git,
      { resolve: async () => ({ repoRoot: root, name: root }) },
      { getTags: () => [] },
      scheduler
    );
  const a = create('A');
  const b = create('B');
  t.after(() => {
    a.dispose();
    b.dispose();
  });
  let changes = 0;
  const subscription = a.onDidChange(() => changes++);
  await Promise.all([a.refresh(), b.refresh()]);

  assert.equal(a.stashes[0].sha, 'A');
  assert.equal(b.stashes[0].sha, 'B');

  subscription.dispose();
  const before = changes;
  await a.refresh();

  assert.equal(changes, before);
});

test('tag validation retains empty, length, and normalized duplicate checks', () => {
  assert.equal(validateTag('  ', []), 'Enter some text');
  assert.equal(validateTag('x'.repeat(80), []), undefined);
  assert.equal(validateTag('x'.repeat(81), []), 'Keep tags under 80 characters');
  assert.equal(validateTag('[ＦＯＯ]', ['foo']), 'That tag already exists');
  assert.equal(validateTag(' bar ', ['foo']), undefined);
});

/** Let tests release asynchronous work explicitly instead of depending on elapsed time. */
function deferred() {
  let resolve;
  const promise = new Promise((complete) => {
    resolve = complete;
  });

  return { promise, resolve };
}
