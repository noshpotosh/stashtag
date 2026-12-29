const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createMetadataWatcher } = require('../dist/adapters/storage/metadataWatcher');
const { createRepositoryTask } = require('../dist/adapters/git/maintenance');
const { registerCommands } = require('../dist/presentation/commands/shared');
const { COMMANDS } = require('../dist/presentation/constants');
const { createFileCommands } = require('../dist/presentation/commands/files');
const { createChangeCommands } = require('../dist/presentation/commands/changes');
const manifest = require('../package.json');

test('repository task retries lookup, execution and incomplete work on refresh', async () => {
  let lookups = 0;
  let attempts = 0;
  const task = createRepositoryTask(async () => {
    if (++lookups === 1) {
      throw new Error('directory lookup failed');
    }

    return '/common';
  }, async () => {
    if (++attempts === 1) {
      throw new Error('cleanup failed');
    }

    return attempts === 3;
  });

  await assert.rejects(task.run('/repo'), /directory lookup failed/);
  await assert.rejects(task.run('/repo'), /cleanup failed/);
  await task.run('/repo');
  await task.run('/repo');
  await task.run('/repo');

  assert.equal(lookups, 4);
  assert.equal(attempts, 3);
});

test('repository maintenance deduplicates overlapping linked worktree refreshes', async () => {
  const { promise: work, resolve: finish } = Promise.withResolvers();
  const { promise: started, resolve: start } = Promise.withResolvers();
  const roots = [];
  const task = createRepositoryTask(async () => '/common', async (root) => {
    roots.push(root);
    start();

    return work;
  });

  const first = task.run('/repo');
  await started;
  await Promise.all([task.run('/repo'), task.run('/linked')]);
  finish(false);
  await first;
  const retry = task.run('/linked');
  await retry;

  assert.deepEqual(roots, ['/repo', '/linked']);
});

test('disposing during repository lookup suppresses late maintenance', async () => {
  const { promise: lookup, resolve } = Promise.withResolvers();
  let attempts = 0;
  const task = createRepositoryTask(() => lookup, async () => {
    attempts++;

    return true;
  });

  const pending = task.run('/repo');
  task.dispose();
  task.dispose();
  resolve('/common');
  await pending;
  await task.run('/repo');

  assert.equal(attempts, 0);
});

test('metadata watcher switches roots, stops on removal, and disposes idempotently', async (t) => {
  const f = fixture(t);
  f.select('/a');
  await flush();
  const old = [...f.active.values()][0];
  f.select('/a');
  await flush();

  assert.equal(f.events.length, 1);

  f.select('/b');
  await flush();

  assert.deepEqual([...f.active.keys()], [path.join('/b', 'metadata.json')]);

  old();
  await flush();

  assert.ok(!f.events.includes('refresh'));

  [...f.active.values()][0]();
  await flush();

  assert.equal(f.events.filter((e) => e === 'refresh').length, 1);

  f.select(undefined);
  await flush();

  assert.equal(f.active.size, 0);

  f.watcher.dispose();
  f.watcher.dispose();

  assert.equal(f.subscribed, false);
});

test('metadata watcher ignores late setup and errors after switching or disposal', async (t) => {
  const pending = new Map();
  const f = fixture(t, {
    directory: (root) => new Promise((resolve, reject) => pending.set(root, { resolve, reject }))
  });
  f.select('/a');
  await flush();
  f.select('/b');
  await flush();
  pending.get('/a').resolve('/a');
  await flush();

  assert.equal(f.active.size, 0);

  pending.get('/b').resolve('/b');
  await flush();
  f.select('/c');
  await flush();
  f.watcher.dispose();
  pending.get('/c').reject(new Error('late'));
  await flush();

  assert.equal(f.active.size, 0);
  assert.deepEqual(f.errors, []);
});

