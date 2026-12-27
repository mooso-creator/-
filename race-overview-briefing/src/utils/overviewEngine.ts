import type {
  MedicalIssue,
  RaceDetail,
  RacePopularityData,
  Runner,
} from '../types/race.ts';

const CIRCLED_GATES = [
  '①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩',
  '⑪', '⑫', '⑬', '⑭', '⑮', '⑯', '⑰', '⑱', '⑲', '⑳',
];

export function toCircledGate(gate: number): string {
  const n = Math.trunc(Number(gate));
  return n >= 1 && n <= CIRCLED_GATES.length ? CIRCLED_GATES[n - 1] : `${gate}`;
}

export function fmtCircledHorse(r: Pick<Runner, 'gate' | 'name'>): string {
  return `${toCircledGate(r.gate)}${r.name}`;
}

export function parseFocusGatesInput(raw: string, validGates: Set<number>): number[] {
  const normalized = String(raw || '').replace(/[\u2460-\u2473]/g, (ch) => {
    const num = ch.charCodeAt(0) - 0x2460 + 1;
    return ` ${num} `;
  });
  const tokens = normalized.match(/\d{1,2}/g) || [];
  const out: number[] = [];
  for (const tok of tokens) {
    const n = parseInt(tok, 10);
    if (!Number.isInteger(n) || n < 1 || n > 20) continue;
    if (validGates.size > 0 && !validGates.has(n)) continue;
    if (!out.includes(n)) out.push(n);
    if (out.length >= 2) break;
  }
  return out;
}

function josa(text: string, batchim: string, noBatchim: string): string {
  const clean = String(text || '').replace(/[^가-힣0-9]+$/g, '');
  if (!clean) return batchim;
  const ch = clean.charCodeAt(clean.length - 1);
  if (ch >= 0xac00 && ch <= 0xd7a3) {
    return (ch - 0xac00) % 28 !== 0 ? batchim : noBatchim;
  }
  return /[013678]/.test(clean[clean.length - 1]) ? batchim : noBatchim;
}

function parseBestSec(bestTime?: string): number | null {
  if (!bestTime || bestTime === '-') return null;
  const m = String(bestTime).match(/(\d+):(\d+(?:\.\d+)?)/);
  if (m) return parseInt(m[1], 10) * 60 + parseFloat(m[2]);
  const s = parseFloat(bestTime);
  return Number.isFinite(s) && s > 20 ? s : null;
}

function isMedicalWithinOneMonth(m: MedicalIssue, rcDate?: string): boolean {
  if (typeof m.daysAgo === 'number' && Number.isFinite(m.daysAgo)) {
    return m.daysAgo >= 0 && m.daysAgo <= 30;
  }
  const rec = String(m.date || '').match(/(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})/);
  const ref = String(rcDate || '').replace(/\D/g, '');
  if (rec && ref.length === 8) {
    const recMs = Date.UTC(+rec[1], +rec[2] - 1, +rec[3]);
    const refMs = Date.UTC(+ref.slice(0, 4), +ref.slice(4, 6) - 1, +ref.slice(6, 8));
    const diffDays = Math.round((refMs - recMs) / 86400000);
    return diffDays >= 0 && diffDays <= 30;
  }
  return false;
}

/**
 * Only mentions HIGH-severity medical history within 30 days (ignores MODERATE).
 */
function formatHighMedInline(
  r: Runner,
  rcDate?: string
): { text: string; hasCastration: boolean } {
  const recentHigh = (r.medicalFlags || []).filter(
    (m) => m.severity === 'HIGH' && isMedicalWithinOneMonth(m, rcDate)
  );
  if (!recentHigh.length) return { text: '', hasCastration: false };
  const hasCastration = recentHigh.some((m) => /거세술|술후처치/.test(m.diagnosis));
  const uniqueDiags: string[] = [];
  for (const m of recentHigh) {
    const d = m.diagnosis.trim();
    if (d && !uniqueDiags.includes(d)) uniqueDiags.push(d);
  }
  return { text: uniqueDiags.join('·'), hasCastration };
}

type PopAnchorTier = 'STRONG_SOLO' | 'DUAL_TOP' | 'LEAN_SOLO' | 'OPEN_NONE';

