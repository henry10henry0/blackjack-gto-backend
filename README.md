# Blackjack Daily Survival Backend

專為樹莓派設計的零外部套件依賴（Zero-Dependency）Node.js + SQLite 後端 API。

## 需求
- Node.js `v22.13+`（內建 `node:sqlite`，免 `npm install`、免編譯任何 C++ 套件）

## 本機開發啟動
```bash
cp .env.example .env
node index.js
```
預設啟動在 `http://localhost:3000`，並開啟 `DEV_MOCK_LOGIN=true` 方便免 Google Client ID 測試。

## 樹莓派正式部署建議
1. 複製整個 `blackjack-backend/` 資料夾到樹莓派。
2. 建立 `.env`：
   - `JWT_SECRET` 換成 32 字元以上隨機字串
   - `GOOGLE_CLIENT_ID` 填入 Google Cloud Console 取得的 OAuth Client ID
   - `DEV_MOCK_LOGIN=false`
   - `ALLOWED_ORIGIN=https://henry10henry0.github.io`
3. 使用 `systemd` 或 `pm2` 常駐執行 `node index.js`。
4. 搭配 **Cloudflare Tunnel (`cloudflared`)** 或 **DuckDNS + Caddy** 提供 HTTPS 網域給 GitHub Pages 前端呼叫。
