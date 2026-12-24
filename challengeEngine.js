// blackjack-backend/challengeEngine.js
// 挑戰模式（Challenge Mode）伺服器端 21 點＋功能牌＋每 5 手里程碑商店引擎
// 規則：6副牌靴、剩25%重洗、S17、BJ賠3:2、可Double/Split、關閉保險與一般投降

import {
  roundCents,
  cardNumericValue,
  evaluateHandTotal,
  isNaturalBlackjack,
  createShuffledShoe,
} from './gameEngine.js';

const CUT_CARD_REMAINING = 78;
const MAX_SPLIT_HANDS = 4;
export const BAG_MAX_SIZE = 5;
export const HANDS_PER_STAGE = 5;
export const MIN_BET_BASE = 50;
export const MIN_BET_STEP = 50;

export const JOKER_ALLOWED_RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10'];

export const CHALLENGE_CARDS = {
  surrender: {
    id: 'surrender',
    name: '棄權牌',
    icon: '🏳️',
    desc: '起手 2 張牌且未要牌/分牌時使用，立即投降並退回一半下注',
    basePrice: 60,
    weight: 25,
  },
  probability: {
    id: 'probability',
    name: '機率牌',
    icon: '📊',
    desc: '顯示當下這一刻的精確勝率、期望值與 GTO 最佳建議（操作後消失）',
    basePrice: 60,
    weight: 25,
  },
  xray: {
    id: 'xray',
    name: '透視牌',
    icon: '👁️',
    desc: '立即翻開並看穿莊家的底牌（持續至本手結算）',
    basePrice: 100,
    weight: 20,
  },
  future: {
    id: 'future',
    name: '未來牌',
    icon: '🔮',
    desc: '預知牌靴最上方即將發出的下一張牌',
    basePrice: 100,
    weight: 20,
  },
  joker: {
    id: 'joker',
    name: '鬼牌',
    icon: '🃏',
    desc: '自選點數 (A, 2~10) 直接替換牌靴最上方那張牌（若不 Hit 則莊家抽到）',
    basePrice: 160,
    weight: 10,
  },
  swap: {
    id: 'swap',
    name: '換牌',
    icon: '🔄',
    desc: '補牌前使用，將手上起手 2 張牌棄掉並重抽 2 張新牌',
    basePrice: 100,
    weight: 15,
  },
  burn: {
    id: 'burn',
    name: '燒牌',
    icon: '🔥',
    desc: '燒掉牌靴最上方即將發出的牌，並顯示燒掉了哪一張',
    basePrice: 60,
    weight: 20,
  },
  force_draw: {
    id: 'force_draw',
    name: '補牌',
    icon: '⚡',
    desc: '要求莊家在原本停牌後強制再多補 1 張牌才進行結算',
    basePrice: 120,
    weight: 12,
  },
  midas: {
    id: 'midas',
    name: '點金牌',
    icon: '💎',
    desc: '發牌前使用，本局獲勝結算獎金直接兩倍（輸球不加倍）',
    basePrice: 100,
    weight: 12,
  },
  fund: {
    id: 'fund',
    name: '資金牌',
    icon: '🧧',
    desc: '立即獲得「當下階段最低底注 × 3」的現金（下注、行動或瀕臨破產續命時皆可用，越後期底注越高、補越多！）',
    basePrice: 100,
    weight: 12,
  },
  royal: {
    id: 'royal',
    name: '皇家牌',
    icon: '👑',
    desc: '本手上限放寬至 22 點（可贏過 21），使用後下一次要牌即為最後一次補牌',
    basePrice: 140,
    weight: 10,
  },
};

export const CHALLENGE_CARD_LIST = Object.values(CHALLENGE_CARDS);

function drawWeightedDistinctCards(count) {
  const pool = CHALLENGE_CARD_LIST.map((c) => ({ ...c }));
  const picked = [];
  for (let i = 0; i < count && pool.length > 0; i++) {
    const totalWeight = pool.reduce((sum, c) => sum + c.weight, 0);
    let r = Math.random() * totalWeight;
    let chosenIdx = pool.length - 1;
    for (let j = 0; j < pool.length; j++) {
      r -= pool[j].weight;
      if (r <= 0) {
        chosenIdx = j;
        break;
      }
    }
    picked.push(pool[chosenIdx].id);
    pool.splice(chosenIdx, 1);
  }
  return picked;
}

// ============================================================
// 精確 GTO 與勝率計算（與前端練習模式 gto.js / counting.js 完全一致）
// ============================================================

const DEALER_COLS = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'A'];

