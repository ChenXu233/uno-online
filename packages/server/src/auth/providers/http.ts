import { request, ProxyAgent } from 'undici';
import type { Dispatcher } from 'undici';

// 登录是用户盯着屏幕的同步流程，等满 undici 默认的 300s 等于挂死。
const REQUEST_TIMEOUT_MS = 10_000;

interface ProviderRequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** 仅在渠道请求需要走代理时传入。 */
  proxy?: string;
}

function getDispatcher(proxy: string | undefined): ProxyAgent | undefined {
  return proxy ? new ProxyAgent(proxy) : undefined;
}

export interface ProviderResponse {
  statusCode: number;
  text: string;
}

/**
 * 渠道 HTTP 请求的统一出口：固定 10s 超时并按需挂代理。
 * 各渠道的响应格式差异（JSON、query string、JSONP）留在各自的适配器里处理。
 */
export async function providerRequest(url: string, options: ProviderRequestOptions = {}): Promise<ProviderResponse> {
  const dispatcher: Dispatcher | undefined = getDispatcher(options.proxy);
  const { statusCode, body } = await request(url, {
    method: options.method ?? 'GET',
    headers: options.headers,
    body: options.body,
    dispatcher,
    headersTimeout: REQUEST_TIMEOUT_MS,
    bodyTimeout: REQUEST_TIMEOUT_MS,
  });
  return { statusCode, text: await body.text() };
}
