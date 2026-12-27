import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Download, FileCode2, FileText, RefreshCw, RotateCcw } from 'lucide-react';
import type {
  PopularityMap,
  RaceDetail,
  SchedulePayload,
  ScheduleRace,
  TrackCode,
} from './types/race.ts';
import { makePopularityKey } from './utils/popularityParser.ts';
import {
  buildRaceBriefing,
  fmtCircledHorse,
  parseFocusGatesInput,
  toCircledGate,
} from './utils/overviewEngine.ts';
import {
  buildBriefingHtml,
  buildBriefingTxt,
  formatDateKorean,
  triggerDownloadFile,
} from './utils/briefingExport.ts';

type TrackFilter = 'ALL' | TrackCode;

const TRACK_LABELS: Record<TrackFilter, string> = {
  ALL: '전체',
  SEOUL: '서울',
  BUSAN: '부경',
  JEJU: '제주',
  YEONGCHEON: '영천',
};

const FOCUS_STORAGE_PREFIX = 'briefing_focus_gates_v1_';

function formatKstTime(ms: number | null): string {
  if (!ms) return '';
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

function renderHighlightedProse(text: string): React.ReactNode {
  const parts = text.split(/([\u2460-\u2473][가-힣A-Za-z0-9]+)/g);
  return parts.map((part, idx) =>
    /^[\u2460-\u2473][가-힣A-Za-z0-9]+$/.test(part) ? (
      <span key={idx} className="text-[#E5B84B] font-semibold">
        {part}
      </span>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

export default function App() {
  const [schedule, setSchedule] = useState<SchedulePayload | null>(null);
  const [selectedDate, setSelectedDate] = useState<string>('');
  const [trackFilter, setTrackFilter] = useState<TrackFilter>('ALL');
  const [raceDetails, setRaceDetails] = useState<Record<string, RaceDetail>>({});
  const [popularityMap, setPopularityMap] = useState<PopularityMap>({});
  const [loadingSchedule, setLoadingSchedule] = useState<boolean>(true);
  const [loadingRaces, setLoadingRaces] = useState<boolean>(false);
  const [loadedCount, setLoadedCount] = useState<number>(0);
  const [totalToLoad, setTotalToLoad] = useState<number>(0);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [refreshedAtMs, setRefreshedAtMs] = useState<number | null>(null);

  // User-entered focus gates per raceId (1~2 horses) + raw text inputs for smooth typing
  const [focusGatesMap, setFocusGatesMap] = useState<Record<string, number[]>>({});
  const [focusInputMap, setFocusInputMap] = useState<Record<string, string>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [toastMsg, setToastMsg] = useState<string>('');

  const loadSeqRef = useRef<number>(0);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(''), 2400);
  }, []);

  // Load saved focus horses for selected date (only user's manual selections, never stale race data)
  useEffect(() => {
    if (!selectedDate) return;
    try {
      const raw = localStorage.getItem(`${FOCUS_STORAGE_PREFIX}${selectedDate}`);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, number[]>;
        if (parsed && typeof parsed === 'object') {
          setFocusGatesMap(parsed);
          const inputs: Record<string, string> = {};
          for (const [k, arr] of Object.entries(parsed)) {
            if (Array.isArray(arr) && arr.length) inputs[k] = arr.join(', ');
          }
          setFocusInputMap(inputs);
          return;
        }
      }
    } catch {
      // ignore storage errors
    }
    setFocusGatesMap({});
    setFocusInputMap({});
  }, [selectedDate]);

  const persistFocusMap = useCallback(
    (rcDate: string, next: Record<string, number[]>) => {
      if (!rcDate) return;
      try {
        localStorage.setItem(`${FOCUS_STORAGE_PREFIX}${rcDate}`, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
    },
    []
  );

  // Always fetch fresh KRA schedule + live race details + Gumvit popularity on startup or refresh
  const loadDateFresh = useCallback(async (targetDate?: string) => {
    const seq = ++loadSeqRef.current;
    setLoadingSchedule(true);
    setErrorMsg('');
    setRaceDetails({});
    setLoadedCount(0);

    try {
      const qs = new URLSearchParams({ fresh: '1' });
      if (targetDate) qs.set('date', targetDate);
      const schRes = await fetch(`/api/kra/schedule?${qs.toString()}`, { cache: 'no-store' });
      if (!schRes.ok) {
        const errBody = await schRes.json().catch(() => ({}));
        throw new Error(errBody.error || '마사회 경주 일정을 불러오지 못했습니다.');
      }
      const schData = (await schRes.json()) as SchedulePayload;
      if (seq !== loadSeqRef.current) return;

      setSchedule(schData);
      const activeDate = schData.selectedDate;
      setSelectedDate(activeDate);
      setLoadingSchedule(false);

      const races = (schData.races || []).filter((r) => r.rcDate === activeDate);
      setTotalToLoad(races.length);
      setLoadingRaces(true);

      // Fetch Gumvit popularity in parallel with live KRA race details
      const popPromise = fetch(`/api/gumvit/popularity?rcDate=${activeDate}&force=1`, {
        cache: 'no-store',
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (seq !== loadSeqRef.current || !data?.popularityMap) return;
          setPopularityMap(data.popularityMap as PopularityMap);
        })
        .catch(() => {
          // Popularity is optional if Gumvit is unavailable
        });

      const batchSize = 4;
      let done = 0;
      for (let i = 0; i < races.length; i += batchSize) {
        if (seq !== loadSeqRef.current) return;
        const batch = races.slice(i, i + batchSize);
        const results = await Promise.all(
          batch.map(async (race) => {
            try {
              const rRes = await fetch(
                `/api/kra/race?meet=${race.meet}&rcDate=${race.rcDate}&rcNo=${race.raceNumber}&fresh=1`,
                { cache: 'no-store' }
              );
              if (!rRes.ok) return null;
              return (await rRes.json()) as RaceDetail;
            } catch {
              return null;
            }
          })
        );
        if (seq !== loadSeqRef.current) return;

        setRaceDetails((prev) => {
          const next = { ...prev };
          for (const d of results) {
            if (d) next[d.id] = d;
          }
          return next;
        });
        done += batch.length;
        setLoadedCount(Math.min(done, races.length));
      }

      await popPromise;
      if (seq !== loadSeqRef.current) return;

      setRefreshedAtMs(Date.now());
      setLoadingRaces(false);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setErrorMsg(err instanceof Error ? err.message : '출마표를 불러오지 못했습니다.');
      setLoadingSchedule(false);
      setLoadingRaces(false);
    }
  }, []);

  // Fresh KRA fetch every time the app starts
  useEffect(() => {
    void loadDateFresh();
  }, [loadDateFresh]);

  const racesForDate = useMemo<ScheduleRace[]>(() => {
    if (!schedule) return [];
    return (schedule.races || [])
      .filter((r) => r.rcDate === schedule.selectedDate)
      .sort((a, b) => a.startTimeMs - b.startTimeMs || a.meet - b.meet || a.raceNumber - b.raceNumber);
  }, [schedule]);

  const availableTracks = useMemo<TrackFilter[]>(() => {
    const present = new Set<TrackCode>(racesForDate.map((r) => r.track));
    const ordered: TrackCode[] = ['SEOUL', 'BUSAN', 'JEJU', 'YEONGCHEON'];
    const list: TrackFilter[] = ['ALL'];
    for (const t of ordered) {
      if (present.has(t) || t !== 'YEONGCHEON') list.push(t);
    }
    return list;
  }, [racesForDate]);

  const filteredRaces = useMemo(() => {
    if (trackFilter === 'ALL') return racesForDate;
    return racesForDate.filter((r) => r.track === trackFilter);
  }, [racesForDate, trackFilter]);

  const briefingRows = useMemo(() => {
    return filteredRaces.map((race) => {
      const detail = raceDetails[race.id] || null;
      const popKey = makePopularityKey(race.rcDate, race.track, race.raceNumber);
      const pop = popularityMap[popKey] || null;
      const focusGates = focusGatesMap[race.id] || [];
      const briefing = detail ? buildRaceBriefing(detail, pop, focusGates) : null;
      return { race, detail, pop, focusGates, briefing };
    });
  }, [filteredRaces, raceDetails, popularityMap, focusGatesMap]);

  const popMatchedCount = useMemo(() => {
    return filteredRaces.filter((race) => {
      const key = makePopularityKey(race.rcDate, race.track, race.raceNumber);
      return Boolean(popularityMap[key]);
    }).length;
  }, [filteredRaces, popularityMap]);

  const handleToggleGate = (raceId: string, gate: number) => {
    setFocusGatesMap((prev) => {
      const cur = prev[raceId] || [];
      let nextGates: number[];
      if (cur.includes(gate)) {
        nextGates = cur.filter((g) => g !== gate);
      } else if (cur.length >= 2) {
        nextGates = [cur[1], gate];
      } else {
        nextGates = [...cur, gate];
      }
      const nextMap = { ...prev, [raceId]: nextGates };
      if (!nextGates.length) delete nextMap[raceId];
      setFocusInputMap((inPrev) => ({
        ...inPrev,
        [raceId]: nextGates.join(', '),
      }));
      persistFocusMap(selectedDate, nextMap);
      return nextMap;
    });
  };

  const handleFocusInputChange = (raceId: string, raw: string, detail: RaceDetail | null) => {
    setFocusInputMap((prev) => ({ ...prev, [raceId]: raw }));
    const validGates = new Set(
      (detail?.runners || []).filter((r) => !r.scratched).map((r) => r.gate)
    );
    const parsed = parseFocusGatesInput(raw, validGates);
    setFocusGatesMap((prev) => {
      const nextMap = { ...prev, [raceId]: parsed };
      if (!parsed.length) delete nextMap[raceId];
      persistFocusMap(selectedDate, nextMap);
      return nextMap;
    });
  };

  const handleClearFocus = (raceId: string) => {
    setFocusInputMap((prev) => ({ ...prev, [raceId]: '' }));
    setFocusGatesMap((prev) => {
      const next = { ...prev };
      delete next[raceId];
      persistFocusMap(selectedDate, next);
      return next;
    });
  };

  const handleCopyRace = async (race: ScheduleRace, flowLine: string, paceLine: string) => {
    const text = `[${race.raceNumber}R ${race.trackName} ${race.raceNumber}경주 · ${race.grade} · ${race.distance}m]\n구도: ${flowLine}\n전개: ${paceLine}`;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(race.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === race.id ? null : cur)), 1800);
    } catch {
      showToast('클립보드 복사에 실패했습니다.');
    }
  };

  const handleCopyAll = async () => {
    if (!briefingRows.length) return;
    const txt = buildBriefingTxt(
      selectedDate,
      TRACK_LABELS[trackFilter],
      briefingRows.map((r) => ({ race: r.race, briefing: r.briefing }))
    );
    try {
      await navigator.clipboard.writeText(txt);
      showToast(`${briefingRows.length}경주 브리핑 전체를 복사했습니다.`);
    } catch {
      showToast('클립보드 복사에 실패했습니다.');
    }
  };

  const handleDownloadHtml = () => {
    if (!briefingRows.length) return;
    const shortDate = selectedDate ? selectedDate.slice(2) : 'brief';
    const html = buildBriefingHtml(
      selectedDate,
      TRACK_LABELS[trackFilter],
      briefingRows.map((r) => ({ race: r.race, briefing: r.briefing }))
    );
    triggerDownloadFile(`경주구도_${shortDate}.html`, html, 'text/html;charset=utf-8');
    showToast(`경주구도_${shortDate}.html 저장 완료`);
  };

  const handleDownloadTxt = () => {
    if (!briefingRows.length) return;
    const shortDate = selectedDate ? selectedDate.slice(2) : 'brief';
    const txt = buildBriefingTxt(
      selectedDate,
      TRACK_LABELS[trackFilter],
      briefingRows.map((r) => ({ race: r.race, briefing: r.briefing }))
    );
    triggerDownloadFile(`경주구도_${shortDate}.txt`, txt, 'text/plain;charset=utf-8');
    showToast(`경주구도_${shortDate}.txt 저장 완료`);
  };

  const isBusy = loadingSchedule || loadingRaces;

  return (
    <div className="min-h-screen bg-[#111317] text-[#F3F5F8] pb-16">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[#242934] bg-[#111317]/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-[1060px] flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
          {/* Brand */}
          <h1 className="text-[18px] font-bold tracking-tight text-[#F3F5F8] whitespace-nowrap shrink-0">
            경주구도 브리핑
          </h1>

          {/* Track Filter */}
          <nav
            aria-label="경마장 선택"
            className="flex items-center gap-1 rounded-lg border border-[#2B303B] bg-[#161920] p-1"
          >
            {availableTracks.map((tk) => {
              const active = trackFilter === tk;
              return (
                <button
                  key={tk}
                  type="button"
                  onClick={() => setTrackFilter(tk)}
                  className={`px-3 py-1.5 text-[13px] font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'bg-[#252A35] text-[#E5B84B]'
                      : 'text-[#9AA3B2] hover:text-[#F3F5F8]'
                  }`}
                >
                  {TRACK_LABELS[tk]}
                </button>
              );
            })}
          </nav>

          {/* Date + Export HTML/TXT + Refresh */}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {schedule && schedule.availableDates.length > 0 && (
              <select
                aria-label="경주일 선택"
                value={selectedDate}
                onChange={(e) => {
                  const nextDate = e.target.value;
                  setSelectedDate(nextDate);
                  void loadDateFresh(nextDate);
                }}
                className="h-9 rounded-lg border border-[#2B303B] bg-[#1A1D24] px-3 text-[13px] font-medium text-[#F3F5F8] font-num cursor-pointer hover:border-[#3C4352]"
              >
                {schedule.availableDates.map((d) => (
                  <option key={d.date} value={d.date} className="bg-[#1A1D24] text-[#F3F5F8]">
                    {d.date.slice(0, 4)}-{d.date.slice(4, 6)}-{d.date.slice(6, 8)} ({d.dayOfWeek})
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              onClick={handleDownloadHtml}
              disabled={!briefingRows.length || loadingSchedule}
              title="현재 화면의 경주구도 예상을 HTML 파일로 저장"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#2B303B] bg-[#1A1D24] px-3 text-[12.5px] font-medium text-[#E6EBF2] transition-colors hover:border-[#3F4758] hover:bg-[#222630] disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FileCode2 className="h-3.5 w-3.5 text-[#E5B84B]" />
              <span>HTML 저장</span>
            </button>

            <button
              type="button"
              onClick={handleDownloadTxt}
              disabled={!briefingRows.length || loadingSchedule}
              title="현재 화면의 경주구도 예상을 TXT 파일로 저장"
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#2B303B] bg-[#1A1D24] px-3 text-[12.5px] font-medium text-[#E6EBF2] transition-colors hover:border-[#3F4758] hover:bg-[#222630] disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <FileText className="h-3.5 w-3.5 text-[#9AA3B2]" />
              <span>TXT 저장</span>
            </button>

            <button
              type="button"
              onClick={() => void loadDateFresh(selectedDate || undefined)}
              disabled={isBusy}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-[#E5B84B] px-3.5 text-[13px] font-semibold text-[#111317] transition-colors hover:bg-[#ECC562] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? 'animate-spin' : ''}`} />
              <span>출마표 새로고침</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-[1060px] px-4 pt-5 sm:px-6">
        {/* Quiet Metadata Strip */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-[#9AA3B2]">
          <div className="flex flex-wrap items-center gap-2 font-num">
            <span>{selectedDate ? formatDateKorean(selectedDate) : '마사회 일정 확인 중'}</span>
            <span aria-hidden="true">·</span>
            <span>{filteredRaces.length}경주</span>
            <span aria-hidden="true">·</span>
            <span>인기도 {popMatchedCount}/{filteredRaces.length} 반영</span>
            {refreshedAtMs && (
              <>
                <span aria-hidden="true">·</span>
                <span>최근 갱신 {formatKstTime(refreshedAtMs)}</span>
              </>
            )}
            {loadingRaces && totalToLoad > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[#E5B84B]">
                  출마표 수신 중 ({loadedCount}/{totalToLoad})
                </span>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={handleCopyAll}
            disabled={!briefingRows.length || loadingSchedule}
            className="inline-flex items-center gap-1.5 text-[12.5px] text-[#9AA3B2] transition-colors hover:text-[#F3F5F8] disabled:opacity-40 cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            <span>전체 텍스트 복사</span>
          </button>
        </div>

        {/* Toast */}
        {toastMsg && (
          <div className="mb-4 rounded-lg border border-[#3B3320] bg-[#1F1C14] px-4 py-2.5 text-[13px] text-[#E5B84B]">
            {toastMsg}
          </div>
        )}

        {/* Error */}
        {errorMsg && (
          <div className="mb-5 rounded-xl border border-[#4A262B] bg-[#211517] px-4 py-3.5 text-[13.5px] text-[#F2A6AE]">
            {errorMsg}
          </div>
        )}

        {/* Loading Skeleton */}
        {loadingSchedule ? (
          <div className="space-y-4">
            {[1, 2, 3].map((k) => (
              <div
                key={k}
                className="rounded-xl border border-[#2B303B] bg-[#1A1D24] p-5 animate-pulse"
              >
                <div className="h-5 w-48 rounded bg-[#262B36]" />
                <div className="mt-4 h-9 w-full rounded bg-[#222630]" />
                <div className="mt-4 h-4 w-11/12 rounded bg-[#222630]" />
                <div className="mt-2 h-4 w-4/5 rounded bg-[#222630]" />
              </div>
            ))}
          </div>
        ) : briefingRows.length === 0 ? (
          <div className="rounded-xl border border-[#2B303B] bg-[#1A1D24] px-6 py-14 text-center">
            <p className="text-[14.5px] text-[#9AA3B2]">
              선택한 조건에 표시할 경주 출마표가 없습니다.
            </p>
            <button
              type="button"
              onClick={() => void loadDateFresh(selectedDate || undefined)}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[#E5B84B] px-4 py-2 text-[13px] font-semibold text-[#111317] hover:bg-[#ECC562] cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>출마표 다시 불러오기</span>
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            {briefingRows.map(({ race, detail, focusGates, briefing }) => {
              const activeCount = briefing?.activeCount ?? race.runnerCount;
              const runners = detail?.runners || [];
              const inputValue = focusInputMap[race.id] ?? focusGates.join(', ');
              const isCopied = copiedId === race.id;

              return (
                <article
                  key={race.id}
                  className="overflow-hidden rounded-xl border border-[#2B303B] bg-[#1A1D24]"
                >
                  {/* Card Header */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#242934] px-4 py-3.5 sm:px-5">
                    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                      <span className="font-num text-[16px] font-bold text-[#E5B84B]">
                        {race.raceNumber}R
                      </span>
                      <h2 className="text-[15.5px] font-bold tracking-tight text-[#F3F5F8]">
                        {race.trackName} {race.raceNumber}경주
                      </h2>
                      <span className="text-[12.5px] text-[#9AA3B2] font-num">
                        {race.grade} · {race.distance}m · {activeCount}두 · {race.startTimeText}
                      </span>
                    </div>

                    <button
                      type="button"
                      disabled={!briefing}
                      onClick={() =>
                        briefing && handleCopyRace(race, briefing.flowLine, briefing.paceLine)
                      }
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[#2B303B] bg-[#14171D] px-3 text-[12px] font-medium text-[#D2D8E2] transition-colors hover:border-[#3F4758] hover:text-[#F3F5F8] disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {isCopied ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-[#E5B84B]" />
                          <span className="text-[#E5B84B]">복사됨</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5 text-[#9AA3B2]" />
                          <span>복사</span>
                        </>
                      )}
                    </button>
                  </div>

                  {/* Focus Horse Selector Row (1~2 horses) */}
                  <div className="flex flex-wrap items-center gap-2.5 border-b border-[#242934] bg-[#161920] px-4 py-3 sm:px-5">
                    <label
                      htmlFor={`focus-${race.id}`}
                      className="text-[12.5px] font-medium text-[#9AA3B2] whitespace-nowrap shrink-0"
                    >
                      언급 마번 (1~2두)
                    </label>

                    <input
                      id={`focus-${race.id}`}
                      type="text"
                      inputMode="text"
                      value={inputValue}
                      onChange={(e) => handleFocusInputChange(race.id, e.target.value, detail)}
                      placeholder="예: 2, 8"
                      className="h-8 w-24 rounded-md border border-[#2B303B] bg-[#111317] px-2.5 text-[13px] text-[#F3F5F8] placeholder-[#5A6373] font-num focus:border-[#E5B84B]"
                    />

                    {/* Quick Circled Gate Buttons */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {runners.length > 0 ? (
                        runners.map((runner) => {
                          const selected = focusGates.includes(runner.gate);
                          return (
                            <button
                              key={runner.gate}
                              type="button"
                              disabled={runner.scratched}
                              onClick={() => handleToggleGate(race.id, runner.gate)}
                              title={
                                runner.scratched
                                  ? `${toCircledGate(runner.gate)} ${runner.name} (출전취소)`
                                  : `${toCircledGate(runner.gate)} ${runner.name} (${runner.runningStyle})`
                              }
                              className={`h-7 w-7 rounded-full text-[12px] font-semibold font-num transition-colors cursor-pointer ${
                                runner.scratched
                                  ? 'border border-[#242934] bg-[#14171D] text-[#4C5462] line-through cursor-not-allowed'
                                  : selected
                                    ? 'bg-[#E5B84B] text-[#111317]'
                                    : 'border border-[#2E3442] bg-[#1A1D24] text-[#C6CDD9] hover:border-[#535D73] hover:text-[#F3F5F8]'
                              }`}
                            >
                              {runner.gate}
                            </button>
                          );
                        })
                      ) : (
                        <span className="text-[12px] text-[#6C7686]">출전마 불러오는 중...</span>
                      )}
                    </div>

                    {briefing && briefing.focusRunners.length > 0 && (
                      <div className="ml-auto flex items-center gap-2 text-[12.5px]">
                        <span className="text-[#E5B84B] font-medium">
                          {briefing.focusRunners.map((r) => fmtCircledHorse(r)).join(' · ')}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleClearFocus(race.id)}
                          title="언급 마번 초기화"
                          className="inline-flex items-center gap-1 text-[12px] text-[#848E9F] hover:text-[#F3F5F8] cursor-pointer"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>초기화</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Overview Body: 구도 & 전개 */}
                  <div className="divide-y divide-[#232833]">
                    {briefing ? (
                      <>
                        <div className="flex flex-col gap-1.5 px-4 py-3.5 sm:flex-row sm:gap-4 sm:px-5">
                          <span className="w-10 shrink-0 pt-0.5 text-[12.5px] font-semibold text-[#9AA3B2]">
                            구도
                          </span>
                          <p className="m-0 text-[14.5px] leading-[1.7] text-[#E6EBF2] break-keep">
                            {renderHighlightedProse(briefing.flowLine)}
                          </p>
                        </div>
                        <div className="flex flex-col gap-1.5 px-4 py-3.5 sm:flex-row sm:gap-4 sm:px-5">
                          <span className="w-10 shrink-0 pt-0.5 text-[12.5px] font-semibold text-[#9AA3B2]">
                            전개
                          </span>
                          <p className="m-0 text-[14.5px] leading-[1.7] text-[#E6EBF2] break-keep">
                            {renderHighlightedProse(briefing.paceLine)}
                          </p>
                        </div>
                      </>
                    ) : (
                      <div className="px-5 py-4 text-[13px] text-[#6C7686]">
                        마사회 출마표 데이터를 불러오는 중입니다...
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}
