const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const vscode = require('vscode');

const REPOSITORY_DISCOVERY_ATTEMPTS = 50;
const REPOSITORY_POLL_MS = 100;
const STATS_POLL_ATTEMPTS = 50;
const STATS_POLL_MS = 20;
const LIFECYCLE_SETTLE_MS = 200;
const MERGE_EDITOR_SETTLE_MS = 500;
const CLEANUP_RETRIES = 6;

/** Exercise the selected extension in a disposable host and dispose test-owned providers and apps. */
exports.run = async () => {
  const extension = vscode.extensions.getExtension('Noshpotosh.stashtag');

  assert.ok(extension, 'Extension is installed');
  assert.equal(extension.packageJSON.contributes.configuration.properties['gitStashes.recoveryRetentionDays'].default, 30);
  assert.equal(extension.packageJSON.contributes.commands.find(
    ({ command }) => command === 'gitStashes.cleanUpRecoveryHistory'
  ).title, 'Clean Up Recovery History…');
  const completion = extension.packageJSON.contributes.commands.find(
    ({ command }) => command === 'gitStashes.completeStashOperation'
  );
  assert.equal(`${completion.category}: ${completion.title}`, 'Stashtag: Complete Copy / Move…');
  assert.equal(extension.id, process.env.STASHTAG_EXPECTED_ID);
  assert.equal(extension.packageJSON.version, process.env.STASHTAG_EXPECTED_VERSION);
  assert.equal(
    path.relative(process.env.STASHTAG_EXPECTED_PATH, extension.extensionPath),
    '',
    'Tests load the selected source or installed artifact'
  );

  const load = (name) => require(path.join(extension.extensionPath, 'dist', name));
  const { COMMANDS, DOCUMENT_SCHEMES, VIEWS } = load('presentation/constants');
  const { StashStore } = load('core/stashStore');
  const { scheduler } = load('adapters/scheduler');
  const { StashTreeProvider } = load('presentation/providers/stashTree');
  const { TagsDragAndDropController } = load('presentation/providers/tagsDragAndDrop');
  const { createTagWorkflows } = load('core/usecases/tags');
  const createCommands = load('presentation/commands/changes').createChangeCommands;
  const { createApplication } = load('container');

  console.log(`VS Code ${vscode.version} (${vscode.env.appName}): ordinary activation begins.`);
  await extension.activate();
  const commands = await vscode.commands.getCommands(true);
  for (const { command } of extension.packageJSON.contributes.commands) {
    assert.ok(commands.includes(command), `${command} registered`);
  }
  await vscode.commands.executeCommand(COMMANDS.refresh);
  const api = vscode.extensions.getExtension('vscode.git').exports.getAPI(1);
  for (let attempt = 0; !api.repositories.length && attempt < REPOSITORY_DISCOVERY_ATTEMPTS; attempt++) {
    await sleep(REPOSITORY_POLL_MS);
  }

  assert.ok(api.repositories.length, 'Fixture repository discovered');

  const git = load('adapters/git').createGitAdapter();
  const root = api.repositories[0].rootUri.fsPath;
  const [stash] = await git.listStashes(root);

  assert.ok(stash?.sha);
  await vscode.commands.executeCommand(`${VIEWS.stashes}.focus`);
  console.log('Ordinary activation and tree focus passed.');

  const uri = vscode.Uri.from({
    scheme: DOCUMENT_SCHEMES.file,
    path: '/example.txt',
    query: JSON.stringify({ repoRoot: root, selector: stash.sha, filePath: 'example.txt' })
  });

  assert.equal((await vscode.workspace.openTextDocument(uri)).getText(), 'stashed\n');

  await vscode.commands.executeCommand(COMMANDS.showStashFile, {
    repoRoot: root,
    stash,
    filePath: 'example.txt',
    status: 'M'
  });
  const diff = vscode.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .find((tab) => tab.input instanceof vscode.TabInputTextDiff);

  assert.ok(diff, 'Compare with Working File opens a text diff');
  assert.equal(diff.input.original.fsPath, path.join(root, 'example.txt'));
  assert.equal((await vscode.workspace.openTextDocument(diff.input.modified)).getText(), 'stashed\n');

  const missing = vscode.Uri.from({
    scheme: DOCUMENT_SCHEMES.file,
    path: '/missing.txt',
    query: JSON.stringify({ repoRoot: root, selector: stash.sha, filePath: 'missing.txt' })
  });

  assert.equal((await vscode.workspace.openTextDocument(missing)).getText(), '');
  assert.equal(extension.packageJSON.capabilities.untrustedWorkspaces.supported, false);

  // Exercise real VS Code tree objects and drag-and-drop, without module mocking.
  let tags = ['release', 'other'];
  const state = {
    getTags: () => tags,
    setTags: async (value) => {
      tags = value;
    }
  };
  const store = new StashStore(
    git,
    { resolve: async () => ({ repoRoot: root, name: 'fixture' }) },
    state,
    scheduler
  );
  const provider = new StashTreeProvider(store, 'tags');
  try {
    await store.refresh();
    const before = await provider.getChildren();
    store.loading = true;
    const during = await provider.getChildren();

    assert.equal(during[0].kind, 'tag');
    assert.equal(during[0].id, before[0].id);

    const treeItem = provider.getTreeItem(during[0]);

    assert.equal(treeItem.tag, 'release');
    assert.match(treeItem.accessibilityInformation.label, /Tag release, 1 stash/);

    store.loading = false;
    const children = await provider.getChildren(before[0]);

    assert.equal(children[0].stash.sha, stash.sha);

    const files = await provider.getChildren(children[0]);

    assert.equal(files[0].contextValue, 'stashFile');
    assert.match(provider.getTreeItem(files[0]).accessibilityInformation.label, /example.txt, Modified/);
    assert.match(provider.getTreeItem(children[0]).accessibilityInformation.label, /Stash .*release test/);
    assert.match(files[0].tooltip.value, /Unstaged changes/);
    assert.match(files[0].tooltip.value, /<code>example\.txt<\/code>/);
    assert.equal(files[0].command.command, COMMANDS.openStashFile);

    const transfer = new vscode.DataTransfer();
    const drag = new TagsDragAndDropController(createTagWorkflows(state), () => store.refresh());
    drag.handleDrag([before[1]], transfer);
    await drag.handleDrop(before[0], transfer);

    assert.deepEqual(tags, ['other', 'release']);

    await drag.handleDrop(undefined, new vscode.DataTransfer());

    assert.deepEqual(tags, ['other', 'release']);
  } finally {
    provider.dispose();
    store.dispose();
  }
  // Explicit grouping uses the same row renderer as untagged stashes.
  const metadata = load('adapters/storage/metadata').createRepositoryMetadata(
    git.commonDirectory,
    () => []
  );
  await metadata.load(root, await git.listStashes(root));
  await metadata.setTags(['first', 'second']);
  await metadata.assign(root, stash.sha, ['first', 'second']);
  const explicitStore = new StashStore(
    git,
    { resolve: async () => ({ repoRoot: root, name: 'fixture' }) },
    state,
    scheduler,
    metadata
  );
  const unified = new StashTreeProvider(explicitStore);
  try {
    await explicitStore.refresh();
    for (let attempt = 0; !explicitStore.stats(stash.sha) && attempt < STATS_POLL_ATTEMPTS; attempt++) {
      await sleep(STATS_POLL_MS);
    }
    const roots = await unified.getChildren();

    assert.equal(roots.length, 2, 'Fully tagged stashes do not show a spurious empty root row');
    assert.equal(roots[0].description, '1 stash');
    assert.match(roots[0].tooltip.value, /\+1<\/span> additions/);
    assert.match(roots[0].tooltip.value, /−1<\/span> deletions/);

    const [tagged] = await unified.getChildren(roots[0]);
    await metadata.assign(root, stash.sha, []);
    await explicitStore.refresh();
    const plain = (await unified.getChildren()).find((item) => item.kind === 'stash');

    assert.ok(plain, 'Clearing tags returns the stash to the root');

    assert.equal(tagged.label, plain.label);
    assert.equal(tagged.description, plain.description);
    assert.equal(tagged.contextValue, plain.contextValue);

    const [tagFile] = await unified.getChildren(tagged);
    const [plainFile] = await unified.getChildren(plain);

    assert.equal(tagFile.description, plainFile.description);
    assert.equal(tagFile.command.command, COMMANDS.openStashFile);

    await vscode.commands.executeCommand(COMMANDS.openStashFile, tagFile);

    assert.equal(vscode.window.activeTextEditor.document.getText(), 'stashed\n');
    assert.equal(vscode.window.activeTextEditor.document.uri.scheme, DOCUMENT_SCHEMES.file);

    const example = path.join(root, 'example.txt');
    await fs.writeFile(example, 'fix\n');
    await git.runGit(root, ['add', 'example.txt']);
    await fs.writeFile(example, 'fix and logging\n');
    const mixed = await git.createStash(root, 'mixed');
    const [saved] = await git.listStashFiles(root, mixed.stash);
    const row = unified.fileNode({ ...tagged, stash: mixed.stash }, saved);
    const untagged = unified.fileNode({ ...plain, stash: mixed.stash }, saved);

    assert.equal(row.contextValue, 'stashFileMixed');
    await vscode.commands.executeCommand(row.command.command, ...row.command.arguments);
    const final = vscode.window.activeTextEditor.document;
    assert.equal(final.getText(), 'fix and logging\n');
    await vscode.commands.executeCommand(COMMANDS.openStagedFile, untagged);
    const staged = vscode.window.activeTextEditor.document;
    assert.equal(staged.getText(), 'fix\n');
    assert.notEqual(staged.uri.toString(), final.uri.toString());
    await vscode.commands.executeCommand(COMMANDS.compareStagedFile, row);
    const comparison = vscode.window.tabGroups.activeTabGroup.activeTab.input;
    assert.equal(comparison.modified.toString(), staged.uri.toString());
    const index = await git.runGit(root, ['write-tree']);
    await vscode.commands.executeCommand(COMMANDS.applyStagedFile, row);
    assert.equal(await fs.readFile(example, 'utf8'), 'fix\n');
    assert.equal(await git.runGit(root, ['write-tree']), index);
    await git.runGit(root, ['restore', 'example.txt']);
    await git.dropStash(root, mixed.stash);
    console.log('Staged preview, comparison and working-file application passed.');
  } finally {
    unified.dispose();
    explicitStore.dispose();
  }
  // The public command must select the pre-deletion revision itself.
  await git.runGit(root, ['rm', 'example.txt']);
  await git.createStash(root, 'deleted file');
  const [deletedStash] = await git.listStashes(root);
  await vscode.commands.executeCommand(COMMANDS.openStashFile, {
    repoRoot: root,
    stash: deletedStash,
    filePath: 'example.txt',
    status: 'D'
  });

  assert.equal(vscode.window.activeTextEditor.document.getText(), 'original\n');

  await git.dropStash(root, deletedStash);

  // Repeated application lifecycles must not leak command registrations or providers.
  await vscode.commands.executeCommand('workbench.view.explorer');
  console.log('Lifecycle test: dispose the original application.');
  // Windows drive casing and short paths can give require() a second module instance.
  // Dispose the one VS Code activated, which owns the registered commands.
  const entry = await fs.realpath(path.join(extension.extensionPath, extension.packageJSON.main));
  const active = await findActiveModule(entry);
  await active.deactivate();
  console.log('Lifecycle test: reopen Source Control before reactivation.');
  await vscode.commands.executeCommand('workbench.view.scm');
  await sleep(LIFECYCLE_SETTLE_MS);
  await checkBusyRetry(load, git, root, stash);
  // Exercise the real merge editor and completion workflow on both supported editor versions.
  const changes = load('adapters/git/changes').createChangeAdapter(git, async () => {});
  const mergeEditor = load('adapters/vscode/mergeEditor').createMergeEditor(
    DOCUMENT_SCHEMES.merge
  );
  let mergeOutput;
  const editor = {
    open: async (conflict, output) => {
      mergeOutput = output || conflict.result;
      await mergeEditor.open(conflict, output);
      await sleep(MERGE_EDITOR_SETTLE_MS);
    }
  };
  const dirty = load('adapters/vscode/dirtyFiles').createDirtyFiles(vscode.workspace);
  const indexBefore = await git.runGit(root, ['write-tree']);
  try {
    await fs.writeFile(path.join(root, 'example.txt'), 'current conflict\n');
    const sourceSelection = { repoRoot: root, stash, filePath: 'example.txt', status: 'M' };
    const ui = {
      Uri: vscode.Uri,
      workspace: vscode.workspace,
      commands: vscode.commands,
      languages: vscode.languages,
      ProgressLocation: vscode.ProgressLocation,
      window: {
        showWarningMessage: async () => 'Resolve in Merge Editor',
        showInformationMessage: async () => undefined,
        showQuickPick: vscode.window.showQuickPick
      }
    };
    const fakeStore = {
      repoRoot: root,
      stashes: [],
      getTags: () => [],
      stats: () => undefined,
      matches: () => false
    };
    const commands = createCommands(
      ui,
      changes,
      dirty,
      fakeStore,
      async () => {},
      () => sourceSelection,
      editor
    );
    await commands.applyStashFile(sourceSelection);
    const mergeTab = vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .find((tab) => tab.input && typeof tab.input === 'object' && 'result' in tab.input);

    assert.ok(mergeTab, 'Native three-way merge editor opened');
    assert.equal(mergeTab.input.result.fsPath, path.join(root, 'example.txt'));
    assert.equal(
      mergeTab.input.base.scheme,
      DOCUMENT_SCHEMES.merge,
      'Base is an immutable virtual document'
    );
    assert.match(await fs.readFile(path.join(root, 'example.txt'), 'utf8'), /<<<<<<< Current/);
    assert.equal(await git.runGit(root, ['write-tree']), indexBefore);

    await vscode.commands.executeCommand('merge.acceptAllInput2');
    await vscode.commands.executeCommand('mergeEditor.acceptMerge');

    assert.equal(
      await git.runGit(root, ['write-tree']),
      indexBefore,
      'Completing working-file resolution does not stage'
    );
    console.log('Native three-way merge tab passed.');

    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await git.runGit(root, ['reset', '--hard', 'HEAD']);
    await fs.writeFile(path.join(root, 'example.txt'), 'destination conflict\n');
    await git.createStash(root, 'destination');
    const [destination] = await git.listStashes(root);
    fakeStore.stashes = [destination, stash];
    ui.window.showQuickPick = async (items) =>
      items.find((item) => item.stash?.sha === destination.sha);
    ui.window.showInformationMessage = async (message, ...actions) => {
      if (!message.startsWith('Resolve and save each result')) {
        return;
      }
      assert.deepEqual(actions, ['Complete Copy', 'Cancel Operation']);
      await vscode.commands.executeCommand('merge.acceptAllInput1');
      const result = await vscode.workspace.openTextDocument(vscode.Uri.file(mergeOutput));
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        result.uri,
        new vscode.Range(result.positionAt(0), result.positionAt(result.getText().length)),
        'resolved copy\n'
      );

      assert.equal(await vscode.workspace.applyEdit(edit), true);
      assert.equal(await result.save(), true);

      await vscode.commands.executeCommand('mergeEditor.acceptMerge');

      return 'Complete Copy';
    };
    await commands.copyStashFile(sourceSelection);
    const afterCopy = await git.listStashes(root);

    assert.ok(afterCopy.some((item) => item.sha === stash.sha));
    assert.equal(
      await git.showStashFileContent(root, afterCopy[0], 'example.txt'),
      'resolved copy\n'
    );
    assert.equal(await git.runGit(root, ['write-tree']), indexBefore);

    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    fakeStore.stashes = afterCopy;
    ui.window.showQuickPick = async (items) =>
      items.find((item) => item.stash?.sha === afterCopy[0].sha);
    ui.window.showInformationMessage = async (message, ...actions) => {
      if (!message.startsWith('Resolve and save each result')) {
        return;
      }
      assert.deepEqual(actions, ['Complete Move', 'Cancel Operation']);
      await vscode.commands.executeCommand('merge.acceptAllInput2');
      await vscode.commands.executeCommand('mergeEditor.acceptMerge');

      return 'Cancel Operation';
    };
    await commands.moveStashFile(sourceSelection);

    assert.deepEqual(
      (await git.listStashes(root)).map((item) => item.sha),
      afterCopy.map((item) => item.sha),
      'Cancelled move retains both stashes'
    );

    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    ui.window.showInformationMessage = async (message, ...actions) => {
      if (!message.startsWith('Resolve and save each result')) {
        return;
      }
      assert.deepEqual(actions, ['Complete Move', 'Cancel Operation']);
      await vscode.commands.executeCommand('merge.acceptAllInput2');
      await vscode.commands.executeCommand('mergeEditor.acceptMerge');

      return actions[0];
    };
    await commands.moveStashFile(sourceSelection);
    const afterMove = await git.listStashes(root);

    assert.equal(afterMove.length, 1, 'Completing the move consumes the single-file source');
    assert.equal(await git.showStashFileContent(root, afterMove[0], 'example.txt'), 'stashed\n');
    assert.equal(await git.runGit(root, ['write-tree']), indexBefore);
    console.log('Transfer notification labels, completed copy and move, and cancelled move passed.');
  } finally {
    await vscode.commands.executeCommand('merge.acceptAllInput2');
    await vscode.commands.executeCommand('mergeEditor.acceptMerge');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    mergeEditor.dispose();
    await changes.dispose();
  }
  const values = new Map();
  const context = {
    workspaceState: {
      get: (key, fallback) => (values.has(key) ? values.get(key) : fallback),
      update: async (key, value) => {
        values.set(key, value);
      }
    }
  };
  const blocker = vscode.commands.registerCommand(COMMANDS.refresh, () => {});
  const failed = createApplication(context);
  try {
    console.log('Lifecycle test: start with an intentional duplicate Refresh command.');
    await assert.rejects(failed.start(), /already exists/);

    await failed.dispose();
    await failed.dispose();
  } finally {
    blocker.dispose();
  }
  // An abandoned result is surfaced once across successful repeated activations.
  await testRepeatedActivation(load, context, git, root, COMMANDS, VIEWS.stashes);
  await testMergeFallback(load, DOCUMENT_SCHEMES.merge);
  await testLargeStashTree(load);
  console.log(
    'Extension host activation, commands, repository, documents, and diff checks passed.'
  );
};

