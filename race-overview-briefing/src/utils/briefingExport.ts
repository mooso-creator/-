import type { ScheduleRace } from '../types/race.ts';
import type { RaceBriefingResult } from './overviewEngine.ts';
import { fmtCircledHorse } from './overviewEngine.ts';

export interface ExportBriefingRow {
  race: ScheduleRace;
  briefing: RaceBriefingResult | null;
}

function escapeHtml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function highlightCircledHorsesHtml(text: string): string {
  const escaped = escapeHtml(text);
  return escaped.replace(
    /([\u2460-\u2473][가-힣A-Za-z0-9]+)/g,
    '<span class="horse-hl">$1</span>'
  );
}

export function formatDateKorean(ymd: string): string {
  if (!ymd || ymd.length !== 8) return ymd;
  const y = Number(ymd.slice(0, 4));
  const m = Number(ymd.slice(4, 6));
  const d = Number(ymd.slice(6, 8));
  const days = ['일', '월', '화', '수', '목', '금', '토'];
  const dow = days[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] || '';
  return `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)} (${dow})`;
}

export function buildBriefingTxt(
  rcDate: string,
  trackFilterLabel: string,
  rows: ExportBriefingRow[]
): string {
  const header = `${formatDateKorean(rcDate)} 경주구도 브리핑 (${trackFilterLabel} · ${rows.length}경주)`;
  const sep = '============================================================';
  const blocks = rows.map(({ race, briefing }) => {
    const activeCount = briefing?.activeCount ?? race.runnerCount;
    const focusLine =
      briefing && briefing.focusRunners.length
        ? `\n언급: ${briefing.focusRunners.map((r) => fmtCircledHorse(r)).join(', ')}`
        : '';
    const flow = briefing?.flowLine || '출마표 데이터를 불러오지 못했습니다.';
    const pace = briefing?.paceLine || '';
    return [
      `[${race.raceNumber}R ${race.trackName} ${race.raceNumber}경주 · ${race.grade} · ${race.distance}m · ${activeCount}두 · ${race.startTimeText}]${focusLine}`,
      `구도: ${flow}`,
      pace ? `전개: ${pace}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  });
  return [header, sep, '', blocks.join('\n\n------------------------------------------------------------\n\n'), ''].join('\n');
}

export function buildBriefingHtml(
  rcDate: string,
  trackFilterLabel: string,
  rows: ExportBriefingRow[]
): string {
  const dateLabel = formatDateKorean(rcDate);
  const title = `${dateLabel} 경주구도 브리핑`;
  const cardsHtml = rows
    .map(({ race, briefing }) => {
      const activeCount = briefing?.activeCount ?? race.runnerCount;
      const focusHtml =
        briefing && briefing.focusRunners.length
          ? `<div class="focus-line"><span class="row-k">언급</span><span class="focus-val">${briefing.focusRunners
              .map((r) => `<span class="horse-hl">${escapeHtml(fmtCircledHorse(r))}</span>`)
              .join(' · ')}</span></div>`
          : '';
      const flowHtml = briefing
        ? highlightCircledHorsesHtml(briefing.flowLine)
        : '<span class="muted">출마표 데이터를 불러오지 못했습니다.</span>';
      const paceHtml = briefing
        ? highlightCircledHorsesHtml(briefing.paceLine)
        : '';

      return `
      <article class="card">
        <div class="card-head">
          <div class="card-title">
            <span class="rno">${race.raceNumber}R</span>
            <span class="tname">${escapeHtml(race.trackName)} ${race.raceNumber}경주</span>
          </div>
          <div class="card-meta">${escapeHtml(race.grade)} · ${race.distance}m · ${activeCount}두 · ${escapeHtml(race.startTimeText)}</div>
        </div>
        ${focusHtml}
        <div class="row">
          <span class="row-k">구도</span>
          <p class="row-v">${flowHtml}</p>
        </div>
        ${paceHtml ? `<div class="row"><span class="row-k">전개</span><p class="row-v">${paceHtml}</p></div>` : ''}
      </article>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 28px 16px 48px;
      background: #111317;
      color: #f3f5f8;
      font-family: 'Noto Sans KR', -apple-system, BlinkMacSystemFont, sans-serif;
      line-height: 1.7;
    }
    .wrap { max-width: 880px; margin: 0 auto; }
    .top {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 10px;
      padding-bottom: 16px;
      margin-bottom: 20px;
      border-bottom: 1px solid #2b303b;
    }
    .top h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
    .top .sub { font-size: 13px; color: #9aa3b2; }
    .card {
      background: #1a1d24;
      border: 1px solid #2b303b;
      border-radius: 12px;
      margin-bottom: 14px;
      overflow: hidden;
    }
    .card-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 14px 18px;
      border-bottom: 1px solid #262b36;
    }
    .card-title { display: flex; align-items: baseline; gap: 10px; }
    .rno { color: #e5b84b; font-weight: 700; font-size: 16px; font-variant-numeric: tabular-nums; }
    .tname { font-weight: 700; font-size: 15.5px; color: #f3f5f8; }
    .card-meta { font-size: 12.5px; color: #9aa3b2; font-variant-numeric: tabular-nums; }
    .focus-line {
      display: flex;
      gap: 14px;
      padding: 10px 18px;
      border-bottom: 1px solid #232833;
      font-size: 13.5px;
      background: #161920;
    }
    .row {
      display: flex;
      gap: 14px;
      padding: 13px 18px;
      border-bottom: 1px solid #232833;
    }
    .row:last-child { border-bottom: none; }
    .row-k {
      flex: 0 0 38px;
      font-size: 12.5px;
      font-weight: 600;
      color: #9aa3b2;
      padding-top: 2px;
    }
    .row-v { margin: 0; font-size: 14.5px; color: #e8ecf2; word-break: keep-all; }
    .horse-hl { color: #e5b84b; font-weight: 600; }
    .muted { color: #8b95a5; }
    @media (max-width: 600px) {
      body { padding: 18px 12px 36px; }
      .row { flex-direction: column; gap: 4px; padding: 12px 14px; }
      .card-head { padding: 12px 14px; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="top">
      <h1>${escapeHtml(title)}</h1>
      <div class="sub">${escapeHtml(trackFilterLabel)} · ${rows.length}경주</div>
    </header>
    ${cardsHtml}
  </div>
</body>
</html>`;
}

export function triggerDownloadFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
