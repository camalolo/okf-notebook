import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUNDLES_FILE, DIGEST_INTERVAL_DAYS_MIN, DIGEST_INTERVAL_DAYS_MAX } from './config.js';
import type { BundleConfig, DigestConfig } from './config.js';
import type { User } from './config.js';
import { OKF_SPEC } from './lib/okf-template.js';
import { agentsTemplate } from './lib/agents-template.js';
import { getSettings, expandHome, DEFAULT_NOTEBOOKS_ROOT } from './settings.js';

const BUNDLES_PATH = fileURLToPath(BUNDLES_FILE);

/** Whether `s` is a real calendar date in `YYYY-MM-DD` form (rejects e.g. 2026-02-31). */
function isCalendarDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/**
 * Resolve the configured notebooks root (Settings → "Notebooks root") to an
 * absolute path. Every bundle must live strictly inside it.
 */
export async function getNotebooksRoot(): Promise<string> {
  const settings = await getSettings();
  const root = expandHome(settings.notebooksRoot || DEFAULT_NOTEBOOKS_ROOT);
  return path.resolve(root);
}

/**
 * Whether `dir` is strictly inside `root` (the root itself does not count —
 * it is the container, not a notebook). Purely textual: use on real paths.
 */
export function isInsideRoot(root: string, dir: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(dir));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Generate a URL-safe slug from a display name. */
function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Generate a unique slug id, appending `-2`, `-3`, … on collision. */
function uniqueId(name: string, existing: BundleConfig[]): string {
  const base = slugify(name) || 'bundle';
  if (!existing.some((b) => b.id === base)) return base;
  let n = 2;
  while (existing.some((b) => b.id === `${base}-${n}`)) n++;
  return `${base}-${n}`;
}

/** Read bundles from disk, seeding an empty registry on first run. */
export async function loadBundles(): Promise<BundleConfig[]> {
  try {
    const raw = await fs.readFile(BUNDLES_PATH, 'utf8');
    return JSON.parse(raw) as BundleConfig[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      // First run: start empty. Bundles are added from the Settings UI
      // ("Add bundle" — any directory of .md files on this machine).

      console.log(
        `[bundles] No ${BUNDLES_PATH} — starting with no bundles. ` +
          'Add one from Settings → Bundles.',
      );
      await saveBundles([]);
      return [];
    }
    throw err;
  }
}

/** Write bundles to disk. */
export async function saveBundles(bundles: BundleConfig[]): Promise<void> {
  await fs.writeFile(BUNDLES_PATH, JSON.stringify(bundles, null, 2) + '\n', 'utf8');
}

/** Find a single bundle by id. */
export async function getBundle(id: string): Promise<BundleConfig | undefined> {
  const bundles = await loadBundles();
  return bundles.find((b) => b.id === id);
}

/** Whether a user may access a bundle: `full` sees everything; readonly only when listed. */
export function canAccessBundle(bundle: BundleConfig, user: Pick<User, 'email' | 'role'>): boolean {
  if (user.role === 'full') return true;
  return (bundle.allowedUsers ?? []).includes(user.email);
}

/** Normalize/copy an `allowedUsers` value from untrusted input. Returns undefined when absent. */
export function sanitizeAllowedUsers(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new BundleError('allowedUsers must be an array of emails', 'INVALID_ALLOWED_USERS');
  const emails = [
    ...new Set(
      raw
        .filter((e): e is string => typeof e === 'string')
        .map((e) => e.trim().toLowerCase())
        .filter((e) => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(e)),
    ),
  ].sort();
  return emails;
}

/**
 * Normalize/copy an `mcps` value (enabled MCP server names) from untrusted
 * input. Returns undefined when absent (= all servers). Unknown server names
 * are rejected so stale bundle configs fail loudly instead of silently
 * hiding tools.
 */
export function sanitizeMcps(raw: unknown, validNames: readonly string[]): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new BundleError('mcps must be an array of MCP server names', 'INVALID_MCPS');
  const names = [...new Set(raw.filter((n): n is string => typeof n === 'string' && n.trim().length > 0).map((n) => n.trim()))];
  const unknown = names.filter((n) => !validNames.includes(n));
  if (unknown.length > 0) {
    throw new BundleError(
      `Unknown MCP server(s): ${unknown.join(', ')}. Valid: ${validNames.join(', ') || '(none configured)'}`,
      'INVALID_MCPS',
    );
  }
  return names;
}

/**
 * Normalize/copy a `digest` config from untrusted input. Returns undefined
 * when absent (= defaults: enabled, no Google account). The google user is
 * an email validated by shape only — the UI offers connected accounts, and
 * a chosen account without tokens simply yields no Google tools at run time.
 */
