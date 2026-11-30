import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { destroyDb, getDb, migrateDb } from '../../src/db/database.js';
import { IdentityOwnershipError, upsertIdentity } from '../../src/db/identity-repo.js';

const workDir = mkdtempSync(join(tmpdir(), 'uno-identity-'));
let fileIndex = 0;

/** 每个用例独立数据库文件，避免模块级 getDb 缓存串数据。 */
async function freshDb() {
  await destroyDb();
  fileIndex += 1;
  process.env['DATABASE_PATH'] = join(workDir, `uno-${fileIndex}.db`);
  await migrateDb();
  return getDb();
}

afterAll(async () => {
  await destroyDb();
  rmSync(workDir, { recursive: true, force: true });
});

describe('user_identities migration', () => {
  it('backfills existing github_id rows and stays idempotent', async () => {
    const db = await freshDb();
    await db
      .insertInto('users')
      .values({ githubId: '9001', username: 'legacy', nickname: 'Legacy', avatarUrl: 'https://a/b.png' })
      .execute();

    // 真实升级路径：先有老数据，再跑迁移，重跑不能产生重复行。
    await migrateDb();
    await migrateDb();

    const rows = await db.selectFrom('userIdentities').selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: 'github',
      providerUid: '9001',
      displayName: 'legacy',
      avatarUrl: 'https://a/b.png',
    });
  });
});

describe('identity ownership', () => {
  it('refreshes a repeat login but never moves an identity to another user', async () => {
    const db = await freshDb();
    const owner = await db
      .insertInto('users')
      .values({ username: 'owner', nickname: 'Owner' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const other = await db
      .insertInto('users')
      .values({ username: 'other', nickname: 'Other' })
      .returning('id')
      .executeTakeFirstOrThrow();

    await upsertIdentity({
      provider: 'github',
      providerUid: '500',
      userId: owner.id,
      displayName: 'owner',
      avatarUrl: null,
    });
    await upsertIdentity({
      provider: 'github',
      providerUid: '500',
      userId: owner.id,
      displayName: 'owner-renamed',
      avatarUrl: 'https://a/new.png',
    });

    await expect(
      upsertIdentity({
        provider: 'github',
        providerUid: '500',
        userId: other.id,
        displayName: 'other',
        avatarUrl: null,
      }),
    ).rejects.toBeInstanceOf(IdentityOwnershipError);

    const rows = await db.selectFrom('userIdentities').selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ displayName: 'owner-renamed', userId: owner.id });
  });
});
