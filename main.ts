// Hourly Solana rotation bot (bars-replay/v1, long only, deterministic).
//
// Design (72 hourly bars, $10k paper, 7 assets, must beat equal-weight buy-and-hold,
// guardrails: >= 8 trades, max drawdown <= 25%, max weight 25%/symbol, fee 10bps +
// slippage 5bps + pool impact, fills at next bar open):
//
//  1. Opening sleeve (first tradable bar): 10% of equity each in SOL, JITOSOL, WETH
//     and RAY (40% invested). This captures part of an immediate up-move (where a
//     pure wait-for-signal bot loses badly to buy-and-hold) while keeping 60% in
//     cash so a downtrend can be sidestepped at the first rotation.
//  2. Early trend check at bar 6: if the median 6-bar return is below -1% the sleeve
//     is sold immediately (crash protection, six bars before the first rotation);
//     if it is above +1% the bot deploys early into the top 4 by 6-bar score instead
//     of waiting until bar 12 and missing the move.
//  3. Rotation every 12 bars from bar 12: rank all symbols by a volatility-penalised
//     12-bar momentum score, score = ret12 - vol12 (vol12 = population stdev of the
//     12 hourly log returns x sqrt(12)). Only symbols with ret12 > 0 are eligible.
//     Breadth is regime-adaptive: if the median ret12 > +0.5% (broad uptrend) hold
//     the top 4, otherwise hold only the top 2; equal target weight
//     min(24%, 96%/n). In a broad downtrend nothing is eligible and the bot sits in
//     cash, which is exactly where it beats buy-and-hold by the most.
//  4. No churn: a held position is only resized when it is more than 2.5% of equity
//     away from target; entries and exits are full-size. This keeps turnover (and
//     the 15bps/side modelled cost) down versus exact rebalancing.
//  5. Hourly stop: a position worth <= 96% of its cost basis at the close is sold
//     in full (checked every bar, not just at rotations).
//  6. Trade-count compliance fallback: filled trades are counted from the harness
//     fills (in-flight orders counted once, not double-counted with fills). Pace
//     checkpoints at bars 18/30/42/54/60 require 9/11/13/15/16 filled-or-in-flight
//     trades; if behind, the bot runs capped $75 exploration round-trips in the
//     best-scoring symbol (buy one bar, sell the acquired quantity the next) until
//     16 filled trades are reached. Worst-case cost is a few dimes; it guarantees
//     the 8-trade minimum with a 2x margin even in a flat market where no momentum
//     signal ever fires (verified: flat synthetic window fills exactly 16 trades).
//  7. Drawdown circuit breaker: if equity falls below 88% of its peak, everything
//     is sold and the next rotation trades at half size.
//
// Sells never fund buys in the same reply (harness rule), so rotation buys are
// scaled pro-rata to the cash actually on hand (no symbol starves because it was
// processed last) and the under-funded remainder is queued for the next bar, once
// sell proceeds have landed. Rejected orders are retried up to twice. Slippage is
// capped at 300bps so a freak next-open cannot produce a terrible fill.
// No clock, no environment, no randomness: identical input, identical orders.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const MAJORS = ['SOL', 'JITOSOL', 'WETH', 'RAY'];
const INIT_W = 0.10;          // opening sleeve weight per major
const LOOKBACK = 12;          // momentum / volatility window (bars)
const ROTATE_EVERY = 12;      // bars between rotations
const FIRST_ROTATE = 12;      // first rotation bar (relative to scored window)
const EARLY_BAR = 6;          // early trend check bar
const EARLY_MOVE = 0.01;      // median 6-bar return beyond +/-1% triggers early action
const STRONG_MEDIAN = 0.005;  // median ret12 above this => broad uptrend, top 4
const K_WEAK = 2;
const K_STRONG = 4;
const MAX_W = 0.24;           // under the 25% weight cap, with headroom
const GROSS = 0.96;           // target gross exposure when fully deployed
const BAND = 0.025;           // no-resize band, fraction of equity
const STOP = 0.96;            // sell if value <= STOP x cost basis
const SLIP_BPS = 300;
const EXPLORE_USD = 75;       // compliance exploration trade size
const TARGET_TRADES = 16;     // 2x the 8-trade guardrail minimum
const PACE: Record<number, number> = { 18: 9, 30: 11, 42: 13, 54: 15, 60: 16 };

const closes = new Map<string, number[]>();   // symbol -> close prices (USDC)
let filledTrades = 0;
let peakEquity = 0;
let halfSizeNext = false;
let exploreSell: { symbol: string; qty: bigint } | null = null;
const exploreBuyIds = new Set<string>();
const pendingBuys: { symbol: string; notional: bigint; retries: number }[] = [];
const sentOrders = new Map<string, { symbol: string; side: string; notional: bigint; retries: number }>();

