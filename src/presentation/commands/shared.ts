import { COMMANDS } from '../constants';
import type * as VSCode from 'vscode';
import { RepositoryBusyError, errorMessage, type Disposable, type StashSelection } from '../../core/domain/models';

export interface CommandUI {
  isActive?: () => boolean;
  window: Pick<
    typeof VSCode.window,
    | 'showInputBox'
    | 'showQuickPick'
    | 'showWarningMessage'
    | 'showInformationMessage'
    | 'showErrorMessage'
    | 'withProgress'
    | 'showTextDocument'
  >;
  workspace: Pick<typeof VSCode.workspace, 'isTrusted' | 'openTextDocument'>;
  commands: Pick<typeof VSCode.commands, 'executeCommand' | 'registerCommand'>;
  languages: Pick<typeof VSCode.languages, 'setTextDocumentLanguage'>;
  Uri: typeof VSCode.Uri;
  ProgressLocation: typeof VSCode.ProgressLocation;
}

export type Command = (item?: unknown) => unknown;

/**
 * Validate handlers before registration; the returned disposable owns registrations and partial-failure cleanup.
 *
 * @param ui Supplies VS Code command registration and workspace trust state.
 * @param groups Handler maps keyed by the names in the command table.
 * @returns A disposable that unregisters the installed handlers.
 */
export function registerCommands(ui: CommandUI, groups: Record<string, Command>[]): Disposable {
  const handlers = new Map<string, Command>();

  for (const group of groups) {
    for (const [name, handler] of Object.entries(group)) {
      if (!Object.hasOwn(COMMANDS, name)) {
        throw new Error(`Unknown command: ${name}`);
      }
      if (handlers.has(name)) {
        throw new Error(`Duplicate command: ${name}`);
      }
      handlers.set(name, handler);
    }
  }

  const subscriptions: Disposable[] = [];
  const dispose = () => {
    for (const subscription of subscriptions.splice(0).reverse()) {
      subscription.dispose();
    }
  };

  try {
    for (const [name, handler] of handlers) {
      subscriptions.push(registerCommand(ui, COMMANDS[name as keyof typeof COMMANDS], handler));
    }
  } catch (error) {
    dispose();
    throw error;
  }

  return { dispose };
}

/**
 * Register a trust-checked handler with error reporting; the caller owns its registration.
 *
 * @param ui Supplies command registration, workspace trust, and error notifications.
 * @param id The contributed VS Code command ID.
 * @param handler Runs with the argument passed by VS Code.
 * @returns The disposable for the registered handler.
 */
export function registerCommand(ui: CommandUI, id: string, handler: Command) {
  return ui.commands.registerCommand(id, async (item?: unknown) => {
    try {
      if (!ui.workspace.isTrusted) {
        throw new Error('Trust this workspace to manage stashes.');
      }

      return await handler(item);
    } catch (error) {
      await ui.window.showErrorMessage(`Stashtag: ${errorMessage(error)}`);
    }
  });
}

/**
 * Run an operation under a non-cancellable notification.
 *
 * @param ui Supplies the editor’s progress notification API.
 * @param title The text displayed while the operation runs.
 * @param operation The work to run under the notification.
 * @returns A thenable for the operation’s result.
 */
export function progress<T>(
  ui: CommandUI,
  title: string,
  operation: () => Promise<T>
): Thenable<T> {
  return ui.window.withProgress(
    { location: ui.ProgressLocation.Notification, title, cancellable: false },
    operation
  );
}

/**
 * Retry only lock failures before any write, keeping the original selection.
 *
 * @param ui Supplies notifications and the current trust state.
 * @param operation Rechecks the captured request inside the mutation queue.
 * @returns The completed result, or undefined when dismissed.
 */
export async function retryBusy<T>(ui: CommandUI, operation: () => PromiseLike<T>) {
  for (;;) {
    try {
      return { value: await operation() };
    } catch (error) {
      if (!(error instanceof RepositoryBusyError)) {
        throw error;
      }

      const choice = await ui.window.showWarningMessage(error.message, 'Retry');

      if (choice !== 'Retry' || !ui.workspace.isTrusted || ui.isActive?.() === false) {
        return;
      }
    }
  }
}

/**
 * Snapshot the repository and stash identity before commands await user input.
 *
 * @param item The command argument to inspect.
 * @param firstSelection Supplies a fallback when the argument does not identify a stash.
 * @returns A captured stash or file selection, or undefined when the selection is invalid.
 */
export function selectedStash(
  item: unknown,
  firstSelection: () => unknown
): StashSelection | undefined {
  const candidate = item && typeof item === 'object' && 'stash' in item ? item : firstSelection();

  if (!candidate || typeof candidate !== 'object') {
    return;
  }

  if (!('stash' in candidate) || !('repoRoot' in candidate)) {
    return;
  }

  // Tree nodes and our document command arguments share this plain selection shape.
  const value = candidate as StashSelection;

  if (!value.stash || typeof value.stash.sha !== 'string' || typeof value.repoRoot !== 'string') {
    return;
  }

  return {
    stash: { ...value.stash },
    repoRoot: value.repoRoot,
    filePath: value.filePath,
    snapshot: value.snapshot,
    stagedVersion: value.stagedVersion,
    status: value.status,
    oldPath: value.oldPath
  };
}

/**
 * Bind a secondary action to the saved index and its own rename or deletion status.
 *
 * @param item Captured mixed file row.
 * @param firstSelection Fallback for keyboard invocation.
 * @returns A selection for the staged version only.
 */
export function stagedSelection(item: unknown, firstSelection: () => unknown): StashSelection {
  const selected = selectedStash(item, firstSelection);
  if (!selected?.stagedVersion || !selected.filePath) {
    throw new Error('Select a file with a separate staged version.');
  }

  return {
    ...selected,
    snapshot: 'staged',
    status: selected.stagedVersion.status,
    oldPath: selected.stagedVersion.oldPath
  };
}

/**
 * Read the tag name from a tree item's command argument.
 *
 * @param item The command argument to inspect.
 * @returns The tag name when present as a string, or undefined.
 */
export function selectedTag(item: unknown): string | undefined {
  if (!item || typeof item !== 'object' || !('tag' in item)) {
    return;
  }

  return typeof item.tag === 'string' ? item.tag : undefined;
}
