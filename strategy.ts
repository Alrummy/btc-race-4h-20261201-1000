// CBBTC scalp-race strategy, long only, one open position at a time.
//
// Three sleeves share one CBBTC position and one cash pile:
//   - CORE  : a trend long (EMA20 >= EMA60) at 60% of cash, exited on a trailing stop or a trend break.
//   - SCALP : small dip-buys below EMA20 while the core is held (or while flat in an uptrend), trimmed back
//             into the bounce or at the EMA. Cheap adds (110 USDC) keep the round trip near 15 bps.
//   - PACE  : the same dip-buy at a smaller size, only to keep the fill count on the 20-trades-in-240-bars
//             guardrail when the natural signals are running behind that pace, never into a flat downtrend.
//
// Every number comes from the bars themselves: no clock, no randomness, no environment. Floats are used
// only for the EMAs and bps ratios; all cash and quantity arithmetic is bigint.

import type { BarsState, Batch, BuyInput, SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** Every knob in one place. Amounts are USDC, distances are bps. */
const Params = {
  emaFastBars: 20,
  emaSlowBars: 60,

  coreMinBars: 15,
  coreFractionPct: 60n,
  coreMinCashUsdc: 150n,
  trailStopBps: 120,
  // A 1% break below EMA60 with EMA20 already under it: the 30 bps default fired five times on the dev
  // window for five round trips (~7.5 USDC of fees) while the price never fell more than 3.3% from its peak.
  trendBreakBps: 100,
  trailCooldownBars: 12,

  // 12 bps was too shallow: a 12 bps dip below EMA20 trims back at the EMA for ~12 bps gross against a
  // ~15 bps round trip, so the sleeve paid the market for its own noise. 30 bps pays for the trade.
  scalpDipBps: 30,
  scalpSizeUsdc: 110n,
  scalpMinCashUsdc: 120n,
  scalpGapBars: 5,
  maxScalpAdds: 3,
  trimGainBps: 18,

  paceMinBars: 60,
  paceBarsPerFill: 12,
  paceIdleBars: 15,
  paceDipBps: 5,
  paceSizeUsdc: 100n,
  paceMinCashUsdc: 120n,

  minNotionalUsdc: 100n,
  maxSlippageBps: 80,
} as const;

interface Add {
  /** The close the add was decided on. */
  price: number;
  /** Units bought, from the fill. */
  qty: bigint;
}

type PendingKind = 'core-buy' | 'scalp-buy' | 'pace-buy' | 'core-sell' | 'trim-sell';

interface Pending {
  kind: PendingKind;
  price: number;
  add?: Add;
}

/** Everything the strategy remembers between bars (one run per process). */
const st = {
  emaFast: null as number | null,
  emaSlow: null as number | null,
  barsSeen: 0,
  peakClose: 0,
  filledTrades: 0,
  barsSinceFill: 0,
  barsSinceScalp: 0,
  adds: [] as Add[],
  coreOpen: false,
  corePending: false,
  exitReason: null as 'trail' | 'break' | null,
  cooldownUntil: 0,
  pending: new Map<string, Pending>(),
  orderSeq: 0,
};

/** Sells first, then buys; at most one order per reply here by construction. */
export function strategy(state: BarsState, batch: Batch): (SellInput | BuyInput)[] {
  const unit = 10n ** BigInt(state.hello.capital.quote_scale);
  const usdc = (n: bigint): bigint => n * unit;

  // ---- fills of the orders decided on the previous bar
  st.barsSinceFill++;
  let anyFill = false;
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL) continue;
    if (f.status === 'filled') {
      st.filledTrades++;
      anyFill = true;
    }
    const p = st.pending.get(f.client_id);
    if (p === undefined) continue;
    st.pending.delete(f.client_id);
    if (p.kind === 'core-buy') {
      st.corePending = false;
      if (f.status === 'filled') {
        st.coreOpen = true;
        st.peakClose = p.price;
      }
    } else if (p.kind === 'scalp-buy' || p.kind === 'pace-buy') {
      if (f.status === 'filled') st.adds.push({ price: p.price, qty: BigInt(f.qty) });
    } else if (p.kind === 'core-sell') {
      if (f.status === 'filled') {
        st.coreOpen = false;
        st.exitReason = null;
      }
    } else if (p.kind === 'trim-sell') {
      if (f.status === 'filled' && p.add !== undefined) {
        const i = st.adds.indexOf(p.add);
        if (i >= 0) st.adds.splice(i, 1);
      }
    }
  }
  if (anyFill) st.barsSinceFill = 0;

  // ---- this bar's close into the EMAs
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  st.barsSeen++;
  st.barsSinceScalp++;
  const close = Number(bar.c);
  if (st.emaFast === null || st.emaSlow === null) {
    st.emaFast = close;
    st.emaSlow = close;
  } else {
    st.emaFast += (2 / (Params.emaFastBars + 1)) * (close - st.emaFast);
    st.emaSlow += (2 / (Params.emaSlowBars + 1)) * (close - st.emaSlow);
  }
  const emaFast = st.emaFast;
  const emaSlow = st.emaSlow;
  const uptrend = emaFast >= emaSlow;

  // Warm-up bars build history only; an order decided on one would be rejected.
  if (state.warmingUp) return [];

  const cash = state.cash;
  const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (qty > 0n) st.peakClose = Math.max(st.peakClose, close);

  const nextId = (): string => `x${++st.orderSeq}`;
  const sellAll = (kind: 'core-sell' | 'trim-sell', amount: bigint, add?: Add): SellInput => {
    const id = nextId();
    st.pending.set(id, { kind, price: close, add });
    st.barsSinceScalp = 0;
    return { side: 'sell', symbol: SYMBOL, qty: amount, max_slippage_bps: Params.maxSlippageBps, client_id: id };
  };
  const buy = (kind: 'core-buy' | 'scalp-buy' | 'pace-buy', notional: bigint): BuyInput => {
    const id = nextId();
    st.pending.set(id, { kind, price: close });
    st.barsSinceScalp = 0;
    if (kind === 'core-buy') {
      st.corePending = true;
      st.peakClose = close;
    }
    return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: Params.maxSlippageBps, client_id: id };
  };

  // ---- CORE exit: a pending flatten is retried until it fills, then the first of the two rules
  if (st.exitReason !== null) {
    if (qty > 0n) return [sellAll('core-sell', qty)];
    st.exitReason = null;
  }
  if (qty > 0n && st.coreOpen) {
    const trailLine = st.peakClose * (1 - Params.trailStopBps / 10_000);
    const breakLine = emaSlow * (1 - Params.trendBreakBps / 10_000);
    if (close <= trailLine) {
      st.exitReason = 'trail';
      st.cooldownUntil = st.barsSeen + Params.trailCooldownBars;
      st.adds.length = 0;
      return [sellAll('core-sell', qty)];
    }
    if (!uptrend && close < breakLine) {
      st.exitReason = 'break';
      st.adds.length = 0;
      return [sellAll('core-sell', qty)];
    }
  }

  // ---- CORE entry: flat, in a trend, past the minimum history and any cooldown
  if (qty === 0n && !st.coreOpen && !st.corePending && st.barsSeen >= Params.coreMinBars && uptrend && st.barsSeen >= st.cooldownUntil && cash >= usdc(Params.coreMinCashUsdc)) {
    let notional = (cash * Params.coreFractionPct) / 100n;
    const floor = usdc(Params.minNotionalUsdc);
    if (notional < floor) notional = floor;
    if (notional > cash) notional = cash;
    return [buy('core-buy', notional)];
  }

  // ---- SCALP: a dip below EMA20, funded from the cash the core left behind
  const dipLine = emaFast * (1 - Params.scalpDipBps / 10_000);
  if ((qty > 0n || uptrend) && st.barsSinceScalp >= Params.scalpGapBars && st.adds.length < Params.maxScalpAdds && cash >= usdc(Params.scalpMinCashUsdc) && close <= dipLine) {
    const notional = usdc(Params.scalpSizeUsdc) < cash ? usdc(Params.scalpSizeUsdc) : cash;
    return [buy('scalp-buy', notional)];
  }

  // ---- SCALP trim: the bounce (or the EMA) hands an add back
  for (let i = st.adds.length - 1; i >= 0; i--) {
    const add = st.adds[i]!;
    const hitTarget = close >= add.price * (1 + Params.trimGainBps / 10_000);
    if (!hitTarget && close < emaFast) continue;
    let amount = add.qty;
    const whole = amount >= qty;
    if (whole) amount = qty;
    const worth = state.value(SYMBOL, amount, BigInt(close));
    if (!whole && worth < usdc(Params.minNotionalUsdc)) continue;
    return [sellAll('trim-sell', amount, add)];
  }

  // ---- PACE: keep the fill count on the 20-in-240 pace, only when natural signals are behind it
  const paceBehind = BigInt(st.filledTrades) * BigInt(Params.paceBarsPerFill) < BigInt(st.barsSeen);
  if (st.barsSeen >= Params.paceMinBars && paceBehind && st.barsSinceFill >= Params.paceIdleBars && cash >= usdc(Params.paceMinCashUsdc) && close <= emaFast * (1 - Params.paceDipBps / 10_000) && (qty > 0n || uptrend)) {
    const notional = usdc(Params.paceSizeUsdc) < cash ? usdc(Params.paceSizeUsdc) : cash;
    return [buy('pace-buy', notional)];
  }

  return [];
}
