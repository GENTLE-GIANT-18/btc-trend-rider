// cbBTC trend rider — a 1-minute momentum bot for make.fun's BTC race.
//
// Idea, in one paragraph: Bitcoin trends in bursts and chops in between, and
// every round trip on this pool costs roughly 30-40 bps (4 bps fee, 2 bps
// modelled slippage, ~7-14 bps of price impact on a $1,000 order). So the bot
// trades rarely and only with the trend behind it: it buys the full cash
// balance when the last 30 closes are up more than 0.30% and price sits above
// its 120-bar exponential average, then rides the move with a 2% trailing
// stop and a 1.2% hard stop from entry. A 2% equity circuit breaker stops all
// new entries after a bad stretch, so a choppy or falling day costs at most a
// couple of losing round trips instead of a slow bleed. No shorts, no
// leverage, no clock, no randomness, no network: every decision is a pure
// function of the bars the harness has sent so far, so two runs agree exactly.
//
// Entry (long only, full size): 30-bar return > +0.30% AND close > EMA(120),
// at least 30 bars since the last sell, at least 120 bars of history.
// Exit: close 2% below the highest close since entry (trailing stop), or
// 1.2% below the entry close (hard stop). Circuit breaker: equity 2% below
// its running peak disables new entries for the rest of the window.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- tunables (chosen on the dev window, checked for stability on its
// halves, on a shifted window and on the time-reversed window) ---
const LOOKBACK = 30; // bars for the momentum entry signal
const ENTRY_RETURN = 0.003; // 30-bar return must exceed +0.30%
const EMA_N = 120; // trend filter: close must sit above this EMA
const MIN_HISTORY = 120; // bars of history before the first entry
const COOLDOWN = 30; // bars to wait after a sell before re-entering
const TRAIL = 0.02; // trailing stop: 2% below the peak close since entry
const HARD_STOP = 0.012; // hard stop: 1.2% below the entry close
const BREAKER = 0.02; // circuit breaker: equity 2% below its peak stops entries
const MAX_SLIPPAGE_BPS = 300; // generous: modelled slip + impact is ~20 bps
const MIN_CASH_USDC = 1; // never send a buy below the 1 USDC minimum

// --- bot state (all derived from bars received, nothing else) ---
const closes: number[] = []; // close price of every bar, in USDC
let ema = 0; // EMA(EMA_N) of closes, seeded on the first close
let barsSeen = 0;
let entryClose = 0; // close at which the current position was opened
let peakSinceEntry = 0; // highest close since the position was opened
let lastSellBar = -1_000_000; // bar index of the most recent sell decision
let equityPeak = 1000; // highest equity (USDC) seen so far
let entriesBlocked = false; // circuit breaker latched
let priceScale = 5; // USDC per unit = raw price / 10^priceScale (from hello)

function closeUsdc(state: BarsState): number | null {
  const raw = state.close(SYMBOL);
  if (raw === null) return null;
  return Number(raw) / 10 ** priceScale;
}

function positionQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function maybeEnter(state: BarsState): boolean {
  if (entriesBlocked) return false;
  if (barsSeen < MIN_HISTORY) return false;
  if (barsSeen - 1 - lastSellBar < COOLDOWN) return false;
  const c = closes[closes.length - 1]!;
  const ago = closes[closes.length - 1 - LOOKBACK]!;
  if (c / ago - 1 <= ENTRY_RETURN) return false;
  if (c <= ema) return false; // no buying into a downtrend
  return true;
}

function maybeExit(state: BarsState): boolean {
  const c = closes[closes.length - 1]!;
  if (c < peakSinceEntry * (1 - TRAIL)) return true;
  if (c < entryClose * (1 - HARD_STOP)) return true;
  return false;
}

await runBars({
  onHello(state) {
    const sym = state.symbols.get(SYMBOL);
    if (sym !== undefined) priceScale = sym.price_scale;
  },

  onBatch(state) {
    // Track equity for the circuit breaker before deciding anything.
    const equityUsdc = Number(state.equity) / 1_000_000;
    if (equityUsdc > equityPeak) equityPeak = equityUsdc;
    if (equityUsdc < equityPeak * (1 - BREAKER)) entriesBlocked = true;

    // Fold this bar's close into the history (warm-up bars included: they
    // are real bars and the history they give is the point of the warm-up).
    const c = closeUsdc(state);
    if (c === null) return [];
    closes.push(c);
    barsSeen += 1;
    if (closes.length === 1) {
      ema = c;
    } else {
      const k = 2 / (EMA_N + 1);
      ema = c * k + ema * (1 - k);
    }

    if (state.warmingUp) return [];

    const qty = positionQty(state);
    if (qty > 0n) {
      if (c > peakSinceEntry) peakSinceEntry = c;
      if (maybeExit(state)) {
        lastSellBar = barsSeen - 1;
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat: enter only on a confirmed up-move.
    if (maybeEnter(state)) {
      // Full size: the whole cash balance, capped by the weight room so the
      // order can never breach the 100%-of-equity cap.
      const room = state.weightRoom(SYMBOL);
      const spend = state.cash < room ? state.cash : room;
      if (spend < BigInt(MIN_CASH_USDC) * 1_000_000n) return [];
      entryClose = c;
      peakSinceEntry = c;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});