/** Locate the loaded entry point by its canonical filesystem path. */
async function findActiveModule(entry) {
  for (const file of Object.keys(require.cache)) {
    if (path.basename(file) === path.basename(entry) && !path.relative(entry, await fs.realpath(file))) {
      return require.cache[file].exports;
    }
  }

  throw new Error(`Missing active extension module for ${entry}`);
}

/** Exercise real activation and persisted notification claims with a saved result on disk. */
async function testRepeatedActivation(load, context, git, root, commands, viewId) {
  const { createApplication } = load('container');
  const { createMergeDirectory } = load('adapters/git/transferResults');
  const { localOwner } = load('adapters/storage/ownedLock');
  const { StashTreeProvider } = load('presentation/providers/stashTree');
  const originalGetChildren = StashTreeProvider.prototype.getChildren;
  const directory = await createMergeDirectory();
  const owner = localOwner();
  const filename = '0-' + owner.token + '-result';
  const claim = path.join(directory, '.transfer-notified');
  let firstClaim;
  let treeRows;

  try {
    StashTreeProvider.prototype.getChildren = async function (item) {
      const rows = await originalGetChildren.call(this, item);
      if (!item && rows.some((row) => row.kind === 'tag' && row.label === 'first')) {
        treeRows = rows;
      }
      return rows;
    };
    const child = execFile('git', ['--version']);
    await once(child, 'exit');
    owner.pid = child.pid;
    await fs.writeFile(path.join(directory, filename), 'saved result\n');
    await fs.writeFile(path.join(directory, '.transfer.json'), JSON.stringify({
      common: await git.commonDirectory(root), owner, results: [filename]
    }));

    for (let i = 0; i < 2; i++) {
      const app = createApplication(context);
      treeRows = undefined;

      try {
        console.log(`Lifecycle test: start application ${i + 1}.`);
        await app.start();
        await vscode.commands.executeCommand(commands.refresh);
        await vscode.commands.executeCommand(`${viewId}.focus`);
        for (let attempt = 0; !treeRows && attempt < REPOSITORY_DISCOVERY_ATTEMPTS; attempt++) {
          await sleep(REPOSITORY_POLL_MS);
        }
        assert.ok(treeRows, 'The workbench requested populated tree rows after reactivation');
        await vscode.commands.executeCommand(commands.expandTags);
        await vscode.commands.executeCommand(commands.collapseTags);
        for (let attempt = 0; attempt < REPOSITORY_DISCOVERY_ATTEMPTS; attempt++) {
          try {
            const stamp = (await fs.stat(claim)).mtimeMs;
            firstClaim ??= stamp;
            assert.equal(stamp, firstClaim);
            break;
          } catch (error) {
            if (error.code !== 'ENOENT') {
              throw error;
            }
            await sleep(REPOSITORY_POLL_MS);
          }
        }
        assert.ok(firstClaim, 'Activation discovered saved results from a dead owner');
        console.log(`Lifecycle test: tree populated and commands ran after start ${i + 1}.`);
      } finally {
        console.log(`Lifecycle test: dispose application ${i + 1}.`);
        await app.dispose();
        await app.dispose();
        await sleep(LIFECYCLE_SETTLE_MS);
      }
    }

    assert.equal(await fs.readFile(path.join(directory, filename), 'utf8'), 'saved result\n');
  } finally {
    StashTreeProvider.prototype.getChildren = originalGetChildren;
    await fs.rm(directory, { recursive: true, force: true, maxRetries: CLEANUP_RETRIES });
  }
}

