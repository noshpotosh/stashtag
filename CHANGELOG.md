# Changelog

## 1.0.1 pre-release

- Use the blue Stashtag portfolio icon in the Marketplace and VS Code Extensions view.

## 1.0.0 release candidate

- Rename the extension to Stashtag (`Noshpotosh.stashtag`). Disable older local builds before installing to avoid duplicate commands.
- Restore staged and unstaged changes separately when applying or popping a stash. Keep unrelated staged work intact.
- Show staged-only edits and offer a Staged Version menu for files with different staged and final versions.
- Offer to save unsaved files in the selected repository before creating a stash. Show affected unsaved files before Apply or Pop.
- Verify stash creation independently of its name and clear saved untracked files from the working tree.
- Verify destination stashes before removing originals during file transfers.

## 0.4.0

- Coordinate stash and working file changes across windows and linked worktrees. Retry a busy operation without losing the original selection.
- Restore case-only file renames safely and protect unsaved edits under alternate spellings.
- Preserve private file permissions and respect the system permission mask when restoring new files.
- Announce tag counts, branches and file status to screen readers.

## 0.3.4 beta

- Show saved staged/unstaged status in file tooltips.
- Show binary file sizes, using the original size for deleted files.
- Show executable permission changes when present.

## 0.3.3 beta

- Show the source branch in stash tooltips.

## 0.3.2 beta

- Use neutral grey for stash filenames while retaining status badges.
- Simplify stash tooltips to stash number, file count, colored line totals, and age.

## 0.3.1 beta

- Show tag and stash line totals only in hover tooltips.
- Color tooltip additions and removals using theme-aware green and red.
- Keep per-file line counts beside filenames and safely escape tooltip content.

## 0.3.0 beta

- Unified Stashtag tree with visible line statistics, branch details, and read-only file previews.
- Explicit repository-local tags shared across linked worktrees, with migration from existing filters.
- Merge individual file changes without changing the index; resolve conflicts in VS Code's merge editor.
- Remove, copy, and move stash files, preserving staged and untracked snapshots.
- Recoverable stash rewrites with retained Git refs and operation journals.


## 0.2.0 — Beta candidate

- Select and remember the repository independently of the active editor.
- Use commit identities for stash content, actions, tree nodes, and previews.
- Queue Git mutations across linked worktrees; validate reflog identities before cleanup.
- Keep stashes after conflicts and explain partial pop/rename outcomes.
- Rename using a replacement commit with unchanged snapshots before removing the original entry.
- Confirm single-file replacements, reject unsaved or concurrently changed files, preserve index state and binary bytes, and guard symlink paths.
- Parse filenames using NUL delimiters, including rename paths.
- Distinguish loading, missing content, and Git failures; coalesce refreshes and discard stale results.
- Add test suites, cross-platform CI, packaging checks, license, and documentation.

## 0.1.1

- Local VSIX with Tags/Untagged views, stash/file actions, and tag reordering.
