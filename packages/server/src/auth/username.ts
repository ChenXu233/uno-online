import { isUsernameTaken } from '../db/user-repo.js';

const MAX_USERNAME_LENGTH = 20;

function sanitize(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/gu, '_').replace(/_+/gu, '_');
}

/**
 * 第三方渠道的用户名不保证符合本地规则（带 `-`、中文或超长），
 * 这里生成一个合法候选，撞车时再追加数字后缀，最终交给用户自己改名。
 */
export async function resolveAvailableUsername(preferred: string, fallbackSeed: string): Promise<string> {
  const cleaned = sanitize(preferred).replace(/^_+|_+$/gu, '');
  const base = (cleaned.length >= 3 ? cleaned : `player_${sanitize(fallbackSeed)}`).slice(0, MAX_USERNAME_LENGTH);
  const candidate = base.length >= 3 ? base : `player_${base}`;
  if (!(await isUsernameTaken(candidate))) return candidate;

  for (let suffix = 1; suffix <= 99; suffix += 1) {
    const tail = `_${suffix}`;
    const next = `${candidate.slice(0, MAX_USERNAME_LENGTH - tail.length)}${tail}`;
    if (!(await isUsernameTaken(next))) return next;
  }
  throw new Error('无法为该账号生成可用用户名');
}
