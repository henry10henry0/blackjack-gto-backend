#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BRANCH="${DEPLOY_BRANCH:-main}"
SERVICE_NAME="${SERVICE_NAME:-blackjack-backend}"

cd "$REPO_DIR"

# 僅抓遠端更新資訊，不動 .env 與 data/
git fetch origin "$BRANCH" --quiet

LOCAL_SHA="$(git rev-parse HEAD)"
REMOTE_SHA="$(git rev-parse "origin/$BRANCH")"

if [ "$LOCAL_SHA" = "$REMOTE_SHA" ]; then
  exit 0
fi

echo "[$(date '+%Y-%m-%d %H:%M:%S')] 偵測到新版本 $LOCAL_SHA -> $REMOTE_SHA，開始更新..."
git pull --ff-only origin "$BRANCH"

# 確認有新程式碼後才重啟服務
sudo systemctl restart "$SERVICE_NAME"
echo "[$(date '+%Y-%m-%d %H:%M:%S')] 更新並重啟 $SERVICE_NAME 完成"
