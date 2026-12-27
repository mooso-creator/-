import type {
  AvailableDateInfo,
  MedicalIssue,
  MeetCode,
  RaceDetail,
  Runner,
  SchedulePayload,
  ScheduleRace,
} from '../src/types/race.ts';

const KRA_BASE = 'https://race.kra.co.kr';

const MEET_META: Record<MeetCode, { track: 'SEOUL' | 'JEJU' | 'BUSAN' | 'YEONGCHEON'; name: string }> = {
  1: { track: 'SEOUL', name: '서울' },
  2: { track: 'JEJU', name: '제주' },
  3: { track: 'BUSAN', name: '부경' },
  4: { track: 'YEONGCHEON', name: '영천' },
};

interface ChangeInfo {
  scratches: Map<string, string>;
  jockeyChanges: Map<string, { prevJockey: string; nextJockey: string; reason: string }>;
}

interface PastRaceInfo {
  margins: Map<number, number>;
  totalPrizeWon: number;
}

interface PastDateMeetEntry {
  meet: MeetCode;
  rcDate: string;
  dayOfWeek: string;
  raceNumbers: number[];
}

const ALL_MEETS: MeetCode[] = [1, 2, 3, 4];
const meetScheduleCache = new Map<MeetCode, { expiresAt: number; data: ScheduleRace[] }>();
const pastCalendarCache: { expiresAt: number; data: Map<string, PastDateMeetEntry[]> } = {
  expiresAt: 0,
  data: new Map(),
};
const pastDateScheduleCache = new Map<string, { expiresAt: number; data: ScheduleRace[] }>();
const changeInfoCache = new Map<number, { expiresAt: number; data: ChangeInfo }>();
const detailCache = new Map<string, { expiresAt: number; data: RaceDetail }>();
const pastRaceInfoCache = new Map<string, { expiresAt: number; data: PastRaceInfo }>();
const pastRaceInfoInFlight = new Map<string, Promise<PastRaceInfo>>();

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function getTodayKstDateString(): string {
  const kst = new Date(Date.now() + 9 * 3600000);
  return (
    kst.getUTCFullYear() +
    String(kst.getUTCMonth() + 1).padStart(2, '0') +
    String(kst.getUTCDate()).padStart(2, '0')
  );
}

function kstDateTimeToEpochMs(rcDate: string, hhmm: string): number {
  const y = rcDate.slice(0, 4);
  const m = rcDate.slice(4, 6);
  const d = rcDate.slice(6, 8);
  const tm = String(hhmm || '').match(/(\d{1,2}):(\d{2})/);
  const hh = tm ? tm[1].padStart(2, '0') : '11';
  const mm = tm ? tm[2] : '00';
  return Date.parse(`${y}-${m}-${d}T${hh}:${mm}:00+09:00`);
}

