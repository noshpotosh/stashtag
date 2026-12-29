const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createStashWorkflows } = require('../dist/core/usecases/stashes');
const { createDirtyFiles } = require('../dist/adapters/vscode/dirtyFiles');
const { createWorkspaceState } = require('../dist/adapters/vscode/workspaceState');
const { createFileCommands } = require('../dist/presentation/commands/files');
const { createStashCommands } = require('../dist/presentation/commands/stashes');
const { createRepositoryCommands } = require('../dist/presentation/commands/repositories');
const { COMMANDS } = require('../dist/presentation/constants');
const { registerCommand } = require('../dist/presentation/commands/shared');

test('file confirmation cancellation and unsaved documents never mutate', async (t) => {
  const f = setup(t);
  const command = f.handlers.get(COMMANDS.restoreStashFile);
  await command(f.item);

  assert.equal(f.mutations.length, 0);

  f.vscode.window.showWarningMessage = async () => 'Apply File';
  f.vscode.workspace.textDocuments = [
    { isDirty: true, uri: { scheme: 'file', fsPath: path.resolve('/repo/A/file.txt') } }
  ];
  await command(f.item);

  assert.equal(f.mutations.length, 0);
  assert.match(f.messages.at(-1), /unsaved/);
});

test('file guard rechecks disk and dirty state after confirmation', async (t) => {
  const f = setup(t);
  const command = f.handlers.get(COMMANDS.restoreStashFile);
  f.vscode.window.showWarningMessage = async () => {
    f.git.fingerprint = async () => 'new snapshot';

    return 'Apply File';
  };
  await command(f.item);

  assert.equal(f.mutations.length, 0);
  assert.match(f.messages.at(-1), /changed while confirmation/);

  f.vscode.window.showWarningMessage = async () => {
    f.vscode.workspace.textDocuments = [
      { isDirty: true, uri: { scheme: 'file', fsPath: path.resolve('/repo/A/file.txt') } }
    ];

    return 'Apply File';
  };
  await command(f.item);

  assert.equal(f.mutations.length, 0);
  assert.match(f.messages.at(-1), /unsaved/);
});

test('file restore finishes while success and error notifications are pending', { timeout: 1000 }, async (t) => {
  const f = setup(t);
  const notification = Promise.withResolvers();
  t.after(() => notification.resolve());

  f.vscode.window.showWarningMessage = async () => 'Apply File';
  const notify = (message) => {
    f.messages.push(message);

    return notification.promise;
  };
  f.vscode.window.showInformationMessage = notify;
  f.vscode.window.showErrorMessage = notify;
  const command = f.handlers.get(COMMANDS.restoreStashFile);

  await command(f.item);
  assert.match(f.messages.at(-1), /^Applied file\.txt/);
  assert.equal(f.mutations.length, 1);

  f.git.applyStashFile = async () => {
    throw new Error('restore failed');
  };
  await command(f.item);
  assert.match(f.messages.at(-1), /Could not apply file\.txt: restore failed/);
});

test('repository picker persists choice and prompts cannot redirect captured actions', async (t) => {
  const f = setup(t);
  f.vscode.window.showQuickPick = async (choices) => choices[1];
  await f.handlers.get(COMMANDS.selectRepository)();

  assert.equal(f.state.get('gitStashes.repository'), '/repo/B');

  f.views[0].selection = [f.item];
  f.vscode.window.showQuickPick = async (choices) => {
    f.views[0].selection = [{ ...f.item, repoRoot: '/repo/B' }];

    return choices[0];
  };
  await f.handlers.get(COMMANDS.applyOrPopStash)();

  assert.equal(f.mutations[0].root, '/repo/A');
  assert.equal(f.mutations[0].stash.sha, f.item.stash.sha);
});

test('cancelled stash prompts never mutate and untrusted commands are blocked', async (t) => {
  const f = setup(t);
  f.vscode.window.showQuickPick = async () => undefined;
  for (const name of ['createStash', 'renameStash', 'dropStash', 'applyOrPopStash']) {
    await f.handlers.get(COMMANDS[name])(f.item);
  }

  assert.deepEqual(f.mutations, []);

  f.vscode.workspace.isTrusted = false;
  await f.handlers.get(COMMANDS.applyStash)(f.item);

  assert.deepEqual(f.mutations, []);
  assert.match(f.messages.at(-1), /Trust this workspace/);
});

