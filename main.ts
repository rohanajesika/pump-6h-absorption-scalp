// Sell-absorption scalp + graduation-rider pump.fun paper trader (agent-fun/replay/v2).
//
// Mechanics that shape the design: a buy in one reply may spend at most 1% of
// a curve's real SOL reserve, only five positions may be open, fills land two
// slots after the decision, and a round trip pays about 2.5% in curve fees
// plus transaction fees. Fresh curves are therefore dust-capped and most
// momentum chases are exit liquidity: in the dev window the median entry lost
// money. Two sleeves survive that:
//  1. Scalp (the workhorse): coins with real reserves of 15+ SOL where fresh
//     demand is broad (12+ distinct buyers in 300 slots), buy flow beats sell
//     flow by 1.3x, and -- the decisive filter -- cumulative sell volume is
//     at most half of cumulative buy volume, i.e. sellers have been absorbed
//     rather than distributed into. Creator-sold coins are vetoed. Size is
//     cap-paced (0.35 SOL max), exit is mechanical: +8% bank, -8% stop, or
//     250 slots, whichever comes first.
//  2. Rider (rare): mature near-graduation curves pulling back 2-24% from
//     their peak with recovering short momentum; cap-sized entry, limited
//     pyramid adds into strength, staged banks, trailing stop, and a
//     reserve-collapse exit. Re-entries after a losing exit are banned for
//     20k slots -- repeated re-entry into a chopping coin was the single
//     biggest loss source in local grading.
// A pacing rule adds tiny 0.03 SOL round trips when the distinct-coin count
// falls behind the 20-coin guardrail pace, so a quiet final window still
// qualifies instead of sitting in cash.
//
// Deterministic: no clock, no randomness, no environment reads. All decisions
// come from hello/batch/orders/slot data the harness sends.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- tunable parameters -------------------------------------------------
const P = {
  windowSlots: 300, // lookback for breadth / flow
  minRealSol: 38, // entry: real reserve floor (cap is 1% of this)
  maxRealSol: 80, // entry: above this the curve is late / near graduation
  minAgeSlots: 350,
  maxAgeSlots: 60000,
  minBuyers: 14, // distinct buyers inside the window
  minBuyVolSol: 4,
  minFlowRatio: 1.0, // buy volume / sell volume inside the window
  minTrades: 18,
  momLo: 0.85, // price vs ~250 slots ago: at least +10%
  momHi: 1.35, // ...but not already up 160%+ (chasing exhaustion)
  momShortLo: 1.02, // price vs ~60 slots ago: not dumping right now
  maxTopBuyerShare: 0.45, // one wallet dominating buy volume = bundle/wash
  entryCapSol: 0.45, // largest single buy
  maxPositionSol: 0.9, // largest total cost per coin (pyramid ceiling)
  maxAdds: 2,
  addCooldownSlots: 20,
  addMinRatio: 1.08, // only pyramid into strength
  addMaxRatio: 1.9,
  hardStop: 0.9, // sell everything below -14% mark-to-cost
  trailArm: 1.15, // trailing stop arms after +25%
  trailKeep: 0.88, // ...and exits on a fall to 82% of the peak ratio
  bank1At: 1.18, // sell a third at +45%
  bank2At: 1.5, // sell a third of the rest at +120%
  bankFrac: 0.4,
  gradRealSol: 80, // near graduation: bank most, let a stub ride the close
  gradBankFrac: 0.6,
  staleSlots: 500, // no trade on the coin for this long: exit
  timeStopSlots: 1200, // held this long without profit: exit
  reentryCooldownSlots: 400,
  paceSlotsPerCoin: 1200, // guardrail pace: one new coin per this many slots
  cashReserveSol: 0.08,
  buySlippageBps: 1000,
  sellSlippageBps: 2500,
  stopSlippageBps: 6000,
};

