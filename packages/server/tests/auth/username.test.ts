import { afterEach, describe, expect, it, vi } from 'vitest';

const repo = vi.hoisted(() => ({ isUsernameTaken: vi.fn() }));
vi.mock('../../src/db/user-repo.js', () => repo);

import { resolveAvailableUsername } from '../../src/auth/username.js';

afterEach(() => {
  vi.clearAllMocks();
});

describe('provider username candidates', () => {
  it('sanitizes characters the local username rule rejects', async () => {
    repo.isUsernameTaken.mockResolvedValue(false);
    await expect(resolveAvailableUsername('some-user', '1')).resolves.toBe('some_user');
  });

  it('falls back to the uid when the provider name has no usable characters', async () => {
    repo.isUsernameTaken.mockResolvedValue(false);
    await expect(resolveAvailableUsername('春风和煦', 'abcdef1234')).resolves.toBe('player_abcdef1234');
  });

  it('appends a numeric suffix when the candidate is taken', async () => {
    repo.isUsernameTaken.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(resolveAvailableUsername('alice', '1')).resolves.toBe('alice_1');
  });

  it('keeps the result within the 20 character login limit', async () => {
    repo.isUsernameTaken.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const name = await resolveAvailableUsername('abcdefghijklmnopqrstuvwxyz', '1');
    expect(name).toHaveLength(20);
    expect(name.endsWith('_1')).toBe(true);
  });
});
