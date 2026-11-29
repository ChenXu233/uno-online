import { useEffect, useRef } from 'react';
import type { Card, Color, CommittedGameAction } from '@uno-online/shared';
import { useGameStore } from '../stores/game-store';
import type { PlayerInfo } from '../stores/game-store';
import { useGameLogStore } from '../stores/game-log-store';

function getActionKey(action: CommittedGameAction, players: PlayerInfo[]): string {
  switch (action.type) {
    case 'PLAY_CARD':
      return `${action.type}:${action.playerId}:${action.cardId}`;
    case 'DRAW_CARD': {
      const player = players.find(p => p.id === action.playerId);
      return `${action.type}:${action.playerId}:${player?.handCount ?? ''}`;
    }
    case 'PASS':
    case 'CALL_UNO':
      return `${action.type}:${action.playerId}`;
    case 'CATCH_UNO':
      return `${action.type}:${action.catcherId}:${action.targetId}`;
    case 'CHALLENGE':
      return `${action.type}:${action.playerId}:${action.succeeded}:${action.penaltyPlayerId}:${action.penaltyCount}`;
    case 'ACCEPT':
      return `${action.type}:${action.playerId}`;
    case 'CHOOSE_COLOR':
      return `${action.type}:${action.playerId}:${action.color}`;
    case 'CHOOSE_SWAP_TARGET':
      return `${action.type}:${action.playerId}:${action.targetId}`;
    default:
      return action satisfies never;
  }
}

const COLOR_LABEL: Record<Color, string> = {
  red: '红',
  blue: '蓝',
  green: '绿',
  yellow: '黄',
  pink: '粉',
  teal: '青',
  orange: '橙',
  purple: '紫',
};

/**
 * Flip 的 Wild Draw Color 是条件式罚摸：摸到指定色为止，命中后再追加 penaltyCount 张。
 * 这种情况下 pendingPenaltyDraws 只是占位，直接展示张数会严重低估，因此单独措辞。
 */
function describePenalty(penaltyCount: number, untilColor: Color | null | undefined): string {
  if (!untilColor) return `罚摸 ${penaltyCount} 张`;
  const colorName = COLOR_LABEL[untilColor];
  return penaltyCount > 0 ? `罚摸到${colorName}色为止，再摸 ${penaltyCount} 张` : `罚摸到${colorName}色为止`;
}

export function useGameLogTracker(): void {
  const lastAction = useGameStore(s => s.lastAction);
  const players = useGameStore(s => s.players);
  const discardPile = useGameStore(s => s.discardPile);
  const phase = useGameStore(s => s.phase);
  const roundNumber = useGameStore(s => s.roundNumber);
  const penaltyUntilColor = useGameStore(s => s.pendingPenaltyUntilColor);

  const addLogEntry = useGameLogStore(s => s.addEntry);
  const addRoundSeparator = useGameLogStore(s => s.addRoundSeparator);
  const clearLog = useGameLogStore(s => s.clear);

  const prevActionKeyRef = useRef<string | null>(null);
  const prevRoundNumberRef = useRef<number | null>(null);

  // Map lastAction to game log entries
  useEffect(() => {
    if (!lastAction) return;

    const actionKey = getActionKey(lastAction, players);
    if (actionKey === prevActionKeyRef.current) return;
    prevActionKeyRef.current = actionKey;

    const findPlayer = (id: string) => players.find(p => p.id === id);

    if (lastAction.type === 'PLAY_CARD') {
      const player = findPlayer(lastAction.playerId);
      const topCard = discardPile[discardPile.length - 1];
      if (!player || !topCard) return;

      const typeMap: Record<
        Card['type'],
        | 'play_number'
        | 'play_skip'
        | 'play_reverse'
        | 'play_draw_two'
        | 'play_wild'
        | 'play_wild_draw_four'
        | 'play_draw_one'
        | 'play_draw_five'
        | 'play_skip_everyone'
        | 'play_flip'
        | 'play_wild_draw_two'
        | 'play_wild_draw_color'
      > = {
        number: 'play_number',
        skip: 'play_skip',
        reverse: 'play_reverse',
        draw_two: 'play_draw_two',
        wild: 'play_wild',
        wild_draw_four: 'play_wild_draw_four',
        draw_one: 'play_draw_one',
        draw_five: 'play_draw_five',
        skip_everyone: 'play_skip_everyone',
        flip: 'play_flip',
        wild_draw_two: 'play_wild_draw_two',
        wild_draw_color: 'play_wild_draw_color',
      };

      addLogEntry({
        type: typeMap[topCard.type],
        playerId: lastAction.playerId,
        playerName: player.name,
        card: topCard,
        isJumpIn: lastAction.isJumpIn,
      });
    } else if (lastAction.type === 'DRAW_CARD') {
      const player = findPlayer(lastAction.playerId);
      if (!player) return;
      addLogEntry({
        type: 'draw',
        playerId: lastAction.playerId,
        playerName: player.name,
      });
    } else if (lastAction.type === 'CALL_UNO') {
      const player = findPlayer(lastAction.playerId);
      if (!player) return;
      addLogEntry({
        type: 'call_uno',
        playerId: lastAction.playerId,
        playerName: player.name,
        extra: 'UNO!',
      });
    } else if (lastAction.type === 'CATCH_UNO') {
      const target = findPlayer(lastAction.targetId);
      if (!target) return;
      addLogEntry({
        type: 'catch_uno',
        playerId: lastAction.catcherId,
        playerName: lastAction.catcherName,
        targetId: lastAction.targetId,
        targetName: target.name,
        extra: '未喊 UNO!',
      });
    } else if (lastAction.type === 'CHALLENGE') {
      const player = findPlayer(lastAction.playerId);
      if (!player) return;
      const penaltyPlayer = findPlayer(lastAction.penaltyPlayerId);
      if (!penaltyPlayer) return;
      addLogEntry({
        type: 'challenge',
        playerId: lastAction.playerId,
        playerName: player.name,
        extra: `${lastAction.succeeded ? '成功' : '失败'}，${penaltyPlayer.name} ${describePenalty(lastAction.penaltyCount, penaltyUntilColor)}`,
      });
    } else if (lastAction.type === 'ACCEPT') {
      const player = findPlayer(lastAction.playerId);
      if (!player) return;
      addLogEntry({
        type: 'accept',
        playerId: lastAction.playerId,
        playerName: player.name,
        extra: describePenalty(lastAction.penaltyCount, penaltyUntilColor),
      });
    } else if (lastAction.type === 'PASS') {
      const player = findPlayer(lastAction.playerId);
      if (!player) return;
      addLogEntry({
        type: 'pass',
        playerId: lastAction.playerId,
        playerName: player.name,
      });
    }
  }, [lastAction, players, discardPile, penaltyUntilColor, addLogEntry]);

  // Round separator / clear logic
  useEffect(() => {
    if (!phase || roundNumber <= 0) return;

    const previousRound = prevRoundNumberRef.current;
    if (previousRound === roundNumber) return;
    prevRoundNumberRef.current = roundNumber;
    prevActionKeyRef.current = null;

    if (previousRound === null || roundNumber <= 1) {
      clearLog();
      return;
    }

    if (roundNumber > previousRound) {
      addRoundSeparator(roundNumber);
    }
  }, [phase, roundNumber, clearLog, addRoundSeparator]);
}
