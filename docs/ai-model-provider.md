# 社区 AI 插件接口

UNO Online 将 AI 分为两条互不覆盖的分支：

- **内建 AI**：项目随包发布的规则 Bot 与经过哈希封存的内建 ONNX RL 模型。
- **社区 AI 插件**：管理员安装的 `TypeScript` 策略，可选择携带自己的 ONNX 模型，也可只执行传统规则决策。

内建 RL 模型与社区插件都**运行在独立的 `packages/ai-sidecar` 进程**中。游戏服不再静态加载 `onnxruntime-node` 与 `esbuild`，只通过内网 HTTP 请求推理结果。

社区插件只在 sidecar 启动时发现、校验、编译和创建 ONNX 会话。运行中不会扫描目录或热加载代码。管理员可在 `/admin/ai-plugins` 独立启停已经加载的插件；新增、替换或删除插件文件后必须重启 sidecar。每个 RL Bot 必须显式记录 `aiProviderId`，系统不提供默认引擎。

## 运行位置：AI sidecar

```text
游戏服 (packages/server)                     ai-sidecar (packages/ai-sidecar)
  room-events → rl-onnx                        AiProviderRegistry
    → aiProviderRegistry.get(id)  ── HTTP ──▶    ├─ 内建 ONNX 模型（onnxruntime-node）
    → 规则机器人降级（本地）                       └─ 社区插件（esbuild 转译 + node:vm）
```

