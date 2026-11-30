# UNO Online 自建分支改造方案

> 目标:合并 UNO Flip 模式 → 语音做成可开关能力 → AI 推理外置为 sidecar → 压低内存 → CNB 构建发布
>
> 状态:方案待确认 · 编制:2026-11-29

---

## 1. 背景

当前仓库是 [letsuno/uno-online](https://github.com/letsuno/uno-online) 的 fork（分发仓库：
[cnb.cool/ChenXu233/uno-online](https://cnb.cool/ChenXu233/uno-online)），编制时与上游 `main` 完全同步(0/0 分叉)。计划做四件事:

1. 合入上游 PR [#211](https://github.com/letsuno/uno-online/pull/211) 的 UNO Flip 模式
2. 修复语音面板"不可用却仍然显示"的问题
3. 把 RL 机器人推理外置为 sidecar 容器
4. 通过 CNB 构建镜像并发布制品,服务器只拉取运行

### 1.1 关键约束

- **上游同步能力必须保住**。fork 的最大价值是能 `git fetch upstream` 快进,所有改动都要控制"与上游的冲突面"。
- **classic 模式零回归**。Flip 改造不得改变经典模式的任何行为。
- **降级不能崩**。语音、AI 任一不可用时,游戏必须正常运行。

---

## 2. 核心发现:AI 与语音的现状不对称

这是整个方案的设计起点,**两者必须用不同手段处理**。

### 2.1 AI 能力:已经在动态发现,不需要新机制

客户端拉取 AI 引擎列表走的是**现成的 socket 事件** `room:list_ai_providers`([room-events.ts:927](packages/server/src/ws/room-events.ts#L927)),而消费方 [AiProviderMenuItems.tsx](packages/client/src/features/game/components/AiProviderMenuItems.tsx) **已经处理了空列表**:

```tsx
providers.length === 0 ? (
  <div className="px-3 py-2 text-xs text-muted-foreground">{error ?? '暂无可用的 AI 引擎'}</div>
) : ...
```

**结论:sidecar 不部署时,AI 菜单自动显示"暂无可用的 AI 引擎",无需任何客户端改动。**

另外确认:客户端的难度选择器**只暴露规则难度** —— [bot-difficulty.ts:61](packages/client/src/features/game/constants/bot-difficulty.ts#L61) 的 `RULE_BOT_DIFFICULTY_LIST` 只有 novice/easy/normal/hard;RL 机器人是走 [SeatContextMenu.tsx:93-101](packages/client/src/features/game/components/SeatContextMenu.tsx#L93-L101) 的独立"AI 引擎"子菜单添加的。

### 2.2 语音能力:没有发现机制,这是 bug 根源

语音面板在 [RoomPage.tsx:525](packages/client/src/features/game/pages/RoomPage.tsx#L525) 和 [GamePage.tsx:427](packages/client/src/features/game/pages/GamePage.tsx#L427) **无条件挂载**,且**不会自我隐藏**。

唯一的能力探测 `voice:channel:get` 只在**用户点击"加入语音"之后**才调用([VoicePanel.tsx:123](packages/client/src/shared/voice/VoicePanel.tsx#L123)),而且返回值语义含糊:

- [channel-manager.ts:22](packages/server/src/voice/channel-manager.ts#L22) — ICE 关闭时 `ensureRoomChannel` 直接 `return null`
- [VoicePanel.tsx:125](packages/client/src/shared/voice/VoicePanel.tsx#L125) — 收到 null 就抛 `'房间语音频道尚未就绪'`

所以 `MUMBLE_ICE_ENABLED=false` 时,用户看到面板 → 点加入 → 报错"房间语音频道尚未就绪"。**这个错误信息还是误导性的**(实际是语音功能整体未启用,不是"尚未就绪")。

### 2.3 因此的设计差异

| 能力 | 发现机制                                | 需要新增   |
| ---- | --------------------------------------- | ---------- |
| AI   | `room:list_ai_providers`(已存在,socket) | **不需要** |
| 语音 | 无                                      | **需要**   |

---

## 3. 语音能力标志

### 3.1 方案选择

`/api/server/info`([routes.ts:12](packages/server/src/plugins/core/server-info/routes.ts#L12))是已有的公开 HTTP 端点,返回 [ServerInfo](packages/shared/src/types/server.ts)。语音是**服务端级属性**(不是房间级),放这里最合适:可缓存、进房间前就能判断、还能顺带服务运维监控。

> 备选方案是在 socket 上加 `voice:available` 事件,与 AI 的 `room:list_ai_providers` 风格一致。但语音属性与房间无关,走 HTTP 更简单。

### 3.2 改动(3 处)

**① `packages/shared/src/types/server.ts`**

```ts
export interface ServerInfo {
  name: string;
  version: string;
  motd: string;
  onlinePlayers: number;
  activeRooms: number;
  uptime: number;
  /** mumble + gateway + ICE 三者是否齐全;false 时客户端不渲染语音面板 */
  voiceEnabled: boolean;
}
```

**② `packages/server/src/plugins/core/server-info/routes.ts`**

```ts
const info: ServerInfo = {
  name: config.serverName,
  version: pkg.version,
  motd: config.serverMotd,
  onlinePlayers: io.engine.clientsCount,
  activeRooms: roomCodes.length,
  uptime: Math.floor(process.uptime()),
  voiceEnabled: config.mumbleIce.enabled,
};
```

> 用 `config.mumbleIce.enabled` 作为单一真相源是准确的:语音要真能用必须 mumble + gateway + ICE **三者齐全**,而 ICE 是唯一由服务端自己知道的开关。compose 里 `MUMBLE_ICE_ENABLED` 默认是 `${MUMBLE_ICE_ENABLED:-true}`,而 [.env.example](.env.example) 写的是 `false` —— **两处默认值不一致,部署时必须显式声明**。

**③ 新增 `packages/client/src/shared/voice/useVoiceAvailable.ts`**

同源拉一次 `/api/server/info`,模块级缓存避免重复请求:

```ts
let cached: boolean | null = null;
let inflight: Promise<boolean> | null = null;

function load(): Promise<boolean> {
  if (cached !== null) return Promise.resolve(cached);
  if (!inflight) {
    inflight = fetch('/api/server/info', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(info => {
        cached = info?.voiceEnabled ?? false;
        return cached;
      })
      .catch(() => {
        cached = false;
        return false;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

export function useVoiceAvailable(): boolean {
  const [value, setValue] = useState(cached ?? false);
  useEffect(() => {
    if (cached !== null) {
      setValue(cached);
      return;
    }
    let active = true;
    void load().then(v => {
      if (active) setValue(v);
    });
    return () => {
      active = false;
    };
  }, []);
  return value;
}
```

**④ 只在 `VoicePanel.tsx` 内加守卫**(不动 RoomPage/GamePage)

```tsx
export default function VoicePanel() {
  const voiceAvailable = useVoiceAvailable();  // ← 放在所有 hooks 的最前面
  ...现有全部 hooks...
  if (!voiceAvailable) return null;            // ← 放在主 return 之前
  return (...)
}
```

> **必须注意**:React 不允许条件调用 hooks。守卫要放在**所有 hooks 执行完之后、主 return 之前**,不能在函数开头提前 return,否则 hooks 顺序会变。

### 3.3 为什么只改一个文件

`VoicePanel.tsx` 是近期才新增的大改文件,上游不会频繁触碰。只动它一处,以后 `merge upstream/main` 基本无冲突。改 RoomPage/GamePage 反而会多两个冲突点。

### 3.4 可选优化

把 `ServerInfo.voiceEnabled` 也回填到 admin 后台和健康检查,便于运维确认当前部署形态。非必需。

---

## 4. AI Sidecar 设计

### 4.1 为什么外置

当前 `onnxruntime-node` 通过**静态导入链**在服务端启动时必然加载:

```
server/src/ws/room-events.ts:64
  → ai/rl-onnx.ts
    → ai/model-registry.ts
      → ai/onnx-provider.ts        → import * as ort from 'onnxruntime-node'
      → ai/onnx-runtime.ts         → import * as ort from 'onnxruntime-node'
      → ai/community-plugin.ts     → import { transformSync } from 'esbuild'
        → ai/community-onnx-runtime.ts → import * as ort from 'onnxruntime-node'
```

后果:

- ORT 原生库常驻(**约 80–150 MB**),即使这个部署根本不用 AI 机器人
- 社区插件是第三方 `strategy.ts`,被 `transformSync` 转译后**在游戏服进程内执行** —— 等同于把第三方代码和 SQLite、Redis 凭据、JWT secret 放在同一个进程里

#### 启动链上全部静态加载项(实测)

不止 ORT,以下几项同样是**顶层静态导入**,服务端一启动就全部驻留:

| 依赖               | 位置                                                                              | 是否受开关控制            | 处理方式         |
| ------------------ | --------------------------------------------------------------------------------- | ------------------------- | ---------------- |
| `onnxruntime-node` | `ai/onnx-runtime.ts:3`、`ai/onnx-provider.ts:1`、`ai/community-onnx-runtime.ts:1` | ❌ 无条件                 | **迁到 sidecar** |
| `esbuild`          | `ai/community-plugin.ts:5`                                                        | ❌ 无条件                 | **迁到 sidecar** |
| `@zeroc/ice`       | `voice/channel-manager.ts:1`                                                      | ❌ **ICE 关闭也照常加载** | **改懒加载**     |
| `sharp`(libvips)   | `plugins/core/auth/avatar.ts:1`                                                   | ❌ 头像路由注册即加载     | **改懒加载**     |

> ⚠️ `channel-manager.ts` 的 `Ice` 是顶层导入,而 `VoiceChannelManager` 在 [socket-handler.ts:167](packages/server/src/ws/socket-handler.ts#L167) 被构造、位于启动链上。所以**即使完全不部署语音,ICE 库依然常驻**。这是 sidecar 拆分覆盖不到的另一块,必须单独处理。

外置 ORT/esbuild 并让 ICE/sharp 懒加载后,这四个问题一起解决,并且**社区 AI 插件崩溃/OOM 不会再拖垮游戏服**。

### 4.2 边界:按 `AiProvider` 接口切

[ai/provider.ts:65-69](packages/server/src/ai/provider.ts#L65-L69) 定义的接口就是天然分界线:

```ts
export interface AiProvider {
  readonly metadata: AiProviderMetadata;
  decide(request: AiDecisionRequest, signal: AbortSignal): Promise<AiProviderDecision>;
  dispose(): Promise<void>;
}
```

`AiDecisionRequest` 已自带 `candidates`(含 features/heuristicScore/teacherPreferred)和 `communityData`([provider.ts:25-34](packages/server/src/ai/provider.ts#L25-L34)),**sidecar 不需要访问任何游戏状态**。干净的 RPC 边界。

#### 迁到 sidecar

| 文件                               | 说明                                    |
| ---------------------------------- | --------------------------------------- |
| `ai/onnx-runtime.ts`               | ONNX session 加载                       |
| `ai/onnx-provider.ts`              | 内置 RL provider 实现                   |
| `ai/model-registry.ts`             | provider 注册表、内置模型加载、插件加载 |
| `ai/community-onnx-runtime.ts`     | 社区插件 ONNX 运行时                    |
| `ai/community-plugin.ts`           | 社区插件加载(esbuild 转译)              |
| `ai/models/uno-rl.onnx`            | 模型本体(1.11 MB)                       |
| `ai/models/uno-rl.manifest.json`   | 模型清单                                |
| 依赖 `onnxruntime-node`、`esbuild` |                                         |

#### 留在 core

| 文件                            | 说明                                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------- |
| `ai/rl-onnx.ts`                 | 决策编排、候选枚举、教师基线、**降级逻辑**                                              |
| `ai/provider.ts`                | 共享契约(纯类型)                                                                        |
| `ws/room-events.ts`             | 调用方                                                                                  |
| `@uno-online/shared` 的编码函数 | `encodeRlActionPlan` / `enumerateLegalActionPlans` / `heuristicRlPlanScore` 均在 shared |

**关键**:`buildCommunityData()`([rl-onnx.ts:52](packages/server/src/ai/rl-onnx.ts#L52))留在 core —— 它按 `dataAccess` 权限装配数据后塞进 `request.communityData`,sidecar 只消费,不碰游戏状态。

### 4.3 HTTP 协议

sidecar 是**内部网络**服务,不做公网暴露。

```
GET  /healthz
  → 200 { "status": "ok", "providers": 2, "ort": true }

GET  /v1/providers
  → 200 { "providers": AiProviderMetadata[] }

POST /v1/decide
  body: { "providerId": string, "request": AiDecisionRequest }
  → 200 { "decision": AiProviderDecision }
  → 404 provider 不存在
  → 504 超出 deadline
```

鉴权:请求头 `X-UNO-AI-Token`,两侧从同一环境变量读取。内网也做,防容器间串访。

**deadline 传递**:`request.deadlineMs` 在请求体内,sidecar 必须用它约束推理;core 侧 `predictWithDeadline()`([rl-onnx.ts:138](packages/server/src/ai/rl-onnx.ts#L138))已有 `AbortSignal` 超时,双侧生效。

### 4.4 Core 侧改动

新增 `server/src/ai/remote-provider.ts`:

```ts
class RemoteAiProvider implements AiProvider {
  constructor(
    readonly metadata: AiProviderMetadata,
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  async decide(request: AiDecisionRequest, signal: AbortSignal): Promise<AiProviderDecision> {
    const res = await fetch(`${this.baseUrl}/v1/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-uno-ai-token': this.token },
      body: JSON.stringify({ providerId: this.metadata.id, request }),
      signal,
    });
    if (!res.ok) throw new Error(`ai sidecar ${res.status}`);
    return ((await res.json()) as { decision: AiProviderDecision }).decision;
  }

  async dispose(): Promise<void> {}
}
```

`AiProviderRegistry` 保留在 core 但**瘦身**为远程注册表:

- 删除内置模型加载、ONNX、插件加载逻辑
- 启动时后台探测 `GET /v1/providers` 填充 metadata 缓存
- **探测失败不阻塞启动**,退避重试(5s / 15s / 60s)
- `get(providerId)` 命中缓存则返回 `RemoteAiProvider`,否则 null

> ⚠️ **必须先做的前置梳理**:`AiProviderRegistry` 的其余成员(`communityRoot()`、`settingsPath()`、`listEnabled()`、启用/禁用持久化)被 **admin 后台 API** 使用(已确认 [admin-types.ts:13](packages/admin/src/lib/admin-types.ts#L13) 存在 `aiProviderId`)。拆分时需一并迁移或改为代理到 sidecar。**直接搬会导致大面积编译错误,这是拆分最容易被低估的部分。**

### 4.5 降级:现成的,不用新写

[rl-onnx.ts](packages/server/src/ai/rl-onnx.ts) 已有完整降级链路:

```ts
// :184  非 rl 难度 → 直接规则机器人,不碰 AI
// :207  provider 为 null → fallbackDecision
// :233  decide 抛错 → warnOnce + fallbackDecision
```

sidecar 宕机/超时/未部署时,**游戏自动退回规则机器人**,不卡死也不刷屏(`warnOnce` 每个 provider 只警告一次)。

这决定了 core **不要对 sidecar 建立硬 `depends_on`** —— sidecar 起不来不能让游戏服起不来。

### 4.6 收益与代价(如实)

| 项             | 变化                                              |
| -------------- | ------------------------------------------------- |
| 不用 AI 的部署 | **真的省**:core 不再加载 ORT,约 −80~150 MB        |
| 用 AI 的部署   | **总量不降**,由两个容器分摊;收益是隔离性          |
| 镜像           | core 镜像去掉 ORT 与 esbuild,明显变小             |
| 安全性         | 社区插件不再与游戏服同进程,**这是主要收益**       |
| 治理           | sidecar 可独立重启/限内存/单独升级,崩溃不拖垮游戏 |

> **注意**:sidecar 不是"凭空省内存"的手段。如果打算用 RL 机器人,内存总量不会减少,只是搬了个地方。真正的节省来自"**可以选择根本不运行它**"。

---

## 5. Flip 合并策略

### 5.1 策略:cherry-pick 两个 commit,不 merge 分支

PR 分支 `feat/uno-flip-mode` 的 merge-base 是 2026-05 的 `b7e0e08`,分支裹着 **72 个上游早已合并的历史提交**。直接 merge 会把 5 月的代码树拖回来覆盖当前 main。

**只取真正的两个 commit**:

```
cb480258  docs: 新增 UNO Flip 模式设计文档      (685 行)
8a2d3fa6  feat: UNO Flip 模式                  (65 文件,+4728/−297)
```

> GitHub 显示 345 文件 / +25678−7079 是假象,来自 merge-base 过旧。

### 5.2 四层解冲突

实测 cherry-pick 到当前 main:**34 个文件冲突、约 95 处冲突块**。按性质分四层:

#### 第 1 层 · 数据模型(低冲突,先解)

`types/card.ts`、`types/game.ts`、`types/player-view.ts`、`constants/index.ts`、新增 `constants/flip-deck.ts`、`rules/flip.ts`、`rules/deck.ts`

采用 PR 的"**当前活动面 + `back`**"设计:classic 模式下 `back === undefined`,既有 187 处 `card.type`/`card.color` 读取点零改动。

#### 第 2 层 · 规则引擎(高冲突,必须读懂)

`rules/game-engine.ts`(**11 处**)、`validation.ts`(3)、`setup.ts`(5)、`scoring.ts`(1)、`rules/index.ts`

冲突根因:上游 #213「修复牌堆耗尽与自动操作死循环」重写了 `game-engine.ts` 的 `handlePass`,新增 `isPassStalemate`、`isStuckAtHandLimit`、`legal-action-plans.ts`。Flip 的改动写在这个重写**之前**。

**绝对不能用 ours/theirs 糊** —— 必须判断 Flip 的罚摸牌(`+1`/`+5`/`Wild Draw Color`)如何与新的 stalemate 判定共存。

#### 第 3 层 · 机器人(丢弃,不合并)

`rules/bot/bot-strategy.ts`(2)、`bot/card-evaluator.ts`(3)、`autopilot-strategy.ts`(2)

`git checkout --ours` **全部保留 main 版本**。理由:#213 已用 `automation-cycle-guard.ts`(确定性状态指纹)+ `legal-action-plans.ts`(合法动作计划枚举)重建了整个 bot 决策框架,Flip 的机器人代码针对**旧框架**编写,硬解出来在新框架里跑不通。

Flip 的机器人支持(新卡型估值 + `handBacks` 反推 + 难度分级)**作为独立一步基于新框架重写**。PR 自带的 `flip-bot.test.ts`、`flip-bot-progress.test.ts` 先红着,重写完再点亮。

#### 第 4 层 · 服务端 / 客户端 / 文档(中低冲突)

`server/plugins/core/game/session.ts`(3)、`server/ws/room-events.ts`(7)、`server/plugins/core/room/manager.ts`(1)、`client/**`(约 15 个,多为 1–3 处)、`mcp/tools/*`、`docs/protocol.md`

### 5.3 协议版本

Flip 扩展了 `PlayerView`(新增 `handBacks`),**Socket 协议已变更**:

- [packages/shared/src/protocol.ts:7](packages/shared/src/protocol.ts#L7) 当前是 `PROTOCOL_VERSION = 2`,**必须递增到 3**
- 不匹配的前端停止通信并提示刷新(现有机制,见 [docs/deployment.md](docs/deployment.md))

否则老前端会继续连接并在收到新结构后静默出错。

### 5.4 已知未完成项(抄自 PR)

- 移动端玩家列表未展示对手手牌背面(桌面端与罗盘已覆盖)
- Flip 卡面资源包只预留索引段(100–153 / 200–253),无内置主题资源,走矢量渲染

---

## 6. 内存预算

### 6.1 各组件估算

| 容器                                            | 常驻           | 备注                 |
| ----------------------------------------------- | -------------- | -------------------- |
| redis:7-alpine                                  | 25–50 MB       | AOF 开启,数据量小    |
| server(现状:ORT + esbuild + ICE + sharp 全静态) | 250–400 MB     |                      |
| server-lite(仅拆走 ORT/esbuild)                 | 170–260 MB     | ICE、sharp 仍在      |
| **server-lite(再加 ICE/sharp 懒加载)**          | **110–170 MB** | 无语音、无人设头像时 |
| ai-sidecar(已加载)                              | 150–220 MB     | 不用 AI 时不部署     |
| caddy                                           | 30–50 MB       |                      |
| mumble                                          | 30–50 MB       |                      |
| mumble-gateway                                  | 80–120 MB      |                      |

> 说明:sidecar 拆分只能带走 `onnxruntime-node` 与 `esbuild`。`@zeroc/ice` 和 `sharp` 需要**单独做懒加载**才能省下来,详见 §4.1 与 §8 的 P6。

### 6.2 目标形态

| 形态                                       | 合计            | 可行性               |
| ------------------------------------------ | --------------- | -------------------- |
| 全功能(语音 + RL)                          | ~700–900 MB     | 需 2 GB              |
| 语音 + 规则机器人                          | ~350–500 MB     | 需 1 GB              |
| **无语音 + 规则机器人 + ICE/sharp 懒加载** | **~200–280 MB** | **✅ 本项目目标**    |
| 极限空载                                   | ~165–240 MB     | 有玩家开局后必然超出 |

**目标:标准部署形态(无语音 + 规则机器人)压到 300 MB 以下。**

可达路径 = sidecar 拆分(去掉 ORT/esbuild)+ ICE 与 sharp 懒加载 + 不部署 mumble/gateway。

> ⚠️ **200 MB 以下不现实**:Node + Socket.IO + Redis + Caddy 的架构地板就在 200 MB 附近,且当前是单实例架构 —— Session、生命周期锁、Socket.IO 房间适配器都在进程内存里([docs/deployment.md](docs/deployment.md) 明确说明),**只要有玩家开局,内存就会随房间数上涨**。
>
> 若需要压到 200 MB 以下,只能动架构:合并 Caddy 进 server(省 30–50)、去掉 Redis 改进程内 KV(但生产模式会因缺 `REDIS_URL` 拒绝启动,需改代码)、砍掉头像功能。**维护成本远高于省下的内存,不建议。**

### 6.3 兜底措施

- compose 给每个服务加 `deploy.resources.limits.memory`
- `NODE_OPTIONS=--max-old-space-size=512`
- sidecar 内 ORT session 限制线程:`intraOpNumThreads: 1`、`interOpNumThreads: 1`

### 6.4 懒加载改造要点

**① `@zeroc/ice`(P6)**

`voice/channel-manager.ts:1` 是顶层 `import { Ice } from '@zeroc/ice'`,需改为:

```ts
import type { Ice } from '@zeroc/ice'; // 类型静态

// 仅在 enabled 分支内动态加载
const { Ice } = await import('@zeroc/ice');
```

注意 `channel-manager.ts` 里多处用到 `MumbleServer.*` 异常类型(如 `:83` 的 `InvalidChannelException`),这些也要一并改成类型导入 + 运行期判断,否则仍会触发加载。

**② `sharp`(P6)**

`plugins/core/auth/avatar.ts:1` 顶层 `import sharp from 'sharp'`。改为首次处理头像时 `await import('sharp')` 并做模块级缓存。注意 sharp 的错误处理分支(格式不支持等)要保留原有语义。

> 这两项都属于**纯优化,不改变任何功能行为**,可以独立于 Flip 合并先做,收益也可单独测量。

> **关于并行推理的结论**:`executionMode` 应保持 `'sequential'`(现状)。该模型是 `sequence-gru` 架构,GRU 沿时间轴递归**无法并行**;改并行只会因同时驻留多份中间激活而**增加**峰值内存。而模型仅 1.11 MB、决策预算 1500ms(`UNO_AI_DECISION_TIMEOUT_MS` 默认),延迟本就有三个数量级余量,并行毫无收益。

---

## 7. 构建与部署(CNB)

### 7.1 镜像矩阵

Dockerfile 需扩展为多 target:

| target           | 内容                                      | 是否必需 |
| ---------------- | ----------------------------------------- | -------- |
| `server-lite`    | 剔除 ORT / esbuild / 模型                 | **默认** |
| `server`         | 全量(含 ORT)                              | 备用     |
| `ai-sidecar`     | ORT + 模型 + 插件加载                     | 可选     |
| `caddy`          | 前端 + 后台静态                           | 必需     |
| `mumble-gateway` | 用 [mumble.Dockerfile](mumble.Dockerfile) | 可选     |

> ⚠️ 上游 [.github/workflows/release.yml](.github/workflows/release.yml) **只构建 `server` 和 `caddy`**,但 [docker-compose.yml](docker-compose.yml) 里用了 `djkcyl/uno-online-mumble-gateway` —— 该镜像上游从未构建过。自建流水线必须补上。

### 7.2 Dockerfile 依赖阶段(易踩坑)

[deps 阶段](Dockerfile)目前只 COPY 4 个 `package.json`(shared / server / client / admin),**已漏掉 `mcp` 和 `e2e`**。新增 `packages/ai-sidecar` 后必须同步补:

```dockerfile
COPY packages/ai-sidecar/package.json packages/ai-sidecar/
```

否则 `pnpm install --frozen-lockfile` 会失败。**改 Dockerfile 时最容易踩的坑。**

### 7.3 CNB 流水线

- `.cnb.yml` 放仓库根目录,`services: [docker]` 开启 dind
- 推送到 CNB 自带制品库:`docker.cnb.cool/${CNB_REPO_SLUG_LOWERCASE}`,凭据由流水线自动注入,**零密钥配置**
- **额外收益**:当前服务器无法直连 Docker Hub(靠 Komodo 配 HTTP 代理),改推 CNB 国内源后**代理依赖消失**

### 7.4 部署约束(来自 [docs/deployment.md](docs/deployment.md))

- 兼容性发布可直接更新 `server`/`caddy`,**不动 Redis** 即可保留活跃房间
- **破坏性发布**(协议 / schema / 运行时结构变更)必须先关自动更新、排空房间
- **Flip 属于破坏性变更**(协议版本递增 + 数据模型变化)→ 自动部署必须挂**手动闸门**,不能 push 即部署
- 更新须发 `SIGTERM` 并等待 30s 优雅退出,**禁止 `SIGKILL`**

---

## 8. 实施顺序

| 阶段    | 内容                                                             | 阻塞关系                 |
| ------- | ---------------------------------------------------------------- | ------------------------ |
| **P0**  | 开分支,cherry-pick 两个 commit                                   | —                        |
| **P1**  | 解第 1 层(数据模型)                                              | 后续全部依赖             |
| **P2**  | 解第 2 层(规则引擎);第 3 层 bot 文件 `--ours`                    | 依赖 P1                  |
| **P3**  | `PROTOCOL_VERSION` 递增到 3;shared 测试全绿                      | 依赖 P2                  |
| **P4**  | 解第 4 层(服务端 + 客户端);server 测试全绿                       | 依赖 P3                  |
| **P5**  | `voiceEnabled` 三处改动 + VoicePanel 守卫                        | 依赖 P4                  |
| **P6**  | **`@zeroc/ice` + `sharp` 懒加载**                                | **依赖 P4,可与 P7 并行** |
| **P7**  | 梳理 `AiProviderRegistry` 调用点(admin API)                      | **可与 P1–P6 并行**      |
| **P8**  | 拆 sidecar:建包、迁文件、实现 RemoteAiProvider(带走 ORT/esbuild) | 依赖 P7                  |
| **P9**  | Dockerfile 多 target + CNB 流水线                                | 依赖 P5、P6、P8          |
| **P10** | Flip 机器人基于新框架重写                                        | 不阻塞,最后补            |

> **P7 必须前置**:拆分最大的隐性成本是 `AiProviderRegistry` 的成员被 admin 后台和设置持久化引用,直接搬会导致大面积编译错误。先摸清调用点再动刀。

> **P6 是达成 300 MB 目标的关键一步,且与 Flip 完全解耦**。它不碰任何游戏逻辑,可以**最先做、单独验证**——建议作为第一个动手项,先量出真实收益再决定 P8 的优先级。

---

## 9. 风险清单

| 风险                                                                   | 影响                                                                         | 缓解                                             |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------ |
| `game-engine.ts` 11 处冲突误判                                         | Flip 与 #213 死锁修复行为互相覆盖,导致对局卡死                               | 每处冲突配测试;用随机对局性质测试验证            |
| 机器人重写工作量被低估                                                 | flip 难度不可用,只能跑规则机器人                                             | 列入 P9,不阻塞首发                               |
| `AiProviderRegistry` 调用点遗漏                                        | sidecar 拆分后编译大面积失败                                                 | P6 前置梳理                                      |
| React hooks 顺序错误                                                   | VoicePanel 守卫放错位置会触发 hooks 数量不一致告警                           | 守卫必须置于所有 hooks 之后                      |
| ICE 懒加载遗漏异常类型引用                                             | `MumbleServer.InvalidChannelException` 等仍触发 `@zeroc/ice` 加载,懒加载失效 | 类型也需 `import type`,运行期判断改用字符串/编码 |
| sharp 懒加载破坏错误处理                                               | 头像格式校验分支语义变化                                                     | 懒加载前后行为需有测试覆盖                       |
| 单实例架构内存随房间增长                                               | 空载达标但开局后超出 300 MB                                                  | 目标值按"典型并发"验收,不是空载                  |
| 协议版本未递增                                                         | 老前端静默出错                                                               | P3 强制项                                        |
| 自动部署打断活跃房间                                                   | 玩家掉线、房间丢失                                                           | 手动闸门 + 排空流程                              |
| Flip 上游已停滞(4 个月无更新、0 review、配套文档 PR #194 已关闭未合并) | 拿到的是未经社区审查的 WIP 代码                                              | 上线前自行跑完整测试 + e2e                       |

---

## 10. 验收标准

- [ ] `pnpm build` 全绿(shared / server / client / admin / mcp)
- [ ] `pnpm test` 全绿(shared / server / mcp)
- [ ] classic 模式行为与合并前一致(回归测试锁定)
- [ ] Flip 模式可完整打完一局(`pnpm --filter @uno-online/e2e flip-demo`)
- [ ] `MUMBLE_ICE_ENABLED=false` 时语音面板**不渲染**,控制台无报错
- [ ] `MUMBLE_ICE_ENABLED=true` 时语音面板正常显示并可用
- [ ] 未部署 sidecar 时 AI 菜单显示"暂无可用的 AI 引擎"(现有行为,不回归)
- [ ] sidecar 宕机时游戏不中断,仅降级为规则机器人
- [ ] `/api/server/info` 返回 `voiceEnabled` 且与实际部署形态一致
- [ ] `MUMBLE_ICE_ENABLED=false` 时 `@zeroc/ice` 未被加载(可用 `node --trace-require` 或 `process.memoryUsage()` 比对)
- [ ] 未处理头像时 `sharp` 未加载
- [ ] **`docker stats` 实测:无语音 + 规则机器人形态下整套栈 `< 300 MB`(典型并发,非空载)**
- [ ] 各组件实测值与 §6.1 估算偏差在合理范围
