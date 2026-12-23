// blackjack-backend/config.js
// 輕量環境變數載入器（零依賴，自動讀取同目錄 .env）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
export const BACKEND_DIR = path.dirname(__filename);

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(BACKEND_DIR, '.env'));

export function createConfig(overrides = {}) {
  const rawDbPath = overrides.DB_PATH ?? process.env.DB_PATH ?? './data/survival.db';
  const dbPath = rawDbPath === ':memory:'
    ? ':memory:'
    : (path.isAbsolute(rawDbPath) ? rawDbPath : path.resolve(BACKEND_DIR, rawDbPath));

  return {
    PORT: Number(overrides.PORT ?? process.env.PORT ?? 3000),
    HOST: overrides.HOST ?? process.env.HOST ?? '0.0.0.0',
    DB_PATH: dbPath,
    JWT_SECRET: overrides.JWT_SECRET ?? process.env.JWT_SECRET ?? 'dev-only-secret-change-in-production',
    GOOGLE_CLIENT_ID: String(overrides.GOOGLE_CLIENT_ID ?? process.env.GOOGLE_CLIENT_ID ?? '').trim(),
    DEV_MOCK_LOGIN: String(overrides.DEV_MOCK_LOGIN ?? process.env.DEV_MOCK_LOGIN ?? 'true').toLowerCase() === 'true',
    ALLOWED_ORIGIN: String(overrides.ALLOWED_ORIGIN ?? process.env.ALLOWED_ORIGIN ?? '*').trim(),

    // 每日生存模式固定規則常數
    INITIAL_BALANCE: 1000,
    MIN_BET: 50,
    MIN_HANDS_FOR_CASHOUT: 5,
    TOKEN_TTL_SECONDS: 60 * 60 * 24 * 7, // 7 天
  };
}

export const CONFIG = createConfig();