/** Force the private command to fail while exercising real diff and editing APIs. */
async function testMergeFallback(load, scheme) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'stashtag-fallback-'));
  const { createMergeEditor } = load('adapters/vscode/mergeEditor');
  const editor = createMergeEditor(scheme, async () => {
    throw new Error('Native merge editor unavailable for fallback test');
  });
  const conflict = { path: 'fallback.txt', stage: 'Final contents', text: true };

  try {
    for (const name of ['base', 'current', 'incoming', 'result']) {
      conflict[name] = path.join(directory, name);
      await fs.writeFile(conflict[name], name + '\n');
    }

    await editor.open(conflict);
    const diff = vscode.window.tabGroups.all.flatMap((group) => group.tabs)
      .find(({ input }) => input instanceof vscode.TabInputTextDiff && input.original.scheme === scheme);
    assert.ok(diff, 'Fallback opened a diff');
    assert.equal((await vscode.workspace.openTextDocument(diff.input.original)).getText(), 'current\n');
    assert.equal((await vscode.workspace.openTextDocument(diff.input.modified)).getText(), 'incoming\n');
    const document = vscode.window.activeTextEditor.document;
    assert.equal(document.uri.toString(), vscode.Uri.file(conflict.result).toString());
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(7)), 'edited\n');

    assert.equal(await vscode.workspace.applyEdit(edit), true);
    assert.equal(await document.save(), true);
    assert.equal(await fs.readFile(conflict.result, 'utf8'), 'edited\n');
    console.log('Forced diff fallback passed with an editable result saved to disk.');
  } finally {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    editor.dispose();
    await fs.rm(directory, { recursive: true, force: true, maxRetries: CLEANUP_RETRIES });
  }
}

