// blackjack-backend/index.js
// 輕量化零依賴 REST API Server（專為樹莓派設計，支援跨網域 GitHub Pages 前端）

import http from 'node:http';
import { pathToFileURL } from 'node:url';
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

  function formatRunResponse(run, game) {
    if (!run) {
      return {
        hasRun: false,
        canStartToday: true,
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
      canStartToday: false,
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
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Max-Age': '86400',
          'Vary': 'Origin',
        });
        res.end();
        return;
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
          devMockLogin: cfg.DEV_MOCK_LOGIN,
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

      // 3. 開發模式 Mock 登入（僅 DEV_MOCK_LOGIN=true 時開放）
      if (req.method === 'POST' && pathname === '/api/auth/mock') {
        if (!cfg.DEV_MOCK_LOGIN) {
          return sendJson(req, res, 403, { error: '正式環境已停用開發測試登入' });
        }
        const body = await readJsonBody(req);
        const name = String(body.name || '').trim().slice(0, 30);
        if (!name) {
          return sendJson(req, res, 400, { error: '請輸入測試暱稱' });
        }
        const sub = `mock:${name.toLowerCase()}`;
        const user = db.upsertUser({
          googleSub: sub,
          displayName: name,
          avatarUrl: null,
        });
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

      // 4. 公開排行榜（今日榜 + 歷史最高單日榜）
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
        return sendJson(req, res, 200, {
          serverDate: today,
          ...formatRunResponse(run),
        });
      }

      // 7. 個人歷史戰績
      if (req.method === 'GET' && pathname === '/api/survival/history') {
        const history = db.getUserHistory(user.id, 60);
        return sendJson(req, res, 200, { history });
      }

      // 8. 開啟今日生存局（一人一天僅限一次）
      if (req.method === 'POST' && pathname === '/api/survival/start') {
        return await withUserLock(user.id, async () => {
          const existing = db.getRunByUserAndDate(user.id, today);
          if (existing) {
            return sendJson(req, res, 409, {
              error: existing.status === 'active'
                ? '今日生存局已在進行中'
                : '今天已經完成每日生存挑戰，請明天 00:00 後再來！',
              ...formatRunResponse(existing),
            });
          }

          const game = new SurvivalBlackjackGame(cfg.INITIAL_BALANCE);
          const run = db.createDailyRun({
            userId: user.id,
            playDate: today,
            initialBalance: cfg.INITIAL_BALANCE,
            gameStateJson: serializeGame(game),
          });
          return sendJson(req, res, 201, {
            serverDate: today,
            ...formatRunResponse(run, game),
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
          return sendJson(req, res, 200, {
            serverDate: today,
            ...formatRunResponse(updatedRun, game),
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
          return sendJson(req, res, 200, {
            serverDate: today,
            ...formatRunResponse(updatedRun, game),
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
          return sendJson(req, res, 200, {
            serverDate: today,
            ...formatRunResponse(updatedRun, game),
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
      return sendJson(req, res, 500, { error: err.message || '伺服器內部錯誤' });
    }
  });

  return { server, db, config: cfg };
}

// 直接執行 `node index.js` 時啟動 HTTP Server
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const { server, config } = createSurvivalApp();
  server.listen(config.PORT, config.HOST, () => {
    console.log(`[blackjack-backend] Running on http://${config.HOST}:${config.PORT}`);
    console.log(`[blackjack-backend] DB: ${config.DB_PATH}`);
    console.log(`[blackjack-backend] DEV_MOCK_LOGIN: ${config.DEV_MOCK_LOGIN}`);
    console.log(`[blackjack-backend] ALLOWED_ORIGIN: ${config.ALLOWED_ORIGIN}`);
  });
}
