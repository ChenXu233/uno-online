import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AI_FEATURE_SCHEMA,
  AI_SIDECAR_DECIDE_PATH,
  AI_SIDECAR_HEALTH_PATH,
  AI_SIDECAR_PLUGIN_ENABLED_PATH,
  AI_SIDECAR_PROVIDERS_PATH,
  AI_SIDECAR_SNAPSHOT_PATH,
  AI_SIDECAR_TOKEN_HEADER,
  AiPluginNotFoundError,
  BuiltInAiPluginMutationError,
  type AiDecisionRequest,
  type AiProvider,
  type AiProviderDecision,
  type AiProviderSummary,
  type AiRegistrySnapshot,
} from '@uno-online/shared';
import { createSidecarServer, type SidecarRegistry } from '../src/server.js';

const TOKEN = 'unit-test-sidecar-token';

function providerSummary(overrides: Partial<AiProviderSummary> = {}): AiProviderSummary {
  return {
    id: 'builtin-rl-v1',
    displayName: 'UNO RL Built-in',
    version: 'test',
    source: 'builtin',
    usesOnnx: true,
    dataAccess: ['candidate-features'],
    fairness: 'fair',
    capabilities: { minPlayers: 2, maxPlayers: 10, supportedHouseRules: 'all' },
    enabled: true,
    ...overrides,
  };
}

function decisionRequest(deadlineMs = 1_000): AiDecisionRequest {
  return {
    decisionId: 'sidecar-decision',
    phase: 'playing',
    playerCount: 2,
    enabledHouseRules: [],
    featureSchema: AI_FEATURE_SCHEMA,
    candidates: [
      { id: 'candidate-a', features: [0], heuristicScore: 0, teacherPreferred: false },
      { id: 'candidate-b', features: [1], heuristicScore: 1, teacherPreferred: true },
    ],
    deadlineMs,
  };
}

class FakeRegistry implements SidecarRegistry {
  readonly summaries: AiProviderSummary[];
  readonly providers: Map<string, AiProvider>;
  readonly failures = new Map<string, Error>();

  constructor(summaries: AiProviderSummary[], providers: AiProvider[]) {
    this.summaries = summaries;
    this.providers = new Map(providers.map(provider => [provider.metadata.id, provider]));
  }

  async listAll(): Promise<AiProviderSummary[]> {
    return this.summaries;
  }

  async get(providerId: string): Promise<AiProvider | null> {
    return this.providers.get(providerId) ?? null;
  }

  async snapshot(): Promise<AiRegistrySnapshot> {
    return {
      initializedAt: '2026-01-01T00:00:00.000Z',
      communityPluginsDirectory: '/ai/plugins',
      providers: this.summaries,
      loadFailures: [],
    };
  }

  async setCommunityPluginEnabled(id: string, enabled: boolean): Promise<AiRegistrySnapshot> {
    const failure = this.failures.get(id);
    if (failure) throw failure;
    const next = this.summaries.map(summary => (summary.id === id ? { ...summary, enabled } : summary));
    return { ...(await this.snapshot()), providers: next };
  }
}

function fakeProvider(
  id: string,
  decide: (request: AiDecisionRequest, signal: AbortSignal) => Promise<AiProviderDecision>,
): AiProvider {
  return {
    metadata: {
      id,
      displayName: id,
      version: 'test',
      source: 'builtin',
      usesOnnx: true,
      dataAccess: ['candidate-features'],
      fairness: 'fair',
      capabilities: { minPlayers: 2, maxPlayers: 10, supportedHouseRules: 'all' },
    },
    decide,
    async dispose() {},
  };
}

const runningServers: Server[] = [];

async function startServer(registry: SidecarRegistry, token = TOKEN): Promise<string> {
  const server = createSidecarServer({ registry, token });
  runningServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(
    runningServers.splice(0).map(
      server =>
        new Promise<void>(resolve => {
          server.close(() => resolve());
          server.closeIdleConnections();
        }),
    ),
  );
});

function post(baseUrl: string, path: string, body: unknown, token = TOKEN): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [AI_SIDECAR_TOKEN_HEADER]: token },
    body: JSON.stringify(body),
  });
}

