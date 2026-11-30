import type { Kysely, Transaction } from 'kysely';
import { getDb } from './database.js';
import type { Database } from './database.js';
import type { OAuthProviderId } from '../auth/providers/types.js';

/** 允许把身份读写并入调用方的事务。 */
type Executor = Kysely<Database> | Transaction<Database>;

export interface StoredIdentity {
  provider: string;
  providerUid: string;
  userId: string;
  displayName: string | null;
  avatarUrl: string | null;
  createdAt: string;
}

/** 该渠道身份已归属其他用户。绑定不允许静默改属主。 */
export class IdentityOwnershipError extends Error {
  constructor() {
    super('该第三方账号已绑定到其他用户');
    this.name = 'IdentityOwnershipError';
  }
}

// 数据库返回值不展开，只取需要的列。
const identityFields = ['provider', 'providerUid', 'userId', 'displayName', 'avatarUrl', 'createdAt'] as const;

export async function findIdentityByUid(
  provider: OAuthProviderId,
  providerUid: string,
  executor: Executor = getDb(),
): Promise<StoredIdentity | null> {
  const row = await executor
    .selectFrom('userIdentities')
    .select([...identityFields])
    .where('provider', '=', provider)
    .where('providerUid', '=', providerUid)
    .executeTakeFirst();
  return row ?? null;
}

export async function listIdentities(userId: string): Promise<StoredIdentity[]> {
  const db = getDb();
  return db
    .selectFrom('userIdentities')
    .select([...identityFields])
    .where('userId', '=', userId)
    .execute();
}

/** 写入或刷新渠道身份；身份已被他人占用时抛 IdentityOwnershipError。 */
export async function upsertIdentity(
  input: {
    provider: OAuthProviderId;
    providerUid: string;
    userId: string;
    displayName: string | null;
    avatarUrl: string | null;
  },
  executor: Executor = getDb(),
): Promise<void> {
  const existing = await findIdentityByUid(input.provider, input.providerUid, executor);
  if (existing && existing.userId !== input.userId) {
    throw new IdentityOwnershipError();
  }
  await executor
    .insertInto('userIdentities')
    .values(input)
    .onConflict(oc =>
      oc.columns(['provider', 'providerUid']).doUpdateSet({
        displayName: input.displayName,
        avatarUrl: input.avatarUrl,
      }),
    )
    .execute();
}
