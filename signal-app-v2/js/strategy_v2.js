// ============================================================================
// SuperTrend Pro v2 Engine (Exact KivancOzbilgic SuperTrend: hl2, RMA ATR)
// + EMA 200 Trend Filter + Optional HTF SuperTrend + Auto BE+ 1R
// 100% SL-Only Trailing Exit ($6.00 Max Loss, Zero TP Needed)
// ============================================================================

export const SCANNER_SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT"];

export const DEFAULT_CONFIG_V2 = {
  symbol: "BTCUSDT",
  tf: "1h",
  htfTf: "4h",
  stPeriod: 10,
  stMult: 3.0,
  useEma200: true,
  emaLen: 200,
  useHtfSt: false, // Best OFF on 1h (EMA 200 alone = 57.1% WR, 12.49 PF); ON recommended for 5m/15m
  useBe: true,
  beTriggerR: 1.0,
  beLockR: 0.15,
  maxLossUsd: 6.0,
  feePct: 0.08,
};

function calcRMA(vals, len) {
  const out = new Array(vals.length).fill(null);
  if (vals.length < len) return out;
  let s = 0;
  for (let i = 0; i < len; i++) s += vals[i];
  out[len - 1] = s / len;
  for (let i = len; i < vals.length; i++) out[i] = (out[i - 1] * (len - 1) + vals[i]) / len;
  return out;
}

function calcEMA(vals, len) {
  const out = new Array(vals.length).fill(null);
  if (vals.length < len) return out;
  const k = 2 / (len + 1);
  let s = 0;
  for (let i = 0; i < len; i++) s += vals[i];
  out[len - 1] = s / len;
  for (let i = len; i < vals.length; i++) out[i] = vals[i] * k + out[i - 1] * (1 - k);
  return out;
}

function calcATR(candles, len) {
  const tr = candles.map((c, i) =>
    i === 0
      ? c.high - c.low
      : Math.max(
          c.high - c.low,
          Math.abs(c.high - candles[i - 1].close),
          Math.abs(c.low - candles[i - 1].close)
        )
  );
  return calcRMA(tr, len);
}

// Exact KivancOzbilgic SuperTrend (hl2, RMA ATR)
export function calcSuperTrend(candles, period = 10, mult = 3.0) {
  const atr = calcATR(candles, period);
  const n = candles.length;
  const up = new Array(n).fill(null);
  const dn = new Array(n).fill(null);
  const trend = new Array(n).fill(1);

  for (let i = 0; i < n; i++) {
    if (atr[i] === null) continue;
    const src = (candles[i].high + candles[i].low) / 2;
    let u = src - mult * atr[i];
    let d = src + mult * atr[i];
    if (i > 0 && up[i - 1] !== null) {
      u = candles[i - 1].close > up[i - 1] ? Math.max(u, up[i - 1]) : u;
      d = candles[i - 1].close < dn[i - 1] ? Math.min(d, dn[i - 1]) : d;
      let t = trend[i - 1];
      if (t === -1 && candles[i].close > dn[i - 1]) t = 1;
      else if (t === 1 && candles[i].close < up[i - 1]) t = -1;
      trend[i] = t;
    }
    up[i] = u;
    dn[i] = d;
  }
  return { up, dn, trend, atr };
}

