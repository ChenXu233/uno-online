# ---- Stage 1: Build base ----
FROM node:22-slim AS build-base
RUN corepack enable && corepack prepare pnpm@10.11.0 --activate
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-pip make g++ ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# ---- Stage 2: Install dependencies ----
# pnpm install --frozen-lockfile 会逐条校验 pnpm-lock.yaml 的 importers，
# 只要缺少任意一个 workspace 包的 package.json，安装就会以
# ERR_PNPM_OUTDATED_LOCKFILE 失败。因此这里必须 COPY packages/* 下全部七个包的
# package.json；新增 workspace 包时必须同步补一行，否则镜像构建会断在这一步。
FROM build-base AS deps
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/ai-sidecar/package.json packages/ai-sidecar/
COPY packages/client/package.json packages/client/
COPY packages/admin/package.json packages/admin/
COPY packages/mcp/package.json packages/mcp/
COPY packages/e2e/package.json packages/e2e/
RUN pnpm install --frozen-lockfile --registry https://registry.npmmirror.com

# ---- Stage 3: Build client ----
FROM deps AS build-client
COPY packages/shared/ packages/shared/
COPY packages/client/ packages/client/
ARG VITE_API_URL=""
ENV VITE_API_URL=$VITE_API_URL
RUN pnpm --filter @uno-online/shared build && pnpm --filter @uno-online/client build

# ---- Stage 4: Build admin ----
FROM deps AS build-admin
COPY packages/shared/ packages/shared/
COPY packages/admin/ packages/admin/
RUN pnpm --filter @uno-online/shared build && pnpm --filter @uno-online/admin build

# ---- Stage 5: Build server + prune to prod deps ----
FROM deps AS build-server
COPY packages/shared/ packages/shared/
COPY packages/server/ packages/server/
# 注意：结尾不能用裸 `; true`（那会让整条 RUN 永远退出 0，把 build/deploy 失败吞掉，
# 只能等到后面 COPY 才报错）。这里用 subshell 让 find 的失败不影响整体退出码。
RUN pnpm --filter @uno-online/shared build \
  && pnpm --filter @uno-online/server build \
  && pnpm deploy --filter @uno-online/server --prod --legacy /app/deploy \
  && (find /app/deploy/node_modules -name '*linuxmusl*' -exec rm -rf {} + 2>/dev/null || true)

# ---- Stage 6: Server runtime ----
# 这里的 server 就是实施方案里的 server-lite：onnxruntime-node 与 esbuild 已随
# AI 推理整体迁到 packages/ai-sidecar，game server 进程内不再有任何 ONNX/esbuild 代码。
# 因此本 fork 不再需要 server-lite / server 双镜像矩阵，也不再提供「装 ORT 的 server」
# 变体；需要 AI 推理时另起 ai-sidecar target（见下方 Stage 7、8）。
FROM node:22-slim AS server
WORKDIR /app
COPY --from=build-server /app/deploy/ /app/
COPY --from=build-server /app/packages/server/dist/ /app/dist/

EXPOSE 3001

CMD ["node", "dist/index.js"]

# ---- Stage 7: Build AI sidecar + prune to prod deps ----
# onnxruntime-node 与 esbuild 都是 dependencies，--prod 部署必须真的把它们带进
# /app/deploy-sidecar/node_modules；下面的 test -d 就是为这条约定兜底。
# 模型由 ai-sidecar 的 build 脚本（tsc && build:copy-model）从 src/models 拷到
# dist/models，运行时靠 import.meta.url 相对定位，所以 dist/models 必须存在。
FROM deps AS build-sidecar
COPY packages/shared/ packages/shared/
COPY packages/ai-sidecar/ packages/ai-sidecar/
RUN set -eux; \
  pnpm --filter @uno-online/shared build; \
  pnpm --filter @uno-online/ai-sidecar build; \
  test -f packages/ai-sidecar/dist/models/uno-rl.onnx; \
  test -f packages/ai-sidecar/dist/models/uno-rl.manifest.json; \
  pnpm deploy --filter @uno-online/ai-sidecar --prod --legacy /app/deploy-sidecar; \
  test -d /app/deploy-sidecar/node_modules/onnxruntime-node; \
  test -d /app/deploy-sidecar/node_modules/esbuild; \
  test -f /app/deploy-sidecar/node_modules/@uno-online/shared/dist/index.js; \
  find /app/deploy-sidecar/node_modules -name '*linuxmusl*' -exec rm -rf {} + 2>/dev/null || true

# ---- Stage 8: AI sidecar runtime ----
# 可选部署的独立推理进程：只有它加载 ONNX / esbuild，未部署时游戏服完全正常。
# 注意 onnxruntime-node 自带各平台预编译库（bin/napi-v6 全平台约 250MB），
# 本镜像只按 linux/amd64 使用，暂未裁剪；如需瘦身可按 TARGETARCH 删除其它平台目录。
FROM node:22-slim AS ai-sidecar
WORKDIR /app
COPY --from=build-sidecar /app/deploy-sidecar/ /app/
COPY --from=build-sidecar /app/packages/ai-sidecar/dist/ /app/dist/

EXPOSE 3010

CMD ["node", "dist/index.js"]

# ---- Stage 9: Caddy (client + admin) ----
FROM caddy:2-alpine AS caddy
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=build-client /app/packages/client/dist/ /srv/
COPY --from=build-admin /app/packages/admin/dist/ /srv/admin/
EXPOSE 80 443
CMD ["sh", "-c", "INSTANCE_START=$(date -u +%Y-%m-%dT%H:%M:%SZ) exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile"]
