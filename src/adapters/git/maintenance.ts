import type {
  RecoveryCleanupCandidate, RecoveryCleanupPreview, RecoveryCleanupResult
} from '../../core/domain/models';
import type { GitAdapter } from './index';
import { createRecoveryStore } from './recovery';

type Inventory = Awaited<ReturnType<ReturnType<typeof createRecoveryStore>['inventory']>>;

/**
 * Run repository maintenance once per common directory after a successful, complete attempt.
 *
 * @param commonDirectory Resolve a worktree's canonical Git directory.
 * @param work Do the work and return whether it completed.
 * @returns A refreshable task and its disposal handle.
 */
export function createRepositoryTask(
  commonDirectory: (root: string) => Promise<string>,
  work: (root: string, common: string, isActive: () => boolean) => Promise<boolean>
) {
  const lookingUp = new Set<string>();
  const running = new Set<string>();
  const completed = new Set<string>();
  const completedRoots = new Set<string>();
  let disposed = false;

  return {
    async run(root: string) {
      if (disposed || completedRoots.has(root) || lookingUp.has(root)) {
        return;
      }

      lookingUp.add(root);

      try {
        const common = await commonDirectory(root);

        if (disposed || running.has(common)) {
          return;
        }

        if (!completed.has(common)) {
          await runWork(root, common);
        }

        if (completed.has(common)) {
          completedRoots.add(root);
        }
      } finally {
        lookingUp.delete(root);
      }
    },
    dispose() {
      disposed = true;
      completed.clear();
      completedRoots.clear();
    }
  };

  async function runWork(root: string, common: string) {
    running.add(common);

    try {
      if (await work(root, common, () => !disposed) && !disposed) {
        completed.add(common);
      }
    } finally {
      running.delete(common);
    }
  }
}

/**
 * Coordinate expiry, manually authorized cleanup, and pruning against fresh repository snapshots.
 *
 * @param git Git adapter for queueing and listing all stashes.
 * @param prune Update repository metadata after obtaining a fresh inventory under its lock.
 * @returns Operations to preview manual cleanup, execute it, and run automatic maintenance.
 */
export function createRecoveryMaintenance(
  git: Pick<GitAdapter, 'mutate' | 'listStashes' | 'commonDirectory' | 'runGit'>,
  prune: (root: string, inventory: () => Promise<Set<string> | undefined>) => Promise<number>
) {
  const recovery = createRecoveryStore(git);

  return {
    async preview(root: string, cutoff: number): Promise<RecoveryCleanupPreview> {
      const inventory = await recovery.exclusive(root, () => recovery.inventory(root));
      return preview(inventory, cutoff);
    },
    run
  };

  /** Revalidate confirmed journal revisions before deleting and keep refs if they changed. */
  async function run(
    root: string, cutoff: number | undefined, confirmed?: RecoveryCleanupCandidate[]
  ): Promise<RecoveryCleanupResult> {
    return git.mutate(root, async () => {
      const inventory = await recovery.inventory(root);
      const candidates = confirmed ?? (cutoff === undefined ? [] : preview(inventory, cutoff)
        .candidates.filter(({ status }) => status === 'complete'));
      let removed = 0;
      const skipped: string[] = [];

      for (const candidate of candidates) {
        const entry = inventory.entries.get(candidate.id);
        const eligible = entry && cutoff !== undefined && entry.ageFrom <= cutoff;
        const sameRevision = entry?.revision === candidate.revision && entry.ageFrom === candidate.ageFrom;
        const unchanged = sameRevision && entry.journal.status === candidate.status;

        if (eligible && unchanged &&
            await recovery.remove(root, entry, inventory.refs.get(candidate.id) ?? new Map())) {
          removed++;
        } else {
          skipped.push(candidate.id);
        }
      }

      let inventoryIncomplete = false;
      const pruned = await prune(root, async () => {
        const shas = await retainedShas(root);
        inventoryIncomplete = !shas;

        return shas;
      });

      return { removed, skipped, pruned, inventoryIncomplete };
    });
  }

  /** Promise a complete set or leave every metadata record intact. */
  async function retainedShas(root: string) {
    try {
      const retained = await recovery.inventory(root);

      if (retained.malformed.length) {
        return undefined;
      }

      const shas = new Set((await git.listStashes(root, true)).map(({ sha }) => sha));

      for (const { journal } of retained.entries.values()) {
        for (const { sha } of [...journal.originals, ...journal.replacements]) {
          shas.add(sha);
        }
      }

      for (const refs of retained.refs.values()) {
        for (const { sha } of refs.values()) {
          shas.add(sha);
        }
      }

      return shas;
    } catch {
      return undefined;
    }
  }
}

function preview(inventory: Inventory, cutoff: number): RecoveryCleanupPreview {
  const { entries, malformed, refs } = inventory;
  const result: RecoveryCleanupPreview = {
    candidates: [],
    active: [],
    recent: [],
    malformed,
    orphaned: [...refs.keys()].filter((id) => !entries.has(id))
  };

  for (const { journal: { id, status }, ageFrom, revision } of entries.values()) {
    if (status === 'prepared' || status === 'published') {
      result.active.push(id);
    } else if (ageFrom > cutoff) {
      result.recent.push(id);
    } else {
      result.candidates.push({ id, status, revision, ageFrom });
    }
  }

  return result;
}
