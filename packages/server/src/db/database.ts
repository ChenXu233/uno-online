import { CamelCasePlugin, type Generated, Kysely, sql, SqliteDialect } from 'kysely';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

// ── Types ──
// CamelCasePlugin: use camelCase here, plugin converts to snake_case in SQL

interface UserTable {
  id: Generated<string>;
  githubId: string | null;
  username: string;
  nickname: string;
  passwordHash: string | null;
  avatarUrl: string | null;
  avatarData: string | null;
  role: Generated<string>;
  createdAt: Generated<string>;
  updatedAt: Generated<string>;
  lastLoginAt: Generated<string | null>;
}

interface ApiKeyTable {
  id: Generated<string>;
  userId: string;
  key: string;
  keyPreview: string;
  name: string;
  createdAt: Generated<string>;
  lastUsedAt: string | null;
}

interface UserIdentityTable {
  provider: string;
  providerUid: string;
  userId: string;
  displayName: string | null;
  avatarUrl: string | null;
  createdAt: Generated<string>;
}

interface PasskeyTable {
  id: string;
  userId: string;
  publicKey: string;
  counter: number;
  deviceType: string;
  backedUp: number;
  transports: string | null;
  name: string;
  createdAt: Generated<string>;
}

export interface Database {
  users: UserTable;
  userIdentities: UserIdentityTable;
  apiKeys: ApiKeyTable;
  passkeys: PasskeyTable;
}

// ── Init ──

function createDb(dbPath: string): Kysely<Database> {
  const sqlite = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  sqlite.exec('PRAGMA journal_mode = WAL');
  sqlite.exec('PRAGMA synchronous = NORMAL');
  sqlite.exec('PRAGMA busy_timeout = 5000');

  return new Kysely<Database>({
    dialect: new SqliteDialect({
      database: {
        prepare(sqlStr: string) {
          const raw = sqlite.prepare(sqlStr);
          const rawSql = raw.sourceSQL.toLowerCase().trimStart();
          const toParams = (params: readonly unknown[]) => params.map(p => (typeof p === 'boolean' ? (p ? 1 : 0) : p));
          return {
            all(parameters: readonly unknown[]) {
              return raw.all(...(toParams(parameters) as SQLInputValue[]));
            },
            run(parameters: readonly unknown[]) {
              return raw.run(...(toParams(parameters) as SQLInputValue[]));
            },
            iterate(parameters: readonly unknown[]) {
              return raw.iterate(...(toParams(parameters) as SQLInputValue[]));
            },
            reader:
              rawSql.startsWith('select') ||
              rawSql.startsWith('pragma') ||
              rawSql.startsWith('with') ||
              rawSql.startsWith('values') ||
              rawSql.includes(' returning '),
          };
        },
        close() {
          sqlite.close();
        },
      },
    }),
    plugins: [new CamelCasePlugin()],
  });
}

let db: Kysely<Database> | null = null;

export function getDb(): Kysely<Database> {
  if (!db) {
    const dbPath = process.env['DATABASE_PATH'] ?? 'uno.db';
    db = createDb(dbPath);
  }
  return db;
}

export async function destroyDb(): Promise<void> {
  if (db) {
    await db.destroy();
    db = null;
  }
}

