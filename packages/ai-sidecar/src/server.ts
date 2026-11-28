import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import {
  AI_SIDECAR_DECIDE_PATH,
  AI_SIDECAR_HEALTH_PATH,
  AI_SIDECAR_MAX_BODY_BYTES,
  AI_SIDECAR_PLUGIN_ENABLED_PATH,
  AI_SIDECAR_PROVIDERS_PATH,
  AI_SIDECAR_SNAPSHOT_PATH,
  AI_SIDECAR_STATUS,
  AI_SIDECAR_TOKEN_HEADER,
  AiPluginNotFoundError,
  BuiltInAiPluginMutationError,
  type AiDecisionRequest,
  type AiProvider,
  type AiProviderSummary,
  type AiRegistrySnapshot,
  type AiSidecarDecideRequest,
  type AiSidecarDecideResponse,
  type AiSidecarErrorResponse,
  type AiSidecarHealth,
  type AiSidecarPluginToggleRequest,
  type AiSidecarProvidersResponse,
} from '@uno-online/shared';

/** sidecar 只依赖注册表的这四个方法，便于测试注入替身。 */
export interface SidecarRegistry {
  listAll(): Promise<AiProviderSummary[]>;
  get(providerId: string): Promise<AiProvider | null>;
  snapshot(): Promise<AiRegistrySnapshot>;
  setCommunityPluginEnabled(id: string, enabled: boolean): Promise<AiRegistrySnapshot>;
}

export interface SidecarServerOptions {
  registry: SidecarRegistry;
  token: string;
}

const MAX_DEADLINE_MS = 60_000;

class SidecarHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'SidecarHttpError';
    this.status = status;
  }
}

export function logSidecarInfo(message: string): void {
  console.log(`[ai-sidecar] ${message}`);
}

export function logSidecarError(message: string): void {
  console.error(`[ai-sidecar] ${message}`);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
  });
  response.end(payload);
}

