import type { KvStore } from '../../../kv/types.js';
import type { GameMode, RoomSettings, UserRole } from '@uno-online/shared';
import { DEFAULT_HOUSE_RULES, ROOM_CODE_LENGTH, ROOM_CODE_CHARS } from '@uno-online/shared';
import {
  createRoom,
  deleteRoom,
  getRoom,
  getRoomSeats,
  takeSeat,
  setSeatPlayerReady,
  getSeatedPlayers,
} from './store.js';
import type { RoomSeatPlayer } from './store.js';

/** 各模式的默认目标分。Flip 官方目标是 500 分（设计文档 §3.5）。 */
export const DEFAULT_TARGET_SCORE_BY_MODE: Record<GameMode, RoomSettings['targetScore']> = {
  classic: 1000,
  flip: 500,
};

/**
 * 创建房间时的默认设置。
 *
 * `gameMode` 是 UNO Flip 新增字段，默认关闭；切到 Flip 时 `targetScore` 会跟随
 * 官方目标分 500，这一归一化由 `room:update_settings` 负责（设计文档 §3.5）。
 */
export const DEFAULT_ROOM_SETTINGS: RoomSettings = {
  turnTimeLimit: 30,
  targetScore: DEFAULT_TARGET_SCORE_BY_MODE.classic,
  gameMode: 'classic',
  houseRules: DEFAULT_HOUSE_RULES,
  allowSpectators: true,
  spectatorMode: 'hidden',
};

function generateRoomCode(): string {
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    code += ROOM_CODE_CHARS[Math.floor(Math.random() * ROOM_CODE_CHARS.length)];
  }
  return code;
}

export class RoomManager {
  constructor(private redis: KvStore) {}

  async createRoom(
    ownerId: string,
    ownerNickname: string,
    settings: RoomSettings,
    avatarUrl: string | null,
    role: UserRole,
  ): Promise<string> {
    let code = generateRoomCode();
    let existing = await getRoom(this.redis, code);
    while (existing) {
      code = generateRoomCode();
      existing = await getRoom(this.redis, code);
    }
    await createRoom(this.redis, code, ownerId, settings);
    const player: RoomSeatPlayer = {
      userId: ownerId,
      nickname: ownerNickname,
      avatarUrl,
      ready: false,
      connected: true,
      role,
      isBot: false,
    };
    try {
      await takeSeat(this.redis, code, 0, player);
    } catch (error) {
      // The room hash is only a reservation until its owner seat exists.
      // Never leave a discoverable room that has no authoritative member.
      await deleteRoom(this.redis, code);
      throw error;
    }
    return code;
  }

  async setReady(roomCode: string, userId: string, ready: boolean): Promise<void> {
    await setSeatPlayerReady(this.redis, roomCode, userId, ready);
  }

  async areAllReady(roomCode: string): Promise<boolean> {
    const seats = await getRoomSeats(this.redis, roomCode);
    const seated = getSeatedPlayers(seats);
    if (seated.length < 2) return false;
    return seated.every(p => p.ready);
  }
}
