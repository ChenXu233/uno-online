import {
  AI_SIDECAR_DECIDE_PATH,
  AI_SIDECAR_TOKEN_HEADER,
  type AiDecisionRequest,
  type AiProvider,
  type AiProviderDecision,
  type AiProviderMetadata,
  type AiSidecarDecideRequest,
  type AiSidecarDecideResponse,
} from '@uno-online/shared';

/**
 * 把一次 AI 决策转发给 ai-sidecar。
 *
 * 这里是 core 与 sidecar 的唯一决策通道：接口仍是 {@link AiProvider}，因此
 * rl-onnx 的编排与降级逻辑完全不需要感知推理跑在哪个进程。任何网络/状态码失败都
 * 直接抛出，由 rl-onnx 的 warnOnce + 规则机器人降级兜底。
 */
export class RemoteAiProvider implements AiProvider {
  readonly metadata: AiProviderMetadata;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly onFailure: (() => void) | undefined;

  constructor(metadata: AiProviderMetadata, baseUrl: string, token: string, onFailure?: () => void) {
    this.metadata = metadata;
    this.baseUrl = baseUrl;
    this.token = token;
    this.onFailure = onFailure;
  }

  async decide(request: AiDecisionRequest, signal: AbortSignal): Promise<AiProviderDecision> {
    const body: AiSidecarDecideRequest = { providerId: this.metadata.id, request };
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${AI_SIDECAR_DECIDE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [AI_SIDECAR_TOKEN_HEADER]: this.token },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      this.onFailure?.();
      throw error;
    }
    if (!response.ok) {
      this.onFailure?.();
      const detail = await response.text().catch(() => '');
      throw new Error(`ai sidecar ${response.status}${detail ? `: ${detail}` : ''}`);
    }
    return ((await response.json()) as AiSidecarDecideResponse).decision;
  }

  async dispose(): Promise<void> {
    // 远程 provider 不持有本地资源。
  }
}
