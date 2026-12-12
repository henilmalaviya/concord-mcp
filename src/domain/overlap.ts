import { isAbsolute, posix, sep, win32 } from 'node:path';

import type { TaskRecord, TaskStatus } from '../db/index.js';

/**
 * Statuses in which a task still owns its declared scope: someone is working on
 * it or is about to (an assignee who has not started, a pending handoff
 * recipient). Claim-time and edit-time overlap checks both compare against
 * these, so they agree on what counts as a collision.
 */
export const CLAIMED_STATUSES: ReadonlySet<TaskStatus> = new Set<TaskStatus>([
  'assigned',
  'active',
  'blocked',
  'handoff_offered',
]);

/** The declared surface of a task, used to compare against other tasks. */
export interface OverlapSurface {
  taskId: string;
  expectedFiles: readonly string[];
  modules: readonly string[];
  domains: readonly string[];
  riskTags: readonly string[];
  /** Parent task, if this is a subtask. A task never overlaps its own parent or
   * child (their shared surface is expected). */
  parentTaskId?: string | null;
}

/** A flagged overlap between a candidate task and one existing task. */
export interface OverlapWarning {
  taskId: string;
  title: string;
  reasons: string[];
  kinds: OverlapKind[];
}

export type OverlapKind =
  'same_file' | 'same_directory' | 'shared_module' | 'shared_domain' | 'shared_risk_tag';

function sortedIntersection(a: readonly string[], b: readonly string[]): string[] {
  const other = new Set(b);
  const shared = new Set(a.filter((value) => other.has(value)));
  return [...shared].sort((x, y) => x.localeCompare(y));
}

/**
 * Split a label (domain, module, risk tag) into normalized word tokens so that
 * phrasing differences do not hide a real overlap: case, surrounding
 * whitespace, and word separators (`-`, `_`, `/`, spaces) are all ignored.
 * e.g. "Todo Frontend", "todo-frontend", and ["frontend", "todo"] all share the
 * tokens {frontend, todo}. Letters, combining marks, and digits of any script
 * count as word characters, so a label such as "支付" is a token of its own.
 */
function tokenize(value: string): string[] {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((token) => token.length > 0);
}

/** The deduplicated set of word tokens across a list of labels. */
function tokensOf(values: readonly string[]): string[] {
  const tokens = new Set<string>();
  for (const value of values) {
    for (const token of tokenize(value)) {
      tokens.add(token);
    }
  }
  return [...tokens];
}

/** Normalize a declared file path: drop a leading `./`, collapse `//`, resolve
 * `.`/`..` segments, and strip a trailing slash, so `./app/page.tsx` and
 * `app/page.tsx` compare equal. Case is kept; compare paths with `pathKey`. */
export function normalizePath(file: string): string {
  const unified = file.trim().replaceAll('\\', '/');
  const normalized = posix.normalize(unified).replace(/^\.\//, '').replace(/\/$/, '');
  return normalized === '.' ? '' : normalized;
}

/** How declared paths are compared. `platform` picks case sensitivity: on
 * win32 and darwin, paths that differ only in case name the same file. Without
 * a platform, paths compare case-sensitively. `pathsFromCheckout` maps
 * normalized absolute paths to their checkout-relative form, so a claim written
 * `src/app.ts` and an edit path written `/repo/src/app.ts` name the same file:
 * harnesses hand the edit guard absolute paths, while claims are usually
 * declared relative to the repository. */
export interface OverlapPathOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly pathsFromCheckout?: ReadonlyMap<string, string> | undefined;
}

/** Platforms whose default file system ignores case, so `src/App.tsx` and
 * `src/app.tsx` name the same file there. */
const CASE_INSENSITIVE_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set<NodeJS.Platform>([
  'win32',
  'darwin',
]);

/** Fold an already-normalized path to its comparison key. */
function foldCase(normalized: string, platform: NodeJS.Platform | undefined): string {
  return platform !== undefined && CASE_INSENSITIVE_PLATFORMS.has(platform)
    ? normalized.toLowerCase()
    : normalized;
}

/** The key two declared paths are compared by: the normalized path, lowercased
 * on platforms whose default file system is case-insensitive. */
export function pathKey(file: string, platform?: NodeJS.Platform): string {
  return foldCase(normalizePath(file), platform);
}

/** The checkout-relative form of an already-normalized path, so absolute and
 * repo-relative spellings of one file compare equal. A path the map does not
 * carry (already relative, or outside the checkout) is returned unchanged. */
function checkoutForm(normalized: string, options: OverlapPathOptions): string {
  if (!isAbsolute(normalized)) return normalized;
  return options.pathsFromCheckout?.get(normalized) ?? normalized;
}

/** The key a declared path is compared by once its checkout-relative form is
 * known: `pathKey` of the form `pathsFromCheckout` supplies, so `src/app.ts`
 * and `/repo/src/app.ts` collide. */
