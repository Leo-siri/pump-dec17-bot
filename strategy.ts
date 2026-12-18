// Fresh original strategy for the Pump.fun 6H Paper Sprint (Dec 17).
//
// Idea: most bonding-curve coins decay and chasing vertical momentum buys the
// top, so instead buy sharp dips in still-liquid coins once buy flow shows
// the selling is being absorbed, then scalp the bounce and leave quickly.
// A coin is bought when its curve price is down 15-50% over roughly the last
// 700 slots, buy flow dominates recent flow, several distinct buyers are
// active, and the real SOL reserve is at least 10 SOL (so the harness size
// cap of 1% of real reserve still allows a meaningful order). Positions exit
// on take-profit (+9% mark), stop-loss (-6%), a trailing give-back after a
// +5% peak, staleness, vanishing liquidity, or a hard time stop. A coin that
// has been round-tripped is never rebought.
//
// Guardrails are engineered in, not hoped for:
//  - Breadth: a pace tracker targets 24 distinct round-tripped coins (the bar
//    is 20, each buy >= 0.01 SOL). If strict signals fall behind pace, entry
//    criteria relax in two deterministic steps down to small "filler" buys on
//    the most liquid active coin available, so breadth is reached early.
//  - Drawdown: at most 5 concurrent positions (harness cap, also enforced
//    here), each <= 0.30 SOL of the 10 SOL stake, so even a total loss of
//    every open position is ~15% of capital; an equity guard additionally
//    halves size after an 8% peak-to-trough dip and stops non-filler buys
//    after 15%.
//  - Determinism: no clock, no randomness, no environment reads; candidates
//    are ordered by score then mint address, so two runs agree byte for byte.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const MIN_ROUNDTRIP_BUY = 10_000_000n; // 0.01 SOL, the guardrail minimum
const TARGET_DISTINCT = 24; // round-tripped coins to aim for (bar: 20)
const PACE_HORIZON_SLOTS = 80_000; // finish breadth well inside a 6h window
const MAX_POSITIONS = 5;
const MAX_BUY_LAMPORTS = 300_000_000n; // 0.30 SOL per position
const FILLER_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL relaxed entries
const LAST_RESORT_BUY_LAMPORTS = 13_000_000n; // 0.013 SOL, still >= 0.01
const BUY_COOLDOWN_SLOTS = 500;
const BUY_COOLDOWN_AFTER_BREADTH_SLOTS = 2_000;
const FLOW_WINDOW_SLOTS = 1_200;
const MOMENTUM_LOOKBACK_SLOTS = 700;
const HISTORY_SLOTS = 4_000;

const TAKE_PROFIT = 1.09; // mark value / cost
const STOP_LOSS = 0.94;
const TRAIL_ARM = 1.05; // peak ratio that arms the trailing exit
const TRAIL_GIVEBACK = 0.03;
const MAX_HOLD_SLOTS = 2_500;
const STALE_LOSER_SLOTS = 600;
const DEAD_SLOTS = 800; // no trades on a held mint for this long -> exit

interface PricePoint {
  slot: number;
  price: number; // lamports per raw token unit, as a float ratio
}

interface FlowPoint {
  slot: number;
  signedSol: number; // +buy / -sell, in SOL
  user: string;
}

interface MintTrack {
  prices: PricePoint[];
  flow: FlowPoint[];
  trades: number;
  lastTradeSlot: number;
}

interface PositionTrack {
  entrySlot: number;
  peakRatio: number;
}

export class SprintStrategy {
  readonly #tracks = new Map<string, MintTrack>();
  readonly #positions = new Map<string, PositionTrack>();
  readonly #boughtQuote = new Map<string, bigint>(); // cumulative filled buys per mint
  readonly #roundTripped = new Set<string>(); // distinct mints with buy>=0.01 then a sell fill
  #firstSlot: number | null = null;
  #lastBuySlot = -1_000_000;
  #peakEquity = 0;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.#firstSlot === null) this.#firstSlot = batch.slot;
    this.#ingest(state, batch);

