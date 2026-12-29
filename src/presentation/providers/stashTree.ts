import { COMMANDS, DOCUMENT_SCHEMES, TREE_CONTEXTS } from '../constants';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  errorMessage,
  type Stash,
  type StashFile,
  type FileStatus
} from '../../core/domain/models';
import type { StashStore } from '../../core/stashStore';

const UNKNOWN_BRANCH = 'Unknown branch';
const STATISTICS_UNAVAILABLE = 'Statistics unavailable';

type NodeBase = Pick<
  vscode.TreeItem,
  'accessibilityInformation' | 'description' | 'tooltip' | 'iconPath' | 'contextValue' | 'command' | 'resourceUri'
> & {
  id: string;
  label: string;
  collapsibleState: vscode.TreeItemCollapsibleState;
};

export type StashNode = NodeBase &
  (
    | { kind: 'message' }
    | { kind: 'tag'; tag: string }
    | { kind: 'stash'; stash: Stash; repoRoot: string; tag?: string }
    | { kind: 'folder'; children: StashNode[] }
    | {
        kind: 'file';
        snapshot?: 'staged';
        stagedVersion?: StashFile['stagedVersion'];
        stash: Stash;
        repoRoot: string;
        filePath: string;
        status: FileStatus;
        oldPath?: string;
      }
  );

interface Directory {
  folders: Map<string, Directory>;
  files: StashFile[];
}

