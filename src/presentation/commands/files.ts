import { DOCUMENT_SCHEMES } from '../constants';
import type { FileAccess } from '../../core/ports';
import * as path from 'node:path';
import { errorMessage, type Stash } from '../../core/domain/models';
import type { StashWorkflows } from '../../core/usecases/stashes';
import type { StashDocumentProvider } from '../providers/documents';
import { progress, retryBusy, selectedStash, stagedSelection, type CommandUI } from './shared';

const MAX_PATCH_TITLE_LENGTH = 80;

/**
 * Create preview and restore handlers; resolve prompts before invoking guarded file mutations.
 *
 * @param ui Opens documents and diffs and prompts before file restoration.
 * @param workflows Prepares, checks, and executes selected-file restoration.
 * @param docProvider Invalidates cached stash document contents before opening a preview.
 * @param refresh Reloads stash data after restoration.
 * @param firstSelection Supplies the selected tree item when no stash argument is given.
 * @param files Checks whether the current side of a diff exists on disk.
 * @returns Handlers for stash previews, file diffs, file opening, and restoration.
 */
export function createFileCommands(
  ui: CommandUI,
  workflows: StashWorkflows,
  docProvider: Pick<StashDocumentProvider, 'invalidate'>,
  refresh: () => Promise<void>,
  firstSelection: () => unknown,
  files: FileAccess
) {
  return {
    showStash,
    openStagedFile: (item?: unknown) => openStashFile(stagedSelection(item, firstSelection)),
    compareStagedFile: (item?: unknown) => showFileDiff(stagedSelection(item, firstSelection)),
    restoreStagedFile: (item?: unknown) => restoreStashFile(stagedSelection(item, firstSelection)),
    showStashFile: showFileDiff,
    restoreStashFile,
    openStashFile,
    openWorkingFile
  };

  async function showStash(item?: unknown) {
    const selected = selectedStash(item, firstSelection);

    if (!selected?.repoRoot) {
      return;
    }
    const uri = stashUri(selected.repoRoot, selected.stash, selected.filePath);

    docProvider.invalidate(uri);
    const document = await ui.workspace.openTextDocument(uri);

    await ui.languages.setTextDocumentLanguage(document, 'diff');
    await ui.window.showTextDocument(document, { preview: true });
  }

  async function showFileDiff(item?: unknown) {
    const selected = selectedStash(item, firstSelection);

    if (!selected?.repoRoot || !selected.filePath) {
      return;
    }

    const stashedUri = stashFileUri(selected.repoRoot, selected.stash.sha, selected.filePath, false, selected.snapshot);

    docProvider.invalidate(stashedUri);
    await ui.workspace.openTextDocument(stashedUri);

    const absolutePath = path.join(selected.repoRoot, selected.filePath);
    let currentUri;

    if (await files.exists(absolutePath)) {
      currentUri = ui.Uri.file(absolutePath);
    } else {
      currentUri = stashFileUri(selected.repoRoot, selected.stash.sha, selected.filePath, true);
      docProvider.invalidate(currentUri);
      await ui.workspace.openTextDocument(currentUri);
    }

    const title = `${path.basename(selected.filePath)} (Current ↔ ${selected.snapshot ? 'Staged' : 'Stashed'})`;

    try {
      await ui.commands.executeCommand('vscode.diff', currentUri, stashedUri, title, {
        preview: true
      });
    } catch (error) {
      void ui.window.showErrorMessage(
        `Could not open diff for ${selected.filePath}: ${errorMessage(error)}`
      );
    }
  }

  async function restoreStashFile(item?: unknown) {
    const selected = selectedStash(item, firstSelection);

    if (!selected?.repoRoot || !selected.filePath) {
      return;
    }

    if (!selected.status) {
      return;
    }
    try {
      const prepared = await workflows.prepareFileApplication({
        ...selected,
        filePath: selected.filePath,
        status: selected.status
      });
      const paths = prepared.paths;
      const choice = await ui.window.showWarningMessage(
        `Apply File from${selected.snapshot ? ' the staged version of' : ''} “${selected.stash.title}” in ${selected.repoRoot}?`,
        {
          modal: true,
          detail: `${paths.join('\n')}\n\nThis replaces file contents (or deletes the file for a deletion). Renames also remove the old path. Local changes in these paths will be lost. The index is unchanged.`
        },
        'Apply File'
      );

      if (choice !== 'Apply File') {
        return;
      }
      const result = await retryBusy(ui, () =>
        progress(ui, 'Applying stash file…', () => workflows.applyStashFile(prepared))
      );

      if (!result) {
        return;
      }
      void ui.window.showInformationMessage(
        `Applied ${selected.filePath} from ${selected.stash.selector}`
      );
    } catch (error) {
      void ui.window.showErrorMessage(`Could not apply ${selected.filePath}: ${errorMessage(error)}`);
    } finally {
      await refresh();
    }
  }

  async function openStashFile(item?: unknown) {
    const selected = selectedStash(item, firstSelection);

    if (!selected?.repoRoot || !selected.filePath) {
      return;
    }

    try {
      const uri = stashFileUri(
        selected.repoRoot,
        selected.status === 'D' ? `${selected.stash.sha}^1` : selected.stash.sha,
        selected.filePath,
        false,
        selected.snapshot
      );

      docProvider.invalidate(uri);
      const document = await ui.workspace.openTextDocument(uri);

      await ui.window.showTextDocument(document, { preview: true });
    } catch (error) {
      void ui.window.showErrorMessage(`Could not open ${selected.filePath}: ${errorMessage(error)}`);
    }
  }

  async function openWorkingFile(item?: unknown) {
    const selected = selectedStash(item, firstSelection);

    if (!selected?.filePath) {
      return;
    }
    await ui.window.showTextDocument(
      await ui.workspace.openTextDocument(
        ui.Uri.file(path.join(selected.repoRoot, selected.filePath))
      ),
      { preview: true }
    );
  }

  function stashUri(repoRoot: string, stash: Stash, filePath?: string) {
    const label = filePath || stash.title || stash.selector;
    const safeTitle = label.replace(/[\\/?:*[\]"]/g, '-').slice(0, MAX_PATCH_TITLE_LENGTH);

    return ui.Uri.from({
      scheme: DOCUMENT_SCHEMES.patch,
      path: `/${safeTitle}.diff`,
      query: JSON.stringify({
        repoRoot,
        selector: stash.sha,
        filePath: filePath || undefined
      })
    });
  }

  function stashFileUri(repoRoot: string, selector: string, filePath: string, empty?: boolean, snapshot?: 'staged') {
    const parsed = path.posix.parse(filePath);
    const label = snapshot
      ? path.posix.join(parsed.dir, `${parsed.name} (staged)${parsed.ext}`)
      : filePath;
    return ui.Uri.from({
      scheme: DOCUMENT_SCHEMES.file,
      path: selector.endsWith('^1')
        ? `/${path.parse(filePath).name} (before deletion)${path.extname(filePath)}`
        : `/${empty ? 'empty/' : ''}${label}`,
      query: JSON.stringify({
        repoRoot,
        selector,
        filePath,
        snapshot,
        empty: Boolean(empty)
      })
    });
  }
}