export function comparisonKey(file: string, options: OverlapPathOptions = {}): string {
  return foldCase(checkoutForm(normalizePath(file), options), options.platform);
}

/** Paths from `existing` that name one of the `candidate` comparison forms,
 * reported as `existing` spells them. */
function sharedClaimPaths(
  candidate: readonly string[],
  existing: readonly ClaimEntry[],
  platform: NodeJS.Platform | undefined,
): string[] {
  const wanted = new Set(candidate.map((path) => foldCase(path, platform)));
  const shared = new Set(
    existing
      .filter((entry) => wanted.has(foldCase(entry.canonical, platform)))
      .map((entry) => entry.display),
  );
  return [...shared].sort((x, y) => x.localeCompare(y));
}

/** Paths from `existing` that name one of the `candidate` paths, compared by
 * case-folded key and reported as `existing` spells them. Both must be
 * normalized. */
function sharedPaths(
  candidate: readonly string[],
  existing: readonly string[],
  platform: NodeJS.Platform | undefined,
): string[] {
  const wanted = new Set(candidate.map((path) => foldCase(path, platform)));
  const shared = new Set(existing.filter((path) => wanted.has(foldCase(path, platform))));
  return [...shared].sort((x, y) => x.localeCompare(y));
}

/** Recognize explicit repo-root claims before file normalization drops them:
 * any non-blank entry that normalizes to the root, whatever its separators,
 * e.g. `.`, `./`, `/`, `.\` or `src/..`. */
export function isRootClaim(entry: string): boolean {
  return entry.trim() !== '' && normalizePath(entry) === '';
}

/** A declared entry in the form two claims are compared in, with root claims
 * kept as `.` and an absolute entry resolved to its checkout-relative form. */
function normalizeClaimEntry(entry: string, options: OverlapPathOptions): string {
  return isRootClaim(entry) ? '.' : checkoutForm(normalizePath(entry), options);
}

/** A declared entry in both forms a message and a comparison need: the form it
 * is compared in, and the way its claim spells it, so a reason quotes the path
 * the claim declared while the comparison still matches across spellings. */
interface ClaimEntry {
  readonly canonical: string;
  readonly display: string;
}

/** Declared entries in both forms, de-duplicated by comparison form. Blank
 * entries, and absolute entries that resolve to the checkout root, are
 * dropped, as before. */
function claimEntryList(declared: readonly string[], options: OverlapPathOptions): ClaimEntry[] {
  const seen = new Set<string>();
  const entries: ClaimEntry[] = [];
  for (const entry of declared) {
    const canonical = normalizeClaimEntry(entry, options);
    if (canonical === '' || seen.has(canonical)) continue;
    seen.add(canonical);
    entries.push({ canonical, display: isRootClaim(entry) ? '.' : normalizePath(entry) });
  }
  return entries;
}

/** Declared entries normalized for comparison, with root claims kept as `.`. */
function claimEntries(declared: readonly string[], options: OverlapPathOptions): string[] {
  return claimEntryList(declared, options).map((entry) => entry.canonical);
}

/** True when `outer` is a strict ancestor directory of `inner`. Both must be
 * normalized. Matches whole path segments, so `src/app` does not contain
 * `src/application/x.ts`. For root claims, absolute paths must have a
 * checkout-relative value supplied by the caller. */
function containsPath(outer: string, inner: string, options: OverlapPathOptions): boolean {
  if (outer === '.') {
    let fromRoot: string | undefined = inner;
    if (isAbsolute(inner)) {
      fromRoot = options.pathsFromCheckout?.get(inner);
    } else if (win32.isAbsolute(inner) || (sep === '\\' && win32.parse(inner).root !== '')) {
      // Windows absolute paths on POSIX and drive-relative paths on Windows
      // cannot be resolved within the checkout.
      return false;
    }
    return (
      fromRoot !== undefined &&
      fromRoot !== '' &&
      fromRoot !== '.' &&
      fromRoot !== '..' &&
      !fromRoot.startsWith('../') &&
      !isAbsolute(fromRoot)
    );
  }
  return (
    outer !== '' &&
    foldCase(inner, options.platform).startsWith(`${foldCase(outer, options.platform)}/`)
  );
}

/** Pairs where one declared entry is a directory containing the other, as
 * `dir -> path`. A file and a directory cannot share a path, so any entry that
 * is a strict path prefix of another is a directory claim. */
function containedPairs(
  a: readonly string[],
  b: readonly string[],
  options: OverlapPathOptions,
): string[] {
  const left = claimEntryList(a, options);
  const right = claimEntryList(b, options);
  const pairs = new Set<string>();
  for (const x of left) {
    for (const y of right) {
      if (containsPath(x.canonical, y.canonical, options)) {
        pairs.add(`${x.display} -> ${y.display}`);
      } else if (containsPath(y.canonical, x.canonical, options)) {
        pairs.add(`${y.display} -> ${x.display}`);
      }
    }
  }
  return [...pairs].sort((p, q) => p.localeCompare(q));
}