test('concurrent repository picks share one prompt', async (t) => {
  const f = setup(t);
  let finish;
  let count = 0;
  f.vscode.window.showQuickPick = () => {
    count++;

    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const command = f.handlers.get(COMMANDS.selectRepository);
  const one = command();
  const two = command();
  await Promise.resolve();

  assert.equal(count, 1);

  finish({ repoRoot: '/repo/B' });
  await Promise.all([one, two]);

  assert.equal(f.state.get('gitStashes.repository'), '/repo/B');
});

test('file application keeps the prepared identity even if its source item changes', async (t) => {
  const f = setup(t);
  f.vscode.window.showWarningMessage = async () => {
    f.item.repoRoot = '/repo/B';
    f.item.stash.sha = 'b'.repeat(40);

    return 'Apply File';
  };
  await f.handlers.get(COMMANDS.restoreStashFile)(f.item);

  assert.equal(f.mutations[0].root, '/repo/A');
  assert.equal(f.mutations[0].stash.sha, 'a'.repeat(40));
});

/** Register fake command handlers and release each registration after the test. */
function setup(t) {
  const handlers = new Map();
  const messages = [];
  const state = new Map();
  const mutations = [];
  const views = [{ selection: [] }];
  const vscode = {
    ProgressLocation: { Notification: 1 },
    workspace: { isTrusted: true, textDocuments: [] },
    commands: {
      registerCommand: (id, fn) => {
        handlers.set(id, fn);

        return {
          dispose() {
            handlers.delete(id);
          }
        };
      },
      executeCommand: async () => {}
    },
    window: {
      showErrorMessage: async (message) => {
        messages.push(message);
      },
      showInformationMessage: async () => {},
      showWarningMessage: async () => undefined,
      showQuickPick: async (choices) => choices[0],
      showInputBox: async () => undefined,
      withProgress: async (options, fn) => fn()
    }
  };
  const git = {
    fingerprint: async () => 'snapshot',
    applyStashFile: async (root, stash, file, status, old, guard) => {
      await guard();
      mutations.push({ root, stash, file });
    },
    applyStash: async (root, stash) => {
      mutations.push({ root, stash });
    },
    popStash: async (root, stash) => {
      mutations.push({ root, stash });
    },
    dropStash: async (root, stash) => {
      mutations.push({ root, stash });
    },
    renameStash: async (root, stash) => {
      mutations.push({ root, stash });
    },
    createStash: async (root) => {
      mutations.push({ root });

      return '';
    }
  };
  const storage = createWorkspaceState({
    get: (key, fallback) => (state.has(key) ? state.get(key) : fallback),
    update: async (key, value) => {
      state.set(key, value);
    }
  });
  const repositories = {
    list: async () => [
      { repoRoot: '/repo/A', name: 'A' },
      { repoRoot: '/repo/B', name: 'B' }
    ],
    select: storage.setRepository,
    resolve: async () => ({ repoRoot: storage.getRepository() || '/repo/A', name: 'A' })
  };
  const workflows = createStashWorkflows(git, createDirtyFiles(vscode.workspace));
  const refresh = async () => {};
  const firstSelection = () => views[0].selection[0];
  const commands = {
    ...createFileCommands(vscode, workflows, { invalidate() {} }, refresh, firstSelection, {
      exists: async () => true
    }),
    ...createStashCommands(vscode, workflows, repositories, refresh, firstSelection),
    ...createRepositoryCommands(vscode, repositories, refresh)
  };
  for (const [name, command] of Object.entries(commands)) {
    const subscription = registerCommand(vscode, COMMANDS[name], command);
    t.after(() => subscription.dispose());
  }
  const item = {
    repoRoot: '/repo/A',
    stash: { sha: 'a'.repeat(40), title: 'chosen', selector: 'stash@{0}' },
    filePath: 'file.txt',
    status: 'M'
  };

  return {
    handlers,
    messages,
    state,
    mutations,
    vscode,
    git,
    item,
    views
  };
}

test('Retry keeps the captured SHA and repository through repeated contention', async (t) => {
  const f = setup(t);
  const { RepositoryBusyError } = require('../dist/core/domain/models');
  const attempts = [];
  f.git.popStash = async (root, stash) => {
    attempts.push([root, stash.sha]);
    if (attempts.length < 3) {
      throw new RepositoryBusyError('busy');
    }
  };
  f.vscode.window.showWarningMessage = async (message, action) => {
    f.item.repoRoot = '/repo/B';
    f.item.stash.sha = 'b'.repeat(40);
    return action;
  };
  await f.handlers.get(COMMANDS.popStash)(f.item);
  assert.deepEqual(attempts, Array(3).fill(['/repo/A', 'a'.repeat(40)]));
  assert.deepEqual(f.messages, []);
});

test('dismissed contention and partial Pop never repeat the operation', async (t) => {
  const f = setup(t);
  const { RepositoryBusyError } = require('../dist/core/domain/models');
  let attempts = 0;
  let prompts = 0;
  f.vscode.window.showWarningMessage = async () => {
    prompts++;
  };
  f.git.popStash = async () => {
    attempts++;
    if (attempts === 1) {
      throw new RepositoryBusyError('busy');
    }
    throw new Error('Changes were applied, but the stash was kept.');
  };
  const pop = f.handlers.get(COMMANDS.popStash);
  await pop(f.item);
  assert.equal(attempts, 1);
  assert.deepEqual(f.messages, []);
  await pop(f.item);
  assert.equal(attempts, 2);
  assert.equal(prompts, 1);
  assert.match(f.messages[0], /Changes were applied/);
});

test('a late Retry after disposal cannot restart a mutation', async (t) => {
  const f = setup(t);
  const { RepositoryBusyError } = require('../dist/core/domain/models');
  let active = true;
  f.vscode.isActive = () => active;
  f.vscode.window.showWarningMessage = async () => {
    active = false;
    return 'Retry';
  };
  let attempts = 0;
  f.git.popStash = async () => {
    if (++attempts === 1) {
      throw new RepositoryBusyError('busy');
    }
  };
  await f.handlers.get(COMMANDS.popStash)(f.item);
  assert.equal(attempts, 1);
});

function editor(name, save = true) {
  return {
    isDirty: true, version: 1, uri: { scheme: 'file', fsPath: path.resolve(name) },
    async save() {
      this.isDirty = !save;
      return save;
    }
  };
}

test('Create saves only approved repository documents and stops after a failed save', async t => {
  for (const answer of ['cancel', 'save', 'fail', 'late']) {
    const f = setup(t);
    const docs = [editor('/repo/A/file.txt'), editor('/repo/A/next', answer !== 'fail'), editor('/repo/B/other')];
    f.vscode.workspace.textDocuments = docs;
    f.vscode.window.showInputBox = async () => 'test';
    f.vscode.window.showWarningMessage = async (message, options, action) => {
      assert.match(message, /2 unsaved/);
      assert.doesNotMatch(options.detail, /other/);
      return answer === 'cancel' ? undefined : action;
    };
    f.git.createStash = async (root, message, callback, guard) => {
      if (answer === 'late') {
        docs.push(editor('/repo/A/new'));
      }
      guard();
      f.mutations.push(root);
      return { kind: 'created' };
    };
    await f.handlers.get(COMMANDS.createStash)();
    assert.equal(docs[2].isDirty, true);
    assert.equal(docs[0].isDirty, answer === 'cancel');
    assert.equal(f.mutations.length, answer === 'save' ? 1 : 0);
  }
});

test('dirty Pop lists affected paths and retries the captured selection only after saving', async t => {
  const f = setup(t);
  const docs = [editor('/repo/A/file.txt'), editor('/repo/A/other')];
  f.vscode.workspace.textDocuments = docs;
  f.git.popStash = async (root, stash, guard) => {
    guard(['file.txt']);
    f.mutations.push([root, stash.sha]);
  };
  f.vscode.window.showWarningMessage = async (_, options) => {
    if (options === 'Show Files') {
      return options;
    }
    assert.equal(options.detail, 'file.txt');
    f.item.repoRoot = '/repo/B';
    docs[0].isDirty = false;
    return 'Retry';
  };
  await f.handlers.get(COMMANDS.popStash)(f.item);
  assert.deepEqual(f.mutations, [['/repo/A', 'a'.repeat(40)]]);
  assert.equal(docs[1].isDirty, true);
});
