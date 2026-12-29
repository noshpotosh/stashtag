import { errorMessage, type Disposable, type Stash, type StashFile } from './domain/models';
import { stashMatchesTag } from './domain/tags';
import type {
  GitPort,
  RepositoryResolver,
  Scheduler,
  TagPersistence,
  RepositoryMetadataPort
} from './ports';

const REFRESH_DELAY_MS = 40;
const FILE_LOAD_CONCURRENCY = 4;

/** Cache stash snapshots and coalesce refreshes, suppressing stale refresh results and post-disposal notifications. */
export class StashStore implements Disposable {
  stashes: Stash[] = [];
  repoRoot: string | undefined;
  repoName: string | undefined;
  loading = false;
  error: string | undefined;

  private readonly fileCache = new Map<string, Promise<StashFile[]>>();
  private readonly listeners = new Set<() => void>();
  private readonly waiters = new Set<() => void>();
  private pending: (() => void)[] = [];
  private timer?: Disposable;
  private generation = 0;
  private activeFileLoads = 0;
  private readonly fileLoadQueue: (() => void)[] = [];
  private readonly statistics = new Map<string, StashFile[] | null>();
  private disposed = false;

  constructor(
    private readonly git: Pick<GitPort, 'listStashes' | 'listStashFiles'>,
    private readonly repositories: RepositoryResolver,
    private readonly tags: Pick<TagPersistence, 'getTags'>,
    private readonly scheduler: Scheduler,
    private readonly metadata?: RepositoryMetadataPort
  ) {}

  /** Return repository tags, falling back to legacy storage. */
  getTags = () => this.metadata?.getTags() || this.tags.getTags();

  /** Match explicit metadata assignments or legacy tag text. */
  matches = (stash: Stash, tag: string) =>
    this.metadata ? this.metadata.matches(stash.sha, tag) : stashMatchesTag(stash, tag);

  /** Return the logical stash identity when metadata provides one. */
  identity = (stash: Stash) => this.metadata?.identity(stash.sha) || stash.sha;

  /** Return the persisted tag identity or its legacy name. */
  tagId = (tag: string) => this.metadata?.getTagId(tag) || tag;

  /** Read cached file statistics for the current repository; null marks a failed load. */
  stats = (sha: string) => this.statistics.get(JSON.stringify([this.repoRoot, sha]));

  /** Subscribe until the returned handle or this store is disposed. */
  onDidChange = (listener: () => void): Disposable => {
    if (!this.disposed) {
      this.listeners.add(listener);
    }

    return {
      dispose: () => {
        this.listeners.delete(listener);
      }
    };
  };

  /** Coalesce refresh requests and settle callers when their refresh finishes or the store is disposed. */
  refresh(): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }

    const generation = ++this.generation;
    this.timer?.dispose();

    return new Promise((resolve) => {
      this.waiters.add(resolve);
      this.pending.push(resolve);
      this.timer = this.scheduler.schedule(() => {
        void this.refreshNow(generation);
      }, REFRESH_DELAY_MS);
    });
  }

  /** Share cached file loads by repository and SHA, evicting failures for retry. */
  async loadStashFiles(stash: Pick<Stash, 'sha'>, repoRoot: string): Promise<StashFile[]> {
    if (this.disposed) {
      return [];
    }

    const key = JSON.stringify([repoRoot, stash.sha]);
    let pending = this.fileCache.get(key);
    if (!pending) {
      pending = this.limitedFileLoad(repoRoot, stash.sha);
      this.fileCache.set(key, pending);
    }

    try {
      return await pending;
    } catch (error) {
      if (this.fileCache.get(key) === pending) {
        this.fileCache.delete(key);
      }
      throw error;
    }
  }

  /** Return stashes that match none of the current tags. */
  untaggedStashes() {
    const tags = this.getTags();
    return tags.length
      ? this.stashes.filter((stash) => !tags.some((tag) => this.matches(stash, tag)))
      : this.stashes;
  }

  /** Cancel the timer, settle callers, and detach listeners once; active Git reads finish independently. */
  dispose() {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    this.timer?.dispose();
    for (const resolve of this.waiters) {
      resolve();
    }

    this.waiters.clear();
    this.pending = [];
    this.fileCache.clear();
    this.listeners.clear();
  }

  private async refreshNow(generation: number) {
    const waiters = this.pending.splice(0);
    this.loading = true;
    this.error = undefined;

    try {
      this.emit();
      const repo = await this.repositories.resolve();
      if (this.disposed || generation !== this.generation) {
        return;
      }

      const stashes = repo ? await this.git.listStashes(repo.repoRoot) : [];
      if (this.disposed || generation !== this.generation) {
        return;
      }

      if (repo && this.metadata) {
        await this.metadata.load(repo.repoRoot, stashes);
      }
      if (this.disposed || generation !== this.generation) {
        return;
      }

      for (const stash of stashes) {
        stash.branch = this.metadata?.branch(stash.sha) || stash.branch;
      }

      this.repoRoot = repo?.repoRoot;
      this.repoName = repo?.name;
      this.stashes = stashes;
      void this.preloadStatistics(stashes, repo?.repoRoot, generation);
    } catch (error) {
      if (this.disposed || generation !== this.generation) {
        return;
      }

      this.error = errorMessage(error);
      this.stashes = [];
      this.fileCache.clear();
    } finally {
      try {
        if (!this.disposed && generation === this.generation) {
          this.loading = false;
          this.emit();
        }
      } finally {
        for (const resolve of waiters) {
          this.waiters.delete(resolve);
          resolve();
        }
      }
    }
  }

  private emit() {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private async limitedFileLoad(root: string, sha: string): Promise<StashFile[]> {
    if (this.activeFileLoads >= FILE_LOAD_CONCURRENCY) {
      await new Promise<void>((resolve) => this.fileLoadQueue.push(resolve));
    } else {
      this.activeFileLoads++;
    }

    try {
      return this.disposed ? [] : await this.git.listStashFiles(root, sha);
    } finally {
      const next = this.fileLoadQueue.shift();
      if (next) {
        next();
      } else {
        this.activeFileLoads--;
      }
    }
  }

  private async preloadStatistics(stashes: Stash[], root: string | undefined, generation: number) {
    if (!root) {
      return;
    }

    const pending = [...new Map(stashes.map((stash) => [stash.sha, stash])).values()];
    await Promise.all(
      Array.from({ length: Math.min(FILE_LOAD_CONCURRENCY, pending.length) }, async () => {
        while (pending.length && !this.disposed && generation === this.generation) {
          const stash = pending.shift()!;
          const key = JSON.stringify([root, stash.sha]);
          if (this.statistics.get(key)) {
            continue;
          }

          try {
            this.statistics.set(key, await this.loadStashFiles(stash, root));
          } catch {
            this.statistics.set(key, null);
          }
          if (!this.disposed && generation === this.generation) {
            this.emit();
          }
        }
      })
    );
  }
}
