import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { getKraRaceDetail, getKraSchedule } from './server/kraService.ts';
import { getGumvitPopularityForDate } from './server/gumvitService.ts';
import type { MeetCode } from './src/types/race.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // 1. KRA Race Schedule (supports fresh=1 to always bypass server cache)
  app.get('/api/kra/schedule', async (req, res) => {
    try {
      const dateParam = typeof req.query.date === 'string' ? req.query.date.trim() : undefined;
      if (dateParam && !/^\d{8}$/.test(dateParam)) {
        res.status(400).json({ error: '날짜 형식이 올바르지 않습니다. (YYYYMMDD)' });
        return;
      }
      const force = req.query.fresh === '1' || req.query.force === '1';
      const data = await getKraSchedule(dateParam, force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(data);
    } catch (err) {
      const message = err instanceof Error ? err.message : '한국마사회 경주 일정을 불러오지 못했습니다.';
      res.status(502).json({ error: message });
    }
  });

  // 2. KRA Race Detail (supports fresh=1 to always fetch live start list, scratches, jockey changes, medical flags)
  app.get('/api/kra/race', async (req, res) => {
    try {
      const meet = Number(req.query.meet) as MeetCode;
      const rcDate = String(req.query.rcDate || '').trim();
      const rcNo = Number(req.query.rcNo);
      const force = req.query.fresh === '1' || req.query.force === '1';

      if (![1, 2, 3, 4].includes(meet) || !/^\d{8}$/.test(rcDate) || !Number.isInteger(rcNo) || rcNo < 1 || rcNo > 30) {
        res.status(400).json({ error: '경주 조회 파라미터가 올바르지 않습니다.' });
        return;
      }

      const detail = await getKraRaceDetail(meet, rcDate, rcNo, force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(detail);
    } catch (err) {
      const message = err instanceof Error ? err.message : '출마표 상세를 불러오지 못했습니다.';
      res.status(502).json({ error: message });
    }
  });

  // 3. Gumvit Combined Popularity (검빛전문위원 + 통합인기도 합산)
  app.get('/api/gumvit/popularity', async (req, res) => {
    try {
      const rcDate = String(req.query.rcDate || '').trim();
      if (!/^\d{8}$/.test(rcDate)) {
        res.status(400).json({ error: '날짜 형식이 올바르지 않습니다. (YYYYMMDD)' });
        return;
      }
      const force = req.query.force === '1' || req.query.fresh === '1';
      const schedule = await getKraSchedule(rcDate, false);
      const races = (schedule.races || []).filter((r) => r.rcDate === rcDate);
      const payload = await getGumvitPopularityForDate(rcDate, races, force);
      res.setHeader('Cache-Control', 'no-store');
      res.json(payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : '검빛 인기도를 불러오지 못했습니다.';
      res.status(502).json({ error: message });
    }
  });

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Race Overview Briefing server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
