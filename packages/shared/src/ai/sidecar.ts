import type { AiDecisionRequest, AiProviderDecision } from './provider.js';
import type { AiProviderSummary } from './registry.js';

/** sidecar 与 core 共享的鉴权头；除健康检查外全部接口必须携带。 */
export const AI_SIDECAR_TOKEN_HEADER = 'x-uno-ai-token';

export const AI_SIDECAR_HEALTH_PATH = '/healthz';
export const AI_SIDECAR_PROVIDERS_PATH = '/v1/providers';
export const AI_SIDECAR_SNAPSHOT_PATH = '/v1/snapshot';
export const AI_SIDECAR_DECIDE_PATH = '/v1/decide';
export const AI_SIDECAR_PLUGIN_ENABLED_PATH = '/v1/plugins/enabled';

export const AI_SIDECAR_DEFAULT_PORT = 3010;
/** 单次请求体上限；决策请求自带候选特征与社区数据，正常远小于该值。 */
export const AI_SIDECAR_MAX_BODY_BYTES = 16 * 1024 * 1024;

export const AI_SIDECAR_STATUS = {
  ok: 200,
  badRequest: 400,
  unauthorized: 401,
  notFound: 404,
  payloadTooLarge: 413,
  internalError: 500,
  gatewayTimeout: 504,
} as const;

export interface AiSidecarHealth {
  status: 'ok';
  providers: number;
  ort: boolean;
}

export interface AiSidecarProvidersResponse {
  providers: AiProviderSummary[];
}

export interface AiSidecarDecideRequest {
  providerId: string;
  request: AiDecisionRequest;
}

export interface AiSidecarDecideResponse {
  decision: AiProviderDecision;
}

export interface AiSidecarPluginToggleRequest {
  id: string;
  enabled: boolean;
}

export interface AiSidecarErrorResponse {
  error: string;
}
