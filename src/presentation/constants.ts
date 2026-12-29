/** Public identifiers: preserve these values across refactors and releases. */
export const COMMANDS = {
  openStagedFile: 'gitStashes.openStagedFile',
  compareStagedFile: 'gitStashes.compareStagedFile',
  applyStagedFile: 'gitStashes.applyStagedFile',
  restoreStagedFile: 'gitStashes.restoreStagedFile',
  refresh: 'gitStashes.refresh',
  expandTags: 'gitStashes.expandTags',
  collapseTags: 'gitStashes.collapseTags',
  createTag: 'gitStashes.createTag',
  deleteTag: 'gitStashes.deleteTag',
  createStash: 'gitStashes.createStash',
  showStash: 'gitStashes.showStash',
  showStashFile: 'gitStashes.showStashFile',
  applyStashFile: 'gitStashes.applyStashFile',
  openStashFile: 'gitStashes.openStashFile',
  applyOrPopStash: 'gitStashes.applyOrPopStash',
  applyStash: 'gitStashes.applyStash',
  popStash: 'gitStashes.popStash',
  renameStash: 'gitStashes.renameStash',
  dropStash: 'gitStashes.dropStash',
  selectRepository: 'gitStashes.selectRepository',
  manageTags: 'gitStashes.manageTags',
  clearTags: 'gitStashes.clearTags',
  removeFromTag: 'gitStashes.removeFromTag',
  renameTag: 'gitStashes.renameTag',
  restoreStashFile: 'gitStashes.restoreStashFile',
  openWorkingFile: 'gitStashes.openWorkingFile',
  removeStashFile: 'gitStashes.removeStashFile',
  copyStashFile: 'gitStashes.copyStashFile',
  moveStashFile: 'gitStashes.moveStashFile',
  completeStashOperation: 'gitStashes.completeStashOperation',
  cancelStashOperation: 'gitStashes.cancelStashOperation',
  cleanUpRecoveryHistory: 'gitStashes.cleanUpRecoveryHistory',
  recoverStashOperation: 'gitStashes.recoverStashOperation'
} as const;

export const VIEWS = {
  stashes: 'gitStashes.stashes'
} as const;

export const CONTEXT_KEYS = {
  hasRepo: 'gitStashes.hasRepo',
  hasTags: 'gitStashes.hasTags'
} as const;

export const DOCUMENT_SCHEMES = {
  patch: 'git-stash',
  file: 'git-stash-file',
  tree: 'git-stash-tree',
  merge: 'git-stash-merge'
} as const;

/** Tree item contexts referenced by contributed menus. */
export const TREE_CONTEXTS = {
  message: 'message',
  tag: 'tag',
  stash: 'stash',
  folder: 'stashFolder',
  mixedFile: 'stashFileMixed',
  file: 'stashFile'
} as const;

export const RECOVERY_RETENTION_SETTING = 'gitStashes.recoveryRetentionDays';
