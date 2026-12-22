// Hourly Solana trading bot for make.fun's agent-fun/bars-replay/v1.
//
// Strategy: market-regime trend following over 7 correlated symbols.
//   - Short per-symbol trend filter (fast/slow EMA + momentum, usable from the
//     first cold-start bar) and a market-wide breadth + equal-weight index
//     regime filter. Risk-on by default when the market is not clearly weak;
//     defensively cut to cash on a sustained trend break or market drawdown,
//     and re-enter on trend recovery / rebound after a cooldown.
//   - Inverse-volatility position sizing with a momentum tilt, capped below
//     max_weight_bps, and total exposure scaled by regime strength.
//   - Per-position hard stop-loss and trailing take-profit ratcheted from the
//     peak close since entry.
//   - Portfolio drawdown circuit breaker: cut to cash and cool down.
//   - Re-entry after exits only when trend re-confirms and after a cooldown.
//   - Late-window fallback guaranteeing >= 8 filled orders even in a flat or
//     falling market, using a small diversified basket.
//
// Everything is derived from protocol state and deterministic arithmetic; no
// clock, network, randomness, environment or filesystem access.

import { BPS, runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ----------------------------------------------------------------- parameters


const P = {
  // short lookbacks for a cold-started 72-bar window
  EMA_FAST: 3,
  EMA_SLOW: 8,
  MOM_LOOKBACK: 3,
  VOL_LOOKBACK: 8,
  VOL_FLOOR: 0.003,
  VOL_DEFAULT: 0.012,
  VOL_POWER: 0.5, // inverse-volatility weighting exponent
  MOM_TILT: 0.25, // momentum tilt on inverse-vol weights
  EMA_GAP_WEIGHT: 0.5,

  // market-wide regime: breadth of per-symbol trend + equal-weight index EMA gap
  BREADTH_LO: 0.30,
  BREADTH_HI: 0.85,
  IDX_GAP_ZERO: 0.001,
  IDX_GAP_SPAN: 0.005,
  W_BREADTH: 0.55,
  W_IDX: 0.45,
  REGIME_ON: 0.40,
  REGIME_STRONG: 0.75,
  REGIME_EXIT_CONFIRM: 2,
  WEAK_GAP: -0.015,
  WEAK_BREADTH: 0.35,
  MARKET_STOP: 0.06, // index drawdown from its scored-window peak that cuts to cash
  OFF_COOLDOWN: 6, // bars after cutting to cash before re-entry is considered
  REENTRY_GAP: 0.0025,
  REENTRY_BREADTH: 0.60,
  REBOUND: 0.045, // rebound from post-exit trough that also admits re-entry
  REBOUND_BREADTH: 0.60,
  ON_CONFIRM: 2,
  MAX_GROSS: 0.985,
  GROSS_BASE: 0.88, // desired gross = MAX_GROSS * clamp(BASE + SLOPE * raw strength)
  GROSS_SLOPE: 0.12,
  SCALE_IN_FLOOR: 0.35, // gross ramp floor right after regime turns on / re-enters
  SCALE_IN_BARS: 6, // slow ramp: barsSinceOnset / SCALE_IN_BARS reaches 1 at bar 6
  SCALE_IN_FAST_BARS: 2, // faster ramp when raw strength is very high
  SCALE_IN_FAST_RAW: 0.85,

  // per-symbol qualification and sizing
  QUAL_MOM_TOL: -0.001,
  QUAL_EMA_TOL: 0.0,
  MAX_SYM_WEIGHT: 0.235, // 2350 bps; leaves 150 bps headroom under 2500
  ADD_TOL: 0.04,
  GROSS_ADD_TOL: 0.05,
  GROSS_TRIM_TOL: 0.15,
  SCALE_MIN_INTERVAL: 6,
  MIN_HOLD_BARS: 3,
  ADD_MIN_HOLD: 1,
  REENTRY_COOLDOWN: 4,
  EXIT_CONFIRM: 5,

  // per-position exits
  HARD_STOP: 0.09,
  TRAIL_ACTIVATE: 0.10,
  TRAIL_PCT: 0.05,

  // portfolio drawdown breaker
  BREAKER_BPS: 800n, // 8% peak-to-trough equity drawdown
  BREAKER_COOLDOWN: 8,

  // >= 8 trade guarantee in flat/down windows
  MIN_TRADES_TARGET: 8,
  FORCE_TRIGGER_BAR: 46,
  FORCE_SYM_BPS: 180n,
  FORCE_HOLD_BARS: 2,
  FORCE_RETRY_GAP: 2,
  FORCE_LATE_RETRY_BAR: 60, // from here on retry the next bar if still short of trades

  MAX_SLIPPAGE_BPS: 300,
} as const;

// ------------------------------------------------------------------ helpers

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function ema(values: number[], span: number): number {
  if (values.length === 0) return 0;
  const a = 2 / (span + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * a + e * (1 - a);
  return e;
}

function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  let mean = 0;
  for (const v of values) mean += v;
  mean /= values.length;
  let s = 0;
  for (const v of values) s += (v - mean) * (v - mean);
  return Math.sqrt(s / values.length);
}

interface BarLite {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

interface Meta {
  qty: bigint;
  avgPrice: number;
  peak: number;
  openedElapsed: number;
}

interface Sig {
  symbol: string;
  close: number;
  mom1: number;
  momL: number;
  emaGap: number;
  vol: number;
  score: number;
  qualified: boolean;
  aboveSlow: boolean;
}

// ------------------------------------------------------------------- state

const hist = new Map<string, BarLite[]>();
const firstOpen = new Map<string, number>();
const meta = new Map<string, Meta>();
const lastExit = new Map<string, number>();
const badStreak = new Map<string, number>();
const indexHist: number[] = [];

let started = false;
let peakEquity = 0n;
let breakerActive = false;
let breakerUntil = -1;
let tradeCount = 0;
let lastTrimElapsed = -100;

let regimeOn = false;
let regimeOnsetElapsed = 0;
let indexPeak = 0;
let indexTrough = 1;
let offSince = -100;
let weakStreak = 0;
let regimeOffStreak = 0;
let onStreak = 0;

let forcePhase: 'none' | 'holding' = 'none';
let forceSyms: string[] = [];
let forceEntered = -1;
let nextForceAttempt = -1;

function sortedUniverse(state: BarsState): string[] {
  return state.hello.symbols.map((s) => s.symbol).sort();
}

function applyFills(state: BarsState, batch: Batch, elapsed: number): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.client_id.startsWith('_')) continue;
    tradeCount++;
    const symbol = f.symbol;
    const price = Number(f.price);
    const qty = BigInt(f.qty);
    let m = meta.get(symbol);
    if (f.side === 'buy') {
      if (m === undefined || m.qty <= 0n) {
        m = { qty: 0n, avgPrice: price, peak: price, openedElapsed: elapsed };
      }
      const prev = m.qty;
      const total = prev + qty;
      m.avgPrice = prev > 0n ? (Number(prev) * m.avgPrice + Number(qty) * price) / Number(total) : price;
      m.qty = total;
      if (price > m.peak) m.peak = price;
      if (prev === 0n) m.openedElapsed = elapsed;
      meta.set(symbol, m);
    } else {
      if (m !== undefined) {
        m.qty -= qty;
        if (m.qty <= 0n) {
          meta.delete(symbol);
          lastExit.set(symbol, elapsed);
        } else {
          meta.set(symbol, m);
        }
      } else {
        lastExit.set(symbol, elapsed);
      }
    }
  }
  for (const [symbol, pos] of state.positions) {
    const m = meta.get(symbol);
    if (m !== undefined && m.qty !== pos.qty) {
      m.qty = pos.qty;
      if (m.qty <= 0n) meta.delete(symbol);
      else meta.set(symbol, m);
    }
  }
  for (const symbol of [...meta.keys()]) {
    if (!state.positions.has(symbol)) meta.delete(symbol);
  }
}

