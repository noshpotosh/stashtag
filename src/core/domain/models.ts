export interface Stash {
  sha: string;
  selector: string;
  timestamp: number;
  message: string;
  branch?: string;
  title: string;
}

export type CreationResult = { kind: 'empty' } | { kind: 'created'; stash: Stash };

export type WorktreeGuard = (paths: readonly string[]) => void;

export class UnsavedFilesError extends Error {
  constructor(readonly paths: readonly string[]) {
    super(`Save or discard unsaved edits in ${paths.length} affected ${paths.length === 1 ? 'file' : 'files'} before retrying.`);
  }
}

export type StashIdentity = string | Pick<Stash, 'sha'>;
export type FileStatus = 'A' | 'U' | 'D' | 'R' | 'C' | 'T' | 'M';

export interface SavedVersion {
  snapshot?: 'staged';
  stagedVersion?: { status: FileStatus; oldPath?: string };
}

export interface StashFile extends SavedVersion {
  status: FileStatus;
  path: string;
  oldPath?: string;
  binary?: boolean;
  added?: number;
  deleted?: number;
  staged?: boolean;
  unstaged?: boolean;
  sizeBytes?: number;
  modeBefore?: string;
  modeAfter?: string;
}

export interface Repository {
  repoRoot: string;
  name: string;
}

export interface StashSelection extends SavedVersion {
  repoRoot: string;
  stash: Stash;
  filePath?: string;
  status?: FileStatus;
  oldPath?: string;
}

export interface FileSelection extends StashSelection {
  filePath: string;
  status: FileStatus;
}

export interface Disposable {
  dispose(): void;
}

export interface Tag {
  id: string;
  name: string;
}

export interface StashMetadata {
  tags: string[];
  branch?: string;
  logicalId?: string;
}

export interface RepositoryMetadata {
  version: 1;
  tags: Tag[];
  stashes: Record<string, StashMetadata>;
  migrated: boolean;
}

export interface MergeConflict {
  path: string;
  stage: string;
  base: string;
  current: string;
  incoming: string;
  result: string;
  text: boolean;
}

export interface PreparedChange {
  id: string;
  conflicts: MergeConflict[];
  kind: 'apply' | 'remove' | 'copy' | 'move';
}

export interface RecoveryOperation {
  id: string;
  description: string;
  status: string;
}

/**
 * Describe thrown values consistently for user-facing errors.
 *
 * @param error The thrown value to display.
 * @returns The error’s message or the string representation of a non-Error value.
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface RecoveryCleanupCandidate {
  id: string;
  status: 'complete' | 'needs recovery' | 'originals restored';
  revision: string;
  ageFrom: number;
}

export interface RecoveryCleanupPreview {
  candidates: RecoveryCleanupCandidate[];
  active: string[];
  recent: string[];
  malformed: string[];
  orphaned: string[];
}

export interface RecoveryCleanupResult {
  removed: number;
  skipped: string[];
  pruned: number;
  inventoryIncomplete: boolean;
}

/** Only raised when the shared writer lock was unavailable before any mutation. */
export class RepositoryBusyError extends Error {
  readonly name = 'RepositoryBusyError';
}
