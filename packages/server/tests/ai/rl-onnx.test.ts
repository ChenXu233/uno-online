import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  canonicalizeRlPlans,
  enumerateLegalActionPlans,
  initializeGame,
  rlPlanKey,
  type AiDecisionRequest,
  type AiProvider,
} from '@uno-online/shared';
import { chooseBotActionWithAi, buildCommunityData } from '../../src/ai/rl-onnx.js';
import { aiProviderRegistry } from '../../src/ai/remote-registry.js';

const originalRandom = Math.random;
const originalSidecarUrl = process.env['UNO_AI_SIDECAR_URL'];

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function twoPlayerState(playerIds: [string, string] = ['p0', 'p1'], aiProviderId = 'stub-provider') {
  return initializeGame(
    playerIds.map(id => ({
      id,
      name: `Bot ${id}`,
      isBot: true,
      botConfig: { difficulty: 'rl' as const, personality: 'strategic' as const, aiProviderId },
    })),
  );
}

function stubProvider(id: string, decide: (request: AiDecisionRequest) => Promise<unknown>): AiProvider {
  return {
    metadata: {
      id,
      displayName: id,
      version: '1.0.0',
      source: 'community',
      usesOnnx: true,
      dataAccess: ['candidate-features'],
      fairness: 'fair',
      capabilities: { minPlayers: 2, maxPlayers: 10, supportedHouseRules: 'all' },
    },
    decide: decide as AiProvider['decide'],
    async dispose() {},
  };
}

describe('server AI 决策编排（推理已外置到 ai-sidecar）', () => {
  beforeAll(() => {
    Math.random = seededRandom(20_261_107);
    // 默认走「sidecar 未部署」的降级路径：registry 没有 provider，AI 机器人退回公平规则策略。
    delete process.env['UNO_AI_SIDECAR_URL'];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    Math.random = originalRandom;
    if (originalSidecarUrl === undefined) delete process.env['UNO_AI_SIDECAR_URL'];
    else process.env['UNO_AI_SIDECAR_URL'] = originalSidecarUrl;
  });

  it('在没有可用 AI 引擎时仍为每个状态返回确定性合法动作', async () => {
    for (let game = 0; game < 32; game++) {
      const state = initializeGame(
        Array.from({ length: 2 + (game % 9) }, (_, index) => ({
          id: `p${index}`,
          name: `Bot ${index}`,
          isBot: true,
          botConfig: {
            difficulty: 'rl' as const,
            personality: 'strategic' as const,
            aiProviderId: 'builtin-rl-v1',
          },
        })),
      );
      const playerId = state.players[state.currentPlayerIndex]?.id;
      expect(playerId).toBeDefined();
      if (!playerId) continue;
      const legalKeys = new Set(
        canonicalizeRlPlans(enumerateLegalActionPlans(state, playerId, { kind: 'turn' }).plans).map(rlPlanKey),
      );
      const first = await chooseBotActionWithAi(state, playerId);
      const second = await chooseBotActionWithAi(state, playerId);
      expect(legalKeys.has(rlPlanKey(first.actions))).toBe(true);
      expect(second.actions).toEqual(first.actions);
    }
  });

  it('only exposes arena data explicitly declared by a community plugin', () => {
    const state = initializeGame(
      Array.from({ length: 3 }, (_, index) => ({
        id: `permission-p${index}`,
        name: `Player ${index}`,
        isBot: true,
        botConfig: { difficulty: 'rl' as const, personality: 'strategic' as const, aiProviderId: 'test-provider' },
      })),
    );
    const publicOnly = buildCommunityData(state, 'permission-p0', ['public-state']);
    expect(publicOnly).toHaveProperty('publicState');
    expect(publicOnly).not.toHaveProperty('ownHand');
    expect(publicOnly).not.toHaveProperty('opponentHands');
    expect(publicOnly).not.toHaveProperty('drawPiles');

    const cheating = buildCommunityData(state, 'permission-p0', ['own-hand', 'opponent-hands', 'draw-piles']);
    expect(cheating).toMatchObject({
      ownHand: state.players[0]!.hand,
      opponentHands: [
        { playerId: 'permission-p1', cards: state.players[1]!.hand },
        { playerId: 'permission-p2', cards: state.players[2]!.hand },
      ],
      drawPiles: { left: state.deckLeft, right: state.deckRight },
    });
  });

  it('应用远程 provider 返回的候选分值', async () => {
    const state = twoPlayerState();
    const playerId = state.players[state.currentPlayerIndex]!.id;
    const legal = canonicalizeRlPlans(enumerateLegalActionPlans(state, playerId, { kind: 'turn' }).plans);
    const targetIndex = legal.length - 1;
    const provider = stubProvider('value-provider', async request => ({
      kind: 'values',
      values: request.candidates.map((_, index) => (index === targetIndex ? 1 : 0)),
    }));
    vi.spyOn(aiProviderRegistry, 'get').mockResolvedValue(provider);

    const decision = await chooseBotActionWithAi(state, playerId);
    expect(rlPlanKey(decision.actions)).toBe(rlPlanKey(legal[targetIndex]!));
  });

  it('远程 provider 抛错时只警告一次并回退到公平规则策略', async () => {
    const state = twoPlayerState(undefined, 'failing-provider');
    const playerId = state.players[state.currentPlayerIndex]!.id;
    const legalKeys = new Set(
      canonicalizeRlPlans(enumerateLegalActionPlans(state, playerId, { kind: 'turn' }).plans).map(rlPlanKey),
    );
    const provider = stubProvider('failing-provider', async () => {
      throw new Error('ai sidecar 503');
    });
    vi.spyOn(aiProviderRegistry, 'get').mockResolvedValue(provider);
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});

    const first = await chooseBotActionWithAi(state, playerId);
    const second = await chooseBotActionWithAi(state, playerId);
    expect(legalKeys.has(rlPlanKey(first.actions))).toBe(true);
    expect(legalKeys.has(rlPlanKey(second.actions))).toBe(true);
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it('does not start another provider decision while a timed-out run is still active', async () => {
    vi.useFakeTimers();
    const state = twoPlayerState(undefined, 'single-flight-test');
    const playerId = state.players[state.currentPlayerIndex]!.id;
    let finishFirstDecision: (() => void) | undefined;
    const firstDecision = new Promise<void>(resolve => {
      finishFirstDecision = resolve;
    });
    let markFirstDecisionStarted: (() => void) | undefined;
    const firstDecisionStarted = new Promise<void>(resolve => {
      markFirstDecisionStarted = resolve;
    });
    let calls = 0;
    const provider = stubProvider('single-flight-test', async request => {
      calls += 1;
      if (calls === 1) {
        markFirstDecisionStarted?.();
        await firstDecision;
      }
      return { kind: 'candidate', candidateId: request.candidates[0]!.id };
    });
    const getProvider = vi.spyOn(aiProviderRegistry, 'get').mockResolvedValue(provider);
    const first = chooseBotActionWithAi(state, playerId);
    try {
      await firstDecisionStarted;
      await vi.advanceTimersByTimeAsync(1_500);
      await first;
      await chooseBotActionWithAi(state, playerId);
      expect(calls).toBe(1);
    } finally {
      finishFirstDecision?.();
      await Promise.resolve();
      getProvider.mockRestore();
      vi.useRealTimers();
    }
  });
});
