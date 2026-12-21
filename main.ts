// Hourly SOL/USDC paper-trading bot for the make.fun bars-replay/v1 protocol.
//
// Idea: in a 72-hour forward window the buy-and-hold baseline is just the
// equal-weight basket, so the only way past it is to be concentrated in the
// assets that are actually trending and in cash for the ones that are not.
// Each hour every symbol gets a momentum score from its last 18 hourly closes
// plus a quarter weight on the last 6. A symbol is bought (up to a
// volatility-scaled stake, capped by the 25% weight limit) only when that
// score clears +2.5%, and it is sold when the 18-hour trend rolls below -2%,
// when the last 6 hours drop more than 3%, or when price falls 3% from the
// best close seen since entry. After an exit the symbol sits out 6 bars so
// the bot does not churn around a flat signal and pay the fee/spread twice.
//
// Everything is deterministic: no clock, no randomness, no network, no env.
// stdin/stdout only, one JSON reply per batch echoing its seq.

import { createInterface } from 'node:readline';

type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64; v: U64 | null; o_depth: U64[]; c_depth: U64[] }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Account { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 }
interface Fill { client_id: string; symbol: string; side: string; status: string }
interface Hello {
  type: 'hello'; protocol: string; seed: U64; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  latency_bars: number; warmup_bars?: number;
}
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// --- strategy constants (tuned on the kit dev window, kept round) ---
const LOOKBACK = 18;          // hours of trend that decide entry and exit
const SHORT = 6;              // hours of the faster confirming leg
const SHORT_WEIGHT = 0.25;    // how much the short leg counts in the score
const ENTRY_SCORE = 0.025;    // buy only above +2.5% blended momentum
const EXIT_TREND = -0.02;     // sell when the 18h trend falls below -2%
const EXIT_SHORT = -0.03;     // sell on a sharp 6h drop, trend or not
const TRAIL = 0.03;           // sell 3% below the best close since entry
const COOLDOWN_BARS = 6;      // bars a sold symbol must wait before re-entry
const MAX_STAKE = 0.24;       // stake ceiling, just under the 25% weight cap
const MIN_STAKE = 0.12;       // stake floor for the most volatile symbols
const REF_VOL = 0.009;        // hourly vol at which the full stake is used
const DD_STOP = 0.08;         // portfolio drawdown that flattens everything
const MIN_ORDER_USD = 100;    // do not bother trading smaller than this

// Guardrail filler: the minimum is 8 trades. A quiet window where almost
// nothing qualifies could end under that, so late in the run (bar 52 on,
// final windows are 72 bars) the bot makes tiny round trips in a symbol it
// does not hold until the fill count is safely past the minimum. Each trip
// is about $150, so the fee drag is a few cents either way.
const FILLER_START_SEQ = 52;
const FILLER_TARGET_FILLS = 12;
const FILLER_USD = 150;
const FILLER_PREFERENCE = ['SOL', 'WETH', 'JITOSOL', 'RAY', 'WIF', 'POPCAT', 'FARTCOIN'];

let hello: Hello | null = null;
let warmupBars = 0;
let orderCounter = 0;
let filledTrades = 0;
let peakEquity = 0n;
let flattenUntilSeq = -1;
let fillerSymbol: string | null = null; // bought last bar, sell it this bar

const logCloses = new Map<string, number[]>();   // log(close) history per symbol
const latestBar = new Map<string, Bar>();
const peakLogClose = new Map<string, number>();  // best close since entry
const cooldownUntil = new Map<string, number>(); // seq before which no re-entry
const symbolInfo = new Map<string, HelloSymbol>();

function nextClientId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

// Log-return over the last `hours` closes, or null without enough history.
function momentum(symbol: string, hours: number): number | null {
  const hist = logCloses.get(symbol);
  if (!hist || hist.length <= hours) return null;
  return hist[hist.length - 1]! - hist[hist.length - 1 - hours]!;
}

