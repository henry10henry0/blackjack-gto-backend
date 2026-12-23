// blackjack-backend/gameEngine.js
// 獨立後端 21 點核心規則引擎（6D · S17 · DA2 · DAS · RSA · Peek · 3:2 · 保險 2:1）
// 使用密碼學亂數洗牌，並提供狀態序列化、還原與暗牌脫敏輸出

import crypto from 'node:crypto';

export const NUM_DECKS = 6;
export const TOTAL_CARDS = NUM_DECKS * 52; // 312
export const CUT_CARD_REMAINING = Math.floor(TOTAL_CARDS * 0.25); // 78
export const MAX_SPLIT_HANDS = 4;

const SUITS = ['spades', 'hearts', 'diamonds', 'clubs'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

export function roundCents(n) {
  return Math.round(n * 100) / 100;
}

export function cardNumericValue(card) {
  if (card.rank === 'A') return 11;
  if (['K', 'Q', 'J', '10'].includes(card.rank)) return 10;
  return Number(card.rank);
}

export function evaluateHandTotal(cards) {
  let total = 0;
  let aces = 0;
  for (const c of cards) {
    if (c.rank === 'A') {
      total += 11;
      aces += 1;
    } else {
      total += cardNumericValue(c);
    }
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces -= 1;
  }
  return { total, isSoft: aces > 0 };
}

export function isNaturalBlackjack(cards, isSplit = false) {
  if (isSplit || cards.length !== 2) return false;
  return evaluateHandTotal(cards).total === 21;
}

export function suitSymbol(suit) {
  switch (suit) {
    case 'spades': return '♠';
    case 'hearts': return '♥';
    case 'diamonds': return '♦';
    case 'clubs': return '♣';
    default: return '';
  }
}

export function createShuffledShoe() {
  const shoe = [];
  for (let d = 0; d < NUM_DECKS; d++) {
    for (const suit of SUITS) {
      for (const rank of RANKS) {
        shoe.push({ rank, suit });
      }
    }
  }
  // Fisher-Yates 使用 crypto.randomInt 確保無法預測牌靴順序
  for (let i = shoe.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [shoe[i], shoe[j]] = [shoe[j], shoe[i]];
  }
  return shoe;
}

export class SurvivalBlackjackGame {
  constructor(initialBankroll = 1000) {
    this.shoe = createShuffledShoe();
    this.needsShuffle = false;
    this.shuffledThisRound = false;

    this.bankroll = initialBankroll;
    this.currentBet = 0;
    this.lastBet = 0;

    this.phase = 'betting'; // 'betting' | 'insurance' | 'player' | 'settled'
    this.dealerCards = [];
    this.dealerHoleRevealed = false;
    this.hands = [];
    this.activeHandIndex = 0;

    this.insuranceBet = 0;
    this.insuranceResult = null;
    this.roundSummary = null;
    this.statusMessage = '請下注開始新的一手';
  }

  drawCard() {
    if (this.shoe.length === 0) {
      this.shoe = createShuffledShoe();
    }
    const card = this.shoe.pop();
    if (this.shoe.length <= CUT_CARD_REMAINING) {
      this.needsShuffle = true;
    }
    return card;
  }

  placeBetAndDeal(amount) {
    if (this.phase === 'settled') {
      this.startNewBettingRound();
    }
    if (this.phase !== 'betting') {
      return { ok: false, error: '目前牌局仍在進行中，無法重新下注' };
    }
    const cleanAmount = roundCents(Number(amount));
    if (!Number.isFinite(cleanAmount) || cleanAmount <= 0) {
      return { ok: false, error: '下注金額不合法' };
    }
    if (cleanAmount > this.bankroll) {
      return { ok: false, error: '籌碼不足' };
    }

    this.bankroll = roundCents(this.bankroll - cleanAmount);
    this.currentBet = cleanAmount;

    this.shuffledThisRound = false;
    if (this.needsShuffle) {
      this.shoe = createShuffledShoe();
      this.needsShuffle = false;
      this.shuffledThisRound = true;
    }

    this.lastBet = this.currentBet;
    this.insuranceBet = 0;
    this.insuranceResult = null;
    this.roundSummary = null;
    this.dealerHoleRevealed = false;

    const p1 = this.drawCard();
    const d1 = this.drawCard();
    const p2 = this.drawCard();
    const d2 = this.drawCard();

    this.dealerCards = [d1, d2];
    this.hands = [
      {
        cards: [p1, p2],
        bet: this.currentBet,
        isSplit: false,
        isSplitAces: false,
        isDoubled: false,
        done: false,
        outcome: null,
        payout: 0,
        net: 0,
      },
    ];
    this.activeHandIndex = 0;
    this.currentBet = 0;

    const upcard = this.dealerCards[0];
    const dealerBJ = isNaturalBlackjack(this.dealerCards, false);
    const playerBJ = isNaturalBlackjack(this.hands[0].cards, false);

    if (upcard.rank === 'A') {
      const insCost = roundCents(this.hands[0].bet / 2);
      if (this.bankroll >= insCost) {
        this.phase = 'insurance';
        this.statusMessage = playerBJ
          ? '莊家明牌為 A，你持有 Blackjack，是否購買保險？'
          : '莊家明牌為 A，是否購買保險（賠率 2:1）？';
        return { ok: true };
      }
      this._resolvePeekAfterInsurance(dealerBJ, playerBJ);
      return { ok: true };
    }

    if (cardNumericValue(upcard) === 10 && dealerBJ) {
      this._settleImmediateDealerBJ();
      return { ok: true };
    }

    if (playerBJ) {
      this._settlePlayerNaturalBJ();
      return { ok: true };
    }

    this.phase = 'player';
    this.statusMessage = '輪到你行動';
    return { ok: true };
  }

  startNewBettingRound() {
    this.phase = 'betting';
    this.dealerCards = [];
    this.dealerHoleRevealed = false;
    this.hands = [];
    this.activeHandIndex = 0;
    this.insuranceBet = 0;
    this.insuranceResult = null;
    this.roundSummary = null;
    this.currentBet = 0;
    this.shuffledThisRound = false;
    this.statusMessage = '請下注開始新的一手';
  }

  resolveInsurance(takeInsurance) {
    if (this.phase !== 'insurance') return false;
    const insCost = roundCents(this.hands[0].bet / 2);
    if (takeInsurance && this.bankroll >= insCost) {
      this.bankroll = roundCents(this.bankroll - insCost);
      this.insuranceBet = insCost;
    } else {
      this.insuranceBet = 0;
      this.insuranceResult = 'declined';
    }
    const dealerBJ = isNaturalBlackjack(this.dealerCards, false);
    const playerBJ = isNaturalBlackjack(this.hands[0].cards, false);
    this._resolvePeekAfterInsurance(dealerBJ, playerBJ);
    return true;
  }

  _resolvePeekAfterInsurance(dealerBJ, playerBJ) {
    if (dealerBJ) {
      if (this.insuranceBet > 0) {
        const insPayout = roundCents(this.insuranceBet * 3);
        this.bankroll = roundCents(this.bankroll + insPayout);
        this.insuranceResult = 'won';
      }
      this._settleImmediateDealerBJ();
      return;
    }
    if (this.insuranceBet > 0) {
      this.insuranceResult = 'lost';
    }
    if (playerBJ) {
      this._settlePlayerNaturalBJ();
      return;
    }
    this.phase = 'player';
    this.statusMessage =
      this.insuranceResult === 'lost'
        ? '莊家非 Blackjack（保險未中），輪到你行動'
        : '莊家非 Blackjack，輪到你行動';
  }

  _settleImmediateDealerBJ() {
    this.dealerHoleRevealed = true;
    const hand = this.hands[0];
    const playerBJ = isNaturalBlackjack(hand.cards, false);
    hand.done = true;

    if (playerBJ) {
      hand.outcome = 'push';
      hand.payout = hand.bet;
      hand.net = 0;
      this.bankroll = roundCents(this.bankroll + hand.payout);
      this.statusMessage = '雙方皆為 Blackjack，平手（Push）';
    } else {
      hand.outcome = 'lose';
      hand.payout = 0;
      hand.net = -hand.bet;
      this.statusMessage =
        this.insuranceResult === 'won'
          ? '莊家 Blackjack！主注落敗，但保險獲勝（2:1）'
          : '莊家 Blackjack！本局落敗';
    }
    this._finalizeSettlement();
  }

  _settlePlayerNaturalBJ() {
    this.dealerHoleRevealed = true;
    const hand = this.hands[0];
    hand.done = true;
    hand.outcome = 'blackjack';
    hand.payout = roundCents(hand.bet * 2.5);
    hand.net = roundCents(hand.bet * 1.5);
    this.bankroll = roundCents(this.bankroll + hand.payout);
    this.statusMessage = 'Blackjack！獲勝 3:2';
    this._finalizeSettlement();
  }

  getActiveHand() {
    if (this.phase !== 'player') return null;
    return this.hands[this.activeHandIndex] || null;
  }

  getAvailableActions() {
    if (this.phase !== 'player') {
      return { canHit: false, canStand: false, canDouble: false, canSplit: false };
    }
    const hand = this.getActiveHand();
    if (!hand || hand.done) {
      return { canHit: false, canStand: false, canDouble: false, canSplit: false };
    }

    const isTwoCards = hand.cards.length === 2;
    const isPair =
      isTwoCards && cardNumericValue(hand.cards[0]) === cardNumericValue(hand.cards[1]);
    const canSplit =
      isPair && this.hands.length < MAX_SPLIT_HANDS && this.bankroll >= hand.bet;

    if (hand.isSplitAces) {
      return { canHit: false, canStand: true, canDouble: false, canSplit };
    }

    const canDouble = isTwoCards && this.bankroll >= hand.bet;
    return { canHit: true, canStand: true, canDouble, canSplit };
  }

  hit() {
    const { canHit } = this.getAvailableActions();
    if (!canHit) return false;
    const hand = this.getActiveHand();
    hand.cards.push(this.drawCard());
    const { total } = evaluateHandTotal(hand.cards);
    if (total > 21) {
      hand.done = true;
      hand.outcome = 'bust';
      this._advanceHandOrDealer();
    } else if (total === 21) {
      hand.done = true;
      this._advanceHandOrDealer();
    }
    return true;
  }

  stand() {
    const { canStand } = this.getAvailableActions();
    if (!canStand) return false;
    const hand = this.getActiveHand();
    hand.done = true;
    this._advanceHandOrDealer();
    return true;
  }

  doubleDown() {
    const { canDouble } = this.getAvailableActions();
    if (!canDouble) return false;
    const hand = this.getActiveHand();
    this.bankroll = roundCents(this.bankroll - hand.bet);
    hand.bet = roundCents(hand.bet * 2);
    hand.isDoubled = true;
    hand.cards.push(this.drawCard());
    const { total } = evaluateHandTotal(hand.cards);
    hand.done = true;
    if (total > 21) hand.outcome = 'bust';
    this._advanceHandOrDealer();
    return true;
  }

  split() {
    const { canSplit } = this.getAvailableActions();
    if (!canSplit) return false;
    const hand = this.getActiveHand();
    const isSplittingAces = hand.cards[0].rank === 'A';

    this.bankroll = roundCents(this.bankroll - hand.bet);
    const [cardA, cardB] = hand.cards;

    const hand1 = {
      cards: [cardA, this.drawCard()],
      bet: hand.bet,
      isSplit: true,
      isSplitAces: isSplittingAces,
      isDoubled: false,
      done: false,
      outcome: null,
      payout: 0,
      net: 0,
    };
    const hand2 = {
      cards: [cardB, this.drawCard()],
      bet: hand.bet,
      isSplit: true,
      isSplitAces: isSplittingAces,
      isDoubled: false,
      done: false,
      outcome: null,
      payout: 0,
      net: 0,
    };

    this.hands.splice(this.activeHandIndex, 1, hand1, hand2);

    for (const h of [hand1, hand2]) {
      const { total } = evaluateHandTotal(h.cards);
      if (isSplittingAces) {
        const gotAnotherAce = h.cards[1].rank === 'A';
        if (!gotAnotherAce || this.hands.length >= MAX_SPLIT_HANDS) {
          h.done = true;
        }
      } else if (total === 21) {
        h.done = true;
      }
    }

    if (this.hands[this.activeHandIndex].done) {
      this._advanceHandOrDealer();
    }
    return true;
  }

  _advanceHandOrDealer() {
    for (let i = 0; i < this.hands.length; i++) {
      const idx = (this.activeHandIndex + 1 + i) % this.hands.length;
      if (!this.hands[idx].done) {
        this.activeHandIndex = idx;
        this.statusMessage = `正在操作第 ${idx + 1} 手（共 ${this.hands.length} 手）`;
        return;
      }
    }
    this._runDealerAndSettle();
  }

  _runDealerAndSettle() {
    this.dealerHoleRevealed = true;
    const anyLiveHand = this.hands.some((h) => h.outcome !== 'bust');
    if (anyLiveHand) {
      while (true) {
        const { total } = evaluateHandTotal(this.dealerCards);
        if (total >= 17) break;
        this.dealerCards.push(this.drawCard());
      }
    }

    const dealerTotal = evaluateHandTotal(this.dealerCards).total;
    const dealerBust = dealerTotal > 21;

    for (const hand of this.hands) {
      const playerTotal = evaluateHandTotal(hand.cards).total;
      if (hand.outcome === 'bust' || playerTotal > 21) {
        hand.outcome = 'bust';
        hand.payout = 0;
        hand.net = -hand.bet;
      } else if (dealerBust || playerTotal > dealerTotal) {
        hand.outcome = 'win';
        hand.payout = roundCents(hand.bet * 2);
        hand.net = hand.bet;
        this.bankroll = roundCents(this.bankroll + hand.payout);
      } else if (playerTotal === dealerTotal) {
        hand.outcome = 'push';
        hand.payout = hand.bet;
        hand.net = 0;
        this.bankroll = roundCents(this.bankroll + hand.payout);
      } else {
        hand.outcome = 'lose';
        hand.payout = 0;
        hand.net = -hand.bet;
      }
    }

    const totalNet = roundCents(this.hands.reduce((acc, h) => acc + h.net, 0));
    if (this.hands.length === 1) {
      const o = this.hands[0].outcome;
      if (o === 'win') this.statusMessage = dealerBust ? '莊家爆牌！你贏了' : '你贏了本局';
      else if (o === 'push') this.statusMessage = '雙方點數相同，平手（Push）';
      else if (o === 'bust') this.statusMessage = '爆牌（Bust）';
      else this.statusMessage = '莊家點數較大，本局落敗';
    } else {
      if (totalNet > 0) this.statusMessage = `分牌結算：淨贏 $${totalNet}`;
      else if (totalNet < 0) this.statusMessage = `分牌結算：淨輸 $${Math.abs(totalNet)}`;
      else this.statusMessage = '分牌結算：總計打平';
    }

    this._finalizeSettlement();
  }

  _finalizeSettlement() {
    this.phase = 'settled';

    let insuranceNet = 0;
    if (this.insuranceBet > 0) {
      insuranceNet = this.insuranceResult === 'won'
        ? roundCents(this.insuranceBet * 2)
        : -this.insuranceBet;
    }

    const dealerTotal = evaluateHandTotal(this.dealerCards).total;
    this.roundSummary = {
      dealerCards: this.dealerCards.map((c) => `${c.rank}${suitSymbol(c.suit)}`),
      dealerTotal,
      insuranceBet: this.insuranceBet,
      insuranceResult: this.insuranceResult,
      insuranceNet,
      hands: this.hands.map((h) => ({
        cards: h.cards.map((c) => `${c.rank}${suitSymbol(c.suit)}`),
        total: evaluateHandTotal(h.cards).total,
        bet: h.bet,
        outcome: h.outcome,
        net: h.net,
        isDoubled: h.isDoubled,
        isSplit: h.isSplit,
      })),
    };
  }
}

export function serializeGame(game) {
  return JSON.stringify({
    shoe: game.shoe,
    needsShuffle: game.needsShuffle,
    shuffledThisRound: game.shuffledThisRound,
    bankroll: game.bankroll,
    currentBet: game.currentBet,
    lastBet: game.lastBet,
    phase: game.phase,
    dealerCards: game.dealerCards,
    dealerHoleRevealed: game.dealerHoleRevealed,
    hands: game.hands,
    activeHandIndex: game.activeHandIndex,
    insuranceBet: game.insuranceBet,
    insuranceResult: game.insuranceResult,
    roundSummary: game.roundSummary,
    statusMessage: game.statusMessage,
  });
}

export function deserializeGame(jsonStr) {
  const data = JSON.parse(jsonStr);
  const game = new SurvivalBlackjackGame(data.bankroll);
  Object.assign(game, data);
  return game;
}

/**
 * 脫敏後傳給前端的牌桌狀態：
 * - 開牌前嚴格隱藏莊家暗牌（dealerCards[1] -> { hidden: true }）
 * - 絕不回傳剩餘牌靴（shoe）或任何算牌／GTO 提示
 */
export function buildClientTableState(game) {
  const dealerCards = game.dealerCards.map((c, idx) =>
    idx >= 1 && !game.dealerHoleRevealed ? { hidden: true } : { rank: c.rank, suit: c.suit }
  );
  const visibleDealerCards = game.dealerHoleRevealed
    ? game.dealerCards
    : game.dealerCards.slice(0, 1);
  const dealerEval = visibleDealerCards.length > 0
    ? evaluateHandTotal(visibleDealerCards)
    : { total: 0, isSoft: false };

  return {
    phase: game.phase,
    bankroll: game.bankroll,
    lastBet: game.lastBet,
    shuffledThisRound: game.shuffledThisRound,
    dealerCards,
    dealerHoleRevealed: game.dealerHoleRevealed,
    dealerDisplayTotal: dealerEval.total,
    hands: game.hands.map((h) => ({
      cards: h.cards,
      bet: h.bet,
      isSplit: h.isSplit,
      isSplitAces: h.isSplitAces,
      isDoubled: h.isDoubled,
      done: h.done,
      outcome: h.outcome,
      net: h.net,
      ...evaluateHandTotal(h.cards),
    })),
    activeHandIndex: game.activeHandIndex,
    insuranceBet: game.insuranceBet,
    insuranceResult: game.insuranceResult,
    availableActions: game.getAvailableActions(),
    roundSummary: game.roundSummary,
    statusMessage: game.statusMessage,
  };
}

export function summarizeRoundForLog(game) {
  const summary = game.roundSummary;
  const totalBet = roundCents(
    game.hands.reduce((acc, h) => acc + h.bet, 0) + (game.insuranceBet || 0)
  );
  const handsNet = game.hands.reduce((acc, h) => acc + h.net, 0);
  const totalNet = roundCents(handsNet + (summary?.insuranceNet || 0));
  const outcome = game.hands.length === 1
    ? game.hands[0].outcome
    : (totalNet > 0 ? 'split_win' : totalNet < 0 ? 'split_lose' : 'split_push');

  return {
    bet: totalBet,
    outcome,
    netDelta: totalNet,
    balanceAfter: game.bankroll,
    detailJson: JSON.stringify(summary),
  };
}