/** True when a declared entry equals the file or is a directory containing it. */
export function entryCoversFile(
  entry: string,
  file: string,
  options: OverlapPathOptions = {},
): boolean {
  const normalizedEntry = normalizeClaimEntry(entry, options);
  const normalizedFile = checkoutForm(normalizePath(file), options);
  return (
    normalizedEntry !== '' &&
    (foldCase(normalizedEntry, options.platform) === foldCase(normalizedFile, options.platform) ||
      containsPath(normalizedEntry, normalizedFile, options))
  );
}

function directories(declared: readonly string[], options: OverlapPathOptions): string[] {
  return declared
    .map((file) => normalizeClaimEntry(file, options))
    .filter((file) => file !== '' && file !== '.')
    .map((file) => posix.dirname(file))
    .filter((dir) => dir !== '.' && dir !== '');
}

function surfaceOf(task: TaskRecord): OverlapSurface {
  return {
    taskId: task.taskId,
    expectedFiles: task.expectedFiles,
    modules: task.modules,
    domains: task.domains,
    riskTags: task.riskTags,
    parentTaskId: task.parentTaskId,
  };
}

/** True when the two tasks are in a direct parent/child relationship. */
function isParentChild(candidate: OverlapSurface, task: TaskRecord): boolean {
  return candidate.parentTaskId === task.taskId || task.parentTaskId === candidate.taskId;
}

function detailsFor(
  candidate: OverlapSurface,
  existing: OverlapSurface,
  options: OverlapPathOptions,
): { reasons: string[]; kinds: OverlapKind[] } {
  const reasons: string[] = [];
  const kinds: OverlapKind[] = [];

  // Root claims normalize to `.` here (not `''`), so two whole-repo claims
  // collide as the same entry.
  const sameFiles = sharedClaimPaths(
    claimEntries(candidate.expectedFiles, options),
    claimEntryList(existing.expectedFiles, options),
    options.platform,
  );
  if (sameFiles.length > 0) {
    reasons.push(`same file(s): ${sameFiles.join(', ')}`);
  }

  const nested = containedPairs(candidate.expectedFiles, existing.expectedFiles, options);
  if (nested.length > 0) {
    reasons.push(`directory claim covers file(s): ${nested.join(', ')}`);
  }

  if (sameFiles.length > 0 || nested.length > 0) {
    kinds.push('same_file');
  } else {
    const sameDirs = sharedPaths(
      directories(candidate.expectedFiles, options),
      directories(existing.expectedFiles, options),
      options.platform,
    );
    if (sameDirs.length > 0) {
      reasons.push(`same directory: ${sameDirs.join(', ')}`);
      kinds.push('same_directory');
    }
  }

  const sameModules = sortedIntersection(tokensOf(candidate.modules), tokensOf(existing.modules));
  if (sameModules.length > 0) {
    reasons.push(`shared module(s): ${sameModules.join(', ')}`);
    kinds.push('shared_module');
  }

  const sameDomains = sortedIntersection(tokensOf(candidate.domains), tokensOf(existing.domains));
  if (sameDomains.length > 0) {
    reasons.push(`shared domain(s): ${sameDomains.join(', ')}`);
    kinds.push('shared_domain');
  }

  const sameRiskTags = sortedIntersection(
    tokensOf(candidate.riskTags),
    tokensOf(existing.riskTags),
  );
  if (sameRiskTags.length > 0) {
    reasons.push(`shared risk tag(s): ${sameRiskTags.join(', ')}`);
    kinds.push('shared_risk_tag');
  }

  return { reasons, kinds };
}

/**
 * Flag obvious overlaps between the candidate surface and existing tasks, based
 * on declared files, directories, modules, domains, and risk tags. Labels are
 * compared by normalized word tokens (case-, separator-, and order-insensitive)
 * and files by `pathKey`, so phrasing differences do not hide an overlap. Pass
 * `options.platform` to compare paths case-insensitively on win32 and darwin.
 * This remains deliberately naive: no stemming or semantic conflict detection.
 */
export function detectOverlaps(
  candidate: OverlapSurface,
  existing: readonly TaskRecord[],
  startIndex = 0,
  options: OverlapPathOptions = {},
): OverlapWarning[] {
  const warnings: OverlapWarning[] = [];
  for (let index = startIndex; index < existing.length; index += 1) {
    const task = existing[index];
    if (task === undefined || task.taskId === candidate.taskId || isParentChild(candidate, task)) {
      continue;
    }
    const { reasons, kinds } = detailsFor(candidate, surfaceOf(task), options);
    if (reasons.length > 0) {
      warnings.push({ taskId: task.taskId, title: task.title, reasons, kinds });
    }
  }
  return warnings;
}
