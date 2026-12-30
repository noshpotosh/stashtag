import type { Repository } from '../../core/domain/models';
import type { CommandUI } from './shared';

export interface RepositoryPickerAccess {
  list(): Promise<Repository[]>;
  select(root: string): Promise<void>;
}

/**
 * Create repository selection handlers that share one pending picker and refresh after selection.
 *
 * @param ui Shows repository choices and selection feedback.
 * @param repositories Discovers available repositories and saves the selected root.
 * @param refresh Reloads stash data after the picker completes.
 * @returns The Select Stashtag Repository command handler.
 */
export function createRepositoryCommands(
  ui: CommandUI,
  repositories: RepositoryPickerAccess,
  refresh: () => Promise<void>
) {
  let pending: Promise<void> | undefined;

  return { selectRepository };

  async function selectRepository() {
    if (pending) {
      return pending;
    }
    pending = (async () => {
      const choices = (await repositories.list()).map((repo) => ({
        label: repo.name,
        description: repo.repoRoot,
        repoRoot: repo.repoRoot
      }));

      if (!choices.length) {
        await ui.window.showInformationMessage('Open a Git repository first.');

        return;
      }
      const choice = await ui.window.showQuickPick(choices, {
        title: 'Select Stashtag Repository',
        placeHolder: 'This selection stays fixed when you change editors'
      });

      if (choice) {
        await repositories.select(choice.repoRoot);
      }
      await refresh();
    })();
    try {
      await pending;
    } finally {
      pending = undefined;
    }
  }
}
