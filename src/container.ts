import * as vscode from 'vscode';
import { files } from './adapters/files';
import { createGitAdapter } from './adapters/git';
import { createChangeAdapter } from './adapters/git/changes';
import { createRecoveryMaintenance, createRepositoryTask } from './adapters/git/maintenance';
import { abandonedTransferResults, claimTransferNotification } from './adapters/git/transferResults';
import { DAY_MS, RECOVERY_RETENTION_DAYS } from './adapters/git/recovery';
import { scheduler } from './adapters/scheduler';
import { createRepositoryMetadata } from './adapters/storage/metadata';
import { createMetadataWatcher } from './adapters/storage/metadataWatcher';
import { createDirtyFiles } from './adapters/vscode/dirtyFiles';
import { createMergeEditor } from './adapters/vscode/mergeEditor';
import { createRepositories } from './adapters/vscode/repositories';
import { createWorkspaceState } from './adapters/vscode/workspaceState';
import { errorMessage, RepositoryBusyError } from './core/domain/models';
import type { Disposable } from './core/domain/models';
import { StashStore } from './core/stashStore';
import { createStashWorkflows } from './core/usecases/stashes';
import { createTagWorkflows } from './core/usecases/tags';
import { createAssignmentCommands } from './presentation/commands/assignments';
import { createChangeCommands } from './presentation/commands/changes';
import { createFileCommands } from './presentation/commands/files';
import { createRecoveryCommands } from './presentation/commands/recovery';
import { createRepositoryCommands } from './presentation/commands/repositories';
import { registerCommands } from './presentation/commands/shared';
import { createStashCommands } from './presentation/commands/stashes';
import { createTagCommands } from './presentation/commands/tags';
import { DOCUMENT_SCHEMES, RECOVERY_RETENTION_SETTING } from './presentation/constants';
import { StashDocumentProvider } from './presentation/providers/documents';
import { createViews } from './presentation/views';

/**
 * Compose one application; failed startup and repeated shutdown release owned resources.
 *
 * @param context VS Code activation context supplying workspace state.
 * @returns Application startup and disposal operations.
 */