/** Own the store subscription and tree emitter; dispose both when the view is released. */
export class StashTreeProvider implements vscode.TreeDataProvider<StashNode> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<StashNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private readonly listener: { dispose(): void };

  constructor(
    private readonly store: StashStore,
    private readonly mode: 'tags' | 'untagged' | 'all' = 'all'
  ) {
    this.listener = store.onDidChange(() => this._onDidChangeTreeData.fire(undefined));
  }

  dispose() {
    this.listener.dispose();
    this._onDidChangeTreeData.dispose();
  }

  // Only root tags are revealed programmatically.
  getParent() {
    return undefined;
  }

  getTreeItem(element: StashNode): vscode.TreeItem {
    return Object.assign(new vscode.TreeItem(element.label, element.collapsibleState), element);
  }

  async resolveTreeItem(item: vscode.TreeItem, element: StashNode) {
    if (element.kind === 'stash' && element.stash) {
      try {
        const files = await this.store.loadStashFiles(element.stash, element.repoRoot);

        item.tooltip = stashTooltip(element.stash, files);
      } catch (error) {
        item.tooltip = `Could not load files: ${errorMessage(error)}`;
      }
    }

    return item;
  }

  async getChildren(element?: StashNode): Promise<StashNode[]> {
    const loadingInitialStashes = this.store.loading && !this.store.stashes.length;

    if (loadingInitialStashes || this.store.error || !this.store.repoRoot) {
      return [this.stateNode()];
    }

    if (!element) {
      if (this.mode === 'all') {
        const groups = this.tagNodes().filter((n) => n.kind === 'tag');
        const untagged = this.store.untaggedStashes();

        return [
          ...groups,
          ...(untagged.length || !groups.length ? this.stashNodes(untagged, 'untagged') : [])
        ];
      }
      if (this.mode === 'tags') {
        return this.tagNodes();
      }

      return this.stashNodes(this.store.untaggedStashes(), 'untagged');
    }

    if (element.kind === 'tag') {
      return this.stashNodes(
        this.store.stashes.filter((stash) => this.store.matches(stash, element.tag)),
        `tag:${element.tag}`
      );
    }
    if (element.kind === 'stash') {
      return this.fileNodes(element);
    }
    if (element.kind === 'folder') {
      return element.children || [];
    }

    return [];
  }

  tagNodes(): StashNode[] {
    const tags = this.store.getTags();

    if (!tags.length) {
      return [
        node({
          kind: 'message',
          id: 'message:no-tags',
          label: 'No tags yet',
          collapsibleState: vscode.TreeItemCollapsibleState.None,
          iconPath: new vscode.ThemeIcon('info'),
          contextValue: TREE_CONTEXTS.message
        })
      ];
    }

    return tags.map((tag) => {
      const stashes = this.store.stashes.filter((stash) => this.store.matches(stash, tag));
      const count = stashes.length;
      const tooltip = tooltipMarkdown();

      tooltip.appendMarkdown(
        `Stashes explicitly tagged “${escapeMarkdown(tag)}”\n\n${this.summary(stashes)}`
      );

      return node({
        kind: 'tag',
        id: `${this.store.repoRoot}:tag:${this.store.tagId(tag)}`,
        label: tag,
        accessibilityInformation: { label: `Tag ${tag}, ${count} stash${count === 1 ? '' : 'es'}` },
        description: `${count} stash${count === 1 ? '' : 'es'}`,
        tooltip,
        collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
        iconPath: new vscode.ThemeIcon('tag'),
        contextValue: TREE_CONTEXTS.tag,
        tag
      });
    });
  }

  stashNodes(stashes: Stash[], idPrefix: string): StashNode[] {
    if (!stashes.length) {
      return [
        node({
          kind: 'message',
          id: `${idPrefix}:empty`,
          label: this.mode === 'untagged' ? 'No untagged stashes' : 'No stashes',
          collapsibleState: vscode.TreeItemCollapsibleState.None,
          iconPath: new vscode.ThemeIcon('circle-slash'),
          contextValue: TREE_CONTEXTS.message
        })
      ];
    }

    return stashes.map((stash, index) => {
      return node({
        kind: 'stash',
        id: `${this.store.repoRoot}:${idPrefix.startsWith('tag:') ? this.store.tagId(idPrefix.slice(4)) : idPrefix}:${this.store.identity(stash)}:${stashes.slice(0, index).filter((entry) => this.store.identity(entry) === this.store.identity(stash)).length}`,
        label: stash.title || stash.message,
        accessibilityInformation: {
          label: `Stash ${stash.title || stash.message}, ${stash.branch || UNKNOWN_BRANCH}`
        },
        description: stash.branch || UNKNOWN_BRANCH,
        collapsibleState: vscode.TreeItemCollapsibleState.Collapsed,
        contextValue: TREE_CONTEXTS.stash,
        tag: idPrefix.startsWith('tag:') ? idPrefix.slice(4) : undefined,
        stash,
        repoRoot: this.store.repoRoot!
      });
    });
  }

  async fileNodes(stashNode: Extract<StashNode, { kind: 'stash' }>): Promise<StashNode[]> {
    if (!this.store.repoRoot || !stashNode.stash) {
      return [];
    }

    let files;

    try {
      files = await this.store.loadStashFiles(stashNode.stash, stashNode.repoRoot);
    } catch (error) {
      return [
        node({
          kind: 'message',
          id: `${stashNode.id}:error`,
          label: 'Could not load files. Press Enter to retry.',
          tooltip: errorMessage(error),
          collapsibleState: vscode.TreeItemCollapsibleState.None,
          command: { command: COMMANDS.refresh, title: 'Retry' }
        })
      ];
    }

    if (!files.length) {
      return [
        node({
          kind: 'message',
          id: `${stashNode.id}:empty-files`,
          label: 'No files in this stash',
          collapsibleState: vscode.TreeItemCollapsibleState.None,
          iconPath: new vscode.ThemeIcon('circle-slash'),
          contextValue: TREE_CONTEXTS.message
        })
      ];
    }

    return this.buildFileTree(stashNode, files);
  }

  buildFileTree(stashNode: Extract<StashNode, { kind: 'stash' }>, files: StashFile[]): StashNode[] {
    const root: Directory = { folders: new Map(), files: [] };

    for (const file of files) {
      const parts = file.path.split('/');
      let directory = root;

      for (const part of parts.slice(0, -1)) {
        if (!directory.folders.has(part)) {
          directory.folders.set(part, { folders: new Map(), files: [] });
        }
        directory = directory.folders.get(part)!;
      }
      directory.files.push(file);
    }

    const nodesForDirectory = (directory: Directory, directoryPath: string): StashNode[] => {
      const folderNodes = [...directory.folders.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, child]) => {
          let compactName = name;
          let compactChild = child;

          while (compactChild.files.length === 0 && compactChild.folders.size === 1) {
            const [[childName, nextChild]] = compactChild.folders.entries();

            compactName += `/${childName}`;
            compactChild = nextChild;
          }
          const folderPath = directoryPath ? `${directoryPath}/${compactName}` : compactName;

          return node({
            kind: 'folder',
            id: `${stashNode.id}:folder:${folderPath}`,
            label: compactName,
            tooltip: folderPath,
            collapsibleState: vscode.TreeItemCollapsibleState.Expanded,
            iconPath: vscode.ThemeIcon.Folder,
            contextValue: TREE_CONTEXTS.folder,
            children: nodesForDirectory(compactChild, folderPath)
          });
        });
      const fileNodes = directory.files
        .sort((left, right) => left.path.localeCompare(right.path))
        .map((file) => this.fileNode(stashNode, file));

      return [...folderNodes, ...fileNodes];
    };

    return nodesForDirectory(root, '');
  }

  fileNode(stashNode: Extract<StashNode, { kind: 'stash' }>, file: StashFile): StashNode {
    const version = file.stagedVersion ? ', staged version available' : '';
    return node({
      kind: 'file',
      id: `${stashNode.id}:file:${file.path}`,
      label: path.posix.basename(file.path),
      accessibilityInformation: {
        label: `${file.path}, ${statusText(file.status)}, ${fileDescription(file)}${version}`
      },
      description: fileDescription(file),
      tooltip: fileTooltip(file, statusText(file.status)),
      collapsibleState: vscode.TreeItemCollapsibleState.None,
      iconPath: vscode.ThemeIcon.File,
      contextValue: file.stagedVersion ? TREE_CONTEXTS.mixedFile : TREE_CONTEXTS.file,
      resourceUri: vscode.Uri.from({
        scheme: DOCUMENT_SCHEMES.tree,
        path: `/${file.path}`,
        query: file.status
      }),
      command: {
        command: COMMANDS.openStashFile,
        title: 'Open Stashed File',
        arguments: [
          {
            stash: stashNode.stash,
            repoRoot: stashNode.repoRoot,
            snapshot: file.snapshot,
            filePath: file.path,
            oldPath: file.oldPath,
            status: file.status
          }
        ]
      },
      stash: stashNode.stash,
      repoRoot: stashNode.repoRoot,
      snapshot: file.snapshot,
      stagedVersion: file.stagedVersion,
      filePath: file.path,
      oldPath: file.oldPath,
      status: file.status
    });
  }

  private stateNode(): StashNode {
    const { loading, error } = this.store;
    let label = 'Select or open a Git repository';

    if (loading) {
      label = 'Loading stashes…';
    } else if (error) {
      label = 'Could not load stashes. Press Enter to retry.';
    }

    return node({
      kind: 'message',
      id: `${this.mode}:state`,
      label,
      tooltip: error || label,
      collapsibleState: vscode.TreeItemCollapsibleState.None,
      command: {
        command: error ? COMMANDS.refresh : COMMANDS.selectRepository,
        title: 'Retry / Select Repository'
      }
    });
  }

  private summary(stashes: Stash[]): string {
    const files: StashFile[] = [];

    for (const stash of new Map(stashes.map((s) => [s.sha, s])).values()) {
      const statistics = this.store.stats(stash.sha);

      if (statistics === null) {
        return STATISTICS_UNAVAILABLE;
      }
      if (!statistics) {
        return 'Loading statistics…';
      }
      files.push(...statistics);
    }

    return aggregateLineCounts(files);
  }
}

