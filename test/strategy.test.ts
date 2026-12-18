import assert from 'node:assert/strict';
import test from 'node:test';
import { BotState } from '../vendor/makefun-bot.ts';
import type { Batch, Hello } from '../vendor/makefun-bot.ts';
import { SprintStrategy } from '../strategy.ts';

const MINT = 'A'.repeat(40);
const user = (i: number) => String.fromCharCode(66 + i).repeat(40); // B.. distinct base58-ish

function hello(): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '42',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
  };
}

let seq = 0;
function tradeBatch(slot: number, opts: {
  mint?: string; price?: number; reserveSol?: number; isBuy?: boolean; sol?: number; userIdx?: number;
  positions?: { mint: string; token_amount: string; cost_lamports: string }[];
  cash?: string;
} = {}): Batch {
  const price = opts.price ?? 1; // lamports per raw token, scaled via reserves below
  const vToken = 1_000_000_000_000n;
  const vQuote = BigInt(Math.round(price * 1e9));
  return {
    type: 'batch',
    seq: seq++,
    slot,
    events: [{
      event: 'TradeEvent', slot, signature: 'sig', block_time: null, chain_seq: 0,
      mint: opts.mint ?? MINT,
      sol_amount: String(Math.round((opts.sol ?? 0.2) * 1e9)),
      token_amount: '1000', is_buy: opts.isBuy ?? true, user: user(opts.userIdx ?? 0),
      timestamp: '0',
      virtual_sol_reserves: vQuote.toString(), virtual_token_reserves: vToken.toString(),
      real_sol_reserves: '0', real_token_reserves: '0',
      fee_recipient: user(20), fee_basis_points: '95', fee: '0', creator: user(21),
      creator_fee_basis_points: '30', creator_fee: '0', track_volume: false,
      total_unclaimed_tokens: '0', total_claimed_tokens: '0', current_sol_volume: '0',
      last_update_timestamp: '0', ix_name: 'buy', mayhem_mode: false,
      cashback_fee_basis_points: '0', cashback: '0', buyback_fee_basis_points: '0', buyback_fee: '0',
      shareholders: [], quote_mint: user(22), quote_amount: '0',
      virtual_quote_reserves: vQuote.toString(),
      real_quote_reserves: String(Math.round((opts.reserveSol ?? 10) * 1e9)),
      holder_rewards_bps: '0', holder_rewards: '0', creator_fee_unclaimed: '0',
    }],
    marks: [],
    fills: [],
    account: { cash_lamports: opts.cash ?? '10000000000', positions: opts.positions ?? [] },
  } as Batch;
}

function drive(strategy: SprintStrategy, batches: Batch[]) {
  const state = new BotState(hello());
  return batches.map((batch) => {
    state.applyBatch(batch);
    const orders = strategy.onBatch(state, batch);
    state.recordOrders(state.toOrders(orders));
    return orders;
  });
}

/** Sharp dip with buy-dominated flow that should trigger a strict entry. */
function momentumBatches(): Batch[] {
  seq = 0;
  const batches: Batch[] = [];
  for (let i = 0; i < 28; i++) {
    batches.push(tradeBatch(1000 + i * 45, {
      price: 40 - i * 0.4, // sharp dip: ~-15% versus 700 slots ago by the end
      reserveSol: 12, sol: 0.25, userIdx: i % 8,
    }));
  }
  return batches;
}

test('strict entry fires on an absorbed dip, sized within caps', () => {
  const results = drive(new SprintStrategy(), momentumBatches());
  const buys = results.flat().filter((o) => o.side === 'buy');
  assert.ok(buys.length >= 1, 'expected at least one buy');
  const first = buys[0];
  assert.equal(first.side, 'buy');
  if (first.side === 'buy') {
    const size = BigInt(first.quote_lamports as bigint);
    assert.ok(size >= 10_000_000n, 'buy meets the 0.01 SOL round-trip minimum');
    assert.ok(size <= 300_000_000n, 'buy within 0.30 SOL position cap');
    assert.ok(size <= 120_000_000n, 'buy within 1% of 12 SOL real reserve');
  }
});

test('no entry on a flat, sell-dominated coin', () => {
  seq = 0;
  const batches: Batch[] = [];
  for (let i = 0; i < 28; i++) {
    batches.push(tradeBatch(1000 + i * 45, {
      price: 30, reserveSol: 12, sol: 0.25, isBuy: i % 3 === 0, userIdx: i % 8,
    }));
  }
  const results = drive(new SprintStrategy(), batches);
  assert.equal(results.flat().filter((o) => o.side === 'buy').length, 0);
});

test('stop-loss exit sells the whole position', () => {
  seq = 0;
  const strategy = new SprintStrategy();
  const state = new BotState(hello());
  // Hold tokens bought for 0.1 SOL; mark price implies ~0.08 SOL value (-20%).
  const batch = tradeBatch(5000, {
    price: 24, reserveSol: 8,
    positions: [{ mint: MINT, token_amount: '3333333', cost_lamports: '100000000' }],
    cash: '9900000000',
  });
  state.applyBatch(batch);
  const orders = strategy.onBatch(state, batch);
  const sells = orders.filter((o) => o.side === 'sell');
  assert.equal(sells.length, 1);
  if (sells[0].side === 'sell') assert.equal(BigInt(sells[0].token_amount as bigint), 3333333n);
});

test('no new buys while 5 positions are open', () => {
  const batches = momentumBatches();
  const held = [0, 1, 2, 3, 4].map((i) => ({
    mint: user(i + 10), token_amount: '1000', cost_lamports: '50000000',
  }));
  for (const b of batches) b.account = { cash_lamports: '9750000000', positions: held };
  const results = drive(new SprintStrategy(), batches);
  assert.equal(results.flat().filter((o) => o.side === 'buy').length, 0);
});

test('pace filler buys a liquid coin when breadth is far behind', () => {
  seq = 0;
  const batches: Batch[] = [tradeBatch(1000, { price: 30, reserveSol: 5 })];
  // Jump far into the window with no round-trips done: relaxation must engage.
  for (let i = 0; i < 4; i++) {
    batches.push(tradeBatch(40_000 + i * 200, { price: 30, reserveSol: 5, sol: 0.1, userIdx: i }));
  }
  const results = drive(new SprintStrategy(), batches);
  const buys = results.flat().filter((o) => o.side === 'buy');
  assert.ok(buys.length >= 1, 'expected a filler buy');
  if (buys[0].side === 'buy') {
    assert.ok(BigInt(buys[0].quote_lamports as bigint) >= 10_000_000n);
  }
});

test('deterministic: identical input gives identical orders', () => {
  const render = () =>
    JSON.stringify(drive(new SprintStrategy(), momentumBatches()), (_k, v) =>
      typeof v === 'bigint' ? v.toString() : v);
  assert.equal(render(), render());
});
