import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../../src/config.js';

const http = vi.hoisted(() => ({ providerRequest: vi.fn() }));
vi.mock('../../src/auth/providers/http.js', () => http);

import { qqProvider } from '../../src/auth/providers/qq.js';
import { getOAuthProvider, listEnabledProviders } from '../../src/auth/providers/index.js';

function makeConfig(overrides: Partial<Config['oauth']['qq']> = {}): Config {
  return {
    clientUrl: 'https://uno.example',
    oauth: {
      github: { clientId: '', clientSecret: '' },
      qq: { clientId: 'app-id', clientSecret: 'app-key', ...overrides },
    },
  } as unknown as Config;
}

/** QQ 的成功响应可能是纯 JSON，也可能裹在 `callback( ... );` 里。 */
function jsonp(payload: unknown): string {
  return `callback( ${JSON.stringify(payload)} );`;
}

function routeResponses(responses: Array<{ text: string; statusCode?: number }>) {
  for (const response of responses) {
    http.providerRequest.mockResolvedValueOnce({ statusCode: response.statusCode ?? 200, text: response.text });
  }
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('QQ provider', () => {
  it('only enables itself when both app id and key are configured', () => {
    expect(qqProvider.enabled(makeConfig())).toBe(true);
    expect(qqProvider.enabled(makeConfig({ clientSecret: '' }))).toBe(false);
    expect(getOAuthProvider('qq', makeConfig({ clientId: '' }))).toBeNull();
  });

  it('lists QQ next to GitHub when both are configured', () => {
    const config = makeConfig();
    config.oauth.github = { clientId: 'cid', clientSecret: 'secret' };
    expect(listEnabledProviders(config).map(provider => provider.id)).toEqual(['github', 'qq']);
  });

  it('builds the authorize URL on graph.qq.com with our callback and the caller state', () => {
    const url = new URL(qqProvider.authorizeUrl('state-123', makeConfig()));
    expect(url.origin + url.pathname).toBe('https://graph.qq.com/oauth2.0/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('app-id');
    expect(url.searchParams.get('redirect_uri')).toBe('https://uno.example/auth/callback');
    expect(url.searchParams.get('scope')).toBe('get_user_info');
    expect(url.searchParams.get('state')).toBe('state-123');
  });

  it('walks token → openid → user info and returns a profile', async () => {
    routeResponses([
      { text: jsonp({ access_token: 'at', expires_in: 3600 }) },
      { text: jsonp({ client_id: 'app-id', openid: 'OPENID-1' }) },
      {
        text: JSON.stringify({
          ret: 0,
          nickname: '春风和煦',
          figureurl_qq_2: 'http://q.qlogo.cn/qqapp/app-id/OPENID-1/100',
        }),
      },
    ]);

    await expect(qqProvider.exchange('the-code', makeConfig())).resolves.toEqual({
      provider: 'qq',
      providerUid: 'OPENID-1',
      username: '春风和煦',
      nickname: '春风和煦',
      // http 头像在 https 页面会被混合内容拦掉，必须升级成 https。
      avatarUrl: 'https://q.qlogo.cn/qqapp/app-id/OPENID-1/100',
    });

    // 三个接口都要带上应用自己的凭据，不能把 code 直接交给 OpenAPI。
    const tokenUrl = new URL(http.providerRequest.mock.calls[0]![0] as string);
    expect(tokenUrl.pathname).toBe('/oauth2.0/token');
    expect(tokenUrl.searchParams.get('client_secret')).toBe('app-key');
    expect(tokenUrl.searchParams.get('redirect_uri')).toBe('https://uno.example/auth/callback');

    const meUrl = new URL(http.providerRequest.mock.calls[1]![0] as string);
    expect(meUrl.searchParams.get('access_token')).toBe('at');

    const infoUrl = new URL(http.providerRequest.mock.calls[2]![0] as string);
    expect(infoUrl.searchParams.get('oauth_consumer_key')).toBe('app-id');
    expect(infoUrl.searchParams.get('openid')).toBe('OPENID-1');
  });

  it('parses a plain JSON token response, which is what fmt=json returns on success', async () => {
    routeResponses([
      { text: JSON.stringify({ access_token: 'at', expires_in: 3600 }) },
      { text: JSON.stringify({ openid: 'OPENID-2' }) },
      { text: JSON.stringify({ ret: 0, nickname: 'n', figureurl_qq_1: 'https://q.qlogo.cn/a/40' }) },
    ]);

    await expect(qqProvider.exchange('c', makeConfig())).resolves.toMatchObject({
      providerUid: 'OPENID-2',
      avatarUrl: 'https://q.qlogo.cn/a/40',
    });
  });

  it('accepts the query-string token response, which is the endpoint default without fmt=json', async () => {
    routeResponses([
      { text: 'access_token=at&expires_in=7776000&refresh_token=rt' },
      { text: jsonp({ openid: 'OPENID-6' }) },
      { text: JSON.stringify({ ret: 0, nickname: 'n' }) },
    ]);

    await expect(qqProvider.exchange('c', makeConfig())).resolves.toMatchObject({ providerUid: 'OPENID-6' });
  });

  it('surfaces a query-string token error', async () => {
    routeResponses([{ text: 'error=100020&error_description=code to access token error' }]);

    await expect(qqProvider.exchange('c', makeConfig())).rejects.toThrow('code to access token error');
  });

  it('falls back to the 40×40 avatar when the 100×100 one is missing', async () => {
    routeResponses([
      { text: jsonp({ access_token: 'at' }) },
      { text: jsonp({ openid: 'OPENID-3' }) },
      { text: JSON.stringify({ ret: 0, nickname: 'n', figureurl_qq_1: 'http://q.qlogo.cn/a/40' }) },
    ]);

    await expect(qqProvider.exchange('c', makeConfig())).resolves.toMatchObject({
      avatarUrl: 'https://q.qlogo.cn/a/40',
    });
  });

  it('falls back to a placeholder name when QQ returns no nickname', async () => {
    routeResponses([
      { text: jsonp({ access_token: 'at' }) },
      { text: jsonp({ openid: 'OPENID-4' }) },
      { text: JSON.stringify({ ret: 0 }) },
    ]);

    await expect(qqProvider.exchange('c', makeConfig())).resolves.toMatchObject({
      username: 'QQ 用户',
      avatarUrl: null,
    });
  });

  it('rejects a token response that carries an error instead of an access token', async () => {
    routeResponses([{ text: jsonp({ error: 100019, error_description: 'code to access token error' }) }]);

    await expect(qqProvider.exchange('c', makeConfig())).rejects.toThrow('code to access token error');
    expect(http.providerRequest).toHaveBeenCalledTimes(1);
  });

  it('rejects an openid response without openid', async () => {
    routeResponses([{ text: jsonp({ access_token: 'at' }) }, { text: jsonp({ client_id: 'app-id' }) }]);

    await expect(qqProvider.exchange('c', makeConfig())).rejects.toThrow('openid');
  });

  it('rejects user info with a non-zero ret code', async () => {
    routeResponses([
      { text: jsonp({ access_token: 'at' }) },
      { text: jsonp({ openid: 'OPENID-5' }) },
      { text: JSON.stringify({ ret: 1002, msg: '请先登录' }) },
    ]);

    await expect(qqProvider.exchange('c', makeConfig())).rejects.toThrow('请先登录');
  });

  it('rejects a response that is neither JSON nor JSONP', async () => {
    routeResponses([{ text: '<html>502 Bad Gateway</html>' }]);

    await expect(qqProvider.exchange('c', makeConfig())).rejects.toThrow('Unexpected QQ OAuth response');
  });
});
