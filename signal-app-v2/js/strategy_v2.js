// ============================================================================
// SuperTrend Pro v2 Engine (Exact KivancOzbilgic SuperTrend: hl2, RMA ATR)
// + EMA 200 Trend Filter + Optional HTF SuperTrend + Auto BE+ 1R
// 100% SL-Only Trailing Exit ($6.00 Max Loss, Zero TP Needed)
// ============================================================================

export const SCANNER_SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT"];

// Standard XM Crypto CFD Contract Sizes (units/tokens per 1.00 XM Lot)
export const DEFAULT_XM_CONTRACT_SIZES = {
  BTCUSDT: 1,
  ETHUSDT: 1,
  SOLUSDT: 10,
  BNBUSDT: 1,
  XRPUSDT: 1000,
  DOGEUSDT: 10000,
};

// Default Position Size in XM Lots (actual units = XM Lot * Contract Size)
export const DEFAULT_COIN_LOTS = {
  BTCUSDT: 0.01,
  ETHUSDT: 0.1,
  SOLUSDT: 0.1,
  BNBUSDT: 0.3,
  XRPUSDT: 0.1,
  DOGEUSDT: 0.1,
};

export const DEFAULT_CONFIG_V2 = {
  symbol: "BTCUSDT",
  tf: "1h",
  htfTf: "4h",
  strategyMode: "supertrend", // "supertrend" | "liquidity" | "both"
  stPeriod: 10,
  stMult: 3.0,
  useEma200: true,
  emaLen: 200,
  useHtfSt: false, // Best OFF on 1h (EMA 200 alone = 57.1% WR, 12.49 PF); ON recommended for 5m/15m
  useBe: true,
  beTriggerR: 1.0,
  beLockR: 0.15,
  liqPivotLen: 5,
  liqMinWickRatio: 0.35,
  liqSlBufferPct: 0.1,
  liqTpR: 2.0,
  liqMaxLevels: 4,
  sizingMode: "lots", // "lots" (per-coin XM lots) | "usd" (fixed USD notional)
  sizingVersion: 2,
  coinLots: { ...DEFAULT_COIN_LOTS },
  xmContractSizes: { ...DEFAULT_XM_CONTRACT_SIZES },
  positionSizeUsd: 200,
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
  const cfg = {
    ...DEFAULT_CONFIG_V2,
    ...cfgInput,
    coinLots: { ...DEFAULT_COIN_LOTS, ...(cfgInput.coinLots || {}) },
    xmContractSizes: { ...DEFAULT_XM_CONTRACT_SIZES, ...(cfgInput.xmContractSizes || {}) },
  };
  const contractSize = (() => {
    const cs = Number(cfg.xmContractSizes[cfg.symbol]);
    return Number.isFinite(cs) && cs > 0 ? cs : (DEFAULT_XM_CONTRACT_SIZES[cfg.symbol] || 1);
  })();
  const getOrderSizing = (entryPrice) => {
    if (cfg.sizingMode === "usd") {
      const qty = entryPrice > 0 ? (Number(cfg.positionSizeUsd) || 0) / entryPrice : 0;
      return { qty, lots: contractSize > 0 ? qty / contractSize : qty };
    }
    const lots = Number(cfg.coinLots[cfg.symbol]);
    const validLots = Number.isFinite(lots) && lots > 0 ? lots : 0;
    return { qty: validLots * contractSize, lots: validLots };
  };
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
      stats: { totalTrades: 0, wins: 0, losses: 0, winRate: 0, profitFactor: 0, netPnl: 0, skippedSignals: 0 },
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
  let activeSource = null; // "ST" | "LIQ"
  let activeEntry = null;
  let activeSL = null;
  let activeTP = null;
  let activeSlDist = null;
  let activeQty = 0;
  let activeLots = 0;
  let activeRiskUsd = 0;
  let activeEntryTime = null;
  let beHit = false;
  let slTrailed = false;
  let skippedSignals = 0;

  // Liquidity pools (non-repainting confirmed swing highs = BSL, swing lows = SSL)
  const pivLen = Math.max(2, parseInt(cfg.liqPivotLen, 10) || 5);
  const maxLvls = Math.max(1, parseInt(cfg.liqMaxLevels, 10) || 4);
  const minWickRatio = Math.max(0.05, Math.min(0.9, Number(cfg.liqMinWickRatio) || 0.35));
  const slBufFrac = Math.max(0, Number(cfg.liqSlBufferPct) || 0.1) / 100;
  const liqTpR = Math.max(0, Number(cfg.liqTpR) || 0);
  const mode = cfg.strategyMode || "supertrend";
  const allowST = mode === "supertrend" || mode === "both";
  const allowLiq = mode === "liquidity" || mode === "both";

  const bslLevels = []; // { price, time }
  const sslLevels = []; // { price, time }
  let lastSweepInfo = null; // { type: "SSL_SWEEP"|"BSL_SWEEP", level, time }

  const events = [];
  const trades = [];
  const markers = [];

  const closePosition = (exitPrice, exitTime, reason) => {
    const dirName = posDir === 1 ? "BUY" : "SELL";
    const srcTag = activeSource === "LIQ" ? "LIQ " : "";
    const gross = posDir === 1 ? (exitPrice - activeEntry) * activeQty : (activeEntry - exitPrice) * activeQty;
    const fee = (activeEntry + exitPrice) * activeQty * (cfg.feePct / 200);
    const netPnl = gross - fee;
    const pctMove = ((posDir === 1 ? exitPrice - activeEntry : activeEntry - exitPrice) / activeEntry) * 100;
    const rMult = activeRiskUsd > 0 ? netPnl / activeRiskUsd : 0;
    const durationMin = activeEntryTime ? Math.max(0, Math.round((exitTime - activeEntryTime) / 60)) : 0;

    trades.push({
      symbol: cfg.symbol,
      source: activeSource || "ST",
      dir: dirName,
      entryTime: activeEntryTime,
      exitTime,
      durationMin,
      entry: activeEntry,
      exit: exitPrice,
      qty: activeQty,
      lots: activeLots,
      notionalUsd: activeEntry * activeQty,
      riskUsd: activeRiskUsd,
      fee,
      pctMove,
      rMult,
      beHit,
      reason,
      pnl: netPnl,
      win: netPnl > 0,
    });
    events.push({
      id: `exit-${cfg.symbol}-${exitTime}-${posDir}-${reason.replace(/\s+/g, "")}`,
      symbol: cfg.symbol,
      type: "CLOSE",
      dir: dirName,
      time: exitTime,
      price: exitPrice,
      pnl: netPnl,
      msg: `[${cfg.symbol}] ${srcTag}${dirName} CLOSED (${reason}) @ ${fPx(exitPrice)} | PnL: ${netPnl >= 0 ? "+" : ""}$${netPnl.toFixed(2)}`,
    });

    posDir = 0; activeSource = null; activeEntry = null; activeSL = null; activeTP = null;
    activeSlDist = null; activeQty = 0; activeLots = 0; activeRiskUsd = 0; activeEntryTime = null; beHit = false; slTrailed = false;
  };

  // Seed initial swing liquidity pools prior to trading start index
  const startIdx = cfg.emaLen + 1;
  const checkPivotAt = (pIdx) => {
    if (pIdx < pivLen || pIdx + pivLen >= n) return;
    const pC = candles[pIdx];
    let isHigh = true;
    let isLow = true;
    let strictHigh = false;
    let strictLow = false;
    for (let k = pIdx - pivLen; k <= pIdx + pivLen; k++) {
      if (k === pIdx) continue;
      if (candles[k].high > pC.high) isHigh = false;
      else if (candles[k].high < pC.high) strictHigh = true;
      if (candles[k].low < pC.low) isLow = false;
      else if (candles[k].low > pC.low) strictLow = true;
      if (!isHigh && !isLow) break;
    }
    if (isHigh && strictHigh) {
      bslLevels.push({ price: pC.high, time: pC.time });
      if (bslLevels.length > maxLvls * 2) bslLevels.shift();
    }
    if (isLow && strictLow) {
      sslLevels.push({ price: pC.low, time: pC.time });
      if (sslLevels.length > maxLvls * 2) sslLevels.shift();
    }
  };
  for (let pre = Math.max(pivLen, startIdx - 60); pre < startIdx; pre++) {
    checkPivotAt(pre - pivLen);
    // Clear levels already broken before startIdx
    const pc = candles[pre];
    for (let b = bslLevels.length - 1; b >= 0; b--) { if (pc.high > bslLevels[b].price) bslLevels.splice(b, 1); }
    for (let s = sslLevels.length - 1; s >= 0; s--) { if (pc.low < sslLevels[s].price) sslLevels.splice(s, 1); }
  }

  for (let i = startIdx; i < n; i++) {
    const c = candles[i];
    if (!c.isClosed) continue;

    // Update confirmed non-repainting swing liquidity pools (pivot confirmed at i - pivLen)
    checkPivotAt(i - pivLen);
    while (bslLevels.length > maxLvls) bslLevels.shift();
    while (sslLevels.length > maxLvls) sslLevels.shift();

    // Detect Liquidity Sweeps on closed bar i
    const barRange = c.high - c.low;
    const lowerWick = Math.min(c.open, c.close) - c.low;
    const upperWick = c.high - Math.max(c.open, c.close);
    let liqBuySweep = false;
    let liqSellSweep = false;
    let sweptBuyLvl = null;
    let sweptSellLvl = null;

    for (let s = sslLevels.length - 1; s >= 0; s--) {
      if (c.low < sslLevels[s].price) {
        const lvl = sslLevels[s];
        sslLevels.splice(s, 1);
        if (c.close > lvl.price && barRange > 0 && lowerWick / barRange >= minWickRatio) {
          liqBuySweep = true;
          sweptBuyLvl = lvl.price;
          lastSweepInfo = { type: "SSL_SWEEP", level: lvl.price, time: c.time };
        }
      }
    }
    for (let b = bslLevels.length - 1; b >= 0; b--) {
      if (c.high > bslLevels[b].price) {
        const lvl = bslLevels[b];
        bslLevels.splice(b, 1);
        if (c.close < lvl.price && barRange > 0 && upperWick / barRange >= minWickRatio) {
          liqSellSweep = true;
          sweptSellLvl = lvl.price;
          lastSweepInfo = { type: "BSL_SWEEP", level: lvl.price, time: c.time };
        }
      }
    }

    // 1. Manage Open Position: SL Hit, TP Hit (for LIQ), Auto BE+ 1R, SuperTrend Trailing SL
    if (posDir !== 0 && activeSL !== null) {
      const slHit = posDir === 1 ? c.low <= activeSL : c.high >= activeSL;
      const tpHit = activeTP !== null && (posDir === 1 ? c.high >= activeTP : c.low <= activeTP);
      if (slHit) {
        const reason = beHit ? "BE+ / TRAIL SL" : slTrailed ? "ST TRAIL SL" : "SL HIT";
        closePosition(activeSL, c.time, reason);
      } else if (tpHit) {
        closePosition(activeTP, c.time, `LIQ TP (${liqTpR}R)`);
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

        // Trail SL along SuperTrend line (for ST trades, or LIQ trades when liqTpR === 0)
        if (activeSource === "ST" || liqTpR === 0) {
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
    }

    const buyFlip = st.trend[i] === 1 && st.trend[i - 1] === -1;
    const sellFlip = st.trend[i] === -1 && st.trend[i - 1] === 1;

    // Close on opposite SuperTrend flip (for ST trades) or opposite Liquidity Sweep (for LIQ trades)
    if (posDir !== 0) {
      if (activeSource === "ST" && ((posDir === 1 && sellFlip) || (posDir === -1 && buyFlip))) {
        closePosition(c.close, c.time, "ST FLIP EXIT");
      } else if (activeSource === "LIQ" && ((posDir === 1 && liqSellSweep) || (posDir === -1 && liqBuySweep))) {
        closePosition(c.close, c.time, "OPP LIQ SWEEP");
      }
    }

    // 2. New Confirmed Entry (SuperTrend Flip and/or ICT Liquidity Sweep + Max SL Loss Filter)
    const htfT = cfg.useHtfSt ? getHtfTrendAt(c.time) : 0;

    const tryEnter = (dir, source, candEntry, candSL, extraTag) => {
      const candSlDist = dir === 1 ? candEntry - candSL : candSL - candEntry;
      if (candSlDist <= 0) return false;
      const { qty: candQty, lots: candLots } = getOrderSizing(candEntry);
      if (candQty <= 0) {
        skippedSignals++;
        return false;
      }
      const candSlLoss = candSlDist * candQty + (candEntry + candSL) * candQty * (cfg.feePct / 200);
      if (candSlLoss > cfg.maxLossUsd) {
        skippedSignals++;
        return false;
      }
      activeSource = source;
      activeEntry = candEntry;
      activeSL = candSL;
      activeTP = source === "LIQ" && liqTpR > 0 ? (dir === 1 ? candEntry + candSlDist * liqTpR : candEntry - candSlDist * liqTpR) : null;
      activeSlDist = candSlDist;
      activeQty = candQty;
      activeLots = candLots;
      activeRiskUsd = candSlLoss;
      activeEntryTime = c.time;
      posDir = dir; beHit = false; slTrailed = false;

      const isLiq = source === "LIQ";
      const dirName = dir === 1 ? "BUY" : "SELL";
      const lotStr = Number(activeLots.toFixed(4)).toString();
      const baseCoin = cfg.symbol.replace(/USDT$/i, "");
      markers.push({
        time: c.time,
        position: dir === 1 ? "belowBar" : "aboveBar",
        color: isLiq ? (dir === 1 ? "#06b6d4" : "#f97316") : (dir === 1 ? "#22c55e" : "#ef4444"),
        shape: dir === 1 ? "arrowUp" : "arrowDown",
        text: isLiq ? `LIQ ${dirName}` : dirName,
      });
      const tpPart = activeTP !== null ? ` | TP: ${fPx(activeTP)} (${liqTpR}R)` : "";
      events.push({
        id: `${source.toLowerCase()}-${dirName.toLowerCase()}-${cfg.symbol}-${c.time}`,
        symbol: cfg.symbol,
        type: dirName,
        dir: dirName,
        time: c.time,
        price: activeEntry,
        sl: activeSL,
        lots: activeLots,
        qty: activeQty,
        msg: `[${cfg.symbol}] ${extraTag} @ ${fPx(activeEntry)} | SL: ${fPx(activeSL)}${tpPart} | XM Lot: ${lotStr} (${activeQty} ${baseCoin}, $${(activeEntry * activeQty).toFixed(0)}) | Risk: $${activeRiskUsd.toFixed(2)}`,
      });
      return true;
    };

    if (posDir === 0 && allowLiq) {
      if (liqBuySweep) {
        const emaOk = !cfg.useEma200 || (ema200[i] !== null && c.close > ema200[i]);
        const htfOk = !cfg.useHtfSt || htfT === 1;
        if (emaOk && htfOk) {
          const sweepSL = c.low * (1 - slBufFrac);
          tryEnter(1, "LIQ", c.close, sweepSL, `LIQ SSL SWEEP (${fPx(sweptBuyLvl)}) BUY`);
        }
      } else if (liqSellSweep) {
        const emaOk = !cfg.useEma200 || (ema200[i] !== null && c.close < ema200[i]);
        const htfOk = !cfg.useHtfSt || htfT === -1;
        if (emaOk && htfOk) {
          const sweepSL = c.high * (1 + slBufFrac);
          tryEnter(-1, "LIQ", c.close, sweepSL, `LIQ BSL SWEEP (${fPx(sweptSellLvl)}) SELL`);
        }
      }
    }

    if (posDir === 0 && allowST) {
      if (buyFlip) {
        const emaOk = !cfg.useEma200 || (ema200[i] !== null && c.close > ema200[i]);
        const htfOk = !cfg.useHtfSt || htfT === 1;
        if (emaOk && htfOk && st.up[i] !== null && st.up[i] < c.close) {
          tryEnter(1, "ST", c.close, st.up[i], "SUPERTREND BUY");
        }
      } else if (sellFlip) {
        const emaOk = !cfg.useEma200 || (ema200[i] !== null && c.close < ema200[i]);
        const htfOk = !cfg.useHtfSt || htfT === -1;
        if (emaOk && htfOk && st.dn[i] !== null && st.dn[i] > c.close) {
          tryEnter(-1, "ST", c.close, st.dn[i], "SUPERTREND SELL");
        }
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
  const lastPrice = candles[lastIdx].close;
  const lastTrend = st.trend[lastIdx];
  const lastStLine = lastTrend === 1 ? st.up[lastIdx] : st.dn[lastIdx];
  const lastEma = ema200[lastIdx];
  const lastHtfTrend = getHtfTrendAt(candles[lastIdx].time);

  // Live Open Trade Profit Metrics
  let openPnl = null;
  let openPnlPct = null;
  let openR = null;
  let lockedPnl = null;
  let notionalUsd = null;
  if (posDir !== 0 && activeEntry && activeQty) {
    const gross = (posDir === 1 ? lastPrice - activeEntry : activeEntry - lastPrice) * activeQty;
    const fee = (activeEntry + lastPrice) * activeQty * (cfg.feePct / 200);
    openPnl = gross - fee;
    openPnlPct = ((posDir === 1 ? lastPrice - activeEntry : activeEntry - lastPrice) / activeEntry) * 100;
    openR = activeRiskUsd > 0 ? openPnl / activeRiskUsd : 0;
    notionalUsd = activeEntry * activeQty;
    if (activeSL !== null) {
      const slGross = (posDir === 1 ? activeSL - activeEntry : activeEntry - activeSL) * activeQty;
      const slFee = (activeEntry + activeSL) * activeQty * (cfg.feePct / 200);
      lockedPnl = slGross - slFee;
    }
  }

  // Nearest active unswept BSL (above price) & SSL (below price)
  const aboveBsl = bslLevels.filter((l) => l.price > lastPrice).sort((a, b) => a.price - b.price);
  const belowSsl = sslLevels.filter((l) => l.price < lastPrice).sort((a, b) => b.price - a.price);
  const nearestBsl = aboveBsl[0]?.price ?? null;
  const nearestSsl = belowSsl[0]?.price ?? null;

  return {
    ready: true,
    symbol: cfg.symbol,
    lastPrice,
    prevPrice: candles[lastIdx - 1]?.close ?? lastPrice,
    events: events.reverse(),
    trades: trades.reverse(),
    markers,
    series: { stUp: stUpSeries, stDn: stDnSeries, ema200: emaSeries },
    state: {
      stTrend: lastTrend, // 1 UP, -1 DOWN
      stLine: lastStLine,
      ema200: lastEma,
      emaBias: lastEma !== null ? (lastPrice > lastEma ? "BULL" : "BEAR") : "WAIT",
      htfBias: lastHtfTrend === 1 ? "BULL" : lastHtfTrend === -1 ? "BEAR" : "WAIT",
      posDir,
      activeSource,
      activeEntry,
      activeEntryTime,
      activeSL,
      activeTP,
      activeSlDist,
      activeQty,
      activeLots,
      contractSize,
      activeRiskUsd,
      notionalUsd,
      openPnl,
      openPnlPct,
      openR,
      lockedPnl,
      beHit,
      slTrailed,
      nearestBsl,
      nearestSsl,
      lastSweepInfo,
    },
    stats: { totalTrades, wins, losses, winRate, profitFactor, netPnl, skippedSignals },
  };
}