function updateHistory(state: BarsState, batch: Batch): void {
  const universe = new Set(state.hello.symbols.map((s) => s.symbol));
  const bars = [...batch.bars].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  for (const b of bars) {
    if (!universe.has(b.symbol)) continue;
    const o = Number(b.o);
    const h = Number(b.h);
    const l = Number(b.l);
    const c = Number(b.c);
    if (!(c > 0) || !Number.isFinite(c)) continue;
    let arr = hist.get(b.symbol);
    if (arr === undefined) {
      arr = [];
      hist.set(b.symbol, arr);
    }
    arr.push({ t: b.t, o, h, l, c });
    if (!firstOpen.has(b.symbol) && o > 0) firstOpen.set(b.symbol, o);
  }
}

// Equal-weight normalized index level (anchored at each symbol's first open,
// so bar 0's intraday move is included). A leading 1.0 is the pre-window open.
function updateIndex(state: BarsState): void {
  let sum = 0;
  let count = 0;
  for (const sym of sortedUniverse(state)) {
    const arr = hist.get(sym);
    const base = firstOpen.get(sym);
    if (arr === undefined || arr.length === 0 || base === undefined || base <= 0) continue;
    sum += arr[arr.length - 1]!.c / base;
    count++;
  }
  if (count > 0) {
    if (indexHist.length === 0) indexHist.push(1);
    indexHist.push(sum / count);
  }
}

