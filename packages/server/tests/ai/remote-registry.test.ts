import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AI_FEATURE_SCHEMA,
  AI_SIDECAR_DECIDE_PATH,
  AI_SIDECAR_PLUGIN_ENABLED_PATH,
  AI_SIDECAR_SNAPSHOT_PATH,
  AI_SIDECAR_TOKEN_HEADER,
  AiPluginNotFoundError,
  BuiltInAiPluginMutationError,
  type AiDecisionRequest,
  type AiProviderDecision,
  type AiProviderSummary,
  type AiRegistrySnapshot,
} from '@uno-online/shared';
import { AiProviderRegistry } from '../../src/ai/remote-registry.js';

const TOKEN = 'core-test-sidecar-token';

function providerSummary(overrides: Partial<AiProviderSummary> = {}): AiProviderSummary {
  return {
    id: 'builtin-rl-v1',
    displayName: 'UNO RL Built-in',
    version: '1.0.0',
    source: 'builtin',
    usesOnnx: true,
    dataAccess: ['candidate-features'],
    fairness: 'fair',
    capabilities: { minPlayers: 2, maxPlayers: 10, supportedHouseRules: 'all' },
    enabled: true,
    ...overrides,
  };
}

function decisionRequest(deadlineMs = 500): AiDecisionRequest {
  return {
    decisionId: 'core-decision',
    phase: 'playing',
    playerCount: 2,
    enabledHouseRules: [],
    featureSchema: AI_FEATURE_SCHEMA,
    candidates: [
      { id: 'a', features: [0], heuristicScore: 0, teacherPreferred: false },
      { id: 'b', features: [1], heuristicScore: 1, teacherPreferred: true },
    ],
    deadlineMs,
  };
}

interface RecordedRequest {
  method: string;
  path: string;
  token: string | undefined;
  body: unknown;
}

class FakeSidecar {
  readonly url: string;
  providers: AiProviderSummary[] = [providerSummary()];
  decision: AiProviderDecision = { kind: 'candidate', candidateId: 'b' };
  decideStatus = 200;
  toggleStatus = 200;
  toggleBody: unknown = null;
  snapshotStatus = 200;
  readonly requests: RecordedRequest[] = [];
  private readonly server: Server;