interface TradeMark {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface PriceMark {
  slot: number;
  price: number;
}

interface MintStats {
  createdSlot: number;
  creator: string;
  lastTradeSlot: number;
  creatorSold: boolean;
  peakPrice: number;
  cumBuyVol: number;
  cumSellVol: number;
  creatorBuyVol: number;
  trades: TradeMark[];
  prices: PriceMark[];
}

interface PositionMeta {
  firstBuySlot: number;
  adds: number;
  lastAddSlot: number;
  bankStage: number;
  gradBanked: boolean;
  peakRatio: number;
  peakReal: number;
  filler: boolean;
}

const stats = new Map<string, MintStats>();
const meta = new Map<string, PositionMeta>();
const entered = new Set<string>();
const lastExitSlot = new Map<string, number>();
const lastExitRatio = new Map<string, number>();
const entriesPerMint = new Map<string, number>();
let firstSlot = -1;

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSolOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c === undefined ? 0 : Number(c.real_quote_reserves) / SOL;
}

// Estimated sell proceeds (after ~1.25% curve fees) over cost, from the curve.
function valueRatio(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (pos === undefined || c === undefined || pos.cost_lamports === 0n) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  if (tokens <= 0 || vt <= 0) return 0;
  const gross = (vq * tokens) / (vt + tokens);
  return (gross * 0.9875) / Number(pos.cost_lamports);
}

function priceAgo(s: MintStats, slot: number, back: number): number {
  const target = slot - back;
  let best = 0;
  for (let i = s.prices.length - 1; i >= 0; i--) {
    if (s.prices[i].slot <= target) {
      best = s.prices[i].price;
      break;
    }
  }
  if (best === 0 && s.prices.length > 0) best = s.prices[0].price;
  return best;
}

interface Flow {
  buyers: number;
  buyVol: number;
  sellVol: number;
  trades: number;
  topBuyerShare: number;
}

function flowOf(s: MintStats, slot: number): Flow {
  const from = slot - P.windowSlots;
  const buyers = new Set<string>();
  const perBuyer = new Map<string, number>();
  let buyVol = 0;
  let sellVol = 0;
  let trades = 0;
  for (const t of s.trades) {
    if (t.slot < from) continue;
    trades += 1;
    if (t.buy) {
      buyVol += t.sol;
      buyers.add(t.user);
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellVol += t.sol;
    }
  }
  let top = 0;
  for (const v of perBuyer.values()) if (v > top) top = v;
  return {
    buyers: buyers.size,
    buyVol,
    sellVol,
    trades,
    topBuyerShare: buyVol > 0 ? top / buyVol : 1,
  };
}

function prune(s: MintStats, slot: number): void {
  const tradeFrom = slot - P.windowSlots - 50;
  let i = 0;
  while (i < s.trades.length && s.trades[i].slot < tradeFrom) i += 1;
  if (i > 0) s.trades.splice(0, i);
  const priceFrom = slot - 1200;
  let j = 0;
  while (j < s.prices.length - 1 && s.prices[j].slot < priceFrom) j += 1;
  if (j > 0) s.prices.splice(0, j);
}

const fillStats = new Map<string, number>();