describe('AI sidecar HTTP 契约', () => {
  it('健康检查不需要令牌并报告已启用引擎数量', async () => {
    const registry = new FakeRegistry(
      [providerSummary(), providerSummary({ id: 'community-v1', source: 'community', enabled: false })],
      [],
    );
    const baseUrl = await startServer(registry);

    const response = await fetch(`${baseUrl}${AI_SIDECAR_HEALTH_PATH}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', providers: 1, ort: true });
  });

  it('除健康检查外的接口都要求正确令牌，且长度不同也直接拒绝', async () => {
    const registry = new FakeRegistry([providerSummary()], []);
    const baseUrl = await startServer(registry);

    expect((await fetch(`${baseUrl}${AI_SIDECAR_PROVIDERS_PATH}`)).status).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}${AI_SIDECAR_PROVIDERS_PATH}`, {
          headers: { [AI_SIDECAR_TOKEN_HEADER]: 'short' },
        })
      ).status,
    ).toBe(401);
    const authorized = await fetch(`${baseUrl}${AI_SIDECAR_PROVIDERS_PATH}`, {
      headers: { [AI_SIDECAR_TOKEN_HEADER]: TOKEN },
    });
    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toMatchObject({ providers: [{ id: 'builtin-rl-v1', enabled: true }] });
  });

  it('代理注册表快照', async () => {
    const baseUrl = await startServer(new FakeRegistry([providerSummary()], []));
    const response = await fetch(`${baseUrl}${AI_SIDECAR_SNAPSHOT_PATH}`, {
      headers: { [AI_SIDECAR_TOKEN_HEADER]: TOKEN },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      communityPluginsDirectory: '/ai/plugins',
      providers: [{ id: 'builtin-rl-v1' }],
    });
  });

  it('返回引擎决策，未知或停用的引擎返回 404', async () => {
    const registry = new FakeRegistry(
      [providerSummary()],
      [fakeProvider('builtin-rl-v1', async () => ({ kind: 'candidate', candidateId: 'candidate-b' }))],
    );
    const baseUrl = await startServer(registry);

    const ok = await post(baseUrl, AI_SIDECAR_DECIDE_PATH, {
      providerId: 'builtin-rl-v1',
      request: decisionRequest(),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ decision: { kind: 'candidate', candidateId: 'candidate-b' } });

    const missing = await post(baseUrl, AI_SIDECAR_DECIDE_PATH, {
      providerId: 'missing-engine',
      request: decisionRequest(),
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toHaveProperty('error');
  });

  it('用 request.deadlineMs 约束推理并在超时立即返回 504', async () => {
    const registry = new FakeRegistry(
      [providerSummary()],
      [fakeProvider('builtin-rl-v1', () => new Promise<AiProviderDecision>(() => undefined))],
    );
    const baseUrl = await startServer(registry);

    const startedAt = Date.now();
    const response = await post(baseUrl, AI_SIDECAR_DECIDE_PATH, {
      providerId: 'builtin-rl-v1',
      request: decisionRequest(50),
    });
    expect(response.status).toBe(504);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(await response.json()).toHaveProperty('error');
  });

  it('拒绝非法请求体', async () => {
    const baseUrl = await startServer(new FakeRegistry([providerSummary()], []));
    const response = await post(baseUrl, AI_SIDECAR_DECIDE_PATH, { providerId: 'builtin-rl-v1', request: {} });
    expect(response.status).toBe(400);
  });

  it('把插件启停错误映射为 400 / 404', async () => {
    const registry = new FakeRegistry([providerSummary()], []);
    registry.failures.set('builtin-rl-v1', new BuiltInAiPluginMutationError());
    registry.failures.set('missing-plugin', new AiPluginNotFoundError());
    const baseUrl = await startServer(registry);

    const builtin = await post(baseUrl, AI_SIDECAR_PLUGIN_ENABLED_PATH, { id: 'builtin-rl-v1', enabled: false });
    expect(builtin.status).toBe(400);
    expect(await builtin.json()).toEqual({ error: '内置 AI 插件不能停用' });

    const missing = await post(baseUrl, AI_SIDECAR_PLUGIN_ENABLED_PATH, { id: 'missing-plugin', enabled: false });
    expect(missing.status).toBe(404);

    const invalid = await post(baseUrl, AI_SIDECAR_PLUGIN_ENABLED_PATH, { id: 'builtin-rl-v1', enabled: 'no' });
    expect(invalid.status).toBe(400);
  });

  it('拒绝空令牌启动', () => {
    expect(() => createSidecarServer({ registry: new FakeRegistry([], []), token: '' })).toThrow('令牌不能为空');
  });
});
