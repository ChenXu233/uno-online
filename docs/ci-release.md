# GitHub CI 与自动发版

## 工作流

### CI

`.github/workflows/ci.yml` 在以下情况运行：

- Pull Request
- push 到 `main`
- GitHub UI 手动触发

它包含两个必须同时通过的 job：

- `Validate`：冻结锁文件安装、发布元数据校验、shared 构建、server 类型检查、client 构建、全仓测试和全仓构建
- `Docker targets`：实际构建 `Dockerfile` 的 `server` 与 `caddy` target，但不推送

所有外部 Action 都固定到完整 commit SHA；Dependabot 每周检查 `.github` Action 更新。

### Release

`.github/workflows/release.yml` 通常由 `v*.*.*` Tag push 触发；已有 Tag 的故障恢复也可从 GitHub UI 或
`gh workflow run` 手动触发。无论触发方式如何，工作流都只检出现有 Tag，并执行相同的 Tag/main/版本校验。工作流会：

1. 确认 Tag 指向 `origin/main` 可达的提交。
2. 确认 Tag、根版本、六个 workspace 版本一致。
3. 确认 CHANGELOG 与客户端 changelog 包含该版本。
4. 使用冻结锁文件重新执行 build、test 和 MCP pack 预检。
5. 构建并推送 Docker Hub：
   - `djkcyl/uno-online-server:v<版本号>`
   - `djkcyl/uno-online-caddy:v<版本号>`
   - 稳定版本同时更新两个镜像的 `latest`
   - `*-beta.N` 版本同时更新两个镜像的 `beta`，但不更新 `latest`
6. 通过 npm Trusted Publishing（OIDC）发布 `@uno-online/mcp@<版本号>`。
7. 从 CHANGELOG 生成或更新 GitHub Release。

预发布 Tag（例如 `v1.2.0-beta.0`）会创建 GitHub prerelease，更新 Docker `beta` 但不更新 Docker
`latest`；npm 包使用预发布标识的第一个字段作为 dist-tag，例如 `0.15.0-beta.0` 发布到 `beta`，不会覆盖
`latest`。
工作流不发布 `mumble-gateway`，也不连接或重启生产服务器；国内制品库镜像以及 `mumble-gateway` 由
CNB 流水线补齐，见本节之后的“CNB 国内镜像流水线”。

生产 Komodo 每天 03:00 检查当前选择的镜像通道，并自动更新 UNO 的 `server` 与 `caddy`。因此“GitHub
workflow 不直接部署”不等于“生产永远需要手工部署”：兼容版本会在制品发布后由 Komodo 的下一次检查接管；
需要立即上线时可在 Komodo 中手动 Check/Deploy。Beta 制品只有在 Stack 已切到 `beta` 时才会自动上线。
破坏性发布必须在推送会移动当前镜像通道的版本 Tag 之前关闭 Stack Auto Update，具体操作见
[部署文档](deployment.md)。

### CNB 国内镜像流水线（`.cnb.yml`）

