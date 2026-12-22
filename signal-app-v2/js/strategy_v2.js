// ============================================================================
// SuperTrend Pro v2 Engine (Exact KivancOzbilgic SuperTrend: hl2, RMA ATR)
// + EMA 200 Trend Filter + Optional HTF SuperTrend + Auto BE+ 1R
// 100% SL-Only Trailing Exit ($6.00 Max Loss, Zero TP Needed)
// ============================================================================

// Paused: "BNBUSDT", "GOLD", "US500"
export const SCANNER_SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT"];
export const MT5_FEED_SYMBOLS = [];

// Standard XM CFD Contract Sizes (units/tokens per 1.00 XM Lot)
export const DEFAULT_XM_CONTRACT_SIZES = {
  BTCUSDT: 1,
  ETHUSDT: 1,
  SOLUSDT: 10,
  BNBUSDT: 1,
  XRPUSDT: 1000,
  DOGEUSDT: 10000,
  GOLD: 100,
  US500: 1,
};

// Typical XM Standard Account CFD Spread (%) — used for XM Spread Guard & true risk sizing
export const DEFAULT_XM_SPREAD_PCT = {
  BTCUSDT: 0.06,
  ETHUSDT: 0.12,
  SOLUSDT: 0.65,
  BNBUSDT: 0.25,
  XRPUSDT: 0.60,
  DOGEUSDT: 1.20,
  GOLD: 0.015,
  US500: 0.015,
};

// Default Position Size in XM Lots (actual units = XM Lot * Contract Size)
export const DEFAULT_COIN_LOTS = {
  BTCUSDT: 0.01,
  ETHUSDT: 0.1,
  SOLUSDT: 0.1,
  BNBUSDT: 0.3,
  XRPUSDT: 0.1,
  DOGEUSDT: 0.1,
  GOLD: 0.01,
  US500: 0.1,
};

export const DEFAULT_CONFIG_V2 = {
  symbol: "BTCUSDT",
  tf: "1h",
  htfTf: "4h",
  strategyMode: "supertrend", // "supertrend" | "liquidity" | "both"
  stPeriod: 10,
  stMult: 3.0,
  useEma200: false,
  emaLen: 200,
  useHtfSt: false, // Best OFF on 1h; ON recommended for 5m/15m
  useVolConfirm: true, // Require volume >= volMult * SMA20 on SuperTrend entries
  volMult: 1.5,
  useSessionFilter: true, // Trade only during active London/NY hours (UTC)
  sessionStartUtc: 12,
  sessionEndUtc: 24,
  useAdxFilter: false, // Optional ADX >= adxMin & +DI/-DI alignment chop filter
  adxMin: 20,
  useStreakGuard: true, // Pause coin for streakCooldownBars after maxLossStreak consecutive losses
  maxLossStreak: 2,
  streakCooldownBars: 24,
  useBe: true,
  beTriggerR: 1.0,
  beLockR: 0.2,
  stTpMode: "liq", // "trail" | "fixed_r" | "liq" | "climax"
  stTpR: 0, // 0 = Trail SL Only; >0 = Fixed Target TP (R) + ST Trail SL + Auto BE+
  liqTpMinR: 1.25, // Minimum R distance when picking Next BSL/SSL Liquidity Pool TP
  liqPivotLen: 5,
  liqMinWickRatio: 0.35,
  liqSlBufferPct: 0.1,
  liqTpR: 2.5,
  liqMaxLevels: 4,
  sizingMode: "risk", // "risk" (auto XM lots for target $ risk) | "lots" (per-coin XM lots) | "usd" (fixed USD notional)
  sizingVersion: 6,
  coinLots: { ...DEFAULT_COIN_LOTS },
  xmContractSizes: { ...DEFAULT_XM_CONTRACT_SIZES },
  xmSpreadPct: { ...DEFAULT_XM_SPREAD_PCT },
  useXmSpreadGuard: true,
  maxSpreadPctOfSl: 20, // Skip trade if XM spread > 20% of SL distance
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

function calcSMA(vals, len) {
  const out = new Array(vals.length).fill(null);
  let s = 0;
  for (let i = 0; i < vals.length; i++) {
    s += vals[i];
    if (i >= len) s -= vals[i - len];
    if (i >= len - 1) out[i] = s / len;
  }
  return out;
}

function calcRSI(closes, len = 14) {
  const gains = closes.map((c, i) => (i === 0 ? 0 : Math.max(0, c - closes[i - 1])));
  const losses = closes.map((c, i) => (i === 0 ? 0 : Math.max(0, closes[i - 1] - c)));
  const avgG = calcRMA(gains, len);
  const avgL = calcRMA(losses, len);
  return closes.map((_, i) => {
    if (avgG[i] === null || avgL[i] === null) return null;
    if (avgL[i] === 0) return 100;
    return 100 - 100 / (1 + avgG[i] / avgL[i]);
  });
}

function calcADX(candles, len = 14) {
  const n = candles.length;
  const tr = new Array(n).fill(0);
  const pdm = new Array(n).fill(0);
  const mdm = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const c = candles[i], p = candles[i - 1];
    tr[i] = Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
    const up = c.high - p.high;
    const dn = p.low - c.low;
    pdm[i] = up > dn && up > 0 ? up : 0;
    mdm[i] = dn > up && dn > 0 ? dn : 0;
  }
  const atr = calcRMA(tr, len);
  const pSmooth = calcRMA(pdm, len);
  const mSmooth = calcRMA(mdm, len);
  const pdi = new Array(n).fill(null);
  const mdi = new Array(n).fill(null);
  const dx = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (!atr[i]) continue;
    pdi[i] = (100 * pSmooth[i]) / atr[i];
    mdi[i] = (100 * mSmooth[i]) / atr[i];
    const sum = pdi[i] + mdi[i];
    dx[i] = sum > 0 ? (100 * Math.abs(pdi[i] - mdi[i])) / sum : 0;
  }
  const adx = calcRMA(dx, len);
  return { adx, pdi, mdi };
}

function calcMACD(closes) {
  const e12 = calcEMA(closes, 12);
  const e26 = calcEMA(closes, 26);
  const macd = closes.map((_, i) => (e12[i] !== null && e26[i] !== null ? e12[i] - e26[i] : null));
  const validStart = macd.findIndex((v) => v !== null);
  const signal = new Array(closes.length).fill(null);
  if (validStart >= 0) {
    const sigPart = calcEMA(macd.slice(validStart), 9);
    for (let i = 0; i < sigPart.length; i++) signal[validStart + i] = sigPart[i];
  }
  const hist = closes.map((_, i) => (macd[i] !== null && signal[i] !== null ? macd[i] - signal[i] : null));
  return { macd, signal, hist };
}

