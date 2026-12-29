import type {
  CreationResult,
  WorktreeGuard,
  Disposable,
  FileStatus,
  FileSelection,
  MergeConflict,
  PreparedChange,
  RecoveryOperation,
  Repository,
  Stash,
  StashFile,
  StashIdentity
} from '../domain/models';

export interface GitPort {
  listStashes(root: string): Promise<Stash[]>;
  listStashFiles(root: string, stash: StashIdentity): Promise<StashFile[]>;
  createStash(
    root: string,
    message: string,
    onCreated?: (stash: Stash) => Promise<void>,
    guard?: () => void
  ): Promise<CreationResult>;
  applyStash(root: string, stash: StashIdentity, guard?: WorktreeGuard): Promise<string>;
  popStash(root: string, stash: StashIdentity, guard?: WorktreeGuard): Promise<string>;
  dropStash(root: string, stash: StashIdentity): Promise<string>;
  renameStash(root: string, stash: StashIdentity, message: string): Promise<void>;
  fingerprint(root: string, paths: readonly string[]): Promise<string>;
  applyStashFile(
    root: string,
    stash: StashIdentity,
    filePath: string,
    status: FileStatus,
    oldPath?: string,
    guard?: () => Promise<void>,
    snapshot?: 'staged'
  ): Promise<void>;
  showStashFileContent(root: string, stash: StashIdentity, filePath: string, snapshot?: 'staged'): Promise<string>;
  showStashPatch(root: string, stash: StashIdentity): Promise<string>;
  showStashFilePatch(root: string, stash: StashIdentity, filePath: string): Promise<string>;
}

export interface TagPersistence {
  getTags(): string[];
  setTags(tags: string[]): Promise<void>;
}

export interface RepositoryResolver {
  resolve(): Promise<Repository | undefined>;
}

/** Filesystem reads used by presentation without importing filesystem APIs. */
export interface FileAccess {
  exists(path: string): Promise<boolean>;
}

export interface DirtyFiles {
  pending(root: string): { paths: string[]; save(): Promise<void> };
  ensureClean(root: string): void;
  ensureSaved(root: string, paths: readonly string[]): void;
}

export interface Scheduler {
  schedule(callback: () => void, milliseconds: number): Disposable;
}

export interface RepositoryMetadataPort {
  load(root: string, stashes: Stash[]): Promise<void>;
  getTags(): string[];
  getTagId(name: string): string;
  matches(sha: string, tag: string): boolean;
  identity(sha: string): string;
  branch(sha: string): string | undefined;
  setTags(tags: string[]): Promise<void>;
  assign(root: string, sha: string, tags: string[]): Promise<void>;
  renameTag(oldName: string, newName: string): Promise<void>;
  remap(root: string, oldSha: string, newSha: string, branch?: string): Promise<void>;
}

export interface ChangePort {
  prepareApply(selection: FileSelection): Promise<PreparedChange>;
  prepareTransfer(
    selection: FileSelection,
    kind: 'remove' | 'copy' | 'move',
    targetSha?: string
  ): Promise<PreparedChange>;
  resolve(
    id: string,
    index: number,
    choice: 'current' | 'incoming' | 'delete' | 'merged'
  ): Promise<void>;
  apply(id: string, guard: () => Promise<void>, conflicted?: boolean): Promise<void>;
  publish(id: string): Promise<void>;
  cancel(id: string): Promise<void>;
  recoveries(root: string): Promise<RecoveryOperation[]>;
  recover(root: string, id: string): Promise<void>;
}

export interface MergeEditorPort {
  open(conflict: MergeConflict, output?: string): Promise<void>;
}