export function sanitizeDigest(raw: unknown): DigestConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object') {
    throw new BundleError('digest must be an object', 'INVALID_DIGEST');
  }
  const { enabled, cleanup, research, googleUser, intervalDays, startFrom: startFromRaw } = raw as {
    enabled?: unknown;
    cleanup?: unknown;
    research?: unknown;
    googleUser?: unknown;
    intervalDays?: unknown;
    startFrom?: unknown;
  };
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new BundleError('digest.enabled must be a boolean', 'INVALID_DIGEST');
  }
  let days: number | undefined;
  if (intervalDays !== undefined && intervalDays !== null) {
    if (
      typeof intervalDays !== 'number' ||
      !Number.isInteger(intervalDays) ||
      intervalDays < DIGEST_INTERVAL_DAYS_MIN ||
      intervalDays > DIGEST_INTERVAL_DAYS_MAX
    ) {
      throw new BundleError(
        `digest.intervalDays must be an integer between ${DIGEST_INTERVAL_DAYS_MIN} and ${DIGEST_INTERVAL_DAYS_MAX}`,
        'INVALID_DIGEST',
      );
    }
    days = intervalDays;
  }
  let startFrom: string | undefined;
  if (startFromRaw !== undefined && startFromRaw !== null && startFromRaw !== '') {
    if (typeof startFromRaw !== 'string' || !isCalendarDate(startFromRaw)) {
      throw new BundleError('digest.startFrom must be a YYYY-MM-DD calendar date', 'INVALID_DIGEST');
    }
    startFrom = startFromRaw;
  }
  if (cleanup !== undefined && typeof cleanup !== 'boolean') {
    throw new BundleError('digest.cleanup must be a boolean', 'INVALID_DIGEST');
  }
  if (research !== undefined && typeof research !== 'boolean') {
    throw new BundleError('digest.research must be a boolean', 'INVALID_DIGEST');
  }
  let user: string | undefined;
  if (googleUser !== undefined && googleUser !== null && googleUser !== '') {
    if (typeof googleUser !== 'string' || !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(googleUser.trim())) {
      throw new BundleError('digest.googleUser must be a valid email', 'INVALID_DIGEST');
    }
    user = googleUser.trim().toLowerCase();
  }
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(days !== undefined ? { intervalDays: days } : {}),
    ...(startFrom ? { startFrom } : {}),
    ...(cleanup !== undefined ? { cleanup } : {}),
    ...(research !== undefined ? { research } : {}),
    ...(user ? { googleUser: user } : {}),
  };
}

/**
 * Normalize a `thinking` value ('off' | 'on') from untrusted input.
 * `undefined`/null/'' = off (the default — most bundles don't need extended
 * thinking); anything else must be one of the two literals.
 */
export function sanitizeThinking(raw: unknown): 'off' | 'on' | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (raw === 'off' || raw === 'on') return raw;
  throw new BundleError('thinking must be "off" or "on"', 'INVALID_THINKING');
}

export interface NewBundleInput {
  name: string;
  path: string;
  icon?: string;
  description?: string;
  allowedUsers?: string[];
  mcps?: string[];
  thinking?: 'off' | 'on';
  digest?: DigestConfig;
}

/**
 * Write `content` to `target` only when it does not exist yet (atomic `wx`
 * flag — an existing file is never clobbered). A write failure other than
 * EEXIST is logged, not thrown: seeded files are optional and must never
 * block bundle registration. Returns true when the file was written.
 */
async function writeIfAbsent(target: string, content: string): Promise<boolean> {
  try {
    await fs.writeFile(target, content, { flag: 'wx' });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    console.warn(
      `[bundles] Could not seed ${path.basename(target)} into ${path.dirname(target)}: ` +
        (err instanceof Error ? err.message : String(err)),
    );
    return false;
  }
}

/**
 * Seed the canonical OKF spec as `OKF.md` in a bundle directory that lacks
 * one, so every new bundle is self-describing from the start (the chat
 * system prompt and the OKF cleanup pass both read it). Returns true when
 * the spec was written.
 */
export async function seedOkfSpec(bundlePath: string): Promise<boolean> {
  return writeIfAbsent(path.join(bundlePath, 'OKF.md'), OKF_SPEC);
}

/**
 * Seed a starter `AGENTS.md` into a bundle directory that lacks one, so the
 * chat system prompt has bundle guidance (purpose, organization, domain
 * context) instead of `(none)` from day one. It interpolates the registered
 * name/description and leaves TODO sections for the owner — or the chat
 * agent — to fill in. Returns true when the file was written.
 */
export async function seedAgentsMd(bundlePath: string, name: string, description = ''): Promise<boolean> {
  return writeIfAbsent(path.join(bundlePath, 'AGENTS.md'), agentsTemplate(name, description));
}

/**
 * Add a new bundle after validating that the path is an existing directory
 * strictly inside the configured notebooks root. Relative paths are resolved
 * against that root.
 */
