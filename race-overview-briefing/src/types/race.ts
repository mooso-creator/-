export type TrackCode = 'SEOUL' | 'BUSAN' | 'JEJU' | 'YEONGCHEON';
export type MeetCode = 1 | 2 | 3 | 4;

export interface AvailableDateInfo {
  date: string;
  label: string;
  dayOfWeek: string;
  tracks: string[];
  raceCount: number;
  isPast?: boolean;
}

export interface ScheduleRace {
  id: string;
  meet: MeetCode;
  rcDate: string;
  dayOfWeek: string;
  track: TrackCode;
  trackName: string;
  raceNumber: number;
  title: string;
  grade: string;
  distance: number;
  runnerCount: number;
  startTimeText: string;
  startTimeMs: number;
}

export interface SchedulePayload {
  selectedDate: string;
  todayKst: string;
  isTodayLive: boolean;
  availableDates: AvailableDateInfo[];
  races: ScheduleRace[];
  fetchedAtMs: number;
  source: string;
}

export interface MedicalIssue {
  date: string;
  diagnosis: string;
  severity: 'HIGH' | 'MODERATE';
  daysAgo: number;
  penalty: number;
}

export interface Runner {
  gate: number;
  name: string;
  origin: string;
  ageSex: string;
  rating: number | null;
  weight: number;
  weightDiff: string;
  jockey: string;
  jockeyChanged: boolean;
  prevJockey?: string;
  jockeyChangeReason?: string;
  jockeyWinRate: number;
  trainer: string;
  trainerWinRate: number;
  trainCount: number;
  specialNote: string;
  scratched: boolean;
  scratchReason?: string;
  yearRecord: string;
  yearPlaceRate: number;
  distRecord: string;
  distPlaceRate: number;
  distBestTime: string;
  recentFinishes: number[];
  recentFieldSizes: number[];
  recentMargins?: number[];
  recentStakesPrizes?: number[];
  speedIndex: number;
  distanceFit: number;
  odds: number;
  isOfficialOdds: boolean;
  runningStyle: string;
  medicalFlags?: MedicalIssue[];
  medicalPenalty?: number;
}

export interface RaceDetail {
  id: string;
  meet: MeetCode;
  rcDate: string;
  raceNumber: number;
  track: TrackCode;
  trackName: string;
  title: string;
  grade: string;
  distance: number;
  startTimeMs: number;
  runners: Runner[];
  fetchedAtMs: number;
  sourceUrl: string;
}

export type ChaosLevel = 1 | 2 | 3 | 4 | 5 | 6;

export interface RunnerPopularity {
  gate: number;
  votes: [number, number, number, number, number];
  weightedScore: number;
  rank: number;
  firstShare: number;
  top3Share: number;
}

export interface RacePopularityData {
  rcDate: string;
  track: TrackCode;
  rawTrackLabel: string;
  raceNumber: number;
  voterCount: number;
  runners: Record<number, RunnerPopularity>;
  orderedGates: number[];
  top1Gate: number;
  top1FirstShare: number;
  top2QuinellaShare: number;
  top3QuinellaShare: number;
  top2PtsShare: number;
  top3PtsShare: number;
  popGap12: number;
  popGap23: number;
  firstPickHorseCount: number;
  chaosScore: number;
  chaosLevel: ChaosLevel;
  chaosLabel: string;
}

export type PopularityMap = Record<string, RacePopularityData>;
