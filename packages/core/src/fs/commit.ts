import { link, open, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { collisionCandidate } from './safe-name.js';

const MAX_ATTEMPTS = 1000;
/** Errors that mean "this filesystem cannot hard-link", not "the name is taken". */
const NO_HARD_LINK = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP', 'EXDEV', 'EMLINK']);

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/**
 * Moves a fully verified temporary file to its final name inside `dir` without
 * ever replacing an existing file. Returns the final absolute path.
 *
 * `rename` overwrites silently on POSIX, so the commit uses a hard link, which
 * fails atomically with EEXIST when the name is taken. On filesystems without
 * hard links (FAT, exFAT) the name is first reserved with an exclusive create
 * and then renamed over our own empty placeholder.
 *
 * `name` must already be a safe single path component (see safeFileName).
 */
export async function commitNoOverwrite(
  tmpPath: string,
  dir: string,
  name: string,
): Promise<string> {
  const root = resolve(dir);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const candidate = resolve(root, collisionCandidate(name, attempt));
    if (dirname(candidate) !== root) {
      throw new Error('refusing to commit outside the destination directory');
    }
    try {
      await link(tmpPath, candidate);
      await unlink(tmpPath);
      return candidate;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'EEXIST') continue;
      if (code === undefined || !NO_HARD_LINK.has(code)) throw error;
    }
    try {
      await (await open(candidate, 'wx', 0o600)).close();
    } catch (error) {
      if (errorCode(error) === 'EEXIST') continue;
      throw error;
    }
    try {
      await rename(tmpPath, candidate);
    } catch (error) {
      await unlink(candidate).catch(() => undefined);
      throw error;
    }
    return candidate;
  }
  throw new Error('could not find a free destination name');
}