    const orders: OrderInput[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, holding] of state.positions) {
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (this.#shouldExit(state, mint, holding.cost_lamports, holding.token_amount)) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 600,
        });
        pendingMints.add(mint);
      }
    }

    // ---- entries ----
    const openCount = state.committedPositionCount();
    const room = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) - openCount;
    const cooldown = this.#roundTripped.size >= TARGET_DISTINCT ? BUY_COOLDOWN_AFTER_BREADTH_SLOTS : BUY_COOLDOWN_SLOTS;
    if (room > 0 && batch.slot - this.#lastBuySlot >= cooldown) {
      const buy = this.#pickEntry(state, batch, pendingMints);
      if (buy !== null) {
        orders.push(buy);
        this.#lastBuySlot = batch.slot;
      }
    }
    return orders;
  }

  // ------------------------------------------------------------------ ingest

  #ingest(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const prev = this.#boughtQuote.get(fill.mint) ?? 0n;
        this.#boughtQuote.set(fill.mint, prev + BigInt(fill.quote_lamports));
        if (!this.#positions.has(fill.mint)) {
          this.#positions.set(fill.mint, { entrySlot: batch.slot, peakRatio: 1 });
        }
      } else if ((this.#boughtQuote.get(fill.mint) ?? 0n) >= MIN_ROUNDTRIP_BUY) {
        this.#roundTripped.add(fill.mint);
      }
    }
    // Drop position tracks for mints no longer held (sold / completed / flattened).
    for (const mint of [...this.#positions.keys()]) {
      if (!state.positions.has(mint)) this.#positions.delete(mint);
    }

    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      let track = this.#tracks.get(event.mint);
      if (track === undefined) {
        track = { prices: [], flow: [], trades: 0, lastTradeSlot: event.slot };
        this.#tracks.set(event.mint, track);
      }
      track.trades += 1;
      track.lastTradeSlot = event.slot;
      const vToken = Number(BigInt(event.virtual_token_reserves));
      const vQuote = Number(BigInt(event.virtual_quote_reserves));
      if (vToken > 0) {
        const last = track.prices[track.prices.length - 1];
        if (last === undefined || event.slot > last.slot + 8) {
          track.prices.push({ slot: event.slot, price: vQuote / vToken });
        } else {
          last.price = vQuote / vToken;
          last.slot = event.slot;
        }
      }
      const sol = Number(BigInt(event.sol_amount)) / 1e9;
      track.flow.push({ slot: event.slot, signedSol: event.is_buy ? sol : -sol, user: event.user });
      // Prune old history so memory stays bounded over a long window.
      const priceCutoff = batch.slot - HISTORY_SLOTS;
      while (track.prices.length > 2 && track.prices[0].slot < priceCutoff) track.prices.shift();
      const flowCutoff = batch.slot - FLOW_WINDOW_SLOTS;
      while (track.flow.length > 0 && track.flow[0].slot < flowCutoff) track.flow.shift();
    }
  }

  // ------------------------------------------------------------------- exits

  #markRatio(state: BotState, mint: string, cost: bigint, tokens: bigint): number | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || cost <= 0n || curve.virtual_token_reserves <= 0n) return null;
    const value =
      (Number(tokens) * Number(curve.virtual_quote_reserves)) /
      Number(curve.virtual_token_reserves);
    return value / Number(cost);
  }

  #shouldExit(state: BotState, mint: string, cost: bigint, tokens: bigint): boolean {
    const curve = state.curves.get(mint);
    if (curve === undefined) return false;
    const track = this.#positions.get(mint);
    const heldSlots = track === undefined ? 0 : state.slot - track.entrySlot;
    const ratio = this.#markRatio(state, mint, cost, tokens);
    if (ratio !== null && track !== undefined && ratio > track.peakRatio) {
      track.peakRatio = ratio;
    }
    if (curve.real_quote_reserves < SOL * 3n / 2n) return true; // liquidity vanishing
    const mintTrack = this.#tracks.get(mint);
    if (mintTrack !== undefined && state.slot - mintTrack.lastTradeSlot > DEAD_SLOTS) return true;
    if (heldSlots >= MAX_HOLD_SLOTS) return true;
    if (ratio === null) return false;
    if (ratio >= TAKE_PROFIT) return true;
    if (ratio <= STOP_LOSS) return true;
    if (track !== undefined && track.peakRatio >= TRAIL_ARM && ratio <= track.peakRatio - TRAIL_GIVEBACK) {
      return true;
    }
    if (heldSlots >= STALE_LOSER_SLOTS && ratio < 0.995) return true;
    return false;
  }

  // ----------------------------------------------------------------- entries

  #equity(state: BotState): number {
    let equity = Number(state.cash) / 1e9;
    for (const [mint, holding] of state.positions) {
      const ratio = this.#markRatio(state, mint, holding.cost_lamports, holding.token_amount);
      equity += (ratio ?? 1) * (Number(holding.cost_lamports) / 1e9);
    }
    if (equity > this.#peakEquity) this.#peakEquity = equity;
    return equity;
  }

  /** Distinct coins already round-tripped or currently held/pending (projected breadth). */
  #projectedDistinct(state: BotState): number {
    const mints = new Set<string>(this.#roundTripped);
    for (const mint of state.positions.keys()) mints.add(mint);
    for (const p of state.pending.values()) if (p.order.side === 'buy') mints.add(p.order.mint);
    return mints.size;
  }

  #momentum(track: MintTrack, slot: number): number | null {
    const prices = track.prices;
    if (prices.length < 2) return null;
    const now = prices[prices.length - 1].price;
    const target = slot - MOMENTUM_LOOKBACK_SLOTS;
    let base: PricePoint | null = null;
    for (const point of prices) {
      if (point.slot <= target) base = point;
      else break;
    }
    if (base === null || base.price <= 0) return null;
    return now / base.price - 1;
  }

  #flowStats(track: MintTrack): { buyShare: number; totalSol: number; buyers: number } {
    let buy = 0;
    let sell = 0;
    const buyers = new Set<string>();
    for (const point of track.flow) {
      if (point.signedSol >= 0) {
        buy += point.signedSol;
        buyers.add(point.user);
      } else {
        sell -= point.signedSol;
      }
    }
    const total = buy + sell;
    return { buyShare: total > 0 ? buy / total : 0, totalSol: total, buyers: buyers.size };
  }

  #pickEntry(state: BotState, batch: Batch, pendingMints: Set<string>): OrderInput | null {
    const equity = this.#equity(state);
    const drawdown = this.#peakEquity > 0 ? 1 - equity / this.#peakEquity : 0;
    const breadthDone = this.#roundTripped.size >= TARGET_DISTINCT;
    const elapsed = batch.slot - (this.#firstSlot ?? batch.slot);
    const requiredByNow = Math.min(
      TARGET_DISTINCT,
      Math.floor((TARGET_DISTINCT * elapsed) / PACE_HORIZON_SLOTS),
    );
    const behindPace = !breadthDone && this.#projectedDistinct(state) < requiredByNow;
    const sinceLastBuy = batch.slot - this.#lastBuySlot;

    // Relaxation ladder: 0 = strict signal only; 1 = behind pace and quiet for
    // a while; 2 = badly behind pace, take the best liquid coin at min size.
    let level = 0;
    if (behindPace && sinceLastBuy > 1_800) level = 2;
    else if (behindPace && sinceLastBuy > 600) level = 1;
    if (drawdown > 0.15 && level === 0) return null; // protect capital; fillers still allowed

    interface Candidate {
      mint: string;
      score: number;
      size: bigint;
    }
    const candidates: Candidate[] = [];
    const seen = new Set<string>();
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent' || seen.has(event.mint)) continue;
      seen.add(event.mint);
      const mint = event.mint;
      if (pendingMints.has(mint) || state.positions.has(mint)) continue;
      if (this.#roundTripped.has(mint)) continue; // never rebuy a coin already round-tripped
      const curve = state.curves.get(mint);
      const track = this.#tracks.get(mint);
      if (curve === undefined || track === undefined || curve.complete) continue;
      const reserveSol = Number(curve.real_quote_reserves) / 1e9;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_ROUNDTRIP_BUY) continue;
      const momentum = this.#momentum(track, batch.slot);
      const flow = this.#flowStats(track);

      let ok = false;
      let size = 0n;
      if (level === 0) {
        ok =
          reserveSol >= 10 &&
          reserveSol <= 60 &&
          track.trades >= 25 &&
          momentum !== null &&
          momentum >= -0.50 &&
          momentum <= -0.15 &&
          flow.buyShare >= 0.55 &&
          flow.totalSol >= 1.5 &&
          flow.buyers >= 8;
        size = cap * 95n / 100n;
        if (size > MAX_BUY_LAMPORTS) size = MAX_BUY_LAMPORTS;
        if (drawdown > 0.08) size /= 2n;
      } else if (level === 1) {
        ok =
          reserveSol >= 4 &&
          reserveSol <= 75 &&
          track.trades >= 10 &&
          (momentum === null || momentum <= 0.02) &&
          flow.buyShare >= 0.52 &&
          flow.totalSol >= 0.3;
        size = FILLER_BUY_LAMPORTS;
        if (size > cap) size = cap;
      } else {
        ok = reserveSol >= 1.5 && track.trades >= 3;
        size = LAST_RESORT_BUY_LAMPORTS;
        if (size > cap) size = cap;
      }
      if (!ok || size < MIN_ROUNDTRIP_BUY) continue;
      if (size > state.freeCashLamports() - state.txFeeLamports()) continue;
      const score =
        -(momentum ?? 0) + (flow.buyShare - 0.5) + Math.min(flow.totalSol, 5) / 25 +
        Math.min(reserveSol, 40) / 400;
      candidates.push({ mint, score, size });
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    const best = candidates[0];
    return {
      side: 'buy',
      mint: best.mint,
      quote_lamports: best.size,
      max_slippage_bps: 400,
    };
  }
}
