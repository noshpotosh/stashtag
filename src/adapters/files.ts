import { access } from 'node:fs/promises';
import type { FileAccess } from '../core/ports';

export const files: FileAccess = {
  /** Only missing paths become false; permission and I/O errors remain visible. */
  async exists(file) {
    try {
      await access(file);

      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return false;
      }

      throw error;
    }
  }
};
