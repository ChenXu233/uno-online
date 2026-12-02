import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginContext } from '../../src/plugin-context.js';
import { MemoryKvStore } from '../../src/kv/memory.js';
import { NamespacedKvStore } from '../../src/kv/namespaced.js';
import { consumeOAuthState } from '../../src/auth/oauth-state.js';

const repo = vi.hoisted(() => ({
  createUserWithIdentity: vi.fn(),
  findUserByIdentity: vi.fn(),
  findUserByUsername: vi.fn(),
  createLocalUser: vi.fn(),
  isUsernameTaken: vi.fn(),
  setPassword: vi.fn(),
  bindIdentity: vi.fn(),
  getUserById: vi.fn(),
  markUserLogin: vi.fn(),
  resolveAvatar: vi.fn((user: { avatarUrl: string | null }) => user.avatarUrl),
}));
const identity = vi.hoisted(() => ({
  IdentityOwnershipError: class IdentityOwnershipError extends Error {},
}));
vi.mock('../../src/db/user-repo.js', () => repo);
vi.mock('../../src/db/identity-repo.js', () => identity);

// 只替换网络出口，QQ 的响应解析走真实实现。
const http = vi.hoisted(() => ({ providerRequest: vi.fn() }));
vi.mock('../../src/auth/providers/http.js', () => http);

import { registerAuthRoutes } from '../../src/plugins/core/auth/routes.js';

const JWT_SECRET = 'qq-route-test-secret-at-least-32-chars';

function makeContext(kv = new NamespacedKvStore(new MemoryKvStore(), 'uno:runtime')) {
  return {
    config: {
      jwtSecret: JWT_SECRET,
      devMode: false,
      clientUrl: 'https://uno.example',
      turnstileSiteKey: null,
      turnstileSecretKey: null,
      oauth: {
        github: { clientId: '', clientSecret: '' },
        qq: { clientId: 'qq-app-id', clientSecret: 'qq-app-key' },
      },
    },
    kv,
  } as unknown as PluginContext;
}

async function build(kv = makeContext().kv) {
  const fastify = Fastify();
  registerAuthRoutes(fastify, makeContext(kv));
  return fastify;
}

function jsonp(payload: unknown): string {
  return `callback( ${JSON.stringify(payload)} );`;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('QQ login over the generic OAuth routes', () => {
  it('advertises QQ as the only enabled channel', async () => {
    const fastify = await build();
    const response = await fastify.inject({ method: 'GET', url: '/auth/config' });
    await fastify.close();

    expect(response.json()).toMatchObject({ providers: [{ id: 'qq', label: 'QQ' }] });
  });

  it('redirects to graph.qq.com and stores the same state server-side', async () => {
    const context = makeContext();
    const fastify = await build(context.kv);
    const response = await fastify.inject({ method: 'GET', url: '/auth/oauth/qq?redirect=/lobby' });
    await fastify.close();

    expect(response.statusCode).toBe(302);
    const location = new URL(response.headers.location as string);
    expect(location.origin + location.pathname).toBe('https://graph.qq.com/oauth2.0/authorize');

    // state 由服务端签发，且回调时能一次消费出渠道与跳转目标。
    const state = location.searchParams.get('state')!;
    await expect(consumeOAuthState(context.kv, state)).resolves.toEqual({ provider: 'qq', redirect: '/lobby' });
  });

  it('creates an account from a QQ profile and stores the openid as the identity', async () => {
    const context = makeContext();
    const fastify = await build(context.kv);
    http.providerRequest
      .mockResolvedValueOnce({ statusCode: 200, text: jsonp({ access_token: 'at' }) })
      .mockResolvedValueOnce({ statusCode: 200, text: jsonp({ openid: 'OPENID-9' }) })
      .mockResolvedValueOnce({
        statusCode: 200,
        text: JSON.stringify({ ret: 0, nickname: '春风和煦', figureurl_qq_1: 'http://q.qlogo.cn/a/40' }),
      });

    repo.findUserByIdentity.mockResolvedValueOnce(null);
    repo.isUsernameTaken.mockResolvedValue(false);
    repo.createUserWithIdentity.mockResolvedValueOnce({
      id: 'user-qq',
      username: 'player_OPENID',
      nickname: '春风和煦',
      avatarUrl: 'https://q.qlogo.cn/a/40',
      role: 'normal',
      isNewUser: true,
    });

    const state = await (await fastify.inject({ method: 'GET', url: '/auth/oauth/qq' })).headers.location!;
    const issued = new URL(state).searchParams.get('state')!;

    const response = await fastify.inject({
      method: 'POST',
      url: '/auth/oauth/callback',
      payload: { code: 'the-code', state: issued },
    });
    await fastify.close();

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ isNewUser: true });

    // 用 openid 而不是昵称做归属判定：昵称可以被用户随时改掉。
    expect(repo.findUserByIdentity).toHaveBeenCalledWith('qq', 'OPENID-9');
    // 中文昵称过不了本地用户名规则，所以用户名回退到 openid 派生的候选，昵称保留原样。
    expect(repo.createUserWithIdentity).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'qq',
        providerUid: 'OPENID-9',
        nickname: '春风和煦',
        avatarUrl: 'https://q.qlogo.cn/a/40',
      }),
    );
    expect(repo.isUsernameTaken).toHaveBeenCalled();
  });

  it('surfaces an upstream QQ failure as 500 without creating a user', async () => {
    const context = makeContext();
    const fastify = await build(context.kv);
    http.providerRequest.mockResolvedValue({
      statusCode: 200,
      text: jsonp({ error: 100019, error_description: 'code to access token error' }),
    });

    const authorize = await fastify.inject({ method: 'GET', url: '/auth/oauth/qq' });
    const issued = new URL(authorize.headers.location as string).searchParams.get('state')!;

    const response = await fastify.inject({
      method: 'POST',
      url: '/auth/oauth/callback',
      payload: { code: 'bad-code', state: issued },
    });
    await fastify.close();

    expect(response.statusCode).toBe(500);
    expect(repo.createUserWithIdentity).not.toHaveBeenCalled();
  });
});
