#!/usr/bin/env bash
set -euo pipefail

DEPLOY_HOST="${DEPLOY_HOST:-root@192.168.1.108}"
REMOTE_APP_DIR="${REMOTE_APP_DIR:-/home/david/Проекты/happy-nobel}"
DEPLOY_BRANCH="${DEPLOY_BRANCH:-main}"

echo "[deploy-remote] Pushing ${DEPLOY_BRANCH} to origin..."
git push origin "$DEPLOY_BRANCH"

echo "[deploy-remote] Triggering atomic deploy on ${DEPLOY_HOST}..."
ssh -o BatchMode=yes -o ConnectTimeout=10 "$DEPLOY_HOST" \
  "su - david -c 'bash \"${REMOTE_APP_DIR}/scripts/server-deploy.sh\"'"
