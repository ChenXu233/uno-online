import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginContext } from '../../src/plugin-context.js';
import { MemoryKvStore } from '../../src/kv/memory.js';
import { NamespacedKvStore } from '../../src/kv/namespaced.js';
import { createOAuthState } from '../../src/auth/oauth-state.js';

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

const exchange = vi.hoisted(() => vi.fn());
vi.mock('../../src/auth/providers/github.js', () => ({
  githubProvider: {
    id: 'github',
    label: 'GitHub',
    enabled: () => true,
    authorizeUrl: (state: string) => `https://github.com/login/oauth/authorize?state=${state}`,
    exchange,
  },
}));

import { registerAuthRoutes } from '../../src/plugins/core/auth/routes.js';

const JWT_SECRET = 'oauth-route-test-secret-at-least-32-chars';

function makeContext(kv = new NamespacedKvStore(new MemoryKvStore(), 'uno:runtime')) {
  return {
    config: {
      jwtSecret: JWT_SECRET,
      devMode: false,
      clientUrl: 'https://uno.example',
      turnstileSiteKey: null,
      turnstileSecretKey: null,
      oauth: {
        github: { clientId: 'cid', clientSecret: 'secret' },
        // QQ 未配凭据：它不出现在登录页，路由也应当回 404。
        qq: { clientId: '', clientSecret: '' },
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

/** 让路由拿到由服务端签发、可一次性消费的合法 state。 */
async function issueState(kv: NamespacedKvStore) {
  return createOAuthState(kv, 'github', null);
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('generic OAuth routes', () => {
  it('rejects a callback without state instead of exchanging the code', async () => {
    const fastify = await build();
    const response = await fastify.inject({
      method: 'POST',
      url: '/auth/oauth/callback',
      payload: { code: 'abc' },
    });
    await fastify.close();

    expect(response.statusCode).toBe(400);
    expect(exchange).not.toHaveBeenCalled();
  });

  it('rejects a forged state', async () => {
    const fastify = await build();
    const response = await fastify.inject({
      method: 'POST',
      url: '/auth/oauth/callback',
      payload: { code: 'abc', state: 'forged' },
    });
    await fastify.close();

    expect(response.statusCode).toBe(400);
    expect(exchange).not.toHaveBeenCalled();
  });

  it('returns 404 for a provider that is not enabled', async () => {
    const fastify = await build();
    const response = await fastify.inject({ method: 'GET', url: '/auth/oauth/qq' });
    await fastify.close();

    expect(response.statusCode).toBe(404);
  });

  it('creates an account on first login and reuses it afterwards', async () => {
    const kv = makeContext().kv;
    const fastify = await build(kv);
    exchange.mockResolvedValue({
      provider: 'github',
      providerUid: '77',
      username: 'octo',
      nickname: 'octo',
      avatarUrl: 'https://a/o.png',
    });
    repo.findUserByIdentity.mockResolvedValueOnce(null);
    repo.isUsernameTaken.mockResolvedValue(false);
    repo.createUserWithIdentity.mockResolvedValueOnce({
      id: 'user-1',
      username: 'octo',
      nickname: 'octo',
      avatarUrl: 'https://a/o.png',
      role: 'normal',
      isNewUser: true,
    });

    const first = await fastify.inject({
      method: 'POST',
      url: '/auth/oauth/callback',
      payload: { code: 'code-1', state: await issueState(kv) },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ isNewUser: true, user: { id: 'user-1' } });

    // 第二次登录命中已有身份，不应该再建号。
    const existing = {
      id: 'user-1',
      username: 'octo',
      nickname: 'octo',
      avatarUrl: 'https://a/o.png',
      role: 'normal',
    };
    repo.findUserByIdentity.mockResolvedValueOnce(existing);
    const second = await fastify.inject({
      method: 'POST',
      url: '/auth/oauth/callback',
      payload: { code: 'code-2', state: await issueState(kv) },
    });
    await fastify.close();

    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ isNewUser: false, user: { id: 'user-1' } });
    expect(repo.createUserWithIdentity).toHaveBeenCalledTimes(1);
  });

  it('asks for a bind when the provider username is already taken by someone else', async () => {
    const kv = makeContext().kv;
    const fastify = await build(kv);
    exchange.mockResolvedValue({
      provider: 'github',
      providerUid: '88',
      username: 'alice',
      nickname: 'alice',
      avatarUrl: null,
    });
    repo.findUserByIdentity.mockResolvedValueOnce(null);
    repo.isUsernameTaken.mockResolvedValueOnce(true);

    const response = await fastify.inject({
      method: 'POST',
      url: '/auth/oauth/callback',
      payload: { code: 'code', state: await issueState(kv) },
    });
    await fastify.close();

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ needsBind: true, provider: 'github', username: 'alice' });
    expect(body.bindTicket).toEqual(expect.any(String));
    // 第三方 uid 不能交给客户端，否则可以伪造别人的绑定。
    expect(body.providerUid).toBeUndefined();
    expect(repo.createUserWithIdentity).not.toHaveBeenCalled();
  });

  it('redirects to the provider authorize URL carrying the issued state', async () => {
    const kv = makeContext().kv;
    const fastify = await build(kv);
    const response = await fastify.inject({ method: 'GET', url: '/auth/oauth/github' });
    await fastify.close();

    expect(response.statusCode).toBe(302);
    const location = new URL(response.headers.location as string);
    const state = location.searchParams.get('state')!;
    expect(state.length).toBeGreaterThan(16);
  });
});
