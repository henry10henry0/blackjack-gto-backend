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
      ended_at TEXT,
      UNIQUE(user_id, play_date)
    );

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
  `);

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
      SELECT * FROM daily_runs WHERE user_id = ? AND play_date = ?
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
        r.id AS run_id,
        r.play_date,
        r.status,
        r.final_balance,
        r.peak_balance,
        r.hands_played,
        r.ended_at,
        u.id AS user_id,
        u.display_name,
        u.avatar_url
      FROM daily_runs r
      JOIN users u ON u.id = r.user_id
      WHERE r.play_date = ?
        AND r.status IN ('cashed_out', 'busted', 'expired')
      ORDER BY r.final_balance DESC, r.hands_played ASC, r.ended_at ASC
      LIMIT ?
    `),
    dailyActiveCount: db.prepare(`
      SELECT COUNT(*) AS cnt FROM daily_runs WHERE play_date = ? AND status = 'active'
    `),
    allTimeLeaderboard: db.prepare(`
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
        u.avatar_url
      FROM daily_runs r
      JOIN users u ON u.id = r.user_id
      WHERE r.status IN ('cashed_out', 'busted', 'expired')
      ORDER BY r.final_balance DESC, r.hands_played ASC, r.ended_at ASC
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
      ORDER BY play_date DESC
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
  };
}