function computeSignals(state: BarsState): Map<string, Sig> {
  const out = new Map<string, Sig>();
  for (const sym of sortedUniverse(state)) {
    const arr = hist.get(sym);
    if (arr === undefined || arr.length === 0) continue;
    const n = arr.length;
    const closes = arr.map((b) => b.c);
    const close = closes[n - 1]!;
    const prev = n >= 2 ? closes[n - 2]! : arr[n - 1]!.o;
    const mom1 = prev > 0 ? close / prev - 1 : 0;
    const look = P.MOM_LOOKBACK;
    let base: number;
    if (n >= look + 1) base = closes[n - 1 - look]!;
    else if (n >= 2) base = closes[0]!;
    else base = arr[0]!.o;
    const momL = base > 0 ? close / base - 1 : 0;
    const emaF = ema(closes, P.EMA_FAST);
    const emaS = ema(closes, P.EMA_SLOW);
    const emaGap = emaS > 0 ? emaF / emaS - 1 : 0;
    const rets: number[] = [];
    for (let i = Math.max(1, n - P.VOL_LOOKBACK); i < n; i++) {
      const a = closes[i - 1]!;
      const b = closes[i]!;
      if (a > 0 && b > 0) rets.push(Math.log(b / a));
    }
    let vol = rets.length >= 2 ? stdev(rets) : P.VOL_DEFAULT;
    if (!(vol > P.VOL_FLOOR)) vol = P.VOL_FLOOR;
    let qualified: boolean;
    let aboveSlow: boolean;
    if (n === 1) {
      qualified = close >= arr[0]!.o;
      aboveSlow = close >= arr[0]!.o;
    } else {
      qualified = emaGap > 0 && close >= emaS * (1 + P.QUAL_EMA_TOL) && momL > P.QUAL_MOM_TOL;
      aboveSlow = close >= emaS;
    }
    const score = momL + P.EMA_GAP_WEIGHT * emaGap;
    out.set(sym, { symbol: sym, close, mom1, momL, emaGap, vol, score, qualified, aboveSlow });
  }
  return out;
}

// Normalize positive weights to sum 1 with no weight above cap.
function cappedWeights(raw: number[], cap: number): number[] {
  const n = raw.length;
  const out = new Array<number>(n).fill(0);
  const fixed = new Array<boolean>(n).fill(false);
  let remaining = 1;
  let active = n;
  if (n === 0) return out;
  for (let round = 0; round < n + 2; round++) {
    if (active === 0) break;
    let sum = 0;
    for (let i = 0; i < n; i++) if (!fixed[i]) sum += raw[i]!;
    if (!(sum > 0)) break;
    let cappedAny = false;
    for (let i = 0; i < n; i++) {
      if (fixed[i]) continue;
      const w = (raw[i]! / sum) * remaining;
      if (w > cap) {
        out[i] = cap;
        fixed[i] = true;
        remaining -= cap;
        active--;
        cappedAny = true;
      } else {
        out[i] = w;
      }
    }
    if (!cappedAny) break;
  }
  return out;
}

// ------------------------------------------------------------------- bot

