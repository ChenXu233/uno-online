import {
  AI_SIDECAR_PLUGIN_ENABLED_PATH,
  AI_SIDECAR_PROVIDERS_PATH,
  AI_SIDECAR_SNAPSHOT_PATH,
  AI_SIDECAR_STATUS,
  AI_SIDECAR_TOKEN_HEADER,
  AiPluginNotFoundError,
  BuiltInAiPluginMutationError,
  type AiProvider,
  type AiProviderMetadata,
  type AiProviderSummary,
  type AiRegistrySnapshot,
  type AiSidecarErrorResponse,
  type AiSidecarPluginToggleRequest,
  type AiSidecarProvidersResponse,
} from '@uno-online/shared';
import { RemoteAiProvider } from './remote-provider.js';

export { AiPluginNotFoundError, BuiltInAiPluginMutationError } from '@uno-online/shared';
export type {
  AiPluginLoadFailure,
  AiProviderMetadata,
  AiProviderSummary,
  AiRegistrySnapshot,
} from '@uno-online/shared';

/** 探测失败后的退避节奏：5s / 15s / 60s，之后每 60s 重试一次。 */
const PROBE_BACKOFF_MS = [5_000, 15_000, 60_000] as const;
/** 连上 sidecar 后的刷新周期，用于感知重启、插件安装/启停。 */
const PROBE_REFRESH_MS = 60_000;
/** 单次控制面请求超时；决策请求由 rl-onnx 的 deadline 与信号控制。 */
const CONTROL_REQUEST_TIMEOUT_MS = 3_000;
/** 决策失败触发的重新探测节流窗口，避免每次失败都打网络。 */
const MIN_REPROBE_INTERVAL_MS = 5_000;
const UNAVAILABLE_DIRECTORY_NOTE = '（AI 推理服务未连接，无法读取社区插件目录）';
const UNAVAILABLE_MUTATION_MESSAGE = 'AI 推理服务未启用，无法修改 AI 插件状态';

interface ProviderEntry {
  summary: AiProviderSummary;
  provider: RemoteAiProvider;
}

interface SidecarConfig {
  baseUrl: string;
  token: string;
}

function summaryKey(summary: AiProviderSummary): string {
  return JSON.stringify(summary);
}

function cloneSummary(summary: AiProviderSummary): AiProviderSummary {
  return {
    ...summary,
    dataAccess: [...summary.dataAccess],
    capabilities: {
      minPlayers: summary.capabilities.minPlayers,
      maxPlayers: summary.capabilities.maxPlayers,
      supportedHouseRules:
        summary.capabilities.supportedHouseRules === 'all' ? 'all' : [...summary.capabilities.supportedHouseRules],
    },
  };
}

function metadataFromSummary(summary: AiProviderSummary): AiProviderMetadata {
  return {
    id: summary.id,
    displayName: summary.displayName,
    version: summary.version,
    source: summary.source,
    usesOnnx: summary.usesOnnx,
    dataAccess: [...summary.dataAccess],
    fairness: summary.fairness,
    capabilities: {
      minPlayers: summary.capabilities.minPlayers,
      maxPlayers: summary.capabilities.maxPlayers,
      supportedHouseRules:
        summary.capabilities.supportedHouseRules === 'all' ? 'all' : [...summary.capabilities.supportedHouseRules],
    },
  };
}

function emptySnapshot(): AiRegistrySnapshot {
  return {
    initializedAt: '',
    communityPluginsDirectory: UNAVAILABLE_DIRECTORY_NOTE,
    providers: [],
    loadFailures: [],
  };
}

function isProviderSummaryList(value: unknown): value is AiProviderSummary[] {
  return (
    Array.isArray(value) &&
    value.every(
      item =>
        item !== null &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>)['id'] === 'string' &&
        typeof (item as Record<string, unknown>)['enabled'] === 'boolean',
    )
  );
}

async function readErrorMessage(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as Partial<AiSidecarErrorResponse>;
    return typeof body.error === 'string' ? body.error : undefined;
  } catch {
    return undefined;
  }
}

/**
 * core 侧的 AI provider 注册表，只维护 sidecar 的 metadata 缓存。
 *
 * 硬约束：core 不对 sidecar 建立硬依赖。URL 未配置、sidecar 未部署或中途宕机时，
 * {@link get} 一律返回 null，rl-onnx 自动退回公平规则机器人；这里的所有方法都不会
 * 让游戏服启动失败。
 */
