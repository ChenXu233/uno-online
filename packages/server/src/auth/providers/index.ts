import type { Config } from '../../config.js';
import { githubProvider } from './github.js';
import { qqProvider } from './qq.js';
import type { OAuthProvider, OAuthProviderId } from './types.js';

export type { OAuthProfile, OAuthProvider, OAuthProviderId } from './types.js';

const PROVIDERS: readonly OAuthProvider[] = [githubProvider, qqProvider];

export function listEnabledProviders(config: Config): OAuthProvider[] {
  return PROVIDERS.filter(provider => provider.enabled(config));
}

/** 未注册或未配置凭据的渠道一律返回 null，路由据此回 404。 */
export function getOAuthProvider(id: string, config: Config): OAuthProvider | null {
  const provider = PROVIDERS.find(item => item.id === (id as OAuthProviderId));
  return provider && provider.enabled(config) ? provider : null;
}

export function isOAuthProviderId(id: string): id is OAuthProviderId {
  return PROVIDERS.some(provider => provider.id === id);
}