/** Run migrations to create tables if they don't exist */
export async function migrateDb(): Promise<void> {
  const k = getDb();
  await k.schema
    .createTable('users')
    .ifNotExists()
    .addColumn('id', 'text', c => c.primaryKey().defaultTo(sql`(lower(hex(randomblob(16))))`))
    .addColumn('github_id', 'text', c => c.unique())
    .addColumn('username', 'text', c => c.unique().notNull())
    .addColumn('nickname', 'text', c => c.notNull())
    .addColumn('password_hash', 'text')
    .addColumn('avatar_url', 'text')
    .addColumn('avatar_data', 'text')
    .addColumn('role', 'text', c => c.defaultTo('normal').notNull())
    .addColumn('created_at', 'text', c => c.defaultTo(sql`(datetime('now'))`).notNull())
    .addColumn('updated_at', 'text', c => c.defaultTo(sql`(datetime('now'))`).notNull())
    .addColumn('last_login_at', 'text')
    .execute();

  try {
    await k.schema
      .alterTable('users')
      .addColumn('role', 'text', c => c.defaultTo('normal').notNull())
      .execute();
  } catch (err) {
    const msg = (err as Error).message ?? '';
    if (!msg.includes('duplicate column name')) {
      throw err;
    }
  }

  try {
    await k.schema.alterTable('users').addColumn('last_login_at', 'text').execute();
  } catch (err) {
    const msg = (err as Error).message ?? '';
    if (!msg.includes('duplicate column name')) {
      throw err;
    }
  }

  await k.schema
    .createTable('api_keys')
    .ifNotExists()
    .addColumn('id', 'text', c => c.primaryKey().defaultTo(sql`(lower(hex(randomblob(16))))`))
    .addColumn('user_id', 'text', c => c.references('users.id').onDelete('cascade').notNull())
    .addColumn('key', 'text', c => c.unique().notNull())
    .addColumn('key_preview', 'text', c => c.notNull().defaultTo(''))
    .addColumn('name', 'text', c => c.notNull())
    .addColumn('created_at', 'text', c => c.defaultTo(sql`(datetime('now'))`).notNull())
    .addColumn('last_used_at', 'text')
    .execute();

  await k.schema.createIndex('idx_api_keys_user_id').ifNotExists().on('api_keys').column('user_id').execute();

  await k.schema
    .createTable('passkeys')
    .ifNotExists()
    .addColumn('id', 'text', c => c.primaryKey())
    .addColumn('user_id', 'text', c => c.references('users.id').onDelete('cascade').notNull())
    .addColumn('public_key', 'text', c => c.notNull())
    .addColumn('counter', 'integer', c => c.notNull().defaultTo(0))
    .addColumn('device_type', 'text', c => c.notNull())
    .addColumn('backed_up', 'integer', c => c.notNull().defaultTo(0))
    .addColumn('transports', 'text')
    .addColumn('name', 'text', c => c.notNull())
    .addColumn('created_at', 'text', c => c.defaultTo(sql`(datetime('now'))`).notNull())
    .execute();

  await k.schema.createIndex('idx_passkeys_user_id').ifNotExists().on('passkeys').column('user_id').execute();

  // 一个用户 N 个第三方身份。复合主键保证「一个第三方账号只对应一个用户」，
  // 唯一索引保证「一个用户每个渠道只绑一个」。
  await k.schema
    .createTable('user_identities')
    .ifNotExists()
    .addColumn('provider', 'text', c => c.notNull())
    .addColumn('provider_uid', 'text', c => c.notNull())
    .addColumn('user_id', 'text', c => c.references('users.id').onDelete('cascade').notNull())
    .addColumn('display_name', 'text')
    .addColumn('avatar_url', 'text')
    .addColumn('created_at', 'text', c => c.defaultTo(sql`(datetime('now'))`).notNull())
    .addPrimaryKeyConstraint('pk_user_identities', ['provider', 'provider_uid'])
    .execute();

  await k.schema
    .createIndex('idx_user_identities_user')
    .ifNotExists()
    .unique()
    .on('user_identities')
    .columns(['user_id', 'provider'])
    .execute();

  // 回填：老数据把 GitHub 身份存在 users.github_id 上，迁移后由 user_identities 承载。
  // github_id 保留一到两个版本做回滚保险，删除是后续单独 PR 的事。
  await k
    .insertInto('userIdentities')
    .columns(['provider', 'providerUid', 'userId', 'displayName', 'avatarUrl'])
    .expression(eb =>
      eb
        .selectFrom('users')
        .select([
          sql<string>`'github'`.as('provider'),
          sql<string>`github_id`.as('providerUid'),
          sql<string>`id`.as('userId'),
          sql<string>`username`.as('displayName'),
          sql<string | null>`avatar_url`.as('avatarUrl'),
        ])
        .where('githubId', 'is not', null),
    )
    .onConflict(oc => oc.columns(['provider', 'providerUid']).doNothing())
    .execute();
}