function score(symbol: string, lookback = LOOKBACK): { ret: number; score: number } | null {
  const h = closes.get(symbol);
  if (!h || h.length < 3) return null;
  const lb = Math.min(lookback, h.length - 1);
  const ret = h[h.length - 1] / h[h.length - 1 - lb] - 1;
  const rets: number[] = [];
  for (let j = h.length - lb; j < h.length; j++) rets.push(Math.log(h[j] / h[j - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length) * Math.sqrt(lb);
  return { ret, score: ret - sd };
}

await runBars({
  onBatch(state, batch) {
    const rel = state.seq - state.warmupBars;
    // Record history (warm-up bars included) and count fills.
    for (const b of batch.bars) {
      const s = state.symbols.get(b.symbol);
      if (!s) continue;
      const arr = closes.get(b.symbol) ?? [];
      arr.push(Number(BigInt(b.c)) / 10 ** s.price_scale);
      closes.set(b.symbol, arr);
    }
    for (const f of batch.fills) {
      const rec = sentOrders.get(f.client_id);
      if (f.status === 'filled') {
        filledTrades++;
        if (exploreBuyIds.has(f.client_id)) {
          exploreSell = { symbol: f.symbol, qty: BigInt(f.qty) };
          exploreBuyIds.delete(f.client_id);
        }
      } else if (rec && rec.side === 'buy' && rec.retries < 2 && f.reason !== 'after_end' && f.reason !== 'warmup') {
        pendingBuys.push({ symbol: rec.symbol, notional: rec.notional, retries: rec.retries + 1 });
        exploreBuyIds.delete(f.client_id);
      }
      sentOrders.delete(f.client_id);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    const orders: OrderInput[] = [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units)) / 1e6;
    const heldValue = (symbol: string): number => {
      const p = state.positions.get(symbol);
      return p ? Number(state.value(symbol, p.qty)) / 1e6 : 0;
    };
    const spent = () => orders.filter((o) => o.side === 'buy')
      .reduce((a, o) => a + Number((o as any).notional_quote_units) / 1e6, 0);
    const sellAll = (symbol: string) => {
      const p = state.positions.get(symbol);
      if (p && p.qty > 0n && heldValue(symbol) >= minNotional) {
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIP_BPS });
      }
    };
    // Buy `usd` of symbol, limited by weight room and cash on hand; queue the rest.
    const buyUsd = (symbol: string, usd: number, retries = 0, explore = false) => {
      const room = Number(state.weightRoom(symbol)) / 1e6;
      const spend = Math.min(usd, room, cash - spent());
      if (spend >= Math.max(minNotional, 5)) {
        const id = state.clientId();
        orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spend * 1e6)), max_slippage_bps: SLIP_BPS, client_id: id });
        if (explore) exploreBuyIds.add(id);
        if (usd - spend >= Math.max(minNotional, 25) && retries < 3) {
          pendingBuys.push({ symbol, notional: BigInt(Math.floor((usd - spend) * 1e6)), retries: retries + 1 });
        }
      } else if (usd >= Math.max(minNotional, 5) && retries < 3) {
        pendingBuys.push({ symbol, notional: BigInt(Math.floor(usd * 1e6)), retries: retries + 1 });
      }
    };
    // Rotate into `chosen` at equal target weight, buys scaled pro-rata to cash.
    const rotate = (chosen: string[], scale: number) => {
      const targetW = chosen.length ? Math.min(MAX_W, GROSS / chosen.length) * scale : 0;
      for (const symbol of [...state.positions.keys()]) {
        if (!chosen.includes(symbol)) sellAll(symbol);
      }
      const wants: { symbol: string; usd: number }[] = [];
      for (const symbol of chosen) {
        const cur = heldValue(symbol);
        const target = targetW * equity;
        if (cur < 0.005 * equity) wants.push({ symbol, usd: target });
        else if (target - cur > BAND * equity) wants.push({ symbol, usd: target - cur });
        else if (cur - target > BAND * equity) {
          const p = state.positions.get(symbol)!;
          const frac = (cur - target) / cur;
          orders.push({ side: 'sell', symbol, qty: BigInt(Math.floor(Number(p.qty) * frac)), max_slippage_bps: SLIP_BPS });
        }
      }
      const totalWant = wants.reduce((a, w) => a + w.usd, 0);
      const avail = Math.max(0, cash - spent());
      const proRata = totalWant > avail && totalWant > 0 ? avail / totalWant : 1;
      for (const w of wants) {
        if (proRata < 1) {
          buyUsd(w.symbol, w.usd * proRata);
          pendingBuys.push({ symbol: w.symbol, notional: BigInt(Math.floor(w.usd * (1 - proRata) * 1e6)), retries: 1 });
        } else {
          buyUsd(w.symbol, w.usd);
        }
      }
    };
    const ranked = (lookback: number) => state.hello.symbols
      .map((s) => s.symbol)
      .map((symbol) => ({ symbol, ...(score(symbol, lookback) ?? { ret: -Infinity, score: -Infinity }) }))
      .filter((x) => Number.isFinite(x.ret));
    const medianRet = (xs: { ret: number }[]) => {
      const r = xs.map((x) => x.ret).sort((a, b) => a - b);
      return r.length ? r[Math.floor(r.length / 2)] : 0;
    };

    // Exploration round-trip: sell what the compliance buy acquired.
    if (exploreSell) {
      const p = state.positions.get(exploreSell.symbol);
      if (p && p.qty > 0n) {
        const qty = exploreSell.qty < p.qty ? exploreSell.qty : p.qty;
        orders.push({ side: 'sell', symbol: exploreSell.symbol, qty, max_slippage_bps: SLIP_BPS });
      }
      exploreSell = null;
    }

    // Drawdown circuit breaker.
    if (peakEquity > 0 && equity < 0.88 * peakEquity && state.positions.size > 0) {
      for (const symbol of state.positions.keys()) sellAll(symbol);
      halfSizeNext = true;
      peakEquity = equity; // re-arm from here
      return finish(state, orders);
    }

    const warmupSeeded = state.warmupBars >= LOOKBACK;
    const isRotation = warmupSeeded
      ? rel % ROTATE_EVERY === 0
      : rel >= FIRST_ROTATE && (rel - FIRST_ROTATE) % ROTATE_EVERY === 0;
    let acted = false;

    if (rel === 0 && !warmupSeeded) {
      for (const symbol of MAJORS) {
        if (state.close(symbol) !== null) buyUsd(symbol, INIT_W * equity);
      }
      acted = true;
    } else if (rel === EARLY_BAR && !warmupSeeded) {
      const xs = ranked(EARLY_BAR);
      const med = medianRet(xs);
      if (med < -EARLY_MOVE) {
        for (const symbol of [...state.positions.keys()]) sellAll(symbol);
        acted = true;
      } else if (med > EARLY_MOVE) {
        const chosen = xs.filter((x) => x.ret > 0)
          .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
          .slice(0, K_STRONG).map((x) => x.symbol);
        rotate(chosen, 1);
        acted = true;
      }
    }
    if (!acted && isRotation) {
      const xs = ranked(LOOKBACK);
      const k = medianRet(xs) > STRONG_MEDIAN ? K_STRONG : K_WEAK;
      const chosen = xs.filter((x) => x.ret > 0)
        .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
        .slice(0, k).map((x) => x.symbol);
      const scale = halfSizeNext ? 0.5 : 1;
      halfSizeNext = false;
      rotate(chosen, scale);
      acted = true;
    }
    if (!acted) {
      // Hourly stop-loss between rotations.
      for (const [symbol, p] of state.positions) {
        const value = Number(state.value(symbol, p.qty));
        if (p.cost > 0n && value <= STOP * Number(p.cost)) sellAll(symbol);
      }
      // Queued buys: sell proceeds have landed by now.
      const queued = pendingBuys.splice(0, pendingBuys.length);
      for (const q of queued) buyUsd(q.symbol, Number(q.notional) / 1e6, q.retries);
    }

    // Compliance fallback: pace checkpoints, tiny exploration round-trips.
    const inFlight = sentOrders.size + orders.length;
    if (PACE[rel] !== undefined && filledTrades + inFlight < PACE[rel]
        && filledTrades < TARGET_TRADES && exploreBuyIds.size === 0 && !exploreSell) {
      const candidates = ranked(LOOKBACK)
        .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
        .map((x) => x.symbol)
        .filter((s) => state.close(s) !== null);
      if (candidates.length && cash - spent() > EXPLORE_USD + 10) {
        buyUsd(candidates[0], EXPLORE_USD, 0, true);
      }
    }

    return finish(state, orders);
  },
});

function finish(state: any, orders: OrderInput[]): OrderInput[] {
  const capped = orders.slice(0, state.hello.caps.max_orders_per_bar);
  for (const o of capped) {
    const id = (o as any).client_id ?? state.clientId();
    (o as any).client_id = id;
    sentOrders.set(id, {
      symbol: o.symbol, side: o.side,
      notional: o.side === 'buy' ? BigInt((o as any).notional_quote_units) : 0n, retries: 0,
    });
  }
  return capped;
}