function classifyPopAnchorTier(pop: RacePopularityData): PopAnchorTier {
  const voterCount = Math.max(1, pop.voterCount || 1);
  const pop1Gate = pop.orderedGates[0] ?? pop.top1Gate;
  const pop2Gate = pop.orderedGates[1];
  const p1 = pop.runners[pop1Gate];
  const p2 = pop2Gate ? pop.runners[pop2Gate] : undefined;

  const p1First = p1?.firstShare ?? pop.top1FirstShare ?? 0;
  const p2First = p2?.firstShare ?? 0;
  const p1Q = p1 ? ((p1.votes[0] || 0) + (p1.votes[1] || 0)) / voterCount : 0;
  const p1Score = p1?.weightedScore ?? 0;
  const gap12 = pop.popGap12 ?? 0;

  if (
    (p1First >= 0.7 && p1Q >= 0.8 && gap12 >= 0.7) ||
    (p1First >= 0.6 && p1Q >= 0.9 && gap12 >= 0.8) ||
    (p1Score >= 4.5 && gap12 >= 1.1)
  ) {
    return 'STRONG_SOLO';
  }
  if (p2 && p1First + p2First >= 0.7 && p2First >= 0.25 && gap12 <= 0.5 && p1Q >= 0.75) {
    return 'DUAL_TOP';
  }
  if (
    (p1First >= 0.5 && p1Score >= 3.8 && (p1Q >= 0.7 || gap12 >= 0.7)) ||
    (p1First >= 0.55 && p1Q >= 0.65 && gap12 >= 0.7)
  ) {
    return 'LEAN_SOLO';
  }
  return 'OPEN_NONE';
}

function rankActiveRunners(active: Runner[], pop: RacePopularityData | null): Runner[] {
  return active.slice().sort((a, b) => {
    const pa = pop?.runners[a.gate]?.weightedScore ?? 0;
    const pb = pop?.runners[b.gate]?.weightedScore ?? 0;
    if (pop && Math.abs(pb - pa) > 0.05) return pb - pa;
    return a.odds - b.odds || b.speedIndex - a.speedIndex || a.gate - b.gate;
  });
}

function summarizeHorseTrait(
  r: Runner,
  race: RaceDetail,
  avgWeight: number,
  fastestBestSec: number | null,
  frontCount: number,
  pop: RacePopularityData | null
): { lead: string; caution: string; styleTag: string } {
  const f = r.recentFinishes || [];
  const isDebut = f.length === 0;
  const bestSec = parseBestSec(r.distBestTime);
  const isFastest =
    bestSec !== null && fastestBestSec !== null && bestSec <= fastestBestSec + 0.05;
  const isLight = avgWeight - r.weight >= 1.5;
  const popRank = pop?.runners[r.gate]?.rank;
  const med = formatHighMedInline(r, race.rcDate);

  const traits: string[] = [];
  if (isDebut) {
    traits.push(r.trainCount >= 14 ? `신마이지만 조교 ${r.trainCount}회로 준비가 충실한` : '실전 첫 출전 신마로 잠재력을 살필');
  } else if (f[0] === 1) {
    traits.push('직전 우승 기세를 이어가는');
  } else if (f[0] <= 2) {
    traits.push(`직전 ${f[0]}착 선전으로 탄력이 좋은`);
  } else if (f.length >= 2 && f[0] <= 3 && f[1] <= 3) {
    traits.push(`최근 ${f[0]}·${f[1]}착의 꾸준한 흐름을 보이는`);
  } else if (f.length >= 2 && f[0] < f[1] && f[0] <= 5) {
    traits.push(`직전 ${f[0]}착으로 상승세를 탄`);
  } else if (isFastest && r.distBestTime && r.distBestTime !== '-') {
    traits.push(`${race.distance}m 최고기록(${r.distBestTime})을 보유한`);
  } else if (r.distPlaceRate >= 30) {
    traits.push(`${race.distance}m 복승률 ${Math.round(r.distPlaceRate)}%로 거리 궁합이 좋은`);
  } else if (r.yearPlaceRate >= 25) {
    traits.push(`최근 1년 복승률 ${Math.round(r.yearPlaceRate)}%의 기본기를 갖춘`);
  } else {
    traits.push('전개에 따라 반등 여지를 지닌');
  }

  const extras: string[] = [];
  if (r.runningStyle === '선행' && frontCount === 1) {
    extras.push('단독 선행 이점');
  } else if (r.runningStyle === '선행') {
    extras.push('초반 선행력');
  } else if (r.runningStyle === '추입') {
    extras.push('막판 추입 탄력');
  }
  if (isLight) extras.push(`${r.weight}kg 감량`);
  if (r.jockeyChanged) extras.push('기수 교체');
  if (popRank && popRank >= 5) extras.push('배당 매력');

  const lead = extras.length
    ? `${traits[0]} 전력에 ${extras.slice(0, 2).join('·')}`
    : traits[0];

  const caution = med.text
    ? med.hasCastration
      ? '거세술 직후 복귀 변수'
      : `${med.text} 진료 이력`
    : '';

  const styleTag =
    r.runningStyle === '선행'
      ? '앞선 주도'
      : r.runningStyle === '추입'
        ? '막판 추격'
        : r.runningStyle === '선입'
          ? '선입 전개'
          : '유연한 전개';

  return { lead, caution, styleTag };
}

