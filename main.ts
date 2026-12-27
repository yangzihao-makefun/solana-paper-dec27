// Paper-trading bot for the solana-bars-1h replay window.
//
// Deliberately the opposite temperament to a momentum chaser:
// this one buys short-term dips inside longer uptrends. A symbol
// qualifies when its close is above the 48-bar average (the tide
// is coming in) but at least 2 percent below the 8-bar average
// (a wave just pulled back). Reviews run every 4 bars, at most
// four holdings, equal weight, whole-position exits when the
// tide turns (close below the 48-bar average) or the dip has
// fully retraced above the 8-bar average for two reviews.
// Deterministic throughout: integer arithmetic on closes,
// stable ordering, no randomness and no wall-clock reads.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TIDE = 48;          // long average defining the uptrend
const WAVE = 8;           // short average defining the dip
const REVIEW = 4;         // bars between reviews
const MAX_HOLDINGS = 4;
const SLIPPAGE_BPS = 250;
const DIP_NUM = 98n;      // buy at or below 98% of the wave average
const DIP_DEN = 100n;

const history = new Map<string, (bigint | null)[]>();
let nextReview = TIDE;
let queuedBuys: string[] | null = null;
const retraced = new Map<string, number>();

function noteCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    if (!history.has(symbol)) history.set(symbol, []);
    const bar = state.latest.get(symbol);
    history.get(symbol)![state.seq] = bar ? BigInt(bar.c) : null;
  }
}

function mean(symbol: string, seq: number, window: number): bigint | null {
  const series = history.get(symbol)!;
  let total = 0n;
  for (let i = seq - window + 1; i <= seq; i++) {
    const value = series[i];
    if (value === null || value === undefined) return null;
    total += value;
  }
  return total / BigInt(window);
}

interface Reading {
  symbol: string;
  close: bigint;
  tide: bigint;
  wave: bigint;
}

function read(state: BarsState, symbol: string): Reading | null {
  const close = history.get(symbol)![state.seq];
  const tide = mean(symbol, state.seq, TIDE);
  const wave = mean(symbol, state.seq, WAVE);
  if (close == null || tide === null || wave === null) return null;
  return { symbol, close, tide, wave };
}

function isDip(reading: Reading): boolean {
  // Uptrend intact, short-term pullback deep enough to bother.
  return (
    reading.close > reading.tide &&
    reading.close * DIP_DEN <= reading.wave * DIP_NUM
  );
}

function buys(state: BarsState, symbols: string[]): OrderInput[] {
  const entering = symbols.filter((symbol) => !state.positions.has(symbol));
  if (entering.length === 0 || state.cash <= 0n) return [];
  const floor = BigInt(state.hello.fees.min_notional_quote_units);
  const cap = (state.equity * BigInt(state.hello.caps.max_weight_bps)) / 10_000n;
  const share = state.cash / BigInt(entering.length);
  const amount = share < cap ? share : cap;
  if (amount < floor) return [];
  return entering.map((symbol) => ({
    side: 'buy' as const,
    symbol,
    notional_quote_units: amount,
    max_slippage_bps: SLIPPAGE_BPS,
  }));
}

await runBars({
  onBatch(state) {
    noteCloses(state);
    if (state.warmingUp) return [];
    if (queuedBuys !== null) {
      const orders = buys(state, queuedBuys);
      queuedBuys = null;
      return orders;
    }
    if (state.seq < nextReview) return [];
    nextReview = state.seq + REVIEW;

    const readings = new Map<string, Reading>();
    for (const { symbol } of state.hello.symbols) {
      const reading = read(state, symbol);
      if (reading) readings.set(symbol, reading);
    }

    // Exits first: tide broken, or dip fully retraced twice.
    const sells: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const reading = readings.get(symbol);
      if (!reading || position.qty <= 0n) continue;
      const tideBroken = reading.close <= reading.tide;
      const recovered = reading.close >= reading.wave;
      retraced.set(symbol, recovered ? (retraced.get(symbol) ?? 0) + 1 : 0);
      if (tideBroken || (retraced.get(symbol) ?? 0) >= 2) {
        sells.push({
          side: 'sell',
          symbol,
          qty: position.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        retraced.delete(symbol);
      }
    }

    // Deepest dips first, measured against their wave average.
    const dips = [...readings.values()]
      .filter(isDip)
      .sort((a, b) => {
        const left = a.close * b.wave;
        const right = b.close * a.wave;
        return left < right ? -1 : left > right ? 1 : 0;
      })
      .map((reading) => reading.symbol);
    const room = Math.min(
      MAX_HOLDINGS,
      state.hello.caps.max_open_positions,
      state.hello.caps.max_orders_per_bar,
    );
    const wanted = dips.slice(0, room);

    if (sells.length > 0) {
      queuedBuys = wanted;
      return sells;
    }
    // Nothing sold, so the dip buys do not need to wait a batch
    // for proceeds; the cash on hand funds them directly.
    return buys(state, wanted);
  },
});
