import type { Config } from '../../config.js';
import { providerRequest } from './http.js';
import type { OAuthProfile, OAuthProvider } from './types.js';

interface GitHubTokenResponse {
  access_token?: string;
}

interface GitHubUser {
  id: number;
  login: string;
  avatar_url: string;
}

async function exchangeCodeForToken(code: string, config: Config): Promise<string> {
  const { statusCode, text } = await providerRequest('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_id: config.oauth.github.clientId,
      client_secret: config.oauth.github.clientSecret,
      code,
    }),
    proxy: config.oauth.github.proxy,
  });
  const data = JSON.parse(text) as GitHubTokenResponse;
  if (statusCode !== 200 || !data.access_token) {
    throw new Error('Failed to exchange code for GitHub token');
  }
  return data.access_token;
}

async function fetchGitHubUser(accessToken: string, config: Config): Promise<GitHubUser> {
  const { statusCode, text } = await providerRequest('https://api.github.com/user', {
    headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'UNO-Online' },
    proxy: config.oauth.github.proxy,
  });
  if (statusCode !== 200) {
    throw new Error('Failed to fetch GitHub user');
  }
  return JSON.parse(text) as GitHubUser;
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
