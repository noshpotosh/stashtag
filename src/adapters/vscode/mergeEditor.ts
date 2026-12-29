import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { MergeConflict } from '../../core/domain/models';
import type { MergeEditorPort } from '../../core/ports';

const MERGE_OPEN_ATTEMPTS = 40;
const MERGE_OPEN_RETRY_MS = 50;

/**
 * Own the merge-input provider and cached contents; disposal unregisters and clears them.
 *
 * @param scheme Document scheme for the read-only merge inputs.
 * @param openNative Invokes the native merge editor command.
 * @returns A merge opener and a disposer that unregisters the provider and clears its cached input.
 */
export function createMergeEditor(
  scheme: string,
  openNative = (options: unknown) => vscode.commands.executeCommand('_open.mergeEditor', options)
) {
  let disposed = false;
  const content = new Map<string, string>();
  const provider = vscode.workspace.registerTextDocumentContentProvider(scheme, {
    provideTextDocumentContent: (uri) => content.get(uri.toString()) || ''
  });

  return {
    /** Try the native merge editor, then fall back to a diff and editable result. */
    async open(conflict: MergeConflict, output = conflict.result) {
      const base = await input(conflict.base, 'Base', conflict.path);
      const current = await input(conflict.current, 'Current', conflict.path);
      const incoming = await input(conflict.incoming, 'Stashed', conflict.path);
      const result = vscode.Uri.file(output);

      try {
        await openNative({
          base,
          input1: { uri: current, title: 'Current', detail: conflict.stage },
          input2: { uri: incoming, title: 'Stashed', detail: conflict.path },
          output: result
        });
        let opened = false;

        for (let attempt = 0; attempt < MERGE_OPEN_ATTEMPTS; attempt++) {
          opened = vscode.window.tabGroups.all.some((group) =>
            group.tabs.some(({ input }) => isMergeResult(input, result))
          );

          if (opened) {
            break;
          }

          await new Promise((resolve) => setTimeout(resolve, MERGE_OPEN_RETRY_MS));
        }

        if (!opened) {
          throw new Error('Merge editor did not open.');
        }
      } catch {
        if (disposed) {
          return;
        }

        await vscode.commands.executeCommand(
          'vscode.diff',
          current,
          incoming,
          `${conflict.path}: Current ↔ Stashed`,
          { preview: false }
        );
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(result), {
          preview: false
        });
        void vscode.window.showInformationMessage(
          'Merge editor unavailable. Resolve conflict markers in the result file and save it.'
        );
      }
    },
    dispose() {
      if (disposed) {
        return;
      }

      disposed = true;
      provider.dispose();
      content.clear();
    }
  } satisfies MergeEditorPort & { dispose(): void };

  async function input(file: string, title: string, name: string) {
    const uri = vscode.Uri.from({
      scheme: scheme,
      path: `/${title}/${path.basename(name)}`,
      query: randomUUID()
    });
    const value = await fs.readFile(file, 'utf8');

    if (disposed) {
      throw new Error('Merge editor service is closed.');
    }

    content.set(uri.toString(), value);

    return uri;
  }
}

function isMergeResult(input: unknown, result: vscode.Uri) {
  if (!input || typeof input !== 'object' || !('result' in input)) {
    return false;
  }

  return input.result instanceof vscode.Uri && input.result.toString() === result.toString();
}
