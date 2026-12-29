import { CONTEXT_KEYS, VIEWS } from './constants';
import * as vscode from 'vscode';
import type { StashStore } from '../core/stashStore';
import type { TagWorkflows } from '../core/usecases/tags';
import type { RepositoryMetadataPort } from '../core/ports';
import type { Disposable } from '../core/domain/models';
import { StashTreeProvider } from './providers/stashTree';
import { TagsDragAndDropController } from './providers/tagsDragAndDrop';
import { StashFileDecorationProvider } from './providers/documents';

/**
 * Own all tree resources, including cleanup when registration fails partway through.
 *
 * @param store Supplies repository and stash state for the tree.
 * @param tags Handles tag reordering from tree drops.
 * @param [metadata] Enables assigning stashes to tags by dropping them on a tag node.
 * @returns Selection and expansion controls plus disposal for the tree and its registrations.
 */
export function createViews(
  store: StashStore,
  tags: TagWorkflows,
  metadata?: RepositoryMetadataPort
) {
  const subscriptions: Disposable[] = [];
  let disposed = false;

  try {
    const provider = new StashTreeProvider(store);

    subscriptions.push(provider);
    const view = vscode.window.createTreeView(VIEWS.stashes, {
      treeDataProvider: provider,
      showCollapseAll: true,
      dragAndDropController: new TagsDragAndDropController(
        tags,
        () => store.refresh(),
        metadata,
        store
      )
    });

    subscriptions.push(view);
    subscriptions.push(
      vscode.window.registerFileDecorationProvider(new StashFileDecorationProvider())
    );
    subscriptions.push(
      store.onDidChange(() => {
        view.description = store.repoName;
        view.badge = { value: store.stashes.length, tooltip: `${store.stashes.length} stashes` };
        void vscode.commands.executeCommand(
          'setContext',
          CONTEXT_KEYS.hasRepo,
          Boolean(store.repoRoot)
        );
      })
    );
    subscriptions.push(
      view.onDidChangeVisibility((event) => {
        if (event.visible) {
          void store.refresh();
        }
      })
    );

    return {
      firstSelection: () => view.selection[0],
      dispose,
      async expandTags() {
        for (const tag of provider.tagNodes().filter((n) => n.kind === 'tag')) {
          await view.reveal(tag, { expand: true, focus: false, select: false });
        }
      },
      async collapseTags() {
        await vscode.commands.executeCommand(
          `workbench.actions.treeView.${VIEWS.stashes}.collapseAll`
        );
      }
    };
  } catch (error) {
    dispose();
    throw error;
  }

  function dispose() {
    if (disposed) {
      return;
    }
    disposed = true;
    for (const subscription of subscriptions.splice(0).reverse()) {
      subscription.dispose();
    }
  }
}
