import type { Card, Color } from '../types/card.js';
import type { HouseRules } from '../types/house-rules.js';
import { isWildCard, isColoredCard } from '../types/card.js';
import { canDeflect, canStackOnto } from './stack-rules.js';

/**
 * 出牌匹配用的「符号」。
 *
 * 数字牌按点数比较；万能牌不参与符号比较；其余卡型用卡型本身作符号——
 * 因此 Flip 的两面共用 `'flip'`（Flip 接 Flip 成立），而 `draw_one` 与 `draw_five`
 * 符号不同（翻面后手里的 +1 变成 +5，符号随之改变），见设计文档 §4.5。
 */
function getCardSymbol(card: Card): string | null {
  if (card.type === 'number') return `number_${card.value}`;
  if (isWildCard(card)) return null;
  return card.type;
}

export function canPlayCard(card: Card, topCard: Card, currentColor: Color, houseRules?: HouseRules): boolean {
  if (isWildCard(card)) {
    return true;
  }

  // 村规「Flip 万能出」：Flip 卡可无视颜色随时打出
  if (houseRules?.flipWildFlip && card.type === 'flip') {
    return true;
  }

  if (isColoredCard(card) && card.color === currentColor) {
    return true;
  }

  const cardSymbol = getCardSymbol(card);
  const topSymbol = getCardSymbol(topCard);
  if (cardSymbol !== null && topSymbol !== null && cardSymbol === topSymbol) {
    return true;
  }

  return false;
}

export function getPlayableCards(
  hand: readonly Card[],
  topCard: Card,
  currentColor: Color,
  houseRules?: HouseRules,
): Card[] {
  return hand.filter(card => canPlayCard(card, topCard, currentColor, houseRules));
}

/**
 * 万能罚摸牌的出牌合法性：手中没有与弃牌堆顶同色的牌。
 *
 * Wild Draw Four（经典）与 Wild Draw Two / Wild Draw Color（Flip）共用同一条判据，
 * 因此泛化为此名，见设计文档 §4.5。
 */
export function isValidWildDrawPenalty(hand: readonly Card[], currentColor: Color): boolean {
  return !hand.some(card => isColoredCard(card) && card.color === currentColor);
}

/** 旧名（经典 +4 专用）。语义与 {@link isValidWildDrawPenalty} 完全相同，保留以免破坏既有调用点。 */
export const isValidWildDrawFour = isValidWildDrawPenalty;

export function canRespondToDrawStack(card: Card, topCard: Card, houseRules?: HouseRules): boolean {
  if (!houseRules) return false;

  // 叠加与挡罚共用 stack-rules 的谓词：经典语义逐条保留，Flip 卡型按模式自动分派。
  return canStackOnto(card, topCard, houseRules) || canDeflect(card, topCard, houseRules);
}

export function isExactJumpInMatch(card: Card, topCard: Card): boolean {
  return (
    card.type === topCard.type &&
    card.color === topCard.color &&
    (card.type !== 'number' || (topCard.type === 'number' && card.value === topCard.value))
  );
}
