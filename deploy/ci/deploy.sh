#!/bin/sh
# =============================================================================
# 从 CNB 流水线 SSH 到腾讯云服务器：同步部署文件 → 触发远程部署
#
# 变量来源：
#   密钥仓库 imports（模板 deploy/env/secrets.example.yml）
#     SSH_HOST / SSH_USER / SSH_PORT / SSH_PRIVATE_KEY / [SSH_KNOWN_HOSTS]
#   .cnb.yml 的 env
#     IMAGE_REPO / REMOTE_DIR / APP_DOMAIN
#   CNB 内置
#     CNB_BRANCH（tag_push 事件下即标签名）
# =============================================================================
set -eu

die() { printf '!! %s\n' "$*" >&2; exit 1; }
log() { printf '==> %s\n' "$*"; }

cd "$(dirname "$0")/../.."

[ -n "${SSH_HOST:-}" ] || die "SSH_HOST 未配置 —— 见 deploy/env/secrets.example.yml"
[ -n "${SSH_USER:-}" ] || die "SSH_USER 未配置 —— 见 deploy/env/secrets.example.yml"
[ -n "${SSH_PRIVATE_KEY:-}" ] || die "SSH_PRIVATE_KEY 未配置 —— 见 deploy/env/secrets.example.yml"

TAG="${CNB_BRANCH:-latest}"
IMAGE_REPO="${IMAGE_REPO:-docker.cnb.cool/chenxu233/uno-online}"
REMOTE_DIR="${REMOTE_DIR:-/opt/uno-online}"
SSH_PORT="${SSH_PORT:-22}"
TARGET="$SSH_USER@$SSH_HOST"

log "准备 SSH 凭据"
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
KEY_FILE="$HOME/.ssh/uno_deploy_key"
KH_FILE="$HOME/.ssh/uno_known_hosts"

# 私钥来自密钥仓库的多行变量；去掉可能的 CRLF，否则 ssh 报 invalid format
printf '%s\n' "$SSH_PRIVATE_KEY" | tr -d '\r' > "$KEY_FILE"
chmod 600 "$KEY_FILE"

if [ -n "${SSH_KNOWN_HOSTS:-}" ]; then
  printf '%s\n' "$SSH_KNOWN_HOSTS" | tr -d '\r' > "$KH_FILE"
  STRICT="-o StrictHostKeyChecking=yes"
else
  # 未提供指纹：首次连接时接受并记录（TOFU）。想杜绝中间人可配 SSH_KNOWN_HOSTS
  : > "$KH_FILE"
  ssh-keyscan -p "$SSH_PORT" -T 10 "$SSH_HOST" 2>/dev/null >> "$KH_FILE" || true
  STRICT="-o StrictHostKeyChecking=accept-new"
fi

SSH_OPTS="-i $KEY_FILE -p $SSH_PORT -o UserKnownHostsFile=$KH_FILE -o ConnectTimeout=15 -o ServerAliveInterval=15 -o BatchMode=yes -o IdentitiesOnly=yes $STRICT"
SCP_OPTS="-i $KEY_FILE -P $SSH_PORT -o UserKnownHostsFile=$KH_FILE -o ConnectTimeout=15 -o BatchMode=yes -o IdentitiesOnly=yes $STRICT"

log "同步部署文件到 $TARGET:$REMOTE_DIR"
ssh $SSH_OPTS "$TARGET" "mkdir -p '$REMOTE_DIR'"
scp $SCP_OPTS deploy/docker-compose.prod.yml "$TARGET:$REMOTE_DIR/docker-compose.yml"
scp $SCP_OPTS deploy/ci/remote-deploy.sh "$TARGET:$REMOTE_DIR/remote-deploy.sh"

log "在服务器上执行部署（镜像 $IMAGE_REPO:$TAG）"
ssh $SSH_OPTS "$TARGET" "cd '$REMOTE_DIR' && UNO_IMAGE=$IMAGE_REPO UNO_IMAGE_TAG='$TAG' sh ./remote-deploy.sh"

log "部署完成：https://${APP_DOMAIN:-uno.game.chenxu233.cn}"
