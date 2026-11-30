import { describe, expect, it } from 'vitest';
import { MemoryKvStore } from '../../src/kv/memory.js';
import { createOAuthState, consumeOAuthState } from '../../src/auth/oauth-state.js';

describe('OAuth state', () => {
  it('consumes a state exactly once, so a replayed callback fails', async () => {
    const kv = new MemoryKvStore();
    const state = await createOAuthState(kv, 'github', '/lobby');

    expect(await consumeOAuthState(kv, state)).toEqual({ provider: 'github', redirect: '/lobby' });
    expect(await consumeOAuthState(kv, state)).toBeNull();
  });

  it('rejects an unknown state', async () => {
    const kv = new MemoryKvStore();
    expect(await consumeOAuthState(kv, 'forged')).toBeNull();
  });

  it('rejects a corrupted state payload', async () => {
    const kv = new MemoryKvStore();
    await kv.set('oauth:state:broken', 'not-json', 600);
    expect(await consumeOAuthState(kv, 'broken')).toBeNull();
  });
});
