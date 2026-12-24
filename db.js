// blackjack-backend/db.js
// 零依賴 SQLite 資料庫模組（Node.js v22 內建 node:sqlite，WAL 模式）

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * 取得台灣時間（UTC+8）的 YYYY-MM-DD 字串
 */
export function getTaipeiDateString(now = new Date()) {
  const taipeiMs = now.getTime() + 8 * 60 * 60 * 1000;
  const d = new Date(taipeiMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function createDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);

  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      google_sub TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      avatar_url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS daily_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      play_date TEXT NOT NULL,
      status TEXT NOT NULL,
      balance REAL NOT NULL,
      peak_balance REAL NOT NULL,
      final_balance REAL,
      hands_played INTEGER NOT NULL DEFAULT 0,
      game_state_json TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_daily_runs_user_date
      ON daily_runs(user_id, play_date, id DESC);

    CREATE INDEX IF NOT EXISTS idx_daily_runs_date_status
      ON daily_runs(play_date, status, final_balance DESC);

    CREATE INDEX IF NOT EXISTS idx_daily_runs_alltime
      ON daily_runs(status, final_balance DESC);

    CREATE TABLE IF NOT EXISTS hand_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES daily_runs(id),
      hand_no INTEGER NOT NULL,
      bet REAL NOT NULL,
      outcome TEXT NOT NULL,
      net_delta REAL NOT NULL,
      balance_after REAL NOT NULL,
      detail_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_hand_logs_run
      ON hand_logs(run_id, hand_no);

    CREATE TABLE IF NOT EXISTS server_error_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      method TEXT,
      path TEXT,
      status_code INTEGER,
      message TEXT NOT NULL,
      stack TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_server_error_logs_created
      ON server_error_logs(created_at DESC);

    CREATE TABLE IF NOT EXISTS challenge_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      play_date TEXT NOT NULL,
      status TEXT NOT NULL,
      balance REAL NOT NULL,
      peak_balance REAL NOT NULL,
      hands_played INTEGER NOT NULL DEFAULT 0,
      cards_used INTEGER NOT NULL DEFAULT 0,
      game_state_json TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_challenge_runs_user_status
      ON challenge_runs(user_id, status, id DESC);

    CREATE INDEX IF NOT EXISTS idx_challenge_runs_date_rank
      ON challenge_runs(play_date, status, hands_played DESC, peak_balance DESC);

    CREATE INDEX IF NOT EXISTS idx_challenge_runs_alltime_rank
      ON challenge_runs(status, hands_played DESC, peak_balance DESC);

    CREATE TABLE IF NOT EXISTS challenge_hand_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES challenge_runs(id),
      hand_no INTEGER NOT NULL,
      min_bet REAL NOT NULL,
      bet REAL NOT NULL,
      outcome TEXT NOT NULL,
      net_delta REAL NOT NULL,
      balance_after REAL NOT NULL,
      detail_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_challenge_hand_logs_run
      ON challenge_hand_logs(run_id, hand_no);
  `);

  // 自動無痛遷移：若舊表仍有 UNIQUE(user_id, play_date)，於交易內重建移除並完整保留資料與 id
  const dailyRunsMeta = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'daily_runs'"
  ).get();
  if (dailyRunsMeta?.sql && /UNIQUE\s*\(\s*user_id\s*,\s*play_date\s*\)/i.test(dailyRunsMeta.sql)) {
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec(`
        BEGIN;
        CREATE TABLE daily_runs_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id),
          play_date TEXT NOT NULL,
          status TEXT NOT NULL,
          balance REAL NOT NULL,
          peak_balance REAL NOT NULL,
          final_balance REAL,
          hands_played INTEGER NOT NULL DEFAULT 0,
          game_state_json TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT
        );
        INSERT INTO daily_runs_new SELECT * FROM daily_runs;
        DROP TABLE daily_runs;
        ALTER TABLE daily_runs_new RENAME TO daily_runs;
        CREATE INDEX IF NOT EXISTS idx_daily_runs_user_date
          ON daily_runs(user_id, play_date, id DESC);
        CREATE INDEX IF NOT EXISTS idx_daily_runs_date_status
          ON daily_runs(play_date, status, final_balance DESC);
        CREATE INDEX IF NOT EXISTS idx_daily_runs_alltime
          ON daily_runs(status, final_balance DESC);
        COMMIT;
      `);
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  const stmts = {
    findUserBySub: db.prepare('SELECT * FROM users WHERE google_sub = ?'),
    findUserById: db.prepare('SELECT * FROM users WHERE id = ?'),
    insertUser: db.prepare(`
      INSERT INTO users (google_sub, display_name, avatar_url, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `),
    updateUser: db.prepare(`
      UPDATE users SET display_name = ?, avatar_url = ?, updated_at = ?
      WHERE id = ?
    `),
    expireOldRuns: db.prepare(`
      UPDATE daily_runs
      SET status = 'expired',
          final_balance = 0,
          ended_at = ?
      WHERE status = 'active' AND play_date < ?
    `),
    getRunByUserAndDate: db.prepare(`
      SELECT * FROM daily_runs WHERE user_id = ? AND play_date = ? ORDER BY id DESC LIMIT 1
    `),
    getTodayRunsSummary: db.prepare(`
      SELECT
        COUNT(*) AS cnt,
        COALESCE(MAX(CASE WHEN status = 'cashed_out' THEN 1 ELSE 0 END), 0) AS has_cashed_out
      FROM daily_runs
      WHERE user_id = ? AND play_date = ?
    `),
    insertRun: db.prepare(`
      INSERT INTO daily_runs (
        user_id, play_date, status, balance, peak_balance,
        final_balance, hands_played, game_state_json, started_at, ended_at
      ) VALUES (?, ?, 'active', ?, ?, NULL, 0, ?, ?, NULL)
    `),
    updateRun: db.prepare(`
      UPDATE daily_runs
      SET status = ?,
          balance = ?,
          peak_balance = ?,
          final_balance = ?,
          hands_played = ?,
          game_state_json = ?,
          ended_at = ?
      WHERE id = ?
    `),
    insertHandLog: db.prepare(`
      INSERT INTO hand_logs (
        run_id, hand_no, bet, outcome, net_delta, balance_after, detail_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    dailyLeaderboard: db.prepare(`
      SELECT
        run_id,
        play_date,
        status,
        final_balance,
        peak_balance,
        hands_played,
        ended_at,
        user_id,
        display_name,
        avatar_url
      FROM (
        SELECT
          r.id AS run_id,
          r.play_date,
          r.status,
          r.final_balance,
          r.peak_balance,
          r.hands_played,
          r.ended_at,
          u.id AS user_id,
          u.display_name,
          u.avatar_url,
          ROW_NUMBER() OVER (
            PARTITION BY r.user_id, r.play_date
            ORDER BY r.final_balance DESC, r.hands_played ASC, r.peak_balance DESC, r.ended_at ASC
          ) AS rn
        FROM daily_runs r
        JOIN users u ON u.id = r.user_id
        WHERE r.play_date = ?
          AND r.status IN ('cashed_out', 'busted', 'expired')
      )
      WHERE rn = 1
      ORDER BY final_balance DESC, hands_played ASC, peak_balance DESC, ended_at ASC
      LIMIT ?
    `),
    dailyActiveCount: db.prepare(`
      SELECT COUNT(*) AS cnt FROM daily_runs WHERE play_date = ? AND status = 'active'
    `),
    allTimeLeaderboard: db.prepare(`
      SELECT
        run_id,
        play_date,
        status,
        final_balance,
        peak_balance,
        hands_played,
        ended_at,
        user_id,
        display_name,
        avatar_url
      FROM (
        SELECT
          r.id AS run_id,
          r.play_date,
          r.status,
          r.final_balance,
          r.peak_balance,
          r.hands_played,
          r.ended_at,
          u.id AS user_id,
          u.display_name,
          u.avatar_url,
          ROW_NUMBER() OVER (
            PARTITION BY r.user_id, r.play_date
            ORDER BY r.final_balance DESC, r.hands_played ASC, r.peak_balance DESC, r.ended_at ASC
          ) AS rn
        FROM daily_runs r
        JOIN users u ON u.id = r.user_id
        WHERE r.status IN ('cashed_out', 'busted', 'expired')
      )
      WHERE rn = 1
      ORDER BY final_balance DESC, hands_played ASC, peak_balance DESC, ended_at ASC
      LIMIT ?
    `),
    userHistory: db.prepare(`
      SELECT
        id AS run_id,
        play_date,
        status,
        balance,
        peak_balance,
        final_balance,
        hands_played,
        started_at,
        ended_at
      FROM daily_runs
      WHERE user_id = ?
      ORDER BY play_date DESC, id DESC
      LIMIT ?
    `),
  };

  return {
    raw: db,

    close() {
      db.close();
    },

    upsertUser({ googleSub, displayName, avatarUrl }) {
      const now = new Date().toISOString();
      const existing = stmts.findUserBySub.get(googleSub);
      if (existing) {
        stmts.updateUser.run(displayName, avatarUrl ?? existing.avatar_url, now, existing.id);
        return stmts.findUserById.get(existing.id);
      }
      const res = stmts.insertUser.run(googleSub, displayName, avatarUrl ?? null, now, now);
      return stmts.findUserById.get(Number(res.lastInsertRowid));
    },

    getUserById(userId) {
      return stmts.findUserById.get(userId) || null;
    },

    /**
     * 將所有跨日仍為 active 的舊局自動標記為 expired（歸零結算）
     */
    expireOldActiveRuns(todayDate) {
      const now = new Date().toISOString();
      return stmts.expireOldRuns.run(now, todayDate);
    },

    getRunByUserAndDate(userId, playDate) {
      return stmts.getRunByUserAndDate.get(userId, playDate) || null;
    },

    getTodayRunsSummary(userId, playDate) {
      const row = stmts.getTodayRunsSummary.get(userId, playDate);
      return {
        count: Number(row?.cnt || 0),
        hasCashedOut: Boolean(row?.has_cashed_out),
      };
    },

    createDailyRun({ userId, playDate, initialBalance, gameStateJson }) {
      const now = new Date().toISOString();
      const res = stmts.insertRun.run(
        userId,
        playDate,
        initialBalance,
        initialBalance,
        gameStateJson,
        now
      );
      return this.getRunByUserAndDate(userId, playDate);
    },

    updateDailyRun(runId, { status, balance, peakBalance, finalBalance, handsPlayed, gameStateJson, endedAt }) {
      stmts.updateRun.run(
        status,
        balance,
        peakBalance,
        finalBalance ?? null,
        handsPlayed,
        gameStateJson,
        endedAt ?? null,
        runId
      );
    },

    insertHandLog({ runId, handNo, bet, outcome, netDelta, balanceAfter, detailJson }) {
      const now = new Date().toISOString();
      stmts.insertHandLog.run(runId, handNo, bet, outcome, netDelta, balanceAfter, detailJson, now);
    },

    getDailyLeaderboard(playDate, limit = 50) {
      const rows = stmts.dailyLeaderboard.all(playDate, limit);
      const activeRow = stmts.dailyActiveCount.get(playDate);
      return {
        entries: rows,
        activeCount: Number(activeRow?.cnt || 0),
      };
    },

    getAllTimeLeaderboard(limit = 50) {
      return stmts.allTimeLeaderboard.all(limit);
    },

    getUserHistory(userId, limit = 30) {
      return stmts.userHistory.all(userId, limit);
    },

    logServerError({ level = 'error', method = null, path: reqPath = null, statusCode = 500, message = 'Unknown error', stack = null }) {
      try {
        const now = new Date().toISOString();
        db.prepare(`
          INSERT INTO server_error_logs (level, method, path, status_code, message, stack, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          String(level),
          method ? String(method) : null,
          reqPath ? String(reqPath).slice(0, 500) : null,
          statusCode == null ? null : Number(statusCode),
          String(message).slice(0, 2000),
          stack ? String(stack).slice(0, 8000) : null,
          now
        );
        // 僅保留最新 1000 筆錯誤日誌，避免 SQLite 檔案無限膨脹
        db.exec(`
          DELETE FROM server_error_logs
          WHERE id NOT IN (
            SELECT id FROM server_error_logs ORDER BY id DESC LIMIT 1000
          );
        `);
      } catch (logErr) {
        console.error('[logServerError failed]', logErr);
      }
    },

    getAdminOverview(today) {
      const totalUsers = Number(db.prepare('SELECT COUNT(*) AS cnt FROM users').get()?.cnt || 0);
      const totalRuns = Number(db.prepare('SELECT COUNT(*) AS cnt FROM daily_runs').get()?.cnt || 0);
      const todayRuns = Number(db.prepare('SELECT COUNT(*) AS cnt FROM daily_runs WHERE play_date = ?').get(today)?.cnt || 0);
      const activeRuns = Number(db.prepare("SELECT COUNT(*) AS cnt FROM daily_runs WHERE play_date = ? AND status = 'active'").get(today)?.cnt || 0);
      const totalHands = Number(db.prepare('SELECT COUNT(*) AS cnt FROM hand_logs').get()?.cnt || 0);
      const totalErrors = Number(db.prepare('SELECT COUNT(*) AS cnt FROM server_error_logs').get()?.cnt || 0);
      const todayUtcPrefix = new Date().toISOString().slice(0, 10);
      const recentErrors24h = Number(
        db.prepare("SELECT COUNT(*) AS cnt FROM server_error_logs WHERE created_at >= datetime('now', '-1 day')").get()?.cnt || 0
      );
      let dbSizeBytes = 0;
      if (dbPath !== ':memory:') {
        try {
          dbSizeBytes = fs.statSync(dbPath).size;
        } catch {
          dbSizeBytes = 0;
        }
      }
      return {
        totalUsers,
        totalRuns,
        todayRuns,
        activeRuns,
        totalHands,
        totalErrors,
        recentErrors24h,
        todayUtcPrefix,
        dbSizeBytes,
      };
    },

    getAdminUsers({ search = '', limit = 100 } = {}) {
      const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
      const keyword = String(search || '').trim();
      if (keyword) {
        const like = `%${keyword}%`;
        return db.prepare(`
          SELECT
            u.id,
            u.google_sub AS googleSub,
            u.display_name AS displayName,
            u.avatar_url AS avatarUrl,
            u.created_at AS createdAt,
            u.updated_at AS updatedAt,
            COUNT(r.id) AS totalRuns,
            COALESCE(SUM(r.hands_played), 0) AS totalHands,
            MAX(CASE WHEN r.status = 'cashed_out' THEN r.final_balance ELSE NULL END) AS bestCashout
          FROM users u
          LEFT JOIN daily_runs r ON r.user_id = u.id
          WHERE u.display_name LIKE ? OR u.google_sub LIKE ?
          GROUP BY u.id
          ORDER BY u.id DESC
          LIMIT ?
        `).all(like, like, safeLimit);
      }
      return db.prepare(`
        SELECT
          u.id,
          u.google_sub AS googleSub,
          u.display_name AS displayName,
          u.avatar_url AS avatarUrl,
          u.created_at AS createdAt,
          u.updated_at AS updatedAt,
          COUNT(r.id) AS totalRuns,
          COALESCE(SUM(r.hands_played), 0) AS totalHands,
          MAX(CASE WHEN r.status = 'cashed_out' THEN r.final_balance ELSE NULL END) AS bestCashout
        FROM users u
        LEFT JOIN daily_runs r ON r.user_id = u.id
        GROUP BY u.id
        ORDER BY u.id DESC
        LIMIT ?
      `).all(safeLimit);
    },

    getAdminRuns({ date = '', status = '', limit = 100 } = {}) {
      const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
      const where = [];
      const params = [];
      if (date) {
        where.push('r.play_date = ?');
        params.push(String(date).trim());
      }
      if (status) {
        where.push('r.status = ?');
        params.push(String(status).trim());
      }
      const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      params.push(safeLimit);
      return db.prepare(`
        SELECT
          r.id,
          r.user_id AS userId,
          u.display_name AS displayName,
          r.play_date AS playDate,
          r.status,
          r.balance,
          r.peak_balance AS peakBalance,
          r.final_balance AS finalBalance,
          r.hands_played AS handsPlayed,
          r.started_at AS startedAt,
          r.ended_at AS endedAt
        FROM daily_runs r
        JOIN users u ON u.id = r.user_id
        ${whereSql}
        ORDER BY r.play_date DESC, r.id DESC
        LIMIT ?
      `).all(...params);
    },

    getAdminHandLogs({ runId = null, limit = 100 } = {}) {
      const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
      if (runId !== null && runId !== '' && Number.isFinite(Number(runId))) {
        return db.prepare(`
          SELECT
            h.id,
            h.run_id AS runId,
            r.play_date AS playDate,
            u.display_name AS displayName,
            h.hand_no AS handNo,
            h.bet,
            h.outcome,
            h.net_delta AS netDelta,
            h.balance_after AS balanceAfter,
            h.detail_json AS detailJson,
            h.created_at AS createdAt
          FROM hand_logs h
          JOIN daily_runs r ON r.id = h.run_id
          JOIN users u ON u.id = r.user_id
          WHERE h.run_id = ?
          ORDER BY h.hand_no DESC, h.id DESC
          LIMIT ?
        `).all(Number(runId), safeLimit);
      }
      return db.prepare(`
        SELECT
          h.id,
          h.run_id AS runId,
          r.play_date AS playDate,
          u.display_name AS displayName,
          h.hand_no AS handNo,
          h.bet,
          h.outcome,
          h.net_delta AS netDelta,
          h.balance_after AS balanceAfter,
          h.detail_json AS detailJson,
          h.created_at AS createdAt
        FROM hand_logs h
        JOIN daily_runs r ON r.id = h.run_id
        JOIN users u ON u.id = r.user_id
        ORDER BY h.id DESC
        LIMIT ?
      `).all(safeLimit);
    },

    getAdminErrorLogs({ limit = 100 } = {}) {
      const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
      return db.prepare(`
        SELECT
          id,
          level,
          method,
          path,
          status_code AS statusCode,
          message,
          stack,
          created_at AS createdAt
        FROM server_error_logs
        ORDER BY id DESC
        LIMIT ?
      `).all(safeLimit);
    },

    clearAdminErrorLogs() {
      db.exec('DELETE FROM server_error_logs;');
    },

    // ========================
    // 挑戰模式（Challenge Mode）
    // ========================

    getActiveChallengeRun(userId) {
      return db.prepare(`
        SELECT * FROM challenge_runs
        WHERE user_id = ? AND status = 'active'
        ORDER BY id DESC
        LIMIT 1
      `).get(userId) || null;
    },

    getLatestChallengeRun(userId) {
      return db.prepare(`
        SELECT * FROM challenge_runs
        WHERE user_id = ?
        ORDER BY id DESC
        LIMIT 1
      `).get(userId) || null;
    },

    createChallengeRun({ userId, playDate, balance, gameStateJson }) {
      const now = new Date().toISOString();
      const res = db.prepare(`
        INSERT INTO challenge_runs (
          user_id, play_date, status, balance, peak_balance,
          hands_played, cards_used, game_state_json, started_at, ended_at
        ) VALUES (?, ?, 'active', ?, ?, 0, 0, ?, ?, NULL)
      `).run(userId, playDate, balance, balance, gameStateJson, now);
      return db.prepare('SELECT * FROM challenge_runs WHERE id = ?').get(res.lastInsertRowid);
    },

    updateChallengeRun(runId, { status, balance, peakBalance, handsPlayed, cardsUsed, gameStateJson, endedAt = null }) {
      db.prepare(`
        UPDATE challenge_runs
        SET status = ?,
            balance = ?,
            peak_balance = ?,
            hands_played = ?,
            cards_used = ?,
            game_state_json = ?,
            ended_at = ?
        WHERE id = ?
      `).run(status, balance, peakBalance, handsPlayed, cardsUsed, gameStateJson, endedAt, runId);
      return db.prepare('SELECT * FROM challenge_runs WHERE id = ?').get(runId);
    },

    insertChallengeHandLog({ runId, handNo, minBet, bet, outcome, netDelta, balanceAfter, detail }) {
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO challenge_hand_logs (
          run_id, hand_no, min_bet, bet, outcome, net_delta, balance_after, detail_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(runId, handNo, minBet, bet, outcome, netDelta, balanceAfter, JSON.stringify(detail), now);
    },

    getChallengeDailyLeaderboard(playDate, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
      return db.prepare(`
        SELECT
          ranked.runId,
          ranked.userId,
          ranked.displayName,
          ranked.avatarUrl,
          ranked.playDate,
          ranked.status,
          ranked.handsPlayed,
          ranked.peakBalance,
          ranked.cardsUsed,
          ranked.endedAt
        FROM (
          SELECT
            r.id AS runId,
            r.user_id AS userId,
            u.display_name AS displayName,
            u.avatar_url AS avatarUrl,
            r.play_date AS playDate,
            r.status,
            r.hands_played AS handsPlayed,
            r.peak_balance AS peakBalance,
            r.cards_used AS cardsUsed,
            r.ended_at AS endedAt,
            ROW_NUMBER() OVER (
              PARTITION BY r.user_id
              ORDER BY r.hands_played DESC, r.peak_balance DESC, r.ended_at ASC
            ) AS rn
          FROM challenge_runs r
          JOIN users u ON u.id = r.user_id
          WHERE r.play_date = ? AND r.status = 'busted'
        ) ranked
        WHERE ranked.rn = 1
        ORDER BY ranked.handsPlayed DESC, ranked.peakBalance DESC, ranked.endedAt ASC
        LIMIT ?
      `).all(playDate, safeLimit);
    },

    getChallengeAllTimeLeaderboard(limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
      return db.prepare(`
        SELECT
          ranked.runId,
          ranked.userId,
          ranked.displayName,
          ranked.avatarUrl,
          ranked.playDate,
          ranked.status,
          ranked.handsPlayed,
          ranked.peakBalance,
          ranked.cardsUsed,
          ranked.endedAt
        FROM (
          SELECT
            r.id AS runId,
            r.user_id AS userId,
            u.display_name AS displayName,
            u.avatar_url AS avatarUrl,
            r.play_date AS playDate,
            r.status,
            r.hands_played AS handsPlayed,
            r.peak_balance AS peakBalance,
            r.cards_used AS cardsUsed,
            r.ended_at AS endedAt,
            ROW_NUMBER() OVER (
              PARTITION BY r.user_id
              ORDER BY r.hands_played DESC, r.peak_balance DESC, r.ended_at ASC
            ) AS rn
          FROM challenge_runs r
          JOIN users u ON u.id = r.user_id
          WHERE r.status = 'busted'
        ) ranked
        WHERE ranked.rn = 1
        ORDER BY ranked.handsPlayed DESC, ranked.peakBalance DESC, ranked.endedAt ASC
        LIMIT ?
      `).all(safeLimit);
    },

    getChallengeUserHistory(userId, limit = 30) {
      const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
      return db.prepare(`
        SELECT
          id AS runId,
          play_date AS playDate,
          status,
          balance,
          peak_balance AS peakBalance,
          hands_played AS handsPlayed,
          cards_used AS cardsUsed,
          started_at AS startedAt,
          ended_at AS endedAt
        FROM challenge_runs
        WHERE user_id = ?
        ORDER BY id DESC
        LIMIT ?
      `).all(userId, safeLimit);
    },
  };
}
