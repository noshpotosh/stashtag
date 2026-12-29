import type { FileSelection, Stash, StashSelection } from '../domain/models';
import type { DirtyFiles, GitPort } from '../ports';

export interface PreparedFileApplication {
  readonly selection: Readonly<FileSelection>;
  readonly paths: readonly string[];
  readonly fingerprint: string;
}

/**
 * Delegate stash mutations; file application captures selections and rechecks safety in the mutation queue.
 *
 * @param git Stash operations and working-file fingerprint access.
 * @param dirtyFiles Checks selected paths for unsaved editor changes.
 * @returns Stash workflows for creating, applying, renaming, dropping, and restoring changes.
 */
export function createStashWorkflows(git: GitPort, dirtyFiles: DirtyFiles) {
  return {
    pending: dirtyFiles.pending,
    createStash: (
      root: string,
      message: string,
      onCreated?: (stash: Stash) => Promise<void>
    ) => git.createStash(root, message, onCreated, () => dirtyFiles.ensureClean(root)),
    applyStash: (selection: StashSelection) =>
      git.applyStash(selection.repoRoot, selection.stash, paths => dirtyFiles.ensureSaved(selection.repoRoot, paths)),
    popStash: (selection: StashSelection) =>
      git.popStash(selection.repoRoot, selection.stash, paths => dirtyFiles.ensureSaved(selection.repoRoot, paths)),
    dropStash: (selection: StashSelection) => git.dropStash(selection.repoRoot, selection.stash),
    renameStash: (selection: StashSelection, message: string) =>
      git.renameStash(selection.repoRoot, selection.stash, message),

    /** Freeze the selection, reject unsaved files, then capture the disk fingerprint. */
    async prepareFileApplication(input: FileSelection): Promise<PreparedFileApplication> {
      const selection = Object.freeze({ ...input, stash: Object.freeze({ ...input.stash }) });
      const paths = Object.freeze([
        selection.filePath,
        ...(selection.status === 'R' && selection.oldPath ? [selection.oldPath] : [])
      ]);

      dirtyFiles.ensureSaved(selection.repoRoot, paths);
      return Object.freeze({
        selection,
        paths,
        fingerprint: await git.fingerprint(selection.repoRoot, paths)
      });
    },

    /** Apply the captured file after rechecking safety inside the mutation queue. */
    async applyStashFile(prepared: PreparedFileApplication): Promise<void> {
      const { selection, paths, fingerprint } = prepared;
      await git.applyStashFile(
        selection.repoRoot,
        selection.stash,
        selection.filePath,
        selection.status,
        selection.oldPath,
        async () => {
          dirtyFiles.ensureSaved(selection.repoRoot, paths);
          if (fingerprint !== (await git.fingerprint(selection.repoRoot, paths))) {
            throw new Error('A file changed while confirmation was open. Review it and try again.');
          }
        },
        selection.snapshot
      );
    }
  };
}

export type StashWorkflows = ReturnType<typeof createStashWorkflows>;