export function createApplication(context: vscode.ExtensionContext) {
  const reportError = (error: unknown) => {
    void vscode.window.showErrorMessage(`Stashtag: ${errorMessage(error)}`);
  };

  const subscriptions: Disposable[] = [];
  let disposed = false;
  let started = false;
  let disposal: Promise<void> | undefined;

  const git = createGitAdapter();
  const state = createWorkspaceState(context.workspaceState);
  const repositories = createRepositories(vscode, state, git.configureGit);
  const metadata = createRepositoryMetadata(git.commonDirectory, state.getTags, {
    async confirm(lock) {
      if (disposed) {
        return false;
      }

      const action = 'Break Stale Lock and Retry';
      const choice = await vscode.window.showWarningMessage(
        'The process that locked stash metadata has exited.',
        { modal: true, detail: lock },
        action
      );

      return !disposed && choice === action;
    },
    locked: (lock, legacy) => new Error(legacy
      ? `Stash metadata is locked. If no other window is updating tags, remove ${lock} and retry.`
      : `Stash metadata is locked. Retry when the lock is released. Lock file: ${lock}`)
  });
  const store = new StashStore(git, repositories, state, scheduler, metadata);

  git.setRewriteListener(metadata.remap);

  const changes = createChangeAdapter(git, metadata.remap);
  const maintenance = createRecoveryMaintenance(git, metadata.prune);
  const cleanup = createRepositoryTask(git.commonDirectory, async (root) => {
    const days = retentionDays(root);
    const result = await maintenance.run(root, days > 0 ? Date.now() - days * DAY_MS : undefined);

    return !result.inventoryIncomplete && !result.skipped.length;
  });
  const transferScan = createRepositoryTask(git.commonDirectory, reportAbandonedResults);

  const tags = createTagWorkflows(metadata);
  const dirty = createDirtyFiles(vscode.workspace, () => !disposed && vscode.workspace.isTrusted);
  const stashes = createStashWorkflows(git, dirty);
  const refresh = () => {
    void scanOpenedRepositories().catch(reportIfActive);

    return store.refresh();
  };

  subscriptions.push(repositories, store, cleanup, transferScan);

  return {
    dispose,
    /** Register presentation resources and watchers once; failed startup disposes them. */
    async start() {
      if (started || disposed) {
        return;
      }

      started = true;

      try {
        const views = createViews(store, tags, metadata);
        subscriptions.push(views);

        const documents = new StashDocumentProvider(git);
        subscriptions.push(documents);

        const mergeEditor = createMergeEditor(DOCUMENT_SCHEMES.merge);
        subscriptions.push(mergeEditor);

        subscriptions.push(
          vscode.workspace.registerTextDocumentContentProvider(DOCUMENT_SCHEMES.patch, documents)
        );
        subscriptions.push(
          vscode.workspace.registerTextDocumentContentProvider(DOCUMENT_SCHEMES.file, documents)
        );
        subscriptions.push(
          vscode.workspace.onDidChangeWorkspaceFolders(refresh)
        );

        const commandUI = {
          window: vscode.window,
          workspace: vscode.workspace,
          commands: vscode.commands,
          languages: vscode.languages,
          Uri: vscode.Uri,
          ProgressLocation: vscode.ProgressLocation,
          isActive: () => !disposed
        };
        const commandGroups = [
          createTagCommands(commandUI, tags, refresh, () => store.repoRoot),
          createStashCommands(
            commandUI,
            stashes,
            repositories,
            refresh,
            views.firstSelection,
            metadata
          ),
          createFileCommands(commandUI, stashes, documents, refresh, views.firstSelection, files),
          createRepositoryCommands(commandUI, repositories, refresh),
          createRecoveryCommands(commandUI, maintenance, () => store.repoRoot,
            (root) => retentionDays(root) || RECOVERY_RETENTION_DAYS, DAY_MS),
          createAssignmentCommands(commandUI, metadata, store, refresh, views.firstSelection),
          createChangeCommands(
            commandUI,
            changes,
            dirty,
            store,
            refresh,
            views.firstSelection,
            mergeEditor
          ),
          { refresh, expandTags: views.expandTags, collapseTags: views.collapseTags }
        ];
        subscriptions.push(registerCommands(vscode, commandGroups));

        subscriptions.push(
          createMetadataWatcher({
            source: store,
            directory: metadata.directory,
            refresh,
            reportError
          })
        );
        subscriptions.push(store.onDidChange(() => {
          const root = store.repoRoot;

          if (root && !store.loading && !store.error) {
            void cleanup.run(root).catch((error) => {
              // Busy repositories remain eligible for maintenance on the next refresh.
              if (!(error instanceof RepositoryBusyError)) {
                reportIfActive(error);
              }
            });
          }
        }));
        await repositories.watch(refresh);

        if (disposed) {
          return;
        }

        await refresh();
      } catch (error) {
        await dispose();
        throw error;
      }
    }
  };

  function retentionDays(root: string) {
    return vscode.workspace.getConfiguration(undefined, vscode.Uri.file(root))
      .get<number>(RECOVERY_RETENTION_SETTING, RECOVERY_RETENTION_DAYS);
  }

  async function scanOpenedRepositories() {
    const opened = await repositories.list();

    await Promise.all(opened.map(({ repoRoot }) => transferScan.run(repoRoot)));
  }

  function reportIfActive(error: unknown) {
    if (!disposed) {
      reportError(error);
    }
  }

  async function reportAbandonedResults(root: string, common: string, isActive: () => boolean) {
    for (const dir of await abandonedTransferResults(common)) {
      if (!isActive()) {
        return false;
      }

      const release = await claimTransferNotification(dir, common);

      if (!release) {
        continue;
      }

      if (!isActive()) {
        await release();
        return false;
      }

      const reveal = 'Show Result Files';
      void vscode.window.showInformationMessage(
        `A previous stash transfer for ${root} ended unexpectedly. Copy any saved edits from its result files before restarting the transfer.`,
        reveal
      ).then((choice) => {
        if (!disposed && choice === reveal) {
          return vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(dir));
        }
      }).then(undefined, reportIfActive);
    }

    return true;
  }

  /** Release owned resources in reverse order and prevent subsequent startup. */
  function dispose() {
    if (disposed) {
      return disposal;
    }

    disposed = true;

    for (const disposable of subscriptions.splice(0).reverse()) {
      disposable.dispose();
    }

    disposal = changes.dispose().catch(reportError);

    return disposal;
  }
}
