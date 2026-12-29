import { reorderTags, validateTag } from '../domain/tags';
import type { TagPersistence } from '../ports';

/**
 * Validate tag edits before persisting them through the supplied storage contract.
 *
 * @param storage Reads and writes the persisted tag list.
 * @returns Tag listing, creation, deletion, and ordering operations.
 */
export function createTagWorkflows(storage: TagPersistence) {
  return {
    getTags: () => storage.getTags(),

    /** Persist a trimmed tag after validating its name and uniqueness. */
    async createTag(value: string) {
      const tags = storage.getTags();
      const error = validateTag(value, tags);
      if (error) {
        throw new Error(error);
      }

      await storage.setTags([...tags, value.trim()]);
    },

    /** Persist the tag list with the exact matching name removed. */
    deleteTag: (tag: string) => storage.setTags(storage.getTags().filter((entry) => entry !== tag)),

    /** Persist a changed order and report whether an update was needed. */
    async reorderTags(dragged: readonly string[], target?: string) {
      const tags = storage.getTags();
      const reordered = reorderTags(tags, dragged, target);
      if (reordered.every((tag, index) => tag === tags[index])) {
        return false;
      }

      await storage.setTags(reordered);
      return true;
    }
  };
}

export type TagWorkflows = ReturnType<typeof createTagWorkflows>;
