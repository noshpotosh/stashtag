import type { RepositoryMetadataPort } from '../../core/ports';
import type { StashStore } from '../../core/stashStore';
import { selectedStash, selectedTag, type CommandUI } from './shared';

/**
 * Create tag-assignment handlers that retain the selected repository and stash across prompts.
 *
 * @param ui Supplies the tag picker and command error reporting.
 * @param metadata Reads and persists explicit stash-to-tag assignments.
 * @param store Supplies tag names, assignments, and repository selection.
 * @param refresh Reloads the tree after a successful assignment.
 * @param firstSelection Supplies the selected tree item when no stash argument is given.
 * @returns Handlers for assigning, clearing, removing, and renaming tags.
 */
export function createAssignmentCommands(
  ui: CommandUI,
  metadata: RepositoryMetadataPort,
  store: StashStore,
  refresh: () => Promise<void>,
  firstSelection: () => unknown
) {
  return {
    async manageTags(item?: unknown) {
      const selected = selectedStash(item, firstSelection);

      if (!selected) {
        return;
      }
      const chosen = await ui.window.showQuickPick(
        metadata
          .getTags()
          .map((tag) => ({ label: tag, picked: metadata.matches(selected.stash.sha, tag) })),
        { title: 'Manage Stash Tags', canPickMany: true }
      );

      if (!chosen) {
        return;
      }
      await metadata.assign(
        selected.repoRoot,
        selected.stash.sha,
        chosen.map((choice) => choice.label)
      );
      await refresh();
    },
    async clearTags(item?: unknown) {
      const selected = selectedStash(item, firstSelection);

      if (!selected) {
        return;
      }
      await metadata.assign(selected.repoRoot, selected.stash.sha, []);
      await refresh();
    },
    async removeFromTag(item?: unknown) {
      const selected = selectedStash(item, firstSelection);
      const tag = selectedTag(item ?? firstSelection());

      if (!selected || !tag) {
        return;
      }
      await metadata.assign(
        selected.repoRoot,
        selected.stash.sha,
        metadata
          .getTags()
          .filter((name) => name !== tag && metadata.matches(selected.stash.sha, name))
      );
      await refresh();
    },
    async renameTag(item?: unknown) {
      const tag = selectedTag(item ?? firstSelection());

      if (!tag) {
        return;
      }
      const root = store.repoRoot;
      const name = await ui.window.showInputBox({ title: 'Rename Tag', value: tag });

      if (!name) {
        return;
      }
      if (store.repoRoot !== root) {
        throw new Error('Repository changed. Retry.');
      }
      await metadata.renameTag(tag, name);
      await refresh();
    }
  };
}
