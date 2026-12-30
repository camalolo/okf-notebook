/**
 * Daily digest scheduler.
 *
 * Starts a node-cron job that fires DIGEST_CRON (default 8am) in DIGEST_TZ
 * (default TIMEZONE). Each tick:
 *   1. Loads bundles fresh from disk (so newly-added bundles are picked up).
 *   2. For each bundle, checks the per-bundle lastrun date against its
 *      digest schedule — `digest.intervalDays` (default 1 = daily) and the
 *      optional `digest.startFrom` anchor date: skips unless a scheduled day
 *      is due (idempotency against restarts / dev hot-reloads, and the
 *      "every N days from <date>" schedule). A day missed while the server
 *      was down is caught up at the next tick.
 *   3. Runs the digest and advances lastrun regardless of outcome (so a
 *      failure doesn't cause a retry storm).
 *
 * Manual trigger:
 *   `node server/index.ts --run-digest [bundleId]`
 * bypasses the lastrun gate and exits when done. See cliDigest().
 */

import cron, { type ScheduledTask } from 'node-cron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { loadBundles } from '../bundles.js';
import {
  DIGEST_CRON,
  DIGEST_DISABLED,
  DIGEST_TO,
  DIGEST_TZ,
} from '../config.js';
import { runDigestForBundle, type DigestRunRecord } from './digest.js';

const DATA_DIR = path.resolve(import.meta.dirname, '..', '..', 'data', 'digests');
const LASTRUN_FILE = path.join(DATA_DIR, 'lastrun.json');

type LastRunMap = Record<string, string>;

async function readLastRun(): Promise<LastRunMap> {
  try {
    const raw = await fs.readFile(LASTRUN_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed as LastRunMap : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    console.warn('[digest] lastrun.json unreadable, treating as empty:', err);
    return {};
  }
}

async function writeLastRun(map: LastRunMap): Promise<void> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(LASTRUN_FILE, JSON.stringify(map, null, 2) + '\n', 'utf8');
  } catch (err) {
    console.error('[digest] failed to persist lastrun.json:', err);
  }
}