仓库根目录的 `.cnb.yml` 是 [CNB（cnb.cool）](https://docs.cnb.cool/zh/build/configuration.md) 云原生构建
的配置，负责国内镜像构建。它和 GitHub Actions 的分工是：

| 能力                                      | GitHub Actions      | CNB                        |
| ----------------------------------------- | ------------------- | -------------------------- |
| 代码校验、类型检查、全仓测试              | 是（`ci.yml`）      | 否                         |
| MCP npm 发布（OIDC）                      | 是（`release.yml`） | 否                         |
| Docker Hub 镜像 `djkcyl/uno-online-*`     | 是（`release.yml`） | 否                         |
| 国内制品库镜像 `docker.cnb.cool/<slug>/*` | 否                  | 是（`.cnb.yml`）           |
| 直接部署生产                              | 否                  | 是（可选，需配置部署密钥） |

- **触发与 Tag**：`main` 分支 push 构建并推送 `server`、`ai-sidecar`、`caddy`、`mumble-gateway`
  四个镜像，只打 `main` 与 `sha-<提交>` Tag，刻意不动 `latest`/`beta`；`v*` Tag push 才打精确版本
  Tag，并按是否为预发布决定更新 `latest`（正式版）还是 `beta`（`*-beta.N`）。
- **制品库与凭据**：镜像推到
  `docker.cnb.cool/<CNB_REPO_SLUG_LOWERCASE>/{server,ai-sidecar,caddy,mumble-gateway}`。
  流水线声明 `services: [docker]` 后，CNB 会注入 dind 并自动 `docker login` 到制品库镜像源，
  因此不需要任何仓库 Secret（零密钥配置），也不依赖 Docker Hub 代理。
- **补上 `mumble-gateway`**：`docker-compose.yml` 引用了 `djkcyl/uno-online-mumble-gateway`，
  但 `release.yml` 只构建 `server` 与 `caddy`。CNB 侧用 `mumble.Dockerfile` 把它补上。
- **部署只在 Tag 上、且是可选的**：`main` push 只构建与推送镜像，不碰生产；`v*` Tag push 在镜像
  推送完成后，会在同一条 pipeline 里追加一个 `deploy-production` stage 去目标服务器滚动更新。
  该 stage 在未配置部署密钥时**打印提示并正常跳过**，所以默认状态下推 Tag 依然不会上线。
  具体配置与安全约束见下一节。
- **两条独立 pipeline**：`app-images` 与 `mumble-gateway-image` 并发执行，语音网关构建失败不会连累应用
  镜像。语音网关构建时需要访问公共 npm registry（`yarn global add @mumble-web/gateway`），如果 CNB 构建
  节点网络受限，失败会体现在这条 pipeline 上，不会影响 `server`/`ai-sidecar`/`caddy` 的推送。
- **语法来源**：按官方
  [语法手册](https://docs.cnb.cool/zh/build/grammar.md)、
  [触发规则](https://docs.cnb.cool/zh/build/trigger-rule.md)、
  [内置环境变量](https://docs.cnb.cool/zh/build/build-in-env.md) 与
  [Docker 制品库](https://docs.cnb.cool/zh/artifact/docker.md) 编写，并用官方
  [配置 JSON Schema](https://docs.cnb.cool/conf-schema-zh.json) 做过结构校验。首次在 CNB 上实际运行前，
  需要在 CNB 侧为仓库开启云原生构建；若平台版本有差异，以运行时的报错为准修正字段。

### CNB 自动部署（Tag → 生产）

`v*` Tag push 的 `app-images` pipeline 在 `build-and-push` 之后追加 `deploy-production`：
镜像推完才 SSH 到目标服务器，用叠加了 [`docker-compose.cnb.yml`](../docker-compose.cnb.yml) 的
Compose 滚动更新 `server` / `caddy`（`ai-sidecar` 仅在它本来就在运行时才一起更新）。
同一条 pipeline 内 stage 串行，因此不存在「镜像还没推完就开始部署」的竞态。

**如何启用**：在 CNB 仓库页 `设置` → `云原生构建` → `环境变量` 添加下面四项，建议勾选保密
（值不会出现在构建日志里）：

| 变量             | 必填 | 说明                                                            |
| ---------------- | ---- | --------------------------------------------------------------- |
| `DEPLOY_SSH_KEY` | 是   | 部署私钥，OpenSSH 文本格式（含 `BEGIN`/`END` 行），多行原样粘贴 |
| `DEPLOY_HOST`    | 是   | 目标服务器地址                                                  |
| `DEPLOY_USER`    | 否   | SSH 用户，默认 `ubuntu`；必须能执行 `docker compose`            |
| `DEPLOY_PATH`    | 否   | Compose 目录，默认 `/etc/komodo/stacks/uno-online`              |

对应公钥加入目标服务器该用户的 `~/.ssh/authorized_keys`。本机 `~/.ssh/cnb_deploy.pub`
是为此准备的密钥对（注释 `cnb-deploy`），私钥 `~/.ssh/cnb_deploy` 即 `DEPLOY_SSH_KEY` 的值。

启用前必须先在目标服务器上验证一次手动流程（目录里要有 `.env`、`.env.secrets` 与
`docker-compose.yml`）：

```bash
cd /etc/komodo/stacks/uno-online
UNO_IMAGE_TAG=v0.15.0 docker compose --env-file .env --env-file .env.secrets \
  -f docker-compose.yml -f docker-compose.cnb.yml pull server caddy
UNO_IMAGE_TAG=v0.15.0 docker compose --env-file .env --env-file .env.secrets \
  -f docker-compose.yml -f docker-compose.cnb.yml up -d --no-deps --wait server caddy
```

**部署 stage 的行为**：

- 覆盖文件 `docker-compose.cnb.yml` 每次从仓库上传到目标目录，保证服务器上的 Compose 与仓库一致；
  它只覆盖 `image`，不改动 `docker-compose.yml` 里 Komodo 跟随 Docker Hub 的通道。
- 成功后把 Tag 写进目标目录的 `.last-deployed-tag`；失败时自动用上一个 Tag 重新 `up` 回滚，
  并把 pipeline 标红（不会静默成功）。
- CNB 制品库对公开仓库颁发**匿名 pull token**，目标服务器拉取镜像不需要 `docker login`。
- `mumble-gateway` 不在自动部署范围内（与 Komodo 自动更新忽略列表保持一致）。
- 预发布 Tag 默认**不部署**（`DEPLOY_INCLUDE_PRERELEASE: 'false'`）；要让 `*-beta.N` 也推生产，
  把它改成 `'true'`。

**风险提示（务必先读）**：Tag 一旦推送就会自动上线，而本仓库的发布并不总是兼容的。
`RUNTIME_STATE_GENERATION` 或 `PROTOCOL_VERSION` 递增的破坏性发布会**清空 Redis 运行时状态、
踢掉所有活跃房间**。这类版本要么临时删掉 `DEPLOY_SSH_KEY` 让 stage 跳过、走维护窗口手动部署，
要么在 Tag 前先按[部署文档](deployment.md)排空房间。不要把它当成"打了 Tag 就一定安全"。

## 一次性配置

### Docker Hub

在 GitHub 仓库 `Settings → Environments → release → Environment secrets` 添加：

- `DOCKERHUB_USERNAME`：对 `djkcyl/uno-online-server` 和 `djkcyl/uno-online-caddy` 有 push 权限的账号
- `DOCKERHUB_TOKEN`：Docker Hub access token，不要保存账号密码

Release job 绑定 `release` Environment，因此当前统一使用 Environment secrets，不需要再创建同名的仓库级
Actions secrets。

### npm Trusted Publisher

在 npm 的 `@uno-online/mcp` 包设置中添加 GitHub Actions Trusted Publisher：

- GitHub organization/user：`letsuno`
- Repository：`uno-online`
- Workflow filename：`release.yml`
- Environment：`release`

工作流使用 Node 22 和固定的 npm 11.19.0，并请求 `id-token: write`。不需要、也不应创建长期
`NPM_TOKEN`。

### GitHub Environment

在仓库 `Settings → Environments` 创建 `release`。可按需要添加 required reviewer；如果添加，Tag 发版会在
发布前等待审批。npm Trusted Publisher 的 Environment 必须与 workflow 中的 `release` 完全一致。

### main 保护

在 `Settings → Rules → Rulesets` 中为 `main` 启用分支规则，要求 PR，并把以下检查设为 required：

- `Validate`
- `Docker targets`

不要把 `Release` 设为 main 合并检查；它只在 Tag 上运行。

## 发版

版本号、CHANGELOG、客户端 changelog 和兼容性判断应先通过 PR 合并。合并后同步 main：

### Beta 迭代

Beta 版本使用 `X.Y.Z-beta.N`。每次发布前比较上一个 Beta Tag 到当前分支，只为本次 Beta 增量编写
`CHANGELOG.md` 和客户端 changelog。客户端可以在测试期间显示 Beta 条目；Beta Tag 会更新 Docker 与 npm 的
`beta` 通道，不更新 `latest`。

### Beta 转正式版

正式版说明不能只汇总“最后一个 Beta 之后”的提交。准备 `X.Y.Z` 时先执行：

```bash
git fetch --tags --prune
pnpm release:stable-diff
```

命令自动找到 `HEAD` 可达的上一个正式 `vX.Y.Z` Tag，并输出该 Tag 到 `HEAD` 的提交记录、
`git diff --stat` 和文件变更清单。根据这个完整范围编写正式版 `CHANGELOG.md`。

客户端 changelog 的处理不同：删除同一版本的全部 `X.Y.Z-beta.N` 条目，再在数组顶部添加唯一的 `X.Y.Z`
正式版条目。因此 Beta 日志只在 Beta 测试期间展示，正式发布后前端只显示汇总后的正式版日志。正式
`CHANGELOG.md` 保留历史 Beta 段落，因为它们已经用于对应的 GitHub prerelease。

`pnpm release:check` 会强制客户端首条 changelog 等于当前包版本，并在正式版中拒绝同版本的预发布条目。

### 合并与 Tag

```bash
git fetch --prune origin
git switch main
git pull --ff-only
git tag -a v<版本号> -m "release: v<版本号>"
git push origin v<版本号>
```

Tag push 后在 GitHub Actions 等待 `Release / Publish release` 全部完成。状态兼容发布可等待 Komodo 下次自动
更新，或在面板中立即部署；破坏性发布按[部署文档](deployment.md)中的维护窗口流程手动执行。

## 失败与重试

- 不要移动或复用已经发布的 Tag；代码变更应使用新版本。
- 同一 workflow 可以安全 rerun：已存在的 MCP 版本会跳过 npm publish，GitHub Release 会更新正文。
- Docker 发布失败时可 rerun；相同版本 Tag 始终从同一 Git 提交重新构建。
- 如果 Tag/版本/changelog 校验失败，删除尚未产生任何制品的错误 Tag，修正版本 PR 后创建正确的新 Tag。
- 如果已经有任一制品成功发布，不要删除或移动 Tag。若只需修复发布工作流而制品源码不变，先通过 PR 修复
  `release.yml`，再从默认分支针对原 Tag 执行恢复发布：

  ```bash
  gh workflow run release.yml --ref main -f tag=v<版本号>
  ```

  手动运行仍会检出原 Tag 并执行完整校验；已有 npm 版本会跳过，Docker 镜像从同一 Tag 重建，GitHub Release
  会创建或更新。若必须修改制品源码，则发布新的版本，不能复用原版本号。
