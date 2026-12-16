#!/bin/sh
# Aliyun deploy: the base image (node:24-alpine + ffmpeg + node_modules, ~300MB)
# stays on the server and is rebuilt only when a package-lock.json changes.
# Code deploys are just rsync of server/dist + web/dist (~15MB) into a dated dir
# under /srv/reader/app, then flipping the `live` symlink and force-recreating
# the container so its read-only bind mounts re-resolve to the new dir.
#
# One-time server prep (details in LOCAL-PATCHES.md「构建与部署（aliyun）」):
#   ./scripts/deploy-aliyun.sh base
#   aliyun-compose.yml: image: reader-base:latest, plus mounts
#     /srv/reader/app/live/dist:/app/dist:ro
#     /srv/reader/app/live/web:/app/web:ro
#
# Usage: deploy-aliyun.sh [deploy | rollback <tag> | base]
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SERVER=aliyun
APP_DIR=/home/chengshi/reader-app
COMPOSE_FILE=/home/chengshi/reader-deploy/aliyun-compose.yml
SERVICE=reader

recreate() {
  ssh "$SERVER" "docker compose -f $COMPOSE_FILE up -d --force-recreate $SERVICE"
  # The service worker keeps old clients on the previous bundle until they click
  # 「立即更新」— a green health check here does not mean browsers have updated.
  ssh "$SERVER" 'i=0; while [ $i -lt 5 ]; do
    sleep 2
    if docker exec '"$SERVICE"' node -e "fetch(\"http://127.0.0.1:5888/api/v1/health\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"; then
      echo health: ok; exit 0
    fi
    i=$((i+1))
  done; echo health: FAIL; exit 1'
}

case "${1:-deploy}" in
deploy)
  TAG="$(date +%m%d-%H%M)"
  npm run build --prefix "$ROOT/server"
  npm run build --prefix "$ROOT/web"
  ssh "$SERVER" "mkdir -p $APP_DIR/$TAG"
  rsync -az --delete "$ROOT/server/dist/" "$SERVER:$APP_DIR/$TAG/dist/"
  rsync -az --delete "$ROOT/web/dist/" "$SERVER:$APP_DIR/$TAG/web/"
  ssh "$SERVER" "ln -sfn $APP_DIR/$TAG $APP_DIR/live"
  recreate
  # Keep the three newest versions for rollback; older dirs grow by ~15MB each.
  ssh "$SERVER" "cd $APP_DIR && ls -1t | grep -v '^live$' | tail -n +4 | xargs -r rm -rf"
  echo "deployed $TAG"
  ;;
rollback)
  if [ -z "${2:-}" ]; then
    echo "usage: $0 rollback <tag>   # tags: ssh $SERVER ls $APP_DIR" >&2
    exit 2
  fi
  ssh "$SERVER" "ln -sfn $APP_DIR/$2 $APP_DIR/live"
  recreate
  echo "rolled back to $2"
  ;;
base)
  docker buildx build --platform linux/amd64 -f "$ROOT/server/Dockerfile" \
    --build-arg WITH_CHROMIUM=false \
    --build-arg NODE_IMAGE=docker.m.daocloud.io/node:24-alpine \
    -t reader-base:latest "$ROOT"
  docker save reader-base:latest | gzip | ssh "$SERVER" 'gunzip | docker load'
  recreate
  echo "base image deployed"
  ;;
*)
  echo "usage: $0 [deploy | rollback <tag> | base]" >&2
  exit 2
  ;;
esac
