import { errorMessage, UnsavedFilesError, type StashSelection } from '../../core/domain/models';
import type { StashWorkflows } from '../../core/usecases/stashes';
import type { RepositoryResolver, RepositoryMetadataPort } from '../../core/ports';
import { progress, retryBusy, selectedStash, selectedTag, type CommandUI } from './shared';

/**
 * Create stash handlers that capture repository/SHA identities before prompting and refresh after mutations.
 *
 * @param ui Supplies confirmation prompts, progress, and feedback.
 * @param workflows Runs stash operations for the captured repository and stash.
 * @param repositories Supplies the repository for commands without a stash argument.
 * @param refresh Reloads the tree after a mutation.
 * @param firstSelection Supplies the selected tree item when no stash argument is given.
 * @param [metadata] Reads and updates explicit tag assignments.
 * @returns Handlers for creating, applying, popping, dropping, and renaming stashes.
 */
export function createStashCommands(
  ui: CommandUI,
  workflows: StashWorkflows,
  repositories: RepositoryResolver,
  refresh: () => Promise<void>,
  firstSelection: () => unknown,
  metadata?: RepositoryMetadataPort
) {
  return {
    createStash,
    applyOrPopStash,
    renameStash,
    dropStash,
    applyStash: (item?: unknown) => runStashAction(item, 'apply', workflows.applyStash),
    popStash: (item?: unknown) => runStashAction(item, 'pop', workflows.popStash)
  };

  async function createStash(item?: unknown) {
    const tag = selectedTag(item);
    const repo = await repositories.resolve();

    if (!repo) {
      void ui.window.showErrorMessage('No git repository found.');

      return;
    }

    const value = await ui.window.showInputBox({
      title: 'Create Stash',
      prompt: 'Name for the new stash (includes untracked files)',
      placeHolder: 'WIP',
      validateInput(text) {
        return text.trim() ? undefined : 'Enter a stash name';
      }
    });

    if (!value) {
      return;
    }

    try {
      if (!await approveSaves(repo.repoRoot)) {
        return;
      }
      const result = await retryBusy(ui, () => progress(ui, 'Creating stash…', () =>
        workflows.createStash(
          repo.repoRoot,
          value.trim(),
          tag && metadata ? (stash) => metadata.assign(repo.repoRoot, stash.sha, [tag]) : undefined
        )
      ));

      if (!result) {
        return;
      }

      if (result.value.kind === 'empty') {
        void ui.window.showInformationMessage('No local changes to stash.');

        return;
      }
      void ui.window.showInformationMessage(`Created stash “${value.trim()}”`);
    } catch (error) {
      void ui.window.showErrorMessage(`Create Stash: ${errorMessage(error)}`);
    } finally {
      await refresh();
    }
  }

  async function approveSaves(root: string) {
    const pending = workflows.pending(root);
    if (!pending.paths.length) {
      return true;
    }

    const save = 'Save All & Create Stash';
    const count = pending.paths.length;
    const answer = await ui.window.showWarningMessage(
      `Save ${count} unsaved ${count === 1 ? 'file' : 'files'} in ${root} before stashing?`,
      { modal: true, detail: pending.paths.join('\n') },
      save
    );

    if (answer !== save || ui.isActive?.() === false) {
      return false;
    }

    try {
      await pending.save();
      return true;
    } catch (error) {
      throw new Error(`${errorMessage(error)} No stash created. Files already saved remain on disk.`);
    }
  }

  async function applyOrPopStash(item?: unknown) {
    const selected = selectedStash(item, firstSelection);

    if (!selected?.repoRoot) {
      return;
    }

    const choice = await ui.window.showQuickPick(
      [
        {
          label: 'Apply Stash',
          description: 'Keep the stash after applying',
          action: 'apply'
        },
        {
          label: 'Pop Stash',
          description: 'Apply and then drop the stash',
          action: 'pop'
        }
      ],
      {
        title: `Apply / Pop ${selected.stash.selector}`,
        placeHolder: selected.stash.title
      }
    );

    if (!choice) {
      return;
    }

    await runStashAction(
      selected,
      choice.action,
      choice.action === 'apply' ? workflows.applyStash : workflows.popStash
    );
  }

  async function renameStash(item?: unknown) {
    const selected = selectedStash(item, firstSelection);

    if (!selected?.repoRoot) {
      return;
    }

    const value = await ui.window.showInputBox({
      title: 'Rename Stash',
      prompt: `New name for ${selected.stash.title} in ${selected.repoRoot}. Moves this stash to the top.`,
      value: selected.stash.title,
      validateInput(text) {
        return text.trim() ? undefined : 'Enter a stash name';
      }
    });

    if (!value || value.trim() === selected.stash.title) {
      return;
    }

    try {
      const result = await retryBusy(ui, () =>
        progress(ui, 'Renaming stash…', () => workflows.renameStash(selected, value.trim()))
      );

      if (!result) {
        return;
      }

      void ui.window.showInformationMessage(`Renamed ${selected.stash.selector}`);
    } catch (error) {
      void ui.window.showErrorMessage(
        `Could not rename ${selected.stash.selector}: ${errorMessage(error)}`
      );
    } finally {
      await refresh();
    }
  }

  async function dropStash(item?: unknown) {
    const selected = selectedStash(item, firstSelection);

    if (!selected?.repoRoot) {
      return;
    }
    const choice = await ui.window.showWarningMessage(
      `Drop ${selected.stash.selector} (${selected.stash.title}) in ${selected.repoRoot}? This cannot be undone.`,
      { modal: true },
      'Drop'
    );

    if (choice !== 'Drop') {
      return;
    }
    await runStashAction(selected, 'drop', workflows.dropStash);
  }

  async function retryUnsaved(action: () => PromiseLike<string>) {
    while (ui.workspace.isTrusted && ui.isActive?.() !== false) {
      try {
        return await retryBusy(ui, action);
      } catch (error) {
        if (!(error instanceof UnsavedFilesError)) {
          throw error;
        }
        let choice = await ui.window.showWarningMessage(error.message, 'Show Files', 'Retry', 'Cancel');
        if (choice === 'Show Files') {
          choice = await ui.window.showWarningMessage(
            error.message, { modal: true, detail: error.paths.join('\n') }, 'Retry'
          );
        }
        if (choice !== 'Retry') {
          return;
        }
      }
    }
  }

  async function runStashAction(
    item: unknown,
    verb: string,
    action: (selection: StashSelection) => Promise<string>
  ) {
    const selected = selectedStash(item, firstSelection);

    if (!selected?.repoRoot) {
      return;
    }
    try {
      const result = await retryUnsaved(() =>
        progress(ui, `${verb} “${selected.stash.title}”…`, () => action(selected))
      );

      if (!result) {
        return;
      }

      const done: Record<string, string> = { apply: 'Applied', pop: 'Popped', drop: 'Dropped' };

      void ui.window.showInformationMessage(`${done[verb] || verb} ${selected.stash.selector}`);
    } catch (error) {
      void ui.window.showErrorMessage(
        `Could not ${verb} ${selected.stash.selector}: ${errorMessage(error)}`
      );
    } finally {
      await refresh();
    }
  }
}