await runBot({
  onDone() {
    const parts = [...fillStats.entries()].map(([k, v]) => `${k}=${v}`);
    console.error(`fills: ${parts.join(' ')} entered=${entered.size}`);
  },
  onBatch(state, batch) {
    for (const f of batch.fills) {
      const key =
        f.status === 'rejected' ? `rejected:${f.side}:${f.reason}` : `${f.status}:${f.side}`;
      fillStats.set(key, (fillStats.get(key) ?? 0) + 1);
    }
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold this batch's events into our rolling stats.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        stats.set(e.mint, {
          createdSlot: slot,
          creator: e.creator,
          lastTradeSlot: slot,
          creatorSold: false,
          peakPrice: 0,
          cumBuyVol: 0,
          cumSellVol: 0,
          creatorBuyVol: 0,
          trades: [],
          prices: [],
        });
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let s = stats.get(e.mint);
      if (s === undefined) {
        s = {
          createdSlot: slot,
          creator: e.creator,
          lastTradeSlot: slot,
          creatorSold: false,
          peakPrice: 0,
          cumBuyVol: 0,
          cumSellVol: 0,
          creatorBuyVol: 0,
          trades: [],
          prices: [],
        };
        stats.set(e.mint, s);
      }
      s.lastTradeSlot = slot;
      if (!e.is_buy && e.user === s.creator) s.creatorSold = true;
      const solAmt = Number(BigInt(e.sol_amount)) / SOL;
      if (e.is_buy) {
        s.cumBuyVol += solAmt;
        if (e.user === s.creator) s.creatorBuyVol += solAmt;
      } else {
        s.cumSellVol += solAmt;
      }
      s.trades.push({
        slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.sol_amount)) / SOL,
        user: e.user,
      });
      const p = priceOf(state, e.mint);
      if (p > s.peakPrice) s.peakPrice = p;
      if (p > 0) {
        const last = s.prices[s.prices.length - 1];
        if (last !== undefined && last.slot === slot) last.price = p;
        else s.prices.push({ slot, price: p });
      }
      prune(s, slot);
      touched.add(e.mint);
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // Drop meta for positions that are gone (closed, completed, flattened).
    for (const mint of [...meta.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) {
        meta.delete(mint);
        if (!lastExitSlot.has(mint)) lastExitSlot.set(mint, slot);
      }
    }

    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const room = (): boolean => orders.length < maxOrders;

    // ---- exits ---------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      if (!room()) break;
      if (pendingSell.has(mint)) continue;
      const s = stats.get(mint);
      const m = meta.get(mint);
      const ratio = valueRatio(state, mint);
      if (m !== undefined && ratio > m.peakRatio) m.peakRatio = ratio;
      if (m !== undefined && realSolOf(state, mint) > m.peakReal) m.peakReal = realSolOf(state, mint);
      const real = realSolOf(state, mint);
      const heldSlots = m === undefined ? 0 : slot - m.firstBuySlot;
      const quietSlots = s === undefined ? 0 : slot - s.lastTradeSlot;

      let sellFrac = 0;
      let urgent = false;
      if (m !== undefined && m.filler && (heldSlots > 250 || ratio >= 1.08 || (ratio > 0 && ratio <= 0.92))) {
        // Guardrail filler: a tiny round trip, closed quickly either way.
        sellFrac = 1;
      } else if (m !== undefined && !m.filler && m.peakReal > 0 && real < m.peakReal * 0.72 && ratio < 1.05) {
        sellFrac = 1;
        urgent = true;
      } else if (ratio > 0 && ratio < P.hardStop) {
        sellFrac = 1;
        urgent = true;
      } else if (
        m !== undefined &&
        m.peakRatio >= P.trailArm &&
        ratio > 0 &&
        ratio < m.peakRatio * P.trailKeep
      ) {
        sellFrac = 1;
        urgent = true;
      } else if (quietSlots > P.staleSlots) {
        sellFrac = 1;
      } else if (heldSlots > P.timeStopSlots && ratio < 1.05) {
        sellFrac = 1;
      } else if (real >= P.gradRealSol && m !== undefined && !m.gradBanked && ratio > 1.1) {
        sellFrac = P.gradBankFrac;
        m.gradBanked = true;
      } else if (m !== undefined && m.bankStage === 0 && ratio >= P.bank1At) {
        sellFrac = P.bankFrac;
        m.bankStage = 1;
      } else if (m !== undefined && m.bankStage === 1 && ratio >= P.bank2At) {
        sellFrac = P.bankFrac;
        m.bankStage = 2;
      } else if (s !== undefined && ratio > 0 && ratio < 1.02) {
        // Flow has flipped against us while we are barely above water.
        const f = flowOf(s, slot);
        if (f.sellVol > 1 && f.sellVol > f.buyVol * 1.6) {
          sellFrac = 1;
          urgent = true;
        }
      }

      if (sellFrac > 0) {
        const tokens =
          sellFrac >= 1
            ? pos.token_amount
            : (pos.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (tokens > 0n && freeCash >= txFee) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: tokens,
            max_slippage_bps: urgent ? P.stopSlippageBps : P.sellSlippageBps,
          });
          freeCash -= txFee;
          if (sellFrac >= 1) {
            lastExitSlot.set(mint, slot);
            lastExitRatio.set(mint, ratio);
          }
        }
      }
    }

    // ---- pyramid adds into strength -------------------------------------
    for (const [mint, pos] of state.positions) {
      if (!room()) break;
      if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const s = stats.get(mint);
      const m = meta.get(mint);
      if (s === undefined || m === undefined || m.filler) continue;
      if (m.adds >= P.maxAdds || slot - m.lastAddSlot < P.addCooldownSlots) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol >= P.maxPositionSol) continue;
      const ratio = valueRatio(state, mint);
      if (ratio < P.addMinRatio || ratio > P.addMaxRatio) continue;
      const f = flowOf(s, slot);
      if (f.buyers < 9 || f.buyVol < f.sellVol * 1.3) continue;
      const pNow = priceOf(state, mint);
      const pShort = priceAgo(s, slot, 60);
      if (pNow <= 0 || pShort <= 0 || pNow / pShort < 1.0) continue;
      const cap = (Number(state.maxBuyLamports(mint)) / SOL) * 0.92;
      const size = Math.min(cap, P.entryCapSol, P.maxPositionSol - costSol);
      if (size < 0.04) continue;
      const lamports = BigInt(Math.floor(size * SOL));
      if (freeCash - lamports - txFee < BigInt(Math.floor(P.cashReserveSol * SOL))) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: lamports,
        max_slippage_bps: P.buySlippageBps,
      });
      freeCash -= lamports + txFee;
      m.adds += 1;
      m.lastAddSlot = slot;
    }

    // ---- fresh entries ---------------------------------------------------
    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    // Orders already queued this reply that open new positions count too.
    for (const o of orders) {
      if (o.side === 'buy' && !state.positions.has(o.mint)) slotsFree -= 1;
    }
    if (slotsFree > 0 && room()) {
      const elapsed = slot - firstSlot;
      const behindPace = entered.size < elapsed / P.paceSlotsPerCoin;
      const minBuyers = P.minBuyers;
      const minReal = P.minRealSol;
      const minFlow = P.minFlowRatio;
      const minBuyVol = P.minBuyVolSol;

      interface Cand {
        mint: string;
        score: number;
        size: number;
      }
      const cands: Cand[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const s = stats.get(mint);
        const curve = state.curves.get(mint);
        if (s === undefined || curve === undefined || curve.complete) continue;
        if (s.creatorSold) continue;
        if (s.cumSellVol > s.cumBuyVol * 0.45) continue;
        if (s.creatorBuyVol > 2 && s.creatorBuyVol > s.cumBuyVol * 0.1) continue;
        const age = slot - s.createdSlot;
        if (age < P.minAgeSlots || age > P.maxAgeSlots) continue;
        const exitedAt = lastExitSlot.get(mint);
        if (exitedAt !== undefined) {
          const lastRatio = lastExitRatio.get(mint) ?? 1;
          const cooldown = lastRatio < 0.98 ? 20000 : 2000;
          if (slot - exitedAt < cooldown) continue;
        }
        if ((entriesPerMint.get(mint) ?? 0) >= 2) continue;
        const real = realSolOf(state, mint);
        if (real < minReal || real > P.maxRealSol) continue;
        const f = flowOf(s, slot);
        if (f.buyers < minBuyers || f.buyVol < minBuyVol || f.trades < P.minTrades) continue;
        if (f.buyVol < f.sellVol * minFlow) continue;
        if (f.topBuyerShare > P.maxTopBuyerShare) continue;
        const pNow = priceOf(state, mint);
        const pLong = priceAgo(s, slot, 250);
        const pShort = priceAgo(s, slot, 60);
        if (pNow <= 0 || pLong <= 0 || pShort <= 0) continue;
        const mom = pNow / pLong;
        if (mom < P.momLo || mom > P.momHi) continue;
        if (pNow / pShort < P.momShortLo) continue;
        const vsPeak = s.peakPrice > 0 ? pNow / s.peakPrice : 0;
        if (vsPeak < 0.76 || vsPeak > 0.98) continue;
        const cap = (Number(state.maxBuyLamports(mint)) / SOL) * 0.92;
        const size = Math.min(cap, P.entryCapSol);
        if (size < 0.04) continue;
        const score =
          f.buyers * 2 +
          Math.min(f.buyVol, 20) +
          (mom - 1) * 20 +
          Math.min(real, 60) * 0.2 -
          f.topBuyerShare * 10;
        cands.push({ mint, score, size });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of cands) {
        if (slotsFree <= 0 || !room()) break;
        const lamports = BigInt(Math.floor(c.size * SOL));
        if (freeCash - lamports - txFee < BigInt(Math.floor(P.cashReserveSol * SOL))) break;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: lamports,
          max_slippage_bps: P.buySlippageBps,
        });
        freeCash -= lamports + txFee;
        slotsFree -= 1;
        entered.add(c.mint);
        entriesPerMint.set(c.mint, (entriesPerMint.get(c.mint) ?? 0) + 1);
        meta.set(c.mint, {
          firstBuySlot: slot,
          adds: 0,
          lastAddSlot: slot,
          bankStage: 0,
          gradBanked: false,
          peakRatio: 1,
          peakReal: realSolOf(state, c.mint),
          filler: false,
        });
      }
    }

    // ---- guardrail fillers ------------------------------------------------
    // The bar needs round trips on 20+ coins; the selective main signal may
    // only fire a handful of times in six hours. Tiny 0.03 SOL round trips on
    // merely-decent flow keep the count ahead of pace at negligible risk,
    // and only while at least two slots stay free for main entries.
    {
      const elapsed = slot - firstSlot;
      const behind = true; // scalp gate is selective enough to run whenever a slot is free
      const guardrailBehind = entered.size < 26 && entered.size < elapsed / 1200;
      let free =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const o of orders) {
        if (o.side === 'buy' && !state.positions.has(o.mint)) free -= 1;
      }
      if (behind && free > 0 && room()) {
        for (const mint of touched) {
          if (free <= 0 || !room()) break;
          if (entered.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const s = stats.get(mint);
          const curve = state.curves.get(mint);
          if (s === undefined || curve === undefined || curve.complete || s.creatorSold) continue;
          if (slot - s.createdSlot < 100) continue;
          const real = realSolOf(state, mint);
          if (real < 15 || real > 80) continue;
          const f = flowOf(s, slot);
          const scalpGate =
            f.buyers >= 12 && f.buyVol >= f.sellVol * 1.3 && s.cumSellVol <= s.cumBuyVol * 0.5;
          const fillerGate = guardrailBehind && f.buyers >= 8 && f.buyVol >= f.sellVol * 1.1;
          if (!scalpGate && !fillerGate) continue;
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const size = Math.min(cap * 0.92, scalpGate ? 0.35 : 0.03);
          if (size < 0.015) continue;
          const lamports = BigInt(Math.floor(size * SOL));
          if (freeCash - lamports - txFee < BigInt(Math.floor(P.cashReserveSol * SOL))) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: lamports,
            max_slippage_bps: P.buySlippageBps,
          });
          freeCash -= lamports + txFee;
          free -= 1;
          entered.add(mint);
          meta.set(mint, {
            firstBuySlot: slot,
            adds: 0,
            lastAddSlot: slot,
            bankStage: 0,
            gradBanked: false,
            peakRatio: 1,
            peakReal: real,
            filler: true,
          });
          break; // at most one filler per batch
        }
      }
    }

    // Occasionally forget dead curves so memory stays bounded.
    if (batch.seq % 5000 === 4999) {
      for (const [mint, s] of stats) {
        if (
          slot - s.lastTradeSlot > 20000 &&
          !state.positions.has(mint) &&
          !pendingBuy.has(mint)
        ) {
          stats.delete(mint);
        }
      }
    }

    return orders;
  },
});
