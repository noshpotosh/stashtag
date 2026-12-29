import { CONTEXT_KEYS } from '../constants';
import { validateTag } from '../../core/domain/tags';
import type { TagWorkflows } from '../../core/usecases/tags';
import { selectedTag, type CommandUI } from './shared';

/**
 * Create tag handlers that update view context and refresh after metadata changes.
 *
 * @param ui Supplies tag prompts and updates the editor’s tag context.
 * @param workflows Lists, validates, and persists tags.
 * @param refresh Reloads the tree after a tag edit.
 * @param [currentRoot] Resolves the repository to guard against a switch while creating a tag.
 * @returns The create-tag and delete-tag handlers.
 */
export function createTagCommands(
  ui: CommandUI,
  workflows: TagWorkflows,
  refresh: () => Promise<void>,
  currentRoot?: () => string | undefined
) {
  return {
    async createTag() {
      const root = currentRoot?.();

      if (currentRoot && !root) {
        throw new Error('Select a repository first.');
      }
      const existing = workflows.getTags();
      const value = await ui.window.showInputBox({
        title: 'Create Tag',
        prompt: 'Create a tag, then assign stashes with Manage Tags or drag and drop',
        placeHolder: 'e.g. MILK CHECK',
        validateInput: (text) => validateTag(text, existing)
      });

      if (!value) {
        return;
      }
      if (currentRoot && currentRoot() !== root) {
        throw new Error('Repository changed. Retry.');
      }
      await workflows.createTag(value);
      await ui.commands.executeCommand('setContext', CONTEXT_KEYS.hasTags, true);
      await refresh();
    },
    async deleteTag(item?: unknown) {
      const tag = selectedTag(item);

      if (!tag) {
        return;
      }
      await workflows.deleteTag(tag);
      await ui.commands.executeCommand(
        'setContext',
        CONTEXT_KEYS.hasTags,
        workflows.getTags().length > 0
      );
      await refresh();
    }
  };
}
