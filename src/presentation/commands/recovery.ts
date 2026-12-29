import type {
  RecoveryCleanupCandidate, RecoveryCleanupPreview, RecoveryCleanupResult
} from '../../core/domain/models';
import { retryBusy, type CommandUI } from './shared';

const NEEDS_RECOVERY = 'needs recovery';
const ORIGINALS_RESTORED = 'originals restored';

interface Maintenance {
  preview(root: string, cutoff: number): Promise<RecoveryCleanupPreview>;
  run(root: string, cutoff: number, confirmed: RecoveryCleanupCandidate[]): Promise<RecoveryCleanupResult>;
}

/**
 * Preview the captured repository and request separate consent for sensitive recovery states.
 *
 * @param ui Prompts at the VS Code boundary.
 * @param maintenance Reads and cleans recovery inventory for the captured repository.
 * @param repoRoot Returns the currently selected repository.
 * @param retentionDays Supplies the age shown initially in the cutoff prompt.
 * @param dayMs Converts a cutoff in days to milliseconds.
 * @returns Command handler for recovery cleanup.
 */
export function createRecoveryCommands(
  ui: CommandUI,
  maintenance: Maintenance,
  repoRoot: () => string | undefined,
  retentionDays: (root: string) => number,
  dayMs: number
) {
  return {
    async cleanUpRecoveryHistory() {
      const root = repoRoot();

      if (!root) {
        return;
      }

      const days = await ui.window.showInputBox({
        title: 'Clean Up Recovery History…',
        prompt: `Enter the minimum age in days for recovery operations in ${root}.`,
        value: String(retentionDays(root)),
        validateInput: (value) => isAge(value) ? undefined : 'Enter a whole number of days, zero or greater.'
      });

      if (days === undefined || !isAge(days)) {
        return;
      }

      const cutoff = Date.now() - Number(days) * dayMs;
      const checked = await retryBusy(ui, () => maintenance.preview(root, cutoff));

      if (!checked) {
        return;
      }

      const preview = checked.value;
      const statuses = preview.candidates.map(({ status }) => status);
      const count = (status: RecoveryCleanupCandidate['status']) =>
        statuses.filter((value) => value === status).length;
      const action = 'Clean Up';
      const confirmed = await ui.window.showWarningMessage(
        `Clean up recovery history for ${root}?`,
        {
          modal: true,
          detail: [
            `Minimum age in days: ${days}`,
            `Eligible operations: ${count('complete')} complete, ${count(NEEDS_RECOVERY)} needing recovery, ${count(ORIGINALS_RESTORED)} with originals restored.`,
            skippedSummary(preview),
            'Removed operations will no longer be available in Recover Stash Operation.'
          ].join('\n')
        },
        action
      );

      if (confirmed !== action) {
        return;
      }

      const candidates = preview.candidates.filter(({ status }) => status === 'complete');
      const review = 'Delete recovery data';

      await confirmStatus(NEEDS_RECOVERY, `Delete data for ${count(NEEDS_RECOVERY)} operations that still need recovery?`);
      await confirmStatus(ORIGINALS_RESTORED, `Delete recovery data for ${count(ORIGINALS_RESTORED)} operations with originals restored?`);

      const cleaned = await retryBusy(ui, () => maintenance.run(root, cutoff, candidates));

      if (!cleaned) {
        return;
      }

      const result = cleaned.value;
      const confirmedIds = new Set(candidates.map(({ id }) => id));
      const declined = preview.candidates.filter(({ id }) => !confirmedIds.has(id)).map(({ id }) => id);
      const items = [
        ...itemsWithReason(result.skipped, 'Candidate or recovery refs changed'),
        ...itemsWithReason(declined, 'Deletion declined'),
        ...itemsWithReason(preview.active, 'Prepared or published'),
        ...itemsWithReason(preview.recent, 'Newer than the cutoff'),
        ...itemsWithReason(preview.malformed, 'Malformed or unreadable journal'),
        ...itemsWithReason(preview.orphaned, 'Ref group without a readable journal')
      ];
      const showSkipped = 'Show Skipped Items';
      const message = [
        `Removed ${result.removed} recovery operations and ${result.pruned} stale stash records. Skipped ${result.skipped.length + declined.length} reviewed operations.`,
        skippedSummary(preview),
        result.inventoryIncomplete ? 'Metadata pruning was skipped because the recovery inventory was incomplete.' : ''
      ].filter(Boolean).join(' ');
      const choice = await ui.window.showInformationMessage(message, ...(items.length ? [showSkipped] : []));

      if (choice === showSkipped) {
        await ui.window.showQuickPick(items, { title: `Skipped recovery items for ${root}` });
      }

      async function confirmStatus(status: RecoveryCleanupCandidate['status'], message: string) {
        const matching = preview.candidates.filter((candidate) => candidate.status === status);

        if (matching.length &&
            await ui.window.showWarningMessage(message, { modal: true }, review) === review) {
          candidates.push(...matching);
        }
      }
    }
  };

  function skippedSummary(preview: RecoveryCleanupPreview) {
    return `Preserved: ${preview.active.length} prepared or published, ${preview.recent.length} newer than the cutoff, ${preview.malformed.length} malformed journals, ${preview.orphaned.length} ref groups without a readable journal.`;
  }

  function itemsWithReason(ids: string[], reason: string) {
    return ids.map((id) => ({ label: id, description: reason }));
  }

  function isAge(value: string) {
    return /^\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value) * dayMs);
  }
}
