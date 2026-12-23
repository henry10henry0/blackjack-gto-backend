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
1. 在樹莓派 clone 專案（假設放於 `/home/pi/blackjack-backend`）：
   ```bash
   git clone https://github.com/henry10henry0/blackjack-gto-backend.git ~/blackjack-backend
   cd ~/blackjack-backend
   ```
2. 在本機建立 `.env`（此檔已被 `.gitignore` 排除，不會被 Git 覆蓋）：
   - `JWT_SECRET` 換成 32 字元以上隨機字串
   - `GOOGLE_CLIENT_ID` 填入 Google Cloud Console 取得的 OAuth Client ID
   - `DEV_MOCK_LOGIN=false`
   - `ALLOWED_ORIGIN=https://henry10henry0.github.io`
3. 安裝 `systemd` 常駐服務（依實際帳號與路徑調整 `deploy/blackjack-backend.service`）：
   ```bash
   sudo cp deploy/blackjack-backend.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now blackjack-backend
   ```
4. 設定定時自動拉取 Git 更新（例如每 5 分鐘檢查一次）：
   - 允許免密碼重啟該服務（`sudo visudo` 新增一行，將 `pi` 換成實際帳號）：
     `pi ALL=(ALL) NOPASSWD: /bin/systemctl restart blackjack-backend`
   - 設定排程（`crontab -e`）：
     `*/5 * * * * /home/pi/blackjack-backend/deploy/auto-update.sh >> /home/pi/blackjack-backend/data/auto-update.log 2>&1`
5. 搭配 **Cloudflare Tunnel (`cloudflared`)** 或 **DuckDNS + Caddy** 提供 HTTPS 網域給 GitHub Pages 前端呼叫。
