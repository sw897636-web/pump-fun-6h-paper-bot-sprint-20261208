// Flow-confirmed launch sniper for the pump.fun 6H paper bot sprint
// (agent-fun/replay/v2).
//
// What I learned from the dev window before writing this: every coin's first
// burst is mostly over by the time a fill lands two slots after a decision,
// so chasing jumps loses. The only launch pattern that held up in offline
// sweeps is a narrow one — buy a fresh coin only when real money is still
// flowing in behind the launch, and get out on fixed, wide exits:
//
//   * A coin is watched from its CreateEvent. It may be bought once, and only
//     while it is at most 30 slots old.
//   * The rug filter: the creator must not have sold, the creator's own buys
//     in the create slot must total at most 2.5 SOL, and at most 3 distinct
//     other wallets may have bought before entry (a launch swarmed by many
//     wallets is a dump waiting to happen).
//   * The flow filter: at least 2 trades and at least 2 distinct buyers so
//     far, net buying of at least 0.5 SOL over the last 10 slots, and at
//     least 2 distinct buyers in that window. A launch nobody is still
//     buying is skipped.
//   * Size: 0.05 SOL per coin, capped by the harness's 1%-of-real-reserve
//     limit, and only when the curve already holds at least 1 SOL of real
//     reserve, so the cap lets a meaningful order through. The looser
//     entry bar is deliberate: the final window is 6 hours against the
//     dev window's 24, so the bot must trade roughly four times as many
//     coins per hour to stay safely above the 20-coin minimum bar there.
//   * Buys go out with tight 300 bps slippage: when the price jumps against
//     us in the two-slot latency the order is refused instead of filled at
//     the top, which the sweeps showed is worth more than the fills it costs.
//   * Exits sell the whole position on the first of: -25% under cost, the
//     creator selling while we hold, or 60 slots held. There is no fixed
//     take-profit: once a position is up 30% over cost it becomes a runner
//     and is sold only if it falls back to cost, drops 50% below its peak
//     value, the creator sells, or 9000 slots pass. Every exit goes out
//     wide open, because getting out matters more than the price; the
//     payoff only pays above 0 SOL, so the right tail (a launch that runs
//     to completion) is worth more than a capped +30%.
//   * No adds, no partial sales, no re-entry: one shot per coin, then done.
//
// Everything is a pure function of the batches the harness sends: no clock,
// no randomness, no network, no environment reads. Maps are iterated in
// insertion order, which the batch stream fixes, so two runs of the same
// input produce byte-identical action logs.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- tunables (chosen from offline sweeps on the dev window) ----
const MAX_AGE_SLOTS = 30; // oldest age, in slots since create, for a first buy
const STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL per coin
const MIN_BUY_LAMPORTS = 5_000_000n; // 0.005 SOL: smaller is not worth the tx fee
const MIN_REAL_SOL_LAMPORTS = 1_000_000_000n; // 1 SOL of real reserve before entry
const MAX_REAL_SOL_LAMPORTS = 85_000_000_000n; // 85 SOL: past that the curve completes
const MAX_DEV_BUY_LAMPORTS = 2_500_000_000n; // 2.5 SOL: creator's own buys in the create slot
const MIN_TRADES = 2; // trades seen before entry
const MIN_BUYERS = 2; // distinct non-creator buyers before entry
const MAX_BUYERS = 3; // distinct non-creator buyers before entry, at most
const FLOW_WINDOW_SLOTS = 10; // recent-flow window, in slots
const MIN_FLOW_LAMPORTS = 500_000_000n; // 0.5 SOL net buying over the flow window
const MIN_RECENT_BUYERS = 2; // distinct buyers in the flow window
const BUY_SLIPPAGE_BPS = 300; // tight: refuse a buy whose fill price jumped
const EXIT_SLIPPAGE_BPS = 10_000; // wide open for every exit
const ARM_BPS = 3000; // +30% over cost turns a position into a runner
const TRAIL_BPS = 5000; // runner: sell when value falls 50% below its peak
const FLOOR_BPS = 0; // runner: sell when value falls back to cost
const RUNNER_MAX_HOLD_SLOTS = 9000; // runner: give up after this many slots held
const STOP_LOSS_BPS = 2500; // sell at -25% under cost
const MAX_HOLD_SLOTS = 60; // not yet a runner: give up after this many slots held
const BPS = 10_000n;
const FEE_BPS = 125n; // protocol 95 bps + creator 30 bps on every curve trade

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  trades: number;
  buyers: Set<Pubkey>;
  devSold: boolean;
  recent: Tick[];
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  armed: boolean; // reached +ARM_BPS over cost at least once
  peak: bigint; // highest exit value seen since armed
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const selling = new Set<Pubkey>();

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Net lamports bought minus sold, and distinct buyers, over the flow window. */
function flow(coin: Coin, slot: number): { net: bigint; buyers: number } {
  const from = slot - FLOW_WINDOW_SLOTS;
  let drop = 0;
  while (drop < coin.recent.length && coin.recent[drop]!.slot <= from) drop++;
  if (drop > 0) coin.recent.splice(0, drop);
  let net = 0n;
  const buyers = new Set<Pubkey>();
  for (const tick of coin.recent) {
    if (tick.buy) {
      net += tick.sol;
      if (tick.user !== coin.creator) buyers.add(tick.user);
    } else {
      net -= tick.sol;
    }
  }
  return { net, buyers: buyers.size };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();

    // Fold this batch's events into the coin book, in chain order.
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        coins.set(event.mint, {
          mint: event.mint,
          createSlot: event.slot,
          creator: event.creator,
          devBuy: 0n,
          trades: 0,
          buyers: new Set(),
          devSold: false,
          recent: [],
          done: false,
          complete: false,
        });
      } else if (event.event === 'TradeEvent') {
        const coin = coins.get(event.mint);
        if (coin === undefined) continue;
        const sol = BigInt(event.sol_amount);
        coin.trades += 1;
        coin.recent.push({ slot: event.slot, buy: event.is_buy, sol, user: event.user });
        if (event.is_buy) {
          if (event.user === coin.creator && event.slot === coin.createSlot) coin.devBuy += sol;
          else if (event.user !== coin.creator) coin.buyers.add(event.user);
        } else if (event.user === coin.creator) {
          coin.devSold = true;
        }
      } else {
        const coin = coins.get(event.mint);
        if (coin !== undefined) {
          coin.complete = true;
          coin.done = true;
        }
      }
    }

    // Fold this batch's fills into the held book.
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_')) {
        held.delete(fill.mint);
        selling.delete(fill.mint);
        continue;
      }
      if (fill.status === 'filled') {
        const entry = held.get(fill.mint);
        if (fill.side === 'buy' && entry === undefined) {
          held.set(fill.mint, { openedSlot: fill.slot, txPaid: BigInt(fill.tx_fee_lamports), armed: false, peak: 0n });
        } else if (entry !== undefined) {
          entry.txPaid += BigInt(fill.tx_fee_lamports);
        }
      }
    }
    for (const mint of [...selling]) {
      let pending = false;
      for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') pending = true;
      if (!pending) selling.delete(mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint)) {
        let pendingBuy = false;
        for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') pendingBuy = true;
        if (!pendingBuy) held.delete(mint);
      }
    }

    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const mark of batch.marks) {
      marks.set(mark.mint, { vq: BigInt(mark.virtual_quote_reserves), vt: BigInt(mark.virtual_token_reserves) });
    }

    // 1. Exits first: stop loss / time out before arming, runner trail / floor after, creator sell always.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint)) continue;
      const coin = coins.get(mint);
      let entry = held.get(mint);
      if (entry === undefined) {
        entry = { openedSlot: slot, txPaid: tx, armed: false, peak: 0n };
        held.set(mint, entry);
      }
      let reserves = marks.get(mint);
      if (reserves === undefined) {
        const curve = state.curves.get(mint);
        if (curve === undefined) continue;
        reserves = { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
      }
      const value = sellValue(pos.token_amount, reserves.vq, reserves.vt) - tx;
      const basis = pos.cost_lamports + entry.txPaid;
      const heldFor = slot - entry.openedSlot;
      let exit = false;
      if (basis > 0n && !entry.armed && value * BPS >= basis * (BPS + BigInt(ARM_BPS))) {
        entry.armed = true;
        entry.peak = value;
      }
      if (entry.armed) {
        if (value > entry.peak) entry.peak = value;
        if (value * BPS <= entry.peak * (BPS - BigInt(TRAIL_BPS))) exit = true;
        else if (value * BPS <= basis * (BPS + BigInt(FLOOR_BPS))) exit = true;
        else if (heldFor >= RUNNER_MAX_HOLD_SLOTS) exit = true;
      } else {
        if (basis > 0n && value * BPS <= basis * (BPS - BigInt(STOP_LOSS_BPS))) exit = true;
        else if (heldFor >= MAX_HOLD_SLOTS) exit = true;
      }
      if (!exit && coin !== undefined && coin.devSold) exit = true;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: EXIT_SLIPPAGE_BPS });
      selling.add(mint);
      if (coin !== undefined) coin.done = true;
    }

    // 2. Entries: fresh coins whose launch still has buying behind it.
    let free = state.freeCashLamports();
    let open = state.committedPositionCount();
    for (const coin of coins.values()) {
      if (orders.length >= cap) break;
      if (coin.done || coin.complete) continue;
      const age = slot - coin.createSlot;
      if (age < 0 || age > MAX_AGE_SLOTS) {
        if (age > MAX_AGE_SLOTS) coin.done = true;
        continue;
      }
      if (open >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(coin.mint) || held.has(coin.mint)) continue;
      let pendingBuy = false;
      for (const p of state.pending.values()) if (p.order.mint === coin.mint && p.order.side === 'buy') pendingBuy = true;
      if (pendingBuy) continue;
      const curve = state.curves.get(coin.mint);
      if (curve === undefined || curve.complete) continue;
      if (coin.devSold) {
        coin.done = true;
        continue;
      }
      if (coin.devBuy > MAX_DEV_BUY_LAMPORTS) continue;
      if (coin.trades < MIN_TRADES || coin.buyers.size < MIN_BUYERS || coin.buyers.size > MAX_BUYERS) continue;
      const rq = curve.real_quote_reserves;
      if (rq < MIN_REAL_SOL_LAMPORTS || rq > MAX_REAL_SOL_LAMPORTS) continue;
      const recent = flow(coin, slot);
      if (recent.net < MIN_FLOW_LAMPORTS || recent.buyers < MIN_RECENT_BUYERS) continue;
      const maxBuy = state.maxBuyLamports(coin.mint);
      const amount = STAKE_LAMPORTS < maxBuy ? STAKE_LAMPORTS : maxBuy;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: coin.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      open += 1;
    }
    return orders;
  },
});
