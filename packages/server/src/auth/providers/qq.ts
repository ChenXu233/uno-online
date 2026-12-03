import type { Config } from '../../config.js';
import { providerRequest } from './http.js';
import type { OAuthProfile, OAuthProvider } from './types.js';

/**
 * QQ 互联（graph.qq.com）OAuth2：
 *   authorize → code → access_token → openid → get_user_info
 * 三个接口都可能返回 JSONP（`callback( {...} );`），配 `fmt=json` 也只在成功路径生效，
 * 因此这里统一先剥壳再解析。
 */
interface QQTokenResponse {
  access_token?: string;
  error?: number;
  error_description?: string;
}

interface QQOpenIdResponse {
  client_id?: string;
  openid?: string;
}

interface QQUserInfo {
  ret?: number;
  msg?: string;
  nickname?: string;
  figureurl_qq_2?: string;
  figureurl_qq_1?: string;
  figureurl_2?: string;
  figureurl?: string;
}

/**
 * token 接口的历史默认响应是 `access_token=..&expires_in=..` 这种 query string，
 * 只有带 `fmt=json` 或出错时才回 JSON/JSONP。这里两种都吃。
 */
function parseTokenResponse(text: string): QQTokenResponse {
  const trimmed = text.trim();
  // JSONP 可能是 `callback( {...} );`，中间有没有空格不确定，只看有没有花括号。
  if (trimmed.includes('{')) return parseJsonOrJsonp(trimmed) as QQTokenResponse;
  const params = new URLSearchParams(trimmed);
  const accessToken = params.get('access_token');
  const error = params.get('error');
  // 网关吐 HTML 错误页时 URLSearchParams 也会「解析成功」，这里必须显式判空。
  if (!accessToken && !error) {
    throw new Error('Unexpected QQ OAuth response');
  }
  return {
    access_token: accessToken ?? undefined,
    error: error ? Number(error) : undefined,
    error_description: params.get('error_description') ?? undefined,
  };
}

function parseJsonOrJsonp(text: string): unknown {
  const trimmed = text.trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end < start) {
    throw new Error('Unexpected QQ OAuth response');
  }
  return JSON.parse(trimmed.slice(start, end + 1));
}

/** QQ 的头像字段可能给 http://，页面跑在 https 下会被当成混合内容拦掉。 */
function toHttps(url: string | undefined): string | null {
  if (!url) return null;
  return url.replace(/^http:\/\//u, 'https://');
}

function pickAvatar(info: QQUserInfo): string | null {
  // 100×100 的 QQ 头像不一定每个用户都有，40×40 的是必有的。
  return (
    toHttps(info.figureurl_qq_2) ?? toHttps(info.figureurl_qq_1) ?? toHttps(info.figureurl_2) ?? toHttps(info.figureurl)
  );
}

export const qqProvider: OAuthProvider = {
  id: 'qq',
  label: 'QQ',

  enabled(config) {
    return Boolean(config.oauth.qq.clientId && config.oauth.qq.clientSecret);
  },

  authorizeUrl(state, config) {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: config.oauth.qq.clientId,
      redirect_uri: `${config.clientUrl}/auth/callback`,
      scope: 'get_user_info',
      state,
    });
    // QQ 的授权端点不认 URLSearchParams 的某些编码，这里保持它文档里的参数顺序。
    return `https://graph.qq.com/oauth2.0/authorize?${params}`;
  },

  async exchange(code, config): Promise<OAuthProfile> {
    const { clientId, clientSecret, proxy } = config.oauth.qq;
    const redirectUri = `${config.clientUrl}/auth/callback`;

    const tokenResponse = await providerRequest(
      `https://graph.qq.com/oauth2.0/token?${new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
        fmt: 'json',
      })}`,
      { proxy },
    );
    const token = parseTokenResponse(tokenResponse.text);
    if (tokenResponse.statusCode !== 200 || token.error || !token.access_token) {
      throw new Error(`Failed to exchange code for QQ token: ${token.error_description ?? token.error ?? 'unknown'}`);
    }

    const meResponse = await providerRequest(
      `https://graph.qq.com/oauth2.0/me?${new URLSearchParams({ access_token: token.access_token, fmt: 'json' })}`,
      { proxy },
    );
    const openId = parseJsonOrJsonp(meResponse.text) as QQOpenIdResponse;
    if (!openId.openid) {
      throw new Error('Failed to fetch QQ openid');
    }

    const infoResponse = await providerRequest(
      `https://graph.qq.com/user/get_user_info?${new URLSearchParams({
        access_token: token.access_token,
        oauth_consumer_key: clientId,
        openid: openId.openid,
      })}`,
      { proxy },
    );
    const info = parseJsonOrJsonp(infoResponse.text) as QQUserInfo;
    if (info.ret !== undefined && info.ret !== 0) {
      throw new Error(`Failed to fetch QQ user info: ${info.msg ?? info.ret}`);
    }

    // QQ 没有账号名，昵称是唯一可读的标识；落库前由 resolveAvailableUsername 清洗。
    const nickname = info.nickname?.trim() || 'QQ 用户';
    return {
      provider: 'qq',
      providerUid: openId.openid,
      username: nickname,
      nickname,
      avatarUrl: pickAvatar(info),
    };
  },
};
