import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { PluginContext } from '../../../plugin-context.js';
import { getOAuthProvider, listEnabledProviders } from '../../../auth/providers/index.js';
import type { OAuthProfile, OAuthProviderId } from '../../../auth/providers/index.js';
import { createOAuthState, consumeOAuthState, createBindTicket, consumeBindTicket } from '../../../auth/oauth-state.js';
import { resolveAvailableUsername } from '../../../auth/username.js';
import {
  createUserWithIdentity,
  findUserByIdentity,
  findUserByUsername,
  createLocalUser,
  isUsernameTaken,
  setPassword,
  bindIdentity,
  getUserById,
  markUserLogin,
} from '../../../db/user-repo.js';
import { IdentityOwnershipError } from '../../../db/identity-repo.js';
import { hashPassword, verifyPassword } from '../../../auth/password.js';
import { validateUsername, validatePassword, validateNickname } from '../../../auth/validation.js';
import { processAvatar, AvatarError } from '../../../auth/avatar.js';
import { authPreHandler, makeToken, userResponse } from './service.js';
import type { AuthenticatedRequest } from './service.js';
import { createRateLimiter } from '../../../auth/rate-limiter.js';
import { verifyTurnstile } from '../../../auth/turnstile.js';

export function registerAuthRoutes(fastify: FastifyInstance, ctx: PluginContext) {
  const { config } = ctx;

  fastify.get('/auth/config', async () => ({
    devMode: config.devMode,
    turnstileSiteKey: config.turnstileSiteKey ?? null,
    passkeyEnabled: true,
    // 登录页只渲染启用中的渠道；未配置凭据的渠道根本不出现。
    providers: listEnabledProviders(config).map(provider => ({ id: provider.id, label: provider.label })),
  }));

  if (config.devMode) {
    registerDevRoutes(fastify, ctx);
    return;
  }

  registerProductionRoutes(fastify, ctx);
}

function registerDevRoutes(fastify: FastifyInstance, ctx: PluginContext) {
  const { config } = ctx;
  let counter = 0;

  fastify.post<{ Body: { username: string } }>('/auth/dev-login', async (request, reply) => {
    const { username } = request.body;
    if (!username?.trim()) {
      return reply.code(400).send({ error: 'Missing username' });
    }
    const name = username.trim();
    const id = `ephemeral_${++counter}_${Date.now()}`;
    const token = makeToken({ id, username: name, nickname: name, avatarUrl: null, role: 'normal' }, config.jwtSecret);
    return { token, user: { id, username: name, nickname: name, avatarUrl: null, role: 'normal' } };
  });

  fastify.post<{ Body: { username: string } }>('/auth/dev-admin-login', async (request, reply) => {
    const { username } = request.body;
    if (!username?.trim()) {
      return reply.code(400).send({ error: 'Missing username' });
    }
    const name = username.trim();
    const id = `ephemeral_admin_${++counter}_${Date.now()}`;
    const user = { id, username: name, nickname: name, avatarUrl: null, role: 'admin' as const };
    const token = makeToken(user, config.jwtSecret);
    return { token, user };
  });

  fastify.get('/auth/me', { preHandler: authPreHandler(config.jwtSecret) }, async request => {
    const p = (request as AuthenticatedRequest).user;
    return { id: p.userId, username: p.username, nickname: p.nickname, avatarUrl: p.avatarUrl, role: p.role };
  });
}