function buildFocusClause(
  focusRunners: Runner[],
  race: RaceDetail,
  avgWeight: number,
  fastestBestSec: number | null,
  frontCount: number,
  pop: RacePopularityData | null,
  pick: <T>(items: T[], offset?: number) => T
): string {
  if (!focusRunners.length) return '';

  if (focusRunners.length === 1) {
    const r = focusRunners[0];
    const tag = fmtCircledHorse(r);
    const t = summarizeHorseTrait(r, race, avgWeight, fastestBestSec, frontCount, pop);
    const cautionText = t.caution ? ` 다만 ${t.caution}는 함께 점검할 부분입니다.` : '';
    const hasExtra = t.lead.includes('전력에 ');
    if (hasExtra) {
      return (
        pick(
          [
            ` 이번 경주에서는 ${t.lead}${josa(t.lead, '을', '를')} 갖춘 ${tag}의 선전 여부가 핵심 관전 포인트입니다.`,
            ` 특히 ${t.lead}${josa(t.lead, '이', '가')} 돋보이는 ${tag}${josa(r.name, '을', '를')} 중심으로 흐름을 짚어볼 만합니다.`,
            ` 주목할 마필로는 ${t.lead}${josa(t.lead, '을', '를')} 겸비한 ${tag}${josa(r.name, '이', '가')} 꼽힙니다.`,
          ],
          5
        ) + cautionText
      );
    }
    return (
      pick(
        [
          ` 이번 경주에서는 ${t.lead} ${tag}의 행보에 시선이 모입니다.`,
          ` 특히 ${t.lead} ${tag}${josa(r.name, '이', '가')} 구도의 핵심 축 역할을 해줄지 주목됩니다.`,
          ` 관심 마필인 ${tag}${josa(r.name, '은', '는')} ${t.lead} 전력으로 눈여겨볼 만합니다.`,
        ],
        5
      ) + cautionText
    );
  }

  const [r1, r2] = focusRunners;
  const tag1 = fmtCircledHorse(r1);
  const tag2 = fmtCircledHorse(r2);
  const t1 = summarizeHorseTrait(r1, race, avgWeight, fastestBestSec, frontCount, pop);
  const t2 = summarizeHorseTrait(r2, race, avgWeight, fastestBestSec, frontCount, pop);
  const cautions: string[] = [];
  if (t1.caution) cautions.push(`${tag1}의 ${t1.caution}`);
  if (t2.caution) cautions.push(`${tag2}의 ${t2.caution}`);
  const cautionNote = cautions.length ? ` (${cautions.join(', ')} 유의)` : '';

  return (
    pick(
      [
        ` 관심권에서는 ${t1.styleTag} 강점의 ${tag1}${josa(r1.name, '과', '와')} ${t2.styleTag} 흐름의 ${tag2}${josa(r2.name, '이', '가')} 나란히 부각되어 두 마필의 호흡과 우열 싸움이 관건입니다.`,
        ` 특히 ${tag1}(${t1.styleTag})과 ${tag2}(${t2.styleTag}) 두 마필이 각자의 장점을 살려 직선에서 맞붙을 그림이 그려집니다.`,
        ` 주요 주목마로는 ${tag1}${josa(r1.name, '과', '와')} ${tag2}${josa(r2.name, '을', '를')} 꼽을 수 있으며, 두 마필의 페이스 적응 여부가 결과를 가를 전망입니다.`,
      ],
      7
    ) + cautionNote
  );
}

