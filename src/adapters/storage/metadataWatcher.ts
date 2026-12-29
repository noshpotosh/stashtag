import { watchFile, unwatchFile } from 'node:fs';
import * as path from 'node:path';
import type { Disposable } from '../../core/domain/models';

const METADATA_POLL_INTERVAL_MS = 1000;

interface WatchSource {
  readonly repoRoot: string | undefined;
  onDidChange(listener: () => void): Disposable;
}

type Watch = (file: string, changed: () => void) => Disposable;

/**
 * Own the selected repository's watcher; ignore stale setup and dispose only our listener.
 *
 * @param options Dependencies for watching the selected repository’s metadata.
 * @param options.source Publishes changes to the selected repository.
 * @param options.directory Locates the repository’s metadata directory.
 * @param options.refresh Reloads state after the metadata file changes.
 * @param options.reportError Receives failures from watcher setup or refresh.
 * @param [options.watch] Installs the file watcher and supplies its disposable.
 * @returns A disposable that releases the selection subscription and active file watcher.
 */
export function createMetadataWatcher({
  source,
  directory,
  refresh,
  reportError,
  watch = watchMetadataFile
}: {
  source: WatchSource;
  directory: (root: string) => Promise<string>;
  refresh: () => Promise<void>;
  reportError: (error: unknown) => void;
  watch?: Watch;
}): Disposable {
  let disposed = false;
  let generation = 0;
  let selectedRoot: string | undefined;
  let watcher: Disposable | undefined;

  const subscription = source.onDidChange(update);
  update();

  return {
    dispose() {
      if (disposed) {
        return;
      }

      disposed = true;
      generation++;
      subscription.dispose();
      watcher?.dispose();
      watcher = undefined;
    }
  };

  function update() {
    if (disposed || source.repoRoot === selectedRoot) {
      return;
    }

    selectedRoot = source.repoRoot;
    const root = selectedRoot;
    const request = ++generation;
    watcher?.dispose();
    watcher = undefined;

    if (!root) {
      return;
    }

    const current = () => !disposed && request === generation;
    void Promise.resolve()
      .then(() => directory(root))
      .then((dir) => {
        if (!current()) {
          return;
        }

        watcher = watch(path.join(dir, 'metadata.json'), () => {
          if (!current()) {
            return;
          }

          void Promise.resolve()
            .then(() => {
              if (current()) {
                return refresh();
              }
            })
            .catch((error) => {
              if (current()) {
                reportError(error);
              }
            });
        });
      })
      .catch((error) => {
        if (!current()) {
          return;
        }

        selectedRoot = undefined; // A later store event may retry failed setup.
        reportError(error);
      });
  }
}

/** Poll metadata without keeping the process alive; dispose only this listener. */
function watchMetadataFile(file: string, changed: () => void): Disposable {
  watchFile(file, { interval: METADATA_POLL_INTERVAL_MS, persistent: false }, changed);

  return { dispose: () => unwatchFile(file, changed) };
}
