import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import type {
  PopularityMap,
  RacePopularityData,
  ScheduleRace,
  TrackCode,
} from '../src/types/race.ts';
import { buildRacePopularity, makePopularityKey } from '../src/utils/popularityParser.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const STORE_DIR = path.resolve(__dirname, '..', '.data');
const GUMVIT_STORE_FILE = path.join(STORE_DIR, 'popularity_gumvit.json');
const GUMVIT_BASE_URL = 'https://www.gumvit.com/statv40/chulma_detail.html';
const POP_KEY_RE = /^\d{8}-(SEOUL|BUSAN|JEJU|YEONGCHEON)-\d{1,2}$/;

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export interface RaceDayLockInfo {
  lockedAtMs: number;
  raceCount: number;
}

interface GumvitStoreState {
  updatedAtMs: number;
  raceDayLocks: Record<string, RaceDayLockInfo>;
  dateUpdatedAt: Record<string, number>;
  popularityMap: PopularityMap;
}

export interface GumvitPopularityResponse {
  rcDate: string;
  todayKst: string;
  isRaceDay: boolean;
  locked: boolean;
  lockedAtMs: number | null;
  updatedAtMs: number | null;
  fetchedFresh: boolean;
  raceCount: number;
  popularityMap: PopularityMap;
  raceDayLocks: Record<string, RaceDayLockInfo>;
  dateUpdatedAt: Record<string, number>;
}

let storeCache: GumvitStoreState | null = null;
const inFlightByDate = new Map<string, Promise<GumvitPopularityResponse>>();

export function getKstTodayYmd(): string {
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return (
    String(kst.getUTCFullYear()) +
    String(kst.getUTCMonth() + 1).padStart(2, '0') +
    String(kst.getUTCDate()).padStart(2, '0')
  );
}

function trackToGumvitLoc(track: TrackCode): 'S' | 'B' | 'J' {
  if (track === 'SEOUL') return 'S';
  if (track === 'JEJU') return 'J';
  return 'B';
}

function formatYmdHyphen(ymd: string): string {
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
}

function stripTagsAndSpace(s: string): string {
  return s
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeMapEntries(raw: unknown): PopularityMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: Array<[string, RacePopularityData]> = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!POP_KEY_RE.test(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const item = v as Partial<RacePopularityData>;
    if (
      typeof item.rcDate !== 'string' ||
      !/^\d{8}$/.test(item.rcDate) ||
      typeof item.raceNumber !== 'number' ||
      !Number.isInteger(item.raceNumber) ||
      item.raceNumber < 1 ||
      item.raceNumber > 30 ||
      !item.track ||
      !item.runners ||
      typeof item.runners !== 'object'
    ) {
      continue;
    }
    const rawRows = Object.values(item.runners)
      .filter((r) => r && typeof r.gate === 'number' && Array.isArray(r.votes) && r.votes.length === 5)
      .map((r) => ({
        gate: Math.trunc(r.gate),
        votes: [
          Math.max(0, Math.trunc(Number(r.votes[0]) || 0)),
          Math.max(0, Math.trunc(Number(r.votes[1]) || 0)),
          Math.max(0, Math.trunc(Number(r.votes[2]) || 0)),
          Math.max(0, Math.trunc(Number(r.votes[3]) || 0)),
          Math.max(0, Math.trunc(Number(r.votes[4]) || 0)),
        ] as [number, number, number, number, number],
      }));
    const rebuilt = buildRacePopularity(
      item.rcDate,
      item.track,
      typeof item.rawTrackLabel === 'string' ? item.rawTrackLabel : '',
      item.raceNumber,
      rawRows
    );
    if (rebuilt) {
      entries.push([k, rebuilt]);
    }
  }
  entries.sort((a, b) => b[1].rcDate.localeCompare(a[1].rcDate) || a[0].localeCompare(b[0]));
  const out: PopularityMap = {};
  for (const [k, v] of entries.slice(0, 300)) {
    out[k] = v;
  }
  return out;
}

