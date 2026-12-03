import { sql } from 'kysely';
import { getDb } from './database.js';
import { findIdentityByUid, upsertIdentity } from './identity-repo.js';
import type { OAuthProviderId } from '../auth/providers/types.js';

interface IdentityUserData {
  provider: OAuthProviderId;
  providerUid: string;
  username: string;
  /** 渠道上的展示名（GitHub login、QQ 昵称）；缺省等于 username。 */
  nickname?: string;
  avatarUrl: string | null;
}

export function resolveAvatar(user: {
  id: string;
  avatarData?: string | null;
  avatarUrl?: string | null;
  updatedAt?: string;
}): string | null {
  if (user.avatarData) return `/api/avatar/${user.id}?v=${encodeURIComponent(user.updatedAt ?? '')}`;
  return user.avatarUrl ?? null;
}

const userPublicFields = [
  'id',
  'username',
  'nickname',
  'avatarUrl',
  'avatarData',
  'role',
  'createdAt',
  'updatedAt',
  'githubId',
] as const;

/** 按 (provider, providerUid) 找归属用户；未绑定返回 null。 */
export async function findUserByIdentity(provider: OAuthProviderId, providerUid: string) {
  const identity = await findIdentityByUid(provider, providerUid);
  if (!identity) return null;
  const db = getDb();
  return (
    db
      .selectFrom('users')
      .select([...userPublicFields])
      .where('id', '=', identity.userId)
      .executeTakeFirst() ?? null
  );
}

/** 新建用户并同时写入渠道身份，两步在同一个事务里。 */
export async function createUserWithIdentity(data: IdentityUserData) {
  const db = getDb();
  return db.transaction().execute(async trx => {
    const userCount = await trx
      .selectFrom('users')
      .select(sql<number>`count(*)`.as('count'))
      .executeTakeFirstOrThrow();
    const role = userCount.count === 0 ? 'admin' : 'normal';

    const inserted = await trx
      .insertInto('users')
      .values({
        // github_id 只作为回滚保险继续写入，登录判定已改读 user_identities。
        githubId: data.provider === 'github' ? data.providerUid : null,
        username: data.username,
        nickname: data.nickname ?? data.username,
        avatarUrl: data.avatarUrl,
        role,
      })
      .returning([...userPublicFields])
      .executeTakeFirstOrThrow();

    await upsertIdentity(
      {
        provider: data.provider,
        providerUid: data.providerUid,
        userId: inserted.id,
        displayName: data.nickname ?? data.username,
        avatarUrl: data.avatarUrl,
      },
      trx,
    );

    return { ...inserted, isNewUser: true };
  });
}

// passwordHash included: callers verify credentials against it
export async function findUserByUsername(username: string) {
  const db = getDb();
  return (
    db
      .selectFrom('users')
      .select([...userPublicFields, 'passwordHash'])
      .where('username', '=', username)
      .executeTakeFirst() ?? null
  );
}

export async function isUsernameTaken(username: string): Promise<boolean> {
  const db = getDb();
  const row = await db.selectFrom('users').select('id').where('username', '=', username).executeTakeFirst();
  return !!row;
}

export async function createLocalUser(data: {
  username: string;
  nickname: string;
  passwordHash: string;
  avatarData?: string | null;
}) {
  const db = getDb();
  const userCount = await db
    .selectFrom('users')
    .select(sql<number>`count(*)`.as('count'))
    .executeTakeFirstOrThrow();
  const role = userCount.count === 0 ? 'admin' : 'normal';
  return db
    .insertInto('users')
    .values({
      username: data.username,
      nickname: data.nickname,
      passwordHash: data.passwordHash,
      avatarData: data.avatarData ?? null,
      role,
    })
    .returning([...userPublicFields])
    .executeTakeFirstOrThrow();
}

export async function setPassword(userId: string, passwordHash: string) {
  const db = getDb();
  await db
    .updateTable('users')
    .set({ passwordHash, updatedAt: sql`datetime('now')` })
    .where('id', '=', userId)
    .execute();
}

export async function markUserLogin(userId: string): Promise<void> {
  const db = getDb();
  await db
    .updateTable('users')
    .set({ lastLoginAt: sql`datetime('now')` })
    .where('id', '=', userId)
    .execute();
}

export async function updateNickname(userId: string, nickname: string) {
  const db = getDb();
  await db
    .updateTable('users')
    .set({ nickname, updatedAt: sql`datetime('now')` })
    .where('id', '=', userId)
    .execute();
}

export async function updateAvatar(userId: string, avatarData: string | null) {
  const db = getDb();
  await db
    .updateTable('users')
    .set({ avatarData, updatedAt: sql`datetime('now')` })
    .where('id', '=', userId)
    .execute();
}

export async function bindIdentity(
  userId: string,
  identity: { provider: OAuthProviderId; providerUid: string; avatarUrl: string | null },
) {
  const db = getDb();
  await db.transaction().execute(async trx => {
    await upsertIdentity(
      {
        provider: identity.provider,
        providerUid: identity.providerUid,
        userId,
        displayName: null,
        avatarUrl: identity.avatarUrl,
      },
      trx,
    );
    await trx
      .updateTable('users')
      .set({
        githubId: identity.provider === 'github' ? identity.providerUid : undefined,
        avatarUrl: identity.avatarUrl ?? undefined,
        updatedAt: sql`datetime('now')`,
      })
      .where('id', '=', userId)
      .execute();
  });
}

export async function updateUsername(userId: string, username: string) {
  const db = getDb();
  await db
    .updateTable('users')
    .set({ username, updatedAt: sql`datetime('now')` })
    .where('id', '=', userId)
    .execute();
}

export async function getUserById(id: string) {
  const db = getDb();
  return (
    db
      .selectFrom('users')
      .select([...userPublicFields])
      .where('id', '=', id)
      .executeTakeFirst() ?? null
  );
}
