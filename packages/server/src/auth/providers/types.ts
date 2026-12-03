import type { Config } from '../../config.js';

/** 已接入的第三方登录渠道。新增渠道只需加一个适配器文件。 */
export type OAuthProviderId = 'github' | 'qq';

export interface OAuthProfile {
  provider: OAuthProviderId;
  /** 稳定主键（GitHub id、QQ openid 等）。绝不能用昵称或用户名代替。 */
  providerUid: string;
  /** 渠道原始用户名，可能不符合本地用户名规则，落库前必须清洗。 */
  username: string;
  nickname: string;
  avatarUrl: string | null;
}

export interface OAuthProvider {
  id: OAuthProviderId;
  label: string;
  /** 未配置凭据的渠道不应出现在登录页，也不接受路由访问。 */
  enabled(config: Config): boolean;
  authorizeUrl(state: string, config: Config): string;
  exchange(code: string, config: Config): Promise<OAuthProfile>;
}