  constructor(server: Server) {
    this.server = server;
    const address = server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${address.port}`;
  }

  snapshot(): AiRegistrySnapshot {
    return {
      initializedAt: '2026-01-01T00:00:00.000Z',
      communityPluginsDirectory: '/ai/plugins',
      providers: this.providers,
      loadFailures: [],
    };
  }

  async close(): Promise<void> {
    await new Promise<void>(resolve => {
      this.server.close(() => resolve());
      this.server.closeIdleConnections();
    });
  }
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(payload);
}

async function startFakeSidecar(): Promise<FakeSidecar> {
  let fake: FakeSidecar;
  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      const body = request.method === 'POST' ? await readBody(request) : undefined;
      fake.requests.push({
        method: request.method ?? 'GET',
        path,
        token: request.headers[AI_SIDECAR_TOKEN_HEADER] as string | undefined,
        body,
      });
      if (path === '/v1/providers') {
        sendJson(response, 200, { providers: fake.providers });
        return;
      }
      if (path === AI_SIDECAR_SNAPSHOT_PATH) {
        sendJson(response, fake.snapshotStatus, fake.snapshotStatus === 200 ? fake.snapshot() : { error: 'boom' });
        return;
      }
      if (path === AI_SIDECAR_DECIDE_PATH) {
        sendJson(
          response,
          fake.decideStatus,
          fake.decideStatus === 200 ? { decision: fake.decision } : { error: 'decision failed' },
        );
        return;
      }
      if (path === AI_SIDECAR_PLUGIN_ENABLED_PATH) {
        sendJson(response, fake.toggleStatus, fake.toggleBody ?? fake.snapshot());
        return;
      }
      sendJson(response, 404, { error: 'not found' });
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  fake = new FakeSidecar(server);
  return fake;
}

let registry: AiProviderRegistry;
let fake: FakeSidecar | undefined;
const originalUrl = process.env['UNO_AI_SIDECAR_URL'];
const originalToken = process.env['UNO_AI_SIDECAR_TOKEN'];

beforeEach(() => {
  registry = new AiProviderRegistry();
  delete process.env['UNO_AI_SIDECAR_URL'];
  process.env['UNO_AI_SIDECAR_TOKEN'] = TOKEN;
});

afterEach(async () => {
  await registry.dispose();
  if (fake) {
    await fake.close();
    fake = undefined;
  }
  if (originalUrl === undefined) delete process.env['UNO_AI_SIDECAR_URL'];
  else process.env['UNO_AI_SIDECAR_URL'] = originalUrl;
  if (originalToken === undefined) delete process.env['UNO_AI_SIDECAR_TOKEN'];
  else process.env['UNO_AI_SIDECAR_TOKEN'] = originalToken;
});

describe('core 侧远程 AI 注册表', () => {
  it('未配置 sidecar 时进入无 provider 状态且不抛错', async () => {
    await expect(registry.initialize()).resolves.toBeUndefined();
    expect(await registry.get('builtin-rl-v1')).toBeNull();
    expect(await registry.listEnabled()).toEqual([]);

    const snapshot = await registry.snapshot();
    expect(snapshot).toMatchObject({ initializedAt: '', providers: [], loadFailures: [] });
    expect(snapshot.communityPluginsDirectory.length).toBeGreaterThan(0);

    await expect(registry.setCommunityPluginEnabled('community-v1', false)).rejects.toThrow('AI 推理服务未启用');
  });

  it('sidecar 在线后缓存 provider、转发决策并带上鉴权头', async () => {
    fake = await startFakeSidecar();
    process.env['UNO_AI_SIDECAR_URL'] = fake.url;
    await registry.initialize();
    await expect(registry.refresh()).resolves.toBe(true);

    const provider = await registry.get('builtin-rl-v1');
    expect(provider).not.toBeNull();
    expect(provider!.metadata).toMatchObject({ id: 'builtin-rl-v1', source: 'builtin' });
    expect((await registry.listEnabled()).map(item => item.id)).toEqual(['builtin-rl-v1']);

    await expect(provider!.decide(decisionRequest(), new AbortController().signal)).resolves.toEqual({
      kind: 'candidate',
      candidateId: 'b',
    });
    const decideCall = fake.requests.find(item => item.path === AI_SIDECAR_DECIDE_PATH);
    expect(decideCall?.token).toBe(TOKEN);
    expect(decideCall?.body).toMatchObject({ providerId: 'builtin-rl-v1', request: { decisionId: 'core-decision' } });
  });

  it('只把已启用的 provider 返回给调用方', async () => {
    fake = await startFakeSidecar();
    fake.providers = [providerSummary(), providerSummary({ id: 'community-v1', source: 'community', enabled: false })];
    process.env['UNO_AI_SIDECAR_URL'] = fake.url;
    await registry.refresh();

    expect((await registry.listEnabled()).map(item => item.id)).toEqual(['builtin-rl-v1']);
    expect(await registry.get('community-v1')).toBeNull();
    expect(await registry.has('builtin-rl-v1')).toBe(true);
  });

  it('决策失败时抛出错误但不破坏缓存，游戏层可以降级', async () => {
    fake = await startFakeSidecar();
    fake.decideStatus = 503;
    process.env['UNO_AI_SIDECAR_URL'] = fake.url;
    await registry.refresh();

    const provider = await registry.get('builtin-rl-v1');
    await expect(provider!.decide(decisionRequest(), new AbortController().signal)).rejects.toThrow('ai sidecar 503');
    expect(await registry.get('builtin-rl-v1')).toBe(provider);
  });

  it('sidecar 中途宕机后快照返回空结构、决策降级，但不抛错', async () => {
    fake = await startFakeSidecar();
    process.env['UNO_AI_SIDECAR_URL'] = fake.url;
    await registry.refresh();
    await fake.close();
    fake = undefined;

    const snapshot = await registry.snapshot();
    expect(snapshot.providers).toEqual([]);
    expect(snapshot.loadFailures).toEqual([]);

    // 决策失败会触发节流探测；探测失败后缓存清空，AI 机器人退回规则策略。
    await expect(registry.refresh()).resolves.toBe(false);
    expect(await registry.listEnabled()).toEqual([]);
    expect(await registry.get('builtin-rl-v1')).toBeNull();
  });

  it('代理插件启停并在成功后刷新缓存', async () => {
    fake = await startFakeSidecar();
    fake.providers = [providerSummary(), providerSummary({ id: 'community-v1', source: 'community', enabled: true })];
    fake.toggleBody = {
      ...fake.snapshot(),
      providers: [providerSummary(), providerSummary({ id: 'community-v1', source: 'community', enabled: false })],
    };
    fake.providers = fake.toggleBody.providers;
    process.env['UNO_AI_SIDECAR_URL'] = fake.url;
    await registry.refresh();

    const snapshot = await registry.setCommunityPluginEnabled('community-v1', false);
    expect(snapshot.providers.find(item => item.id === 'community-v1')?.enabled).toBe(false);
    expect(await registry.get('community-v1')).toBeNull();
    const toggleCall = fake.requests.find(item => item.path === AI_SIDECAR_PLUGIN_ENABLED_PATH);
    expect(toggleCall?.body).toEqual({ id: 'community-v1', enabled: false });
  });

  it('内置 provider 的启停直接拒绝，不访问 sidecar；404 映射为 AiPluginNotFoundError', async () => {
    fake = await startFakeSidecar();
    process.env['UNO_AI_SIDECAR_URL'] = fake.url;
    await registry.refresh();

    await expect(registry.setCommunityPluginEnabled('builtin-rl-v1', false)).rejects.toBeInstanceOf(
      BuiltInAiPluginMutationError,
    );
    expect(fake.requests.some(item => item.path === AI_SIDECAR_PLUGIN_ENABLED_PATH)).toBe(false);

    fake.toggleStatus = 404;
    fake.toggleBody = { error: 'AI 插件不存在' };
    await expect(registry.setCommunityPluginEnabled('community-v1', false)).rejects.toBeInstanceOf(
      AiPluginNotFoundError,
    );
  });

  it('sidecar 不可达时刷新失败且不抛出，初始化不阻塞启动', async () => {
    process.env['UNO_AI_SIDECAR_URL'] = 'http://127.0.0.1:1';
    const startedAt = Date.now();
    await registry.initialize();
    expect(Date.now() - startedAt).toBeLessThan(500);
    await expect(registry.refresh()).resolves.toBe(false);
    expect(await registry.get('builtin-rl-v1')).toBeNull();
    await expect(registry.snapshot()).resolves.toMatchObject({ providers: [] });
  });
});
