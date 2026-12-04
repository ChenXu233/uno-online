# GitHub CI 与自动发版

> 本文描述的是**上游 [letsuno/uno-online](https://github.com/letsuno/uno-online)** 的 GitHub 发布体系。
> 本仓库是它的 fork，日常开发与镜像发布走 CNB（见下文「CNB 国内镜像流水线」）；文中出现的
> `letsuno`、`djkcyl` 等账号属于上游或上游维护者，本 fork 没有对应的 GitHub Actions 权限。
> 上游署名与修改范围见 [NOTICE](../NOTICE)。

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

| 能力                                      | GitHub Actions      | CNB                           |
| ----------------------------------------- | ------------------- | ----------------------------- |
| 代码校验、类型检查、全仓测试              | 是（`ci.yml`）      | 否                            |
| MCP npm 发布（OIDC）                      | 是（`release.yml`） | 否                            |
| Docker Hub 镜像 `djkcyl/uno-online-*`     | 是（`release.yml`） | 否                            |
| 国内制品库镜像 `docker.cnb.cool/<slug>/*` | 否                  | 是（`.cnb.yml`）              |
| GitHub 代码镜像（`main` / `v*` → fork）   | 否                  | 是（`github-mirror` 流水线）  |
| 直接部署生产                              | 否                  | 是（`v*` Tag → `deploy` job） |

- **触发与 Tag**：`main` 分支 push 构建并推送 `server`、`ai-sidecar`、`caddy`、`mumble-gateway`
  四个镜像，只打 `main` 与 `sha-<提交>` Tag，刻意不动 `latest`/`beta`；`v*` Tag push 才打精确版本
  Tag，并按是否为预发布决定更新 `latest`（正式版）还是 `beta`（`*-beta.N`）。
- **制品库与凭据**：镜像推到
  `docker.cnb.cool/<CNB_REPO_SLUG_LOWERCASE>/{server,ai-sidecar,caddy,mumble-gateway}`。
  流水线声明 `services: [docker]` 后，CNB 会注入 dind 并自动 `docker login` 到制品库镜像源，
  因此不需要任何仓库 Secret（零密钥配置），也不依赖 Docker Hub 代理。
- **补上 `mumble-gateway`**：`docker-compose.yml` 引用了 `djkcyl/uno-online-mumble-gateway`，
  但 `release.yml` 只构建 `server` 与 `caddy`。CNB 侧用 `mumble.Dockerfile` 把它补上。
- **部署只在 Tag 上**：`main` push 只构建与推送镜像，不碰生产；`v*` Tag push 在镜像推送完成后，
  由同一条 pipeline 里的 `deploy` job 部署到腾讯云服务器。做法与
  [ChenXu233/yoyo](https://cnb.cool/ChenXu233/yoyo) 一致：连接信息放私有密钥仓库，部署脚本随仓库走。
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

`v*` Tag push 的 `app-images` pipeline 在 `build-and-push` 之后是 `deploy` job：
SSH 到腾讯云服务器，同步 compose 与远程脚本，拉镜像、滚动更新 `server` / `caddy`，
等健康检查通过才算成功（失败自动回滚到上一版并让流水线红灯）。

结构与 [ChenXu233/yoyo](https://cnb.cool/ChenXu233/yoyo) 保持一致：

| 文件                                                                  | 作用                                                        |
| --------------------------------------------------------------------- | ----------------------------------------------------------- |
| [`deploy/ci/deploy.sh`](../deploy/ci/deploy.sh)                       | 流水线侧：写 SSH 凭据 → `scp` 部署文件 → 触发远程部署       |
| [`deploy/ci/remote-deploy.sh`](../deploy/ci/remote-deploy.sh)         | 服务器侧：拉镜像 → 重建容器 → 等健康检查 → 失败回滚         |
| [`deploy/docker-compose.prod.yml`](../deploy/docker-compose.prod.yml) | 生产 compose，由流水线同步成服务器上的 `docker-compose.yml` |
| [`deploy/env/secrets.example.yml`](../deploy/env/secrets.example.yml) | 密钥仓库文件模板（SSH 连接信息）                            |

**如何启用**：在 CNB 的私有密钥仓库 `ChenXu233/secrets` 里新建 `uno-deploy.yml`，
内容照 [`deploy/env/secrets.example.yml`](../deploy/env/secrets.example.yml) 填：

| 变量              | 必填 | 说明                                                       |
| ----------------- | ---- | ---------------------------------------------------------- |
| `SSH_HOST`        | 是   | 服务器地址，当前为 `124.221.75.145`                        |
| `SSH_USER`        | 是   | SSH 用户，当前为 `ubuntu`（需在 docker 组）                |
| `SSH_PORT`        | 否   | 默认 `22`                                                  |
| `SSH_PRIVATE_KEY` | 是   | 部署私钥整段（含 `BEGIN`/`END` 行）                        |
| `SSH_KNOWN_HOSTS` | 否   | 配了就启用 `StrictHostKeyChecking=yes`；不配则首次自动接受 |

对应公钥加入该用户 `~/.ssh/authorized_keys`。`.cnb.yml` 里 `imports` 的地址必须与文件名
完全一致：`https://cnb.cool/ChenXu233/secrets/-/blob/main/uno-deploy.yml`。

**服务器侧的一次性准备**（部署目录 `/opt/uno-online`，由 `.cnb.yml` 的 `REMOTE_DIR` 控制）：

- 装好 Docker 与 Compose v2，`ubuntu` 在 `docker` 组里
- 目录里要有 `.env`（非机密）与 `.env.secrets`（`JWT_SECRET`、
  `UNO_AI_SIDECAR_TOKEN` 等）；两者缺失或在缺少对应变量时，`remote-deploy.sh` 会在首次
  部署时生成。`UNO_AI_SIDECAR_TOKEN` 由服务器本地生成，server 与 ai-sidecar 共用同一个文件，
  不会经过流水线
- 公网入口由宿主机 Caddy 负责：`/etc/caddy/Caddyfile` 里的 `uno.game.chenxu233.cn`
  反代到 `127.0.0.1:8200`（容器里只绑回环端口）

**部署 job 的行为**：

- `imports` 挂在 Job 级，所以密钥文件缺失只会让 `deploy` 这一步失败，镜像构建照常完成
- 更新 `ai-sidecar` / `server` / `caddy`；`redis` 若未启动会一并拉起。语音
  （`mumble` / `mumble-gateway`）不在部署范围，客户端不渲染语音入口。`ai-sidecar` 起不来时
  部署失败并回滚，游戏服本身不依赖它
- 部署完成后轮询 `http://127.0.0.1:8200/api/health`，通过才算成功
- 新容器起不来时自动回滚到上一版镜像，并把流水线标红（不会静默成功）
- CNB 制品库对公开仓库颁发匿名 pull token，服务器拉镜像不需要 `docker login`
- 每个 `v*` Tag 都会部署，**包括 `*-beta.N` 预发布**

**风险提示（务必先读）**：Tag 一旦推送就会自动上线，而本仓库的发布并不总是兼容的。
`RUNTIME_STATE_GENERATION` 或 `PROTOCOL_VERSION` 递增的破坏性发布会**清空 Redis 运行时状态、
踢掉所有活跃房间**。这类版本要先把密钥仓库里的 `uno-deploy.yml` 临时改名为别的（或删掉
`SSH_HOST`），让 `deploy` job 失败跳过，走维护窗口手动部署——详见
[部署文档](deployment.md) 的破坏性发布步骤。不要把它当成"打了 Tag 就一定安全"。

### GitHub 代码镜像（CNB → GitHub）

CNB 是主场，GitHub fork 只做**代码镜像**：`main` 与 `v*` Tag 的提交历史会自动同步过去，
但不在 GitHub 创建 Release，也不触发 GitHub Actions（fork 的 workflow 未启用）。

- **流水线**：`.cnb.yml` 里 `main.push` 与 `v*` Tag 各有一条独立的 `github-mirror`，与镜像构建
  并发执行，并设了 `allowFailure: true`——镜像出问题不会把构建或部署染红。
- **脚本**：[`deploy/ci/mirror.sh`](../deploy/ci/mirror.sh)。`main` push 推 `refs/heads/main`，
  Tag push 推该 Tag 再推 `main`；其它分支不镜像。token 只放进 `http.extraheader`，不进 URL 和日志。
- **凭据**：私有密钥仓库 `ChenXu233/secrets` 的 `uno-mirror.yml`，模板见
  [`deploy/env/mirror-secrets.example.yml`](../deploy/env/mirror-secrets.example.yml)。
  用 fine-grained PAT（Repository access 只选 `ChenXu233/uno-online`，Permissions 只给
  `Contents: Read and write`）。没配时流水线只打印提示并跳过。
- **不回退**：GitHub 侧如果有领先提交，普通 `git push` 会被拒绝；脚本不带 `--force`，
  先处理掉 GitHub 侧再重跑。已经发布的 Tag 不要移动，代码变更走新版本。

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
