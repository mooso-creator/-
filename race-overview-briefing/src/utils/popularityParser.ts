import type {
  ChaosLevel,
  RacePopularityData,
  RunnerPopularity,
  TrackCode,
} from '../types/race.ts';

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function getChaosLabel(level: ChaosLevel): string {
  if (level === 1) return '1단계(축마 유력)';
  if (level === 2) return '2단계(축마 우세)';
  if (level === 3) return '3단계(약혼전)';
  if (level === 4) return '4단계(중혼전)';
  if (level === 5) return '5단계(고혼전)';
  return '6단계(초혼전)';
}

export function classifyChaosLevel(chaosScore: number, top3QuinellaShare = 0): ChaosLevel {
  if (chaosScore <= 15 && top3QuinellaShare >= 0.85) return 1;
  if (chaosScore <= 24 && top3QuinellaShare >= 0.85) return 2;
  if (chaosScore <= 42) return 3;
  if (chaosScore <= 58) return 4;
  if (chaosScore <= 73) return 5;
  return 6;
}

export function makePopularityKey(rcDate: string, track: TrackCode, raceNumber: number): string {
  return `${rcDate}-${track}-${raceNumber}`;
}

export function buildRacePopularity(
  rcDate: string,
  track: TrackCode,
  rawTrackLabel: string,
  raceNumber: number,
  rawRows: { gate: number; votes: [number, number, number, number, number] }[]
): RacePopularityData | null {
  if (!rawRows.length) return null;

  const colSums = [0, 1, 2, 3, 4].map((idx) =>
    rawRows.reduce((sum, row) => sum + row.votes[idx], 0)
  );
  const voterCount = Math.max(1, colSums[0] || Math.max(...colSums));

  const temp = rawRows.map((row) => {
    const [v1, v2, v3, v4, v5] = row.votes;
    const weightedScore = Number(
      ((v1 * 5 + v2 * 4 + v3 * 3 + v4 * 2 + v5 * 1) / voterCount).toFixed(2)
    );
    return {
      gate: row.gate,
      votes: row.votes,
      weightedScore,
      firstShare: Number((v1 / voterCount).toFixed(3)),
      top3Share: Number(((v1 + v2 + v3) / voterCount).toFixed(3)),
      v1,
      v2,
      v3,
    };
  });

  const sortedByScore = temp
    .slice()
    .sort((a, b) => b.weightedScore - a.weightedScore || b.v1 - a.v1 || b.v2 - a.v2 || a.gate - b.gate);

  const sortedByFirst = temp
    .slice()
    .sort((a, b) => b.v1 - a.v1 || b.weightedScore - a.weightedScore || a.gate - b.gate);

  const topFirst = sortedByFirst[0];
  const top1Gate = topFirst.gate;
  const top1FirstShare = topFirst.v1 / voterCount;
  const firstPickHorseCount = temp.filter((r) => r.v1 > 0).length;

  const totalQVotes = Math.max(1, colSums[0] + colSums[1]);
  const sortedByQuinella = temp
    .slice()
    .sort(
      (a, b) =>
        b.v1 + b.v2 - (a.v1 + a.v2) ||
        b.weightedScore - a.weightedScore ||
        b.v1 - a.v1 ||
        a.gate - b.gate
    );

  const q1 = (sortedByQuinella[0]?.v1 || 0) + (sortedByQuinella[0]?.v2 || 0);
  const q2 = (sortedByQuinella[1]?.v1 || 0) + (sortedByQuinella[1]?.v2 || 0);
  const q3 = (sortedByQuinella[2]?.v1 || 0) + (sortedByQuinella[2]?.v2 || 0);
  const top1QuinellaShare = q1 / voterCount;
  const top2QuinellaShare = (q1 + q2) / totalQVotes;
  const top3QuinellaShare = (q1 + q2 + q3) / totalQVotes;

  let quinellaEntropy = 0;
  for (const r of temp) {
    const qv = r.v1 + r.v2;
    if (qv > 0) {
      const p = qv / totalQVotes;
      quinellaEntropy -= p * Math.log2(p);
    }
  }

  const totalPts = sortedByScore.reduce((s, r) => s + r.weightedScore, 0) || 1;
  const top2Pts = (sortedByScore[0]?.weightedScore || 0) + (sortedByScore[1]?.weightedScore || 0);
  const top2PtsShare = top2Pts / totalPts;
  const top3Pts = top2Pts + (sortedByScore[2]?.weightedScore || 0);
  const top3PtsShare = top3Pts / totalPts;
  const popGap12 = Number(
    ((sortedByScore[0]?.weightedScore || 0) - (sortedByScore[1]?.weightedScore || 0)).toFixed(2)
  );
  const popGap23 = Number(
    Math.max(0, (sortedByScore[1]?.weightedScore || 0) - (sortedByScore[2]?.weightedScore || 0)).toFixed(2)
  );

  const rawChaosScore =
    clamp((0.9 - top2QuinellaShare) / 0.45, 0, 1) * 35 +
    clamp((quinellaEntropy - 1.15) / 1.4, 0, 1) * 25 +
    clamp((1.8 - popGap23) / 1.8, 0, 1) * 20 +
    clamp((0.76 - top3PtsShare) / 0.24, 0, 1) * 10 +
    clamp((0.95 - top1QuinellaShare) / 0.45, 0, 1) * 10;
  const chaosScore = Math.round(clamp(rawChaosScore * 1.15, 0, 100));
  const chaosLevel = classifyChaosLevel(chaosScore, top3QuinellaShare);

  const runners: Record<number, RunnerPopularity> = {};
  const orderedGates: number[] = [];
  sortedByScore.forEach((item, idx) => {
    orderedGates.push(item.gate);
    runners[item.gate] = {
      gate: item.gate,
      votes: item.votes,
      weightedScore: item.weightedScore,
      rank: idx + 1,
      firstShare: item.firstShare,
      top3Share: item.top3Share,
    };
  });

  return {
    rcDate,
    track,
    rawTrackLabel,
    raceNumber,
    voterCount,
    runners,
    orderedGates,
    top1Gate,
    top1FirstShare: Number(top1FirstShare.toFixed(3)),
    top2QuinellaShare: Number(top2QuinellaShare.toFixed(3)),
    top3QuinellaShare: Number(top3QuinellaShare.toFixed(3)),
    top2PtsShare: Number(top2PtsShare.toFixed(3)),
    top3PtsShare: Number(top3PtsShare.toFixed(3)),
    popGap12,
    popGap23,
    firstPickHorseCount,
    chaosScore,
    chaosLevel,
    chaosLabel: getChaosLabel(chaosLevel),
  };
}
