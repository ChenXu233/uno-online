import { request, ProxyAgent } from 'undici';
import type { Config } from '../../config.js';
import type { OAuthProfile, OAuthProvider } from './types.js';

// 登录是用户盯着屏幕的同步流程，等满 undici 默认的 300s 等于挂死。
const REQUEST_TIMEOUT_MS = 10_000;

interface GitHubTokenResponse {
  access_token?: string;
}

interface GitHubUser {
  id: number;
  login: string;
  avatar_url: string;
}

function getDispatcher(config: Config): ProxyAgent | undefined {
  const proxy = config.oauth.github.proxy;
  return proxy ? new ProxyAgent(proxy) : undefined;
}

async function exchangeCodeForToken(code: string, config: Config): Promise<string> {
  const { statusCode, body } = await request('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_id: config.oauth.github.clientId,
      client_secret: config.oauth.github.clientSecret,
      code,
    }),
    dispatcher: getDispatcher(config),
    headersTimeout: REQUEST_TIMEOUT_MS,
    bodyTimeout: REQUEST_TIMEOUT_MS,
  });
  const data = (await body.json()) as GitHubTokenResponse;
  if (statusCode !== 200 || !data.access_token) {
    throw new Error('Failed to exchange code for GitHub token');
  }
  return data.access_token;
}

async function fetchGitHubUser(accessToken: string, config: Config): Promise<GitHubUser> {
  const { statusCode, body } = await request('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'UNO-Online' },
    dispatcher: getDispatcher(config),
    headersTimeout: REQUEST_TIMEOUT_MS,
    bodyTimeout: REQUEST_TIMEOUT_MS,
  });
  if (statusCode !== 200) {
    throw new Error('Failed to fetch GitHub user');
  }
  return body.json() as Promise<GitHubUser>;
}

export const githubProvider: OAuthProvider = {
  id: 'github',
  label: 'GitHub',

  enabled(config) {
    return Boolean(config.oauth.github.clientId && config.oauth.github.clientSecret);
  },

  authorizeUrl(state, config) {
    const params = new URLSearchParams({
      client_id: config.oauth.github.clientId,
      redirect_uri: `${config.clientUrl}/auth/callback`,
      scope: 'read:user',
      state,
    });
    return `https://github.com/login/oauth/authorize?${params}`;
  },

  async exchange(code, config): Promise<OAuthProfile> {
    const accessToken = await exchangeCodeForToken(code, config);
    const user = await fetchGitHubUser(accessToken, config);
    return {
      provider: 'github',
      providerUid: String(user.id),
      username: user.login,
      nickname: user.login,
      avatarUrl: user.avatar_url,
    };
  },
};