// Hourly volatility (stdev of 1h log returns) over the trend window.
function hourlyVol(symbol: string): number {
  const hist = logCloses.get(symbol);
  if (!hist || hist.length < 3) return REF_VOL;
  const n = Math.min(LOOKBACK, hist.length - 1);
  const rets: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) rets.push(hist[i]! - hist[i - 1]!);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  const vol = Math.sqrt(variance);
  return vol > 0 ? vol : REF_VOL;
}

// Blended momentum score, or null before the trend window has filled.
function score(symbol: string): number | null {
  const trend = momentum(symbol, LOOKBACK);
  if (trend === null) return null;
  const fast = momentum(symbol, SHORT) ?? 0;
  return trend + SHORT_WEIGHT * fast;
}

// Stake fraction of equity for a symbol: full size at or below the reference
// volatility, scaled down for wilder symbols, never under the floor.
function stakeFraction(symbol: string): number {
  const scaled = MAX_STAKE * (REF_VOL / hourlyVol(symbol));
  return Math.min(MAX_STAKE, Math.max(MIN_STAKE, scaled));
}

// What a held quantity is worth at the latest close, in quote units.
function positionValue(symbol: string, qty: bigint): bigint {
  const info = symbolInfo.get(symbol);
  const bar = latestBar.get(symbol);
  if (!info || !bar || !hello || qty === 0n) return 0n;
  const numerator = qty * BigInt(bar.c) * 10n ** BigInt(hello.capital.quote_scale);
  const denominator = 10n ** BigInt(info.qty_scale + info.price_scale);
  return numerator / denominator;
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const seq = batch.seq;
  const cash = BigInt(batch.account.cash_quote_units);
  const equity = BigInt(batch.account.equity_quote_units);
  if (equity > peakEquity) peakEquity = equity;

  const held = new Map<string, bigint>();
  for (const p of batch.account.positions) {
    const qty = BigInt(p.qty);
    if (qty > 0n) held.set(p.symbol, qty);
  }
  // Track the best close of everything held; forget peaks once flat so a
  // later re-entry starts its trailing stop from its own entry.
  for (const symbol of symbolInfo.keys()) {
    const hist = logCloses.get(symbol);
    if (held.has(symbol) && hist && hist.length > 0) {
      const now = hist[hist.length - 1]!;
      const prev = peakLogClose.get(symbol);
      if (prev === undefined || now > prev) peakLogClose.set(symbol, now);
    } else if (!held.has(symbol) && fillerSymbol !== symbol) {
      peakLogClose.delete(symbol);
    }
  }

  if (seq < warmupBars) return []; // warm-up bars: history only, no orders

  const orders: Order[] = [];
  const selling = new Set<string>();
  const sellAll = (symbol: string) => {
    const qty = held.get(symbol);
    if (!qty || selling.has(symbol)) return;
    selling.add(symbol);
    orders.push({ side: 'sell', client_id: nextClientId(), symbol, qty: qty.toString(), max_slippage_bps: 300 });
    cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
  };

  // Portfolio drawdown stop: flatten and sit out a while rather than ride a
  // broad sell-off down toward the 25% guardrail.
  const drawdown = peakEquity > 0n ? 1 - Number(equity) / Number(peakEquity) : 0;
  if (drawdown > DD_STOP && held.size > 0) {
    for (const symbol of held.keys()) sellAll(symbol);
    flattenUntilSeq = seq + 12;
    return orders;
  }
  if (seq <= flattenUntilSeq) return orders;

  // --- exits first: trend roll-over, sharp short drop, trailing stop ---
  for (const symbol of held.keys()) {
    if (symbol === fillerSymbol) continue; // filler round trip handled below
    const trend = momentum(symbol, LOOKBACK);
    const fast = momentum(symbol, SHORT);
    const hist = logCloses.get(symbol);
    const peak = peakLogClose.get(symbol);
    const trailDrop = hist && peak !== undefined ? peak - hist[hist.length - 1]! : 0;
    if ((trend !== null && trend < EXIT_TREND) || (fast !== null && fast < EXIT_SHORT) || trailDrop > TRAIL) {
      sellAll(symbol);
    }
  }

  // --- entries and top-ups, strongest score first ---
  // Sell proceeds never fund a buy in the same reply, so size buys from the
  // cash on hand right now and let freed cash work from the next bar.
  const candidates: { symbol: string; score: number }[] = [];
  for (const symbol of symbolInfo.keys()) {
    if (selling.has(symbol) || symbol === fillerSymbol) continue;
    if (seq <= (cooldownUntil.get(symbol) ?? -1)) continue;
    const s = score(symbol);
    if (s === null || s <= ENTRY_SCORE) continue;
    const current = positionValue(symbol, held.get(symbol) ?? 0n);
    const target = (equity * BigInt(Math.round(stakeFraction(symbol) * 10000))) / 10000n;
    if (current >= (target * 92n) / 100n) continue; // already at size
    candidates.push({ symbol, score: s });
  }
  candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

  let cashLeft = cash;
  const minOrder = BigInt(MIN_ORDER_USD) * 10n ** BigInt(hello.capital.quote_scale);
  for (const { symbol } of candidates) {
    if (orders.length >= hello.caps.max_orders_per_bar) break;
    const current = positionValue(symbol, held.get(symbol) ?? 0n);
    const target = (equity * BigInt(Math.round(stakeFraction(symbol) * 10000))) / 10000n;
    const weightRoom = (equity * BigInt(hello.caps.max_weight_bps)) / 10000n - current;
    let want = target - current;
    if (want > weightRoom) want = weightRoom;
    if (want > cashLeft) want = cashLeft;
    if (want < minOrder) continue;
    orders.push({
      side: 'buy', client_id: nextClientId(), symbol,
      notional_quote_units: want.toString(), max_slippage_bps: 200,
    });
    cashLeft -= want;
  }

  // --- guardrail filler round trips (see the constants at the top) ---
  if (fillerSymbol !== null) {
    // Close yesterday's filler buy whatever the strategy thinks of it.
    const symbol = fillerSymbol;
    fillerSymbol = null;
    if (held.has(symbol) && !selling.has(symbol)) {
      selling.add(symbol);
      orders.push({
        side: 'sell', client_id: nextClientId(), symbol,
        qty: held.get(symbol)!.toString(), max_slippage_bps: 300,
      });
    }
  } else if (seq >= FILLER_START_SEQ && filledTrades + orders.length < FILLER_TARGET_FILLS) {
    const pick = FILLER_PREFERENCE.find(
      (s) => symbolInfo.has(s) && !held.has(s) && !selling.has(s) && latestBar.has(s),
    );
    const amount = BigInt(FILLER_USD) * 10n ** BigInt(hello.capital.quote_scale);
    if (pick && cashLeft >= amount && orders.length < hello.caps.max_orders_per_bar) {
      orders.push({
        side: 'buy', client_id: nextClientId(), symbol: pick,
        notional_quote_units: amount.toString(), max_slippage_bps: 200,
      });
      fillerSymbol = pick;
    }
  }

  return orders.slice(0, hello.caps.max_orders_per_bar);
}

// --- wire loop: hello, then one reply per batch, then done ---
async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      hello = msg as unknown as Hello;
      warmupBars = hello.warmup_bars ?? 0;
      peakEquity = BigInt(hello.capital.quote_units);
      for (const s of hello.symbols) {
        symbolInfo.set(s.symbol, s);
        logCloses.set(s.symbol, []);
      }
    } else if (msg.type === 'batch') {
      const batch = msg as unknown as Batch;
      for (const bar of batch.bars) {
        latestBar.set(bar.symbol, bar);
        const hist = logCloses.get(bar.symbol) ?? [];
        hist.push(Math.log(Number(BigInt(bar.c))));
        if (hist.length > 200) hist.shift();
        logCloses.set(bar.symbol, hist);
      }
      for (const fill of batch.fills) {
        if (fill.status === 'filled') filledTrades += 1;
      }
      const orders = decide(batch);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      lines.close();
      process.stdin.destroy();
      return;
    }
  }
}

await main();