function todayStamp(tz: string): string {
  return new Date().toLocaleString('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
}

const DAY_MS = 86_400_000;

/** A `YYYY-MM-DD` stamp as a day number (UTC-midnight based, so arithmetic is DST-free). NaN when unparsable. */
function stampToDay(stamp: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(stamp);
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS;
}

/** Day number → `YYYY-MM-DD`. */
function dayToStamp(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** Whole calendar days from `fromStamp` to `toStamp` (both `YYYY-MM-DD`); negative backwards, NaN if `fromStamp` is unparsable. */
export function daysBetween(fromStamp: string, toStamp: string): number {
  return stampToDay(toStamp) - stampToDay(fromStamp);
}

/** `digest.intervalDays` normalized: whole number ≥ 1, anything else (absent, 0, NaN, 2.5) → 1 = daily. */
function normalizeInterval(intervalDays: number | undefined): number {
  return Number.isInteger(intervalDays) && (intervalDays as number) >= 1 ? (intervalDays as number) : 1;
}

/**
 * The schedule's most recent due day on/before `today`, as a day number.
 * Anchor-based: anchor + k×interval (k ≥ 0) — fixed weekdays, e.g. "every 7
 * days from a Monday" is always a Monday.
 */
function lastDueDay(anchorDay: number, interval: number, todayDay: number): number {
  return anchorDay + Math.floor((todayDay - anchorDay) / interval) * interval;
}

/**
 * Whether a bundle's digest is due on `today`, given the `YYYY-MM-DD` stamp of
 * its last run and its digest schedule (`digest.intervalDays`, default 1;
 * optional `digest.startFrom` anchor).
 *
 * - With `startFrom` (`YYYY-MM-DD`): the scheduled days are the anchor and every
 *   `intervalDays` after it — fixed, not drifting with the run date. Nothing
 *   runs before the anchor; due when the most recent scheduled day (≤ today)
 *   hasn't run yet, so a day missed while the server was down is caught up at
 *   the next tick without shifting the phase.
 * - Without `startFrom`: due when at least `intervalDays` days elapsed since
 *   the last run (interval 1 = the historical "already ran today" gate).
 *
 * Never run (or an unreadable stamp) → due. A last run dated in the future
 * (clock moved back, timezone change) → not due.
 */
export function isDigestDue(
  lastRun: string | undefined,
  schedule: { intervalDays?: number; startFrom?: string },
  today: string,
): boolean {
  const interval = normalizeInterval(schedule.intervalDays);
  const todayDay = stampToDay(today);
  const lastRunDay = lastRun ? stampToDay(lastRun) : NaN;

  const anchorDay = schedule.startFrom ? stampToDay(schedule.startFrom) : NaN;
  if (!Number.isNaN(anchorDay)) {
    if (todayDay < anchorDay) return false; // schedule hasn't started yet
    const due = lastDueDay(anchorDay, interval, todayDay);
    return Number.isNaN(lastRunDay) || lastRunDay < due;
  }

  if (Number.isNaN(lastRunDay)) return true;
  return todayDay - lastRunDay >= interval;
}

/**
 * The next scheduled day (YYYY-MM-DD) on/after `today` for a bundle, given the
 * last run's stamp. `today` itself when the bundle is already due.
 */
export function nextDigestDay(
  schedule: { intervalDays?: number; startFrom?: string },
  lastRun: string | undefined,
  today: string,
): string {
  const interval = normalizeInterval(schedule.intervalDays);
  const todayDay = stampToDay(today);
  const lastRunDay = lastRun ? stampToDay(lastRun) : NaN;

  const anchorDay = schedule.startFrom ? stampToDay(schedule.startFrom) : NaN;
  if (!Number.isNaN(anchorDay)) {
    if (todayDay < anchorDay) return dayToStamp(anchorDay);
    const due = lastDueDay(anchorDay, interval, todayDay);
    const next = Number.isNaN(lastRunDay) || lastRunDay < due ? todayDay : due + interval;
    return dayToStamp(next);
  }

  if (Number.isNaN(lastRunDay)) return today;
  return dayToStamp(Math.max(todayDay, lastRunDay + interval));
}

let scheduledTask: ScheduledTask | null = null;

/**
 * Run today's digest for every registered bundle (or a single bundle if `onlyBundleId`
 * is provided). When `force` is false, bundles already processed today are skipped.
 */
export async function runDigestTick(opts: {
  onlyBundleId?: string;
  force?: boolean;
}): Promise<DigestRunRecord[]> {
  const today = todayStamp(DIGEST_TZ);
  const bundles = await loadBundles();
  const targets = opts.onlyBundleId
    ? bundles.filter((b) => b.id === opts.onlyBundleId)
    : bundles;

  if (opts.onlyBundleId && targets.length === 0) {
    console.error(`[digest] bundle not found: ${opts.onlyBundleId}`);
    return [];
  }

  // A forced (manual) run ignores the gate for its targets but must still
  // start from the stored map, or it would wipe every other bundle's stamp.
  const stored = await readLastRun();
  const lastrun = opts.force ? {} : stored;
  const updated: LastRunMap = { ...stored };
  const records: DigestRunRecord[] = [];

  for (const bundle of targets) {
    if (bundle.digest?.enabled === false) {
      console.log(`[digest] ${bundle.id}: disabled in bundle settings, skipping`);
      continue;
    }

    const schedule = {
      intervalDays: bundle.digest?.intervalDays,
      startFrom: bundle.digest?.startFrom,
    };
    if (!isDigestDue(lastrun[bundle.id], schedule, today)) {
      console.log(
        `[digest] ${bundle.id}: not due (last run ${lastrun[bundle.id] ?? 'never'}, next ${nextDigestDay(schedule, lastrun[bundle.id], today)}), skipping`,
      );
      continue;
    }

    const record = await runDigestForBundle(bundle, DIGEST_TZ);
    records.push(record);

    // Advance lastrun regardless of success/failure — a failed run still
    // counts as "tried" so we don't retry-loop a broken bundle.
    updated[bundle.id] = today;
    await writeLastRun(updated);
  }

  return records;
}

/** Start the daily cron. No-op if DIGEST_DISABLED=1 or DIGEST_TO is unset. */
export function startDigestScheduler(): void {
  if (DIGEST_DISABLED) {
    console.log('[digest] scheduler disabled (DIGEST_DISABLED=1)');
    return;
  }

  if (!DIGEST_TO) {
    console.warn('[digest] DIGEST_TO not set — scheduler running but will not email. Set DIGEST_TO to enable.');
  }

  if (!cron.validate(DIGEST_CRON)) {
    console.error(`[digest] invalid DIGEST_CRON expression "${DIGEST_CRON}" — scheduler not started`);
    return;
  }

  console.log(`[digest] scheduler armed: "${DIGEST_CRON}" tz=${DIGEST_TZ} → ${DIGEST_TO}`);

  scheduledTask = cron.schedule(
    DIGEST_CRON,
    () => {
      console.log(`[digest] tick ${new Date().toISOString()} — running all bundles`);
      runDigestTick({}).catch((err) => {
        console.error('[digest] tick failed:', err);
      });
    },
    { timezone: DIGEST_TZ },
  );
}

/** Stop the scheduled task (for tests / graceful shutdown). */
export function stopDigestScheduler(): void {
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
  }
}
