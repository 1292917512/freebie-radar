#!/bin/sh
# NAS 端定制镜像安全部署脚本（适配本地构建、无需 docker pull 的镜像）
# 用法: sudo ./deploy-local.sh freebie-radar:anelf-v1.16.6-1
# 流程: 备份在线数据库+配置 -> 停机冷备 data 目录 -> 切 RADAR_IMAGE -> 健康验收 -> 失败自动回滚配置与数据
set -eu
cd "$(dirname "$0")"
if [ $# -lt 1 ]; then
  echo "用法: $0 <本地镜像全名:tag>" >&2
  exit 1
fi
NEW_IMAGE="$1"
# 确认镜像在本机存在，避免白停机
if ! docker image inspect "$NEW_IMAGE" >/dev/null 2>&1; then
  echo "镜像在本机不存在，未执行任何改动: $NEW_IMAGE" >&2
  exit 1
fi

OLD_IMAGE=$(grep '^RADAR_IMAGE=' .env | head -1 | cut -d= -f2-)
if [ -z "$OLD_IMAGE" ]; then OLD_IMAGE="zichuanlan/freebie-radar:v1.16.6"; fi
TS=$(date +%Y%m%d-%H%M%S)
mkdir -p backups
LOG="backups/deploy.log"
echo "[$(date '+%F %T')] LOCAL DEPLOY start: $OLD_IMAGE -> $NEW_IMAGE" >> "$LOG"

echo "1/5 在线热备当前数据库..."
./backup.sh >> "$LOG" 2>&1 || echo "在线热备告警（继续冷备兜底）" >> "$LOG"

echo "2/5 停机并冷备整个数据目录..."
docker compose stop radar
BK="backups/cold-local-${TS}"
mkdir -p "$BK"
cp -a data "$BK/data"
cp -p .env docker-compose.yml "$BK/"
chmod -R go-rwx "$BK"

echo "3/5 切换 RADAR_IMAGE 到 $NEW_IMAGE 并启动..."
cp -p .env ".env.prev-local-${TS}"
sed -i "s|^RADAR_IMAGE=.*|RADAR_IMAGE=${NEW_IMAGE}|" .env
docker compose up -d

echo "4/5 等待健康检查（最多 90 秒）..."
OK=0
i=0
while [ $i -lt 18 ]; do
  sleep 5
  i=$((i+1))
  if curl -fsS -m 5 http://127.0.0.1:8788/health >/dev/null 2>&1; then
    H=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' freebie-radar 2>/dev/null || echo unknown)
    if [ "$H" = "healthy" ] || [ "$H" = "none" ]; then
      sleep 5
      if curl -fsS -m 5 http://127.0.0.1:8788/health >/dev/null 2>&1; then
        OK=1
        break
      fi
    fi
  fi
done

if [ "$OK" = "1" ]; then
  CUR=$(docker inspect -f '{{.Config.Image}}' freebie-radar)
  echo "[$(date '+%F %T')] LOCAL DEPLOY OK: running $CUR (cold backup at $BK)" >> "$LOG"
  echo "5/5 部署成功！当前运行镜像: $CUR"
  echo "旧版本冷备保留在: $BK"
  exit 0
else
  echo "5/5 健康检查未通过，自动回滚到 $OLD_IMAGE ..." >&2
  docker logs --tail 80 freebie-radar > "$BK/failed-container.log" 2>&1 || true
  cp -p ".env.prev-local-${TS}" .env
  rm -rf data && cp -a "$BK/data" ./data
  docker compose up -d
  sleep 15
  if curl -fsS -m 5 http://127.0.0.1:8788/health >/dev/null 2>&1; then
    echo "[$(date '+%F %T')] LOCAL DEPLOY ROLLBACK OK -> $OLD_IMAGE" >> "$LOG"
    echo "已自动回滚到 $OLD_IMAGE 并恢复冷备数据。失败日志: $BK/failed-container.log" >&2
  else
    echo "[$(date '+%F %T')] LOCAL DEPLOY ROLLBACK FAILED!" >> "$LOG"
    echo "回滚异常，请立即人工检查 docker logs freebie-radar 与 $BK" >&2
  fi
  exit 2
fi