/** Expand an actual tree with 5,000 paths and assert subprocess bounds separately from timing. */
async function testLargeStashTree(load) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stashtag-large-tree-'));
  const { createGitAdapter } = load('adapters/git');
  const { StashTreeProvider } = load('presentation/providers/stashTree');
  const { StashStore } = load('core/stashStore');
  const { scheduler } = load('adapters/scheduler');
  const git = createGitAdapter();
  const run = (args, input) => git.runGit(root, args, { input });
  const listingCalls = [];
  const counted = createGitAdapter({
    execFile(...args) {
      listingCalls.push(args[1]);
      return execFile(...args);
    }
  });
  let large;
  const store = new StashStore({
    listStashes: git.listStashes,
    listStashFiles: (root, sha) => (sha === large ? counted : git).listStashFiles(root, sha)
  }, { resolve: async () => ({ repoRoot: root, name: 'large fixture' }) }, { getTags: () => [] }, scheduler);
  const provider = new StashTreeProvider(store);

  try {
    const name = 'literal\tand\nnewline.txt';
    large = await populateLargeStash(run, root, name);
    const start = performance.now();
    await store.refresh();
    const stashes = await provider.getChildren();

    assert.equal(stashes.length, 100);
    const stash = stashes.find((item) => item.stash.sha === large);
    assert.ok(stash);
    const files = await provider.getChildren(stash);
    console.log(`Large stash tree expanded in ${Math.round(performance.now() - start)} ms (${listingCalls.length} Git subprocesses for its listing)`);

    assert.equal(files.length, 5000);
    assert.equal(files.find((file) => file.label === name).description, '+2 −0');
    assert.equal(files.find((file) => file.label === 'file-00000.txt').description, '+2 −0');
    assert.equal(files.find((file) => file.label === 'small.bin').description, 'Binary');
    const oversized = files.find((file) => file.label === 'oversized.bin');
    assert.match(oversized.description, /65\.0 MiB.*Statistics unavailable/);
    assert.match(oversized.tooltip.value, /Saved size: 65\.0 MiB/);
    const resolved = await provider.resolveTreeItem(provider.getTreeItem(stash), stash);
    assert.match(resolved.tooltip.value, /Statistics unavailable/);
    assert.equal(listingCalls.filter((args) => args.includes('ls-tree')).length, 1);
    assert.equal(listingCalls.filter((args) => args.includes('--batch')).length, 2);
    assert.equal(listingCalls.filter((args) => args.includes('--version')).length, 1);
    assert.ok(listingCalls.length <= 9, JSON.stringify(listingCalls));
  } finally {
    provider.dispose();
    store.dispose();
    await fs.rm(root, { recursive: true, force: true, maxRetries: CLEANUP_RETRIES });
  }
}

