import { randomBytes } from 'node:crypto';
import type { KvStore } from '../kv/types.js';
import type { OAuthProviderId } from './providers/types.js';

const STATE_TTL_SECONDS = 600;

export interface OAuthState {
  provider: OAuthProviderId;
  redirect: string | null;
}

function stateKey(state: string): string {
  return `oauth:state:${state}`;
}

export async function createOAuthState(
  kv: KvStore,
  provider: OAuthProviderId,
  redirect: string | null,
): Promise<string> {
  const state = randomBytes(24).toString('base64url');
  await kv.set(stateKey(state), JSON.stringify({ provider, redirect } satisfies OAuthState), STATE_TTL_SECONDS);
  return state;
}

/**
 * 一次性消费：取出即删除，重放或过期的 state 一律返回 null。
 * state 同时承载渠道信息，因此所有渠道共用同一个回调地址，
 * 不需要为每个渠道注册独立的 redirect_uri。
 */
export async function consumeOAuthState(kv: KvStore, state: string): Promise<OAuthState | null> {
  const raw = await kv.get(stateKey(state));
  if (!raw) return null;
  if (!(await kv.compareAndDelete(stateKey(state), raw))) return null;
  try {
    const parsed = JSON.parse(raw) as OAuthState;
    return typeof parsed.provider === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

const BIND_TTL_SECONDS = 600;

export interface OAuthBindTicket {
  provider: OAuthProviderId;
  providerUid: string;
  avatarUrl: string | null;
}

function bindKey(ticket: string): string {
  return `oauth:bind:${ticket}`;
}

/**
 * 用户名撞车时签发的一次性绑定票据。第三方 uid 只在服务端流转，
 * 客户端拿不到也无法伪造——否则可以把自己账号绑上别人的第三方身份。
 */
export async function createBindTicket(kv: KvStore, input: OAuthBindTicket): Promise<string> {
  const ticket = randomBytes(24).toString('base64url');
  await kv.set(bindKey(ticket), JSON.stringify(input), BIND_TTL_SECONDS);
  return ticket;
}

export async function consumeBindTicket(kv: KvStore, ticket: string): Promise<OAuthBindTicket | null> {
  const raw = await kv.get(bindKey(ticket));
  if (!raw) return null;
  if (!(await kv.compareAndDelete(bindKey(ticket), raw))) return null;
  try {
    const parsed = JSON.parse(raw) as OAuthBindTicket;
    return typeof parsed.provider === 'string' && typeof parsed.providerUid === 'string' ? parsed : null;
  } catch {
    return null;
  }
}