function sanitizeLocks(raw: unknown): Record<string, RaceDayLockInfo> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: Array<[string, RaceDayLockInfo]> = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^\d{8}$/.test(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const obj = v as Partial<RaceDayLockInfo>;
    if (typeof obj.lockedAtMs === 'number' && Number.isFinite(obj.lockedAtMs)) {
      entries.push([
        k,
        {
          lockedAtMs: obj.lockedAtMs,
          raceCount: typeof obj.raceCount === 'number' && obj.raceCount >= 0 ? Math.trunc(obj.raceCount) : 0,
        },
      ]);
    }
  }
  entries.sort((a, b) => b[0].localeCompare(a[0]));
  const out: Record<string, RaceDayLockInfo> = {};
  for (const [k, v] of entries.slice(0, 40)) {
    out[k] = v;
  }
  return out;
}

function sanitizeDateUpdatedAt(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: Array<[string, number]> = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^\d{8}$/.test(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      entries.push([k, v]);
    }
  }
  entries.sort((a, b) => b[0].localeCompare(a[0]));
  const out: Record<string, number> = {};
  for (const [k, v] of entries.slice(0, 40)) {
    out[k] = v;
  }
  return out;
}

async function readStore(): Promise<GumvitStoreState> {
  if (storeCache) return storeCache;
  try {
    const raw = await fs.readFile(GUMVIT_STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<GumvitStoreState>;
    storeCache = {
      updatedAtMs: typeof parsed?.updatedAtMs === 'number' ? parsed.updatedAtMs : 0,
      raceDayLocks: sanitizeLocks(parsed?.raceDayLocks),
      dateUpdatedAt: sanitizeDateUpdatedAt(parsed?.dateUpdatedAt),
      popularityMap: sanitizeMapEntries(parsed?.popularityMap),
    };
  } catch {
    storeCache = { updatedAtMs: 0, raceDayLocks: {}, dateUpdatedAt: {}, popularityMap: {} };
  }
  return storeCache;
}

async function writeStore(state: GumvitStoreState): Promise<void> {
  storeCache = state;
  try {
    await fs.mkdir(STORE_DIR, { recursive: true });
    const tmp = `${GUMVIT_STORE_FILE}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(state), 'utf8');
    await fs.rename(tmp, GUMVIT_STORE_FILE);
  } catch {
    // Keep in-memory state if filesystem is read-only
  }
}

export function minExpectedVotersForTrack(track: TrackCode): number {
  return track === 'JEJU' ? 13 : 15;
}

export function isPopularityCompleteForDate(
  dateEntries: PopularityMap,
  expectedRaceCount?: number
): boolean {
  const values = Object.values(dateEntries);
  if (!values.length) return false;
  if (expectedRaceCount && expectedRaceCount > 0 && values.length < expectedRaceCount) {
    return false;
  }
  return values.every((item) => (item.voterCount || 0) >= minExpectedVotersForTrack(item.track));
}

/**
 * Parses Gumvit `출전및인기도` HTML table:
 * Dynamically locates `검빛전문위원` (5 cols) + `통합인기도` (5 cols) via colspan-aware header inspection
 * (fallback: cols 5..9 and cols 11..15) and sums both per runner, ignoring the middle `출전마 인기도` graph column.
 */
export function parseGumvitRacePopularityHtml(
  rawHtml: string,
  rcDate: string,
  track: TrackCode,
  trackName: string,
  raceNumber: number
): RacePopularityData | null {
  const html = rawHtml.replace(/<!--[\s\S]*?-->/g, '');
  const idx = html.indexOf('검빛전문위원');
  if (idx < 0) return null;

  const tableStart = html.lastIndexOf('<table', idx);
  if (tableStart < 0) return null;

  // Match balanced <table>...</table>
  const tagRe = /<\/?table\b[^>]*>/gi;
  tagRe.lastIndex = tableStart;
  let depth = 0;
  let tableEnd = -1;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html))) {
    if (m[0].startsWith('</')) depth--;
    else depth++;
    if (depth === 0) {
      tableEnd = tagRe.lastIndex;
      break;
    }
  }
  if (tableEnd < 0) return null;

  const tbl = html.slice(tableStart, tableEnd);
  const trs = [...tbl.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)];
  if (trs.length <= 2) return null;

  // Detect column offsets from header row 0 using colspan
  let expertStartCol = -1;
  let totalStartCol = -1;
  const headerCells = [...trs[0][1].matchAll(/<t[hd]([^>]*)>([\s\S]*?)<\/t[hd]>/gi)];
  let colCursor = 0;
  for (const hc of headerCells) {
    const attrs = hc[1] || '';
    const text = stripTagsAndSpace(hc[2] || '').replace(/\s+/g, '');
    const colspanMatch = attrs.match(/colspan\s*=\s*["']?(\d+)/i);
    const span = colspanMatch ? Math.max(1, parseInt(colspanMatch[1], 10) || 1) : 1;
    if (text.includes('검빛전문위원') && expertStartCol < 0) {
      expertStartCol = colCursor;
    } else if (text.includes('통합인기도') && totalStartCol < 0) {
      totalStartCol = colCursor;
    }
    colCursor += span;
  }
  if (expertStartCol < 0) expertStartCol = 5;
  if (totalStartCol < 0) totalStartCol = 11;

  const minRequiredCols = Math.max(expertStartCol + 5, totalStartCol + 5);
  const rawRows: { gate: number; votes: [number, number, number, number, number] }[] = [];
  let totalVotesAll = 0;

  for (let i = 2; i < trs.length; i++) {
    const tds = [...trs[i][1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) =>
      stripTagsAndSpace(x[1])
    );
    if (tds.length < minRequiredCols) continue;

    const gate = parseInt(tds[0], 10);
    if (!Number.isInteger(gate) || gate < 1 || gate > 20) continue;

    // Combine 검빛전문위원 (★, ◎, ○, ▲, ※) + 통합인기도 (★, ◎, ○, ▲, ※)
    // Strictly ignore 출전마 인기도 graph column in between
    const votes: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    for (let k = 0; k < 5; k++) {
      const expertVal = parseInt(tds[expertStartCol + k], 10) || 0;
      const totalVal = parseInt(tds[totalStartCol + k], 10) || 0;
      const combined = Math.max(0, expertVal) + Math.max(0, totalVal);
      votes[k] = combined;
      totalVotesAll += combined;
    }

    rawRows.push({ gate, votes });
  }

  if (!rawRows.length || totalVotesAll === 0) return null;

  return buildRacePopularity(rcDate, track, trackName, raceNumber, rawRows);
}

async function fetchSingleGumvitRaceOnce(race: ScheduleRace): Promise<RacePopularityData | null> {
  const loc = trackToGumvitLoc(race.track);
  const mDate = formatYmdHyphen(race.rcDate);
  const url = `${GUMVIT_BASE_URL}?m_date=${encodeURIComponent(mDate)}&race_no=${encodeURIComponent(String(race.raceNumber))}&loc=${loc}&type=6`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ko-KR,ko;q=0.9',
      },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const html = await res.text();
    return parseGumvitRacePopularityHtml(
      html,
      race.rcDate,
      race.track,
      race.trackName,
      race.raceNumber
    );
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSingleGumvitRace(race: ScheduleRace): Promise<RacePopularityData | null> {
  const first = await fetchSingleGumvitRaceOnce(race);
  if (first && first.voterCount >= minExpectedVotersForTrack(race.track)) {
    return first;
  }
  await new Promise((resolve) => setTimeout(resolve, 350));
  const second = await fetchSingleGumvitRaceOnce(race);
  if (!first) return second;
  if (!second) return first;
  return second.voterCount >= first.voterCount ? second : first;
}

async function fetchGumvitDateRaces(races: ScheduleRace[]): Promise<PopularityMap> {
  const out: PopularityMap = {};
  const batchSize = 6;
  for (let i = 0; i < races.length; i += batchSize) {
    const batch = races.slice(i, i + batchSize);
    const settled = await Promise.all(batch.map((r) => fetchSingleGumvitRace(r)));
    settled.forEach((pop, idx) => {
      if (!pop) return;
      const race = batch[idx];
      out[makePopularityKey(race.rcDate, race.track, race.raceNumber)] = pop;
    });
  }
  return out;
}

function getDateEntries(map: PopularityMap, rcDate: string): PopularityMap {
  const prefix = `${rcDate}-`;
  const out: PopularityMap = {};
  for (const [k, v] of Object.entries(map)) {
    if (k.startsWith(prefix)) {
      out[k] = v;
    }
  }
  return out;
}

export async function getGumvitPopularityForDate(
  rcDate: string,
  races: ScheduleRace[],
  force = false
): Promise<GumvitPopularityResponse> {
  const flightKey = `${rcDate}:${force ? '1' : '0'}`;
  const existingFlight = inFlightByDate.get(flightKey);
  if (existingFlight) return existingFlight;

  const task = (async (): Promise<GumvitPopularityResponse> => {
    const store = await readStore();
    const todayKst = getKstTodayYmd();
    const isRaceDay = rcDate === todayKst;
    const targetRaces = races.filter((r) => r.rcDate === rcDate);
    const existingLock = store.raceDayLocks[rcDate];
    const existingForDate = getDateEntries(store.popularityMap, rcDate);
    const existingCount = Object.keys(existingForDate).length;
    const existingComplete = isPopularityCompleteForDate(
      existingForDate,
      targetRaces.length || undefined
    );

    // On race day (or past race days already frozen with full 검빛전문위원 + 통합인기도), never re-fetch unless forced.
    if (!force && existingLock && existingCount > 0 && existingComplete) {
      const mergedDateUpdatedAt = {
        ...store.dateUpdatedAt,
        [rcDate]: existingLock.lockedAtMs,
      };
      return {
        rcDate,
        todayKst,
        isRaceDay,
        locked: true,
        lockedAtMs: existingLock.lockedAtMs,
        updatedAtMs: existingLock.lockedAtMs,
        fetchedFresh: false,
        raceCount: existingCount,
        popularityMap: store.popularityMap,
        raceDayLocks: store.raceDayLocks,
        dateUpdatedAt: mergedDateUpdatedAt,
      };
    }

    // Fetch fresh from gumvit.com
    const freshForDate = targetRaces.length ? await fetchGumvitDateRaces(targetRaces) : {};
    const fetchedCount = Object.keys(freshForDate).length;
    const nowMs = Date.now();

    const nextMap: PopularityMap = { ...store.popularityMap };
    if (fetchedCount > 0) {
      for (const [k, freshPop] of Object.entries(freshForDate)) {
        const prevPop = nextMap[k];
        if (!prevPop || freshPop.voterCount >= prevPop.voterCount) {
          nextMap[k] = freshPop;
        }
      }
    }

    const resolvedForDate = getDateEntries(nextMap, rcDate);
    const resolvedCount = Object.keys(resolvedForDate).length;
    const resolvedComplete = isPopularityCompleteForDate(
      resolvedForDate,
      targetRaces.length || undefined
    );

    const nextLocks: Record<string, RaceDayLockInfo> = { ...store.raceDayLocks };
    const nextDateUpdatedAt: Record<string, number> = { ...store.dateUpdatedAt };
    if (fetchedCount > 0) {
      nextDateUpdatedAt[rcDate] = nowMs;
    }
    if (isRaceDay && resolvedComplete) {
      nextLocks[rcDate] = {
        lockedAtMs: nowMs,
        raceCount: resolvedCount,
      };
    } else if (nextLocks[rcDate] && !resolvedComplete) {
      delete nextLocks[rcDate];
    }

    const sanitizedMap = sanitizeMapEntries(nextMap);
    const sanitizedLocks = sanitizeLocks(nextLocks);
    const sanitizedDateUpdatedAt = sanitizeDateUpdatedAt(nextDateUpdatedAt);
    await writeStore({
      updatedAtMs: nowMs,
      raceDayLocks: sanitizedLocks,
      dateUpdatedAt: sanitizedDateUpdatedAt,
      popularityMap: sanitizedMap,
    });

    const dateTs =
      sanitizedLocks[rcDate]?.lockedAtMs ??
      sanitizedDateUpdatedAt[rcDate] ??
      (resolvedCount > 0 && store.updatedAtMs > 0 ? store.updatedAtMs : null);

    return {
      rcDate,
      todayKst,
      isRaceDay,
      locked: Boolean(sanitizedLocks[rcDate]),
      lockedAtMs: sanitizedLocks[rcDate]?.lockedAtMs ?? null,
      updatedAtMs: dateTs,
      fetchedFresh: fetchedCount > 0,
      raceCount: resolvedCount || existingCount,
      popularityMap: sanitizedMap,
      raceDayLocks: sanitizedLocks,
      dateUpdatedAt: sanitizedDateUpdatedAt,
    };
  })();

  inFlightByDate.set(flightKey, task);
  try {
    return await task;
  } finally {
    inFlightByDate.delete(flightKey);
  }
}

export async function restoreRaceDayLockIfMissing(
  rcDate: string,
  lockedAtMs: number,
  rawMap: unknown
): Promise<GumvitPopularityResponse> {
  const store = await readStore();
  const todayKst = getKstTodayYmd();
  const isRaceDay = rcDate === todayKst;
  const existingLock = store.raceDayLocks[rcDate];
  const existingForDate = getDateEntries(store.popularityMap, rcDate);
  const existingComplete = isPopularityCompleteForDate(existingForDate);

  if (existingLock && Object.keys(existingForDate).length > 0 && existingComplete) {
    const mergedDateUpdatedAt = {
      ...store.dateUpdatedAt,
      [rcDate]: existingLock.lockedAtMs,
    };
    return {
      rcDate,
      todayKst,
      isRaceDay,
      locked: true,
      lockedAtMs: existingLock.lockedAtMs,
      updatedAtMs: existingLock.lockedAtMs,
      fetchedFresh: false,
      raceCount: Object.keys(existingForDate).length,
      popularityMap: store.popularityMap,
      raceDayLocks: store.raceDayLocks,
      dateUpdatedAt: mergedDateUpdatedAt,
    };
  }

  const incomingClean = getDateEntries(sanitizeMapEntries(rawMap), rcDate);
  const incomingCount = Object.keys(incomingClean).length;
  const incomingComplete = isPopularityCompleteForDate(incomingClean);
  if (incomingCount > 0 && rcDate <= todayKst && incomingComplete) {
    const mergedMap: PopularityMap = { ...store.popularityMap };
    for (const [k, v] of Object.entries(incomingClean)) {
      const prev = mergedMap[k];
      if (!prev || v.voterCount >= prev.voterCount) {
        mergedMap[k] = v;
      }
    }
    const nextMap = sanitizeMapEntries(mergedMap);
    const safeLockedAt =
      Number.isFinite(lockedAtMs) && lockedAtMs > 0 ? lockedAtMs : Date.now();
    const nextLocks = sanitizeLocks({
      ...store.raceDayLocks,
      [rcDate]: { lockedAtMs: safeLockedAt, raceCount: incomingCount },
    });
    const nextDateUpdatedAt = sanitizeDateUpdatedAt({
      ...store.dateUpdatedAt,
      [rcDate]: safeLockedAt,
    });
    await writeStore({
      updatedAtMs: Date.now(),
      raceDayLocks: nextLocks,
      dateUpdatedAt: nextDateUpdatedAt,
      popularityMap: nextMap,
    });
    return {
      rcDate,
      todayKst,
      isRaceDay,
      locked: true,
      lockedAtMs: safeLockedAt,
      updatedAtMs: safeLockedAt,
      fetchedFresh: false,
      raceCount: incomingCount,
      popularityMap: nextMap,
      raceDayLocks: nextLocks,
      dateUpdatedAt: nextDateUpdatedAt,
    };
  }

  // If an incomplete lock existed on disk, clear it so the next fetch can upgrade to full combined popularity.
  let nextLocks = store.raceDayLocks;
  if (existingLock && !existingComplete) {
    const cleaned = { ...store.raceDayLocks };
    delete cleaned[rcDate];
    nextLocks = sanitizeLocks(cleaned);
    await writeStore({
      updatedAtMs: Date.now(),
      raceDayLocks: nextLocks,
      dateUpdatedAt: store.dateUpdatedAt,
      popularityMap: store.popularityMap,
    });
  }

  const fallbackTs =
    nextLocks[rcDate]?.lockedAtMs ??
    store.dateUpdatedAt[rcDate] ??
    (Object.keys(existingForDate).length > 0 && store.updatedAtMs > 0 ? store.updatedAtMs : null);

  return {
    rcDate,
    todayKst,
    isRaceDay,
    locked: Boolean(nextLocks[rcDate]),
    lockedAtMs: nextLocks[rcDate]?.lockedAtMs ?? null,
    updatedAtMs: fallbackTs,
    fetchedFresh: false,
    raceCount: Object.keys(existingForDate).length,
    popularityMap: store.popularityMap,
    raceDayLocks: nextLocks,
    dateUpdatedAt: store.dateUpdatedAt,
  };
}
