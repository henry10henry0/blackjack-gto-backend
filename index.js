// blackjack-backend/index.js
// 輕量化零依賴 REST API Server（專為樹莓派設計，支援跨網域 GitHub Pages 前端）

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CONFIG } from './config.js';
import { createDatabase, getTaipeiDateString } from './db.js';
import { signSessionToken, verifySessionToken, verifyGoogleIdToken } from './auth.js';
import {
  SurvivalBlackjackGame,
  serializeGame,
  deserializeGame,
  buildClientTableState,
  summarizeRoundForLog,
  roundCents,
} from './gameEngine.js';
import {
  CHALLENGE_CARDS,
  ChallengeBlackjackGame,
  serializeChallengeGame,
  deserializeChallengeGame,
  buildChallengeClientState,
  summarizeChallengeRoundForLog,
} from './challengeEngine.js';

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function resolveCorsOrigin(reqOrigin, allowedConfig) {
  if (!allowedConfig || allowedConfig === '*') return '*';
  const list = allowedConfig.split(',').map((s) => s.trim()).filter(Boolean);
  if (reqOrigin && list.includes(reqOrigin)) return reqOrigin;
  return list[0] || '*';
}

const BACKEND_DIR = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_HTML_PATH = path.join(BACKEND_DIR, 'admin.html');

function timingSafeCompare(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(html);
}