async function populateLargeStash(run, root, unusualName) {
  await run(['init']);
  await run(['config', 'user.name', 'Extension Test']);
  await run(['config', 'user.email', 'test@example.invalid']);
  await run(['commit', '--allow-empty', '-m', 'initial']);
  const base = (await run(['rev-parse', 'HEAD'])).trim();
  const tree = (await run(['rev-parse', 'HEAD^{tree}'])).trim();
  const index = (await run(['commit-tree', tree, '-p', base, '-m', 'index'])).trim();
  const small = (await run(['hash-object', '-w', '--stdin'], 'line one\nline two')).trim();
  const binary = (await run(['hash-object', '-w', '--stdin'], Buffer.from([1, 0, 2]))).trim();
  const bigPath = path.join(root, 'oversized.bin');
  await fs.writeFile(bigPath, '');
  await fs.truncate(bigPath, 65 * 1024 * 1024);
  const large = (await run(['hash-object', '-w', '--', 'oversized.bin'])).trim();
  await fs.unlink(bigPath);

  const records = [];
  const blob = (sha, name) => `100644 blob ${sha}\t${name}\0`;
  for (let i = 0; i < 4988; i++) {
    records.push(blob(small, `file-${String(i).padStart(5, '0')}.txt`));
  }
  for (let i = 0; i < 9; i++) {
    const data = Buffer.alloc(1024 * 1024, i + 65);
    const sha = (await run(['hash-object', '-w', '--stdin'], data)).trim();
    records.push(blob(sha, `batch-${i}.txt`));
  }
  records.push(blob(small, unusualName), blob(binary, 'small.bin'), blob(large, 'oversized.bin'));
  const untrackedTree = (await run(['mktree', '-z'], records.join(''))).trim();
  const untracked = (await run(['commit-tree', untrackedTree, '-m', 'untracked'])).trim();

  for (let i = 0; i < 99; i++) {
    const title = `fixture ${i}`;
    const stash = (await run(['commit-tree', tree, '-p', base, '-p', index, '-m', title])).trim();
    await run(['stash', 'store', '-m', title, stash]);
  }

  const stash = (await run(['commit-tree', tree, '-p', base, '-p', index, '-p', untracked, '-m', 'large fixture'])).trim();
  await run(['stash', 'store', '-m', 'large fixture', stash]);

  return stash;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}