await runBars({
  onBatch(state, batch) {
    const elapsed = state.seq - state.warmupBars;
    applyFills(state, batch, elapsed);
    updateHistory(state, batch);
    updateIndex(state);
    if (state.warmingUp) return [];

    if (!started) {
      started = true;
      peakEquity = state.equity;
      indexPeak = indexHist[indexHist.length - 1] ?? 1;
      indexTrough = indexPeak;
    }
    // While in cash (regime off) there is no invested drawdown to measure; reset
    // the equity peak so a stale high from before an exit cannot trip the breaker
    // the moment the bot re-enters later.
    const investedExposure = state.positions.size > 0;
    if (!investedExposure) peakEquity = state.equity;

    // ---- portfolio drawdown circuit breaker
    if (breakerActive && elapsed >= breakerUntil) {
      breakerActive = false;
      peakEquity = state.equity;
    }
    if (!breakerActive) {
      if (state.equity > peakEquity) peakEquity = state.equity;
      if (peakEquity > 0n && (peakEquity - state.equity) * BPS > peakEquity * P.BREAKER_BPS) {
        breakerActive = true;
        breakerUntil = elapsed + P.BREAKER_COOLDOWN;
        peakEquity = state.equity;
      }
    }

    const signals = computeSignals(state);
    const equity = state.equity;
    const equityN = Number(equity);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const universe = sortedUniverse(state);

    // ---- market-wide regime
    let avail = 0;
    let breadthCount = 0;
    for (const sig of signals.values()) {
      avail++;
      if (sig.aboveSlow) breadthCount++;
    }
    const breadth = avail > 0 ? breadthCount / avail : 0;
    let idxGap = 0;
    if (indexHist.length >= 1) {
      const f = ema(indexHist, P.EMA_FAST);
      const s = ema(indexHist, P.EMA_SLOW);
      idxGap = s > 0 ? f / s - 1 : 0;
    }
    const idxLevel = indexHist[indexHist.length - 1] ?? 1;
    if (idxLevel > indexPeak) indexPeak = idxLevel;
    if (idxLevel < indexTrough) indexTrough = idxLevel;
    const termB = clamp((breadth - P.BREADTH_LO) / (P.BREADTH_HI - P.BREADTH_LO), 0, 1);
    const termG = clamp((idxGap + P.IDX_GAP_ZERO) / P.IDX_GAP_SPAN, 0, 1);
    const rawStrength = P.W_BREADTH * termB + P.W_IDX * termG;
    const mktDd = indexPeak > 0 ? (indexPeak - idxLevel) / indexPeak : 0;
    const weakTrend = idxGap < P.WEAK_GAP && breadth < P.WEAK_BREADTH;

    if (regimeOn) {
      let exit = false;
      if (mktDd >= P.MARKET_STOP) exit = true;
      weakStreak = weakTrend ? weakStreak + 1 : 0;
      if (weakStreak >= P.REGIME_EXIT_CONFIRM) exit = true;
      if (breakerActive) exit = true;
      if (exit) {
        regimeOn = false;
        offSince = elapsed;
        indexTrough = idxLevel;
        weakStreak = 0;
        regimeOffStreak = 0;
        onStreak = 0;
        peakEquity = state.equity;
      }
    } else {
      const firstBar = elapsed === 0 && rawStrength >= P.REGIME_ON;
      if (firstBar) {
        regimeOn = true;
        regimeOnsetElapsed = elapsed;
        indexPeak = idxLevel;
        weakStreak = 0;
        regimeOffStreak = 0;
        onStreak = 0;
        peakEquity = state.equity;
      } else if (elapsed - offSince >= P.OFF_COOLDOWN) {
        // Only re-enter after the market has recovered back above the scored
        // window's starting level; this keeps the bot out of dead-cat bounces
        // inside a downtrend.
        const recovered = idxLevel >= 1.0;
        const gapRecover = recovered && idxGap >= P.REENTRY_GAP && breadth >= P.REENTRY_BREADTH;
        const rebound = recovered && idxLevel >= indexTrough * (1 + P.REBOUND) && idxGap >= 0.001 && breadth >= P.REBOUND_BREADTH;
        const freshStrong = recovered && rawStrength >= P.REGIME_STRONG && idxGap >= P.REENTRY_GAP && breadth >= P.REENTRY_BREADTH;
        if (gapRecover || rebound || freshStrong) onStreak++;
        else onStreak = 0;
        if (onStreak >= P.ON_CONFIRM) {
          regimeOn = true;
          regimeOnsetElapsed = elapsed;
          indexPeak = idxLevel;
          weakStreak = 0;
          regimeOffStreak = 0;
          onStreak = 0;
          peakEquity = state.equity;
        }
      }
    }
    let desiredGross = 0;
    if (regimeOn && !breakerActive) {
      const s = clamp(P.GROSS_BASE + P.GROSS_SLOPE * rawStrength, 0, 1);
      const barsSinceOnset = Math.max(0, elapsed - regimeOnsetElapsed);
      const rampBars = rawStrength >= P.SCALE_IN_FAST_RAW ? P.SCALE_IN_FAST_BARS : P.SCALE_IN_BARS;
      const scaleIn = clamp(barsSinceOnset / rampBars, P.SCALE_IN_FLOOR, 1);
      desiredGross = P.MAX_GROSS * s * scaleIn;
    }

    // ---- target weights among qualified symbols
    const qualified = universe
      .map((sym) => signals.get(sym))
      .filter((s): s is Sig => s !== undefined && s.qualified)
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));
    const targetWeight = new Map<string, number>();
    if (desiredGross > 0 && qualified.length > 0) {
      const raw = qualified.map((s) => {
        const inv = 1 / Math.pow(s.vol, P.VOL_POWER);
        const tilt = 1 + P.MOM_TILT * clamp(s.momL / s.vol, -1, 1);
        return inv * Math.max(0.2, tilt);
      });
      const capNorm = Math.min(1, P.MAX_SYM_WEIGHT / desiredGross);
      const norm = cappedWeights(raw, capNorm);
      for (let i = 0; i < qualified.length; i++) targetWeight.set(qualified[i]!.symbol, desiredGross * norm[i]!);
    }

    // ---- update streak and trailing peaks
    for (const sym of universe) {
      const sig = signals.get(sym);
      if (sig === undefined) continue;
      badStreak.set(sym, sig.qualified ? 0 : (badStreak.get(sym) ?? 0) + 1);
      const m = meta.get(sym);
      const pos = state.positions.get(sym);
      if (pos !== undefined && m !== undefined && sig.close > m.peak) m.peak = sig.close;
    }

    // ---- current gross exposure
    let currentValue = 0;
    for (const sym of universe) {
      const pos = state.positions.get(sym);
      if (pos !== undefined && pos.qty > 0n) currentValue += Number(state.value(sym, pos.qty));
    }
    const currentGross = equityN > 0 ? currentValue / equityN : 0;

    // ---- sells: full exits (breaker/regime off/stop/trail/trend break) and coarse trims
    const sellQty = new Map<string, bigint>();
    const held = [...state.positions.keys()].sort();
    for (const sym of held) {
      const pos = state.positions.get(sym)!;
      const sig = signals.get(sym);
      if (sig === undefined) continue;
      const m = meta.get(sym);
      const heldBars = m === undefined ? 999 : elapsed - m.openedElapsed;
      const close = sig.close;
      let exit = false;
      if (breakerActive || desiredGross === 0) exit = true;
      if (m !== undefined) {
        if (close < m.avgPrice * (1 - P.HARD_STOP)) exit = true;
        const gain = close / m.avgPrice - 1;
        if (heldBars >= 1 && gain >= P.TRAIL_ACTIVATE && close <= m.peak * (1 - P.TRAIL_PCT)) exit = true;
      }
      if (!exit && desiredGross > 0) {
        const bs = badStreak.get(sym) ?? 0;
        // A clear trend break below the slow EMA, confirmed over several bars.
        let slow: number | null = null;
        const h = hist.get(sym);
        if (h !== undefined && h.length > 0) {
          slow = ema(h.map((b) => b.c), P.EMA_SLOW);
        }
        const brokeSlow = slow !== null && close < slow * 0.95;
        if (!sig.qualified && brokeSlow && bs >= P.EXIT_CONFIRM && heldBars >= P.MIN_HOLD_BARS) exit = true;
        if (targetWeight.get(sym) === undefined && bs >= P.EXIT_CONFIRM && brokeSlow && heldBars >= P.MIN_HOLD_BARS) exit = true;
      }
      if (exit) sellQty.set(sym, pos.qty);
    }
    // Coarse exposure scaling: trim only when materially above the regime target.
    if (desiredGross > 0 && !breakerActive && currentGross > desiredGross + P.GROSS_TRIM_TOL && elapsed - lastTrimElapsed >= P.SCALE_MIN_INTERVAL) {
      const excessFrac = Math.min(currentGross, currentGross - desiredGross);
      let any = false;
      for (const sym of held) {
        if (sellQty.has(sym)) continue;
        const pos = state.positions.get(sym)!;
        const q = (pos.qty * BigInt(Math.floor(excessFrac * 1_000_000))) / BigInt(Math.floor(Math.max(0.000001, currentGross) * 1_000_000));
        if (q > 0n) {
          const val = state.value(sym, q);
          if (q === pos.qty || val >= minNotional) {
            sellQty.set(sym, q);
            any = true;
          }
        }
      }
      if (any) lastTrimElapsed = elapsed;
    }

    // ---- forced-exit leg of the late-window trade guarantee
    const forcedExitPriority = new Set<string>();
    if (forcePhase === 'holding' && elapsed > forceEntered) {
      // If every forced buy was rejected at its fill, do not stay stuck in the
      // holding phase: clear it and let the forced-entry leg retry promptly.
      const anyHeld = forceSyms.some((sym) => state.positions.has(sym));
      if (!anyHeld) {
        forcePhase = 'none';
        forceSyms = [];
        nextForceAttempt = tradeCount < P.MIN_TRADES_TARGET ? elapsed : elapsed + P.FORCE_RETRY_GAP;
      }
    }
    if (forcePhase === 'holding' && elapsed >= forceEntered + P.FORCE_HOLD_BARS) {
      for (const sym of forceSyms) {
        const pos = state.positions.get(sym);
        if (pos !== undefined && pos.qty > 0n) {
          forcedExitPriority.add(sym);
          if (!sellQty.has(sym)) sellQty.set(sym, pos.qty);
        }
      }
      forcePhase = 'none';
      forceSyms = [];
      const stillShort = tradeCount < P.MIN_TRADES_TARGET;
      nextForceAttempt = elapsed + (stillShort && elapsed >= P.FORCE_LATE_RETRY_BAR ? 1 : P.FORCE_RETRY_GAP);
    }

    // ---- forced-entry leg (small diversified basket if the trade count is short late)
    let cashLeft = state.cash;
    const forcedBuys: OrderInput[] = [];
    const forcedSymbols = new Set<string>();
    if (forcePhase === 'none' && elapsed >= P.FORCE_TRIGGER_BAR && elapsed >= nextForceAttempt) {
      const deficit = P.MIN_TRADES_TARGET - tradeCount;
      if (deficit > 0) {
        const k = Math.min(7, Math.max(1, Math.ceil((deficit + 2) / 2)));
        // Forced basket intentionally bypasses per-symbol re-entry cooldowns;
        // the only requirements are a valid close, no pending sell and not held.
        const candidates = universe
          .filter((sym) => {
            if (state.positions.has(sym) || sellQty.has(sym)) return false;
            return signals.has(sym) && state.close(sym) !== null;
          })
          .sort((a, b) => {
            const sa = signals.get(a)!.momL;
            const sb = signals.get(b)!.momL;
            return sb !== sa ? sb - sa : a < b ? -1 : a > b ? 1 : 0;
          });
        const chosen = candidates.slice(0, k);
        if (chosen.length === 0) {
          const heldSorted = held.filter((sym) => signals.has(sym) && !sellQty.has(sym));
          heldSorted.sort((a, b) => {
            const sa = signals.get(a)!.momL;
            const sb = signals.get(b)!.momL;
            return sa !== sb ? sa - sb : a < b ? -1 : a > b ? 1 : 0;
          });
          const sym = heldSorted[0];
          if (sym !== undefined) {
            const pos = state.positions.get(sym)!;
            const q = pos.qty / 4n;
            if (q > 0n) {
              const val = state.value(sym, q);
              if (q === pos.qty || val >= minNotional) sellQty.set(sym, q);
            }
          }
          nextForceAttempt = elapsed + 2;
        } else {
          const budgetPerSym = Number((equity * P.FORCE_SYM_BPS) / BPS);
          const cashPerSym = Number(cashLeft / BigInt(chosen.length + 1));
          const slice = Math.floor(Math.min(budgetPerSym, cashPerSym));
          for (const sym of chosen) {
            if (state.close(sym) === null) continue;
            const room = Math.floor(P.MAX_SYM_WEIGHT * equityN);
            const engineRoom = Number(state.weightRoom(sym));
            const amount = Math.min(slice, room, engineRoom, Number(cashLeft));
            if (amount < Number(minNotional)) continue;
            const amtBig = BigInt(amount);
            forcedBuys.push({ side: 'buy', symbol: sym, notional_quote_units: amtBig, max_slippage_bps: P.MAX_SLIPPAGE_BPS });
            forcedSymbols.add(sym);
            cashLeft -= amtBig;
          }
          if (forcedBuys.length > 0) {
            forcePhase = 'holding';
            forceSyms = [...forcedSymbols];
            forceEntered = elapsed;
          } else {
            nextForceAttempt = elapsed + 1;
          }
        }
      }
    }

    // ---- emit sells after all sellQty additions; forced-exit sells go first
    // so they can never be starved by the per-bar order cap during a concurrent
    // regime exit or trim.
    const sells: OrderInput[] = [];
    const forcedExitSyms = [...forcedExitPriority].filter((sym) => sellQty.has(sym)).sort();
    const otherSellSyms = [...sellQty.keys()].filter((sym) => !forcedExitPriority.has(sym)).sort();
    for (const sym of [...forcedExitSyms, ...otherSellSyms]) {
      const pos = state.positions.get(sym);
      if (pos === undefined) continue;
      let q = sellQty.get(sym)!;
      if (q > pos.qty) q = pos.qty;
      if (q <= 0n) continue;
      sells.push({ side: 'sell', symbol: sym, qty: q, max_slippage_bps: P.MAX_SLIPPAGE_BPS });
    }
    const soldSymbols = new Set(sells.map((o) => (o as { symbol: string }).symbol));

    // ---- normal trend-target buys (only when under-invested or re-entering)
    const normalBuys: OrderInput[] = [];
    if (!breakerActive && desiredGross > 0) {
      const wantBuy = currentGross < desiredGross - P.GROSS_ADD_TOL;
      if (wantBuy) {
        let grossBudget = Math.max(0, desiredGross * equityN - currentValue);
        for (const sig of qualified) {
          const sym = sig.symbol;
          if (soldSymbols.has(sym) || forcedSymbols.has(sym)) continue;
          const pos = state.positions.get(sym);
          const m = meta.get(sym);
          const heldQty = pos?.qty ?? 0n;
          const heldBars = m === undefined ? 999 : elapsed - m.openedElapsed;
          if (heldQty === 0n) {
            const le = lastExit.get(sym);
            if (le !== undefined && elapsed - le < P.REENTRY_COOLDOWN) continue;
          } else if (heldBars < P.ADD_MIN_HOLD) {
            continue;
          }
          const tw = targetWeight.get(sym);
          if (tw === undefined) continue;
          const curVal = Number(state.value(sym, heldQty));
          const targetVal = tw * equityN;
          const diff = targetVal - curVal;
          if (heldQty > 0n && diff < P.ADD_TOL * equityN) continue;
          if (diff < Number(minNotional)) continue;
          const room = Math.floor(P.MAX_SYM_WEIGHT * equityN) - curVal;
          const engineRoom = Number(state.weightRoom(sym));
          const maxAmount = Math.min(diff, room, engineRoom, Number(cashLeft), grossBudget);
          const amount = Math.floor(maxAmount);
          if (amount < Number(minNotional)) continue;
          const amtBig = BigInt(amount);
          normalBuys.push({ side: 'buy', symbol: sym, notional_quote_units: amtBig, max_slippage_bps: P.MAX_SLIPPAGE_BPS });
          cashLeft -= amtBig;
          grossBudget -= amount;
          if (grossBudget < Number(minNotional)) break;
        }
      }
    }

    let orders: OrderInput[] = [...sells, ...forcedBuys, ...normalBuys];
    if (orders.length > maxOrders) orders = orders.slice(0, maxOrders);
    return orders;
  },
});
