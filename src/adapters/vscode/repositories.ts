import * as path from 'node:path';
import type * as VSCode from 'vscode';
import type { Repository, Disposable } from '../../core/domain/models';
import type { RepositoryResolver } from '../../core/ports';
import type { WorkspaceState } from './workspaceState';

const REPOSITORY_REFRESH_DELAY_MS = 400;

interface GitRepository {
  rootUri: VSCode.Uri;
  state: { onDidChange: VSCode.Event<void> };
}

interface GitAPI {
  git: { path: string };
  repositories: GitRepository[];
  onDidOpenRepository: VSCode.Event<GitRepository>;
  onDidCloseRepository: VSCode.Event<GitRepository>;
}

interface GitExtension {
  getAPI(version: 1): GitAPI;
}

export interface RepositoryAccess extends RepositoryResolver, Disposable {
  list(): Promise<Repository[]>;
  select(root: string): Promise<void>;
  watch(refresh: () => Promise<void>): Promise<void>;
}

/**
 * Resolve explicit repository selection and own Git subscriptions and debounce timers.
 *
 * @param ui Supplies editor extension discovery and workspace configuration.
 * @param state Reads and persists the selected repository.
 * @param configureGit Updates the Git executable used by the adapter.
 * @returns Repository discovery, selection, watching, and disposal operations.
 */
export function createRepositories(
  ui: Pick<typeof VSCode, 'extensions' | 'workspace'>,
  state: WorkspaceState,
  configureGit: (path?: string) => void
): RepositoryAccess {
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let repoListeners: Disposable[] = [];
  const subscriptions: Disposable[] = [];

  return {
    async list() {
      const api = await getAPI();

      return (api?.repositories || []).map((repo) => ({
        repoRoot: repo.rootUri.fsPath,
        name: path.basename(repo.rootUri.fsPath)
      }));
    },
    async select(root) {
      if (!disposed) {
        await state.setRepository(root);
      }
    },
    async resolve() {
      const api = await getAPI();

      if (disposed) {
        return;
      }

      if (!api) {
        throw new Error(
          'The built-in Git extension is unavailable. Enable Git support and refresh.'
        );
      }

      const repos = api.repositories;
      let root = state.getRepository();

      if (repos.length === 1) {
        root = repos[0].rootUri.fsPath;

        if (root !== state.getRepository()) {
          await state.setRepository(root);
        }
      }

      const repo = repos.find((item) => item.rootUri.fsPath === root);

      return repo
        ? {
          repoRoot: repo.rootUri.fsPath,
          name: `${path.basename(repo.rootUri.fsPath)} — ${repo.rootUri.fsPath}`
        }
        : undefined;
    },
    async watch(refresh) {
      const api = await getAPI();

      if (!api || disposed) {
        return;
      }

      bind(api, refresh);
      const changed = () => {
        if (!disposed) {
          bind(api, refresh);
          void refresh();
        }
      };

      subscriptions.push(api.onDidOpenRepository(changed), api.onDidCloseRepository(changed));
    },
    dispose() {
      if (disposed) {
        return;
      }

      disposed = true;
      clearTimeout(timer);

      for (const listener of [...repoListeners, ...subscriptions]) {
        listener.dispose();
      }

      repoListeners = [];
      subscriptions.length = 0;
    }
  };

  async function getAPI() {
    if (disposed) {
      return;
    }

    const extension = ui.extensions.getExtension<GitExtension>('vscode.git');

    if (!extension) {
      return;
    }

    const exports = extension.isActive ? extension.exports : await extension.activate();

    if (disposed) {
      return;
    }

    const api = exports?.getAPI(1);
    configureGit(api?.git?.path || ui.workspace.getConfiguration('git').get<string>('path'));

    return api;
  }

  function bind(api: GitAPI, refresh: () => Promise<void>) {
    for (const listener of repoListeners) {
      listener.dispose();
    }

    clearTimeout(timer);
    repoListeners = api.repositories.map((repo) =>
      repo.state.onDidChange(() => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (!disposed) {
            void refresh();
          }
        }, REPOSITORY_REFRESH_DELAY_MS);
      })
    );
  }
}
