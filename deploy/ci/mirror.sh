#!/bin/sh
# =============================================================================
# 把 CNB 仓库镜像到 GitHub —— CNB 是主场，GitHub 只收代码
#
# 由 .cnb.yml 的 github-mirror 流水线在 main push 与 v* Tag push 时调用：
#   * main push   -> 同步 refs/heads/main
#   * v* Tag push -> 同步该 Tag（已存在则跳过）后再同步 refs/heads/main
# 不创建 GitHub Release，也不触发 GitHub Actions（fork 的 workflow 未启用），
# 只保证两个平台的提交历史一致。
#
# 输入（job env）：
#   GITHUB_MIRROR_REPO   目标仓库，默认 ChenXu233/uno-online
#   GITHUB_MIRROR_TOKEN  目标仓库的 fine-grained PAT，权限只需 Contents: Read and write
#   CNB_BRANCH           CNB 内置变量：分支名或 Tag 名
#
# 没配 token 时只打印提示并正常退出（流水线本身还设了 allowFailure），
# 避免镜像尚未启用就把每次 push 都标红。
# =============================================================================
set -eu

# CI 里没有终端；token 失效时不要让 git 卡在交互式凭据提示上。
GIT_TERMINAL_PROMPT=0
export GIT_TERMINAL_PROMPT

log() { printf '==> %s\n' "$*"; }

repo="${GITHUB_MIRROR_REPO:-ChenXu233/uno-online}"
token="${GITHUB_MIRROR_TOKEN:-}"
branch="${CNB_BRANCH:-}"

if [ -z "$token" ]; then
  log "未配置 GITHUB_MIRROR_TOKEN，跳过 GitHub 镜像"
  log "在密钥仓库 ChenXu233/secrets 的 uno-mirror.yml 里配置 GITHUB_MIRROR_TOKEN=<fine-grained PAT>"
  exit 0
fi

[ -n "$branch" ] || { log "CNB_BRANCH 为空，无法判断要同步的引用"; exit 1; }

case "$branch" in
  main|v*) ;;
  *) log "跳过 ${branch}：只镜像 main 与 v* Tag"; exit 0 ;;
esac

# CNB 检出的是完整仓库；万一遇到浅克隆，先补齐历史，否则 GitHub 会拒绝推送。
if [ -f .git/shallow ]; then
  log "检测到浅克隆，补齐历史后再推送"
  git fetch --quiet --unshallow --tags origin
fi

# token 只放进 HTTP 头，不出现在 URL / 命令行 / 日志里。
auth=$(printf 'x-access-token:%s' "$token" | base64 | tr -d '\n')
url="https://github.com/${repo}.git"

git_remote() {
  git -c "http.extraheader=AUTHORIZATION: basic ${auth}" "$@"
}

push_ref() {
  git_remote push --quiet "$url" "$1"
}

sync_tag() {
  tag_ref="refs/tags/${branch}"

  # 已经发布的 Tag 不移动：远端有同名 Tag 就跳过，让运维显式处理。
  if [ -n "$(git_remote ls-remote --tags --quiet "$url" "$tag_ref")" ]; then
    log "GitHub 上已存在 Tag ${branch}，跳过"
    return 0
  fi

  # 本地有 Tag 对象就推 Tag 对象（保留 annotated tag），否则按轻量 Tag 推当前提交。
  if git rev-parse --verify --quiet "$tag_ref" >/dev/null; then
    src="$tag_ref"
  else
    src="HEAD"
  fi

  log "同步 Tag ${branch} 到 github.com/${repo}"
  push_ref "${src}:${tag_ref}"
}

if [ "$branch" = "main" ]; then
  log "同步 main 到 github.com/${repo}"
  push_ref "HEAD:refs/heads/main"
else
  sync_tag
  log "同步 main 到 github.com/${repo}"
  push_ref "HEAD:refs/heads/main"
fi

log "GitHub 镜像完成：${branch}"