export function createSurvivalApp(customConfig = {}, deps = {}) {
  const cfg = { ...CONFIG, ...customConfig };
  const db = deps.db || createDatabase(cfg.DB_PATH);
  const getToday = deps.getToday || (() => getTaipeiDateString());
  const googleVerifier = deps.verifyGoogleIdToken || verifyGoogleIdToken;

  // Per-user 非同步操作鎖，防止連點雙擊造成併發扣款或重複結算
  const userLocks = new Map();
  function withUserLock(userId, fn) {
    const prev = userLocks.get(userId) || Promise.resolve();
    const next = prev.then(fn, fn);
    const cleanup = next.finally(() => {
      if (userLocks.get(userId) === cleanup) {
        userLocks.delete(userId);
      }
    });
    userLocks.set(userId, cleanup);
    return next;
  }

  function sendJson(req, res, statusCode, payload) {
    const origin = resolveCorsOrigin(req.headers.origin, cfg.ALLOWED_ORIGIN);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Vary': 'Origin',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  }

  function authenticate(req) {
    const authHeader = req.headers.authorization || '';
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) return null;
    const payload = verifySessionToken(match[1], cfg.JWT_SECRET);
    if (!payload || !payload.uid) return null;
    return db.getUserById(payload.uid);
  }

  const DAILY_MAX_RUNS = cfg.DAILY_MAX_RUNS || 3;

  function formatChallengeRunResponse(run, game) {
    if (!run) {
      return {
        hasRun: false,
        canStart: true,
        run: null,
        table: null,
        cardCatalog: CHALLENGE_CARDS,
      };
    }
    const isActive = run.status === 'active';
    const tableState = game ? buildChallengeClientState(game) : null;
    return {
      hasRun: true,
      canStart: !isActive,
      run: {
        id: run.id,
        playDate: run.play_date,
        status: run.status,
        balance: run.balance,
        peakBalance: run.peak_balance,
        handsPlayed: run.hands_played,
        cardsUsed: run.cards_used,
        startedAt: run.started_at,
        endedAt: run.ended_at,
      },
      table: tableState,
      cardCatalog: CHALLENGE_CARDS,
    };
  }

  function persistChallengeState(run, game, { roundSettled = false, checkBust = true } = {}) {
    const now = new Date().toISOString();
    const nextPeak = Math.max(run.peak_balance, game.bankroll);

    if (roundSettled) {
      const logSummary = summarizeChallengeRoundForLog(game);
      db.insertChallengeHandLog({
        runId: run.id,
        handNo: game.handsPlayed,
        minBet: logSummary.minBet,
        bet: logSummary.bet,
        outcome: logSummary.outcome,
        netDelta: logSummary.netDelta,
        balanceAfter: logSummary.balanceAfter,
        detail: logSummary.detail,
      });
    }

    const isBusted =
      checkBust &&
      game.phase !== 'milestone' &&
      game.phase !== 'rescue' &&
      game.bankroll < game.getMinBet();
    const nextStatus = isBusted ? 'busted' : 'active';
    if (isBusted) {
      game.statusMessage = `籌碼 ($${game.bankroll}) 低於目前底注 ($${game.getMinBet()})，挑戰結束！本次存活 ${game.handsPlayed} 手`;
    }

    const updatedRun = db.updateChallengeRun(run.id, {
      status: nextStatus,
      balance: game.bankroll,
      peakBalance: nextPeak,
      handsPlayed: game.handsPlayed,
      cardsUsed: game.cardsUsedCount,
      gameStateJson: serializeChallengeGame(game),
      endedAt: isBusted ? now : null,
    });
    return updatedRun;
  }

  function formatRunResponse(run, game, todaySummary = null) {
    const runsUsedToday = todaySummary ? todaySummary.count : (run ? 1 : 0);
    const hasCashedOutToday = Boolean(todaySummary?.hasCashedOut || run?.status === 'cashed_out');
    const runsRemainingToday = hasCashedOutToday ? 0 : Math.max(0, DAILY_MAX_RUNS - runsUsedToday);
    const canStartToday = (!run || run.status !== 'active') && !hasCashedOutToday && runsUsedToday < DAILY_MAX_RUNS;

    if (!run) {
      return {
        hasRun: false,
        canStartToday,
        dailyMaxRuns: DAILY_MAX_RUNS,
        runsUsedToday,
        runsRemainingToday,
        hasCashedOutToday,
        rules: {
          initialBalance: cfg.INITIAL_BALANCE,
          minBet: cfg.MIN_BET,
          minHandsForCashout: cfg.MIN_HANDS_FOR_CASHOUT,
        },
        run: null,
        table: null,
      };
    }

    const g = game || deserializeGame(run.game_state_json);
    const inHand = g.phase === 'insurance' || g.phase === 'player';
    const canCashout =
      run.status === 'active' &&
      run.hands_played >= cfg.MIN_HANDS_FOR_CASHOUT &&
      !inHand;

    const effectiveMinBet = run.balance > 0 ? Math.min(cfg.MIN_BET, run.balance) : cfg.MIN_BET;

    return {
      hasRun: true,
      canStartToday,
      dailyMaxRuns: DAILY_MAX_RUNS,
      runsUsedToday,
      runsRemainingToday,
      hasCashedOutToday,
      rules: {
        initialBalance: cfg.INITIAL_BALANCE,
        minBet: cfg.MIN_BET,
        effectiveMinBet,
        minHandsForCashout: cfg.MIN_HANDS_FOR_CASHOUT,
      },
      run: {
        id: run.id,
        playDate: run.play_date,
        status: run.status,
        balance: run.balance,
        peakBalance: run.peak_balance,
        finalBalance: run.final_balance,
        handsPlayed: run.hands_played,
        canCashout,
        handsRemainingForCashout: Math.max(0, cfg.MIN_HANDS_FOR_CASHOUT - run.hands_played),
        startedAt: run.started_at,
        endedAt: run.ended_at,
      },
      table: buildClientTableState(g),
    };
  }

  function persistAfterRoundMutation(run, game, wasSettledBefore) {
    let status = run.status;
    let handsPlayed = run.hands_played;
    let peakBalance = run.peak_balance;
    let finalBalance = run.final_balance;
    let endedAt = run.ended_at;

    const justSettled = !wasSettledBefore && game.phase === 'settled';
    if (justSettled) {
      handsPlayed += 1;
      if (game.bankroll > peakBalance) {
        peakBalance = game.bankroll;
      }

      const log = summarizeRoundForLog(game);
      db.insertHandLog({
        runId: run.id,
        handNo: handsPlayed,
        bet: log.bet,
        outcome: log.outcome,
        netDelta: log.netDelta,
        balanceAfter: log.balanceAfter,
        detailJson: log.detailJson,
      });

      if (game.bankroll <= 0) {
        status = 'busted';
        finalBalance = 0;
        endedAt = new Date().toISOString();
      }
    }

    db.updateDailyRun(run.id, {
      status,
      balance: game.bankroll,
      peakBalance,
      finalBalance,
      handsPlayed,
      gameStateJson: serializeGame(game),
      endedAt,
    });

    return db.getRunByUserAndDate(run.user_id, run.play_date);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      if (req.method === 'OPTIONS') {
        const origin = resolveCorsOrigin(req.headers.origin, cfg.ALLOWED_ORIGIN);
        res.writeHead(204, {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Max-Age': '86400',
          'Vary': 'Origin',
        });
        res.end();
        return;
      }

      // 後台管理網站靜態頁
      if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
        const html = fs.readFileSync(ADMIN_HTML_PATH, 'utf8');
        return sendHtml(res, 200, html);
      }

      // 後台管理 API（需於 .env 設定 ADMIN_PASSWORD）
      if (pathname.startsWith('/api/admin/')) {
        if (!cfg.ADMIN_PASSWORD) {
          return sendJson(req, res, 503, { error: '伺服器尚未設定 ADMIN_PASSWORD，後台功能已停用' });
        }

        if (req.method === 'POST' && pathname === '/api/admin/login') {
          const body = await readJsonBody(req);
          const pwd = String(body.password || '');
          if (!pwd || !timingSafeCompare(pwd, cfg.ADMIN_PASSWORD)) {
            return sendJson(req, res, 401, { error: '管理員密碼錯誤' });
          }
          const token = signSessionToken({ role: 'admin' }, cfg.JWT_SECRET, 60 * 60 * 24);
          return sendJson(req, res, 200, { token });
        }

        // 其餘 /api/admin/* 皆需有效管理員 JWT
        const authHeader = req.headers.authorization || '';
        const match = /^Bearer\s+(.+)$/i.exec(authHeader);
        const adminPayload = match ? verifySessionToken(match[1].trim(), cfg.JWT_SECRET) : null;
        if (!adminPayload || adminPayload.role !== 'admin') {
          return sendJson(req, res, 401, { error: '管理員未登入或登入已過期' });
        }

        const today = getToday();
        if (req.method === 'GET' && pathname === '/api/admin/overview') {
          const stats = db.getAdminOverview(today);
          const mem = process.memoryUsage();
          return sendJson(req, res, 200, {
            serverDate: today,
            nodeVersion: process.version,
            uptimeSeconds: Math.floor(process.uptime()),
            memoryRssMb: Number((mem.rss / 1024 / 1024).toFixed(1)),
            memoryHeapMb: Number((mem.heapUsed / 1024 / 1024).toFixed(1)),
            ...stats,
          });
        }

        if (req.method === 'GET' && pathname === '/api/admin/users') {
          const search = url.searchParams.get('search') || '';
          const limit = url.searchParams.get('limit') || 100;
          return sendJson(req, res, 200, { users: db.getAdminUsers({ search, limit }) });
        }

        if (req.method === 'GET' && pathname === '/api/admin/runs') {
          const date = url.searchParams.get('date') || '';
          const status = url.searchParams.get('status') || '';
          const limit = url.searchParams.get('limit') || 100;
          return sendJson(req, res, 200, { runs: db.getAdminRuns({ date, status, limit }) });
        }

        if (req.method === 'GET' && pathname === '/api/admin/hands') {
          const runId = url.searchParams.get('runId');
          const limit = url.searchParams.get('limit') || 100;
          return sendJson(req, res, 200, { hands: db.getAdminHandLogs({ runId, limit }) });
        }

        if (req.method === 'GET' && pathname === '/api/admin/errors') {
          const limit = url.searchParams.get('limit') || 100;
          return sendJson(req, res, 200, { errors: db.getAdminErrorLogs({ limit }) });
        }

        if (req.method === 'DELETE' && pathname === '/api/admin/errors') {
          db.clearAdminErrorLogs();
          return sendJson(req, res, 200, { ok: true });
        }

        return sendJson(req, res, 404, { error: '找不到此後台 API 路徑' });
      }

      // 每次請求順手將跨日未結算的舊局自動歸零
      const today = getToday();
      db.expireOldActiveRuns(today);

      // 1. 健康檢查與公開設定
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(req, res, 200, {
          ok: true,
          serverDate: today,
          timezone: 'Asia/Taipei (UTC+8)',
          googleClientId: cfg.GOOGLE_CLIENT_ID || null,
          rules: {
            initialBalance: cfg.INITIAL_BALANCE,
            minBet: cfg.MIN_BET,
            minHandsForCashout: cfg.MIN_HANDS_FOR_CASHOUT,
          },
        });
      }

      // 2. Google 一鍵登入
      if (req.method === 'POST' && pathname === '/api/auth/google') {
        const body = await readJsonBody(req);
        const profile = await googleVerifier(body.idToken, cfg.GOOGLE_CLIENT_ID);
        const user = db.upsertUser(profile);
        const token = signSessionToken({ uid: user.id }, cfg.JWT_SECRET, cfg.TOKEN_TTL_SECONDS);
        return sendJson(req, res, 200, {
          token,
          user: {
            id: user.id,
            displayName: user.display_name,
            avatarUrl: user.avatar_url,
          },
        });
      }

      // 3. 公開排行榜（今日榜 + 歷史最高單日榜）
      if (req.method === 'GET' && pathname === '/api/leaderboard') {
        const queryDate = url.searchParams.get('date') || today;
        const daily = db.getDailyLeaderboard(queryDate, 50);
        const allTime = db.getAllTimeLeaderboard(50);
        return sendJson(req, res, 200, {
          playDate: queryDate,
          serverDate: today,
          activePlayersToday: daily.activeCount,
          today: daily.entries,
          allTime,
        });
      }

      // 3b. 挑戰模式公開排行榜（今日榜 + 歷史總榜）
      if (req.method === 'GET' && pathname === '/api/challenge/leaderboard') {
        const queryDate = url.searchParams.get('date') || today;
        const limit = Number(url.searchParams.get('limit')) || 50;
        const todayEntries = db.getChallengeDailyLeaderboard(queryDate, limit);
        const allTimeEntries = db.getChallengeAllTimeLeaderboard(limit);
        return sendJson(req, res, 200, {
          playDate: queryDate,
          serverDate: today,
          today: todayEntries,
          allTime: allTimeEntries,
        });
      }

      // --- 以下端點皆需登入 ---
      const user = authenticate(req);
      if (!user) {
        return sendJson(req, res, 401, { error: '請先登入 Google 帳號' });
      }

      // 5. 取得當前登入者資訊
      if (req.method === 'GET' && pathname === '/api/auth/me') {
        return sendJson(req, res, 200, {
          user: {
            id: user.id,
            displayName: user.display_name,
            avatarUrl: user.avatar_url,
          },
          serverDate: today,
        });
      }

      // 6. 取得今日生存局狀態（支援斷線無縫續玩）
      if (req.method === 'GET' && pathname === '/api/survival/today') {
        const run = db.getRunByUserAndDate(user.id, today);
        const summary = db.getTodayRunsSummary(user.id, today);
        return sendJson(req, res, 200, {
          serverDate: today,
          ...formatRunResponse(run, null, summary),
        });
      }

      // 7. 個人歷史戰績
      if (req.method === 'GET' && pathname === '/api/survival/history') {
        const history = db.getUserHistory(user.id, 60);
        return sendJson(req, res, 200, { history });
      }

      // 8. 開啟今日生存局（一人一天最多 3 次，選擇見好就收即結束）
      if (req.method === 'POST' && pathname === '/api/survival/start') {
        return await withUserLock(user.id, async () => {
          const existing = db.getRunByUserAndDate(user.id, today);
          const summary = db.getTodayRunsSummary(user.id, today);
          if (existing && existing.status === 'active') {
            return sendJson(req, res, 409, {
              error: '今日生存局已在進行中',
              ...formatRunResponse(existing, null, summary),
            });
          }
          if (summary.hasCashedOut) {
            return sendJson(req, res, 409, {
              error: '今日已選擇「見好就收」並鎖定成績，請明天 00:00 後再來！',
              ...formatRunResponse(existing, null, summary),
            });
          }
          if (summary.count >= DAILY_MAX_RUNS) {
            return sendJson(req, res, 409, {
              error: `今日 ${DAILY_MAX_RUNS} 次生存挑戰機會已用完，請明天 00:00 後再來！`,
              ...formatRunResponse(existing, null, summary),
            });
          }

          const game = new SurvivalBlackjackGame(cfg.INITIAL_BALANCE);
          const run = db.createDailyRun({
            userId: user.id,
            playDate: today,
            initialBalance: cfg.INITIAL_BALANCE,
            gameStateJson: serializeGame(game),
          });
          const updatedSummary = db.getTodayRunsSummary(user.id, today);
          return sendJson(req, res, 201, {
            serverDate: today,
            ...formatRunResponse(run, game, updatedSummary),
          });
        });
      }

      // 9. 下注並發牌
      if (req.method === 'POST' && pathname === '/api/survival/bet') {
        const body = await readJsonBody(req);
        return await withUserLock(user.id, async () => {
          const run = db.getRunByUserAndDate(user.id, today);
          if (!run) {
            return sendJson(req, res, 404, { error: '尚未開始今日生存局' });
          }
          if (run.status !== 'active') {
            return sendJson(req, res, 409, { error: '今日生存局已結束，無法繼續下注' });
          }

          const game = deserializeGame(run.game_state_json);
          const effectiveMinBet = Math.min(cfg.MIN_BET, game.bankroll);
          const amount = roundCents(Number(body.amount));

          if (!Number.isFinite(amount) || amount < effectiveMinBet) {
            return sendJson(req, res, 400, { error: `最低下注金額為 $${effectiveMinBet}` });
          }
          if (amount > game.bankroll) {
            return sendJson(req, res, 400, { error: '下注金額超過目前餘額' });
          }

          const result = game.placeBetAndDeal(amount);
          if (!result.ok) {
            return sendJson(req, res, 400, { error: result.error });
          }

          const updatedRun = persistAfterRoundMutation(run, game, false);
          const summary = db.getTodayRunsSummary(user.id, today);
          return sendJson(req, res, 200, {
            serverDate: today,
            ...formatRunResponse(updatedRun, game, summary),
          });
        });
      }

      // 10. 玩家行動（hit / stand / double / split / insurance / no_insurance）
      if (req.method === 'POST' && pathname === '/api/survival/action') {
        const body = await readJsonBody(req);
        return await withUserLock(user.id, async () => {
          const run = db.getRunByUserAndDate(user.id, today);
          if (!run || run.status !== 'active') {
            return sendJson(req, res, 409, { error: '目前沒有進行中的今日生存局' });
          }

          const game = deserializeGame(run.game_state_json);
          const wasSettledBefore = game.phase === 'settled';
          const action = String(body.action || '');

          let ok = false;
          if (action === 'insurance') ok = game.resolveInsurance(true);
          else if (action === 'no_insurance') ok = game.resolveInsurance(false);
          else if (action === 'hit') ok = game.hit();
          else if (action === 'stand') ok = game.stand();
          else if (action === 'double') ok = game.doubleDown();
          else if (action === 'split') ok = game.split();
          else {
            return sendJson(req, res, 400, { error: `不支援的動作：${action}` });
          }

          if (!ok) {
            return sendJson(req, res, 400, { error: '目前狀態無法執行此動作' });
          }

          const updatedRun = persistAfterRoundMutation(run, game, wasSettledBefore);
          const summary = db.getTodayRunsSummary(user.id, today);
          return sendJson(req, res, 200, {
            serverDate: today,
            ...formatRunResponse(updatedRun, game, summary),
          });
        });
      }

      // 11. 主動「見好就收」鎖定結算上榜
      if (req.method === 'POST' && pathname === '/api/survival/cashout') {
        return await withUserLock(user.id, async () => {
          const run = db.getRunByUserAndDate(user.id, today);
          if (!run || run.status !== 'active') {
            return sendJson(req, res, 409, { error: '目前沒有進行中的今日生存局' });
          }

          const game = deserializeGame(run.game_state_json);
          if (game.phase === 'insurance' || game.phase === 'player') {
            return sendJson(req, res, 400, { error: '請先打完目前這手牌再鎖定結算' });
          }
          if (run.hands_played < cfg.MIN_HANDS_FOR_CASHOUT) {
            return sendJson(req, res, 400, {
              error: `至少需打滿 ${cfg.MIN_HANDS_FOR_CASHOUT} 手才能鎖定結算（目前已打 ${run.hands_played} 手）`,
            });
          }

          const now = new Date().toISOString();
          db.updateDailyRun(run.id, {
            status: 'cashed_out',
            balance: game.bankroll,
            peakBalance: Math.max(run.peak_balance, game.bankroll),
            finalBalance: game.bankroll,
            handsPlayed: run.hands_played,
            gameStateJson: serializeGame(game),
            endedAt: now,
          });

          const updatedRun = db.getRunByUserAndDate(user.id, today);
          const summary = db.getTodayRunsSummary(user.id, today);
          return sendJson(req, res, 200, {
            serverDate: today,
            ...formatRunResponse(updatedRun, game, summary),
          });
        });
      }

      // ============================================================
      // 挑戰模式（Challenge Mode）API
      // ============================================================

      if (req.method === 'GET' && pathname === '/api/challenge/current') {
        const run = db.getActiveChallengeRun(user.id) || db.getLatestChallengeRun(user.id);
        const game = run ? deserializeChallengeGame(run.game_state_json) : null;
        return sendJson(req, res, 200, {
          serverDate: today,
          ...formatChallengeRunResponse(run, game),
        });
      }

      if (req.method === 'GET' && pathname === '/api/challenge/history') {
        const limit = Number(url.searchParams.get('limit')) || 30;
        const history = db.getChallengeUserHistory(user.id, limit);
        return sendJson(req, res, 200, { history });
      }

      if (req.method === 'POST' && pathname === '/api/challenge/start') {
        return await withUserLock(user.id, async () => {
          const active = db.getActiveChallengeRun(user.id);
          if (active) {
            return sendJson(req, res, 409, { error: '已有進行中的挑戰局，請繼續完成' });
          }
          const game = new ChallengeBlackjackGame(1000);
          const run = db.createChallengeRun({
            userId: user.id,
            playDate: today,
            balance: game.bankroll,
            gameStateJson: serializeChallengeGame(game),
          });
          return sendJson(req, res, 200, {
            serverDate: today,
            ...formatChallengeRunResponse(run, game),
          });
        });
      }

      if (req.method === 'POST' && pathname === '/api/challenge/bet') {
        return await withUserLock(user.id, async () => {
          const run = db.getActiveChallengeRun(user.id);
          if (!run) {
            return sendJson(req, res, 409, { error: '目前沒有進行中的挑戰局，請先開始挑戰' });
          }
          const body = await readJsonBody(req);
          const game = deserializeChallengeGame(run.game_state_json);
          const resDeal = game.placeBetAndDeal(body.amount);
          if (!resDeal.ok) {
            return sendJson(req, res, 400, { error: resDeal.error });
          }
          const updatedRun = persistChallengeState(run, game, {
            roundSettled: Boolean(resDeal.roundSettled),
            checkBust: Boolean(resDeal.roundSettled),
          });
          return sendJson(req, res, 200, {
            serverDate: today,
            ...formatChallengeRunResponse(updatedRun, game),
          });
        });
      }

      if (req.method === 'POST' && pathname === '/api/challenge/action') {
        return await withUserLock(user.id, async () => {
          const run = db.getActiveChallengeRun(user.id);
          if (!run) {
            return sendJson(req, res, 409, { error: '目前沒有進行中的挑戰局' });
          }
          const body = await readJsonBody(req);
          const action = String(body.action || '').toLowerCase();
          const game = deserializeChallengeGame(run.game_state_json);

          let resAct;
          if (action === 'hit') resAct = game.hit();
          else if (action === 'stand') resAct = game.stand();
          else if (action === 'double') resAct = game.double();
          else if (action === 'split') resAct = game.split();
          else if (action === 'continue_ace_check') resAct = game.resolveAceCheck();
          else return sendJson(req, res, 400, { error: '不支援的操作類型' });

          if (!resAct.ok) {
            return sendJson(req, res, 400, { error: resAct.error });
          }
          const updatedRun = persistChallengeState(run, game, {
            roundSettled: Boolean(resAct.roundSettled),
            checkBust: Boolean(resAct.roundSettled),
          });
          return sendJson(req, res, 200, {
            serverDate: today,
            ...formatChallengeRunResponse(updatedRun, game),
          });
        });
      }

      if (req.method === 'POST' && pathname === '/api/challenge/use-card') {
        return await withUserLock(user.id, async () => {
          const run = db.getActiveChallengeRun(user.id);
          if (!run) {
            return sendJson(req, res, 409, { error: '目前沒有進行中的挑戰局' });
          }
          const body = await readJsonBody(req);
          const game = deserializeChallengeGame(run.game_state_json);
          const resCard = game.useSkillCard(body.bagIndex, { rank: body.rank });
          if (!resCard.ok) {
            return sendJson(req, res, 400, { error: resCard.error });
          }
          const updatedRun = persistChallengeState(run, game, {
            roundSettled: Boolean(resCard.roundSettled),
            checkBust: Boolean(resCard.roundSettled),
          });
          return sendJson(req, res, 200, {
            serverDate: today,
            usedCard: resCard.usedCard,
            ...formatChallengeRunResponse(updatedRun, game),
          });
        });
      }

      if (req.method === 'POST' && pathname === '/api/challenge/milestone') {
        return await withUserLock(user.id, async () => {
          const run = db.getActiveChallengeRun(user.id);
          if (!run) {
            return sendJson(req, res, 409, { error: '目前沒有進行中的挑戰局' });
          }
          const body = await readJsonBody(req);
          const action = String(body.action || '').toLowerCase();
          const game = deserializeChallengeGame(run.game_state_json);

          let resMs;
          let checkBust = false;
          if (action === 'pick_draft') {
            resMs = game.pickDraftCard(body.index);
          } else if (action === 'buy_shop') {
            resMs = game.buyShopCard(body.index);
          } else if (action === 'sell_card') {
            resMs = game.sellBagCard(body.index);
          } else if (action === 'finish') {
            resMs = game.finishMilestone();
            checkBust = true;
          } else {
            return sendJson(req, res, 400, { error: '不支援的里程碑操作' });
          }

          if (!resMs.ok) {
            return sendJson(req, res, 400, { error: resMs.error });
          }
          const updatedRun = persistChallengeState(run, game, {
            roundSettled: false,
            checkBust,
          });
          return sendJson(req, res, 200, {
            serverDate: today,
            ...formatChallengeRunResponse(updatedRun, game),
          });
        });
      }

      if (req.method === 'POST' && pathname === '/api/challenge/rescue') {
        return await withUserLock(user.id, async () => {
          const run = db.getActiveChallengeRun(user.id);
          if (!run) {
            return sendJson(req, res, 409, { error: '目前沒有進行中的挑戰局' });
          }
          const body = await readJsonBody(req);
          const action = String(body.action || '').toLowerCase();
          const game = deserializeChallengeGame(run.game_state_json);

          let resRescue;
          if (action === 'sell_card') {
            resRescue = game.rescueSellCard(body.index);
          } else if (action === 'use_fund') {
            resRescue = game.rescueUseFundCard(body.index);
          } else if (action === 'give_up') {
            resRescue = game.giveUpRescue();
          } else {
            return sendJson(req, res, 400, { error: '不支援的續命操作' });
          }

          if (!resRescue.ok) {
            return sendJson(req, res, 400, { error: resRescue.error });
          }
          const updatedRun = persistChallengeState(run, game, {
            roundSettled: false,
            checkBust: true,
          });
          return sendJson(req, res, 200, {
            serverDate: today,
            ...formatChallengeRunResponse(updatedRun, game),
          });
        });
      }

      return sendJson(req, res, 404, { error: '找不到此 API 路徑' });
    } catch (err) {
      if (err.message === 'INVALID_JSON') {
        return sendJson(req, res, 400, { error: 'JSON 格式錯誤' });
      }
      if (err.message === 'PAYLOAD_TOO_LARGE') {
        return sendJson(req, res, 413, { error: '請求內容過大' });
      }
      console.error('[API Error]', err);
      db.logServerError({
        level: 'error',
        method: req.method,
        path: req.url,
        statusCode: 500,
        message: err?.message || String(err),
        stack: err?.stack || null,
      });
      return sendJson(req, res, 500, { error: err.message || '伺服器內部錯誤' });
    }
  });

  return { server, db, config: cfg };
}

// 直接執行 `node index.js` 時啟動 HTTP Server
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const { server, db, config } = createSurvivalApp();
  process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err);
    db.logServerError({
      level: 'uncaughtException',
      message: err?.message || String(err),
      stack: err?.stack || null,
      statusCode: null,
    });
  });
  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    console.error('[unhandledRejection]', err);
    db.logServerError({
      level: 'unhandledRejection',
      message: err.message,
      stack: err.stack || null,
      statusCode: null,
    });
  });
  server.listen(config.PORT, config.HOST, () => {
    console.log(`[blackjack-backend] Running on http://${config.HOST}:${config.PORT}`);
    console.log(`[blackjack-backend] DB: ${config.DB_PATH}`);
    console.log(`[blackjack-backend] ALLOWED_ORIGIN: ${config.ALLOWED_ORIGIN}`);
    console.log(`[blackjack-backend] ADMIN_DASHBOARD: ${config.ADMIN_PASSWORD ? '/admin (enabled)' : 'disabled (no ADMIN_PASSWORD)'}`);
  });
}