export class AiProviderRegistry {
  private readonly entries = new Map<string, ProviderEntry>();
  private started = false;
  private disposed = false;
  private probeTimer: NodeJS.Timeout | null = null;
  private probing: Promise<boolean> | null = null;
  private probeAttempts = 0;
  private lastProbeStartedAt = 0;
  private warnedMissingToken = false;
  private warnedUnavailable = false;

  private readConfig(): SidecarConfig | null {
    const rawUrl = process.env['UNO_AI_SIDECAR_URL'];
    if (rawUrl === undefined || rawUrl.trim() === '') return null;
    const token = process.env['UNO_AI_SIDECAR_TOKEN'] ?? '';
    if (token.length === 0 && !this.warnedMissingToken) {
      this.warnedMissingToken = true;
      process.emitWarning('已配置 UNO_AI_SIDECAR_URL 但缺少 UNO_AI_SIDECAR_TOKEN，AI 推理服务将不可用');
    }
    return { baseUrl: rawUrl.trim().replace(/\/+$/u, ''), token };
  }

  private warnUnavailableOnce(): void {
    if (this.warnedUnavailable) return;
    this.warnedUnavailable = true;
    process.emitWarning('AI 推理服务暂时不可用，AI 机器人将回退到公平规则策略');
  }

  /** 启动后台探测；不等待网络，也不抛出。未配置 URL 时直接进入无 provider 状态。 */
  async initialize(): Promise<void> {
    if (this.disposed || this.started) return;
    this.started = true;
    if (!this.readConfig()) return;
    this.scheduleProbe(0);
  }

  private scheduleProbe(delayMs: number): void {
    if (this.disposed) return;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    const timer = setTimeout(
      () => {
        this.probeTimer = null;
        void this.probe();
      },
      Math.max(0, delayMs),
    );
    timer.unref?.();
    this.probeTimer = timer;
  }

  private nextProbeDelay(): number {
    const index = Math.min(this.probeAttempts, PROBE_BACKOFF_MS.length - 1);
    return PROBE_BACKOFF_MS[index]!;
  }

  /** 立即探测一次；并发调用复用同一个进行中的探测。 */
  refresh(): Promise<boolean> {
    return this.probe();
  }

  private probe(): Promise<boolean> {
    if (this.probing) return this.probing;
    const operation = this.runProbe();
    this.probing = operation;
    void operation.then(
      () => {
        if (this.probing === operation) this.probing = null;
      },
      () => {
        if (this.probing === operation) this.probing = null;
      },
    );
    return operation;
  }