function stashTooltip(stash: Stash, files: StashFile[]) {
  const md = tooltipMarkdown();
  const stashNumber = /stash@\{(\d+)\}/.exec(stash.selector)?.[1];

  md.appendMarkdown(
    `$(archive) **Stash${stashNumber ? ` #${stashNumber}` : ''}** · ${pluralize(files.length, 'file')}`
  );
  md.appendMarkdown(
    `\n\n$(git-branch) Created on **${escapeMarkdown(stash.branch || UNKNOWN_BRANCH)}**`
  );
  md.appendMarkdown(`\n\n${aggregateLineCounts(files)}`);
  const relative = relativeTime(stash.timestamp);

  if (relative) {
    md.appendMarkdown(`\n\n$(history) Created ${relative}`);
  }

  return md;
}

function pluralize(count: number, noun: string) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function relativeTime(timestamp: number) {
  if (!timestamp) {
    return undefined;
  }
  const elapsedSeconds = Math.max(0, Math.floor(Date.now() / 1000) - timestamp);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['year', 365 * 24 * 60 * 60],
    ['month', 30 * 24 * 60 * 60],
    ['week', 7 * 24 * 60 * 60],
    ['day', 24 * 60 * 60],
    ['hour', 60 * 60],
    ['minute', 60],
    ['second', 1]
  ];
  const [unit, seconds] =
    units.find(([, size]) => elapsedSeconds >= size) || units[units.length - 1];
  const value = Math.max(1, Math.floor(elapsedSeconds / seconds));

  return new Intl.RelativeTimeFormat('en', { numeric: 'always' }).format(-value, unit);
}

function fileDescription(file: StashFile) {
  const stats = fileStatistics(file);
  return file.snapshot ? `Staged only · ${stats}` : stats;
}

function fileStatistics(file: StashFile) {
  if (file.binary) {
    return 'Binary';
  }

  if (file.sizeBytes !== undefined && file.binary === undefined) {
    return `${formatFileSize(file.sizeBytes)} · Statistics unavailable`;
  }

  return typeof file.added === 'number'
    ? `+${file.added} −${file.deleted ?? 0}`
    : STATISTICS_UNAVAILABLE;
}