function calcRollingVWAP(candles, len = 24) {
  const out = new Array(candles.length).fill(null);
  let pvSum = 0, vSum = 0;
  for (let i = 0; i < candles.length; i++) {
    const tp = (candles[i].high + candles[i].low + candles[i].close) / 3;
    const vol = candles[i].volume || 0;
    pvSum += tp * vol;
    vSum += vol;
    if (i >= len) {
      const oldTp = (candles[i - len].high + candles[i - len].low + candles[i - len].close) / 3;
      const oldVol = candles[i - len].volume || 0;
      pvSum -= oldTp * oldVol;
      vSum -= oldVol;
    }
    if (i >= len - 1 && vSum > 0) out[i] = pvSum / vSum;
  }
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
    xmSpreadPct: { ...DEFAULT_XM_SPREAD_PCT, ...(cfgInput.xmSpreadPct || {}) },
  };
  const contractSize = (() => {
    const cs = Number(cfg.xmContractSizes[cfg.symbol]);
    return Number.isFinite(cs) && cs > 0 ? cs : (DEFAULT_XM_CONTRACT_SIZES[cfg.symbol] || 1);
  })();
  const pointValuePerLot = (() => {
    const pv = Number(cfg.pointValuePerLot);
    return Number.isFinite(pv) && pv > 0 ? pv : contractSize;
  })();
  const isMt5Feed = Boolean(cfg.isMt5Feed);
  const coinSpreadPct = (() => {
    if (!cfg.useXmSpreadGuard && !isMt5Feed) return 0;
    const sp = Number(cfg.xmSpreadPct[cfg.symbol]);
    return Number.isFinite(sp) && sp >= 0 ? sp : (DEFAULT_XM_SPREAD_PCT[cfg.symbol] || 0.2);
  })();
  const effCostPct = cfg.useXmSpreadGuard ? Math.max(cfg.feePct, coinSpreadPct) : cfg.feePct;
  const getSpreadAt = (bidPx) => {
    if (!isMt5Feed || !(bidPx > 0)) return 0;
    if (Number(cfg.liveSpreadAbs) >= 0 && Number(cfg.liveBid) > 0) {
      return Number(cfg.liveSpreadAbs) * (bidPx / Number(cfg.liveBid));
    }
    return bidPx * (coinSpreadPct / 100);
  };
  const getOrderSizing = (bidEntryPx, bidSlPx = null, dir = 1) => {
    if (cfg.sizingMode === "risk") {
      if (!bidEntryPx || !bidSlPx || contractSize <= 0 || pointValuePerLot <= 0) return { qty: 0, lots: 0 };
      const rawSlDist = Math.abs(bidEntryPx - bidSlPx);
      if (rawSlDist <= 0) return { qty: 0, lots: 0 };
      if (isMt5Feed) {
        const trueSlDist = rawSlDist + getSpreadAt(bidEntryPx);
        if (trueSlDist <= 0) return { qty: 0, lots: 0 };
        const rawLots = (Number(cfg.maxLossUsd) || 0) / (trueSlDist * pointValuePerLot);
        const lots = Math.floor(rawLots * 100) / 100;
        return { qty: lots * contractSize, lots };
      }
      const unitRisk = rawSlDist + (bidEntryPx + bidSlPx) * (effCostPct / 200);
      if (unitRisk <= 0) return { qty: 0, lots: 0 };
      const rawLots = (Number(cfg.maxLossUsd) || 0) / (unitRisk * contractSize);
      const lots = Math.floor(rawLots * 100) / 100; // XM 0.01 lot step, strictly <= maxLossUsd incl. XM spread
      return { qty: lots * contractSize, lots };
    }
    if (cfg.sizingMode === "usd") {
      const fillPx = isMt5Feed && dir === 1 ? bidEntryPx + getSpreadAt(bidEntryPx) : bidEntryPx;
      const qty = fillPx > 0 ? (Number(cfg.positionSizeUsd) || 0) / fillPx : 0;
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
  const closes = candles.map((c) => c.close);
  const ema200 = calcEMA(closes, cfg.emaLen);
  const ema50 = calcEMA(closes, 50);
  const ema21 = calcEMA(closes, 21);
  const ema9 = calcEMA(closes, 9);
  const rsi = calcRSI(closes, cfg.rsiLen || 14);
  const volSma = calcSMA(candles.map((c) => c.volume || 0), 20);
  const adxData = calcADX(candles, 14);
  const macdData = calcMACD(closes);
  const vwap24 = calcRollingVWAP(candles, 24);

  const dp = candles[n - 1].close < 1 ? 5 : candles[n - 1].close < 20 ? 4 : 2;
  const fPx = (v) => Number(v).toFixed(dp);

  const htfClosedMaxIdx = (() => {
    if (!htfCandles || !htfSt || !htfCandles.length) return -1;
    let idx = htfCandles.length - 1;
    while (idx >= 0 && htfCandles[idx].isClosed === false) idx--;
    return idx;
  })();
  const getHtfTrendAt = (t) => {
    if (htfClosedMaxIdx < 0) return 0;
    let lo = 0, hi = htfClosedMaxIdx, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (htfCandles[mid].time < t) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans >= 0 ? htfSt.trend[ans] : 0;
  };
  const tradeFromTime = Number(cfg.tradeFromTime) > 0 ? Number(cfg.tradeFromTime) : 0;

  let posDir = 0; // 1 BUY, -1 SELL, 0 FLAT
  let activeSource = null; // "ST" | "LIQ"
  let activeEntry = null;
  let activeSL = null;
  let activeTP = null;
  let activeTpR = 0;
  let activeTpLabel = "";
  let activePeakR = 0;
  let activeSlDist = null;
  let activeQty = 0;
  let activeLots = 0;
  let activeRiskUsd = 0;
  let activeEntryTime = null;
  let beHit = false;
  let slTrailed = false;
  let skippedSignals = 0;
  let consecLosses = 0;
  let streakCooldownUntil = 0;
  const barSecEst = n >= 3 ? Math.max(60, candles[n - 2].time - candles[n - 3].time) : 300;

  // Liquidity pools (non-repainting confirmed swing highs = BSL, swing lows = SSL)
  const pivLen = Math.max(2, parseInt(cfg.liqPivotLen, 10) || 5);
  const maxLvls = Math.max(1, parseInt(cfg.liqMaxLevels, 10) || 4);
  const minWickRatio = Math.max(0.05, Math.min(0.9, Number(cfg.liqMinWickRatio) || 0.35));
  const slBufFrac = Math.max(0, Number(cfg.liqSlBufferPct) || 0.1) / 100;
  const liqTpR = Math.max(0, Number(cfg.liqTpR) || 0);
  const stTpR = Math.max(0, Number(cfg.stTpR) || 0);
  const liqTpMinR = Math.max(0.8, Number(cfg.liqTpMinR) || 1.25);
  const effStTpMode = (() => {
    const m = String(cfgInput.stTpMode || cfg.stTpMode || "").toLowerCase();
    if (m === "liq" || m === "climax" || m === "fixed_r" || m === "trail") {
      if (m === "fixed_r" && !(stTpR > 0)) return "trail";
      if (!cfgInput.stTpMode && m === "trail" && stTpR > 0) return "fixed_r";
      return m;
    }
    return stTpR > 0 ? "fixed_r" : "trail";
  })();
  const mode = cfg.strategyMode || "supertrend";
  const allowST = mode === "supertrend" || mode === "both";
  const allowLiq = mode === "liquidity" || mode === "both";

  const bslLevels = []; // { price, time }
  const sslLevels = []; // { price, time }
  // Deep non-repainting structural liquidity pools (multi-session untouched BSL/SSL + HTF swings)
  const structBsl = []; // { price, time }
  const structSsl = []; // { price, time }
  const htfPivots = []; // { type: "BSL"|"SSL", price, confirmTime, pivotTime }
  if (Array.isArray(htfCandles) && htfCandles.length > 8) {
    const hp = 3;
    const hEnd = htfCandles[htfCandles.length - 1].isClosed === false ? htfCandles.length - 2 : htfCandles.length - 1;
    for (let j = hp; j <= hEnd - hp; j++) {
      const hc = htfCandles[j];
      let isH = true, isL = true, sH = false, sL = false;
      for (let k = j - hp; k <= j + hp; k++) {
        if (k === j) continue;
        if (htfCandles[k].high > hc.high) isH = false;
        else if (htfCandles[k].high < hc.high) sH = true;
        if (htfCandles[k].low < hc.low) isL = false;
        else if (htfCandles[k].low > hc.low) sL = true;
      }
      const confirmTime = htfCandles[j + hp].time;
      if (isH && sH) {
        let brokenTime = 0;
        for (let m = j + hp + 1; m <= hEnd; m++) {
          if (htfCandles[m].high > hc.high) { brokenTime = htfCandles[m].time; break; }
        }
        htfPivots.push({ type: "BSL", price: hc.high, pivotTime: hc.time, confirmTime, brokenTime });
      }
      if (isL && sL) {
        let brokenTime = 0;
        for (let m = j + hp + 1; m <= hEnd; m++) {
          if (htfCandles[m].low < hc.low) { brokenTime = htfCandles[m].time; break; }
        }
        htfPivots.push({ type: "SSL", price: hc.low, pivotTime: hc.time, confirmTime, brokenTime });
      }
    }
  }
  let lastSweepInfo = null; // { type: "SSL_SWEEP"|"BSL_SWEEP", level, time }

  const events = [];
  const trades = [];
  const markers = [];

  const closePosition = (exitBidPrice, exitTime, reason) => {
    const dirName = posDir === 1 ? "BUY" : "SELL";
    const srcTag = activeSource === "LIQ" ? "LIQ " : "";
    // On XM MT5: BUY enters at Ask & exits at Bid; SELL enters at Bid & exits at Ask (spread already in fill prices)
    const exitPrice = isMt5Feed && posDir === -1 ? exitBidPrice + getSpreadAt(exitBidPrice) : exitBidPrice;
    const gross = isMt5Feed
      ? (posDir === 1 ? (exitPrice - activeEntry) : (activeEntry - exitPrice)) * activeLots * pointValuePerLot
      : posDir === 1 ? (exitPrice - activeEntry) * activeQty : (activeEntry - exitPrice) * activeQty;
    const fee = isMt5Feed ? 0 : (activeEntry + exitPrice) * activeQty * (effCostPct / 200);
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
    if (netPnl > 0) {
      consecLosses = 0;
    } else if (netPnl < 0) {
      consecLosses += 1;
      if (cfg.useStreakGuard && consecLosses >= (Number(cfg.maxLossStreak) || 2)) {
        streakCooldownUntil = exitTime + (Number(cfg.streakCooldownBars) || 24) * barSecEst;
        consecLosses = 0;
      }
    }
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
    activeTpR = 0; activeTpLabel = ""; activePeakR = 0;
    activeSlDist = null; activeQty = 0; activeLots = 0; activeRiskUsd = 0; activeEntryTime = null; beHit = false; slTrailed = false;
  };

  // Seed initial swing liquidity pools prior to trading start index
  const startIdx = cfg.emaLen + 1;
  const checkPivotAt = (pIdx, seedOnlyStruct = false) => {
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
      structBsl.push({ price: pC.high, time: pC.time });
      if (structBsl.length > 40) structBsl.shift();
      if (!seedOnlyStruct) {
        bslLevels.push({ price: pC.high, time: pC.time });
        if (bslLevels.length > maxLvls * 2) bslLevels.shift();
      }
    }
    if (isLow && strictLow) {
      structSsl.push({ price: pC.low, time: pC.time });
      if (structSsl.length > 40) structSsl.shift();
      if (!seedOnlyStruct) {
        sslLevels.push({ price: pC.low, time: pC.time });
        if (sslLevels.length > maxLvls * 2) sslLevels.shift();
      }
    }
  };
  for (let pre = pivLen; pre < startIdx; pre++) {
    const recentWindow = pre >= Math.max(pivLen, startIdx - 60);
    checkPivotAt(pre - pivLen, !recentWindow);
    // Clear levels already broken before startIdx
    const pc = candles[pre];
    for (let b = structBsl.length - 1; b >= 0; b--) { if (pc.high > structBsl[b].price) structBsl.splice(b, 1); }
    for (let s = structSsl.length - 1; s >= 0; s--) { if (pc.low < structSsl[s].price) structSsl.splice(s, 1); }
    if (recentWindow) {
      for (let b = bslLevels.length - 1; b >= 0; b--) { if (pc.high > bslLevels[b].price) bslLevels.splice(b, 1); }
      for (let s = sslLevels.length - 1; s >= 0; s--) { if (pc.low < sslLevels[s].price) sslLevels.splice(s, 1); }
    }
  }

  const pickNextLiquidityTp = (dir, fillEntry, barSpread, candSlDist, barIdx) => {
    if (!(candSlDist > 0)) return null;
    const curTime = candles[barIdx].time;
    const cands = [];
    if (dir === 1) {
      for (const l of structBsl) if (l.price > fillEntry) cands.push(l.price);
      for (const hp of htfPivots) {
        if (hp.type !== "BSL" || hp.confirmTime >= curTime || hp.price <= fillEntry) continue;
        if (hp.brokenTime > 0 && hp.brokenTime < curTime) continue;
        let broken = false;
        for (let k = barIdx; k >= Math.max(0, barIdx - 16) && candles[k].time >= (hp.brokenTime || hp.confirmTime); k--) {
          if (candles[k].high >= hp.price) { broken = true; break; }
        }
        if (!broken) cands.push(hp.price);
      }
      cands.sort((a, b) => a - b);
      for (const px of cands) {
        const r = (px - fillEntry) / candSlDist;
        if (r >= liqTpMinR && r <= 10) {
          return { bidTp: px, mt5Tp: px, tpR: Number(r.toFixed(2)), label: "BSL LIQ TP" };
        }
      }
    } else {
      for (const l of structSsl) if (l.price < fillEntry) cands.push(l.price);
      for (const hp of htfPivots) {
        if (hp.type !== "SSL" || hp.confirmTime >= curTime || hp.price >= fillEntry) continue;
        if (hp.brokenTime > 0 && hp.brokenTime < curTime) continue;
        let broken = false;
        for (let k = barIdx; k >= Math.max(0, barIdx - 16) && candles[k].time >= (hp.brokenTime || hp.confirmTime); k--) {
          if (candles[k].low <= hp.price) { broken = true; break; }
        }
        if (!broken) cands.push(hp.price);
      }
      cands.sort((a, b) => b - a);
      for (const px of cands) {
        const exitFill = isMt5Feed ? px + barSpread : px;
        const r = (fillEntry - exitFill) / candSlDist;
        if (r >= liqTpMinR && r <= 10) {
          return { bidTp: px, mt5Tp: exitFill, tpR: Number(r.toFixed(2)), label: "SSL LIQ TP" };
        }
      }
    }
    return null;
  };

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
        const hitR = activeTpR > 0 ? activeTpR : (activeSource === "LIQ" ? liqTpR : stTpR);
        const lbl = activeTpLabel || (activeSource === "LIQ" ? "LIQ TP" : "TARGET TP");
        closePosition(activeTP, c.time, `${lbl} (${hitR}R)`);
      } else {
        // Dynamic Momentum Climax Exit (RSI Exhaustion / Opposite Liq Sweep / Extended EMA9 Breakdown)
        let climaxClosed = false;
        if (activeSource === "ST" && effStTpMode === "climax" && activeSlDist > 0) {
          const barSprd = isMt5Feed ? getSpreadAt(c.close) : 0;
          const curProfitDist = posDir === 1 ? (c.close - activeEntry) : (activeEntry - (c.close + barSprd));
          const highProfitDist = posDir === 1 ? (c.high - activeEntry) : (activeEntry - (c.low + barSprd));
          const curR = curProfitDist / activeSlDist;
          const barHighR = highProfitDist / activeSlDist;
          if (barHighR > activePeakR) activePeakR = barHighR;

          let climaxReason = "";
          if (curR >= 1.0 && ((posDir === 1 && liqSellSweep) || (posDir === -1 && liqBuySweep))) {
            climaxReason = "CLIMAX LIQ SWEEP";
          } else if (curR >= 1.2 && rsi[i] !== null && rsi[i - 1] !== null) {
            if (posDir === 1 && ((rsi[i - 1] >= 74 && rsi[i] < rsi[i - 1] && c.close < c.open) || (rsi[i] >= 78 && barRange > 0 && upperWick / barRange >= 0.40))) {
              climaxReason = "CLIMAX RSI";
            } else if (posDir === -1 && ((rsi[i - 1] <= 26 && rsi[i] > rsi[i - 1] && c.close > c.open) || (rsi[i] <= 22 && barRange > 0 && lowerWick / barRange >= 0.40))) {
              climaxReason = "CLIMAX RSI";
            }
          }
          if (!climaxReason && activePeakR >= 2.0 && curR >= 1.1 && ema9[i] !== null) {
            if ((posDir === 1 && c.close < ema9[i] && c.close < c.open) || (posDir === -1 && c.close > ema9[i] && c.close > c.open)) {
              climaxReason = "CLIMAX EMA9";
            }
          }
          if (climaxReason) {
            markers.push({ time: c.time, position: posDir === 1 ? "aboveBar" : "belowBar", color: "#facc15", shape: "circle", text: "⚡CLIMAX" });
            closePosition(c.close, c.time, climaxReason);
            climaxClosed = true;
          }
        }

        // Auto BE+ at 1.0R (accounting for XM Bid/Ask spread so BE+ locks real profit on XM)
        if (!climaxClosed && cfg.useBe && !beHit && activeSlDist > 0) {
          const barSprd = isMt5Feed ? getSpreadAt(c.close) : 0;
          const trig = posDir === 1
            ? activeEntry + activeSlDist * cfg.beTriggerR
            : (activeEntry - barSprd) - activeSlDist * cfg.beTriggerR;
          if ((posDir === 1 && c.high >= trig) || (posDir === -1 && c.low <= trig)) {
            const feeBuf = isMt5Feed ? 0.0001 : (cfg.feePct / 100 + 0.0001);
            const beSl = posDir === 1
              ? activeEntry * (1 + feeBuf) + activeSlDist * cfg.beLockR
              : (activeEntry - barSprd) * (1 - feeBuf) - activeSlDist * cfg.beLockR;
            const validSideOfClose = posDir === 1 ? beSl < c.close : beSl > c.close;
            if (validSideOfClose && ((posDir === 1 && beSl > activeSL) || (posDir === -1 && beSl < activeSL))) {
              beHit = true;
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
        if (posDir !== 0 && (activeSource === "ST" || liqTpR === 0)) {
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

      // Clear structural liquidity levels broken on bar i (after TP / sweep checks)
      for (let b = structBsl.length - 1; b >= 0; b--) { if (c.high > structBsl[b].price) structBsl.splice(b, 1); }
      for (let s = structSsl.length - 1; s >= 0; s--) { if (c.low < structSsl[s].price) structSsl.splice(s, 1); }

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
      if (tradeFromTime > 0 && c.time < tradeFromTime) {
        return false;
      }
      if (cfg.useStreakGuard && streakCooldownUntil > 0 && c.time < streakCooldownUntil) {
        skippedSignals++;
        return false;
      }
      if (cfg.useSessionFilter) {
        const hr = new Date(c.time * 1000).getUTCHours();
        const sHr = Number(cfg.sessionStartUtc ?? 12);
        const eHr = Number(cfg.sessionEndUtc ?? 24);
        const inSession = sHr <= eHr ? (hr >= sHr && hr < eHr) : (hr >= sHr || hr < eHr);
        if (!inSession) {
          skippedSignals++;
          return false;
        }
      }
      if (cfg.useAdxFilter) {
        const minAdx = Number(cfg.adxMin) > 0 ? Number(cfg.adxMin) : 20;
        const adxVal = adxData.adx[i];
        const pdiVal = adxData.pdi[i];
        const mdiVal = adxData.mdi[i];
        const diOk = dir === 1 ? pdiVal > mdiVal : mdiVal > pdiVal;
        if (adxVal === null || adxVal < minAdx || !diOk) {
          skippedSignals++;
          return false;
        }
      }
      const rawBidSlDist = dir === 1 ? candEntry - candSL : candSL - candEntry;
      if (rawBidSlDist <= 0) return false;
      const barSpread = isMt5Feed ? getSpreadAt(candEntry) : 0;
      const fillEntry = isMt5Feed && dir === 1 ? candEntry + barSpread : candEntry;
      const candSlDist = isMt5Feed ? (rawBidSlDist + barSpread) : rawBidSlDist;
      // XM Real Spread Guard: skip if XM spread exceeds maxSpreadPctOfSl % of SL distance
      if (cfg.useXmSpreadGuard && (coinSpreadPct > 0 || barSpread > 0)) {
        const spreadShare = isMt5Feed
          ? ((barSpread / (dir === 1 ? candSlDist : rawBidSlDist)) * 100)
          : ((coinSpreadPct / ((rawBidSlDist / candEntry) * 100)) * 100);
        if (spreadShare > (Number(cfg.maxSpreadPctOfSl) || 20)) {
          skippedSignals++;
          return false;
        }
      }
      const { qty: candQty, lots: candLots } = getOrderSizing(candEntry, candSL, dir);
      if (candQty <= 0) {
        skippedSignals++;
        return false;
      }
      const candSlLoss = isMt5Feed
        ? candSlDist * candLots * pointValuePerLot
        : candSlDist * candQty + (candEntry + candSL) * candQty * (effCostPct / 200);
      if (candSlLoss > cfg.maxLossUsd) {
        skippedSignals++;
        return false;
      }
      let nextBidTp = null;
      let mt5Tp = 0;
      let effTpR = 0;
      let tpLabel = "";
      if (source === "LIQ") {
        if (liqTpR > 0) {
          effTpR = liqTpR;
          nextBidTp = dir === 1 ? fillEntry + candSlDist * effTpR : (candEntry - barSpread) - candSlDist * effTpR;
          mt5Tp = isMt5Feed && dir === -1 ? nextBidTp + barSpread : nextBidTp;
          tpLabel = "LIQ TP";
        }
      } else if (effStTpMode === "liq") {
        const dyn = pickNextLiquidityTp(dir, fillEntry, barSpread, candSlDist, i);
        if (dyn) {
          nextBidTp = dyn.bidTp;
          mt5Tp = dyn.mt5Tp;
          effTpR = dyn.tpR;
          tpLabel = dyn.label;
        }
      } else if (effStTpMode === "fixed_r" && stTpR > 0) {
        effTpR = stTpR;
        nextBidTp = dir === 1 ? fillEntry + candSlDist * effTpR : (candEntry - barSpread) - candSlDist * effTpR;
        mt5Tp = isMt5Feed && dir === -1 ? nextBidTp + barSpread : nextBidTp;
        tpLabel = "TARGET TP";
      }

      activeSource = source;
      activeEntry = fillEntry;
      activeSL = candSL;
      activeTP = nextBidTp;
      activeTpR = effTpR;
      activeTpLabel = tpLabel;
      activePeakR = 0;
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
      const shownEvTp = mt5Tp > 0 ? mt5Tp : activeTP;
      const tpPart = shownEvTp !== null && effTpR > 0
        ? ` | ${tpLabel || "TP"}: ${fPx(shownEvTp)} (${effTpR}R)`
        : (effStTpMode === "climax" ? " | Exit: Climax + Trail" : (effStTpMode === "liq" ? " | Exit: Open-Sky Trail" : ""));
      events.push({
        id: `${source.toLowerCase()}-${dirName.toLowerCase()}-${cfg.symbol}-${c.time}`,
        symbol: cfg.symbol,
        type: dirName,
        dir: dirName,
        time: c.time,
        price: activeEntry,
        sl: activeSL,
        tp: activeTP,
        mt5Tp,
        tpR: effTpR,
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
      const volMult = Number(cfg.volMult) > 0 ? Number(cfg.volMult) : 1.5;
      const volOk = !cfg.useVolConfirm || volSma[i] === null || volSma[i] <= 0 || (c.volume || 0) >= volSma[i] * volMult;
      if (buyFlip) {
        const emaOk = !cfg.useEma200 || (ema200[i] !== null && c.close > ema200[i]);
        const htfOk = !cfg.useHtfSt || htfT === 1;
        if (emaOk && htfOk && volOk && st.up[i] !== null && st.up[i] < c.close) {
          tryEnter(1, "ST", c.close, st.up[i], "SUPERTREND BUY");
        }
      } else if (sellFlip) {
        const emaOk = !cfg.useEma200 || (ema200[i] !== null && c.close < ema200[i]);
        const htfOk = !cfg.useHtfSt || htfT === -1;
        if (emaOk && htfOk && volOk && st.dn[i] !== null && st.dn[i] > c.close) {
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
  let eqCurve = 0, eqPeak = 0, maxDrawdown = 0;
  for (const t of trades) {
    eqCurve += t.pnl;
    if (eqCurve > eqPeak) eqPeak = eqCurve;
    if (eqPeak - eqCurve > maxDrawdown) maxDrawdown = eqPeak - eqCurve;
  }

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
  const curBid = isMt5Feed && Number(cfg.liveBid) > 0 ? Number(cfg.liveBid) : lastPrice;
  const curAsk = isMt5Feed
    ? (Number(cfg.liveAsk) >= curBid ? Number(cfg.liveAsk) : curBid + getSpreadAt(curBid))
    : lastPrice;
  const curSpread = Math.max(0, curAsk - curBid);
  const lastTrend = st.trend[lastIdx];
  const lastStLine = lastTrend === 1 ? st.up[lastIdx] : st.dn[lastIdx];
  const lastEma = ema200[lastIdx];
  const lastHtfTrend = getHtfTrendAt(candles[lastIdx].time);

  // Live Open Trade Profit Metrics (XM-exact: BUY marks at Bid, SELL marks at Ask)
  let openPnl = null;
  let openPnlPct = null;
  let openR = null;
  let lockedPnl = null;
  let notionalUsd = null;
  let markPrice = lastPrice;
  let displaySL = activeSL;
  let displayTP = activeTP !== null ? (isMt5Feed && posDir === -1 ? activeTP + curSpread : activeTP) : null;
  if (posDir !== 0 && activeEntry && activeQty) {
    if (isMt5Feed) {
      markPrice = posDir === 1 ? curBid : curAsk;
      openPnl = (posDir === 1 ? markPrice - activeEntry : activeEntry - markPrice) * activeLots * pointValuePerLot;
      openPnlPct = ((posDir === 1 ? markPrice - activeEntry : activeEntry - markPrice) / activeEntry) * 100;
      openR = activeRiskUsd > 0 ? openPnl / activeRiskUsd : 0;
      notionalUsd = activeEntry * activeQty;
      if (activeSL !== null) {
        displaySL = posDir === -1 ? activeSL + curSpread : activeSL;
        lockedPnl = (posDir === 1 ? displaySL - activeEntry : activeEntry - displaySL) * activeLots * pointValuePerLot;
      }
    } else {
      markPrice = lastPrice;
      const gross = (posDir === 1 ? lastPrice - activeEntry : activeEntry - lastPrice) * activeQty;
      const fee = (activeEntry + lastPrice) * activeQty * (effCostPct / 200);
      openPnl = gross - fee;
      openPnlPct = ((posDir === 1 ? lastPrice - activeEntry : activeEntry - lastPrice) / activeEntry) * 100;
      openR = activeRiskUsd > 0 ? openPnl / activeRiskUsd : 0;
      notionalUsd = activeEntry * activeQty;
      if (activeSL !== null) {
        const slGross = (posDir === 1 ? activeSL - activeEntry : activeEntry - activeSL) * activeQty;
        const slFee = (activeEntry + activeSL) * activeQty * (effCostPct / 200);
        lockedPnl = slGross - slFee;
      }
    }
  }

  // Nearest active unswept BSL (above price) & SSL (below price)
  const aboveBsl = bslLevels.filter((l) => l.price > lastPrice).sort((a, b) => a.price - b.price);
  const belowSsl = sslLevels.filter((l) => l.price < lastPrice).sort((a, b) => b.price - a.price);
  const nearestBsl = aboveBsl[0]?.price ?? null;
  const nearestSsl = belowSsl[0]?.price ?? null;

  // Live Entry Confirmation Checklist (HL Open Pro style)
  const lastCandle = candles[lastIdx];
  const calcCandRisk = (dir, slPx) => {
    if (slPx === null || slPx === undefined) return { risk: null, lots: 0 };
    const dist = dir === 1 ? curBid - slPx : slPx - curBid;
    if (dist <= 0) return { risk: null, lots: 0 };
    const { qty: liveQty, lots: liveLots } = getOrderSizing(curBid, slPx, dir);
    if (liveQty <= 0) return { risk: null, lots: 0 };
    if (isMt5Feed) {
      return {
        risk: (dist + curSpread) * liveLots * pointValuePerLot,
        lots: liveLots,
      };
    }
    return {
      risk: dist * liveQty + (curBid + slPx) * liveQty * (effCostPct / 200),
      lots: liveLots,
    };
  };

  const liveBuySl = allowST && st.up[lastIdx] !== null && st.up[lastIdx] < lastPrice
    ? st.up[lastIdx]
    : lastCandle.low * (1 - slBufFrac);
  const liveSellSl = allowST && st.dn[lastIdx] !== null && st.dn[lastIdx] > lastPrice
    ? st.dn[lastIdx]
    : lastCandle.high * (1 + slBufFrac);

  const liveBuyRes = calcCandRisk(1, liveBuySl);
  const liveSellRes = calcCandRisk(-1, liveSellSl);
  const liveBuyRisk = liveBuyRes.risk;
  const liveSellRisk = liveSellRes.risk;

  const lastBarRange = lastCandle.high - lastCandle.low;
  const lastLowerWick = Math.min(lastCandle.open, lastCandle.close) - lastCandle.low;
  const lastUpperWick = lastCandle.high - Math.max(lastCandle.open, lastCandle.close);
  const recentBuySweep = Boolean(
    lastSweepInfo && lastSweepInfo.type === "SSL_SWEEP" && lastCandle.time - lastSweepInfo.time <= (candles[lastIdx].time - candles[Math.max(0, lastIdx - 1)].time) * 2
  );
  const recentSellSweep = Boolean(
    lastSweepInfo && lastSweepInfo.type === "BSL_SWEEP" && lastCandle.time - lastSweepInfo.time <= (candles[lastIdx].time - candles[Math.max(0, lastIdx - 1)].time) * 2
  );

  const buyChecks = [];
  const sellChecks = [];

  if (allowST) {
    buyChecks.push({ label: "ST Uptrend", ok: lastTrend === 1 });
    sellChecks.push({ label: "ST Downtrend", ok: lastTrend === -1 });
  }
  if (allowLiq) {
    buyChecks.push({ label: "SSL Sweep", ok: recentBuySweep });
    buyChecks.push({ label: `Wick ≥ ${Math.round(minWickRatio * 100)}%`, ok: lastBarRange > 0 && lastLowerWick / lastBarRange >= minWickRatio });
    sellChecks.push({ label: "BSL Sweep", ok: recentSellSweep });
    sellChecks.push({ label: `Wick ≥ ${Math.round(minWickRatio * 100)}%`, ok: lastBarRange > 0 && lastUpperWick / lastBarRange >= minWickRatio });
  }
  if (cfg.useEma200) {
    buyChecks.push({ label: `EMA ${cfg.emaLen}`, ok: lastEma !== null && lastPrice > lastEma });
    sellChecks.push({ label: `EMA ${cfg.emaLen}`, ok: lastEma !== null && lastPrice < lastEma });
  }
  // Always show HTF SuperTrend in visual strength checklist
  buyChecks.push({ label: `HTF ${cfg.htfTf}`, ok: lastHtfTrend === 1 });
  sellChecks.push({ label: `HTF ${cfg.htfTf}`, ok: lastHtfTrend === -1 });

  // Visual-only strength indicators (do NOT block trades)
  const lastEma21 = ema21[lastIdx];
  const lastEma50 = ema50[lastIdx];
  buyChecks.push({ label: "EMA 21/50", ok: lastEma21 !== null && lastEma50 !== null && lastEma21 > lastEma50 });
  sellChecks.push({ label: "EMA 21/50", ok: lastEma21 !== null && lastEma50 !== null && lastEma21 < lastEma50 });

  const lastAdx = adxData.adx[lastIdx];
  const lastPdi = adxData.pdi[lastIdx];
  const lastMdi = adxData.mdi[lastIdx];
  const adxTxt = lastAdx !== null ? ` (${lastAdx.toFixed(0)})` : "";
  buyChecks.push({ label: `ADX+DI${adxTxt}`, ok: lastAdx !== null && lastAdx >= 20 && lastPdi > lastMdi });
  sellChecks.push({ label: `ADX+DI${adxTxt}`, ok: lastAdx !== null && lastAdx >= 20 && lastMdi > lastPdi });

  const lastVwap = vwap24[lastIdx];
  buyChecks.push({ label: "VWAP 24h", ok: lastVwap !== null && lastPrice > lastVwap });
  sellChecks.push({ label: "VWAP 24h", ok: lastVwap !== null && lastPrice < lastVwap });

  const lastMacdHist = macdData.hist[lastIdx];
  buyChecks.push({ label: "MACD Mom", ok: lastMacdHist !== null && lastMacdHist > 0 });
  sellChecks.push({ label: "MACD Mom", ok: lastMacdHist !== null && lastMacdHist < 0 });

  const lastRsi = rsi[lastIdx];
  const lastVolAvg = volSma[lastIdx];
  const lastVolRatio = lastVolAvg && lastVolAvg > 0 ? (lastCandle.volume || 0) / lastVolAvg : 0;
  const lastBodyPct = lastBarRange > 0 ? (Math.abs(lastCandle.close - lastCandle.open) / lastBarRange) * 100 : 0;
  const rsiTxt = lastRsi !== null ? ` (${lastRsi.toFixed(0)})` : "";
  buyChecks.push({ label: `RSI < 70${rsiTxt}`, ok: lastRsi !== null && lastRsi < 70 });
  sellChecks.push({ label: `RSI > 30${rsiTxt}`, ok: lastRsi !== null && lastRsi > 30 });
  const volOk = lastVolAvg !== null && lastVolAvg > 0 && lastVolRatio >= 1.0;
  const volLbl = `Vol ≥ 1.0x (${lastVolRatio.toFixed(1)}x)`;
  buyChecks.push({ label: volLbl, ok: volOk });
  sellChecks.push({ label: volLbl, ok: volOk });
  const bodyOk = lastBodyPct >= 40;
  const bodyLbl = `Body ≥ 40% (${lastBodyPct.toFixed(0)}%)`;
  buyChecks.push({ label: bodyLbl, ok: bodyOk });
  sellChecks.push({ label: bodyLbl, ok: bodyOk });

  // Liquidity Room (>= 1.5R to nearest opposite BSL/SSL, or open sky if none)
  const buySlDist = liveBuySl !== null ? lastPrice - liveBuySl : 0;
  const sellSlDist = liveSellSl !== null ? liveSellSl - lastPrice : 0;
  const buyLiqR = nearestBsl !== null && buySlDist > 0 ? (nearestBsl - lastPrice) / buySlDist : null;
  const sellLiqR = nearestSsl !== null && sellSlDist > 0 ? (lastPrice - nearestSsl) / sellSlDist : null;
  buyChecks.push({
    label: nearestBsl === null ? "Liq Room (Open)" : buyLiqR !== null ? `Liq Room (${buyLiqR.toFixed(1)}R)` : "Liq Room",
    ok: nearestBsl === null || (buyLiqR !== null && buyLiqR >= 1.5),
  });
  sellChecks.push({
    label: nearestSsl === null ? "Liq Room (Open)" : sellLiqR !== null ? `Liq Room (${sellLiqR.toFixed(1)}R)` : "Liq Room",
    ok: nearestSsl === null || (sellLiqR !== null && sellLiqR >= 1.5),
  });
  const fmtRiskPill = (res) => {
    if (res.risk === null) return `SL ≤ $${cfg.maxLossUsd}`;
    const lotSuffix = cfg.sizingMode === "risk" && res.lots > 0 ? ` • ${Number(res.lots.toFixed(2))}L` : "";
    return `SL ≤ $${cfg.maxLossUsd} ($${res.risk.toFixed(2)}${lotSuffix})`;
  };
  buyChecks.push({
    label: fmtRiskPill(liveBuyRes),
    ok: liveBuyRisk !== null && liveBuyRisk <= cfg.maxLossUsd,
  });
  sellChecks.push({
    label: fmtRiskPill(liveSellRes),
    ok: liveSellRisk !== null && liveSellRisk <= cfg.maxLossUsd,
  });
  if (cfg.useXmSpreadGuard) {
    const maxSprd = Number(cfg.maxSpreadPctOfSl) || 20;
    const buySlPct = buySlDist > 0 ? (buySlDist / lastPrice) * 100 : 0;
    const sellSlPct = sellSlDist > 0 ? (sellSlDist / lastPrice) * 100 : 0;
    const buySprdShare = buySlPct > 0 ? (coinSpreadPct / buySlPct) * 100 : 999;
    const sellSprdShare = sellSlPct > 0 ? (coinSpreadPct / sellSlPct) * 100 : 999;
    buyChecks.push({
      label: `XM Sprd ${coinSpreadPct.toFixed(2)}% (${buySprdShare < 999 ? buySprdShare.toFixed(0) + "% SL" : "-"})`,
      ok: buySprdShare <= maxSprd,
    });
    sellChecks.push({
      label: `XM Sprd ${coinSpreadPct.toFixed(2)}% (${sellSprdShare < 999 ? sellSprdShare.toFixed(0) + "% SL" : "-"})`,
      ok: sellSprdShare <= maxSprd,
    });
  }

  const checks = {
    buy: buyChecks,
    sell: sellChecks,
    buyScore: buyChecks.filter((x) => x.ok).length,
    sellScore: sellChecks.filter((x) => x.ok).length,
    total: buyChecks.length,
  };

  // Real-time Manual Trade Advisor (Scores 0-100 + exact Spread-Adjusted SL, Dynamic/Target TP & Safe XM Lot)
  const lastAtrVal = st.atr[lastIdx] || Math.abs(lastCandle.high - lastCandle.low) || (lastPrice * 0.003);
  const buildManualPlan = (dir) => {
    const isBuy = dir === 1;
    const entryPx = isBuy ? curAsk : curBid;
    const rawBidSl = isBuy ? liveBuySl : liveSellSl;
    const mt5Sl = rawBidSl !== null && rawBidSl > 0
      ? (isBuy ? rawBidSl : (isMt5Feed ? rawBidSl + curSpread : rawBidSl))
      : null;
    const trueSlDist = mt5Sl !== null ? (isBuy ? entryPx - mt5Sl : mt5Sl - entryPx) : 0;
    const res = isBuy ? liveBuyRes : liveSellRes;
    const maxSprd = Number(cfg.maxSpreadPctOfSl) || 20;
    const rawSlDist = rawBidSl !== null ? (isBuy ? curBid - rawBidSl : rawBidSl - curBid) : 0;
    const sprdShare = rawSlDist > 0
      ? (isMt5Feed ? ((curSpread / (isBuy ? trueSlDist : rawSlDist)) * 100) : ((coinSpreadPct / ((rawSlDist / lastPrice) * 100)) * 100))
      : 999;
    const spreadOk = !cfg.useXmSpreadGuard || sprdShare <= maxSprd;
    const riskOk = res.lots > 0 && res.risk !== null && res.risk <= cfg.maxLossUsd;

    // Pick best Target TP (respecting selected Exit Mode: Dynamic Next Liquidity or Fixed R or 2R reference)
    let tpPx = null;
    let tpR = 0;
    let tpTag = "";
    if (trueSlDist > 0) {
      if (effStTpMode === "fixed_r" && stTpR > 0) {
        tpR = stTpR;
        tpPx = isBuy ? entryPx + trueSlDist * tpR : entryPx - trueSlDist * tpR;
        tpTag = `${tpR}R`;
      } else {
        const dyn = pickNextLiquidityTp(dir, entryPx, curSpread, trueSlDist, lastIdx);
        if (dyn) {
          tpPx = dyn.mt5Tp;
          tpR = dyn.tpR;
          tpTag = `Liq ${dyn.tpR}R`;
        } else {
          tpR = 2.0;
          tpPx = isBuy ? entryPx + trueSlDist * 2.0 : entryPx - trueSlDist * 2.0;
          tpTag = "2.0R";
        }
      }
    }

    // Weighted readiness score (0 - 100)
    let score = 0;
    const reasons = [];
    const stAligned = lastTrend === dir;
    const htfAligned = lastHtfTrend === dir;
    const ema200Aligned = lastEma !== null && (isBuy ? lastPrice > lastEma : lastPrice < lastEma);
    const ribbonAligned = lastEma21 !== null && lastEma50 !== null && (isBuy ? lastEma21 > lastEma50 : lastEma21 < lastEma50);
    const diAligned = lastPdi !== null && lastMdi !== null && (isBuy ? lastPdi > lastMdi : lastMdi > lastPdi);
    const liqR = isBuy ? buyLiqR : sellLiqR;
    const nearOppLvl = isBuy ? nearestBsl : nearestSsl;

    if (stAligned) {
      score += 22;
      reasons.push("ST");
      const distFromSt = lastStLine !== null ? Math.abs(lastPrice - lastStLine) : Infinity;
      if (distFromSt <= lastAtrVal * 2.2) score += 6; // Fresh / pullback proximity bonus (not overextended)
    }
    if (htfAligned) {
      score += 20;
      reasons.push(`HTF ${cfg.htfTf}`);
    }
    if (ema200Aligned) {
      score += 10;
      reasons.push("EMA200");
    }
    if (ribbonAligned) {
      score += 8;
      reasons.push("EMA21/50");
    }
    if (diAligned && lastAdx !== null) {
      if (lastAdx >= 25) { score += 16; reasons.push(`ADX ${lastAdx.toFixed(0)}`); }
      else if (lastAdx >= 20) { score += 12; reasons.push(`ADX ${lastAdx.toFixed(0)}`); }
      else if (lastAdx >= 16) { score += 5; }
      else { score -= 8; } // Chop penalty
    } else if (lastAdx !== null && lastAdx < 16) {
      score -= 10; // Dead range chop penalty
    }

    if (nearOppLvl === null || (liqR !== null && liqR >= 2.0)) {
      score += 10;
      reasons.push(nearOppLvl === null ? "OpenSky" : `Room ${liqR.toFixed(1)}R`);
    } else if (liqR !== null && liqR >= 1.4) {
      score += 6;
    } else if (liqR !== null && liqR < 0.9) {
      score -= 10; // Blocked by nearby liquidity wall
    }

    if (lastVwap !== null && (isBuy ? lastPrice > lastVwap : lastPrice < lastVwap)) score += 3;
    if (lastMacdHist !== null && (isBuy ? lastMacdHist > 0 : lastMacdHist < 0)) score += 3;
    if (lastRsi !== null) {
      if (isBuy && lastRsi >= 45 && lastRsi <= 68) score += 4;
      else if (!isBuy && lastRsi >= 32 && lastRsi <= 55) score += 4;
      else if ((isBuy && lastRsi >= 75) || (!isBuy && lastRsi <= 25)) score -= 8; // Exhausted
    }
    if (volOk) score += 4;

    if (!spreadOk) score -= 18;
    if (!riskOk) score -= 18;
    score = Math.max(0, Math.min(100, Math.round(score)));

    const verdict =
      score >= 70 && stAligned && (htfAligned || ema200Aligned) && spreadOk && riskOk ? "STRONG"
      : score >= 56 && stAligned && spreadOk && riskOk ? "GOOD"
      : "WAIT";

    return {
      symbol: cfg.symbol,
      dir: isBuy ? "BUY" : "SELL",
      score,
      verdict,
      stAligned,
      htfAligned,
      adx: lastAdx,
      spreadOk,
      riskOk,
      entry: entryPx,
      sl: mt5Sl,
      tp: tpPx,
      tpR,
      tpTag,
      lots: res.lots,
      riskUsd: res.risk,
      reasons: reasons.slice(0, 4),
    };
  };

  const manualPlans = {
    buy: buildManualPlan(1),
    sell: buildManualPlan(-1),
  };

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
      displaySL,
      markPrice,
      liveBid: curBid,
      liveAsk: curAsk,
      liveSpread: curSpread,
      activeTP,
      displayTP,
      activeTpR,
      activeTpLabel,
      stTpMode: effStTpMode,
      activeSlDist,
      activeQty,
      activeLots,
      contractSize,
      pointValuePerLot,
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
      checks,
      manualPlans,
    },
    stats: { totalTrades, wins, losses, winRate, profitFactor, netPnl, maxDrawdown, skippedSignals },
  };
}
