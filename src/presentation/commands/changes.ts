import * as path from 'node:path';
import type { ChangePort, DirtyFiles, MergeEditorPort } from '../../core/ports';
import type { FileSelection, PreparedChange } from '../../core/domain/models';
import type { StashStore } from '../../core/stashStore';
import { retryBusy, selectedStash, stagedSelection, type CommandUI } from './shared';

/**
 * Retain pending merge inputs until completion or cancellation.
 * The injected change service owns temporary resources and their final disposal.
 *
 * @param ui Supplies prompts and operation notifications.
 * @param changes Prepares, applies, publishes, and cancels file changes and handles recovery.
 * @param dirty Checks selected working files and merge results for unsaved edits.
 * @param store Supplies destination stashes, tags, statistics, and the recovery repository.
 * @param refresh Reloads stash data after an operation.
 * @param firstSelection Supplies the selected tree item when no stash argument is given.
 * @param mergeEditor Opens conflicts for editing.
 * @returns Handlers for file apply, transfer, removal, and operation completion, cancellation, and recovery.
 */
export function createChangeCommands(
  ui: CommandUI,
  changes: ChangePort,
  dirty: DirtyFiles,
  store: StashStore,
  refresh: () => Promise<void>,
  firstSelection: () => unknown,
  mergeEditor: MergeEditorPort
) {
  const pending = new Map<string, { change: PreparedChange; selection: FileSelection }>();

  return {
    applyStashFile,
    applyStagedFile: (item?: unknown) => applyStashFile(stagedSelection(item, firstSelection)),
    removeStashFile: (item?: unknown) => transfer(item, 'remove'),
    copyStashFile: (item?: unknown) => transfer(item, 'copy'),
    moveStashFile: (item?: unknown) => transfer(item, 'move'),
    completeStashOperation: () => complete(),
    async cancelStashOperation() {
      const id = await pickPending();

      if (id) {
        pending.delete(id);
        await changes.cancel(id);
      }
    },
    async recoverStashOperation() {
      const root = store.repoRoot;

      if (!root) {
        return;
      }
      const operations = await changes.recoveries(root);
      const chosen = await ui.window.showQuickPick(
        operations.map((operation) => ({
          label: operation.description,
          description: operation.status,
          id: operation.id
        })),
        { title: 'Restore original stashes from an operation' }
      );

      if (!chosen) {
        return;
      }
      if (!await retryBusy(ui, () => changes.recover(root, chosen.id))) {
        return;
      }
      await refresh();
      await ui.window.showInformationMessage(
        'Missing original stashes restored. Replacement stashes were kept for review.'
      );
    }
  };

  async function applyStashFile(item?: unknown) {
    const selected = selection(item);

    if (!selected) {
      return;
    }
    const paths = [
      selected.filePath,
      ...(selected.status === 'R' && selected.oldPath ? [selected.oldPath] : [])
    ];

    dirty.ensureSaved(selected.repoRoot, paths);
    const change = await changes.prepareApply(selected);

    try {
      for (let i = 0; i < change.conflicts.length; i++) {
        if (!change.conflicts[i].text && !(await chooseSpecial(change, i))) {
          return;
        }
      }
      const text = change.conflicts.filter((conflict) => conflict.text);

      if (text.length && !await confirmMerge()) {
        return;
      }

      const applied = await retryBusy(ui, () => changes.apply(
        change.id,
        async () => dirty.ensureSaved(selected.repoRoot, paths),
        text.length > 0
      ));

      if (!applied) {
        return;
      }

      if (text.length) {
        for (const conflict of text) {
          await mergeEditor.open(conflict, path.join(selected.repoRoot, conflict.path));
        }
        // Inputs must remain available while the merge editor is open.
        pending.set(change.id, { change, selection: selected });
        await ui.window.showInformationMessage(
          'Resolve and save the working file. The stash has been retained.'
        );
      } else {
        void ui.window.showInformationMessage(`Applied changes from ${selected.filePath}`);
      }
    } finally {
      if (!pending.has(change.id)) {
        await changes.cancel(change.id);
      }
      await refresh();
    }
  }

  async function confirmMerge() {
    const action = 'Resolve in Merge Editor';
    const choice = await ui.window.showWarningMessage(
      'Resolve conflicting stash changes in your working files?',
      {
        modal: true,
        detail: 'The merge editor will edit the working file directly. Cancelling can leave partial resolution. Your stash and index are retained.'
      },
      action
    );

    return choice === action;
  }

  async function transfer(item: unknown, kind: 'remove' | 'copy' | 'move') {
    const selected = selection(item);

    if (!selected) {
      return;
    }
    let targetSha: string | undefined;

    if (kind !== 'remove') {
      const candidates = store.stashes.filter((stash) => stash.sha !== selected.stash.sha);
      const destination = await ui.window.showQuickPick(
        candidates.map((stash) => ({
          label: stash.title,
          description: `${stash.branch || 'Unknown branch'} · ${store
            .getTags()
            .filter((tag) => store.matches(stash, tag))
            .join(', ')}`,
          detail: `${stash.selector} · ${statistics(stash.sha)}`,
          stash
        })),
        {
          title: `${kind === 'copy' ? 'Copy' : 'Move'} ${selected.filePath} to Stash`,
          matchOnDescription: true,
          matchOnDetail: true
        }
      );

      if (!destination) {
        return;
      }
      targetSha = destination.stash.sha;
    } else if (
      (await ui.window.showWarningMessage(
        `Remove ${selected.filePath} from “${selected.stash.title}”?`,
        {
          modal: true,
          detail:
            'Removes saved changes, including both paths of a rename. An empty stash is removed. Your working files and index are unchanged; originals remain recoverable.'
        },
        'Remove'
      )) !== 'Remove'
    ) {
      return;
    }
    const change = await changes.prepareTransfer(selected, kind, targetSha);

    try {
      for (let i = 0; i < change.conflicts.length; i++) {
        if (!change.conflicts[i].text && !(await chooseSpecial(change, i))) {
          return;
        }
      }
      const textConflicts = change.conflicts.filter((conflict) => conflict.text);

      if (textConflicts.length) {
        await openTransferConflicts(change, selected, kind, textConflicts);
      } else {
        await retryBusy(ui, () => changes.publish(change.id));
      }
    } finally {
      if (!pending.has(change.id)) {
        await changes.cancel(change.id);
      }
      await refresh();
    }
  }

  async function complete(id?: string) {
    id ||= await pickPending();
    if (!id) {
      return;
    }
    const value = pending.get(id);

    if (!value) {
      return;
    }
    const sessionId = id;
    const completed = await retryBusy(ui, async () => {
      for (const [index, conflict] of value.change.conflicts.entries()) {
        if (conflict.text) {
          dirty.ensureSaved(path.dirname(conflict.result), [path.basename(conflict.result)]);
          await changes.resolve(sessionId, index, 'merged');
        }
      }

      await changes.publish(sessionId);
    });

    if (!completed) {
      return;
    }
    pending.delete(id);
    await refresh();
    await ui.window.showInformationMessage('Stash operation completed.');
  }

  async function openTransferConflicts(
    change: PreparedChange,
    selected: FileSelection,
    kind: 'remove' | 'copy' | 'move',
    conflicts: PreparedChange['conflicts']
  ) {
    pending.set(change.id, { change, selection: selected });

    for (const conflict of conflicts) {
      await mergeEditor.open(conflict);
    }

    const completeLabel = kind === 'copy' ? 'Complete Copy' : 'Complete Move';
    const cancelLabel = 'Cancel Operation';
    const choice = await ui.window.showInformationMessage(
      'Resolve and save each result. Originals stay intact until completion. Reloading VS Code ends the transfer and discards temporary results.',
      completeLabel,
      cancelLabel
    );

    if (choice === completeLabel) {
      await complete(change.id);
    } else if (choice === cancelLabel) {
      pending.delete(change.id);
      await changes.cancel(change.id);
    }
  }

  function selection(item: unknown): FileSelection | undefined {
    const value = selectedStash(item, firstSelection);

    return value?.filePath && value.status ? (value as FileSelection) : undefined;
  }

  async function chooseSpecial(change: PreparedChange, index: number) {
    const conflict = change.conflicts[index];
    const choice = await ui.window.showQuickPick(
      [
        { label: 'Keep Current', value: 'current' as const },
        { label: 'Use Stashed', value: 'incoming' as const },
        { label: 'Delete File', value: 'delete' as const }
      ],
      {
        title: `${conflict.stage}: ${conflict.path}`,
        placeHolder: 'Choose how to resolve this binary, deletion, rename, or type conflict'
      }
    );

    if (!choice) {
      return false;
    }
    await changes.resolve(change.id, index, choice.value);

    return true;
  }

  function statistics(sha: string) {
    const files = store.stats(sha);

    if (files?.some((file) => file.sizeBytes !== undefined && file.binary === undefined)) {
      return 'Statistics unavailable';
    }

    return files
      ? `+${files.reduce((n, f) => n + (f.added || 0), 0)} −${files.reduce((n, f) => n + (f.deleted || 0), 0)}`
      : 'Statistics loading';
  }

  async function pickPending() {
    const result = await ui.window.showQuickPick(
      [...pending]
        .filter(([, value]) => value.change.kind !== 'apply')
        .map(([id, value]) => ({ label: `${value.change.kind}: ${value.selection.filePath}`, id })),
      { title: 'Pending Stash Operation' }
    );

    return result?.id;
  }
}
