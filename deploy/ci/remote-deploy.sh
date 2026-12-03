#!/bin/sh
# =============================================================================
# 在目标服务器上执行一次部署：拉镜像 → 重建容器 → 等健康检查通过
#
# 由 deploy/ci/deploy.sh 通过 ssh 触发；工作目录 = REMOTE_DIR（里面有 docker-compose.yml）
# 输入（通过 ssh 前缀传入）：UNO_IMAGE / UNO_IMAGE_TAG
#
# 本脚本只更新 server 与 caddy；redis 若未启动会一并拉起。
# AI sidecar 与语音（mumble / mumble-gateway）不在本部署范围内。
# =============================================================================
set -eu

log() { printf '==> %s\n' "$*"; }
die() { printf '!! %s\n' "$*" >&2; exit 1; }

UNO_IMAGE="${UNO_IMAGE:-docker.cnb.cool/chenxu233/uno-online}"
UNO_IMAGE_TAG="${UNO_IMAGE_TAG:-latest}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-120}"

[ -f docker-compose.yml ] || die "当前目录缺少 docker-compose.yml（应由流水线同步过来）"
command -v docker >/dev/null 2>&1 || die "服务器上找不到 docker"
docker compose version >/dev/null 2>&1 || die "需要 Docker Compose v2（docker compose version 不可用）"

# ---- 首次部署：补齐配置文件 ----
# .env 放非机密配置；.env.secrets 放 JWT_SECRET 等，只在本机生成、不经过流水线
if [ ! -f .env ]; then
  log "首次部署，生成 .env（非机密默认值）"
  ( umask 022; cat > .env <<'ENVEOF'
# UNO Online 运行时配置（非机密），由 remote-deploy.sh 首次生成
DOMAIN=uno.game.chenxu233.cn
DATABASE_PATH=/data/uno.db
REDIS_URL=redis://redis:6379
DEV_MODE=false
ROOM_IDLE_TIMEOUT_MS=7200000
MUMBLE_ICE_ENABLED=false
ENVEOF
  )
  printf '!! 已生成 .env：生产模式还需要在 .env.secrets 里补第三方登录凭据（GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET 或 QQ_CLIENT_ID / QQ_CLIENT_SECRET）\n' >&2
fi

if [ ! -f .env.secrets ]; then
  log "首次部署，生成 .env.secrets（随机 JWT_SECRET）"
  secret="$(openssl rand -hex 48 2>/dev/null || dd if=/dev/urandom bs=48 count=1 2>/dev/null | od -An -tx1 | tr -d ' \n')"
  (
    umask 077
    printf 'JWT_SECRET=%s\n' "$secret" > .env.secrets
    printf 'GITHUB_CLIENT_ID=\nGITHUB_CLIENT_SECRET=\nQQ_CLIENT_ID=\nQQ_CLIENT_SECRET=\n' >> .env.secrets
  )
  unset secret
fi

# ai-sidecar 与 server 必须用同一个令牌；缺失时本地生成，不经过流水线
if ! grep -q '^UNO_AI_SIDECAR_TOKEN=' .env.secrets 2>/dev/null; then
  log "生成 UNO_AI_SIDECAR_TOKEN（ai-sidecar 与 server 共用）"
  tok="$(openssl rand -hex 32 2>/dev/null || dd if=/dev/urandom bs=32 count=1 2>/dev/null | od -An -tx1 | tr -d ' \n')"
  ( umask 077; printf 'UNO_AI_SIDECAR_TOKEN=%s\n' "$tok" >> .env.secrets )
  unset tok
fi

export UNO_IMAGE_TAG

# ---- 记录当前镜像：新版本起不来时自动回滚 ----
PREV_IMAGE="$(docker inspect --format '{{.Config.Image}}' uno-server 2>/dev/null || true)"
if [ -n "$PREV_IMAGE" ]; then
  log "当前运行镜像：$PREV_IMAGE"
fi

