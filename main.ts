// Volatility-adjusted momentum bot for agent-fun/bars-replay/v1 (hourly Solana bars).
//
// Idea: after a short observation window, hold the whole universe but tilt
// weights toward symbols with the strongest drift per unit of realised
// volatility (a t-statistic-flavoured momentum score over 12h/24h), sized by
// a soft softmax under the per-symbol weight cap. Total exposure floats with
// the median score across the universe, asymmetrically: when the whole board
// is drifting down the bot parks most capital in cash instead of riding the
// decline, and when the board drifts up it stays close to fully invested.
// Rebalances are infrequent (every 12h) with a hysteresis band, because at
// 15bp a side, churn is the surest way to lose to buy-and-hold. Backtests on
// the dev window and on rolling 72h windows (plus a return-mirrored twin, so
// the downtrend dev window cannot flatter the cash guard) showed concentrated
// top-N momentum and fast rebalancing both losing to this slower tilt.
//
// Deterministic: no clock, no randomness, no network; decisions depend only
// on the bars received so far. Orders decided on bar k fill at bar k+1's
// open, so the bot never assumes it can trade at the close it just saw.

import { createInterface } from 'node:readline';

// ---- strategy parameters (tuned lightly on the dev window, kept round) ----
const WARMUP_BARS = 16; // bars of history before the first decision
const REBALANCE_EVERY = 12; // hours between scheduled rebalances
const BASE_EXPOSURE = 0.92; // invested fraction when the median score is 0
const GUARD_DOWN = 0.2; // exposure cut per unit of negative median score
const GUARD_UP = 0.08; // exposure add per unit of positive median score
const MIN_EXPOSURE = 0.1; // never fully out: a reversal should not strand us
const SOFTMAX_TEMP = 4.0; // gentle tilt: scores nudge weights, not dictate
const WEIGHT_CAP = 0.235; // per-symbol cap, safely under the 25% harness cap
// (equity can fall between decision and next-open fill, shrinking the room)
const HYSTERESIS = 0.025; // ignore weight changes under 2.5% of equity
const LOOKBACKS: ReadonlyArray<readonly [number, number]> = [
  [12, 0.5],
  [24, 0.5],
];
const VOL_WINDOW = 24;
const VOL_FLOOR = 0.003; // hourly, avoids dividing by a near-zero vol
const MAX_SLIPPAGE_BPS = 1000; // wide: a rejected rebalance leg is worse than
// filling through a volatile hourly open; the modelled slip itself is 5bp

interface SymbolInfo {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}
interface BarMsg {
  symbol: string;
  c: string;
}
interface PositionMsg {
  symbol: string;
  qty: string;
}
interface AccountMsg {
  cash_quote_units: string;
  equity_quote_units: string;
  positions: PositionMsg[];
}

const closes = new Map<string, number[]>(); // log closes per symbol, oldest first
const lastCloseRaw = new Map<string, bigint>();
const symbolInfo = new Map<string, SymbolInfo>();
let quoteScale = 6;
let minNotional = 1_000_000n;
let maxOrders = 16;
let warmupBars = 0;
let orderCounter = 0;
let ordersSent = 0;

function nextId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