  private async runProbe(): Promise<boolean> {
    if (this.disposed) return false;
    const config = this.readConfig();
    if (!config) {
      this.clearEntries();
      return false;
    }
    this.lastProbeStartedAt = Date.now();
    try {
      const response = await fetch(`${config.baseUrl}${AI_SIDECAR_PROVIDERS_PATH}`, {
        headers: { [AI_SIDECAR_TOKEN_HEADER]: config.token },
        signal: AbortSignal.timeout(CONTROL_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`ai sidecar ${response.status}`);
      const body = (await response.json()) as Partial<AiSidecarProvidersResponse>;
      if (!isProviderSummaryList(body.providers)) throw new Error('ai sidecar returned an invalid provider list');
      if (this.disposed) return false;
      this.replaceProviders(body.providers, config);
      this.probeAttempts = 0;
      this.scheduleProbe(PROBE_REFRESH_MS);
      return true;
    } catch {
      this.clearEntries();
      this.warnUnavailableOnce();
      this.probeAttempts += 1;
      this.scheduleProbe(this.nextProbeDelay());
      return false;
    }
  }

  private replaceProviders(summaries: AiProviderSummary[], config: SidecarConfig): void {
    const next = new Map<string, ProviderEntry>();
    for (const summary of summaries) {
      const previous = this.entries.get(summary.id);
      const provider =
        previous && summaryKey(previous.summary) === summaryKey(summary)
          ? previous.provider
          : new RemoteAiProvider(metadataFromSummary(summary), config.baseUrl, config.token, () =>
              this.noteDecisionFailure(),
            );
      next.set(summary.id, { summary: cloneSummary(summary), provider });
    }
    this.entries.clear();
    for (const [id, entry] of next) this.entries.set(id, entry);
  }

  private clearEntries(): void {
    this.entries.clear();
  }

  /** 决策失败后触发一次节流的重新探测，让 sidecar 恢复后自动重新可用。 */
  private noteDecisionFailure(): void {
    if (this.disposed) return;
    if (!this.readConfig()) return;
    const elapsed = Date.now() - this.lastProbeStartedAt;
    this.scheduleProbe(elapsed >= MIN_REPROBE_INTERVAL_MS ? 0 : MIN_REPROBE_INTERVAL_MS - elapsed);
  }

  /** 清定时器与缓存；不会重新开始探测。 */
  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
    this.clearEntries();
  }

  async has(providerId: string): Promise<boolean> {
    return (await this.get(providerId)) !== null;
  }

  /** 只读缓存，不做网络 IO —— 每次机器人决策都会调用它。 */
  async get(providerId: string): Promise<AiProvider | null> {
    await this.initialize();
    const entry = this.entries.get(providerId);
    return entry && entry.summary.enabled ? entry.provider : null;
  }

  async listEnabled(): Promise<AiProviderSummary[]> {
    await this.initialize();
    return [...this.entries.values()].filter(entry => entry.summary.enabled).map(entry => cloneSummary(entry.summary));
  }

  /** 代理 sidecar 快照；sidecar 不可用时返回结构合法的空快照，避免管理后台 500。 */
  async snapshot(): Promise<AiRegistrySnapshot> {
    await this.initialize();
    const config = this.readConfig();
    if (!config) return emptySnapshot();
    try {
      const response = await fetch(`${config.baseUrl}${AI_SIDECAR_SNAPSHOT_PATH}`, {
        headers: { [AI_SIDECAR_TOKEN_HEADER]: config.token },
        signal: AbortSignal.timeout(CONTROL_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`ai sidecar ${response.status}`);
      const snapshot = (await response.json()) as AiRegistrySnapshot;
      if (!isProviderSummaryList(snapshot.providers)) throw new Error('ai sidecar returned an invalid snapshot');
      this.replaceProviders(snapshot.providers, config);
      return snapshot;
    } catch {
      // 控制面失败只返回空快照，缓存留给决策失败触发的节流探测清理。
      this.noteDecisionFailure();
      return emptySnapshot();
    }
  }

  /**
   * 代理 sidecar 的插件启停。
   *
   * sidecar 未连接时直接失败：抛出中文错误由管理后台映射为 500；只有 sidecar 明确
   * 回复 404 才抛出 {@link AiPluginNotFoundError}。内置插件的写入在本地缓存命中时
   * 直接抛出 {@link BuiltInAiPluginMutationError}，保持原有 400 语义。
   */
  async setCommunityPluginEnabled(id: string, enabled: boolean): Promise<AiRegistrySnapshot> {
    await this.initialize();
    const config = this.readConfig();
    if (!config) throw new Error(UNAVAILABLE_MUTATION_MESSAGE);
    const cached = this.entries.get(id);
    if (cached && cached.summary.source === 'builtin') throw new BuiltInAiPluginMutationError();

    const body: AiSidecarPluginToggleRequest = { id, enabled };
    let response: Response;
    try {
      response = await fetch(`${config.baseUrl}${AI_SIDECAR_PLUGIN_ENABLED_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [AI_SIDECAR_TOKEN_HEADER]: config.token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CONTROL_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      this.noteDecisionFailure();
      throw new Error(UNAVAILABLE_MUTATION_MESSAGE, { cause: error });
    }
    if (response.status === AI_SIDECAR_STATUS.notFound) throw new AiPluginNotFoundError();
    if (!response.ok) {
      const detail = await readErrorMessage(response);
      throw new Error(detail ?? `保存 AI 插件设置失败：ai sidecar ${response.status}`);
    }
    const snapshot = (await response.json()) as AiRegistrySnapshot;
    if (!isProviderSummaryList(snapshot.providers)) throw new Error('ai sidecar returned an invalid snapshot');
    this.replaceProviders(snapshot.providers, config);
    return snapshot;
  }
}

export const aiProviderRegistry = new AiProviderRegistry();