rollback() {
  [ -n "${PREV_IMAGE:-}" ] || { log "没有可回滚的上一版镜像，保持现状"; return 0; }
  prev_tag="${PREV_IMAGE##*:}"
  if [ "$prev_tag" = "$PREV_IMAGE" ]; then prev_tag=latest; fi
  log "回滚到 $UNO_IMAGE:$prev_tag"
  UNO_IMAGE_TAG="$prev_tag" docker compose up -d ai-sidecar server caddy || true
}

log "拉取镜像 $UNO_IMAGE:$UNO_IMAGE_TAG"
if ! docker compose pull server caddy ai-sidecar; then
  cat >&2 <<'HINT'

!! 拉取镜像失败，常见原因：
   1) 该标签的镜像不存在：确认流水线「构建并推送镜像」这一步成功
   2) 制品库拉取需要登录（本项目仓库是公开的，正常不需要）：
        docker login docker.cnb.cool -u cnb -p <CNB 访问令牌>
HINT
  exit 1
fi

log "确保 redis 在运行"
docker compose up -d redis

# ---- 替换容器（在线更新）----
# 旧 server 收到 SIGTERM 后把终态写回 Redis 再退出；新容器启动时读回房间继续对局，
# stop_grace_period=30s 保证这个窗口。--wait 用健康检查判定就绪，起不来就回滚。
log "更新 ai-sidecar（RL 推理，首次启动要加载 ONNX 会话）"
if ! docker compose up -d --no-deps --wait --wait-timeout 180 ai-sidecar; then
  printf '!! ai-sidecar 未能就绪\n' >&2
  docker compose logs --tail 60 ai-sidecar >&2 || true
  rollback
  die "部署失败：ai-sidecar 未就绪"
fi

log "更新 server（等待健康检查，最多 ${HEALTH_TIMEOUT}s）"
if ! docker compose up -d --no-deps --wait --wait-timeout "$HEALTH_TIMEOUT" server; then
  printf '!! server 未能在 %ss 内就绪\n' "$HEALTH_TIMEOUT" >&2
  docker compose logs --tail 120 server >&2 || true
  rollback
  die "部署失败：已尝试回滚到上一版镜像"
fi

log "更新 caddy"
if ! docker compose up -d --no-deps --wait --wait-timeout 60 caddy; then
  printf '!! caddy 未能就绪\n' >&2
  docker compose logs --tail 60 caddy >&2 || true
  rollback
  die "部署失败：已尝试回滚到上一版镜像"
fi

log "健康检查（经 caddy 回环端口）"
health_ok=0
i=0
while [ "$i" -lt 20 ]; do
  i=$((i + 1))
  if curl -fsS -m 3 http://127.0.0.1:8200/api/health >/dev/null 2>&1; then
    health_ok=1
    break
  fi
  sleep 2
done
[ "$health_ok" -eq 1 ] || { docker compose logs --tail 60 server >&2 || true; rollback; die "/api/health 未通过"; }
log "健康检查通过：$(curl -fsS -m 3 http://127.0.0.1:8200/api/health)"

# 把本次运行的 tag 写进 .env：手工执行 docker compose ps/logs/up 时
# 不会因为缺少 UNO_IMAGE_TAG 而插值失败，也不会悄悄回落到别的版本
if grep -q '^UNO_IMAGE_TAG=' .env 2>/dev/null; then
  sed -i "s|^UNO_IMAGE_TAG=.*|UNO_IMAGE_TAG=$UNO_IMAGE_TAG|" .env
else
  printf 'UNO_IMAGE_TAG=%s\n' "$UNO_IMAGE_TAG" >> .env
fi

log "当前运行镜像：$(docker inspect --format '{{.Config.Image}}' uno-server 2>/dev/null || echo 未知)"
docker compose ps
docker image prune -f >/dev/null 2>&1 || true
log "部署完成（游戏中房间会随 Redis 快照恢复，客户端 1~3 秒内自动重连）"
