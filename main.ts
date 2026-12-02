// stocks-race-24h-20261202-0400 entry: paper-trading bot for tokenized stocks
// (NVDAX, QQQX, SPYX, TSLAX) speaking agent-fun/bars-replay/v1.
//
// Protocol: NDJSON on stdin/stdout. The harness sends one hello, then one
// batch per minute (bars, fills, account), then done. Every batch is answered
// with exactly one reply echoing its seq. Orders decided on a batch fill at
// the next bar's open, so the bot only ever reacts to closes it has seen.
//
// Strategy (long only, deterministic, no clock or environment reads):
//   - Trend sleeve: buy a symbol that closes above its highest close of the
//     prior 240 bars, above its 120-bar EMA, with a positive 60-bar return.
//     The position is built in four stages (16/12/11/9 percent of equity);
//     later stages only fill in while the close keeps confirming the entry.
//     Exits: a 110 bps trailing stop from the peak close since entry, a
//     480-bar time stop, and two partial profit takes (+90 bps and +160 bps
//     versus average cost, 30 percent of the position each).
//   - Laggard sleeve: buy a symbol whose 60-bar return trails the four-symbol
//     average by at least 50 bps while its close stays above its 120-bar EMA.
//     Small size (9 percent of equity); exits on +45 bps, -70 bps, 120 bars,
//     or when the lag closes to -10 bps.
//   - At most three symbols held at once, trend entries first. No new entries
//     after bar 1395 of the window or while equity sits more than 10 percent
//     below its peak. Every buy respects the 50 percent weight cap and the
//     cash on hand; sell proceeds never fund a buy in the same reply.
//
// The bot is self-contained: it reads no files, so the working directory it
// is launched from does not matter.

import { createInterface } from 'node:readline';

// Anchor for the entry directory; nothing is loaded from disk, but any future
// file access must resolve from here, never from the process working directory.
const ENTRY_DIR: string = import.meta.dirname;
void ENTRY_DIR;

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string;
  first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface WirePosition {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: WirePosition[];
  equity_quote_units: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  t: number;
  bars: Bar[];
  fills: unknown[];
  account: Account;
}

type BuyOrder = { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number };
type SellOrder = { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };
type Order = BuyOrder | SellOrder;

interface SymbolState {
  symbol: string;
  priceScale: number;
  qtyScale: number;
  closes: number[];
  ema120: number | null;
  plan: 'trend' | 'lag' | null;
  stage: number;
  entryRef: number;
  peak: number;
  sinceSeq: number;
  tpIdx: number;
  lastExitSeq: number;
  prevQty: bigint;
}

const BREAKOUT_BARS = 240;
const BREAKOUT_MARGIN_BPS = 10;
const TREND_MOM_MIN_BPS = 20;
const TREND_STAGES_BPS = [1600, 1200, 1100, 900];
const TREND_CONFIRM_BPS = [25, 50, 80];
const TREND_TRAIL_BPS = 110;
const TREND_MAX_HOLD = 480;
const TREND_TP_STEPS: ReadonlyArray<readonly [number, number]> = [[90, 30], [160, 30]];
const LAG_BARS = 60;
const LAG_MIN_BPS = 50;
const LAG_SIZE_BPS = 900;
const LAG_TP_BPS = 45;
const LAG_SL_BPS = 70;
const LAG_MAX_HOLD = 120;
const LAG_CONVERGE_BPS = -10;
const COOLDOWN_BARS = 30;
const MAX_SYMBOLS = 3;
const LAST_ENTRY_BAR = 1395;
const MAX_SLIPPAGE_BPS = 200;
const HISTORY_CAP = 300;

const symbols = new Map<string, SymbolState>();
let quoteScale = 6;
let maxWeightBps = 5000n;
let minNotional = 1000000n;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
let peakEquity = 0n;
const positions = new Map<string, { qty: bigint; cost: bigint }>();

function positionValueUsd(st: SymbolState, qty: bigint): number {
  const close = st.closes.length > 0 ? st.closes[st.closes.length - 1] : 0;
  return (Number(qty) / 10 ** st.qtyScale) * close;
}

function positionValueUnits(st: SymbolState, qty: bigint): bigint {
  const close = st.closes.length > 0 ? st.closes[st.closes.length - 1] : 0;
  const usd = (Number(qty) / 10 ** st.qtyScale) * close;
  return BigInt(Math.floor(usd * 10 ** quoteScale));
}

function returnBps(st: SymbolState, qty: bigint, cost: bigint): number {
  if (cost <= 0n || qty <= 0n) return 0;
  const costUsd = Number(cost) / 10 ** quoteScale;
  if (costUsd <= 0) return 0;
  return (positionValueUsd(st, qty) / costUsd - 1) * 10000;
}