export async function addBundle(data: NewBundleInput): Promise<BundleConfig> {
  const root = await getNotebooksRoot();

  // Resolve the requested path: relative inputs anchor to the notebooks root.
  const resolved = path.resolve(
    path.isAbsolute(data.path) ? data.path : path.join(root, data.path),
  );

  // Containment first (textual), so a nonexistent path outside the root
  // reports the restriction rather than a confusing "does not exist".
  if (!isInsideRoot(root, resolved)) {
    throw new BundleError(
      `Notebooks must live inside the configured root (${root}): ${data.path}`,
      'PATH_OUTSIDE_ROOT',
    );
  }

  // Validate the path exists and is a directory.
  let stat: import('node:fs').Stats;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new BundleError(`Path does not exist: ${resolved}`, 'PATH_NOT_FOUND');
  }
  if (!stat.isDirectory()) {
    throw new BundleError(`Path is not a directory: ${resolved}`, 'PATH_NOT_DIRECTORY');
  }

  // Re-check containment on real (symlink-resolved) paths so a link pointing
  // out of the root cannot sneak in. When the root itself does not exist yet
  // (fresh install), the textual check above is the gate.
  try {
    const [rootReal, real] = await Promise.all([fs.realpath(root), fs.realpath(resolved)]);
    if (!isInsideRoot(rootReal, real)) {
      throw new BundleError(
        `Notebooks must live inside the configured root (${root}): ${data.path}`,
        'PATH_OUTSIDE_ROOT',
      );
    }
  } catch (err) {
    if (err instanceof BundleError) throw err;
    // realpath failures fall through to the textual verdict above.
  }

  // Ship the OKF spec and a starter AGENTS.md with every new bundle
  // (no-ops when already present).
  if (await seedOkfSpec(resolved)) {
    console.log(`[bundles] Seeded OKF.md into ${resolved}`);
  }
  if (await seedAgentsMd(resolved, data.name, data.description ?? '')) {
    console.log(`[bundles] Seeded starter AGENTS.md into ${resolved}`);
  }

  const bundles = await loadBundles();
  const bundle: BundleConfig = {
    id: uniqueId(data.name, bundles),
    name: data.name,
    path: resolved,
    icon: data.icon ?? '',
    description: data.description ?? '',
    ...(data.allowedUsers ? { allowedUsers: data.allowedUsers } : {}),
    ...(data.mcps !== undefined ? { mcps: data.mcps } : {}),
    ...(data.thinking !== undefined ? { thinking: data.thinking } : {}),
    ...(data.digest !== undefined ? { digest: data.digest } : {}),
  };
  bundles.push(bundle);
  await saveBundles(bundles);
  return bundle;
}

/** Remove a bundle from config (files on disk are untouched). */
export async function removeBundle(id: string): Promise<void> {
  const bundles = await loadBundles();
  const next = bundles.filter((b) => b.id !== id);
  if (next.length === bundles.length) {
    throw new BundleError(`Bundle not found: ${id}`, 'NOT_FOUND');
  }
  await saveBundles(next);
}

/** Update a bundle's metadata (never the path). */
export async function updateBundle(
  id: string,
  data: Partial<Pick<BundleConfig, 'name' | 'icon' | 'description' | 'allowedUsers' | 'mcps' | 'thinking' | 'digest'>>,
): Promise<BundleConfig> {
  const bundles = await loadBundles();
  const idx = bundles.findIndex((b) => b.id === id);
  if (idx === -1) {
    throw new BundleError(`Bundle not found: ${id}`, 'NOT_FOUND');
  }
  bundles[idx] = {
    ...bundles[idx],
    ...(data.name !== undefined ? { name: data.name } : {}),
    ...(data.icon !== undefined ? { icon: data.icon } : {}),
    ...(data.description !== undefined ? { description: data.description } : {}),
    ...(data.allowedUsers !== undefined ? { allowedUsers: data.allowedUsers } : {}),
    ...(data.mcps !== undefined ? { mcps: data.mcps } : {}),
    ...(data.thinking !== undefined ? { thinking: data.thinking } : {}),
    ...(data.digest !== undefined ? { digest: data.digest } : {}),
  };
  await saveBundles(bundles);
  return bundles[idx];
}

export type BundleErrorCode =
  | 'PATH_NOT_FOUND'
  | 'PATH_NOT_DIRECTORY'
  | 'PATH_OUTSIDE_ROOT'
  | 'NOT_FOUND'
  | 'INVALID_ALLOWED_USERS'
  | 'INVALID_MCPS'
  | 'INVALID_DIGEST'
  | 'INVALID_THINKING';

export class BundleError extends Error {
  code: BundleErrorCode;
  constructor(message: string, code: BundleErrorCode) {
    super(message);
    this.name = 'BundleError';
    this.code = code;
  }
}

/** Resolve and validate a relative path inside a bundle root (rejects `..`). */
export function resolveBundlePath(bundlePath: string, rel: string): string {
  const root = path.resolve(bundlePath);
  const resolved = path.resolve(root, rel);
  const relFromRoot = path.relative(root, resolved);
  if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    throw new Error(`Path escapes bundle root: ${rel}`);
  }
  return resolved;
}
