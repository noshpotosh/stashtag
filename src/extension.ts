import * as vscode from 'vscode';
import { createApplication } from './container';

let application: ReturnType<typeof createApplication> | undefined;
let trustListener: vscode.Disposable | undefined;

/**
 * Start one application after workspace trust is granted and register it for cleanup.
 *
 * @param context VS Code activation context used to compose the app and register cleanup.
 * @returns A promise that settles after startup or after activation is deferred until trust is granted.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  if (!vscode.workspace.isTrusted) {
    if (!trustListener) {
      trustListener = vscode.workspace.onDidGrantWorkspaceTrust(() => {
        trustListener?.dispose();
        trustListener = undefined;
        void activate(context).catch((error) => {
          void vscode.window.showErrorMessage(`Stashtag: ${String(error)}`);
        });
      });
      context.subscriptions.push(trustListener);
    }

    return;
  }

  if (application) {
    return;
  }

  const created = createApplication(context);
  application = created;
  context.subscriptions.push(created);

  try {
    await created.start();
  } catch (error) {
    if (application === created) {
      application = undefined;
    }

    throw error;
  }
}

/**
 * Release the trust listener and application; repeated calls are safe.
 *
 * @returns Completion of temporary session cleanup.
 */
export async function deactivate(): Promise<void> {
  trustListener?.dispose();
  trustListener = undefined;
  const active = application;
  application = undefined;
  await active?.dispose();
}