function fileTooltip(file: StashFile, statusLabel: string) {
  const md = tooltipMarkdown();
  const pathLine = file.oldPath
    ? `<code>${escapeHtml(file.oldPath)}</code> → <code>${escapeHtml(file.path)}</code>`
    : `<code>${escapeHtml(file.path)}</code>`;

  md.appendMarkdown(`${statusLabel}\n\n${pathLine}`);
  const staging = stagingDescription(file);

  if (staging) {
    md.appendMarkdown(`\n\n${staging}`);
  }

  if (file.binary === undefined && file.sizeBytes !== undefined) {
    md.appendMarkdown(`\n\nSaved size: ${formatFileSize(file.sizeBytes)}`);
  }

  if (file.binary && file.sizeBytes !== undefined) {
    md.appendMarkdown(
      `\n\n${file.status === 'D' ? 'Size before deletion' : 'Saved size'}: ${formatFileSize(file.sizeBytes)}`
    );
  }

  const { modeBefore, modeAfter } = file;
  const modeChanged = modeBefore && modeAfter && modeBefore !== modeAfter;

  if (
    modeChanged &&
    ['100644', '100755'].includes(modeBefore) &&
    ['100644', '100755'].includes(modeAfter)
  ) {
    md.appendMarkdown(
      `\n\nPermissions: ${modeAfter === '100755' ? 'Made executable' : 'Executable removed'} (${modeBefore.slice(3)} → ${modeAfter.slice(3)})`
    );
  }
  const counts = lineCountMarkdown(file);

  if (counts) {
    md.appendMarkdown(`\n\n${counts}`);
  }

  return md;
}

function stagingDescription(file: StashFile) {
  if (file.snapshot) {
    return 'Showing the staged version. The saved working file matches the base.';
  }
  if (file.staged === undefined || file.unstaged === undefined) {
    return undefined;
  }

  if (file.staged) {
    return file.unstaged ? 'Staged and unstaged changes' : 'Staged changes';
  }

  return file.status === 'U' ? 'Unstaged (untracked)' : 'Unstaged changes';
}

function formatFileSize(bytes: number) {
  if (bytes < 1024) {
    return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  }
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  const unit = Math.min(Math.floor(Math.log2(bytes) / 10) - 1, units.length - 1);

  return `${(bytes / 1024 ** (unit + 1)).toFixed(1)} ${units[unit]} (${bytes.toLocaleString('en-US')} bytes)`;
}

function lineCountMarkdown(file: StashFile) {
  if (file.binary) {
    return 'Binary';
  }
  if (typeof file.added !== 'number' && typeof file.deleted !== 'number') {
    return STATISTICS_UNAVAILABLE;
  }
  const added = file.added ?? 0;
  const deleted = file.deleted ?? 0;

  return `${coloredCount(added, 'added')} &nbsp;&nbsp; ${coloredCount(deleted, 'deleted')}`;
}

function tooltipMarkdown() {
  const md = new vscode.MarkdownString(undefined, true);

  md.supportHtml = true;

  return md;
}

function coloredCount(count: number, kind: 'added' | 'deleted') {
  const icon = kind === 'added' ? 'diff-added' : 'diff-removed';
  const sign = kind === 'added' ? '+' : '−';

  return `<span style="color:var(--vscode-gitDecoration-${kind}ResourceForeground);">$(${icon}) ${sign}${count}</span>`;
}

function aggregateLineCounts(files: StashFile[]) {
  const binary = files.filter((file) => file.binary).length;
  const unavailable = files.some(
    (file) => !file.binary && typeof file.added !== 'number' && typeof file.deleted !== 'number'
  );
  const added = files.reduce((total, file) => total + (file.added ?? 0), 0);
  const deleted = files.reduce((total, file) => total + (file.deleted ?? 0), 0);
  const counts = unavailable
    ? STATISTICS_UNAVAILABLE
    : `${coloredCount(added, 'added')} additions &nbsp; ${coloredCount(deleted, 'deleted')} deletions`;

  return `${counts}${binary ? ` · ${binary} binary` : ''}`;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeMarkdown(value: string) {
  return escapeHtml(value.replace(/[\\`*_{}[\]()#+.!|~$-]/g, '\\$&'));
}

function statusText(status: string) {
  switch (status) {
    case 'A':
      return 'Added';
    case 'U':
      return 'Untracked';
    case 'D':
      return 'Deleted';
    case 'R':
      return 'Renamed';
    case 'C':
      return 'Copied';
    case 'T':
      return 'Type Change';
    default:
      return 'Modified';
  }
}

function node(value: StashNode): StashNode {
  return value;
}