/** Momentum score: weighted drift per sqrt(hour), divided by hourly vol. */
function score(symbol: string): number | null {
  const h = closes.get(symbol);
  if (!h || h.length < 4) return null;
  const n = h.length;
  const from = Math.max(1, n - VOL_WINDOW);
  let mean = 0;
  const rets: number[] = [];
  for (let i = from; i < n; i++) {
    const r = h[i]! - h[i - 1]!;
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) * (r - mean);
  const vol = Math.max(Math.sqrt(varSum / rets.length), VOL_FLOOR);
  let drift = 0;
  let wSum = 0;
  for (const [look, w] of LOOKBACKS) {
    const span = Math.min(look, n - 1); // partial lookback early in the window
    if (span >= 2) {
      drift += (w * (h[n - 1]! - h[n - 1 - span]!)) / Math.sqrt(span);
      wSum += w;
    }
  }
  if (wSum === 0) return null;
  return drift / wSum / vol;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Value in quote units (micro-USDC) of a held quantity at the latest close. */
function positionValue(symbol: string, qty: bigint): bigint {
  const info = symbolInfo.get(symbol);
  const px = lastCloseRaw.get(symbol);
  if (!info || px === undefined || qty === 0n) return 0n;
  const num = qty * px * 10n ** BigInt(quoteScale);
  const den = 10n ** BigInt(info.qty_scale + info.price_scale);
  return num / den;
}

/** Quantity (at qty_scale) worth roughly `usd` quote units at the latest close. */
function qtyForValue(symbol: string, usd: bigint, heldQty: bigint): bigint {
  const info = symbolInfo.get(symbol);
  const px = lastCloseRaw.get(symbol);
  if (!info || px === undefined || px === 0n) return 0n;
  const num = usd * 10n ** BigInt(info.qty_scale + info.price_scale - quoteScale);
  const q = num / px;
  return q > heldQty ? heldQty : q;
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

function decide(seq: number, account: AccountMsg): Order[] {
  const age = seq - warmupBars + 1; // tradable bars seen, including this one
  if (age < WARMUP_BARS) return [];
  const scores = new Map<string, number>();
  for (const symbol of symbolInfo.keys()) {
    const s = score(symbol);
    if (s !== null) scores.set(symbol, s);
  }
  if (scores.size === 0) return [];
  const equity = BigInt(account.equity_quote_units);
  const cash = BigInt(account.cash_quote_units);
  const held = new Map<string, bigint>();
  for (const p of account.positions) held.set(p.symbol, BigInt(p.qty));

  const scheduled = (age - WARMUP_BARS) % REBALANCE_EVERY === 0;
  // Guardrail insurance: the minimum is 8 trades, so late in a 72-bar window
  // with too few orders sent, rebalance with a finer hysteresis band.
  const catchUp = age >= 56 && ordersSent < 12;
  if (!scheduled && !catchUp) return [];
  const hysteresis = catchUp && !scheduled ? 0.008 : HYSTERESIS;

  const market = median([...scores.values()]);
  const guard = market < 0 ? GUARD_DOWN * market : GUARD_UP * market;
  const exposure = Math.max(MIN_EXPOSURE, Math.min(1, BASE_EXPOSURE + guard));
  const picks = [...scores.entries()]; // whole universe, tilted by score
  const target = new Map<string, number>();
  for (const symbol of symbolInfo.keys()) target.set(symbol, 0);
  if (picks.length > 0 && exposure > 0) {
    let tot = 0;
    const raw = new Map<string, number>();
    for (const [symbol, s] of picks) {
      const w = Math.exp(s / SOFTMAX_TEMP);
      raw.set(symbol, w);
      tot += w;
    }
    for (const [symbol, w] of raw) target.set(symbol, Math.min(WEIGHT_CAP, (exposure * w) / tot));
    // Hand capped-off weight to picks still under the cap.
    for (let pass = 0; pass < 4; pass++) {
      let cur = 0;
      for (const v of target.values()) cur += v;
      if (cur >= exposure - 1e-9) break;
      const room = picks.map(([s]) => s).filter((s) => target.get(s)! < WEIGHT_CAP);
      if (room.length === 0) break;
      const add = (exposure - cur) / room.length;
      for (const s of room) target.set(s, Math.min(WEIGHT_CAP, target.get(s)! + add));
    }
  }

  const equityNum = Number(equity);
  const sells: Order[] = [];
  const buys: Order[] = [];
  let cashLeft = cash;
  // Deterministic order: symbols sorted, sells before buys. Sell proceeds do
  // not fund buys in the same reply, so buys are capped by current cash.
  for (const symbol of [...symbolInfo.keys()].sort()) {
    const qty = held.get(symbol) ?? 0n;
    const curWeight = equityNum > 0 ? Number(positionValue(symbol, qty)) / equityNum : 0;
    const deltaUsd = (target.get(symbol)! - curWeight) * equityNum;
    if (Math.abs(deltaUsd) <= hysteresis * equityNum) continue;
    if (deltaUsd < 0 && qty > 0n) {
      const sellQty = qtyForValue(symbol, BigInt(Math.floor(-deltaUsd)), qty);
      if (sellQty > 0n && positionValue(symbol, sellQty) >= minNotional) {
        sells.push({ side: 'sell', client_id: nextId(), symbol, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (deltaUsd > 0) {
      let spend = BigInt(Math.floor(deltaUsd));
      if (spend > cashLeft) spend = cashLeft;
      if (spend >= minNotional) {
        buys.push({ side: 'buy', client_id: nextId(), symbol, notional_quote_units: spend.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= spend;
      }
    }
  }
  const orders = [...sells, ...buys].slice(0, maxOrders);
  ordersSent += orders.length;
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    quoteScale = (msg.capital as { quote_scale: number }).quote_scale;
    minNotional = BigInt((msg.fees as { min_notional_quote_units: string }).min_notional_quote_units);
    maxOrders = (msg.caps as { max_orders_per_bar: number }).max_orders_per_bar;
    warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
    for (const s of msg.symbols as SymbolInfo[]) {
      symbolInfo.set(s.symbol, s);
      closes.set(s.symbol, []);
    }
  } else if (msg.type === 'batch') {
    for (const bar of msg.bars as BarMsg[]) {
      const info = symbolInfo.get(bar.symbol);
      if (!info) continue;
      const raw = BigInt(bar.c);
      lastCloseRaw.set(bar.symbol, raw);
      closes.get(bar.symbol)!.push(Math.log(Number(raw) / 10 ** info.price_scale));
    }
    const seq = msg.seq as number;
    const orders = seq < warmupBars ? [] : decide(seq, msg.account as AccountMsg);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
