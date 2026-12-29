#!/usr/bin/env bash
# 准备内嵌 PanSou 构建物料（二进制 + 原网页前端 dist）到 vendor/pansou/
# 用法：sudo ./scripts/prepare-pansou-vendor.sh [pansou镜像名，默认 ghcr.io/fish2018/pansou-web:latest]
set -euo pipefail

IMAGE="${1:-ghcr.io/fish2018/pansou-web:latest}"
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT_DIR/vendor/pansou"
TMP_CID=""

cleanup() {
  if [ -n "$TMP_CID" ]; then docker rm -f "$TMP_CID" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

mkdir -p "$DEST/frontend"
echo "[prepare-pansou] 从镜像 $IMAGE 提取 /app/pansou 与 /app/frontend/dist ..."
TMP_CID="$(docker create "$IMAGE")"
docker cp "$TMP_CID:/app/pansou" "$DEST/pansou"
docker cp "$TMP_CID:/app/frontend/dist" "$DEST/frontend/dist"
chmod +x "$DEST/pansou"
docker rm "$TMP_CID" >/dev/null 2>&1 || true
TMP_CID=""

if docker ps --format '{{.Names}}' | grep -qx "pansou"; then
  docker inspect pansou --format '{{range .Config.Env}}{{println .}}{{end}}' \
    | grep -E '^(ENABLED_PLUGINS|CHANNELS|CACHE_ENABLED|CACHE_TTL|MAX_CONCURRENCY|MAX_PAGES|HEALTH_CHECK_INTERVAL|HEALTH_CHECK_TIMEOUT|HEALTH_CHECK_RETRIES|TZ)=' \
    > "$DEST/pansou-default.env" || true
fi

echo "[prepare-pansou] 完成："
ls -lh "$DEST/pansou" "$DEST/frontend/dist/index.html"
