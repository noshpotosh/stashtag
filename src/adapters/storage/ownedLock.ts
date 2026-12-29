import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { hostname } from 'node:os';
import * as path from 'node:path';
import { setTimeout } from 'node:timers/promises';

const LOCK_ATTEMPTS = 100;
const LOCK_RETRY_DELAY_MS = 25;
const LOCAL_HOST = hostname();
const LEGACY_LOCK = Symbol();

interface Owner {
  hostname: string;
  pid: number;
  createdAt: number;
  token: string;
}

/**
 * Capture a unique ownership record for the current process.
 *
 * @returns The process and acquisition identity.
 */
export function localOwner(): Owner {
  return { hostname: LOCAL_HOST, pid: process.pid, createdAt: Date.now(), token: randomUUID() };
}

/**
 * Recognize same-host owners whose PID can be verified absent.
 *
 * @param owner Untrusted ownership record read from disk.
 * @returns Whether the process is verified dead.
 */
export function isAbandoned(owner: unknown): owner is Owner {
  const value = owner as Partial<Owner> | null;

  if (!value) {
    return false;
  }

  const createdAt = value.createdAt ?? 0;
  const validTime = Number.isFinite(createdAt) && createdAt > 0 && createdAt <= Date.now();
  const pid = value.pid;
  const numericPid = typeof pid === 'number' && Number.isInteger(pid);
  const validPid = numericPid && pid > 0 && pid <= 0x7fffffff;
  const validToken = typeof value.token === 'string' && /^[a-f0-9-]{36}$/.test(value.token);
  const sameHost = Boolean(LOCAL_HOST) && value.hostname === LOCAL_HOST;

  if (!(sameHost && validTime && validPid) || !validToken) {
    return false;
  }

  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }

  return false;
}

interface LockOptions {
  failFast?: boolean;
  confirm?: (lock: string) => Promise<boolean>;
  locked: (lock: string, legacy: boolean) => Error;
}

/**
 * Run an operation with exclusive filesystem ownership. A dead owner can be displaced
 * only by a breaker holding the lock specific to that owner's token.
 *
 * @param lock Path for the exclusive owner record.
 * @param operation Work to run under the lock.
 * @param options Confirmation and reporting for lock contention.
 * @returns The operation's result.
 */
export async function withOwnedLock<T>(
  lock: string,
  operation: () => Promise<T>,
  options: LockOptions
): Promise<T> {
  await fs.mkdir(path.dirname(lock), { recursive: true });
  let acquired = await acquire(lock, options.failFast);

  if (!acquired) {
    const observed = await readOwner(lock);

    if (isAbandoned(observed) && (!options.confirm || await options.confirm(lock))) {
      const breaker = path.join(path.dirname(lock), `break-${observed.token}.lock`);
      await withOwnedLock(breaker, async () => {
        const current = await readOwner(lock);

        if (isAbandoned(current) && current.token === observed.token) {
          await fs.unlink(lock);
        }
      }, { locked: options.locked, failFast: options.failFast });
      acquired = await acquire(lock, options.failFast);
    } else if (observed === undefined) {
      acquired = await acquire(lock, options.failFast);
    }
  }

  if (!acquired) {
    throw options.locked(lock, (await readOwner(lock)) === LEGACY_LOCK);
  }

  try {
    return await operation();
  } finally {
    await fs.unlink(lock);
  }
}

/** Publish the complete owner record atomically, including when acquisition is interrupted. */
async function acquire(lock: string, failFast = false) {
  const owner = localOwner();
  const temp = path.join(path.dirname(lock), `owner-${owner.token}.tmp`);
  await fs.writeFile(temp, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });

  try {
    return await linkWithRetry(temp, lock, failFast);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function linkWithRetry(temp: string, lock: string, failFast: boolean) {
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    try {
      await fs.link(temp, lock);

      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }

      if (failFast) {
        return false;
      }

      await setTimeout(LOCK_RETRY_DELAY_MS);
    }
  }

  return false;
}

async function readOwner(lock: string): Promise<unknown> {
  try {
    const contents = await fs.readFile(lock, 'utf8');

    return contents === '' ? LEGACY_LOCK : JSON.parse(contents) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null;
    }

    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }

    throw error;
  }
}
