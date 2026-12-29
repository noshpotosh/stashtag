import { UnsavedFilesError } from '../../core/domain/models';
import { existsSync, lstatSync } from 'node:fs';
import * as path from 'node:path';
import type * as VSCode from 'vscode';
import type { DirtyFiles } from '../../core/ports';

/**
 * Check live editor state before file mutations; reject affected unsaved documents.
 *
 * @param workspace Supplies live text documents and their dirty state.
 * @param active Checks that the application still owns this operation.
 * @returns A guard for checking whether selected worktree paths can be written.
 */
export function createDirtyFiles(
  workspace: Pick<typeof VSCode.workspace, 'textDocuments'>,
  active = () => true
): DirtyFiles {
  return {
    pending,
    ensureClean(root) {
      checkActive();
      if (pending(root).paths.length) {
        throw new Error('New unsaved edits detected. Run Create Stash again to review them.');
      }
    },
    ensureSaved(root, paths) {
      checkActive();
      const dirty = documents();
      const affected = paths.filter(file =>
        dirty.some(doc => matchesFile(path.resolve(root, file), path.resolve(doc.uri.fsPath)))
      );

      if (affected.length) {
        throw new UnsavedFilesError(affected);
      }
    }
  };

  function checkActive() {
    if (!active()) {
      throw new Error('Stash operation cancelled.');
    }
  }

  function documents() {
    return workspace.textDocuments.filter(doc => doc.isDirty && doc.uri.scheme === 'file');
  }

  function pending(root: string) {
    const selected = documents().filter(doc => ownedBy(root, doc.uri.fsPath))
      .map(doc => ({ doc, version: doc.version }));

    return {
      paths: selected.map(({ doc }) => path.relative(root, doc.uri.fsPath)),
      async save() {
        for (const { doc, version } of selected) {
          checkActive();
          if (!doc.isDirty) {
            continue;
          }
          if (doc.isClosed || doc.version !== version || !ownedBy(root, doc.uri.fsPath)) {
            throw new Error('An editor changed. Review the files and retry.');
          }
          if (!await doc.save() || doc.isDirty) {
            throw new Error(`Could not save ${doc.uri.fsPath}.`);
          }
        }
      }
    };
  }
}

function ownedBy(root: string, file: string) {
  const relative = path.relative(root, file);
  const parts = relative.split(path.sep);
  if (path.isAbsolute(relative) || parts[0] === '..' || parts.includes('.git')) {
    return false;
  }

  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part);
    if (existsSync(path.join(directory, '.git')) || (existsSync(directory) && lstatSync(directory).isSymbolicLink())) {
      return false;
    }
  }

  return true;
}

// Only inspect near matches. Distinct files on a case-sensitive volume stay independent.
function matchesFile(left: string, right: string) {
  if (left === right) {
    return true;
  }

  if (left.normalize().toLowerCase() !== right.normalize().toLowerCase()) {
    return false;
  }

  try {
    const a = lstatSync(left, { bigint: true });
    const b = lstatSync(right, { bigint: true });

    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    // A deleted or inaccessible dirty document may still alias the destination.
    return true;
  }
}