const HARD_TABLE = [
  { key: 'H8',  row: ['H', 'H', 'H', 'H', 'H', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'H9',  row: ['H', 'D', 'D', 'D', 'D', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'H10', row: ['D', 'D', 'D', 'D', 'D', 'D', 'D', 'D', 'H', 'H'] },
  { key: 'H11', row: ['D', 'D', 'D', 'D', 'D', 'D', 'D', 'D', 'D', 'H'] },
  { key: 'H12', row: ['H', 'H', 'S', 'S', 'S', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'H13', row: ['S', 'S', 'S', 'S', 'S', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'H14', row: ['S', 'S', 'S', 'S', 'S', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'H15', row: ['S', 'S', 'S', 'S', 'S', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'H16', row: ['S', 'S', 'S', 'S', 'S', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'H17', row: ['S', 'S', 'S', 'S', 'S', 'S', 'S', 'S', 'S', 'S'] },
];

const SOFT_TABLE = [
  { key: 'S13', row: ['H', 'H', 'H', 'D', 'D', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'S14', row: ['H', 'H', 'H', 'D', 'D', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'S15', row: ['H', 'H', 'D', 'D', 'D', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'S16', row: ['H', 'H', 'D', 'D', 'D', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'S17', row: ['H', 'D', 'D', 'D', 'D', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'S18', row: ['S', 'Ds','Ds','Ds','Ds','S', 'S', 'H', 'H', 'H'] },
  { key: 'S19', row: ['S', 'S', 'S', 'S', 'S', 'S', 'S', 'S', 'S', 'S'] },
  { key: 'S20', row: ['S', 'S', 'S', 'S', 'S', 'S', 'S', 'S', 'S', 'S'] },
];

const PAIR_TABLE = [
  { key: 'P2',  row: ['P', 'P', 'P', 'P', 'P', 'P', 'H', 'H', 'H', 'H'] },
  { key: 'P3',  row: ['P', 'P', 'P', 'P', 'P', 'P', 'H', 'H', 'H', 'H'] },
  { key: 'P4',  row: ['H', 'H', 'H', 'P', 'P', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'P5',  row: ['D', 'D', 'D', 'D', 'D', 'D', 'D', 'D', 'H', 'H'] },
  { key: 'P6',  row: ['P', 'P', 'P', 'P', 'P', 'H', 'H', 'H', 'H', 'H'] },
  { key: 'P7',  row: ['P', 'P', 'P', 'P', 'P', 'P', 'H', 'H', 'H', 'H'] },
  { key: 'P8',  row: ['P', 'P', 'P', 'P', 'P', 'P', 'P', 'P', 'P', 'P'] },
  { key: 'P9',  row: ['P', 'P', 'P', 'P', 'P', 'S', 'P', 'P', 'S', 'S'] },
  { key: 'P10', row: ['S', 'S', 'S', 'S', 'S', 'S', 'S', 'S', 'S', 'S'] },
  { key: 'PA',  row: ['P', 'P', 'P', 'P', 'P', 'P', 'P', 'P', 'P', 'P'] },
];

function getDealerColIndex(upcard) {
  if (!upcard) return -1;
  const r = upcard.rank;
  if (r === 'A') return 9;
  if (r === 'J' || r === 'Q' || r === 'K' || r === '10') return 8;
  return DEALER_COLS.indexOf(r);
}

function getGtoRecommendation(hand, dealerUpcard, { canDouble = false, canSplit = false } = {}) {
  const colIdx = getDealerColIndex(dealerUpcard);
  if (colIdx < 0) return null;

  const cards = hand.cards;
  const { total, isSoft } = evaluateHandTotal(cards);
  let rawCode = 'H';

  const isPair = cards.length === 2 && cardNumericValue(cards[0]) === cardNumericValue(cards[1]);
  if (isPair && canSplit) {
    const val = cardNumericValue(cards[0]);
    const pairKey = val === 11 ? 'PA' : `P${val}`;
    const pairRow = PAIR_TABLE.find((r) => r.key === pairKey);
    if (pairRow) rawCode = pairRow.row[colIdx];
  } else if (isSoft && total >= 13 && total <= 20) {
    const softRow = SOFT_TABLE.find((r) => r.key === `S${total}`);
    if (softRow) rawCode = softRow.row[colIdx];
  } else if (isSoft && total === 12) {
    rawCode = hand.isSplitAces ? 'S' : 'H';
  } else {
    const clamped = total <= 8 ? 8 : total >= 17 ? 17 : total;
    const hardRow = HARD_TABLE.find((r) => r.key === `H${clamped}`);
    if (hardRow) rawCode = hardRow.row[colIdx];
  }

  let effectiveAction = 'hit';
  let effectiveLabel = '要牌 (Hit)';
  if (rawCode === 'S') {
    effectiveAction = 'stand';
    effectiveLabel = '停牌 (Stand)';
  } else if (rawCode === 'P') {
    effectiveAction = canSplit ? 'split' : 'hit';
    effectiveLabel = canSplit ? '分牌 (Split)' : '要牌 (Hit)';
  } else if (rawCode === 'D') {
    effectiveAction = canDouble ? 'double' : 'hit';
    effectiveLabel = canDouble ? '賭倍 (Double)' : '要牌 (Hit)';
  } else if (rawCode === 'Ds') {
    effectiveAction = canDouble ? 'double' : 'stand';
    effectiveLabel = canDouble ? '賭倍 (Double)' : '停牌 (Stand)';
  }

  if (hand.isSplitAces && isPair && canSplit) {
    effectiveAction = 'split';
    effectiveLabel = '分牌 (Split / RSA)';
  }

  return { rawCode, effectiveAction, effectiveLabel };
}

function rankToVal10(rank) {
  if (rank === 'A') return 1;
  if (rank === 'J' || rank === 'Q' || rank === 'K' || rank === '10') return 10;
  return parseInt(rank, 10);
}

function addCardValue(total, isSoft, val) {
  let nextTotal = total;
  let nextSoft = isSoft;
  if (val === 1) {
    if (nextTotal + 11 <= 21) {
      nextTotal += 11;
      nextSoft = true;
    } else {
      nextTotal += 1;
    }
  } else {
    nextTotal += val;
  }
  if (nextTotal > 21 && nextSoft) {
    nextTotal -= 10;
    nextSoft = false;
  }
  return { total: nextTotal, isSoft: nextSoft };
}

function buildDrawProbs(counts10) {
  let total = 0;
  for (let v = 1; v <= 10; v++) total += counts10[v];
  const probs = new Array(11).fill(0);
  if (total <= 0) {
    for (let v = 1; v <= 9; v++) probs[v] = 1 / 13;
    probs[10] = 4 / 13;
    return probs;
  }
  for (let v = 1; v <= 10; v++) probs[v] = counts10[v] / total;
  return probs;
}

function computeDealerDistribution(upcardVal, counts10, { peekNoBj = true } = {}) {
  const probs = buildDrawProbs(counts10);
  const memo = new Map();

  function solveDealer(total, isSoft) {
    if (total > 21) return { 17: 0, 18: 0, 19: 0, 20: 0, 21: 0, bust: 1, blackjack: 0 };
    if (total >= 17) {
      const res = { 17: 0, 18: 0, 19: 0, 20: 0, 21: 0, bust: 0, blackjack: 0 };
      res[total] = 1;
      return res;
    }
    const key = total * 2 + (isSoft ? 1 : 0);
    if (memo.has(key)) return memo.get(key);

    const acc = { 17: 0, 18: 0, 19: 0, 20: 0, 21: 0, bust: 0, blackjack: 0 };
    for (let v = 1; v <= 10; v++) {
      const p = probs[v];
      if (p <= 0) continue;
      const next = addCardValue(total, isSoft, v);
      const sub = solveDealer(next.total, next.isSoft);
      acc[17] += p * sub[17];
      acc[18] += p * sub[18];
      acc[19] += p * sub[19];
      acc[20] += p * sub[20];
      acc[21] += p * sub[21];
      acc.bust += p * sub.bust;
    }
    memo.set(key, acc);
    return acc;
  }

  let holeTotalCount = 0;
  for (let v = 1; v <= 10; v++) {
    if (peekNoBj && upcardVal === 1 && v === 10) continue;
    if (peekNoBj && upcardVal === 10 && v === 1) continue;
    holeTotalCount += counts10[v];
  }

  const dist = { 17: 0, 18: 0, 19: 0, 20: 0, 21: 0, bust: 0, blackjack: 0 };
  const startTotal = upcardVal === 1 ? 11 : upcardVal;
  const startSoft = upcardVal === 1;

  for (let hole = 1; hole <= 10; hole++) {
    if (peekNoBj && upcardVal === 1 && hole === 10) continue;
    if (peekNoBj && upcardVal === 10 && hole === 1) continue;

    const pHole = holeTotalCount > 0 ? counts10[hole] / holeTotalCount : probs[hole];
    if (pHole <= 0) continue;

    if ((upcardVal === 1 && hole === 10) || (upcardVal === 10 && hole === 1)) {
      dist.blackjack += pHole;
      continue;
    }
    const afterTwo = addCardValue(startTotal, startSoft, hole);
    const sub = solveDealer(afterTwo.total, afterTwo.isSoft);
    dist[17] += pHole * sub[17];
    dist[18] += pHole * sub[18];
    dist[19] += pHole * sub[19];
    dist[20] += pHole * sub[20];
    dist[21] += pHole * sub[21];
    dist.bust += pHole * sub.bust;
  }
  return dist;
}

function evalStand(playerTotal, dealerDist) {
  if (playerTotal > 21) return { win: 0, push: 0, lose: 1, ev: -1 };
  let win = dealerDist.bust;
  for (let d = 17; d <= 21; d++) {
    if (playerTotal > d) win += dealerDist[d];
  }
  const push = playerTotal >= 17 && playerTotal <= 21 ? dealerDist[playerTotal] : 0;
  const lose = Math.max(0, 1 - win - push);
  return { win, push, lose, ev: win - lose };
}

function computeProbabilityHint(game) {
  const hand = game.getActiveHand();
  const dealerUpcard = game.dealerCards[0];
  if (!hand || !dealerUpcard) return null;

  // 統計未見牌池（剩餘牌靴 + 尚未公開的莊家暗牌）
  const unseenCounts10 = new Array(11).fill(0);
  for (const c of game.shoe) {
    unseenCounts10[rankToVal10(c.rank)] += 1;
  }
  if (!game.dealerHoleRevealed && game.dealerCards[1]) {
    unseenCounts10[rankToVal10(game.dealerCards[1].rank)] += 1;
  }

  const canHit = game.canHit();
  const canStand = game.canStand();
  const canDouble = game.canDouble();
  const canSplit = game.canSplit();

  const gto = getGtoRecommendation(hand, dealerUpcard, { canDouble, canSplit });
  const upcardVal = rankToVal10(dealerUpcard.rank);
  const dealerDist = computeDealerDistribution(upcardVal, unseenCounts10, { peekNoBj: game.phase === 'player' });
  const probs = buildDrawProbs(unseenCounts10);
  const { total, isSoft } = evaluateHandTotal(hand.cards);

  const hitMemo = new Map();
  function solveBestAfterHit(t, soft) {
    if (t > 21) return { win: 0, push: 0, lose: 1, ev: -1 };
    if (t === 21) return evalStand(21, dealerDist);
    const key = t * 2 + (soft ? 1 : 0);
    if (hitMemo.has(key)) return hitMemo.get(key);
    const sRes = evalStand(t, dealerDist);
    const hRes = evalHitOnce(t, soft);
    const best = hRes.ev > sRes.ev ? hRes : sRes;
    hitMemo.set(key, best);
    return best;
  }

  function evalHitOnce(t, soft) {
    let win = 0; let push = 0; let lose = 0; let ev = 0;
    for (let v = 1; v <= 10; v++) {
      const p = probs[v];
      if (p <= 0) continue;
      const next = addCardValue(t, soft, v);
      const sub = solveBestAfterHit(next.total, next.isSoft);
      win += p * sub.win;
      push += p * sub.push;
      lose += p * sub.lose;
      ev += p * sub.ev;
    }
    return { win, push, lose, ev };
  }

  function evalDoubleOnce(t, soft) {
    let win = 0; let push = 0; let lose = 0;
    for (let v = 1; v <= 10; v++) {
      const p = probs[v];
      if (p <= 0) continue;
      const next = addCardValue(t, soft, v);
      const sub = evalStand(next.total, dealerDist);
      win += p * sub.win;
      push += p * sub.push;
      lose += p * sub.lose;
    }
    return { win, push, lose, ev: 2 * (win - lose) };
  }

  function evalSplitPair(pairVal) {
    const isAces = pairVal === 1;
    const baseTotal = isAces ? 11 : pairVal;
    const baseSoft = isAces;
    let win = 0; let push = 0; let lose = 0; let singleEv = 0;
    for (let v = 1; v <= 10; v++) {
      const p = probs[v];
      if (p <= 0) continue;
      const twoCard = addCardValue(baseTotal, baseSoft, v);
      let best;
      if (isAces) {
        best = evalStand(twoCard.total, dealerDist);
      } else {
        const sRes = evalStand(twoCard.total, dealerDist);
        const hRes = twoCard.total < 21 ? evalHitOnce(twoCard.total, twoCard.isSoft) : sRes;
        const dRes = twoCard.total < 21 ? evalDoubleOnce(twoCard.total, twoCard.isSoft) : sRes;
        best = sRes;
        if (hRes.ev > best.ev) best = hRes;
        if (dRes.ev > best.ev) best = dRes;
      }
      win += p * best.win;
      push += p * best.push;
      lose += p * best.lose;
      singleEv += p * best.ev;
    }
    return { win, push, lose, ev: 2 * singleEv };
  }

  const actions = [];
  if (canHit && total < 21) actions.push({ key: 'hit', label: '要牌 Hit', ...evalHitOnce(total, isSoft) });
  if (canStand) actions.push({ key: 'stand', label: '停牌 Stand', ...evalStand(total, dealerDist) });
  if (canDouble && total < 21) actions.push({ key: 'double', label: '賭倍 Double', ...evalDoubleOnce(total, isSoft) });
  if (canSplit && hand.cards.length === 2) {
    const pv = cardNumericValue(hand.cards[0]) === 11 ? 1 : cardNumericValue(hand.cards[0]);
    actions.push({ key: 'split', label: '分牌 Split', ...evalSplitPair(pv) });
  }

  let bestAction = actions[0] || null;
  for (const a of actions) {
    if (!bestAction || a.ev > bestAction.ev) bestAction = a;
  }

  return {
    gtoAction: gto?.effectiveAction || bestAction?.key || 'stand',
    gtoLabel: gto?.effectiveLabel || bestAction?.label || '停牌 (Stand)',
    bestAction: bestAction?.key || null,
    bestLabel: bestAction?.label || null,
    actions: actions.map((a) => ({
      key: a.key,
      label: a.label,
      win: Math.round(a.win * 1000) / 10,
      push: Math.round(a.push * 1000) / 10,
      lose: Math.round(a.lose * 1000) / 10,
      ev: Math.round(a.ev * 1000) / 10,
    })),
  };
}

// ============================================================
// 挑戰模式主引擎
// ============================================================

export class ChallengeBlackjackGame {
  constructor(initialBankroll = 1000) {
    this.shoe = createShuffledShoe();
    this.needsShuffle = false;
    this.shuffledThisRound = false;

    this.bankroll = initialBankroll;
    this.currentBet = 0;
    this.lastBet = 0;

    this.handsPlayed = 0;
    this.cardsUsedCount = 0;
    this.bag = []; // 開局透過免費三選一取得起始功能牌（上限 BAG_MAX_SIZE = 5）

    this.phase = 'milestone'; // 'betting' | 'ace_check' | 'player' | 'settled' | 'milestone'
    this.dealerCards = [];
    this.dealerHoleRevealed = false;
    this.hands = [];
    this.activeHandIndex = 0;

    // 功能牌當手狀態
    this.futureCard = null;
    this.lastBurnedCard = null;
    this.probabilityHint = null;
    this.xrayUsedThisHand = false;
    this.forceDealerExtraDraw = false;
    this.midasActive = false;

    // 開局即觸發免費三選一（不開商店），選完自動進入牌桌
    this.milestone = {
      isOpeningDraft: true,
      stageNumber: 0,
      priceMultiplier: 1,
      nextMinBet: MIN_BET_BASE,
      draftOptions: drawWeightedDistinctCards(3),
      draftPicked: false,
      shopItems: [],
    };

    this.roundSummary = null;
    this.statusMessage = '🎁 開局獎勵！請從 3 張功能牌中免費挑選 1 張開始挑戰';
  }

  getStage() {
    return Math.floor(this.handsPlayed / HANDS_PER_STAGE) + 1;
  }

  getMinBet() {
    return MIN_BET_BASE + (this.getStage() - 1) * MIN_BET_STEP;
  }

  getHandsUntilMilestone() {
    const rem = this.handsPlayed % HANDS_PER_STAGE;
    return HANDS_PER_STAGE - rem;
  }

  drawCard() {
    if (this.shoe.length === 0) {
      this.shoe = createShuffledShoe();
    }
    const card = this.shoe.pop();
    // 牌靴最上方已抽出，未來牌預覽失效
    this.futureCard = null;
    if (this.shoe.length <= CUT_CARD_REMAINING) {
      this.needsShuffle = true;
    }
    return card;
  }

  startNewBettingRound() {
    this.phase = 'betting';
    this.dealerCards = [];
    this.dealerHoleRevealed = false;
    this.hands = [];
    this.activeHandIndex = 0;
    this.currentBet = 0;
    this.roundSummary = null;
    this.futureCard = null;
    this.lastBurnedCard = null;
    this.probabilityHint = null;
    this.xrayUsedThisHand = false;
    this.forceDealerExtraDraw = false;
    this.statusMessage = `請下注開始第 ${this.handsPlayed + 1} 手（目前底注 $${this.getMinBet()}）`;
  }

  placeBetAndDeal(amount) {
    if (this.phase === 'milestone') {
      return { ok: false, error: '請先完成每 5 手的獎勵與商店選擇' };
    }
    if (this.phase === 'settled') {
      this.startNewBettingRound();
    }
    if (this.phase !== 'betting') {
      return { ok: false, error: '目前牌局仍在進行中，無法重新下注' };
    }
    const minBet = this.getMinBet();
    const cleanAmount = roundCents(Number(amount));
    if (!Number.isFinite(cleanAmount) || cleanAmount < minBet) {
      return { ok: false, error: `目前階段最低下注為 $${minBet}` };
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
    this.roundSummary = null;
    this.dealerHoleRevealed = false;
    this.futureCard = null;
    this.lastBurnedCard = null;
    this.probabilityHint = null;
    this.xrayUsedThisHand = false;
    this.forceDealerExtraDraw = false;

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
        isRoyal: false,
        done: false,
        outcome: null,
        payout: 0,
        net: 0,
      },
    ];
    this.activeHandIndex = 0;
    this.currentBet = 0;

    // 挑戰模式：莊家明牌為 A、玩家非自然 BJ、且背包有功能牌時，提供比照保險階段的功能牌窗口
    const playerHasBJ = isNaturalBlackjack(this.hands[0].cards, false);
    const dealerHasBJ = isNaturalBlackjack(this.dealerCards, false);

    if (!playerHasBJ && this.dealerCards[0].rank === 'A' && this.bag.length > 0) {
      this.phase = 'ace_check';
      this.statusMessage = '莊家明牌為 A！可先使用功能牌（如透視／棄權），或按「繼續牌局」檢查 BJ';
      return { ok: true, roundSettled: false };
    }

    if (playerHasBJ || dealerHasBJ) {
      this.dealerHoleRevealed = true;
      this._settleNaturalBlackjack(playerHasBJ, dealerHasBJ);
      return { ok: true, roundSettled: true };
    }

    this.phase = 'player';
    this.statusMessage = '輪到你行動，可使用功能牌或選擇要牌 / 停牌';
    return { ok: true, roundSettled: false };
  }

  resolveAceCheck() {
    if (this.phase !== 'ace_check') {
      return { ok: false, error: '目前不在莊家明牌 A 檢查階段' };
    }
    this.probabilityHint = null;
    if (isNaturalBlackjack(this.dealerCards, false)) {
      this.dealerHoleRevealed = true;
      this._settleNaturalBlackjack(false, true);
      return { ok: true, roundSettled: true };
    }
    this.phase = 'player';
    this.statusMessage = '莊家沒有 Blackjack！輪到你行動';
    return { ok: true, roundSettled: false };
  }

  _settleNaturalBlackjack(playerHasBJ, dealerHasBJ) {
    const hand = this.hands[0];
    hand.done = true;

    if (playerHasBJ && dealerHasBJ) {
      hand.outcome = 'push';
      hand.payout = hand.bet;
      hand.net = 0;
      this.bankroll = roundCents(this.bankroll + hand.payout);
      this.statusMessage = '雙方皆為 Blackjack！平手退回下注';
    } else if (playerHasBJ) {
      hand.outcome = 'blackjack';
      const mult = this.midasActive ? 2 : 1;
      hand.net = roundCents(hand.bet * 1.5 * mult);
      hand.payout = roundCents(hand.bet + hand.net);
      this.bankroll = roundCents(this.bankroll + hand.payout);
      this.statusMessage = this.midasActive
        ? `💎 點金 Blackjack！雙倍贏得 +$${hand.net}`
        : `Blackjack！贏得 +$${hand.net}`;
    } else {
      hand.outcome = 'dealer_bj';
      hand.payout = 0;
      hand.net = -hand.bet;
      this.statusMessage = '莊家 Blackjack！本手落敗';
    }

    this._finalizeRound();
  }

  getActiveHand() {
    return this.hands[this.activeHandIndex] || null;
  }

  canHit() {
    if (this.phase !== 'player') return false;
    const hand = this.getActiveHand();
    if (!hand || hand.done) return false;
    if (hand.isSplitAces) return false;
    return evaluateHandTotal(hand.cards).total < 21;
  }

  canStand() {
    if (this.phase !== 'player') return false;
    const hand = this.getActiveHand();
    return Boolean(hand && !hand.done);
  }

  canDouble() {
    if (this.phase !== 'player') return false;
    const hand = this.getActiveHand();
    if (!hand || hand.done) return false;
    if (hand.isSplitAces) return false;
    if (hand.cards.length !== 2) return false;
    return this.bankroll >= hand.bet;
  }

  canSplit() {
    if (this.phase !== 'player') return false;
    const hand = this.getActiveHand();
    if (!hand || hand.done) return false;
    if (this.hands.length >= MAX_SPLIT_HANDS) return false;
    if (hand.cards.length !== 2) return false;
    if (this.bankroll < hand.bet) return false;
    return cardNumericValue(hand.cards[0]) === cardNumericValue(hand.cards[1]);
  }

  canUseSurrenderCard() {
    if (this.phase !== 'player' && this.phase !== 'ace_check') return false;
    if (this.hands.length !== 1) return false;
    const hand = this.hands[0];
    if (!hand || hand.done) return false;
    if (hand.isSplit || hand.isDoubled) return false;
    return hand.cards.length === 2;
  }

  // ---- 玩家標準動作 ----

  hit() {
    if (!this.canHit()) return { ok: false, error: '目前無法要牌' };
    this.probabilityHint = null;
    const hand = this.getActiveHand();
    hand.cards.push(this.drawCard());
    const { total } = evaluateHandTotal(hand.cards);
    const maxLimit = hand.isRoyal ? 22 : 21;

    if (total > maxLimit) {
      hand.done = true;
      hand.outcome = 'bust';
      this.statusMessage = '爆牌了！';
      return { ok: true, roundSettled: this._advanceToNextHandOrDealer() };
    }
    if (hand.isRoyal) {
      hand.done = true;
      this.statusMessage = `👑 皇家牌最後補牌完成，最終點數 ${total}（自動停牌）`;
      return { ok: true, roundSettled: this._advanceToNextHandOrDealer() };
    }
    if (total === 21) {
      hand.done = true;
      this.statusMessage = '21 點！自動停牌';
      return { ok: true, roundSettled: this._advanceToNextHandOrDealer() };
    }
    this.statusMessage = `目前點數 ${total}，請選擇下一步`;
    return { ok: true, roundSettled: false };
  }

  stand() {
    if (!this.canStand()) return { ok: false, error: '目前無法停牌' };
    this.probabilityHint = null;
    const hand = this.getActiveHand();
    hand.done = true;
    return { ok: true, roundSettled: this._advanceToNextHandOrDealer() };
  }

  double() {
    if (!this.canDouble()) return { ok: false, error: '目前無法賭倍' };
    this.probabilityHint = null;
    const hand = this.getActiveHand();
    this.bankroll = roundCents(this.bankroll - hand.bet);
    hand.bet = roundCents(hand.bet * 2);
    hand.isDoubled = true;

    hand.cards.push(this.drawCard());
    const { total } = evaluateHandTotal(hand.cards);
    const maxLimit = hand.isRoyal ? 22 : 21;
    hand.done = true;

    if (total > maxLimit) {
      hand.outcome = 'bust';
      this.statusMessage = '賭倍爆牌！';
    } else {
      this.statusMessage = `賭倍完成，最終點數 ${total}`;
    }
    return { ok: true, roundSettled: this._advanceToNextHandOrDealer() };
  }

  split() {
    if (!this.canSplit()) return { ok: false, error: '目前無法分牌' };
    this.probabilityHint = null;
    const idx = this.activeHandIndex;
    const hand = this.hands[idx];
    const isAces = hand.cards[0].rank === 'A';

    this.bankroll = roundCents(this.bankroll - hand.bet);

    const cardA = hand.cards[0];
    const cardB = hand.cards[1];
    const drawA = this.drawCard();
    const drawB = this.drawCard();

    const hand1 = {
      cards: [cardA, drawA],
      bet: hand.bet,
      isSplit: true,
      isSplitAces: isAces,
      isDoubled: false,
      done: false,
      outcome: null,
      payout: 0,
      net: 0,
    };
    const hand2 = {
      cards: [cardB, drawB],
      bet: hand.bet,
      isSplit: true,
      isSplitAces: isAces,
      isDoubled: false,
      done: false,
      outcome: null,
      payout: 0,
      net: 0,
    };

    this.hands.splice(idx, 1, hand1, hand2);

    if (isAces) {
      for (const h of [hand1, hand2]) {
        const pairOfAces = h.cards[1].rank === 'A';
        const canReSplit = pairOfAces && this.hands.length < MAX_SPLIT_HANDS && this.bankroll >= h.bet;
        if (!canReSplit) h.done = true;
      }
      if (hand1.done) {
        return { ok: true, roundSettled: this._advanceToNextHandOrDealer() };
      }
      this.statusMessage = '分 A 後再拿到 A！可選擇再分牌或停牌';
      return { ok: true, roundSettled: false };
    }

    if (evaluateHandTotal(hand1.cards).total === 21) {
      hand1.done = true;
      return { ok: true, roundSettled: this._advanceToNextHandOrDealer() };
    }
    this.statusMessage = `分牌完成！請操作第 ${this.activeHandIndex + 1} 手`;
    return { ok: true, roundSettled: false };
  }

  // ---- 功能牌發動 ----

  useSkillCard(bagIndex, payload = {}) {
    const idx = Number(bagIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.bag.length) {
      return { ok: false, error: '找不到指定的背包功能牌' };
    }
    const cardId = this.bag[idx];

    // 發牌前專用：點金牌
    if (cardId === 'midas') {
      if (this.phase !== 'betting' && this.phase !== 'settled') {
        return { ok: false, error: '點金牌必須在發牌前使用' };
      }
      if (this.midasActive) {
        return { ok: false, error: '本局已啟用點金牌，無需重複使用' };
      }
      this.bag.splice(idx, 1);
      this.cardsUsedCount += 1;
      this.midasActive = true;
      this.statusMessage = '💎 點金牌已啟用！下一局獲勝獎金直接兩倍';
      return { ok: true, roundSettled: false, usedCard: cardId };
    }

    // 隨時可用（非里程碑）：資金牌
    if (cardId === 'fund') {
      if (!['betting', 'settled', 'ace_check', 'player'].includes(this.phase)) {
        return { ok: false, error: '目前階段無法使用資金牌' };
      }
      const gain = roundCents(this.getMinBet() * 3);
      this.bag.splice(idx, 1);
      this.cardsUsedCount += 1;
      this.bankroll = roundCents(this.bankroll + gain);
      this.statusMessage = `🧧 資金牌發動！獲得 3 倍底注資金 +$${gain}`;
      return { ok: true, roundSettled: false, usedCard: cardId };
    }

    if (this.phase !== 'player' && this.phase !== 'ace_check') {
      return { ok: false, error: '此功能牌只能在玩家行動或莊家明牌 A 階段使用' };
    }

    if (cardId === 'swap') {
      if (!this.canUseSurrenderCard()) {
        return { ok: false, error: '換牌只能在起手 2 張牌、尚未補牌或分牌前使用' };
      }
      this.bag.splice(idx, 1);
      this.cardsUsedCount += 1;
      this.probabilityHint = null;
      const hand = this.hands[0];
      hand.cards = [this.drawCard(), this.drawCard()];
      const { total } = evaluateHandTotal(hand.cards);
      if (this.phase === 'player' && total === 21) {
        hand.done = true;
        this.statusMessage = '🔄 換牌成功！直接拿到 21 點，自動停牌';
        return { ok: true, roundSettled: this._advanceToNextHandOrDealer(), usedCard: cardId };
      }
      this.statusMessage = `🔄 換牌成功！新起手點數為 ${total}`;
      return { ok: true, roundSettled: false, usedCard: cardId };
    }

    if (cardId === 'burn') {
      this.bag.splice(idx, 1);
      this.cardsUsedCount += 1;
      this.probabilityHint = null;
      const burned = this.drawCard();
      this.lastBurnedCard = { suit: burned.suit, rank: burned.rank };
      this.statusMessage = `🔥 燒牌發動！已燒掉牌靴下一張牌（${burned.rank}）`;
      return { ok: true, roundSettled: false, usedCard: cardId };
    }

    if (cardId === 'force_draw') {
      if (this.forceDealerExtraDraw) {
        return { ok: false, error: '本手已使用過補牌，無需重複發動' };
      }
      this.bag.splice(idx, 1);
      this.cardsUsedCount += 1;
      this.forceDealerExtraDraw = true;
      this.statusMessage = '⚡ 補牌發動！結算時若莊家未爆將強制多補 1 張牌';
      return { ok: true, roundSettled: false, usedCard: cardId };
    }

    if (cardId === 'royal') {
      if (this.phase !== 'player' || !this.canHit()) {
        return { ok: false, error: '皇家牌只能在可要牌的行動階段使用' };
      }
      const hand = this.getActiveHand();
      if (hand.isRoyal) {
        return { ok: false, error: '此手已啟用皇家牌（上限 22 點）' };
      }
      this.bag.splice(idx, 1);
      this.cardsUsedCount += 1;
      hand.isRoyal = true;
      this.statusMessage = '👑 皇家牌發動！上限放寬至 22 點（可贏過 21），下一次要牌為最後一次補牌';
      return { ok: true, roundSettled: false, usedCard: cardId };
    }

    if (cardId === 'surrender') {
      if (!this.canUseSurrenderCard()) {
        return { ok: false, error: '棄權牌只能在起手 2 張牌且尚未要牌/分牌時使用' };
      }
      this.bag.splice(idx, 1);
      this.cardsUsedCount += 1;
      const hand = this.hands[0];
      const refund = roundCents(hand.bet / 2);
      hand.done = true;
      hand.outcome = 'surrender';
      hand.payout = refund;
      hand.net = roundCents(refund - hand.bet);
      this.bankroll = roundCents(this.bankroll + refund);
      this.dealerHoleRevealed = true;
      this.probabilityHint = null;
      this.statusMessage = `🏳️ 使用棄權牌投降，退回一半下注 $${refund}`;
      this._finalizeRound();
      return { ok: true, roundSettled: true, usedCard: cardId };
    }

    if (cardId === 'probability') {
      const hint = computeProbabilityHint(this);
      if (!hint) return { ok: false, error: '目前無法計算勝率' };
      this.bag.splice(idx, 1);
      this.cardsUsedCount += 1;
      this.probabilityHint = hint;
      this.statusMessage = `📊 機率牌發動！GTO 建議：${hint.gtoLabel}`;
      return { ok: true, roundSettled: false, usedCard: cardId };
    }

    if (cardId === 'xray') {
      if (this.dealerHoleRevealed) {
        return { ok: false, error: '莊家底牌已經翻開，無需重複使用透視牌' };
      }
      this.bag.splice(idx, 1);
      this.cardsUsedCount += 1;
      this.dealerHoleRevealed = true;
      this.xrayUsedThisHand = true;
      const hole = this.dealerCards[1];
      this.statusMessage = `👁️ 透視牌發動！莊家底牌為 ${hole.rank}`;
      return { ok: true, roundSettled: false, usedCard: cardId };
    }

    if (cardId === 'future') {
      if (this.shoe.length === 0) {
        this.shoe = createShuffledShoe();
      }
      this.bag.splice(idx, 1);
      this.cardsUsedCount += 1;
      const nextCard = this.shoe[this.shoe.length - 1];
      this.futureCard = { suit: nextCard.suit, rank: nextCard.rank };
      this.statusMessage = `🔮 未來牌發動！下一張將發出的牌是 ${nextCard.rank}`;
      return { ok: true, roundSettled: false, usedCard: cardId };
    }

    if (cardId === 'joker') {
      const rank = String(payload?.rank || '').toUpperCase();
      if (!JOKER_ALLOWED_RANKS.includes(rank)) {
        return { ok: false, error: '請指定有效的點數（A, 2~10）' };
      }
      if (this.shoe.length === 0) {
        this.shoe = createShuffledShoe();
      }
      this.bag.splice(idx, 1);
      this.cardsUsedCount += 1;
      const suits = ['spades', 'hearts', 'diamonds', 'clubs'];
      const suit = suits[Math.floor(Math.random() * suits.length)];
      const jokerCard = { suit, rank };
      // 直接替換牌靴最上方那張牌
      this.shoe[this.shoe.length - 1] = jokerCard;
      // 若先前已開過未來牌，同步更新顯示
      if (this.futureCard) {
        this.futureCard = { suit: jokerCard.suit, rank: jokerCard.rank };
      }
      this.statusMessage = `🃏 鬼牌發動！牌靴下一張已替換為 ${rank}`;
      return { ok: true, roundSettled: false, usedCard: cardId };
    }

    return { ok: false, error: '未知的功能牌類型' };
  }

  _advanceToNextHandOrDealer() {
    for (let i = 0; i < this.hands.length; i++) {
      const h = this.hands[i];
      if (!h.done) {
        if (evaluateHandTotal(h.cards).total === 21) {
          h.done = true;
          continue;
        }
        this.activeHandIndex = i;
        this.statusMessage = `輪到第 ${i + 1} 手行動`;
        return false;
      }
    }
    this._playDealerAndSettle();
    return true;
  }

  _playDealerAndSettle() {
    this.dealerHoleRevealed = true;
    const hasLivePlayerHand = this.hands.some((h) => h.outcome !== 'bust');

    if (hasLivePlayerHand) {
      while (evaluateHandTotal(this.dealerCards).total < 17) {
        this.dealerCards.push(this.drawCard());
      }
      // ⚡ 補牌效果：若莊家尚未爆牌，強制再補 1 張牌
      if (this.forceDealerExtraDraw && evaluateHandTotal(this.dealerCards).total <= 21) {
        this.dealerCards.push(this.drawCard());
      }
    }

    const dealerTotal = evaluateHandTotal(this.dealerCards).total;
    const dealerBust = dealerTotal > 21;
    const winMult = this.midasActive ? 2 : 1;

    let totalNet = 0;
    for (const hand of this.hands) {
      const playerTotal = evaluateHandTotal(hand.cards).total;
      const maxLimit = hand.isRoyal ? 22 : 21;
      if (hand.outcome === 'bust' || playerTotal > maxLimit) {
        hand.outcome = 'bust';
        hand.payout = 0;
        hand.net = -hand.bet;
      } else if (dealerBust) {
        hand.outcome = 'win';
        hand.net = roundCents(hand.bet * winMult);
        hand.payout = roundCents(hand.bet + hand.net);
        this.bankroll = roundCents(this.bankroll + hand.payout);
      } else if (playerTotal > dealerTotal) {
        hand.outcome = 'win';
        hand.net = roundCents(hand.bet * winMult);
        hand.payout = roundCents(hand.bet + hand.net);
        this.bankroll = roundCents(this.bankroll + hand.payout);
      } else if (playerTotal < dealerTotal) {
        hand.outcome = 'lose';
        hand.payout = 0;
        hand.net = -hand.bet;
      } else {
        hand.outcome = 'push';
        hand.payout = hand.bet;
        hand.net = 0;
        this.bankroll = roundCents(this.bankroll + hand.payout);
      }
      totalNet = roundCents(totalNet + hand.net);
    }

    if (dealerBust && hasLivePlayerHand) {
      this.statusMessage = `莊家爆牌 (${dealerTotal})！本局淨損益 ${totalNet >= 0 ? '+' : ''}$${totalNet}`;
    } else if (totalNet > 0) {
      this.statusMessage = `本局獲勝 +$${totalNet}！（莊家 ${dealerTotal} 點）`;
    } else if (totalNet < 0) {
      this.statusMessage = `本局落敗 -$${Math.abs(totalNet)}（莊家 ${dealerTotal} 點）`;
    } else {
      this.statusMessage = `本局平手 $0（莊家 ${dealerTotal} 點）`;
    }

    this._finalizeRound();
  }

  _finalizeRound() {
    this.handsPlayed += 1;
    this.probabilityHint = null;
    this.midasActive = false;
    this.forceDealerExtraDraw = false;

    const totalBet = roundCents(this.hands.reduce((sum, h) => sum + h.bet, 0));
    const totalNet = roundCents(this.hands.reduce((sum, h) => sum + h.net, 0));
    this.roundSummary = {
      totalBet,
      totalNet,
      dealerTotal: evaluateHandTotal(this.dealerCards).total,
    };

    // 優先檢查餘額是否不足下一手底注（即使剛好滿 5 手也不可進商店）
    const nextMinBet = this.getMinBet();
    if (this.bankroll < nextMinBet) {
      if (this.bag.length > 0) {
        this.phase = 'rescue';
        this.statusMessage = `⚠️ 餘額 ($${this.bankroll}) 不足下階段底注 ($${nextMinBet})！可賣出功能牌或使用資金牌續命`;
      } else {
        this.phase = 'settled';
      }
      return;
    }

    // 餘額足夠時，每 5 手觸發里程碑（三選一＋商店）
    if (this.handsPlayed > 0 && this.handsPlayed % HANDS_PER_STAGE === 0) {
      const stageNumber = this.handsPlayed / HANDS_PER_STAGE;
      const priceMultiplier = roundCents(1 + (stageNumber - 1) * 0.25);
      const draftOptions = drawWeightedDistinctCards(3);
      const shopCardIds = drawWeightedDistinctCards(2);
      const shopItems = shopCardIds.map((cardId, idx) => ({
        slotIndex: idx,
        cardId,
        price: Math.round(CHALLENGE_CARDS[cardId].basePrice * priceMultiplier),
        bought: false,
      }));

      this.milestone = {
        stageNumber,
        priceMultiplier,
        nextMinBet: this.getMinBet(),
        draftOptions,
        draftPicked: false,
        shopItems,
      };
      this.phase = 'milestone';
      this.statusMessage = `🎉 完成第 ${this.handsPlayed} 手！開啟獎勵三選一與商店（下階段底注 $${this.getMinBet()}）`;
      return;
    }

    this.phase = 'settled';
  }

  // ---- 里程碑（三選一＋商店＋賣出舊卡） ----

  pickDraftCard(slotIndex) {
    if (this.phase !== 'milestone' || !this.milestone) {
      return { ok: false, error: '目前不在里程碑階段' };
    }
    if (this.milestone.draftPicked) {
      return { ok: false, error: '本階段免費三選一已領取過' };
    }
    if (this.bag.length >= BAG_MAX_SIZE) {
      return { ok: false, error: `背包已滿（${BAG_MAX_SIZE}/${BAG_MAX_SIZE}），請先賣出舊卡再領取` };
    }
    const idx = Number(slotIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.milestone.draftOptions.length) {
      return { ok: false, error: '無效的抽卡選項' };
    }
    const cardId = this.milestone.draftOptions[idx];
    this.bag.push(cardId);
    this.milestone.draftPicked = true;
    if (this.milestone.isOpeningDraft) {
      this.milestone = null;
      this.startNewBettingRound();
    }
    return { ok: true, cardId };
  }

  buyShopCard(slotIndex) {
    if (this.phase !== 'milestone' || !this.milestone) {
      return { ok: false, error: '目前不在商店階段' };
    }
    const idx = Number(slotIndex);
    const item = this.milestone.shopItems[idx];
    if (!item) {
      return { ok: false, error: '無效的商品編號' };
    }
    if (item.bought) {
      return { ok: false, error: '此商品已購買' };
    }
    if (this.bag.length >= BAG_MAX_SIZE) {
      return { ok: false, error: `背包已滿（${BAG_MAX_SIZE}/${BAG_MAX_SIZE}），請先賣出舊卡再購買` };
    }
    if (this.bankroll < item.price) {
      return { ok: false, error: `現金不足（需要 $${item.price}）` };
    }
    const nextMinBet = this.milestone.nextMinBet ?? this.getMinBet();
    if (roundCents(this.bankroll - item.price) < nextMinBet) {
      return { ok: false, error: `購買後餘額須至少保留下階段底注 $${nextMinBet}` };
    }
    this.bankroll = roundCents(this.bankroll - item.price);
    this.bag.push(item.cardId);
    item.bought = true;
    return { ok: true, cardId: item.cardId, price: item.price };
  }

  sellBagCard(bagIndex) {
    if (this.phase !== 'milestone' || !this.milestone) {
      return { ok: false, error: '只能在商店開啟時賣出舊卡' };
    }
    const idx = Number(bagIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.bag.length) {
      return { ok: false, error: '無效的背包格子' };
    }
    const cardId = this.bag[idx];
    const card = CHALLENGE_CARDS[cardId];
    const currentPrice = Math.round(card.basePrice * this.milestone.priceMultiplier);
    const refund = Math.floor(currentPrice * 0.25);
    this.bag.splice(idx, 1);
    this.bankroll = roundCents(this.bankroll + refund);
    return { ok: true, cardId, refund };
  }

  finishMilestone() {
    if (this.phase !== 'milestone' || !this.milestone) {
      return { ok: false, error: '目前不在里程碑階段' };
    }
    this.milestone = null;
    this.startNewBettingRound();
    return { ok: true };
  }

  // ---- 瀕臨破產續命（餘額不足底注且背包仍有卡時觸發） ----

  _checkRescueOutcome() {
    const minBet = this.getMinBet();
    if (this.bankroll >= minBet) {
      this.startNewBettingRound();
      this.statusMessage = `🎉 續命成功！目前現金 $${this.bankroll} 已達底注 $${minBet}，請繼續挑戰`;
      return { rescued: true, busted: false };
    }
    if (this.bag.length === 0) {
      this.phase = 'settled';
      return { rescued: false, busted: true };
    }
    this.statusMessage = `⚠️ 餘額 ($${this.bankroll}) 仍不足底注 ($${minBet})，請再賣卡／用資金牌或放棄結束`;
    return { rescued: false, busted: false };
  }

  rescueSellCard(bagIndex) {
    if (this.phase !== 'rescue') {
      return { ok: false, error: '目前不在瀕臨破產續命階段' };
    }
    const idx = Number(bagIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.bag.length) {
      return { ok: false, error: '無效的背包格子' };
    }
    const cardId = this.bag[idx];
    const card = CHALLENGE_CARDS[cardId];
    const mult = roundCents(1 + (this.getStage() - 1) * 0.25);
    const refund = Math.floor(Math.round(card.basePrice * mult) * 0.25);
    this.bag.splice(idx, 1);
    this.bankroll = roundCents(this.bankroll + refund);
    const outcome = this._checkRescueOutcome();
    return { ok: true, cardId, refund, ...outcome };
  }

  rescueUseFundCard(bagIndex) {
    if (this.phase !== 'rescue') {
      return { ok: false, error: '目前不在瀕臨破產續命階段' };
    }
    const idx = Number(bagIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.bag.length) {
      return { ok: false, error: '無效的背包格子' };
    }
    if (this.bag[idx] !== 'fund') {
      return { ok: false, error: '續命階段僅能直接發動資金牌，其餘卡片請點選賣出' };
    }
    const gain = roundCents(this.getMinBet() * 3);
    this.bag.splice(idx, 1);
    this.cardsUsedCount += 1;
    this.bankroll = roundCents(this.bankroll + gain);
    const outcome = this._checkRescueOutcome();
    return { ok: true, cardId: 'fund', gain, ...outcome };
  }

  giveUpRescue() {
    if (this.phase !== 'rescue') {
      return { ok: false, error: '目前不在瀕臨破產續命階段' };
    }
    this.phase = 'settled';
    return { ok: true, busted: true };
  }
}

export function serializeChallengeGame(game) {
  return JSON.stringify({
    shoe: game.shoe,
    needsShuffle: game.needsShuffle,
    shuffledThisRound: game.shuffledThisRound,
    bankroll: game.bankroll,
    currentBet: game.currentBet,
    lastBet: game.lastBet,
    handsPlayed: game.handsPlayed,
    cardsUsedCount: game.cardsUsedCount,
    bag: game.bag,
    phase: game.phase,
    dealerCards: game.dealerCards,
    dealerHoleRevealed: game.dealerHoleRevealed,
    hands: game.hands,
    activeHandIndex: game.activeHandIndex,
    futureCard: game.futureCard,
    lastBurnedCard: game.lastBurnedCard,
    probabilityHint: game.probabilityHint,
    xrayUsedThisHand: game.xrayUsedThisHand,
    forceDealerExtraDraw: game.forceDealerExtraDraw,
    midasActive: game.midasActive,
    milestone: game.milestone,
    roundSummary: game.roundSummary,
    statusMessage: game.statusMessage,
  });
}

export function deserializeChallengeGame(jsonStr) {
  const data = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
  const game = new ChallengeBlackjackGame(data.bankroll ?? 1000);
  Object.assign(game, data);
  return game;
}

export function buildChallengeClientState(game) {
  const dealerVisibleCards = game.dealerCards.map((c, idx) => {
    if (idx === 1 && !game.dealerHoleRevealed) {
      return { hidden: true };
    }
    return { suit: c.suit, rank: c.rank, hidden: false };
  });

  const dealerVisibleTotal = game.dealerHoleRevealed
    ? evaluateHandTotal(game.dealerCards).total
    : game.dealerCards.length > 0
      ? cardNumericValue(game.dealerCards[0])
      : 0;

  const hands = game.hands.map((h) => {
    const evalRes = evaluateHandTotal(h.cards);
    return {
      cards: h.cards.map((c) => ({ suit: c.suit, rank: c.rank })),
      bet: h.bet,
      total: evalRes.total,
      isSoft: evalRes.isSoft,
      isSplit: h.isSplit,
      isSplitAces: h.isSplitAces,
      isDoubled: h.isDoubled,
      isRoyal: Boolean(h.isRoyal),
      done: h.done,
      outcome: h.outcome,
      payout: h.payout,
      net: h.net,
    };
  });

  const minBet = game.getMinBet();
  const stage = game.getStage();

  // 背包卡片附帶目前商店回收價（若在 milestone 階段）
  const sellMultiplier = game.milestone
    ? game.milestone.priceMultiplier
    : roundCents(1 + (stage - 1) * 0.25);
  const bagDetails = game.bag.map((cardId, index) => {
    const meta = CHALLENGE_CARDS[cardId];
    const currentPrice = Math.round(meta.basePrice * sellMultiplier);
    return {
      index,
      cardId,
      name: meta.name,
      icon: meta.icon,
      desc: meta.desc,
      sellPrice: Math.floor(currentPrice * 0.25),
    };
  });

  return {
    phase: game.phase,
    bankroll: game.bankroll,
    lastBet: game.lastBet,
    handsPlayed: game.handsPlayed,
    cardsUsedCount: game.cardsUsedCount,
    stage,
    minBet,
    handsUntilMilestone: game.getHandsUntilMilestone(),
    bagMaxSize: BAG_MAX_SIZE,
    bag: bagDetails,
    dealerCards: dealerVisibleCards,
    dealerHoleRevealed: game.dealerHoleRevealed,
    dealerVisibleTotal,
    hands,
    activeHandIndex: game.activeHandIndex,
    futureCard: game.futureCard,
    lastBurnedCard: game.lastBurnedCard,
    probabilityHint: game.probabilityHint,
    xrayUsedThisHand: game.xrayUsedThisHand,
    forceDealerExtraDraw: game.forceDealerExtraDraw,
    midasActive: game.midasActive,
    milestone: game.milestone,
    roundSummary: game.roundSummary,
    statusMessage: game.statusMessage,
    shuffledThisRound: game.shuffledThisRound,
    canActions: {
      hit: game.canHit(),
      stand: game.canStand(),
      double: game.canDouble(),
      split: game.canSplit(),
      continueAceCheck: game.phase === 'ace_check',
      useSurrenderCard: game.canUseSurrenderCard(),
      useSwapCard: game.canUseSurrenderCard(),
      useBurnCard: game.phase === 'player' || game.phase === 'ace_check',
      useForceDrawCard: (game.phase === 'player' || game.phase === 'ace_check') && !game.forceDealerExtraDraw,
      useMidasCard: (game.phase === 'betting' || game.phase === 'settled') && !game.midasActive,
      useFundCard: ['betting', 'settled', 'ace_check', 'player'].includes(game.phase),
      useRoyalCard: game.phase === 'player' && game.canHit() && !game.getActiveHand()?.isRoyal,
      useXrayCard: (game.phase === 'player' || game.phase === 'ace_check') && !game.dealerHoleRevealed,
      useAnySkillCard: game.phase === 'player' || game.phase === 'ace_check',
    },
  };
}

export function summarizeChallengeRoundForLog(game) {
  const outcomes = game.hands.map((h) => h.outcome || 'unknown');
  let outcome = outcomes[0] || 'unknown';
  if (outcomes.length > 1) {
    outcome = outcomes.join(',');
  }
  return {
    minBet: game.getMinBet(),
    bet: game.roundSummary?.totalBet ?? 0,
    outcome,
    netDelta: game.roundSummary?.totalNet ?? 0,
    balanceAfter: game.bankroll,
    detail: {
      stage: game.getStage(),
      dealerCards: game.dealerCards,
      hands: game.hands.map((h) => ({
        cards: h.cards,
        bet: h.bet,
        outcome: h.outcome,
        net: h.net,
      })),
    },
  };
}