function ret60Bps(st: SymbolState): number | null {
  const n = st.closes.length;
  if (n <= LAG_BARS) return null;
  const past = st.closes[n - 1 - LAG_BARS];
  if (past <= 0) return null;
  return (st.closes[n - 1] / past - 1) * 10000;
}

function decide(seq: number): Order[] {
  const orders: Order[] = [];
  let orderNo = 0;
  const nextId = (): string => `r${seq}-${orderNo++}`;

  if (equity > peakEquity) peakEquity = equity;
  const barIndex = seq - warmupBars;
  const drawdownBlocked = peakEquity > 0n && equity * 10n <= peakEquity * 9n;
  const entriesBlocked = drawdownBlocked || barIndex >= LAST_ENTRY_BAR;

  const rets = new Map<string, number>();
  for (const st of symbols.values()) {
    const r = ret60Bps(st);
    if (r !== null) rets.set(st.symbol, r);
  }
  let avgRet60 = 0;
  if (rets.size > 0) {
    let sum = 0;
    for (const r of rets.values()) sum += r;
    avgRet60 = sum / rets.size;
  }

  let cashAvail = cash;
  const exiting = new Set<string>();

  const buy = (st: SymbolState, sizeBps: number): boolean => {
    const desired = (equity * BigInt(sizeBps)) / 10000n;
    const held = positions.get(st.symbol);
    const heldValue = held ? positionValueUnits(st, held.qty) : 0n;
    const room = (equity * maxWeightBps) / 10000n - heldValue;
    let amount = desired;
    if (amount > room) amount = room;
    if (amount > cashAvail) amount = cashAvail;
    if (amount < minNotional) return false;
    orders.push({ side: 'buy', client_id: nextId(), symbol: st.symbol, notional_quote_units: amount.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashAvail -= amount;
    return true;
  };

  const sellAll = (st: SymbolState, qty: bigint): void => {
    orders.push({ side: 'sell', client_id: nextId(), symbol: st.symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    exiting.add(st.symbol);
  };

  // Exits, profit takes and confirmation adds for held symbols.
  for (const st of symbols.values()) {
    const held = positions.get(st.symbol);
    const qty = held ? held.qty : 0n;
    if (qty <= 0n) {
      st.plan = null;
      st.stage = 0;
      st.tpIdx = 0;
      continue;
    }
    const close = st.closes.length > 0 ? st.closes[st.closes.length - 1] : 0;
    if (st.plan === null) {
      // A position without a plan (for example after an unexpected fill):
      // adopt it under the trend exit rules with no further adds.
      st.plan = 'trend';
      st.stage = TREND_STAGES_BPS.length;
      st.entryRef = close;
      st.peak = close;
      st.sinceSeq = seq;
      st.tpIdx = TREND_TP_STEPS.length;
    }
    if (close > st.peak) st.peak = close;
    const heldBars = seq - st.sinceSeq;
    const ret = returnBps(st, qty, held ? held.cost : 0n);
    const ddPeak = st.peak > 0 ? (close / st.peak - 1) * 10000 : 0;

    let exitAll = false;
    if (st.plan === 'trend') {
      if (ddPeak <= -TREND_TRAIL_BPS || heldBars >= TREND_MAX_HOLD) exitAll = true;
    } else {
      if (ret >= LAG_TP_BPS || ret <= -LAG_SL_BPS || heldBars >= LAG_MAX_HOLD) exitAll = true;
      const r = rets.get(st.symbol);
      if (r !== undefined && r - avgRet60 >= LAG_CONVERGE_BPS) exitAll = true;
    }
    if (exitAll) {
      sellAll(st, qty);
      continue;
    }
    if (st.plan === 'trend') {
      if (st.tpIdx < TREND_TP_STEPS.length && ret >= TREND_TP_STEPS[st.tpIdx][0]) {
        const pct = BigInt(TREND_TP_STEPS[st.tpIdx][1]);
        const part = (qty * pct) / 100n;
        if (part > 0n && positionValueUnits(st, part) >= minNotional) {
          orders.push({ side: 'sell', client_id: nextId(), symbol: st.symbol, qty: part.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else {
          sellAll(st, qty);
        }
        st.tpIdx += 1;
        continue;
      }
      if (!entriesBlocked && st.stage >= 1 && st.stage < TREND_STAGES_BPS.length && st.entryRef > 0) {
        const confirm = (close / st.entryRef - 1) * 10000;
        if (confirm >= TREND_CONFIRM_BPS[st.stage - 1]) {
          if (buy(st, TREND_STAGES_BPS[st.stage])) st.stage += 1;
        }
      }
    }
  }

  if (entriesBlocked || rets.size < 3) return orders;

  let heldCount = 0;
  for (const st of symbols.values()) {
    const held = positions.get(st.symbol);
    if (held && held.qty > 0n && !exiting.has(st.symbol)) heldCount += 1;
  }

  interface Candidate { score: number; symbol: string }
  const trendCandidates: Candidate[] = [];
  const lagCandidates: Candidate[] = [];

  for (const st of symbols.values()) {
    const held = positions.get(st.symbol);
    if (held && held.qty > 0n) continue;
    if (st.closes.length === 0 || st.ema120 === null) continue;
    if (seq - st.lastExitSeq < COOLDOWN_BARS) continue;
    const close = st.closes[st.closes.length - 1];
    const r60 = rets.get(st.symbol);
    if (r60 === undefined) continue;

    if (st.closes.length > BREAKOUT_BARS) {
      let hi = 0;
      const from = st.closes.length - 1 - BREAKOUT_BARS;
      for (let i = from; i < st.closes.length - 1; i++) {
        if (st.closes[i] > hi) hi = st.closes[i];
      }
      if (hi > 0 && close >= hi * (1 + BREAKOUT_MARGIN_BPS / 10000) && close > st.ema120 && r60 >= TREND_MOM_MIN_BPS) {
        trendCandidates.push({ score: (close / hi - 1) * 10000 + r60 * 0.1, symbol: st.symbol });
        continue;
      }
    }
    const lag = r60 - avgRet60;
    if (lag <= -LAG_MIN_BPS && close > st.ema120) {
      lagCandidates.push({ score: -lag, symbol: st.symbol });
    }
  }

  const byScore = (a: Candidate, b: Candidate): number => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1);
  trendCandidates.sort(byScore);
  lagCandidates.sort(byScore);

  for (const cand of trendCandidates) {
    if (heldCount >= MAX_SYMBOLS) break;
    const st = symbols.get(cand.symbol);
    if (!st) continue;
    if (buy(st, TREND_STAGES_BPS[0])) {
      st.plan = 'trend';
      st.stage = 1;
      st.entryRef = st.closes[st.closes.length - 1];
      st.peak = st.entryRef;
      st.sinceSeq = seq;
      st.tpIdx = 0;
      heldCount += 1;
    }
  }
  for (const cand of lagCandidates) {
    if (heldCount >= MAX_SYMBOLS) break;
    const st = symbols.get(cand.symbol);
    if (!st || st.plan !== null) continue;
    if (buy(st, LAG_SIZE_BPS)) {
      st.plan = 'lag';
      st.stage = 1;
      st.entryRef = st.closes[st.closes.length - 1];
      st.peak = st.entryRef;
      st.sinceSeq = seq;
      st.tpIdx = 0;
      heldCount += 1;
    }
  }

  return orders;
}

function onHello(hello: Hello): void {
  quoteScale = hello.capital.quote_scale;
  maxWeightBps = BigInt(hello.caps.max_weight_bps);
  minNotional = BigInt(hello.fees.min_notional_quote_units);
  warmupBars = hello.warmup_bars ?? 0;
  cash = BigInt(hello.capital.quote_units);
  equity = cash;
  peakEquity = cash;
  for (const s of hello.symbols) {
    symbols.set(s.symbol, {
      symbol: s.symbol,
      priceScale: s.price_scale,
      qtyScale: s.qty_scale,
      closes: [],
      ema120: null,
      plan: null,
      stage: 0,
      entryRef: 0,
      peak: 0,
      sinceSeq: -1,
      tpIdx: 0,
      lastExitSeq: -1000000,
      prevQty: 0n,
    });
  }
}

function onBatch(batch: Batch): Order[] {
  for (const bar of batch.bars) {
    const st = symbols.get(bar.symbol);
    if (!st) continue;
    const close = Number(BigInt(bar.c)) / 10 ** st.priceScale;
    st.closes.push(close);
    if (st.closes.length > HISTORY_CAP) st.closes.shift();
    const k = 2 / 121;
    st.ema120 = st.ema120 === null ? close : st.ema120 + k * (close - st.ema120);
  }
  cash = BigInt(batch.account.cash_quote_units);
  equity = BigInt(batch.account.equity_quote_units);
  positions.clear();
  for (const p of batch.account.positions) {
    positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
  }
  for (const st of symbols.values()) {
    const held = positions.get(st.symbol);
    const qty = held ? held.qty : 0n;
    if (st.prevQty > 0n && qty === 0n) {
      st.lastExitSeq = batch.seq;
      st.plan = null;
      st.stage = 0;
      st.tpIdx = 0;
    }
    st.prevQty = qty;
  }
  if (batch.seq < warmupBars) return [];
  return decide(batch.seq);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type?: string };
  if (msg.type === 'hello') {
    onHello(msg as Hello);
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    const orders = onBatch(batch);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