export interface RaceBriefingResult {
  flowLine: string; // 구도
  paceLine: string; // 전개
  focusRunners: Runner[];
  chaosLabel: string;
  activeCount: number;
}

/**
 * Generates clean Korean race overview prose (구도 + 전개) from live KRA data + Gumvit popularity + optional 1~2 focus horses.
 * Training data is strictly excluded.
 */
export function buildRaceBriefing(
  race: RaceDetail,
  pop: RacePopularityData | null,
  focusGates: number[] = []
): RaceBriefingResult {
  const active = race.runners.filter((r) => !r.scratched);
  if (active.length === 0) {
    return {
      flowLine: '출전 가능한 마필 데이터가 부족합니다.',
      paceLine: '전개 분석을 위한 출전마 정보를 기다리고 있습니다.',
      focusRunners: [],
      chaosLabel: pop?.chaosLabel || '미집계',
      activeCount: 0,
    };
  }

  const ranked = rankActiveRunners(active, pop);
  const avgWeight = active.reduce((acc, r) => acc + r.weight, 0) / active.length;
  const bestSecs = active.map((r) => parseBestSec(r.distBestTime)).filter((v): v is number => v !== null);
  const fastestBestSec = bestSecs.length ? Math.min(...bestSecs) : null;
  const debutCount = active.filter(
    (r) =>
      !r.recentFinishes ||
      r.recentFinishes.length === 0 ||
      ((r.yearRecord || '').startsWith('0(') && (!r.distRecord || r.distRecord.startsWith('0(')))
  ).length;
  const debutRatio = debutCount / active.length;

  const trackNum =
    race.track === 'SEOUL' ? 1 : race.track === 'BUSAN' ? 2 : race.track === 'JEJU' ? 3 : 4;
  const seed = Math.max(0, race.raceNumber - 1) + (trackNum - 1) * 3;
  const pick = <T,>(items: T[], offset = 0): T => items[(seed + offset) % items.length];

  const focusRunners = focusGates
    .map((g) => active.find((r) => r.gate === g))
    .filter((r): r is Runner => Boolean(r))
    .slice(0, 2);

  const frontRunners = ranked.filter((r) => r.runningStyle === '선행');
  const closers = ranked.filter((r) => r.runningStyle === '추입');

  const focusClause = buildFocusClause(
    focusRunners,
    race,
    avgWeight,
    fastestBestSec,
    frontRunners.length,
    pop,
    pick
  );

  // 1) 구도 (Flow line)
  let flowLine = '';
  if (pop) {
    const pop1Gate = pop.orderedGates[0] ?? pop.top1Gate;
    const pop1Runner = ranked.find((r) => r.gate === pop1Gate);
    const pop2Gate = pop.orderedGates[1];
    const pop2Runner =
      (pop2Gate ? ranked.find((r) => r.gate === pop2Gate) : undefined) ||
      ranked.find((r) => r.gate !== pop1Gate);

    const pop1Med = pop1Runner
      ? formatHighMedInline(pop1Runner, race.rcDate)
      : { text: '', hasCastration: false };
    const pop1Outer = pop1Runner && pop1Runner.gate >= Math.max(9, ranked.length - 1);
    const pop1Vars: string[] = [];
    if (pop1Med.text) {
      pop1Vars.push(pop1Med.hasCastration ? '거세술 직후 복귀' : `${pop1Med.text} 진료 이력`);
    }
    if (pop1Outer) pop1Vars.push(`외곽 ${toCircledGate(pop1Runner.gate)}번 게이트`);

    const t1 = pop1Runner ? fmtCircledHorse(pop1Runner) : `${toCircledGate(pop1Gate)}번`;
    const t1J = pop1Runner ? pop1Runner.name : `${pop1Gate}번`;
    const t2 = pop2Runner ? fmtCircledHorse(pop2Runner) : '';
    const anchorTier = classifyPopAnchorTier(pop);
    const level = pop.chaosLevel ?? 4;

    let base = '';
    if (anchorTier === 'STRONG_SOLO') {
      if (level <= 2) {
        base = pick([
          `이번 ${race.distance}m 경주는 인기도에서 단연 앞서는 ${t1}${josa(t1J, '을', '를')} 축마로 놓고 상위권 압축이 유력한 흐름입니다.`,
          `뚜렷한 축마로 꼽히는 ${t1}${josa(t1J, '이', '가')} 앞장서고${t2 ? ` ${t2} 등이 뒤를 받치는` : ' 상위 소수 마필이 뒤를 받치는'} 안정 구도가 예상됩니다.`,
          `${t1}${josa(t1J, '이', '가')} 분명한 인기 우세로 축마 역할을 맡는 가운데 큰 이변 없이 상위권 위주로 정리될 가능성이 높습니다.`,
        ]);
      } else if (level === 3) {
        base = pick([
          `인기 1위 ${t1}${josa(t1J, '이', '가')} 유력한 축마로 자리 잡은 가운데${t2 ? ` ${t2} 등` : ''} 후착권 2~4위 다툼이 팽팽할 구도입니다.`,
          `${t1}${josa(t1J, '을', '를')} 중심 축마로 세울 만한 인기 구도이나, 뒤따르는 후착권 마필 간 전력 차가 좁아 2착 싸움이 관건입니다.`,
          `축마 자리는 인기가 모인 ${t1}${josa(t1J, '이', '가')} 유력하게 잡은 편성이며${t2 ? ` ${t2}${josa(pop2Runner!.name, '을', '를')} 비롯한` : ''} 후착 도전자들의 접전이 예상됩니다.`,
        ]);
      } else {
        base = pick([
          `인기 1위 ${t1}${josa(t1J, '이', '가')} 두터운 인기를 얻는 유력 축마이지만, 2착 이하 후착권은${t2 ? ` ${t2} 등을 포함해` : ''} 우열이 고르게 분산된 혼전 구도입니다.`,
          `${t1}${josa(t1J, '이', '가')} 뚜렷한 축마로 평가받는 편성이나 후착권 우열이 팽팽해, 2착마 선택이 결과를 가를 흐름입니다.`,
          `인기도상 ${t1} 쪽으로 관심이 집중돼 축마 윤곽은 비교적 분명하지만, 뒤를 받칠 후착권이 혼전 양상이라 폭넓은 점검이 필요합니다.`,
        ]);
      }
      const varNote = pop1Vars.length
        ? level <= 2
          ? ` 다만 ${pop1Vars.join('·')} 변수는 점검이 필요합니다.`
          : ` 다만 축마 ${t1}의 ${pop1Vars.join('·')} 변수는 함께 체크해야 합니다.`
        : '';
      flowLine = `${base}${varNote}${focusClause}`;
    } else if (anchorTier === 'DUAL_TOP') {
      if (level <= 2) {
        base = pick([
          `인기도에서 ${t1}${t2 ? `${josa(t1J, '과', '와')} ${t2}` : ''} 두 마필이 인기를 나누는 양강 구도로, 큰 이변 없이 두 축마 중심의 압축 흐름이 예상됩니다.`,
          `${t1}${t2 ? `·${t2}` : ''} 양강 마필에 인기가 모인 편성으로, 두 축마의 선두 다툼과 동반 입상 여부가 핵심입니다.`,
        ]);
      } else if (level === 3) {
        base = pick([
          `${t1}${t2 ? `${josa(t1J, '과', '와')} ${t2}` : ''} 두 마필이 인기를 나누는 양강 구도 속에 3위권 이하 복병마의 가담 여부가 관건입니다.`,
          `인기도상 ${t1}${t2 ? `·${t2}` : ''} 2강 체제가 형성된 편성으로, 두 축마의 우열 다툼과 후착권 추격을 함께 살필 경주입니다.`,
        ]);
      } else {
        base = pick([
          `인기도에서 ${t1}${t2 ? `${josa(t1J, '과', '와')} ${t2}` : ''} 두 마필이 축마 자리를 두고 맞서는 가운데, 나머지 후착권까지 혼전 양상이 이어지는 편성입니다.`,
          `${t1}${t2 ? `·${t2}` : ''} 2강이 관심을 모으지만 두 마필 간 격차가 좁고 후착권도 어지러워 이변 가능성을 열어둘 구도입니다.`,
        ]);
      }
      const varNote = pop1Vars.length ? ` ${t1}의 ${pop1Vars.join('·')} 변수도 함께 점검해야 합니다.` : '';
      flowLine = `${base}${varNote}${focusClause}`;
    } else if (anchorTier === 'LEAN_SOLO') {
      if (level <= 3) {
        base = pick([
          `인기 1위 ${t1}${josa(t1J, '이', '가')} 유력 축마 후보로 앞서지만${t2 ? ` ${t2} 등` : ''} 2~4위권 도전마들의 추격이 이어질 구도입니다.`,
          `${t1}${josa(t1J, '이', '가')} 인기도상 한 발 앞선 축마감이지만 중상위권 전력 차가 좁아 후착 다툼이 팽팽할 전망입니다.`,
        ]);
      } else {
        base = pick([
          `인기 1위 ${t1}${josa(t1J, '이', '가')} 유력 축마로 꼽히지만${t2 ? ` ${t2} 등` : ''} 후착권 혼전이 깊어 변수에 따라 결과가 달라질 수 있습니다.`,
          `${race.grade} ${race.distance}m 편성에서 ${t1}${josa(t1J, '이', '가')} 축마 우세를 점하나, 중상위권 전력이 촘촘해 후착권 선택이 까다로운 접전입니다.`,
        ]);
      }
      const varNote = pop1Vars.length ? ` 특히 ${t1}의 ${pop1Vars.join('·')} 변수가 관건입니다.` : '';
      flowLine = `${base}${varNote}${focusClause}`;
    } else {
      base = pick([
        `뚜렷한 축마가 없는 혼전 편성으로, ${t1}${josa(t1J, '을', '를')} 비롯한 여러 마필로 인기가 분산되는 가운데${pop1Vars.length ? ` ${pop1Vars.join('·')} 변수까지 더해져` : ''} 이변 여지가 있는 흐름입니다.`,
        `인기가 고르게 분산되어 뚜렷한 축마를 잡기 어려운 혼전 구도입니다. ${t1}${t2 ? `${josa(t1J, '과', '와')} ${t2}` : ''} 등이 앞서거니 뒤서거니 하겠지만${pop1Vars.length ? ` ${t1}의 ${pop1Vars.join('·')} 변수까지 겹쳐` : ' 전개 변수에 따라'} 판세가 달라질 수 있습니다.`,
        `분명한 축마 없이 상위권과 중위권의 격차가 좁은 까다로운 혼전입니다. ${t1}${josa(t1J, '이', '가')} 먼저 눈길을 끌겠지만${pop1Vars.length ? ` ${pop1Vars.join('·')} 부담이 남아 있어` : ''} 변수에 유의할 필요가 있습니다.`,
      ]);
      flowLine = `${base}${focusClause}`;
    }
  } else if (debutRatio >= 0.6) {
    flowLine =
      pick([
        `신마 비중이 ${Math.round(debutRatio * 100)}%로 높아 실전 기록보다 마체 완성도와 초반 게이트 적응력이 중요한 경주입니다.`,
        `실전 경험이 적은 신마가 다수 출전해 초반 출발 반응과 주행 안정성이 결과에 크게 작용할 가능성이 높습니다.`,
      ]) + focusClause;
  } else {
    const r0 = fmtCircledHorse(ranked[0]);
    const r1 = ranked[1] ? fmtCircledHorse(ranked[1]) : '';
    flowLine =
      pick([
        `${r0}${josa(ranked[0].name, '을', '를')} 중심으로${r1 ? ` ${r1} 등` : ''} 상위권 기록과 최근 상승세를 앞세운 마필들의 접전이 예상됩니다.`,
        `최근 흐름과 기록이 양호한 ${r0}${josa(ranked[0].name, '을', '를')} 축마 후보로 상위권 마필 간 힘싸움이 펼쳐질 전망입니다.`,
      ]) + focusClause;
  }

  // 2) 전개 (Pace line)
  let paceLine = '';
  if (frontRunners.length === 0) {
    paceLine = pick(
      [
        `뚜렷한 선행마가 없어 초반 페이스가 느리게 흐르겠고, ${race.distance}m 직선에서 선입·자유권들의 막판 순발력 싸움이 예상됩니다.`,
        `뚜렷한 도주형이 보이지 않아 전반부는 탐색전 양상으로 흘러가며, 결승선 직선 추격전이 관건이 될 전망입니다.`,
        `초반 경합이 크지 않은 느린 흐름 속에 힘 안배에 성공한 선입권과 자유 각질 마필들이 직선에서 힘을 겨룰 구도입니다.`,
      ],
      2
    );
  } else if (frontRunners.length === 1) {
    const fr = frontRunners[0];
    const lightTag = avgWeight - fr.weight >= 1.5 ? `감량(${fr.weight}kg)의 ` : '';
    paceLine = pick(
      [
        `뚜렷한 선행마가 ${lightTag}${fmtCircledHorse(fr)} 외에는 거의 없어 초반 흐름이 크게 빠르지 않겠고, 직선에서 선입권들의 힘싸움과 최근 상승세 여부가 관건입니다.`,
        `${lightTag}${fmtCircledHorse(fr)}${josa(fr.name, '이', '가')} 단독으로 앞선을 이끌 가능성이 높아 페이스 부담이 적겠으며, 뒤를 따르는 선입권과의 직선 힘 대결이 핵심입니다.`,
        `초반 주도권은 ${lightTag}${fmtCircledHorse(fr)} 쪽에 쏠리는 편성이라 무리 없는 흐름 속에 앞선 버티기와 선입권 막판 추격이 맞붙겠습니다.`,
      ],
      2
    );
  } else if (frontRunners.length === 2) {
    const f0 = fmtCircledHorse(frontRunners[0]);
    const f1 = fmtCircledHorse(frontRunners[1]);
    paceLine = pick(
      [
        `${f0}·${f1} 2두가 앞선을 주도하는 적정 페이스 속에 선입 상위권의 막판 추격전이 펼쳐질 전개입니다.`,
        `앞선에서는 ${f0}${josa(frontRunners[0].name, '과', '와')} ${f1} 두 마리가 나란히 흐름을 이끌며, 이를 지켜보던 선입권이 직선에서 승부를 걸 전망입니다.`,
        `${f0}·${f1}의 선두권 형성으로 페이스가 무난하게 전개되면서, 자리싸움에 유리한 선입 마필들의 막판 탄력이 돋보이겠습니다.`,
      ],
      2
    );
  } else {
    const names = frontRunners.slice(0, 3).map((r) => fmtCircledHorse(r)).join('·');
    paceLine = pick(
      [
        `${names} 등 선행마가 ${frontRunners.length}두 몰려 초반 선두 경합이 치열하겠고, 앞선 소모 시 ${closers.length ? '추입·' : ''}선입권의 막판 탄력이 살아날 전망입니다.`,
        `선행 성향 마필이 ${names} 등 ${frontRunners.length}두 포진해 초반부터 빠른 페이스가 예상되며, 후반에는 ${closers.length ? '추입과 ' : ''}선입권의 역전 흐름을 염두에 두어야 합니다.`,
        `${names} 등 앞선이 빠른 말들(${frontRunners.length}두)이 많아 초반 자리싸움이 치열하겠고, 페이스 소모가 커지면 ${closers.length ? '추입·' : ''}선입권에 기회가 열릴 흐름입니다.`,
      ],
      2
    );
  }

  return {
    flowLine,
    paceLine,
    focusRunners,
    chaosLabel: pop?.chaosLabel || '인기도 미집계',
    activeCount: active.length,
  };
}
