import type { Scheduler } from '../core/ports';

export const scheduler: Scheduler = {
  /** Schedule one callback; the caller owns the disposable that cancels its timer. */
  schedule(callback, milliseconds) {
    const timer = setTimeout(callback, milliseconds);

    return { dispose: () => clearTimeout(timer) };
  }
};