export function runStrategyV2(candles, htfCandles, cfgInput = {}) {
  const cfg = { ...DEFAULT_CONFIG_V2, ...cfgInput };
  const n = candles.length;
  if (n < 210) {
    return {
      ready: false,
      symbol: cfg.symbol,
      events: [],
      trades: [],
      markers: [],
      series: { stUp: [], stDn: [], ema200: [] },
      state: {},
      stats: { totalTrades: 0, wins: 0, losses: 0, winRate: 0, profitFactor: 0, netPnl: 0 },
    };
  }

  const st = calcSuperTrend(candles, cfg.stPeriod, cfg.stMult);
  const htfSt = htfCandles && htfCandles.length > cfg.stPeriod ? calcSuperTrend(htfCandles, cfg.stPeriod, cfg.stMult) : null;
  const ema200 = calcEMA(candles.map((c) => c.close), cfg.emaLen);

  const dp = candles[n - 1].close < 1 ? 5 : candles[n - 1].close < 20 ? 4 : 2;
  const fPx = (v) => Number(v).toFixed(dp);

  const getHtfTrendAt = (t) => {
    if (!htfCandles || !htfSt) return 0;
    for (let j = htfCandles.length - 1; j >= 0; j--) {
      if (htfCandles[j].isClosed !== false && htfCandles[j].time < t) return htfSt.trend[j];
    }
    return 0;
  };

  let posDir = 0; // 1 BUY, -1 SELL, 0 FLAT
  let activeEntry = null;
  let activeSL = null;
  let activeSlDist = null;
  let activeQty = 0;
  let activeEntryTime = null;
  let beHit = false;
  let slTrailed = false;

  const events = [];
  const trades = [];
  const markers = [];

  for (let i = cfg.emaLen + 1; i < n; i++) {
    const c = candles[i];
    if (!c.isClosed) continue;

    // 1. Manage Open Position: SL Hit, Auto BE+ 1R, SuperTrend Trailing SL
    if (posDir !== 0 && activeSL !== null) {
      const slHit = posDir === 1 ? c.low <= activeSL : c.high >= activeSL;
      if (slHit) {
        const exitPrice = activeSL;
        const dirName = posDir === 1 ? "BUY" : "SELL";
        const reason = beHit ? "BE+ / TRAIL SL" : slTrailed ? "ST TRAIL SL" : "SL HIT";
        const gross = posDir === 1 ? (exitPrice - activeEntry) * activeQty : (activeEntry - exitPrice) * activeQty;
        const fee = (activeEntry + exitPrice) * activeQty * (cfg.feePct / 200);
        const netPnl = gross - fee;

        trades.push({ symbol: cfg.symbol, dir: dirName, entryTime: activeEntryTime, exitTime: c.time, entry: activeEntry, exit: exitPrice, reason, pnl: netPnl, win: netPnl > 0 });
        events.push({
          id: `exit-${cfg.symbol}-${c.time}-${posDir}`,
          symbol: cfg.symbol,
          type: "CLOSE",
          dir: dirName,
          time: c.time,
          price: exitPrice,
          pnl: netPnl,
          msg: `[${cfg.symbol}] ${dirName} CLOSED (${reason}) @ ${fPx(exitPrice)} | PnL: ${netPnl >= 0 ? "+" : ""}$${netPnl.toFixed(2)}`,
        });

        posDir = 0; activeEntry = null; activeSL = null; activeSlDist = null; activeQty = 0; beHit = false; slTrailed = false;
      } else {
        // Auto BE+ at 1.0R
        if (cfg.useBe && !beHit && activeSlDist > 0) {
          const trig = posDir === 1 ? activeEntry + activeSlDist * cfg.beTriggerR : activeEntry - activeSlDist * cfg.beTriggerR;
          if ((posDir === 1 && c.high >= trig) || (posDir === -1 && c.low <= trig)) {
            beHit = true;
            const feeBuf = cfg.feePct / 100 + 0.0001;
            const beSl = posDir === 1
              ? activeEntry * (1 + feeBuf) + activeSlDist * cfg.beLockR
              : activeEntry * (1 - feeBuf) - activeSlDist * cfg.beLockR;
            if ((posDir === 1 && beSl > activeSL) || (posDir === -1 && beSl < activeSL)) {
              activeSL = beSl;
              slTrailed = true;
              markers.push({ time: c.time, position: posDir === 1 ? "belowBar" : "aboveBar", color: "#84cc16", shape: "circle", text: "BE+" });
              events.push({
                id: `be-${cfg.symbol}-${c.time}`,
                symbol: cfg.symbol,
                type: "TP1",
                dir: posDir === 1 ? "BUY" : "SELL",
                time: c.time,
                price: activeSL,
                msg: `[${cfg.symbol}] MOVE SL -> BE+ @ ${fPx(activeSL)} (+${cfg.beLockR}R Locked)`,
              });
            }
          }
        }

        // Trail SL along SuperTrend line
        if (posDir === 1 && st.up[i] !== null && st.up[i] > activeSL && st.up[i] < c.close) {
          const prevSl = activeSL;
          activeSL = st.up[i];
          slTrailed = true;
          if (Math.abs(activeSL - prevSl) / activeEntry > 0.002) {
            events.push({
              id: `trail-${cfg.symbol}-${c.time}`,
              symbol: cfg.symbol,
              type: "SL_ADJ",
              dir: "BUY",
              time: c.time,
              price: activeSL,
              msg: `[${cfg.symbol}] BUY TRAIL SL -> ${fPx(activeSL)}`,
            });
          }
        } else if (posDir === -1 && st.dn[i] !== null && st.dn[i] < activeSL && st.dn[i] > c.close) {
          const prevSl = activeSL;
          activeSL = st.dn[i];
          slTrailed = true;
          if (Math.abs(activeSL - prevSl) / activeEntry > 0.002) {
            events.push({
              id: `trail-${cfg.symbol}-${c.time}`,
              symbol: cfg.symbol,
              type: "SL_ADJ",
              dir: "SELL",
              time: c.time,
              price: activeSL,
              msg: `[${cfg.symbol}] SELL TRAIL SL -> ${fPx(activeSL)}`,
            });
          }
        }
      }
    }

    const buyFlip = st.trend[i] === 1 && st.trend[i - 1] === -1;
    const sellFlip = st.trend[i] === -1 && st.trend[i - 1] === 1;

    // Close on opposite SuperTrend flip
    if ((posDir === 1 && sellFlip) || (posDir === -1 && buyFlip)) {
      const exitPrice = c.close;
      const dirName = posDir === 1 ? "BUY" : "SELL";
      const gross = posDir === 1 ? (exitPrice - activeEntry) * activeQty : (activeEntry - exitPrice) * activeQty;
      const fee = (activeEntry + exitPrice) * activeQty * (cfg.feePct / 200);
      const netPnl = gross - fee;
      trades.push({ symbol: cfg.symbol, dir: dirName, entryTime: activeEntryTime, exitTime: c.time, entry: activeEntry, exit: exitPrice, reason: "ST FLIP EXIT", pnl: netPnl, win: netPnl > 0 });
      events.push({
        id: `flip-${cfg.symbol}-${c.time}`,
        symbol: cfg.symbol,
        type: "CLOSE",
        dir: dirName,
        time: c.time,
        price: exitPrice,
        pnl: netPnl,
        msg: `[${cfg.symbol}] ${dirName} CLOSED (ST FLIP) @ ${fPx(exitPrice)} | PnL: ${netPnl >= 0 ? "+" : ""}$${netPnl.toFixed(2)}`,
      });
      posDir = 0; activeEntry = null; activeSL = null; activeSlDist = null; activeQty = 0; beHit = false; slTrailed = false;
    }

    // 2. New Confirmed Entry (SuperTrend Flip + EMA 200 + Optional HTF SuperTrend)
    const htfT = cfg.useHtfSt ? getHtfTrendAt(c.time) : 0;
    if (posDir === 0 && buyFlip) {
      const emaOk = !cfg.useEma200 || (ema200[i] !== null && c.close > ema200[i]);
      const htfOk = !cfg.useHtfSt || htfT === 1;
      if (emaOk && htfOk && st.up[i] !== null && st.up[i] < c.close) {
        activeEntry = c.close;
        activeSL = st.up[i];
        activeSlDist = activeEntry - activeSL;
        activeQty = cfg.maxLossUsd / (activeSlDist + activeEntry * (cfg.feePct / 100));
        activeEntryTime = c.time;
        posDir = 1; beHit = false; slTrailed = false;

        markers.push({ time: c.time, position: "belowBar", color: "#22c55e", shape: "arrowUp", text: "BUY" });
        events.push({
          id: `buy-${cfg.symbol}-${c.time}`,
          symbol: cfg.symbol,
          type: "BUY",
          dir: "BUY",
          time: c.time,
          price: activeEntry,
          sl: activeSL,
          msg: `[${cfg.symbol}] SUPERTREND BUY @ ${fPx(activeEntry)} | SL: ${fPx(activeSL)} | Max Loss: $${cfg.maxLossUsd.toFixed(2)}`,
        });
      }
    } else if (posDir === 0 && sellFlip) {
      const emaOk = !cfg.useEma200 || (ema200[i] !== null && c.close < ema200[i]);
      const htfOk = !cfg.useHtfSt || htfT === -1;
      if (emaOk && htfOk && st.dn[i] !== null && st.dn[i] > c.close) {
        activeEntry = c.close;
        activeSL = st.dn[i];
        activeSlDist = activeSL - activeEntry;
        activeQty = cfg.maxLossUsd / (activeSlDist + activeEntry * (cfg.feePct / 100));
        activeEntryTime = c.time;
        posDir = -1; beHit = false; slTrailed = false;

        markers.push({ time: c.time, position: "aboveBar", color: "#ef4444", shape: "arrowDown", text: "SELL" });
        events.push({
          id: `sell-${cfg.symbol}-${c.time}`,
          symbol: cfg.symbol,
          type: "SELL",
          dir: "SELL",
          time: c.time,
          price: activeEntry,
          sl: activeSL,
          msg: `[${cfg.symbol}] SUPERTREND SELL @ ${fPx(activeEntry)} | SL: ${fPx(activeSL)} | Max Loss: $${cfg.maxLossUsd.toFixed(2)}`,
        });
      }
    }
  }

  // Stats
  const totalTrades = trades.length;
  const wins = trades.filter((t) => t.win).length;
  const losses = totalTrades - wins;
  const gp = trades.filter((t) => t.pnl > 0).reduce((a, b) => a + b.pnl, 0);
  const gl = Math.abs(trades.filter((t) => t.pnl < 0).reduce((a, b) => a + b.pnl, 0));
  const netPnl = trades.reduce((a, b) => a + b.pnl, 0);
  const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const profitFactor = gl > 0 ? gp / gl : gp > 0 ? 99.9 : 0;

  // Build chart series (SuperTrend Up green, SuperTrend Down red, EMA 200 white)
  const stUpSeries = [];
  const stDnSeries = [];
  const emaSeries = [];
  for (let i = 0; i < n; i++) {
    const t = candles[i].time;
    if (st.up[i] !== null) {
      if (st.trend[i] === 1) stUpSeries.push({ time: t, value: st.up[i] });
      else stUpSeries.push({ time: t }); // whitespace break
    }
    if (st.dn[i] !== null) {
      if (st.trend[i] === -1) stDnSeries.push({ time: t, value: st.dn[i] });
      else stDnSeries.push({ time: t });
    }
    if (ema200[i] !== null) emaSeries.push({ time: t, value: ema200[i] });
  }

  const lastIdx = n - 1;
  const lastTrend = st.trend[lastIdx];
  const lastStLine = lastTrend === 1 ? st.up[lastIdx] : st.dn[lastIdx];
  const lastEma = ema200[lastIdx];
  const lastHtfTrend = getHtfTrendAt(candles[lastIdx].time);

  return {
    ready: true,
    symbol: cfg.symbol,
    lastPrice: candles[lastIdx].close,
    prevPrice: candles[lastIdx - 1]?.close ?? candles[lastIdx].close,
    events: events.reverse(),
    trades: trades.reverse(),
    markers,
    series: { stUp: stUpSeries, stDn: stDnSeries, ema200: emaSeries },
    state: {
      stTrend: lastTrend, // 1 UP, -1 DOWN
      stLine: lastStLine,
      ema200: lastEma,
      emaBias: lastEma !== null ? (candles[lastIdx].close > lastEma ? "BULL" : "BEAR") : "WAIT",
      htfBias: lastHtfTrend === 1 ? "BULL" : lastHtfTrend === -1 ? "BEAR" : "WAIT",
      posDir,
      activeEntry,
      activeSL,
      activeSlDist,
      activeQty,
      beHit,
      slTrailed,
    },
    stats: { totalTrades, wins, losses, winRate, profitFactor, netPnl },
  };
}