- 边界就是 `AiProvider` 接口（`packages/shared/src/ai/provider.ts` 的 `decide(request, signal)`）。`AiDecisionRequest` 自带 `candidates` 与 `communityData`，sidecar 不需要访问任何游戏状态。
- 游戏服对 sidecar **没有硬依赖**：`UNO_AI_SIDECAR_URL` 未配置、sidecar 未部署或中途宕机时，游戏服照常启动、正常对局，RL Bot 自动退回公平规则机器人（并只警告一次，不刷屏）。
- sidecar 拥有社区插件代码，但**不再与 SQLite、Redis 凭据、JWT secret 同进程**；崩溃或 OOM 也不会拖垮游戏服。
- 决策超时双侧生效：游戏服用 `UNO_AI_DECISION_TIMEOUT_MS` 中止请求，sidecar 用请求体内的 `deadlineMs` 中止推理并立即返回 504。
- sidecar 未配置 `UNO_AI_SIDECAR_TOKEN` 时**拒绝启动**，即使只在内网也不允许匿名调用。完整变量列表见下文[配置项](#配置项)与仓库根目录的 `.env.example`。

## 核心边界

服务器先使用正式规则引擎枚举当前决策的全部合法候选。插件可以依据其清单中声明的数据权限查看场内信息，并从候选中返回一个 `candidateId`。服务器会再次校验这个 ID、应用防循环保护、验证状态版本，然后执行对应动作。

因此插件可以实现公平 AI，也可以明确实现读取对手手牌或摸牌堆的“作弊难度”，但它始终不能绕过规则引擎执行非法操作。

社区插件是管理员审核的可信本地代码，拥有 **ai-sidecar 进程**权限；它与游戏服进程隔离，因此插件崩溃、OOM 或恶意耗时不会影响对局主进程，但仍能读取该进程可见的环境变量，不要向 sidecar 注入游戏服密钥。`dataAccess` 只用于能力和公平性标识。VM 负责限制动态代码生成和同步执行时间，不是安全沙箱。

## 目录结构

默认插件根目录为 `data/ai-plugins/`：

```text
data/ai-plugins/
└── community-example/
    ├── ai-plugin.json
    ├── strategy.ts
    └── model.onnx        # 可选
```

目录可通过 `UNO_AI_PLUGINS_DIR` 修改，路径相对于 **sidecar 进程**的工作目录。每个一级子目录代表一个插件，清单文件固定命名为 `ai-plugin.json`。

使用仓库内的 Docker Compose 时，宿主机插件目录默认为 `data/ai-plugins/`，并只读挂载到 **ai-sidecar 容器**的 `/ai/plugins`；启停状态写入宿主机 `data/ai-plugin-state/settings.json`。可分别通过 `UNO_AI_PLUGINS_HOST_DIR` 和 `UNO_AI_PLUGIN_STATE_HOST_DIR` 修改这两个宿主目录。Compose 会把插件目录、超时和 ONNX 执行后端配置显式传入 sidecar 容器；游戏服只需要 `UNO_AI_SIDECAR_URL` 与 `UNO_AI_SIDECAR_TOKEN`。

## `ai-plugin.json`

下面是同时使用 TypeScript 和 ONNX 的完整示例：

```json
{
  "pluginSchemaVersion": 1,
  "id": "community-example-v1",
  "displayName": "Community Example V1",
  "version": "1.0.0",
  "entry": "strategy.ts",
  "entrySha256": "strategy.ts 的小写 SHA-256",
  "featureSchema": "uno.rl.action-value.577.v1",
  "dataAccess": ["candidate-features", "public-state", "own-hand"],
  "onnx": {
    "modelFile": "model.onnx",
    "onnxSha256": "model.onnx 的小写 SHA-256"
  },
  "capabilities": {
    "minPlayers": 2,
    "maxPlayers": 10,
    "supportedHouseRules": "all"
  }
}
```

纯传统决策插件直接省略 `onnx`。文件名必须是插件目录内的单个本地文件名，不能使用绝对路径、子目录或 `..`。sidecar 启动时会校验入口与 ONNX 的 SHA-256、编译策略并创建模型会话；社区模型没有宿主规定的输入名、输出名、特征数或张量形状。SHA-256 只验证文件与清单一致，不能证明作者或内容可信。

`featureSchema` 只声明宿主提供的候选特征版本，不是社区 ONNX 的输入协议。插件可以完全不用候选特征，也可以把已获授权的任意场内数据转换成自己的模型输入。

## 数据权限

插件必须在 `dataAccess` 中声明 TypeScript 策略需要读取的数据：

| 权限                 | 提供内容                                                         | 分级     |
| -------------------- | ---------------------------------------------------------------- | -------- |
| `candidate-features` | 每个合法候选的 577 维特征                                        | 公平     |
| `public-state`       | 阶段、轮次、完整弃牌堆历史、玩家手牌数、规则、罚牌状态等公开信息 | 公平     |
| `own-hand`           | 当前插件 Bot 的完整手牌                                          | 公平     |
| `opponent-hands`     | 所有对手的完整手牌                                               | 作弊     |
| `draw-piles`         | 左右摸牌堆的完整顺序                                             | 作弊     |
| `chat-history`       | 当前牌局聊天记录                                                 | 信息增强 |

候选 ID、规则先验分数和教师标记属于决策接口的基础数据。未声明 `candidate-features` 时，候选特征不会暴露给插件，ONNX 也没有绕过权限读取特征的内部通道。`prepareOnnx` 只能使用当前插件已经获准看到的上下文来构造张量。

只要声明了 `opponent-hands` 或 `draw-piles`，管理后台和房间模型列表就会把插件标记为“作弊信息”。声明 `chat-history` 会标记为“信息增强”。

## TypeScript 策略

入口必须默认导出一个带同步 `decide(context)` 方法的对象。携带 ONNX 时还必须提供同步 `prepareOnnx(context)`。不能导入运行时模块，也不能返回 Promise；ONNX Runtime 由插件引擎负责调用。

```ts
export default {
  prepareOnnx(context: any) {
    const inputName = context.onnx.model.inputs[0].name;
    const outputName = context.onnx.model.outputs[0].name;
    const featureCount = context.candidates[0].features.length;

    return {
      inputs: {
        [inputName]: {
          type: 'float32',
          dims: [context.candidates.length, featureCount],
          data: context.candidates.flatMap((candidate: any) => candidate.features),
        },
      },
      outputNames: [outputName],
    };
  },

  decide(context: any) {
    const outputName = context.onnx.model.outputs[0].name;
    const values = context.onnx.outputs[outputName].data;
    const bestIndex = values.indexOf(Math.max(...values));
    return context.candidates[bestIndex].id;
  },
};
```

上例只是一个 `[候选数, 特征数]` 模型的写法，不是引擎限制。插件可以使用多个输入、不同数据类型、固定或动态形状，并自由选择需要取回的输出。

`decide` 只接受候选 ID 字符串作为返回值。返回不存在的候选、超时、抛出异常或 ONNX 推理失败时，本次动作会回退到内建公平规则策略，不会中断牌局。

策略上下文的稳定字段为：

```ts
interface CommunityAiContext {
  decisionId: string;
  phase: string;
  playerCount: number;
  enabledHouseRules: string[];
  featureSchema: 'uno.rl.action-value.577.v1';
  deadlineMs: number;
  candidates: Array<{
    id: string;
    heuristicScore: number;
    teacherPreferred: boolean;
    features?: number[]; // 需要 candidate-features
  }>;
  arena?: {
    publicState?: object;
    ownHand?: object[];
    opponentHands?: Array<{ playerId: string; cards: object[] }>;
    drawPiles?: { left: object[]; right: object[] };
    chatHistory?: object[];
  };
  onnx?: {
    model: {
      inputs: OnnxValueMetadata[];
      outputs: OnnxValueMetadata[];
    };
    // prepareOnnx 阶段不存在；decide 阶段提供本次推理的原始输出。
    outputs?: Record<string, OnnxTensor>;
  };
}

interface OnnxValueMetadata {
  name: string;
  type: OnnxTensorType;
  shape: Array<number | string>; // 可包含 ONNX 的符号维度
}

interface OnnxTensor {
  type: OnnxTensorType;
  dims: number[];
  data: Array<number | string | boolean>;
}

type OnnxTensorType =
  | 'float32'
  | 'float64'
  | 'float16'
  | 'int8'
  | 'int16'
  | 'int32'
  | 'int64'
  | 'int4'
  | 'uint8'
  | 'uint16'
  | 'uint32'
  | 'uint64'
  | 'uint4'
  | 'bool'
  | 'string';
```

## ONNX 协议

社区 ONNX 没有统一形状协议。插件引擎只提供四项能力：

1. 启动时校验模型哈希并创建 ONNX Runtime 会话。
2. 把模型的真实输入/输出名称、类型和声明形状放入 `context.onnx.model`。
3. 执行 `prepareOnnx(context)` 返回的张量。
4. 把原始输出张量放入 `context.onnx.outputs`，再调用 `decide(context)`。

`prepareOnnx` 返回值为：

```ts
interface PrepareOnnxResult {
  inputs: Record<string, OnnxTensor>;
  outputNames?: string[]; // 省略时取回模型的全部输出
}
```

输入名必须来自当前模型，且必须提供模型要求的全部输入；输出名同样由模型决定。`dims` 必须是非负整数、与 `data` 长度一致并满足下述资源护栏，之后由 ONNX Runtime 按模型自身协议检查。宿主不再假设 `features`、`values`、577 维、候选批量或“一候选一分数”。

`int64`/`uint64` 可用十进制字符串或安全整数作为输入，输出统一为十进制字符串。`float16` 的 `data` 使用 uint16 位模式，`int4`/`uint4` 使用 ONNX Runtime 的压缩字节表示；其余数值类型使用普通有限数字。

引擎不解释输出与候选动作之间的关系。分类、排序、掩码、多头输出、规则融合和最终候选选择全部属于插件自己的 `decide` 逻辑。宿主只在最后验证返回值确实是当前合法候选。

为避免可信插件的配置错误拖垮服务，宿主设置以下固定资源护栏：TypeScript 入口最大 512 KiB、ONNX 文件最大 256 MiB、单张量最多 800 万个元素且不超过 64 MiB、单次推理的输入与输出分别最多 64 MiB、VM 单阶段输入或返回消息最多 32 MiB。这些限制用于故障保护，不构成不可信代码隔离。

## 管理与选择

- 停用只阻止新决策选用插件，不卸载或重新执行 TypeScript；sidecar 会持久化启停状态，游戏服的缓存随快照刷新。
- 新建 AI Bot 使用 `room:add_bot` 的 `{ difficulty: 'rl', aiProviderId }` 分支；现有 Bot 使用 `room:set_bot_ai` 选择一个已启用且适配当前人数与村规的插件。普通人机请求不能携带 `aiProviderId`。
- `room:list_ai_providers` 使用 `{ intent: 'add' | 'switch' }` 区分新增 Bot 与切换现有 Bot，只返回已启用且适配对应人数和当前村规的内建 AI 与社区插件；数据来自游戏服缓存的 sidecar 元数据。
- 显式选择的插件被停用、sidecar 不可用或单次执行失败时，该回合使用公平规则策略，避免牌局被插件异常卡死；新建 RL Bot 未提供 `aiProviderId` 会直接被拒绝。

## sidecar HTTP 契约

sidecar 只监听内网（默认 `0.0.0.0:3010`），除健康检查外所有接口要求请求头 `x-uno-ai-token`，服务端用 `crypto.timingSafeEqual` 常量时间比较，长度不一致直接拒绝。错误响应统一为 `{ "error": string }`。

| 方法与路径                 | 请求体                                       | 成功响应                                                          | 失败                                                                                       |
| -------------------------- | -------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /healthz`             | —                                            | `{ status: 'ok', providers: number, ort: boolean }`（不需要令牌） | —                                                                                          |
| `GET /v1/providers`        | —                                            | `{ providers: AiProviderSummary[] }`（含 `enabled` 标记）         | 401                                                                                        |
| `GET /v1/snapshot`         | —                                            | `AiRegistrySnapshot`                                              | 401 / 500                                                                                  |
| `POST /v1/decide`          | `{ providerId, request: AiDecisionRequest }` | `{ decision: AiProviderDecision }`                                | 400 参数非法 / 401 / 404 引擎不存在或已停用 / 504 超出 `request.deadlineMs` / 500 推理失败 |
| `POST /v1/plugins/enabled` | `{ id, enabled }`                            | `AiRegistrySnapshot`                                              | 400 内置引擎或参数非法 / 401 / 404 插件不存在                                              |

请求体上限 16 MiB。`POST /v1/decide` 在 `request.deadlineMs` 到期或客户端断开时立即中止推理并把 504 回给调用方，不等待推理自行结束；ORT 会话固定 `intraOpNumThreads: 1`、`interOpNumThreads: 1`，避免与游戏服抢 CPU。收到 `SIGTERM`/`SIGINT` 时 sidecar 先释放全部 ONNX 会话，再关闭 HTTP 监听。

契约类型与常量统一定义在 `@uno-online/shared` 的 `packages/shared/src/ai/`（`provider.ts`、`registry.ts`、`sidecar.ts`）。游戏服侧实现位于 `packages/server/src/ai/remote-provider.ts` 与 `remote-registry.ts`，sidecar 侧位于 `packages/ai-sidecar/src/server.ts`。

### 游戏服侧的缓存与探测

- 启动时后台探测 `GET /v1/providers`，失败按 5s / 15s / 60s 退避重试，连上后每 60s 刷新一次；探测不阻塞游戏服启动。
- `get(providerId)` 只读内存缓存，不做网络 IO；每次机器人决策都会调用它。
- `listEnabled()` 读缓存：sidecar 未部署时返回 `[]`，客户端 AI 菜单显示「暂无可用的 AI 引擎」，这是既有降级行为。
- `snapshot()` 代理 `GET /v1/snapshot`；sidecar 不可用时返回结构合法的空快照（`initializedAt: ''`、`providers: []`、`loadFailures: []`），不会让管理后台 500。
- `setCommunityPluginEnabled()` 代理 sidecar；sidecar 不可用时直接抛「AI 推理服务未启用，无法修改 AI 插件状态」，内置引擎在缓存命中时本地拒绝（管理后台映射为 400），只有 sidecar 明确 404 才映射为「AI 插件不存在」。
- 决策失败会触发一次节流的重新探测（最少间隔 5s），sidecar 恢复后 AI 自动重新可用。

## 配置项

| 环境变量                       | 读取方         |                         默认值 | 说明                                                       |
| ------------------------------ | -------------- | -----------------------------: | ---------------------------------------------------------- |
| `UNO_AI_SIDECAR_URL`           | 游戏服         |                             空 | sidecar 地址；空表示不部署 AI                              |
| `UNO_AI_SIDECAR_TOKEN`         | 游戏服+sidecar |                     无（必填） | 内网共享令牌，两侧必须一致                                 |
| `UNO_AI_SIDECAR_PORT`          | sidecar        |                         `3010` | sidecar 监听端口                                           |
| `UNO_AI_PLUGINS_DIR`           | sidecar        |              `data/ai-plugins` | 社区插件根目录                                             |
| `UNO_AI_PLUGIN_SETTINGS_FILE`  | sidecar        | `data/ai-plugin-settings.json` | 管理状态持久化文件                                         |
| `UNO_AI_DECISION_TIMEOUT_MS`   | 游戏服         |                         `1500` | 单次完整决策上限（毫秒）；侧通过 `deadlineMs` 使用同一预算 |
| `UNO_RL_ONNX_EP`               | sidecar        |                          `cpu` | `cpu`、`cuda` 或 `dml`                                     |
| `UNO_AI_PLUGINS_HOST_DIR`      | Compose        |            `./data/ai-plugins` | Docker Compose 的宿主机插件目录                            |
| `UNO_AI_PLUGIN_STATE_HOST_DIR` | Compose        |       `./data/ai-plugin-state` | Docker Compose 的宿主机管理状态目录                        |

游戏服不会读取 `UNO_AI_PLUGINS_DIR`、`UNO_AI_PLUGIN_SETTINGS_FILE`、`UNO_RL_ONNX_EP`，这些变量只对 sidecar 生效；sidecar 不读取 `UNO_AI_DECISION_TIMEOUT_MS`，改用每次请求里的 `deadlineMs`。