/** Exercise a blocked command and explicit Retry in the selected source or installed extension. */
async function checkBusyRetry(load, git, root, stash) {
  const { createStashCommands } = load('presentation/commands/stashes');
  const { createGitAdapter } = load('adapters/git');
  const { createStashWorkflows } = load('core/usecases/stashes');
  const other = createGitAdapter();
  const file = path.join(root, 'example.txt');
  const original = await fs.readFile(file);
  const entered = new PromiseGate();
  const release = new PromiseGate();
  const holder = git.mutate(root, async () => {
    entered.open();
    await release.promise;
  });
  const warnings = [];
  const errors = [];
  const ui = {
    workspace: vscode.workspace,
    ProgressLocation: vscode.ProgressLocation,
    window: {
      withProgress: (_, task) => task(),
      showInformationMessage: async () => {},
      showErrorMessage: async (message) => errors.push(message),
      showWarningMessage: async (message, action) => {
        warnings.push([message, action]);
        assert.deepEqual(await fs.readFile(file), original);
        release.open();
        await holder;
        return 'Retry';
      }
    }
  };
  try {
    await Promise.race([entered.promise, holder]);
    const commands = createStashCommands(ui, createStashWorkflows(other, load('adapters/vscode/dirtyFiles').createDirtyFiles(vscode.workspace)), {}, async () => {}, () => {});
    await commands.applyStash({ repoRoot: root, stash });
    assert.deepEqual(errors, []);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][1], 'Retry');
    assert.match(warnings[0][0], /Nothing changed/);
    assert.equal(await fs.readFile(file, 'utf8'), 'stashed\n');
    assert.equal((await git.listStashes(root))[0].sha, stash.sha);
    console.log('Cross-window busy refusal and explicit Retry passed.');
  } finally {
    release.open();
    await holder;
    await fs.writeFile(file, original);
  }
}

class PromiseGate {
  constructor() {
    this.promise = new Promise((resolve) => {
      this.open = resolve;
    });
  }
}
