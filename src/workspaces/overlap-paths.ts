import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';

import { normalizePath } from '../domain/overlap.js';

/** Follow symlinks in an absolute path, including for files yet to be created. */
function resolveExistingParents(path: string): string {
  let ancestor = path;
  for (;;) {
    try {
      return join(realpathSync(ancestor), relative(ancestor, path));
    } catch (error) {
      const parent = dirname(ancestor);
      if (
        parent === ancestor ||
        !(error instanceof Error && 'code' in error && error.code === 'ENOENT')
      ) {
        return path;
      }
      ancestor = parent;
    }
  }
}

/** For every normalized absolute path among `claims` (or `files` when given),
 * its checkout-relative form, following symlinks in both the checkout root and
 * the path itself so a worktree, a symlinked alias, and a file that does not
 * exist yet all resolve. The checkout root maps to `''`. Undefined when the
 * checkout root is unknown or no path is absolute.
 *
 * The edit guard needs this for every path, not only for root claims: a harness
 * hands it absolute paths while claims are usually declared relative to the
 * repository, and the two must compare equal. */
export function resolvePathsFromCheckout(
  checkoutRoot: string | undefined,
  claims: readonly (readonly string[])[],
  files?: readonly string[],
): ReadonlyMap<string, string> | undefined {
  if (checkoutRoot === undefined) {
    return undefined;
  }

  const absolutePaths = new Set((files ?? claims.flat()).map(normalizePath).filter(isAbsolute));
  if (absolutePaths.size === 0) return undefined;

  const root = resolveExistingParents(checkoutRoot);
  const pathsFromCheckout = new Map<string, string>();
  for (const path of absolutePaths) {
    pathsFromCheckout.set(path, relative(root, resolveExistingParents(path)).replaceAll('\\', '/'));
  }
  return pathsFromCheckout;
}
