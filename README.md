# Stashtag

Organize related Git stashes in one native VS Code Source Control tree. Assign multiple tags, inspect saved files, apply individual changes, and copy or move files between stashes.

**VS Code 1.90+ · Git 2.32+ · Desktop and remote filesystem workspaces**

![A tagged stash in Source Control and a comparison of the working and saved greeting.js](https://raw.githubusercontent.com/noshpotosh/stashtag/main/media/stashtag.png)

## Try your first stash

1. Open a trusted Git checkout and save a small change to a tracked file.
2. Open **Source Control → Stashtag** and select the repository. Choose **Create Stash…** and enter a name. Git saves staged, unstaged and untracked changes and clears them from the working tree.
3. Expand the new stash. Select a file to preview its saved contents or choose **Compare with Working File** to inspect the diff.
4. Choose **Apply** to bring your changes back. Check the working files before you decide whether to drop the saved stash.

If the selected repository has unsaved files, **Save All & Create Stash** saves the listed files before running Git. Cancel to leave them alone. A failed save stops the stash. Files already saved remain on disk. Git ignores excluded files as usual.

## Browse and organize

Open **Source Control → Stashtag** in a trusted Git workspace. Select a repository from the header when needed. Tag groups appear first, followed by untagged stashes. Stashes and files have the same actions in either location.

- Use **Expand Tags** in the Stashtag view menu to open tag groups. Use **Collapse All** in the toolbar to collapse the tree.
- Tag rows show stash counts and total `+added −removed` lines.
- Stash rows show line counts and the original branch. Hover for dates and details.
- File rows show line counts or **Binary**. Statistics describe changes against the stash's original base, including untracked files; they are not comparisons against your current working tree.
- Click a filename to open its read-only saved contents. Deleted files open the version before deletion.
- **Staged only** marks a saved edit that exists in the index even though the working file matched the original commit. The row shows the staged edit and counts it once.
- For a file with different staged and final edits, click the file to see the final version. Right-click and choose **Staged Version** to preview, compare, apply or restore the staged version. For example, you can recover a staged bug fix without the logging you added later.
- Use **Compare with Working File** for a current-versus-stashed diff, including unsaved working-file edits.

Create tags from the view menu. Use **Manage Tags…** on a stash or drag it onto a tag to assign it. A stash can belong to multiple tags. **Remove from This Tag** removes one assignment; **Clear Tags** returns the stash to the root. Drag tags to reorder them. Creating a stash from a tag automatically assigns it.

Tags are explicit local metadata, not Git tags or message filters. They live in `<git-common-dir>/git-stashes/metadata.json`, shared by windows and linked worktrees, and are never committed. Existing workspace filters migrate once for each repository: names/order and currently matching assignments are preserved. Future stashes require explicit assignment. Old workspace settings remain intact. Renaming a stash preserves its assignments and known original branch.

## Apply changes

**Apply** restores the stash and keeps it. **Pop** removes it only after successful application and identity checks. Both restore the saved staging. If a file already has staged edits that overlap the stash, commit or unstage them first. Unrelated staged work stays intact.

Unsaved changes in affected files block Apply and Pop. Choose **Show Files** to see which files need attention. Save or discard those edits, then choose **Retry**. Other unsaved files can stay open. If Git reports a conflict, the stash stays available. Inspect the working files and staging before retrying because Git may have applied some changes.

**Apply Changes** on a file merges its saved change into the current working file, preserving unrelated edits and leaving the real index unchanged. Unsaved edits in affected files block application until saved or discarded. Disk changes during preparation require a retry.

If text changes conflict, choose **Resolve in Merge Editor**. Base, Current, and Stashed inputs are read-only snapshots; the result is your actual working file. Resolve and save it in VS Code. Cancelling after entering resolution may leave partial changes or conflict markers. The stash is retained. Binary, deletion, rename, and type conflicts offer explicit Keep Current / Use Stashed / Delete choices.

**Restore Saved Version…** is a separate context action that replaces the working file with the exact stash snapshot after confirmation. It does not merge. Both single-file actions write only to the working file, even when you choose a staged version. Renames affect both paths. **Open Working File** opens the current file directly.

![Restore confirmation for greeting.js showing the Apply File button](https://raw.githubusercontent.com/noshpotosh/stashtag/main/media/apply-file-confirmation.png)

When restoring a rename such as `report.md` to `Report.md`, Stashtag checks whether the names refer to one file. If it cannot tell safely, it stops. Save or discard any unsaved edits under either name before retrying. On POSIX filesystems, file restores and merged changes respect existing access restrictions and the system permission mask for new files.

## Remove, copy, and move files

- **Remove from Stash…** removes that file's saved changes without touching your working tree or index. If no changes remain, the stash is removed.
- **Copy to Stash…** merges the changes into another stash in the selected repository, retaining the source.
- **Move to Stash…** does the same, then removes the source changes only after the destination is saved.

Copy, move and removal include all saved versions of the selected file. The destination picker shows title, branch, tags, and statistics. Renames include both paths. Transfers preserve staged, final working, and untracked snapshots, including binary bytes and file modes. Destination tags remain independent of source tags.

For conflicting transfers, resolve and save the temporary merge results, then choose **Complete Copy** or **Complete Move** in the notification. If you dismiss it, use **Stashtag: Complete Copy / Move…** from the command palette. Staged and final-content conflicts may require separate resolutions. **Cancel Stash Operation…** leaves the original stashes intact. A normal reload ends a pending transfer and removes its temporary result files. If VS Code exits unexpectedly, saved result files may survive. When Stashtag can verify that the transfer owner exited, **Show Result Files** opens their temporary folder. Copy any saved edits before restarting the transfer.

The merge editor uses VS Code's internal command through an isolated compatibility adapter. If it cannot open, a diff and editable result are offered for manual resolution.

## Rewrites and recovery

Rename, removal, copy, and move create replacement stash commits; replacements move to the top. Recovery refs under `refs/git-stashes/recovery/` retain originals and replacements, and operation journals live in `<git-common-dir>/git-stashes/operations/`.

Use **Recover Stash Operation…** to restore missing originals after an interrupted operation or an unwanted rewrite. Recovery keeps replacements for review rather than deleting them. Completed recovery history expires after 30 days by default. This also applies to existing completed history on your first repository load after upgrading. Older journals without a completion timestamp use their file modification time. Set `gitStashes.recoveryRetentionDays` to `0` before upgrading to retain completed history indefinitely.

Use **Clean Up Recovery History…** to preview cleanup for the selected repository and choose a minimum age. Operations that need recovery and operations with originals restored require separate confirmation. Prepared and published operations, unreadable journals, and recovery refs without journals are preserved. Cleanup releases recovery refs, and Git reclaims unreferenced objects according to its garbage-collection policy. Maintenance also removes obsolete stash tag assignments while keeping tag definitions and metadata for current stashes and retained recovery objects. Drop and Pop are not covered by rewrite history.

An operation interrupted during publication may leave originals and replacements together. Read the error, refresh, and use recovery instead of blindly retrying. Identical SHAs appearing more than once are refused for ambiguous destructive operations.

Extension mutations are queued across linked worktrees within one extension host. Windows running this version share a lock for changes to the stash list and working files. If another operation holds it, choose **Retry** when that operation finishes or dismiss the notification to cancel. Retry checks the original selection again. If Pop applied changes but kept the stash, inspect your files before taking any other action. Applying again can duplicate changes. Metadata updates use a separate cross-process lock. If Stashtag verifies that a same-host metadata writer has exited, **Break Stale Lock and Retry** retries your original action. For legacy locks, the error shows the lock path and manual recovery instructions. Avoid concurrent stash mutations from other clients. Git cannot atomically conditionally delete an arbitrary stash reflog entry. Commands have a two-minute timeout; inspect state after a timeout before retrying.

The stash tree shows saved sizes for untracked files over 1 MiB. Binary detection and line totals are unavailable for stashes with these uninspected files. Commands that read more than 64 MiB from a single Git process stop with a size-limit message. For example, use Git directly to restore a saved file larger than 64 MiB.

Unsupported submodule file operations and unsafe paths are refused. Snapshot restore supports symlinks and executable modes; binary text previews are unsupported. Restricted Mode and virtual repositories without an on-disk checkout are unsupported. No telemetry is collected.

## Troubleshooting and support

- **A stash disappeared after a rewrite.** Refresh the view, run **Stashtag: Recover Stash Operation…** and select the operation. Compare the restored original and replacement before dropping either. Recovery cannot undo a normal Drop or Pop.
- **The list changed.** Refresh and select the stash again by its name and contents. Positions such as `stash@{0}` can change when a new stash is created.
- **A problem persists.** Open the extension’s Marketplace page and use the Q&A section if available. Include your Stashtag, VS Code, Git and OS versions, whether the workspace is remote, the steps to reproduce and the error message. Remove private paths, stash names and file contents before sharing.
