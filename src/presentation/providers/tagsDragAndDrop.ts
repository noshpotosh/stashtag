import * as vscode from 'vscode';
import type { TagWorkflows } from '../../core/usecases/tags';
import type { RepositoryMetadataPort } from '../../core/ports';
import type { StashStore } from '../../core/stashStore';
import type { StashNode } from './stashTree';

const STASH_MIME = 'application/vnd.git-stashes.stash';
const TAGS_MIME = 'application/vnd.code.tree.gitstashes.tags';

/** Translate tree drops into tag mutations and refresh after successful changes. */
export class TagsDragAndDropController implements vscode.TreeDragAndDropController<StashNode> {
  readonly dragMimeTypes = [TAGS_MIME, STASH_MIME];
  readonly dropMimeTypes = [TAGS_MIME, STASH_MIME];

  constructor(
    private readonly tags: TagWorkflows,
    private readonly refresh: () => Promise<void>,
    private readonly metadata?: RepositoryMetadataPort,
    private readonly store?: StashStore
  ) {}

  handleDrag(source: readonly StashNode[], dataTransfer: vscode.DataTransfer) {
    const stashes = source
      .filter((node) => node.kind === 'stash')
      .map((node) => ({ sha: node.stash.sha, root: node.repoRoot }));

    if (stashes.length) {
      dataTransfer.set(STASH_MIME, new vscode.DataTransferItem(stashes));
    }
    const tags = source.filter((node) => node.kind === 'tag').map((node) => node.tag);

    if (tags.length) {
      dataTransfer.set(TAGS_MIME, new vscode.DataTransferItem(tags));
    }
  }

  async handleDrop(target: StashNode | undefined, dataTransfer: vscode.DataTransfer) {
    if (target && target.kind !== 'tag') {
      return;
    }
    const stashData = dataTransfer.get(STASH_MIME);
    const { metadata, store } = this;
    const canAssignTags = metadata && store;

    if (stashData && target?.kind === 'tag' && canAssignTags) {
      const values: unknown = stashData.value;

      if (!Array.isArray(values)) {
        return;
      }
      for (const value of values) {
        const isRepositoryStash =
          value && value.root === store.repoRoot && typeof value.sha === 'string';

        if (!isRepositoryStash || !store.stashes.some((stash) => stash.sha === value.sha)) {
          continue;
        }

        const tags = metadata.getTags().filter((tag) => metadata.matches(value.sha, tag));
        await metadata.assign(value.root, value.sha, [...new Set([...tags, target.tag])]);
      }
      await this.refresh();

      return;
    }
    await this.reorderDroppedTags(dataTransfer.get(TAGS_MIME), target?.tag);
  }

  private async reorderDroppedTags(item: vscode.DataTransferItem | undefined, targetTag?: string) {
    if (!item) {
      return;
    }
    let dragged: unknown;

    try {
      dragged = Array.isArray(item.value) ? item.value : JSON.parse(await item.asString());
    } catch {
      return;
    }
    if (!Array.isArray(dragged) || !dragged.every((tag: unknown) => typeof tag === 'string')) {
      return;
    }
    if (await this.tags.reorderTags(dragged, targetTag)) {
      await this.refresh();
    }
  }
}