test('metadata setup failure reports and retries, refresh failures report', async (t) => {
  let fail = true;
  const f = fixture(t, {
    directory: async (root) => {
      if (fail) {
        throw new Error('setup');
      }

      return root;
    },
    refresh: async () => {
      throw new Error('refresh');
    }
  });
  f.select('/a');
  await flush();

  assert.match(f.errors[0].message, /setup/);

  fail = false;
  f.select('/a');
  await flush();
  [...f.active.values()][0]();
  await flush();

  assert.match(f.errors[1].message, /refresh/);

  f.watcher.dispose();
});

test('command registration rejects duplicates before side effects and cleans partial failure', () => {
  const active = new Map();
  const ui = {
    commands: {
      registerCommand(id, fn) {
        if (id === COMMANDS.popStash) {
          throw new Error('registration failed');
        }
        active.set(id, fn);

        return {
          dispose() {
            active.delete(id);
          }
        };
      }
    }
  };

  assert.throws(
    () => registerCommands(ui, [{ refresh() {} }, { refresh() {} }]),
    /Duplicate command/
  );
  assert.equal(active.size, 0);
  assert.throws(
    () => registerCommands(ui, [{ refresh() {}, popStash() {} }]),
    /registration failed/
  );
  assert.equal(active.size, 0);

  const registration = registerCommands(ui, [{ refresh() {} }]);
  registration.dispose();
  registration.dispose();

  assert.equal(active.size, 0);
});

test('merge and snapshot restore have distinct command owners and preserve dispatch', async (t) => {
  const calls = [];
  const handlers = new Map();
  const selection = {
    repoRoot: '/a',
    stash: { sha: 'abc', selector: 'stash@{0}', title: 'saved' },
    filePath: 'a',
    status: 'M'
  };
  const ui = {
    workspace: { isTrusted: true },
    ProgressLocation: { Notification: 1 },
    commands: {
      registerCommand(id, handler) {
        handlers.set(id, handler);

        return { dispose() {} };
      }
    },
    window: {
      showWarningMessage: async () => 'Apply File',
      showInformationMessage: async () => {},
      showErrorMessage: async (error) => {
        throw new Error(error);
      },
      withProgress: async (_, fn) => fn()
    }
  };
  const files = createFileCommands(
    ui,
    {
      prepareFileApplication: async () => ({ paths: ['a'] }),
      applyStashFile: async () => calls.push('restore')
    },
    {},
    async () => {},
    () => selection,
    { exists: async () => true }
  );
  const changes = createChangeCommands(
    ui,
    {
      prepareApply: async () => ({ id: 'merge', conflicts: [] }),
      apply: async () => calls.push('merge'),
      cancel: async () => {}
    },
    { ensureSaved() {} },
    {},
    async () => {},
    () => selection,
    {}
  );

  const registration = registerCommands(ui, [files, changes]);
  t.after(() => registration.dispose());
  await handlers.get(COMMANDS.applyStashFile)(selection);
  await handlers.get(COMMANDS.restoreStashFile)(selection);

  assert.deepEqual(calls, ['merge', 'restore']);
});

test('command constants match every contributed public command', () => {
  assert.deepEqual(
    Object.values(COMMANDS).sort(),
    manifest.contributes.commands.map((c) => c.command).sort()
  );
});

/** Create a watcher with fake subscriptions and register cleanup even if an assertion fails. */
function fixture(t, options = {}) {
  let changed;
  const events = [];
  const errors = [];
  const active = new Map();
  const source = {
    repoRoot: undefined,
    onDidChange(fn) {
      changed = fn;

      return {
        dispose() {
          changed = undefined;
        }
      };
    }
  };
  const watcher = createMetadataWatcher({
    source,
    directory: async (root) => root,
    refresh: async () => events.push('refresh'),
    reportError: (error) => errors.push(error),
    watch(file, callback) {
      events.push(['watch', file]);
      active.set(file, callback);

      return {
        dispose() {
          events.push(['dispose', file]);
          active.delete(file);
        }
      };
    },
    ...options
  });
  t.after(() => watcher.dispose());

  return {
    source,
    watcher,
    events,
    errors,
    active,
    select(root) {
      source.repoRoot = root;
      changed?.();
    },
    get subscribed() {
      return Boolean(changed);
    }
  };
}

/** Drain pending watcher setup and refresh callbacks. */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}