async function fetchKraHtml(path: string): Promise<string> {
  if (!path.startsWith('/')) {
    throw new Error('허용되지 않은 KRA 경로입니다.');
  }
  const url = `${KRA_BASE}${path}`;
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; MabeonLab/1.0)',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ko-KR,ko;q=0.9',
      },
    });
    if (!res.ok) {
      throw new Error(`한국마사회 응답 오류 (${res.status})`);
    }
    const buf = await res.arrayBuffer();
    let text = '';
    try {
      text = new TextDecoder('euc-kr').decode(buf);
    } catch {
      text = new TextDecoder('utf-8').decode(buf);
    }
    if (!text.includes('경주') && !text.includes('출전') && !text.includes('마명')) {
      const utf8 = new TextDecoder('utf-8').decode(buf);
      if (utf8.includes('경주') || utf8.includes('출전') || utf8.includes('마명')) {
        text = utf8;
      }
    }
    return text;
  } finally {
    clearTimeout(timeout);
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function stripTags(html: string): string {
  return decodeEntities(String(html || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTableRows(tableHtml: string): string[][] {
  const m = tableHtml.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i);
  const body = m ? m[1] : tableHtml;
  const rows: string[][] = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let trM: RegExpExecArray | null;
  while ((trM = trRe.exec(body)) !== null) {
    const cells: string[] = [];
    const tdRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let tdM: RegExpExecArray | null;
    while ((tdM = tdRe.exec(trM[1])) !== null) {
      cells.push(stripTags(tdM[1]));
    }
    if (cells.length) rows.push(cells);
  }
  return rows;
}

function parseMeetFromLabel(label: string, fallback: MeetCode): MeetCode {
  const s = String(label || '').trim();
  if (s.includes('서울')) return 1;
  if (s.includes('제주')) return 2;
  if (s.includes('부경') || s.includes('부산')) return 3;
  if (s.includes('영천')) return 4;
  return fallback;
}

function parseKoreanMargin(raw: string): number {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s || s === '-' || s.includes('동착')) return 0;
  if (s.includes('대차') || s === '대') return 15;
  if (s.includes('코')) return 0.05;
  if (s.includes('머리')) return 0.15;
  if (s.includes('목')) return 0.25;

  const fracMap: Record<string, number> = {
    '¼': 0.25,
    '½': 0.5,
    '¾': 0.75,
    '⅓': 0.33,
    '⅔': 0.67,
  };
  let total = 0;
  let rest = s;
  for (const [sym, val] of Object.entries(fracMap)) {
    if (rest.includes(sym)) {
      total += val;
      rest = rest.split(sym).join(' ');
    }
  }
  const slashM = rest.match(/(\d+)\s*\/\s*(\d+)/);
  if (slashM) {
    const den = parseInt(slashM[2], 10);
    if (den > 0) total += parseInt(slashM[1], 10) / den;
    rest = rest.replace(slashM[0], ' ');
  }
  const numM = rest.match(/\d+(?:\.\d+)?/);
  if (numM) {
    total += parseFloat(numM[0]);
  }
  return Number.isFinite(total) ? total : 0;
}

function parseTotalPrizeFromDetailHtml(html: string): number {
  const text = stripTags(html);
  const m = text.match(/순위상금\s+((?:[0-9,]+원\s*){1,8})/);
  if (!m) return 0;
  let total = 0;
  for (const pm of m[1].matchAll(/([0-9,]+)원/g)) {
    const v = parseInt(pm[1].replace(/,/g, ''), 10);
    if (Number.isFinite(v) && v > 0) total += v;
  }
  return total;
}

function calcStakesBoost(prizeWon: number): number {
  if (!Number.isFinite(prizeWon) || prizeWon <= 0) return 0;
  const prizeEok = prizeWon / 100_000_000;
  return clamp(0.1 + (prizeEok / 10) * 0.6, 0.1, 0.7);
}

function calcStakesMarginMultiplier(prizeWon: number): number {
  if (!Number.isFinite(prizeWon) || prizeWon <= 0) return 1;
  const prizeEok = prizeWon / 100_000_000;
  return clamp(1.15 + (prizeEok / 10) * 0.85, 1.15, 2.0);
}

async function fetchPastRaceInfo(
  pastMeet: MeetCode,
  pastDate: string,
  pastRcNo: number,
  cutoffDate?: string
): Promise<PastRaceInfo> {
  if (cutoffDate && pastDate >= cutoffDate) {
    return { margins: new Map(), totalPrizeWon: 0 };
  }
  const key = `${pastMeet}-${pastDate}-${pastRcNo}`;
  const cached = pastRaceInfoCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }
  const pending = pastRaceInfoInFlight.get(key);
  if (pending) return pending;

  const promise = (async () => {
    const margins = new Map<number, number>();
    let totalPrizeWon = 0;
    try {
      const html = await fetchKraHtml(
        `/raceScore/ScoretableDetailList.do?meet=${pastMeet}&realRcDate=${pastDate}&realRcNo=${pastRcNo}`
      );
      totalPrizeWon = parseTotalPrizeFromDetailHtml(html);
      const table = extractDivTable(html, 'tableType2');
      if (!table) {
        const emptyData = { margins, totalPrizeWon };
        pastRaceInfoCache.set(key, { expiresAt: Date.now() + 600_000, data: emptyData });
        return emptyData;
      }

      let marginCol = 11;
      const theadM = table.match(/<thead[^>]*>([\s\S]*?)<\/thead>/i);
      if (theadM) {
        const ths = [...theadM[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((m) => stripTags(m[1]));
        const idx = ths.findIndex((h) => h.includes('도착차') || h.includes('착차'));
        if (idx >= 0) marginCol = idx;
      }

      const rows = extractTableRows(table);
      let cumLengths = 0;
      let secondMargin: number | null = null;
      const winners: number[] = [];

      for (const cells of rows) {
        if (cells.length <= marginCol) continue;
        const rank = parseInt(cells[0], 10);
        const gate = parseInt(cells[1], 10);
        if (!Number.isFinite(rank) || rank < 1 || rank > 20 || !Number.isFinite(gate) || gate < 1) {
          continue;
        }
        if (rank === 1) {
          cumLengths = 0;
          winners.push(gate);
        } else {
          cumLengths += parseKoreanMargin(cells[marginCol]);
          if (rank === 2 && secondMargin === null) {
            secondMargin = cumLengths;
          }
          margins.set(gate, Math.min(20, Number(cumLengths.toFixed(2))));
        }
      }

      const winVal = secondMargin !== null ? -Math.min(6, Number(secondMargin.toFixed(2))) : 0;
      for (const wg of winners) {
        margins.set(wg, winVal);
      }

      const info = { margins, totalPrizeWon };
      pastRaceInfoCache.set(key, {
        expiresAt: Date.now() + (margins.size > 0 ? 86_400_000 : 600_000),
        data: info,
      });
      return info;
    } catch {
      const fallback = { margins, totalPrizeWon };
      pastRaceInfoCache.set(key, { expiresAt: Date.now() + 300_000, data: fallback });
      return fallback;
    } finally {
      pastRaceInfoInFlight.delete(key);
    }
  })();

  pastRaceInfoInFlight.set(key, promise);
  return promise;
}

function marginToScore(m: number): number {
  if (m < 0) return clamp(86 + Math.min(-m, 5) * 2.4, 86, 98);
  return clamp(86 - Math.min(m, 6) * 4.5 - Math.max(0, m - 6) * 2.2, 36, 86);
}

function extractDivTable(html: string, cls: string): string | null {
  const re = new RegExp(`<div[^>]*class="[^"]*${cls}[^"]*"[^>]*>([\\s\\S]*?)<\\/table>`, 'i');
  const m = html.match(re);
  return m ? `${m[1]}</table>` : null;
}

function parseNum(v: string | undefined, fb = 0): number {
  const n = parseFloat(String(v || '').replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : fb;
}

function parseRating(v: string | undefined): number | null {
  const raw = String(v || '').trim();
  if (!raw || raw === '-') return null;
  // KRA outputs "27(1)", "33(0)", "28(-1)", "59(10)" where "(...)" is the delta from previous rating
  const beforeParen = raw.split('(')[0].trim();
  const m = beforeParen.match(/^\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Math.round(parseFloat(m[0]));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parsePct(v: string | undefined): number {
  const n = parseFloat(String(v || '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function parseTimeSec(v: string | undefined): number | null {
  const m = String(v || '').match(/(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseFloat(m[2]);
}

const IGNORE_MED_RE =
  /(예방접종|백신|구충|기생충|정치|낭치|발치|마체검사|진단서|건강검진|임상검사|초음파검사|내시경검사|혈액검사|방사선검사|진정|피로회복|수액처치|수액|영양|비타민|물리치료|쇽웨이브|충격파|찰과상|교돌상|피부병|피부염|진드기|모낭염|두드러기|담마진|백선|습진|결막염|포피|구내염|근육통)/i;
const HIGH_MED_RE =
  /(폐출혈|비출혈|EIPH|파행|골절|골편|골막염|골연골|관절염|활막염|건염|건초염|굴건|계인대|인대염|인대좌상|인대손상|탈구|염좌|제엽염|주상골|구절염|비절염|완관절|후두개|후두편마비|성대|연구개|폐렴|기관지염|기관염|흉막염|호흡곤란|천명|부정맥|심방세동|심잡음|산통|복통|장염전|위궤양|횡문근|근색소|열사병|운동실조|마비|수술|거세술|절제술|관절경|술후처치)/i;
const MOD_MED_RE =
  /(요배통|근염|부종|답창|제저좌상|열제|제관염|제차부란|감기|인플루엔자|인푸렌자|선역|발열|고열|비염|인두염|기침|각막궤양|타박상|열창|봉합|출혈)/i;

function yyyymmddToUtcMs(ymd: string): number {
  return Date.UTC(
    parseInt(ymd.slice(0, 4), 10),
    parseInt(ymd.slice(4, 6), 10) - 1,
    parseInt(ymd.slice(6, 8), 10)
  );
}

/**
 * Returns the Monday (YYYYMMDD) of the race week containing `ymd`.
 * Used to exclude all races from the target race's week AND the current week
 * so finished results from this week never leak into predictions.
 */
export function getRaceWeekStartDate(ymd: string): string {
  const ms = yyyymmddToUtcMs(ymd);
  const d = new Date(ms);
  const dow = d.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const diffToMonday = dow === 0 ? 6 : dow - 1;
  const mon = new Date(ms - diffToMonday * 86400000);
  return (
    String(mon.getUTCFullYear()) +
    String(mon.getUTCMonth() + 1).padStart(2, '0') +
    String(mon.getUTCDate()).padStart(2, '0')
  );
}

function classifyMedicalRecord(
  dateSlash: string,
  diagnosisRaw: string,
  rcDateUtcMs: number
): MedicalIssue | null {
  const dm = dateSlash.match(/(\d{4})[./-](\d{2})[./-](\d{2})/);
  if (!dm) return null;
  const recMs = Date.UTC(parseInt(dm[1], 10), parseInt(dm[2], 10) - 1, parseInt(dm[3], 10));
  const daysAgo = Math.round((rcDateUtcMs - recMs) / 86400000);
  // Strictly last 2 months (1..60 days prior to rcDate)
  if (daysAgo < 1 || daysAgo > 60) return null;

  const diagnosis = diagnosisRaw.replace(/\s+/g, ' ').trim();
  if (!diagnosis) return null;
  if (IGNORE_MED_RE.test(diagnosis)) return null;

  if (HIGH_MED_RE.test(diagnosis)) {
    const penalty = daysAgo <= 14 ? 7.8 : daysAgo <= 30 ? 5.4 : 3.0;
    return { date: `${dm[1]}/${dm[2]}/${dm[3]}`, diagnosis, severity: 'HIGH', daysAgo, penalty };
  }
  if (MOD_MED_RE.test(diagnosis)) {
    const penalty = daysAgo <= 14 ? 4.2 : daysAgo <= 30 ? 2.6 : 1.4;
    return { date: `${dm[1]}/${dm[2]}/${dm[3]}`, diagnosis, severity: 'MODERATE', daysAgo, penalty };
  }
  return null;
}

function parseMedicalMap(
  medHtml: string,
  rcDate: string
): Map<number, { flags: MedicalIssue[]; penalty: number }> {
  const result = new Map<number, { flags: MedicalIssue[]; penalty: number }>();
  const tbl = extractDivTable(medHtml, 'tableType2');
  if (!tbl) return result;
  const rcDateUtcMs = yyyymmddToUtcMs(rcDate);
  const bodyM = tbl.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/i);
  const body = bodyM ? bodyM[1] : tbl;

  for (const trM of body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const tds = [...trM[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => x[1]);
    if (tds.length < 3) continue;
    const gate = parseInt(stripTags(tds[0]), 10);
    if (!Number.isFinite(gate)) continue;

    const seen = new Set<string>();
    const flags: MedicalIssue[] = [];

    const addEntry = (dt: string, diag: string) => {
      const issue = classifyMedicalRecord(dt, diag, rcDateUtcMs);
      if (!issue) return;
      const key = `${issue.date}|${issue.diagnosis}`;
      if (seen.has(key)) return;
      seen.add(key);
      flags.push(issue);
    };

    const diagCell = tds[2] || '';
    let matchedBtn = false;
    for (const aM of diagCell.matchAll(/<a[^>]*class="[^"]*btn_ShowBtn[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)) {
      matchedBtn = true;
      const clean = stripTags(aM[1]).replace(/상세열기/g, '').trim();
      const rm = clean.match(/^(\d{4}[./-]\d{2}[./-]\d{2})\s+(.+)$/);
      if (rm) addEntry(rm[1], rm[2]);
    }
    if (!matchedBtn) {
      const cleaned = stripTags(
        diagCell.replace(/<div[^>]*class="[^"]*newShowDV[^"]*"[\s\S]*?<\/div>/gi, ' ')
      );
      for (const rm of cleaned.matchAll(
        /(\d{4}\/\d{2}\/\d{2})\s+([^0-9]+?)(?=\s+상세열기|\s+\d{4}\/\d{2}\/\d{2}|$)/g
      )) {
        addEntry(rm[1], rm[2]);
      }
    }

    // Also inspect column 4 (폐출혈) if dated within 2 months
    if (tds[3]) {
      const bleedText = stripTags(tds[3]);
      for (const bm of bleedText.matchAll(/(\d{4}[./-]\d{2}[./-]\d{2})/g)) {
        addEntry(bm[1], '폐출혈');
      }
    }

    if (flags.length) {
      flags.sort((a, b) => a.daysAgo - b.daysAgo);
      const sumPen = flags.reduce((s, item) => s + item.penalty, 0);
      result.set(gate, {
        flags,
        penalty: Number(clamp(sumPen, 0, 14.4).toFixed(1)),
      });
    }
  }
  return result;
}

async function fetchMeetSchedule(meet: MeetCode): Promise<ScheduleRace[]> {
  const html = await fetchKraHtml(`/chulmainfo/ChulmaDetailInfoList.do?Act=02&Sub=1&meet=${meet}`);
  const tableMatches = [
    ...html.matchAll(/<div[^>]*class="[^"]*tableType2[^"]*"[^>]*>([\s\S]*?)<\/table>/gi),
  ].map((m) => `${m[1]}</table>`);
  const scanTarget = tableMatches.length ? tableMatches.join('\n') : html;

  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  const list: ScheduleRace[] = [];
  let trM: RegExpExecArray | null;
  while ((trM = trRe.exec(scanTarget)) !== null) {
    const trHtml = trM[1];
    const cm = trHtml.match(
      /goChulmapyo\(\s*["'](\d+)["']\s*,\s*["'](\d{8})["']\s*,\s*["'](\d+)["']\s*\)/
    );
    if (!cm) continue;
    const parsedMeet = parseInt(cm[1], 10);
    const rowMeet: MeetCode = ([1, 2, 3, 4].includes(parsedMeet) ? parsedMeet : meet) as MeetCode;
    const meta = MEET_META[rowMeet];
    const rcDate = cm[2];
    const rcNo = parseInt(cm[3], 10);
    const cells: string[] = [];
    const tdRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
    let tdM: RegExpExecArray | null;
    while ((tdM = tdRe.exec(trHtml)) !== null) cells.push(stripTags(tdM[1]));
    const dowM = (cells[1] || '').match(/\(([^)]+)\)/);
    const dayOfWeek = dowM ? dowM[1].trim() : '';
    const grade = cells[3] || '';
    const distance = parseInt((cells[4] || '1200').replace(/[^0-9]/g, ''), 10) || 1200;
    const runnerCount = parseInt((cells[6] || cells[5] || '0').replace(/[^0-9]/g, ''), 10) || 0;
    const raceTitle = cells[7] || '일반';
    const startTimeText = (cells[8] || '').match(/\d{1,2}:\d{2}/)?.[0] || '11:00';
    list.push({
      id: `${rowMeet}-${rcDate}-${rcNo}`,
      meet: rowMeet,
      rcDate,
      dayOfWeek,
      track: meta.track,
      trackName: meta.name,
      raceNumber: rcNo,
      title: `${meta.name} ${rcNo}경주 ${raceTitle}`,
      grade,
      distance,
      runnerCount,
      startTimeText,
      startTimeMs: kstDateTimeToEpochMs(rcDate, startTimeText),
    });
  }
  return list;
}

async function fetchMeetScheduleWithRetry(meet: MeetCode, maxAttempts = 2): Promise<ScheduleRace[]> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const list = await fetchMeetSchedule(meet);
      if (list.length > 0) return list;
    } catch {
      // Retry on transient KRA error/timeout
    }
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 450));
    }
  }
  return [];
}

async function getRegionSchedule(
  meet: MeetCode,
  force: boolean
): Promise<{ meet: MeetCode; data: ScheduleRace[]; fromCache: boolean }> {
  const cached = meetScheduleCache.get(meet);
  if (!force && cached && cached.expiresAt > Date.now() && cached.data.length > 0) {
    return { meet, data: cached.data, fromCache: true };
  }
  const data = await fetchMeetScheduleWithRetry(meet, 2);
  if (data.length > 0) {
    meetScheduleCache.set(meet, { expiresAt: Date.now() + 60000, data });
  } else {
    meetScheduleCache.delete(meet);
  }
  return { meet, data, fromCache: false };
}

async function fetchChangeInfo(meet: MeetCode, force: boolean): Promise<ChangeInfo> {
  const cached = changeInfoCache.get(meet);
  if (!force && cached && cached.expiresAt > Date.now()) return cached.data;
  const info: ChangeInfo = { scratches: new Map(), jockeyChanges: new Map() };
  try {
    const html = await fetchKraHtml(
      `/thisweekrace/ThisWeekChulmapyoChange.do?Act=02&Sub=7&meet=${meet}`
    );
    const matches = html.matchAll(/<table[^>]*class="[^"]*tableType2[^"]*"[^>]*>[\s\S]*?<\/table>/gi);
    for (const m of matches) {
      const tbl = m[0];
      const rows = extractTableRows(tbl);
      if (tbl.includes('말취소내용')) {
        for (const c of rows) {
          if (c.length < 7) continue;
          const dn = c[1].replace(/[^0-9]/g, '');
          const rNo = parseInt(c[2], 10);
          const gNo = parseInt(c[3], 10);
          if (dn.length === 8 && Number.isFinite(rNo) && Number.isFinite(gNo)) {
            info.scratches.set(`${dn}-${rNo}-${gNo}`, c[7] || '출전취소');
          }
        }
      } else if (tbl.includes('기수변경내용')) {
        for (const c of rows) {
          if (c.length < 7) continue;
          const dn = c[1].replace(/[^0-9]/g, '');
          const rNo = parseInt(c[2], 10);
          const gNo = parseInt(c[3], 10);
          if (dn.length === 8 && Number.isFinite(rNo) && Number.isFinite(gNo)) {
            info.jockeyChanges.set(`${dn}-${rNo}-${gNo}`, {
              prevJockey: c[5] || '',
              nextJockey: c[6] || '',
              reason: c[8] || '기수변경',
            });
          }
        }
      }
    }
  } catch {
    // Non-fatal: continue without change info
  }
  changeInfoCache.set(meet, { expiresAt: Date.now() + 60000, data: info });
  return info;
}

function getKoreanDayOfWeek(rcDate: string): string {
  const ms = Date.parse(`${rcDate.slice(0, 4)}-${rcDate.slice(4, 6)}-${rcDate.slice(6, 8)}T12:00:00+09:00`);
  if (!Number.isFinite(ms)) return '';
  const days = ['일', '월', '화', '수', '목', '금', '토'];
  return days[new Date(ms + 9 * 3600000).getUTCDay()] || '';
}

async function fetchPastMeetCalendar(
  meet: MeetCode,
  pageIndex = 1
): Promise<PastDateMeetEntry[]> {
  const pageSuffix = pageIndex > 1 ? `&pageIndex=${pageIndex}` : '';
  const html = await fetchKraHtml(
    `/raceScore/ScoretableScoreList.do?Act=04&Sub=1&meet=${meet}${pageSuffix}`
  );
  const tbl = extractDivTable(html, 'tableType2');
  if (!tbl) return [];

  const entries = new Map<string, PastDateMeetEntry>();
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let trM: RegExpExecArray | null;
  while ((trM = trRe.exec(tbl)) !== null) {
    const trHtml = trM[1];
    const dailyM = trHtml.match(/ScoreDailyPopup\(\s*['"](\d+)['"]\s*,\s*['"](\d{8})['"]\s*\)/);
    let rowMeet: MeetCode = meet;
    let rcDate = '';
    if (dailyM) {
      const pm = parseInt(dailyM[1], 10);
      if ([1, 2, 3, 4].includes(pm)) rowMeet = pm as MeetCode;
      rcDate = dailyM[2];
    } else {
      const dm = trHtml.match(/(\d{4})\/(\d{2})\/(\d{2})/);
      if (!dm) continue;
      rcDate = `${dm[1]}${dm[2]}${dm[3]}`;
    }
    if (rcDate.length !== 8) continue;

    const raceNums = new Set<number>();
    for (const sm of trHtml.matchAll(
      /ScoreDetailPopup\(\s*['"](\d+)['"]\s*,\s*['"](\d{8})['"]\s*,\s*['"](\d+)['"]\s*\)/g
    )) {
      const pm = parseInt(sm[1], 10);
      if ([1, 2, 3, 4].includes(pm)) rowMeet = pm as MeetCode;
      const rn = parseInt(sm[3], 10);
      if (Number.isFinite(rn) && rn >= 1 && rn <= 30) raceNums.add(rn);
    }

    if (!raceNums.size) {
      const tds = [...trHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => stripTags(x[1]));
      if (tds[3]) {
        for (const nm of tds[3].matchAll(/\b(\d{1,2})\b/g)) {
          const rn = parseInt(nm[1], 10);
          if (rn >= 1 && rn <= 25) raceNums.add(rn);
        }
      }
    }
    if (!raceNums.size) continue;

    const dowM = stripTags(trHtml).match(/\(\s*([일월화수목금토])\s*\)/);
    const dayOfWeek = dowM ? dowM[1] : getKoreanDayOfWeek(rcDate);
    const key = `${rowMeet}-${rcDate}`;
    const existing = entries.get(key);
    if (existing) {
      for (const rn of raceNums) {
        if (!existing.raceNumbers.includes(rn)) existing.raceNumbers.push(rn);
      }
      existing.raceNumbers.sort((a, b) => a - b);
    } else {
      entries.set(key, {
        meet: rowMeet,
        rcDate,
        dayOfWeek,
        raceNumbers: [...raceNums].sort((a, b) => a - b),
      });
    }
  }
  return [...entries.values()];
}

async function getPastCalendar(force = false): Promise<Map<string, PastDateMeetEntry[]>> {
  if (!force && pastCalendarCache.expiresAt > Date.now() && pastCalendarCache.data.size > 0) {
    return pastCalendarCache.data;
  }
  // meet=1 (서울), meet=2 (제주), meet=3 (부경+영천 통합 목록)
  const lists = await Promise.all(
    ([1, 2, 3] as MeetCode[]).map((m) => fetchPastMeetCalendar(m, 1).catch(() => [] as PastDateMeetEntry[]))
  );
  const byDate = new Map<string, PastDateMeetEntry[]>();
  const seen = new Set<string>();
  for (const list of lists) {
    for (const entry of list) {
      const key = `${entry.meet}-${entry.rcDate}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const arr = byDate.get(entry.rcDate);
      if (arr) arr.push(entry);
      else byDate.set(entry.rcDate, [entry]);
    }
  }
  for (const arr of byDate.values()) {
    arr.sort((a, b) => a.meet - b.meet);
  }
  if (byDate.size > 0) {
    pastCalendarCache.data = byDate;
    pastCalendarCache.expiresAt = Date.now() + 900_000; // 15 minutes
  }
  return pastCalendarCache.data;
}

async function fetchSinglePastRaceMeta(
  meet: MeetCode,
  rcDate: string,
  rcNo: number,
  dayOfWeek: string,
  allowYeongnamFallback = true
): Promise<ScheduleRace | null> {
  try {
    const q = `Act=02&Sub=1&meet=${meet}&rcDate=${rcDate}&rcNo=${rcNo}`;
    const html = await fetchKraHtml(`/chulmainfo/chulmaDetailInfoChulmapyo.do?${q}`);
    const mainTable = extractDivTable(html, 'tableType2');
    const mainRows = mainTable ? extractTableRows(mainTable) : [];
    const runnerCount = mainRows.filter((c) => Number.isFinite(parseInt(c[0], 10)) && c.length >= 10).length;
    if (runnerCount === 0 && allowYeongnamFallback && (meet === 3 || meet === 4)) {
      return fetchSinglePastRaceMeta(meet === 3 ? 4 : 3, rcDate, rcNo, dayOfWeek, false);
    }
    const metaRows = extractTableRows(extractDivTable(html, 'tableType1') || '');
    const startTimeText =
      metaRows[0]?.[metaRows[0].length - 1]?.match(/\d{1,2}:\d{2}/)?.[0] ||
      `${String(10 + Math.floor((rcNo - 1) * 0.65)).padStart(2, '0')}:${rcNo % 2 ? '35' : '05'}`;
    const gd = metaRows[1]?.[0] || '';
    const grade =
      gd.match(/(국\d등급|혼\d등급|제\d등급|\d등급|OPEN)/i)?.[1] || gd.split(' ')[0] || '일반';
    const distance = parseInt(gd.match(/(\d{3,4})\s*M/i)?.[1] || '1200', 10);
    const raceName = metaRows[1]?.[1] || '일반';
    const meta = MEET_META[meet];
    return {
      id: `${meet}-${rcDate}-${rcNo}`,
      meet,
      rcDate,
      dayOfWeek: dayOfWeek || getKoreanDayOfWeek(rcDate),
      track: meta.track,
      trackName: meta.name,
      raceNumber: rcNo,
      title: `${meta.name} ${rcNo}경주 ${raceName}`,
      grade,
      distance,
      runnerCount,
      startTimeText,
      startTimeMs: kstDateTimeToEpochMs(rcDate, startTimeText),
    };
  } catch {
    const meta = MEET_META[meet];
    const fallbackTime = `${String(10 + Math.floor((rcNo - 1) * 0.65)).padStart(2, '0')}:${rcNo % 2 ? '35' : '05'}`;
    return {
      id: `${meet}-${rcDate}-${rcNo}`,
      meet,
      rcDate,
      dayOfWeek: dayOfWeek || getKoreanDayOfWeek(rcDate),
      track: meta.track,
      trackName: meta.name,
      raceNumber: rcNo,
      title: `${meta.name} ${rcNo}경주`,
      grade: '일반',
      distance: 1200,
      runnerCount: 0,
      startTimeText: fallbackTime,
      startTimeMs: kstDateTimeToEpochMs(rcDate, fallbackTime),
    };
  }
}

async function fetchPastDateSchedule(
  rcDate: string,
  entries: PastDateMeetEntry[]
): Promise<ScheduleRace[]> {
  const cached = pastDateScheduleCache.get(rcDate);
  if (cached && cached.expiresAt > Date.now() && cached.data.length > 0) {
    return cached.data;
  }

  const tasks: Array<{ meet: MeetCode; rcNo: number; dayOfWeek: string }> = [];
  for (const entry of entries) {
    for (const rcNo of entry.raceNumbers) {
      tasks.push({ meet: entry.meet, rcNo, dayOfWeek: entry.dayOfWeek });
    }
  }

  const results: ScheduleRace[] = [];
  const batchSize = 10;
  for (let i = 0; i < tasks.length; i += batchSize) {
    const chunk = tasks.slice(i, i + batchSize);
    const settled = await Promise.all(
      chunk.map((t) => fetchSinglePastRaceMeta(t.meet, rcDate, t.rcNo, t.dayOfWeek))
    );
    for (const r of settled) {
      if (r) results.push(r);
    }
  }

  results.sort(
    (x, yItem) =>
      x.startTimeMs - yItem.startTimeMs || x.meet - yItem.meet || x.raceNumber - yItem.raceNumber
  );

  if (results.length > 0) {
    pastDateScheduleCache.set(rcDate, {
      expiresAt: Date.now() + 21_600_000, // 6 hours (historical schedule is immutable)
      data: results,
    });
  }
  return results;
}

export async function getKraSchedule(date?: string, force = false): Promise<SchedulePayload> {
  // Always inspect all 4 regional meets independently (1: 서울, 2: 제주, 3: 부경, 4: 영천)
  // and fetch recent past race dates in parallel
  const [regionResults, pastCalendar] = await Promise.all([
    Promise.all(ALL_MEETS.map((meet) => getRegionSchedule(meet, force))),
    getPastCalendar(false).catch(() => new Map<string, PastDateMeetEntry[]>()),
  ]);

  // Verify regional completeness per discovered date (e.g. Seoul on Sat/Sun, Jeju on Fri/Sat, Busan/Yeongcheon on Fri/Sun)
  const dateDayMap = new Map<string, string>();
  const dateMeetsMap = new Map<string, Set<MeetCode>>();
  for (const res of regionResults) {
    for (const r of res.data) {
      if (r.dayOfWeek && !dateDayMap.has(r.rcDate)) dateDayMap.set(r.rcDate, r.dayOfWeek);
      let s = dateMeetsMap.get(r.rcDate);
      if (!s) {
        s = new Set<MeetCode>();
        dateMeetsMap.set(r.rcDate, s);
      }
      s.add(r.meet);
    }
  }

  const meetsToRecheck = new Set<MeetCode>();
  for (const [rcDate, dow] of dateDayMap.entries()) {
    const present = dateMeetsMap.get(rcDate) || new Set<MeetCode>();
    if ((dow === '토' || dow === '일') && !present.has(1)) meetsToRecheck.add(1);
    if ((dow === '금' || dow === '토') && !present.has(2)) meetsToRecheck.add(2);
    if ((dow === '금' || dow === '일') && !present.has(3) && !present.has(4)) {
      meetsToRecheck.add(3);
      meetsToRecheck.add(4);
    }
  }

  // Force recheck any region that was served from cache yet missing an expected day
  const recheckList = [...meetsToRecheck].filter((m) => {
    const entry = regionResults.find((r) => r.meet === m);
    return entry ? entry.fromCache : true;
  });

  if (recheckList.length > 0) {
    const refreshed = await Promise.all(recheckList.map((m) => getRegionSchedule(m, true)));
    for (const ref of refreshed) {
      const idx = regionResults.findIndex((r) => r.meet === ref.meet);
      if (idx >= 0 && ref.data.length > 0) {
        regionResults[idx] = ref;
      }
    }
  }

  const deduped = new Map<string, ScheduleRace>();
  for (const res of regionResults) {
    for (const race of res.data) {
      if (!deduped.has(race.id)) {
        deduped.set(race.id, race);
      }
    }
  }

  const all = [...deduped.values()].sort(
    (x, yItem) =>
      x.startTimeMs - yItem.startTimeMs || x.meet - yItem.meet || x.raceNumber - yItem.raceNumber
  );

  if (!all.length && pastCalendar.size === 0) {
    throw new Error('한국마사회 출마표를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
  }

  const byDate = new Map<string, ScheduleRace[]>();
  for (const r of all) {
    const existing = byDate.get(r.rcDate);
    if (existing) existing.push(r);
    else byDate.set(r.rcDate, [r]);
  }

  const currentAvailableDates: AvailableDateInfo[] = [...byDate.entries()]
    .sort((x, y) => x[0].localeCompare(y[0]))
    .map(([dt, list]) => ({
      date: dt,
      label: `${dt.slice(0, 4)}/${dt.slice(4, 6)}/${dt.slice(6, 8)}${list[0]?.dayOfWeek ? ` (${list[0].dayOfWeek})` : ''}`,
      dayOfWeek: list[0]?.dayOfWeek || '',
      tracks: [...new Set(list.map((r) => r.trackName))],
      raceCount: list.length,
      isPast: false,
    }));

  const pastAvailableDates: AvailableDateInfo[] = [...pastCalendar.entries()]
    .filter(([dt]) => !byDate.has(dt))
    .sort((x, y) => y[0].localeCompare(x[0]))
    .map(([dt, entries]) => {
      const dow = entries[0]?.dayOfWeek || getKoreanDayOfWeek(dt);
      const tracks = [...new Set(entries.map((e) => MEET_META[e.meet].name))];
      const raceCount = entries.reduce((sum, e) => sum + e.raceNumbers.length, 0);
      return {
        date: dt,
        label: `${dt.slice(0, 4)}/${dt.slice(4, 6)}/${dt.slice(6, 8)}${dow ? ` (${dow})` : ''}`,
        dayOfWeek: dow,
        tracks,
        raceCount,
        isPast: true,
      };
    });

  const availableDates: AvailableDateInfo[] = [...currentAvailableDates, ...pastAvailableDates];

  const todayKst = getTodayKstDateString();
  let selectedDate = '';
  let races: ScheduleRace[] = [];
  let isPastSelected = false;

  if (date && byDate.has(date)) {
    selectedDate = date;
    races = byDate.get(date) || [];
  } else if (date && pastCalendar.has(date)) {
    selectedDate = date;
    isPastSelected = true;
    races = await fetchPastDateSchedule(date, pastCalendar.get(date)!);
  } else {
    if (byDate.has(todayKst)) {
      selectedDate = todayKst;
      races = byDate.get(todayKst) || [];
    } else if (currentAvailableDates.length > 0) {
      const up = currentAvailableDates.find((d) => d.date >= todayKst);
      selectedDate = up?.date || currentAvailableDates[currentAvailableDates.length - 1]?.date || todayKst;
      races = byDate.get(selectedDate) || [];
    } else if (pastAvailableDates.length > 0) {
      selectedDate = pastAvailableDates[0].date;
      isPastSelected = true;
      races = await fetchPastDateSchedule(selectedDate, pastCalendar.get(selectedDate)!);
    } else {
      selectedDate = todayKst;
    }
  }

  return {
    selectedDate,
    todayKst,
    isTodayLive: selectedDate === todayKst,
    availableDates,
    races,
    fetchedAtMs: Date.now(),
    source: isPastSelected
      ? '한국마사회 공식 출마표 (지난경마일)'
      : '한국마사회 공식 출마표 (실시간 연동)',
  };
}

export async function getKraRaceDetail(
  meet: MeetCode,
  rcDate: string,
  rcNo: number,
  force = false,
  allowYeongnamFallback = true
): Promise<RaceDetail> {
  const cacheKey = `${meet}-${rcDate}-${rcNo}`;
  const cached = detailCache.get(cacheKey);
  if (!force && cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const q = `Act=02&Sub=1&meet=${meet}&rcDate=${rcDate}&rcNo=${rcNo}`;
  const sourceUrl = `${KRA_BASE}/chulmainfo/chulmaDetailInfoChulmapyo.do?${q}`;
  const currentWeekStartForChange = getRaceWeekStartDate(getTodayKstDateString());
  const isHistoricalWeek = rcDate < currentWeekStartForChange;
  const emptyChangeInfo: ChangeInfo = { scratches: new Map(), jockeyChanges: new Map() };

  const [chulmaHtml, s10Html, medHtml, changeInfo] = await Promise.all([
    fetchKraHtml(`/chulmainfo/chulmaDetailInfoChulmapyo.do?${q}`),
    fetchKraHtml(`/chulmainfo/chulmaDetailInfo10Score.do?${q}`).catch(() => ''),
    fetchKraHtml(`/chulmainfo/chulmaDetailInfoAccessoryState.do?${q}`).catch(() => ''),
    isHistoricalWeek ? Promise.resolve(emptyChangeInfo) : fetchChangeInfo(meet, force),
  ]);

  const metaRows = extractTableRows(extractDivTable(chulmaHtml, 'tableType1') || '');
  const startTimeText =
    metaRows[0]?.[metaRows[0].length - 1]?.match(/\d{1,2}:\d{2}/)?.[0] || '11:00';
  const startTimeMs = kstDateTimeToEpochMs(rcDate, startTimeText);
  const gd = metaRows[1]?.[0] || '';
  const grade =
    gd.match(/(국\d등급|혼\d등급|제\d등급|\d등급|OPEN)/i)?.[1] || gd.split(' ')[0] || '일반';
  const distance = parseInt(gd.match(/(\d{3,4})\s*M/i)?.[1] || '1200', 10);
  const raceName = metaRows[1]?.[1] || '일반';

  const mainTable = extractDivTable(chulmaHtml, 'tableType2');
  if (!mainTable) {
    if (allowYeongnamFallback && (meet === 3 || meet === 4)) {
      return getKraRaceDetail(meet === 3 ? 4 : 3, rcDate, rcNo, force, false);
    }
    throw new Error('출마표 테이블을 찾을 수 없습니다.');
  }
  const mainRows = extractTableRows(mainTable);
  const hasValidRunner = mainRows.some((c) => Number.isFinite(parseInt(c[0], 10)) && c.length >= 10);
  if (!hasValidRunner && allowYeongnamFallback && (meet === 3 || meet === 4)) {
    return getKraRaceDetail(meet === 3 ? 4 : 3, rcDate, rcNo, force, false);
  }

  // Strictly pre-race-week cutoff: NEVER include any race from this week or rcDate's week (or later), NEVER fetch official results
  const oneYearAgoDate = `${parseInt(rcDate.slice(0, 4), 10) - 1}${rcDate.slice(4)}`;
  const rcWeekStart = getRaceWeekStartDate(rcDate);
  const currentWeekStart = getRaceWeekStartDate(getTodayKstDateString());
  const resultCutoffDate = rcWeekStart < currentWeekStart ? rcWeekStart : currentWeekStart;
  const jockeyByGate = new Map<number, string>();
  for (const c of mainRows) {
    const g = parseInt(c[0], 10);
    if (Number.isFinite(g) && c.length >= 10) {
      jockeyByGate.set(g, (c[8] || '').trim());
    }
  }

  interface PastStartRef {
    startIdx: number;
    pastMeet: MeetCode;
    pastDate: string;
    pastRcNo: number;
    pastGate: number;
    isStakes: boolean;
  }

  interface PreRaceHorseStats {
    fin: number[];
    fsz: number[];
    recentStarts: PastStartRef[];
    avgS1f: number | null;
    yearRecord: string;
    yearWinRate: number;
    yearPlaceRate: number;
    yearShowRate: number;
    careerPlaceRate: number;
    distRecord: string;
    distPlaceRate: number;
    distShowRate: number;
    bestSec: number | null;
    bestText: string;
    relRate: number;
  }

  const s10Map = new Map<number, PreRaceHorseStats>();
  const blocks = s10Html.split(/<div[^>]*class="[^"]*tableType2[^"]*"[^>]*>/i).slice(1);
  for (const b of blocks) {
    const gm = b.match(/\[말\][\s\S]*?(\d+)\s*번/);
    if (!gm) continue;
    const g = parseInt(gm[1], 10);
    const currentJockey = jockeyByGate.get(g) || '';
    const rows = extractTableRows(b.slice(0, b.indexOf('</table>') + 8));

    const fin: number[] = [];
    const fsz: number[] = [];
    const recentStarts: PastStartRef[] = [];
    const s1fs: number[] = [];

    let allStarts = 0;
    let allTop2 = 0;
    let yrStarts = 0;
    let yrWins = 0;
    let yrPlaces = 0;
    let yrShows = 0;

    let dStarts = 0;
    let dWins = 0;
    let dPlaces = 0;
    let dShows = 0;
    let bestSec: number | null = null;
    let bestText = '-';

    let relStarts = 0;
    let relTop2 = 0;

    for (const c of rows) {
      if (c.length < 16 || !/^\d+$/.test(c[0])) continue;
      // Parse date strictly and exclude any race from this week, rcDate's week, or on/after rcDate
      const dm = (c[2] || '').match(/(\d{4})\/(\d{2})\/(\d{2})(?:-(\d+)R)?/i);
      if (!dm) continue;
      const rowDate = `${dm[1]}${dm[2]}${dm[3]}`;
      if (rowDate >= resultCutoffDate || rowDate >= rcDate) continue;

      // Exclude 주행심사 (qualifying trials)
      const kind = (c[4] || '').trim();
      if (kind === '주' || kind.includes('주행')) continue;

      // Require valid official finish position (exclude DNF/DQ such as 94/10)
      const rm = (c[9] || '').match(/(\d+)\s*\/\s*(\d+)/);
      if (!rm) continue;
      const pos = parseInt(rm[1], 10);
      const fieldSize = parseInt(rm[2], 10);
      if (!Number.isFinite(pos) || !Number.isFinite(fieldSize) || pos < 1 || fieldSize < 2 || pos > fieldSize) {
        continue;
      }

      const startIdx = fin.length;
      const isStakes = kind === '대' || kind.includes('대상');
      fin.push(pos);
      fsz.push(fieldSize);
      if ((startIdx < 3 || (startIdx < 5 && isStakes)) && dm[4]) {
        const pastRcNo = parseInt(dm[4], 10);
        const pastGate = parseInt(c[3], 10);
        if (Number.isFinite(pastRcNo) && pastRcNo >= 1 && Number.isFinite(pastGate) && pastGate >= 1) {
          recentStarts.push({
            startIdx,
            pastMeet: parseMeetFromLabel(c[1], meet),
            pastDate: rowDate,
            pastRcNo,
            pastGate,
            isStakes,
          });
        }
      }

      const s1Sec = parseTimeSec(c[12]) ?? parseNum(c[12], 0);
      if (s1Sec >= 11 && s1Sec <= 18) s1fs.push(s1Sec);

      allStarts += 1;
      if (pos <= 2) allTop2 += 1;

      if (rowDate >= oneYearAgoDate) {
        yrStarts += 1;
        if (pos === 1) yrWins += 1;
        else if (pos === 2) yrPlaces += 1;
        else if (pos === 3) yrShows += 1;
      }

      const rowDist = parseInt((c[6] || '').replace(/[^0-9]/g, ''), 10);
      if (rowDist === distance) {
        dStarts += 1;
        if (pos === 1) dWins += 1;
        else if (pos === 2) dPlaces += 1;
        else if (pos === 3) dShows += 1;
        const tSec = parseTimeSec(c[15]);
        if (tSec !== null && (bestSec === null || tSec < bestSec)) {
          bestSec = tSec;
          bestText = (c[15] || '').trim() || '-';
        }
      }

      const rowJockey = (c[10] || '').trim();
      if (currentJockey && rowJockey === currentJockey) {
        relStarts += 1;
        if (pos <= 2) relTop2 += 1;
      }
    }

    s10Map.set(g, {
      fin: fin.slice(0, 5),
      fsz: fsz.slice(0, 5),
      recentStarts,
      avgS1f: s1fs.length ? s1fs.reduce((a, bVal) => a + bVal, 0) / s1fs.length : null,
      yearRecord: `${yrStarts}(${yrWins}/${yrPlaces}/${yrShows})`,
      yearWinRate: yrStarts ? Number(((yrWins / yrStarts) * 100).toFixed(1)) : 0,
      yearPlaceRate: yrStarts ? Number((((yrWins + yrPlaces) / yrStarts) * 100).toFixed(1)) : 0,
      yearShowRate: yrStarts ? Number((((yrWins + yrPlaces + yrShows) / yrStarts) * 100).toFixed(1)) : 0,
      careerPlaceRate: allStarts ? Number(((allTop2 / allStarts) * 100).toFixed(1)) : 0,
      distRecord: `${dStarts}(${dWins}/${dPlaces}/${dShows})`,
      distPlaceRate: dStarts ? Number((((dWins + dPlaces) / dStarts) * 100).toFixed(1)) : 0,
      distShowRate: dStarts ? Number((((dWins + dPlaces + dShows) / dStarts) * 100).toFixed(1)) : 0,
      bestSec,
      bestText,
      relRate: relStarts ? Number(((relTop2 / relStarts) * 100).toFixed(1)) : 0,
    });
  }

  // Batch-fetch official pre-race margins (도착차 / 마신차) for unique recent 3 starts (cached 24h)
  const uniquePastRaces = new Map<string, { pastMeet: MeetCode; pastDate: string; pastRcNo: number }>();
  for (const st of s10Map.values()) {
    for (const ref of st.recentStarts) {
      const k = `${ref.pastMeet}-${ref.pastDate}-${ref.pastRcNo}`;
      if (!uniquePastRaces.has(k)) {
        uniquePastRaces.set(k, {
          pastMeet: ref.pastMeet,
          pastDate: ref.pastDate,
          pastRcNo: ref.pastRcNo,
        });
      }
    }
  }
  const pastInfoByRace = new Map<string, PastRaceInfo>();
  const pastRaceEntries = [...uniquePastRaces.entries()];
  const BATCH_SIZE = 8;
  for (let i = 0; i < pastRaceEntries.length; i += BATCH_SIZE) {
    const chunk = pastRaceEntries.slice(i, i + BATCH_SIZE);
    const settled = await Promise.all(
      chunk.map(async ([k, ref]) => ({
        key: k,
        info: await fetchPastRaceInfo(ref.pastMeet, ref.pastDate, ref.pastRcNo, resultCutoffDate),
      }))
    );
    for (const item of settled) {
      pastInfoByRace.set(item.key, item.info);
    }
  }

  const medMap = parseMedicalMap(medHtml, rcDate);

  const bestSecs = [...s10Map.values()]
    .map((d) => d.bestSec)
    .filter((x): x is number => x !== null);
  const avgBestSec = bestSecs.length
    ? bestSecs.reduce((a, b) => a + b, 0) / bestSecs.length
    : null;
  const s1fVals = [...s10Map.values()]
    .map((x) => x.avgS1f)
    .filter((x): x is number => x !== null);
  const medS1f = s1fVals.length
    ? s1fVals.reduce((a, b) => a + b, 0) / s1fVals.length
    : 14.0;

  const vRatings = mainRows
    .map((c) => parseNum(c[5], -1))
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  const medRating = vRatings.length ? vRatings[Math.floor(vRatings.length / 2)] : null;
  const ratSpread =
    vRatings.length >= 2
      ? Math.max((medRating || 50) * 0.08, vRatings[vRatings.length - 1] - vRatings[0])
      : 10;

  const raw: Array<Runner & { _strength: number }> = [];
  for (const c of mainRows) {
    const gate = parseInt(c[0], 10);
    if (!Number.isFinite(gate) || c.length < 10) continue;
    const ratingVal = parseNum(c[5], -1);
    const calcRating = ratingVal > 0 ? ratingVal : null;
    const rating = parseRating(c[5]);
    const weight = parseNum(c[6], 54);
    const trainCount = Math.round(parseNum(c[11], 0));
    const specialNote = c[14] || '';
    const ck = `${rcDate}-${rcNo}-${gate}`;
    const scratchReason = changeInfo.scratches.get(ck);
    const jChg = changeInfo.jockeyChanges.get(ck);
    const scratched = Boolean(scratchReason) || /취소|제외|출주제외|^말$/.test(specialNote.trim());
    const jockeyChanged = Boolean(jChg) || /기수변경/.test(specialNote);

    const s10 = s10Map.get(gate);
    const yearPlaceRate = s10?.yearPlaceRate || 0;
    const yearShowRate = s10?.yearShowRate || 0;
    const careerPlaceRate = s10?.careerPlaceRate || 0;
    const distPlaceRate = s10?.distPlaceRate || 0;
    const relRate = s10?.relRate || 0;

    let normRat = 70;
    if (calcRating !== null && medRating !== null) {
      const z = (calcRating - medRating) / (ratSpread * 0.5 || 1);
      normRat = clamp(72 + clamp(z, -2, 2) * 9, 52, 92);
    }

    let speedIndex = 72;
    if (s10?.bestSec && avgBestSec) {
      speedIndex = Math.round(clamp(76 + (avgBestSec - s10.bestSec) * 8.5, 48, 98));
    } else if (calcRating !== null) {
      speedIndex = Math.round(normRat);
    } else if (yearPlaceRate > 0) {
      speedIndex = Math.round(clamp(66 + yearPlaceRate * 0.4 + careerPlaceRate * 0.25, 58, 92));
    } else if (trainCount > 0) {
      speedIndex = Math.round(clamp(62 + Math.min(trainCount, 24) * 0.65, 60, 82));
    }

    const distanceFit =
      s10 && s10.distRecord && !s10.distRecord.startsWith('0(')
        ? Math.round(clamp(64 + distPlaceRate * 0.55 + (s10.distShowRate || 0) * 0.15, 52, 98))
        : Math.round(clamp(65 + yearPlaceRate * 0.3, 58, 88));

    let runningStyle = '자유';
    if (s10?.avgS1f) {
      const d = s10.avgS1f - medS1f;
      if (d <= -0.25) runningStyle = '선행';
      else if (d <= 0.15) runningStyle = '선입';
      else if (d >= 0.35) runningStyle = '추입';
    }

    const jockeyWinRate = Number(
      clamp(
        relRate > 0
          ? relRate * 0.55 + yearPlaceRate * 0.3 + 10
          : yearPlaceRate * 0.48 + careerPlaceRate * 0.22 + 12,
        8,
        55
      ).toFixed(1)
    );
    const trainerWinRate = Number(
      clamp(
        careerPlaceRate * 0.42 + yearShowRate * 0.2 + Math.min(trainCount, 25) * 0.45 + 8,
        8,
        48
      ).toFixed(1)
    );
    const recentFinishes = s10?.fin || [];
    const recentFieldSizes = s10?.fsz || [];
    const recentMargins: number[] = [];
    const recentStakesPrizes: number[] = recentFinishes.map(() => 0);
    let hasAnyStakes = false;
    if (s10?.recentStarts?.length) {
      for (const ref of s10.recentStarts) {
        const info = pastInfoByRace.get(`${ref.pastMeet}-${ref.pastDate}-${ref.pastRcNo}`);
        if (ref.startIdx < 3) {
          const val = info?.margins.get(ref.pastGate);
          if (val !== undefined && Number.isFinite(val)) {
            recentMargins.push(val);
          }
        }
        if (ref.isStakes && ref.startIdx < recentStakesPrizes.length) {
          recentStakesPrizes[ref.startIdx] =
            info && info.totalPrizeWon > 0 ? info.totalPrizeWon : 200_000_000;
          hasAnyStakes = true;
        }
      }
    }

    let speedWithMargin = speedIndex;
    if (recentMargins.length) {
      const mws = [0.5, 0.32, 0.18];
      let mSum = 0;
      let mWSum = 0;
      let hasStakesMargin = false;
      recentMargins.slice(0, 3).forEach((m, idx) => {
        const w = mws[idx] || 0.15;
        const prizeWon = recentStakesPrizes[idx] || 0;
        const mult = prizeWon > 0 ? calcStakesMarginMultiplier(prizeWon) : 1;
        if (mult > 1) hasStakesMargin = true;
        mSum += marginToScore(m) * mult * w;
        mWSum += w;
      });
      if (mWSum > 0) {
        const mScore = mSum / mWSum;
        const hasBest = Boolean(s10?.bestText && s10.bestText !== '-');
        speedWithMargin = clamp(
          hasBest ? speedIndex * 0.58 + mScore * 0.42 : speedIndex * 0.52 + mScore * 0.48,
          35,
          hasStakesMargin ? 120 : 100
        );
      }
    }

    let formAvg = 58 + Math.min(trainCount, 20) * 0.55;
    if (recentFinishes.length) {
      const ws = [0.4, 0.28, 0.18, 0.14];
      let sum = 0;
      let wSum = 0;
      recentFinishes.slice(0, 4).forEach((pos, idx) => {
        const fsz = recentFieldSizes[idx] || 10;
        const pct = clamp(1 - (pos - 1) / Math.max(fsz - 1, 1), 0, 1);
        const prizeWon = recentStakesPrizes[idx] || 0;
        const boost = prizeWon > 0 ? calcStakesBoost(prizeWon) : 0;
        sum += (25 + pct * 72) * (1 + boost) * ws[idx];
        wSum += ws[idx];
      });
      formAvg = Math.min(hasAnyStakes ? 118 : 100, sum / wSum);
    }

    const med = medMap.get(gate);
    const medicalFlags = med?.flags || [];
    const medicalPenalty = med?.penalty || 0;

    const strength =
      formAvg * 0.34 +
      speedWithMargin * 0.3 +
      normRat * 0.16 +
      (yearPlaceRate * 0.6 + distPlaceRate * 0.4) * 0.32 +
      Math.min(trainCount, 24) * 0.2 -
      medicalPenalty * 0.75;

    raw.push({
      gate,
      name: c[1] || `${gate}번마`,
      origin: c[2] || '한국',
      ageSex: `${c[4] || ''}세 ${c[3] || ''}`.trim(),
      rating,
      weight,
      weightDiff: c[7] || '0',
      jockey: c[8] || '-',
      jockeyChanged,
      prevJockey: jChg?.prevJockey,
      jockeyChangeReason: jChg?.reason,
      jockeyWinRate,
      trainer: c[9] || '-',
      trainerWinRate,
      trainCount,
      specialNote,
      scratched,
      scratchReason,
      yearRecord: s10?.yearRecord || '0(0/0/0)',
      yearPlaceRate,
      distRecord: s10?.distRecord || '0(0/0/0)',
      distPlaceRate,
      distBestTime: s10?.bestText || '-',
      recentFinishes,
      recentFieldSizes,
      recentMargins: recentMargins.length ? recentMargins : undefined,
      recentStakesPrizes: hasAnyStakes ? recentStakesPrizes : undefined,
      speedIndex,
      distanceFit,
      odds: 5.0,
      isOfficialOdds: false,
      runningStyle,
      medicalFlags,
      medicalPenalty,
      _strength: scratched ? -999 : strength,
    });
  }

  const active = raw.filter((r) => !r.scratched);
  const maxStr = Math.max(...active.map((r) => r._strength), 1);
  const sumExp =
    active.reduce((acc, r) => acc + Math.exp((r._strength - maxStr) / 9.8), 0) || 1;
  const runners: Runner[] = raw.map(({ _strength, ...r }) => {
    if (r.scratched) return { ...r, odds: 99.9, isOfficialOdds: false };
    const prob = Math.exp((_strength - maxStr) / 9.8) / sumExp;
    return {
      ...r,
      odds: Number(clamp(0.8 / Math.max(prob, 0.012), 1.5, 68.0).toFixed(1)),
      isOfficialOdds: false,
    };
  });

  const meta = MEET_META[meet];
  const detail: RaceDetail = {
    id: cacheKey,
    meet,
    rcDate,
    raceNumber: rcNo,
    track: meta.track,
    trackName: meta.name,
    title: `${meta.name} ${rcNo}경주 ${raceName}`,
    grade,
    distance,
    startTimeMs,
    runners,
    fetchedAtMs: Date.now(),
    sourceUrl,
  };

  const detailTtlMs = rcDate < getTodayKstDateString() ? 1_800_000 : 45_000;
  detailCache.set(cacheKey, { expiresAt: Date.now() + detailTtlMs, data: detail });
  return detail;
}