function registerProductionRoutes(fastify: FastifyInstance, ctx: PluginContext) {
  const { config, kv } = ctx;
  const preHandler = authPreHandler(config.jwtSecret);
  const registerLimiter = createRateLimiter({ windowMs: 3_600_000, max: 5 });
  const loginLimiter = createRateLimiter({ windowMs: 60_000, max: 10 });

  async function checkTurnstile(
    turnstileToken: string | undefined,
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<boolean> {
    if (!config.turnstileSecretKey) return true;
    if (!turnstileToken || !(await verifyTurnstile(turnstileToken, config.turnstileSecretKey, request.ip))) {
      reply.code(400).send({ error: '人机验证失败，请刷新页面重试' });
      return false;
    }
    return true;
  }

  /**
   * 登录或建号的唯一决策点。先按身份判断归属，再考虑用户名：
   * 用户名撞车只会落到 needsBind，不会静默接管别人的账号。
   */
  async function resolveLogin(
    profile: OAuthProfile,
  ): Promise<
    | { token: string; user: ReturnType<typeof userResponse>; isNewUser: boolean }
    | { needsBind: true; username: string; provider: OAuthProviderId; bindTicket: string }
  > {
    const known = await findUserByIdentity(profile.provider, profile.providerUid);
    if (known) {
      await markUserLogin(known.id);
      return { token: makeToken(known, config.jwtSecret), user: userResponse(known), isNewUser: false };
    }

    if (await isUsernameTaken(profile.username)) {
      // 第三方 uid 不交给客户端：票据在服务端换回身份，客户端无法伪造别人的绑定。
      const bindTicket = await createBindTicket(kv, {
        provider: profile.provider,
        providerUid: profile.providerUid,
        avatarUrl: profile.avatarUrl,
      });
      return { needsBind: true, username: profile.username, provider: profile.provider, bindTicket };
    }

    const username = await resolveAvailableUsername(profile.username, profile.providerUid.slice(0, 8));
    // QQ 这类渠道的中文昵称过不了本地用户名规则，但用户希望看到的就是它；
    // 昵称不合法（超长、全是符号）时退回生成的用户名。
    const nickname = validateNickname(profile.nickname).valid ? profile.nickname.trim() : username;
    const user = await createUserWithIdentity({
      provider: profile.provider,
      providerUid: profile.providerUid,
      username,
      nickname,
      avatarUrl: profile.avatarUrl,
    });
    await markUserLogin(user.id);
    return { token: makeToken(user, config.jwtSecret), user: userResponse(user), isNewUser: user.isNewUser };
  }

  fastify.post<{
    Body: { username: string; password: string; nickname: string; avatar?: string; turnstileToken?: string };
  }>('/auth/register', { preHandler: [registerLimiter], bodyLimit: 10 * 1024 * 1024 }, async (request, reply) => {
    const { username, password, nickname, avatar, turnstileToken } = request.body;

    if (!(await checkTurnstile(turnstileToken, request, reply))) return;

    const uv = validateUsername(username);
    if (!uv.valid) return reply.code(400).send({ error: uv.error });
    const pv = validatePassword(password);
    if (!pv.valid) return reply.code(400).send({ error: pv.error });
    const nv = validateNickname(nickname);
    if (!nv.valid) return reply.code(400).send({ error: nv.error });

    if (await isUsernameTaken(username)) {
      return reply.code(409).send({ error: '用户名已被使用' });
    }

    let avatarData: string | null = null;
    if (avatar) {
      try {
        avatarData = await processAvatar(avatar);
      } catch (e) {
        return reply.code(400).send({ error: e instanceof AvatarError ? e.message : '头像处理失败' });
      }
    }

    const passwordHash = await hashPassword(password);
    const user = await createLocalUser({ username, nickname: nickname.trim(), passwordHash, avatarData });
    await markUserLogin(user.id);
    const token = makeToken(user, config.jwtSecret);
    return { token, user: userResponse(user) };
  });

  fastify.post<{ Body: { username: string; password: string; turnstileToken?: string } }>(
    '/auth/login',
    { preHandler: [loginLimiter] },
    async (request, reply) => {
      const { username, password, turnstileToken } = request.body;
      if (!username || !password) {
        return reply.code(400).send({ error: '请输入用户名和密码' });
      }

      if (!(await checkTurnstile(turnstileToken, request, reply))) return;

      const user = await findUserByUsername(username);
      if (!user || !user.passwordHash) {
        return reply.code(401).send({ error: '用户名或密码错误' });
      }

      const valid = await verifyPassword(password, user.passwordHash);
      if (!valid) {
        return reply.code(401).send({ error: '用户名或密码错误' });
      }

      await markUserLogin(user.id);
      const token = makeToken(user, config.jwtSecret);
      return { token, user: userResponse(user) };
    },
  );

  fastify.post<{ Body: { password: string } }>('/auth/set-password', { preHandler }, async (request, reply) => {
    const { password } = request.body;
    const pv = validatePassword(password);
    if (!pv.valid) return reply.code(400).send({ error: pv.error });

    const { userId } = (request as AuthenticatedRequest).user;
    const passwordHash = await hashPassword(password);
    await setPassword(userId, passwordHash);
    return { success: true };
  });

  // ── 旧 GitHub 路由（兼容垫片）──
  // 发布顺序是 server 先、caddy 后，正停在旧登录页的用户会在窗口期里
  // 打这两个地址。它们内部已经改走 provider 抽象与身份表，行为保持不变，
  // 下一个版本连同 users.github_id 一起删除。
  fastify.get('/auth/github', async (_request, reply) => {
    const provider = getOAuthProvider('github', config);
    if (!provider) return reply.code(404).send({ error: '不支持的登录方式' });
    return reply.redirect(provider.authorizeUrl('', config));
  });

  fastify.post<{ Body: { code: string } }>('/auth/callback', async (request, reply) => {
    const { code } = request.body;
    if (!code) return reply.code(400).send({ error: 'Missing code parameter' });
    const provider = getOAuthProvider('github', config);
    if (!provider) return reply.code(404).send({ error: '不支持的登录方式' });
    try {
      const profile = await provider.exchange(code, config);
      const result = await resolveLogin(profile);
      // 旧前端只认识 githubId 字段，这里补回去。
      if ('needsBind' in result) return { ...result, githubId: profile.providerUid };
      return result;
    } catch (err) {
      request.log.error(err, 'Legacy GitHub OAuth callback failed');
      return reply.code(500).send({ error: 'Authentication failed' });
    }
  });

  fastify.post<{ Body: { username: string; password: string; githubId: string; githubAvatarUrl?: string } }>(
    '/auth/bind-github',
    { preHandler: [loginLimiter] },
    async (request, reply) => {
      const { username, password, githubId, githubAvatarUrl } = request.body;
      if (!username || !password || !githubId) return reply.code(400).send({ error: '参数不完整' });

      const user = await findUserByUsername(username);
      if (!user || !user.passwordHash) return reply.code(401).send({ error: '用户名或密码错误' });
      if (!(await verifyPassword(password, user.passwordHash))) {
        return reply.code(401).send({ error: '用户名或密码错误' });
      }

      try {
        await bindIdentity(user.id, {
          provider: 'github',
          providerUid: githubId,
          avatarUrl: githubAvatarUrl ?? null,
        });
      } catch (err) {
        if (err instanceof IdentityOwnershipError) return reply.code(409).send({ error: err.message });
        throw err;
      }
      const updated = await getUserById(user.id);
      if (!updated) return reply.code(500).send({ error: 'Bind failed' });
      await markUserLogin(updated.id);
      return { token: makeToken(updated, config.jwtSecret), user: userResponse(updated) };
    },
  );

  // ── 通用 OAuth 路由 ──
  // 新增渠道只需在 auth/providers/ 加一个适配器，路由与前端都不动。

  fastify.get<{ Params: { provider: string }; Querystring: { redirect?: string } }>(
    '/auth/oauth/:provider',
    async (request, reply) => {
      const provider = getOAuthProvider(request.params.provider, config);
      if (!provider) return reply.code(404).send({ error: '不支持的登录方式' });

      const state = await createOAuthState(kv, provider.id, request.query.redirect ?? null);
      return reply.redirect(provider.authorizeUrl(state, config));
    },
  );

  /**
   * 所有渠道共用一个回调地址：state 里已经记录了 provider，
   * 新增渠道不需要在 GitHub/QQ 后台多注册一个 redirect_uri。
   */
  fastify.post<{ Body: { code: string; state: string } }>('/auth/oauth/callback', async (request, reply) => {
    const { code, state } = request.body;
    if (!code || !state) return reply.code(400).send({ error: '参数不完整' });

    // 没有 state 校验的 OAuth 回调等于把任意 code 交给任何人都能重放。
    const stored = await consumeOAuthState(kv, state);
    if (!stored) return reply.code(400).send({ error: '登录已过期，请重新发起登录' });

    const provider = getOAuthProvider(stored.provider, config);
    if (!provider) return reply.code(404).send({ error: '不支持的登录方式' });

    try {
      const result = await resolveLogin(await provider.exchange(code, config));
      return { ...result, redirect: stored.redirect };
    } catch (err) {
      request.log.error(err, 'OAuth callback failed: %s', provider.id);
      return reply.code(500).send({ error: 'Authentication failed' });
    }
  });

  /** 已登录用户把新渠道绑到自己的账号上，JWT 就够，不需要再输密码。 */
  fastify.post<{ Body: { code: string; state: string } }>(
    '/auth/oauth/bind',
    { preHandler },
    async (request, reply) => {
      const { code, state } = request.body;
      if (!code || !state) return reply.code(400).send({ error: '参数不完整' });

      const stored = await consumeOAuthState(kv, state);
      if (!stored) return reply.code(400).send({ error: '登录已过期，请重新发起登录' });

      const provider = getOAuthProvider(stored.provider, config);
      if (!provider) return reply.code(404).send({ error: '不支持的登录方式' });

      const { userId } = (request as AuthenticatedRequest).user;
      try {
        const profile = await provider.exchange(code, config);
        await bindIdentity(userId, {
          provider: profile.provider,
          providerUid: profile.providerUid,
          avatarUrl: profile.avatarUrl,
        });
        const updated = await getUserById(userId);
        if (!updated) return reply.code(401).send({ error: 'User not found' });
        await markUserLogin(updated.id);
        return { token: makeToken(updated, config.jwtSecret), user: userResponse(updated) };
      } catch (err) {
        if (err instanceof IdentityOwnershipError) {
          return reply.code(409).send({ error: err.message });
        }
        request.log.error(err, 'OAuth bind failed: %s', provider.id);
        return reply.code(500).send({ error: 'Binding failed' });
      }
    },
  );

  /**
   * 用户名撞车后的手动绑定：密码证明「我是这个账号」，
   * 票据证明「这个第三方身份确实是我刚授权过的那个」。
   */
  fastify.post<{ Body: { username: string; password: string; bindTicket: string } }>(
    '/auth/oauth/bind-password',
    { preHandler: [loginLimiter] },
    async (request, reply) => {
      const { username, password, bindTicket } = request.body;
      if (!username || !password || !bindTicket) {
        return reply.code(400).send({ error: '参数不完整' });
      }

      const ticket = await consumeBindTicket(kv, bindTicket);
      if (!ticket) return reply.code(400).send({ error: '绑定已过期，请重新登录' });

      const user = await findUserByUsername(username);
      if (!user || !user.passwordHash) {
        return reply.code(401).send({ error: '用户名或密码错误' });
      }

      const valid = await verifyPassword(password, user.passwordHash);
      if (!valid) {
        return reply.code(401).send({ error: '用户名或密码错误' });
      }

      try {
        await bindIdentity(user.id, {
          provider: ticket.provider,
          providerUid: ticket.providerUid,
          avatarUrl: ticket.avatarUrl,
        });
      } catch (err) {
        if (err instanceof IdentityOwnershipError) {
          return reply.code(409).send({ error: err.message });
        }
        throw err;
      }
      const updated = await getUserById(user.id);
      if (!updated) return reply.code(500).send({ error: 'Bind failed' });
      await markUserLogin(updated.id);
      const token = makeToken(updated, config.jwtSecret);
      return { token, user: userResponse(updated) };
    },
  );

  fastify.get('/auth/me', { preHandler }, async (request, reply) => {
    const { userId } = (request as AuthenticatedRequest).user;
    const user = await getUserById(userId);
    if (!user) return reply.code(401).send({ error: 'User not found' });
    return userResponse(user);
  });
}