function sendError(response: ServerResponse, status: number, error: string): void {
  const body: AiSidecarErrorResponse = { error };
  sendJson(response, status, body);
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** 常量时间比较令牌；长度不同直接拒绝，避免 timingSafeEqual 抛错。 */
function authorized(request: IncomingMessage, expected: Buffer): boolean {
  const value = headerValue(request, AI_SIDECAR_TOKEN_HEADER);
  if (typeof value !== 'string') return false;
  const provided = Buffer.from(value, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += buffer.byteLength;
    if (size > AI_SIDECAR_MAX_BODY_BYTES) {
      throw new SidecarHttpError(AI_SIDECAR_STATUS.payloadTooLarge, `请求体超过 ${AI_SIDECAR_MAX_BODY_BYTES} 字节上限`);
    }
    chunks.push(buffer);
  }
  if (size === 0) throw new SidecarHttpError(AI_SIDECAR_STATUS.badRequest, '请求体不能为空');
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new SidecarHttpError(AI_SIDECAR_STATUS.badRequest, '请求体不是合法 JSON');
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SidecarHttpError(AI_SIDECAR_STATUS.badRequest, `${label} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function parseDecideRequest(value: unknown): AiSidecarDecideRequest {
  const body = record(value, '请求体');
  const providerId = body['providerId'];
  if (typeof providerId !== 'string' || providerId.length === 0) {
    throw new SidecarHttpError(AI_SIDECAR_STATUS.badRequest, 'providerId 必须是非空字符串');
  }
  const request = record(body['request'], 'request');
  const deadlineMs = request['deadlineMs'];
  if (
    typeof deadlineMs !== 'number' ||
    !Number.isInteger(deadlineMs) ||
    deadlineMs <= 0 ||
    deadlineMs > MAX_DEADLINE_MS
  ) {
    throw new SidecarHttpError(
      AI_SIDECAR_STATUS.badRequest,
      `request.deadlineMs 必须是 1 到 ${MAX_DEADLINE_MS} 之间的整数`,
    );
  }
  if (!Array.isArray(request['candidates'])) {
    throw new SidecarHttpError(AI_SIDECAR_STATUS.badRequest, 'request.candidates 必须是数组');
  }
  return { providerId, request: request as unknown as AiDecisionRequest };
}

function parsePluginToggle(value: unknown): AiSidecarPluginToggleRequest {
  const body = record(value, '请求体');
  const id = body['id'];
  const enabled = body['enabled'];
  if (typeof id !== 'string' || id.length === 0) {
    throw new SidecarHttpError(AI_SIDECAR_STATUS.badRequest, 'id 必须是非空字符串');
  }
  if (typeof enabled !== 'boolean') {
    throw new SidecarHttpError(AI_SIDECAR_STATUS.badRequest, 'enabled 必须是布尔值');
  }
  return { id, enabled };
}

async function handleDecide(
  registry: SidecarRegistry,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const { providerId, request: decisionRequest } = parseDecideRequest(await readJsonBody(request));
  const provider = await registry.get(providerId);
  if (!provider) {
    sendError(response, AI_SIDECAR_STATUS.notFound, `AI 引擎不存在或已停用：${providerId}`);
    return;
  }

  // 用请求体内的 deadlineMs 约束推理：超时立即中止并回复 504，不等待推理自行结束。
  const controller = new AbortController();
  let settled = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error(`AI 决策超出 ${decisionRequest.deadlineMs}ms 截止时间`));
    }, decisionRequest.deadlineMs);
    timer.unref?.();
  });
  const decision = provider.decide(decisionRequest, controller.signal);
  // 超时后核心侧不再关心结果，吞掉迟到异常，避免未处理的 Promise 拒绝。
  void decision.then(
    () => undefined,
    () => undefined,
  );
  // 客户端断开（游戏服超时取消）时立即中止推理，避免残留占用。
  const onClientClose = (): void => {
    if (!settled) controller.abort();
  };
  response.once('close', onClientClose);

  try {
    const resolved = await Promise.race([decision, deadline]);
    sendJson(response, AI_SIDECAR_STATUS.ok, { decision: resolved } satisfies AiSidecarDecideResponse);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (timedOut) {
      sendError(response, AI_SIDECAR_STATUS.gatewayTimeout, `AI 决策超出 ${decisionRequest.deadlineMs}ms 截止时间`);
    } else {
      logSidecarError(`AI 引擎 ${providerId} 决策失败：${message}`);
      sendError(response, AI_SIDECAR_STATUS.internalError, `AI 引擎决策失败：${message}`);
    }
  } finally {
    settled = true;
    response.off('close', onClientClose);
    if (timer) clearTimeout(timer);
  }
}

async function handlePluginToggle(
  registry: SidecarRegistry,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const { id, enabled } = parsePluginToggle(await readJsonBody(request));
  try {
    sendJson(response, AI_SIDECAR_STATUS.ok, await registry.setCommunityPluginEnabled(id, enabled));
  } catch (error) {
    if (error instanceof AiPluginNotFoundError) {
      sendError(response, AI_SIDECAR_STATUS.notFound, error.message);
      return;
    }
    if (error instanceof BuiltInAiPluginMutationError) {
      sendError(response, AI_SIDECAR_STATUS.badRequest, error.message);
      return;
    }
    logSidecarError(`保存 AI 插件设置失败：${error instanceof Error ? error.message : String(error)}`);
    sendError(response, AI_SIDECAR_STATUS.internalError, '保存 AI 插件设置失败');
  }
}

async function handleRequest(
  options: SidecarServerOptions,
  expectedToken: Buffer,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const path = new URL(request.url ?? '/', 'http://localhost').pathname;
  const method = request.method ?? 'GET';

  if (method === 'GET' && path === AI_SIDECAR_HEALTH_PATH) {
    const providers = await options.registry.listAll();
    const health: AiSidecarHealth = {
      status: 'ok',
      providers: providers.filter(provider => provider.enabled).length,
      ort: true,
    };
    sendJson(response, AI_SIDECAR_STATUS.ok, health);
    return;
  }

  if (!authorized(request, expectedToken)) {
    sendError(response, AI_SIDECAR_STATUS.unauthorized, '鉴权失败：缺少或错误的 AI sidecar 令牌');
    return;
  }

  if (method === 'GET' && path === AI_SIDECAR_PROVIDERS_PATH) {
    const body: AiSidecarProvidersResponse = { providers: await options.registry.listAll() };
    sendJson(response, AI_SIDECAR_STATUS.ok, body);
    return;
  }

  if (method === 'GET' && path === AI_SIDECAR_SNAPSHOT_PATH) {
    sendJson(response, AI_SIDECAR_STATUS.ok, await options.registry.snapshot());
    return;
  }

  if (method === 'POST' && path === AI_SIDECAR_DECIDE_PATH) {
    await handleDecide(options.registry, request, response);
    return;
  }

  if (method === 'POST' && path === AI_SIDECAR_PLUGIN_ENABLED_PATH) {
    await handlePluginToggle(options.registry, request, response);
    return;
  }

  sendError(response, AI_SIDECAR_STATUS.notFound, '接口不存在');
}

export function createSidecarServer(options: SidecarServerOptions): Server {
  if (options.token.length === 0) {
    throw new Error('AI sidecar 令牌不能为空');
  }
  const expectedToken = Buffer.from(options.token, 'utf8');
  return createServer((request, response) => {
    void handleRequest(options, expectedToken, request, response).catch(error => {
      if (error instanceof SidecarHttpError) {
        sendError(response, error.status, error.message);
        return;
      }
      logSidecarError(`请求处理失败：${error instanceof Error ? error.message : String(error)}`);
      if (!response.headersSent) {
        sendError(response, AI_SIDECAR_STATUS.internalError, 'AI sidecar 内部错误');
      } else {
        response.end();
      }
    });
  });
}
