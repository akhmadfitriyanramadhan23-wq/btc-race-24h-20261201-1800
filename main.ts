// Emberline — a cbBTC/USDC 1-minute bot for the make.fun BTC 24h race.
//
// Two sleeves, one position (the harness allows a single open position):
//
//   1. Core trend sleeve: once the close sits 30 bps above its 120-bar EMA the
//      trend is confirmed and a $300 core is bought and held. It is only cut
//      when the close falls 100 bps below its entry price, so a confirmed
//      uptrend is ridden instead of churned. It can re-enter if the trend
//      confirms again after an exit.
//   2. Dip-ladder sleeve: up to four $150 rungs. Rung k opens when the close
//      dips 8*(k+1) bps below the 12-bar EMA — the deeper the dip, the more
//      rungs are in. Each rung exits at +50 bps from its fill, stops at
//      -60 bps, or ages out after 400 bars, so capital turns over even when a
//      dip keeps drifting.
//
// Everything is integer (bigint) arithmetic on the closes the harness sent:
// no clock, no environment, no randomness, so two runs on the same window
// produce byte-identical action logs. A buy never spends cash a same-reply
// sell has not yet delivered, and no new position is opened in the final
// 10 bars, where a fill would have no time to work.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_EMA_BARS = 12;
const SLOW_EMA_BARS = 120;
const CORE_NOTIONAL = 300_000_000n; // $300 in quote units (USDC has 6 decimals)
const RUNG_NOTIONAL = 150_000_000n; // $150 per ladder rung
const MAX_RUNGS = 4;
const DIP_STEP_BPS = 8n; // rung k needs a dip of 8*(k+1) bps under the fast EMA
const CORE_ENTRY_BPS = 30n; // close must beat the slow EMA by 30 bps to open the core
const CORE_EXIT_BPS = 100n; // close 100 bps under the core entry cuts it
const RUNG_TAKE_BPS = 50n; // rung exits +50 bps from its fill
const RUNG_STOP_BPS = 60n; // rung stops -60 bps from its fill
const RUNG_MAX_AGE = 400; // bars, then the rung is closed whatever the price
const MAX_SLIPPAGE_BPS = 150;
const LAST_ENTRY_SEQ = 1430; // 1440-bar window: stop opening in the final 10 bars
const BPS = 10_000n;

interface Lot {
  qty: bigint;
  entry: bigint; // fill price, at the symbol's price_scale
  fillSeq: number; // seq of the batch whose fill opened the lot
  kind: 'core' | 'rung';
}

const lots: Lot[] = [];
/** Buys sent but not yet filled, by the client_id the shim assigned. */
const pendingBuys = new Map<string, { kind: 'core' | 'rung'; seq: number }>();
/** Sells sent but not yet filled, by client_id, pointing at the lot they close. */
const pendingSells = new Map<string, Lot>();
let nextClient = 1;

let emaFast: bigint | null = null;
let emaSlow: bigint | null = null;
let coreOpen = false;

/** Integer EMA step: ema <- (2*price + (n-1)*ema) / (n+1), truncated. */
function emaStep(prev: bigint, price: bigint, bars: number): bigint {
  const n = BigInt(bars);
  return (2n * price + (n - 1n) * prev) / (n + 1n);
}

function dipUnderFastBps(close: bigint): bigint {
  if (emaFast === null || close >= emaFast) return 0n;
  return ((emaFast - close) * BPS) / emaFast;
}

function openRungs(): number {
  let n = 0;
  for (const lot of lots) if (lot.kind === 'rung') n++;
  return n;
}

function coreLot(): Lot | undefined {
  return lots.find((lot) => lot.kind === 'core');
}

