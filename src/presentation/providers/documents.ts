import { DOCUMENT_SCHEMES } from '../constants';
import * as vscode from 'vscode';
import type { GitPort } from '../../core/ports';

/** Serve immutable stash previews and own the invalidation emitter until disposal. */
export class StashDocumentProvider implements vscode.TextDocumentContentProvider {
  private readonly _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;

  constructor(private readonly git: GitPort) {}

  dispose() {
    this._onDidChange.dispose();
  }

  invalidate(uri: vscode.Uri) {
    this._onDidChange.fire(uri);
  }

  async provideTextDocumentContent(uri: vscode.Uri) {
    const { repoRoot, selector, filePath, empty, snapshot } = JSON.parse(uri.query);

    if (uri.scheme === DOCUMENT_SCHEMES.file) {
      if (empty) {
        return '';
      }

      return this.git.showStashFileContent(repoRoot, selector, filePath, snapshot);
    }
    if (filePath) {
      return this.git.showStashFilePatch(repoRoot, selector, filePath);
    }

    return this.git.showStashPatch(repoRoot, selector);
  }
}

export class StashFileDecorationProvider implements vscode.FileDecorationProvider {
  provideFileDecoration(uri: vscode.Uri) {
    if (uri.scheme !== DOCUMENT_SCHEMES.tree) {
      return undefined;
    }
    const status = uri.query;
    const labels: Record<string, string> = {
      A: 'Added',
      U: 'Untracked',
      D: 'Deleted',
      R: 'Renamed',
      C: 'Copied',
      T: 'Type Change',
      M: 'Modified'
    };

    return new vscode.FileDecoration(
      status || 'M',
      labels[status] || labels.M,
      new vscode.ThemeColor('descriptionForeground')
    );
  }
}
