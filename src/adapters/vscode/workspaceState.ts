import type { Memento } from 'vscode';
import type { TagPersistence } from '../../core/ports';

const TAGS_KEY = 'gitStashes.tags';
const REPO_KEY = 'gitStashes.repository';

/**
 * Read legacy tags and persist repository selection under stable workspace keys.
 *
 * @param state VS Code workspace storage for the persisted keys.
 * @returns Accessors for legacy tags and the selected repository.
 */
export function createWorkspaceState(state: Memento) {
  return {
    getTags: () => state.get<string[]>(TAGS_KEY, []),
    async setTags(tags: string[]) {
      await state.update(TAGS_KEY, tags);
    },
    getRepository: () => state.get<string>(REPO_KEY),
    async setRepository(root: string) {
      await state.update(REPO_KEY, root);
    }
  } satisfies TagPersistence & {
    getRepository(): string | undefined;
    setRepository(root: string): Promise<void>;
  };
}

export type WorkspaceState = ReturnType<typeof createWorkspaceState>;