await runBars({
  onBatch(state: BarsState, batch) {
    const close = state.close(SYMBOL);
    if (close === null) return [];

    // Fold this batch's fills into the book before deciding anything.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        pendingBuys.delete(fill.client_id);
        pendingSells.delete(fill.client_id);
        continue;
      }
      const buy = pendingBuys.get(fill.client_id);
      if (buy !== undefined) {
        pendingBuys.delete(fill.client_id);
        lots.push({ qty: BigInt(fill.qty), entry: BigInt(fill.price), fillSeq: fill.fill_bar, kind: buy.kind });
        if (buy.kind === 'core') coreOpen = true;
        continue;
      }
      const sold = pendingSells.get(fill.client_id);
      if (sold !== undefined) {
        pendingSells.delete(fill.client_id);
        const at = lots.indexOf(sold);
        if (at >= 0) lots.splice(at, 1);
        if (sold.kind === 'core') coreOpen = false;
      }
    }

    // Reconcile: if the harness holds quantity this book does not know about
    // (a fill this session never saw), carry it as a rung at the latest
    // close so the exit logic still closes it instead of stranding it.
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;
    let known = 0n;
    for (const lot of lots) known += lot.qty;
    if (held > known) {
      lots.push({ qty: held - known, entry: close, fillSeq: batch.seq, kind: 'rung' });
    } else if (held < known) {
      // Shrink the book from the oldest rung so it matches the harness.
      let excess = known - held;
      for (let i = lots.length - 1; i >= 0 && excess > 0n; i--) {
        const cut = lots[i].qty < excess ? lots[i].qty : excess;
        lots[i].qty -= cut;
        excess -= cut;
        if (lots[i].qty === 0n) lots.splice(i, 1);
      }
    }

    // Update the EMAs with this close (seeded on the first bar).
    emaFast = emaFast === null ? close : emaStep(emaFast, close, FAST_EMA_BARS);
    emaSlow = emaSlow === null ? close : emaStep(emaSlow, close, SLOW_EMA_BARS);

    // The final batch's orders are rejected (after_end) and the harness
    // flattens every position at the end anyway, so send nothing on it.
    if (batch.seq >= LAST_ENTRY_SEQ + 9) return [];

    if (state.warmingUp) return [];
    if (emaSlow === null || emaFast === null) return [];

    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const canOpen = batch.seq <= LAST_ENTRY_SEQ;

    // --- Exits first: rungs take profit, stop out, or age out. ---
    for (const lot of [...lots]) {
      if (lot.kind !== 'rung') continue;
      const up = close * BPS >= lot.entry * (BPS + RUNG_TAKE_BPS);
      const down = close * BPS <= lot.entry * (BPS - RUNG_STOP_BPS);
      const aged = batch.seq - lot.fillSeq >= RUNG_MAX_AGE;
      if (!up && !down && !aged) continue;
      const worth = state.value(SYMBOL, lot.qty, close);
      if (lot.qty === 0n) continue;
      // A sell below the minimum notional is refused unless it empties the
      // whole position, so only skip a dust slice that is not the position.
      if (worth < minNotional && held > lot.qty) continue;
      const id = `s${nextClient++}`;
      pendingSells.set(id, lot);
      orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies SellInput);
    }

    // --- Core exit: cut only on a real 100 bps break below its entry. ---
    const core = coreLot();
    if (core !== undefined && close * BPS < core.entry * (BPS - CORE_EXIT_BPS)) {
      const id = `s${nextClient++}`;
      pendingSells.set(id, core);
      orders.push({ side: 'sell', symbol: SYMBOL, qty: core.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies SellInput);
    }

    // --- Entries: one per batch at most, core first, then the next rung. ---
    if (canOpen) {
      const sellsPending = orders.length > 0;
      // A sell's proceeds never fund a buy of the same reply, so only buy
      // with cash actually on hand, and only one buy per reply.
      if (!sellsPending) {
        if (!coreOpen && core === undefined && state.cash >= CORE_NOTIONAL && close * BPS > emaSlow * (BPS + CORE_ENTRY_BPS)) {
          const id = `b${nextClient++}`;
          pendingBuys.set(id, { kind: 'core', seq: batch.seq });
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CORE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput);
        } else {
          const rungs = openRungs();
          const pendingRungs = [...pendingBuys.values()].filter((p) => p.kind === 'rung').length;
          if (rungs + pendingRungs < MAX_RUNGS && state.cash >= RUNG_NOTIONAL) {
            const need = DIP_STEP_BPS * BigInt(rungs + pendingRungs + 1);
            if (dipUnderFastBps(close) >= need) {
              const id = `b${nextClient++}`;
              pendingBuys.set(id, { kind: 'rung', seq: batch.seq });
              orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: RUNG_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id } satisfies BuyInput);
            }
          }
        }
      }
    }

    return orders;
  },
});
