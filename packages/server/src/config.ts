import 'dotenv/config';

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

const INSECURE_PRODUCTION_JWT_SECRETS = new Set([
  'please-change-this-to-a-random-string-at-least-32-chars',
  'uno-online-dev-secret-at-least-32-chars',
]);

function validateJwtSecret(jwtSecret: string, devMode: boolean): void {
  if (devMode) return;
  if (jwtSecret.length < 32 || INSECURE_PRODUCTION_JWT_SECRETS.has(jwtSecret)) {
    throw new Error('JWT_SECRET must be a unique random string of at least 32 characters in production');
  }
}

export interface MumbleIceConfig {
  enabled: boolean;
  host: string;
  port: number;
  secret?: string;
  serverId: number;
  parentChannelId: number;
  channelNamePrefix: string;
}

export interface OAuthProviderConfig {
  clientId: string;
  clientSecret: string;
  /** 仅在渠道请求需要走代理时配置。 */
  proxy?: string;
}

/** 已接入的第三方登录渠道凭据；新增渠道时在这里加一项。 */
export interface OAuthConfig {
  github: OAuthProviderConfig;
  qq: OAuthProviderConfig;
}

export interface Config {
  port: number;
  databasePath: string;
  redisUrl?: string;
  oauth: OAuthConfig;
  jwtSecret: string;
  clientUrl: string;
  devMode: boolean;
  serverName: string;
  serverMotd: string;
  roomIdleTimeoutMs: number;
  turnstileSiteKey?: string;
  turnstileSecretKey?: string;
  webauthnRpName?: string;
  webauthnRpId?: string;
  webauthnOrigin?: string;
  mumbleIce: MumbleIceConfig;
}

interface IntegerEnvironmentOptions {
  min: number;
  max: number;
}

function integerEnvironment(name: string, defaultValue: number, { min, max }: IntegerEnvironmentOptions): number {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  if (!/^-?\d+$/u.test(raw)) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function booleanEnvironment(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`${name} must be either true or false`);
}

function resolveClientUrl(): string {
  if (process.env['CLIENT_URL']) return process.env['CLIENT_URL'];
  const domain = process.env['DOMAIN'] ?? 'localhost';
  return `https://${domain}`;
}

function loadMumbleIceConfig(): MumbleIceConfig {
  return {
    enabled: booleanEnvironment('MUMBLE_ICE_ENABLED', false),
    host: process.env['MUMBLE_ICE_HOST'] ?? 'mumble',
    port: integerEnvironment('MUMBLE_ICE_PORT', 6502, { min: 1, max: 65_535 }),
    secret: process.env['MUMBLE_ICE_SECRET'] || undefined,
    serverId: integerEnvironment('MUMBLE_ICE_SERVER_ID', 1, { min: 0, max: 2_147_483_647 }),
    parentChannelId: integerEnvironment('MUMBLE_ICE_PARENT_CHANNEL_ID', 0, { min: 0, max: 2_147_483_647 }),
    channelNamePrefix: process.env['MUMBLE_CHANNEL_PREFIX'] ?? 'UNO ',
  };
}

/**
 * 生产环境不再强绑某一个渠道：只配 QQ 也应当能部署起来。
 * 但一个渠道都没配齐就没有任何第三方登录入口，这时候仍然拒绝启动。
 */
function loadOAuthConfig(): OAuthConfig {
  const read = (prefix: 'GITHUB' | 'QQ'): OAuthProviderConfig => ({
    clientId: process.env[`${prefix}_CLIENT_ID`] ?? '',
    clientSecret: process.env[`${prefix}_CLIENT_SECRET`] ?? '',
    proxy: process.env[`${prefix}_PROXY`] || undefined,
  });
  return { github: read('GITHUB'), qq: read('QQ') };
}

function assertOAuthChannelConfigured(oauth: OAuthConfig, devMode: boolean): void {
  if (devMode) return;
  const configured = Object.values(oauth).some(item => item.clientId && item.clientSecret);
  if (!configured) {
    throw new Error('Missing required environment variable: GITHUB_CLIENT_ID or QQ_CLIENT_ID');
  }
}

export function loadConfig(): Config {
  const devMode = booleanEnvironment('DEV_MODE', false);
  const jwtSecret = required('JWT_SECRET');
  validateJwtSecret(jwtSecret, devMode);
  const redisUrl = process.env['REDIS_URL'] || undefined;
  if (!devMode && !redisUrl) {
    throw new Error('Missing required environment variable in production: REDIS_URL');
  }
  const oauthConfig = loadOAuthConfig();
  assertOAuthChannelConfigured(oauthConfig, devMode);
  return {
    port: integerEnvironment('PORT', 3001, { min: 1, max: 65_535 }),
    databasePath: process.env['DATABASE_PATH'] ?? 'uno.db',
    redisUrl,
    oauth: oauthConfig,
    jwtSecret,
    clientUrl: resolveClientUrl(),
    devMode,
    serverName: process.env['SERVER_NAME'] ?? 'UNO Online',
    serverMotd: process.env['SERVER_MOTD'] ?? '欢迎来到 UNO Online！',
    roomIdleTimeoutMs: integerEnvironment('ROOM_IDLE_TIMEOUT_MS', 7_200_000, { min: 1, max: 2_147_483_647 }),
    turnstileSiteKey: process.env['TURNSTILE_SITE_KEY'] || undefined,
    turnstileSecretKey: process.env['TURNSTILE_SECRET_KEY'] || undefined,
    webauthnRpName: process.env['WEBAUTHN_RP_NAME'] || undefined,
    webauthnRpId: process.env['WEBAUTHN_RP_ID'] || undefined,
    webauthnOrigin: process.env['WEBAUTHN_ORIGIN'] || undefined,
    mumbleIce: loadMumbleIceConfig(),
  };
}
