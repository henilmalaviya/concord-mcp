import type { Repositories } from '../../db/index.js';
import {
  CLAIMED_STATUSES,
  comparisonKey,
  entryCoversFile,
  normalizePath,
  type OverlapPathOptions,
  type OverlapWarning,
} from '../../domain/overlap.js';
import { resolvePathsFromCheckout } from '../../workspaces/overlap-paths.js';

/**
 * Collisions between the given files and OTHER active tasks' claimed paths.
 * This is the client-agnostic primitive behind edit-time enforcement: a
 * PreToolUse hook (Claude Code), a git pre-commit hook, or CI can call it to
 * find out whether the files about to change are already claimed by someone
 * else. `selfTaskId` excludes your own claim so you are not flagged against
 * yourself.
 *
 * Unlike claim-time overlap detection (which also warns on shared
 * directories/modules/domains), this gate fires only for files claimed
 * directly or through a directory claim. Paths compare case-insensitively when
 * `options.platform` is win32 or darwin; callers pass `process.platform`.
 *
 * The files are compared in their checkout-relative form, so a harness that
 * reports an absolute path (`/repo/src/app.ts`) still collides with a claim
 * declared relative to the repository (`src/app.ts`). Without that, the gate
 * misses every edit path a client hands over absolute, which is all of Claude
 * Code's.
 */
export function checkFileOverlaps(
  repos: Repositories,
  files: readonly string[],
  selfTaskId?: string,
  options: Pick<OverlapPathOptions, 'platform'> = {},
): OverlapWarning[] {
  const { platform } = options;
  const otherClaims = repos.tasks
    .list()
    .filter((task) => CLAIMED_STATUSES.has(task.status) && task.taskId !== selfTaskId);
  const pathsFromCheckout = resolvePathsFromCheckout(repos.checkoutRoot, [
    files,
    ...otherClaims.map((task) => task.expectedFiles),
  ]);
  const compareOptions = { platform, pathsFromCheckout };

  // Reported as the caller spelled them, de-duplicated by the key they compare
  // by, so `src/app.ts` and `/repo/src/app.ts` in one call report once.
  const byKey = new Map<string, string>();
  for (const file of files.map(normalizePath)) {
    if (file === '') continue;
    const key = comparisonKey(file, compareOptions);
    if (!byKey.has(key)) byKey.set(key, file);
  }
  const wanted = [...byKey.values()];

  const warnings: OverlapWarning[] = [];
  for (const task of otherClaims) {
    const shared = task.expectedFiles
      .map(normalizePath)
      .filter((entry) => entry !== '' && byKey.has(comparisonKey(entry, compareOptions)));
    const sharedKeys = new Set(shared.map((entry) => comparisonKey(entry, compareOptions)));
    const covered = wanted.filter(
      (file) =>
        !sharedKeys.has(comparisonKey(file, compareOptions)) &&
        task.expectedFiles.some((entry) => entryCoversFile(entry, file, compareOptions)),
    );
    const reasons: string[] = [];
    if (shared.length > 0) {
      const unique = [...new Set(shared)].sort((a, b) => a.localeCompare(b));
      reasons.push(`same file(s): ${unique.join(', ')}`);
    }
    if (covered.length > 0) {
      reasons.push(
        `inside claimed directory: ${covered.sort((a, b) => a.localeCompare(b)).join(', ')}`,
      );
    }
    if (reasons.length > 0) {
      warnings.push({ taskId: task.taskId, title: task.title, reasons, kinds: ['same_file'] });
    }
  }
  return warnings;
}
