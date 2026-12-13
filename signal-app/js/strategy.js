// ============================================================================
// HL Open Pro B/S Strategy Engine (1:1 Port of last_high_green_open_sell.pine)
// ============================================================================

export const DEFAULT_CONFIG = {
  symbol: "BTCUSDT",
  tf: "5m",
  htfTf: "15m",
  enableSell: true,
  enableBuy: true,
  swingLeft: 4,
  swingRight: 2,
  candleMode: "consecutive", // "consecutive" | "all"
  maxGapFromSwing: 2,
  lookbackBars: 10,
  includeDoji: false,
  requireLowAfterHigh: true,
  useMaxWait: true,
  maxWaitBars: 40,

  // 8 High Win-Rate Confirmations
  minConf: 8,
  useHtfTrend: true,
  htfEmaLen: 50,
  useRibbonConf: true,
  emaFastLen: 21,
  emaSlowLen: 50,
  useAdxConf: true,
  adxLen: 14,
  adxMin: 20.0,
  useBodyConf: true,
  minBodyRatio: 0.45,
  useVolConf: true,
  volMult: 1.15,
  useRsiConf: true,
  rsiLen: 14,
  useVwapConf: true,
  useAtrFilter: true,
  atrLen: 14,
  minSlAtr: 0.5,
  maxCandleAtr: 2.8,
  cooldownBars: 3,

  // Risk & Trailing SL
  accBalance: 6.0,
  lotSize: 0.01,
  maxLossUsd: 6.0,
  maxLossMode: "skip", // "skip" | "cap"
  slAtrBuf: 0.20,
  exitMode: "hybrid", // "trail" | "opp_conf" | "hybrid"
  useTrailSl: true,
  trailMode: "break", // "break" | "swing"
  useAutoBe: true,
  beTriggerR: 1.3,
  beLockR: 0.25,
  useFixedTp: false,
  rrRatio: 2.5,
  leverage: 1000,
  feePct: 0.08,
};

// --- Technical Indicator Helpers (Pine Script v5 compatible) ---

function calcEMA(values, len) {
  const out = new Array(values.length).fill(null);
  if (values.length < len) return out;
  const k = 2 / (len + 1);
  let sum = 0;
  for (let i = 0; i < len; i++) sum += values[i];
  out[len - 1] = sum / len;
  for (let i = len; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

function calcSMA(values, len) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= len) sum -= values[i - len];
    if (i >= len - 1) out[i] = sum / len;
  }
  return out;
}

function calcRMA(values, len) {
  const out = new Array(values.length).fill(null);
  if (values.length < len) return out;
  let sum = 0;
  for (let i = 0; i < len; i++) sum += values[i];
  out[len - 1] = sum / len;
  for (let i = len; i < values.length; i++) {
    out[i] = (out[i - 1] * (len - 1) + values[i]) / len;
  }
  return out;
}

function calcRSI(closes, len) {
  const n = closes.length;
  const gains = new Array(n).fill(0);
  const losses = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    gains[i] = diff > 0 ? diff : 0;
    losses[i] = diff < 0 ? -diff : 0;
  }
  const avgG = calcRMA(gains, len);
  const avgL = calcRMA(losses, len);
  const out = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    if (avgG[i] === null || avgL[i] === null) continue;
    if (avgL[i] === 0) out[i] = 100;
    else {
      const rs = avgG[i] / avgL[i];
      out[i] = 100 - 100 / (1 + rs);
    }
  }
  return out;
}

function calcATR(candles, len) {
  const n = candles.length;
  const tr = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (i === 0) {
      tr[i] = candles[i].high - candles[i].low;
    } else {
      const prevC = candles[i - 1].close;
      tr[i] = Math.max(
        candles[i].high - candles[i].low,
        Math.abs(candles[i].high - prevC),
        Math.abs(candles[i].low - prevC)
      );
    }
  }
  return calcRMA(tr, len);
}

function calcDMI(candles, len) {
  const n = candles.length;
  const tr = new Array(n).fill(0);
  const plusDM = new Array(n).fill(0);
  const minusDM = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const up = candles[i].high - candles[i - 1].high;
    const down = candles[i - 1].low - candles[i].low;
    plusDM[i] = up > down && up > 0 ? up : 0;
    minusDM[i] = down > up && down > 0 ? down : 0;
    const prevC = candles[i - 1].close;
    tr[i] = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - prevC),
      Math.abs(candles[i].low - prevC)
    );
  }
  const smoothTR = calcRMA(tr, len);
  const smoothPlus = calcRMA(plusDM, len);
  const smoothMinus = calcRMA(minusDM, len);

  const diPlus = new Array(n).fill(null);
  const diMinus = new Array(n).fill(null);
  const dx = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (!smoothTR[i]) continue;
    diPlus[i] = (100 * smoothPlus[i]) / smoothTR[i];
    diMinus[i] = (100 * smoothMinus[i]) / smoothTR[i];
    const sum = diPlus[i] + diMinus[i];
    dx[i] = sum === 0 ? 0 : (100 * Math.abs(diPlus[i] - diMinus[i])) / sum;
  }
  const adx = calcRMA(dx, len);
  return { diPlus, diMinus, adx };
}

function calcSessionVWAP(candles) {
  const out = new Array(candles.length).fill(null);
  let cumPV = 0;
  let cumV = 0;
  let lastDay = -1;
  for (let i = 0; i < candles.length; i++) {
    const day = Math.floor(candles[i].time / 86400);
    if (day !== lastDay) {
      cumPV = 0;
      cumV = 0;
      lastDay = day;
    }
    const hlc3 = (candles[i].high + candles[i].low + candles[i].close) / 3;
    cumPV += hlc3 * candles[i].volume;
    cumV += candles[i].volume;
    out[i] = cumV > 0 ? cumPV / cumV : hlc3;
  }
  return out;
}

function isPivotHigh(candles, idx, left, right) {
  const p = idx - right;
  if (p < left || p + right >= candles.length) return null;
  const val = candles[p].high;
  for (let i = p - left; i <= p + right; i++) {
    if (i === p) continue;
    if (candles[i].high >= val) return null;
  }
  return { price: val, barIdx: p };
}

function isPivotLow(candles, idx, left, right) {
  const p = idx - right;
  if (p < left || p + right >= candles.length) return null;
  const val = candles[p].low;
  for (let i = p - left; i <= p + right; i++) {
    if (i === p) continue;
    if (candles[i].low <= val) return null;
  }
  return { price: val, barIdx: p };
}

// --- Main Strategy Runner ---

export function runStrategy(candles, htfCandles, cfgInput = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...cfgInput };
  const n = candles.length;
  if (n < 60) {
    return {
      ready: false,
      events: [],
      trades: [],
      markers: [],
      series: {},
      state: {},
      stats: { totalTrades: 0, wins: 0, losses: 0, winRate: 0, profitFactor: 0, netPnl: 0 },
    };
  }

  const closes = candles.map((c) => c.close);
  const volumes = candles.map((c) => c.volume);

  const emaFast = calcEMA(closes, cfg.emaFastLen);
  const emaSlow = calcEMA(closes, cfg.emaSlowLen);
  const vwap = calcSessionVWAP(candles);
  const rsi = calcRSI(closes, cfg.rsiLen);
  const volSma = calcSMA(volumes, 20);
  const atr = calcATR(candles, cfg.atrLen);
  const { diPlus, diMinus, adx } = calcDMI(candles, cfg.adxLen);

  // HTF EMA (strictly non-repainting: use latest CLOSED HTF candle prior to bar time)
  const htfCloses = htfCandles.map((c) => c.close);
  const htfEmaArr = calcEMA(htfCloses, cfg.htfEmaLen);

  function getHtfAt(barTime) {
    // Find the last closed HTF candle whose closeTime <= barTime (or time < barTime)
    let found = -1;
    for (let j = htfCandles.length - 1; j >= 0; j--) {
      if (htfCandles[j].isClosed !== false && htfCandles[j].time < barTime) {
        found = j;
        break;
      }
    }
    if (found < 0 || htfEmaArr[found] === null) return { close: null, ema: null };
    return { close: htfCandles[found].close, ema: htfEmaArr[found] };
  }

  const isGreen = (idx) =>
    cfg.includeDoji ? candles[idx].close >= candles[idx].open : candles[idx].close > candles[idx].open;
  const isRed = (idx) =>
    cfg.includeDoji ? candles[idx].close <= candles[idx].open : candles[idx].close < candles[idx].open;

  // State variables
  let sellArmed = false;
  let lastHighPrice = null;
  let lastHighBar = null;
  let lowestGreenOp = null;
  let sellOriginBar = null;
  let greenCount = 0;
  let sellArmedAt = null;

  let buyArmed = false;
  let lastLowPrice = null;
  let lastLowBar = null;
  let highestRedOp = null;
  let buyOriginBar = null;
  let redCount = 0;
  let buyArmedAt = null;

  // Position state
  let posDir = 0; // -1 SELL, 0 FLAT, +1 BUY
  let activeEntry = null;
  let activeSL = null;
  let activeSlDist = null;
  let activeTP = null;
  let activeEntryTime = null;
  let beHit = false;
  let slAdjusted = false;
  let lastCloseBar = null;

  const events = [];
  const trades = [];
  const markers = [];

  let latestChecks = {
    sell: {},
    buy: {},
    htfBias: "NEUTRAL",
    adx: 0,
    rsi: 50,
    atr: 0,
  };

  // Iterate over CLOSED bars (last bar might still be forming live)
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const barConfirmed = c.isClosed !== false;

    // 1. Check active position SL/TP hit intra-bar before new signals
    if (posDir !== 0 && activeSL !== null) {
      let exitPrice = null;
      let exitReason = null;
      if (posDir === -1) {
        if (c.high >= activeSL) {
          exitPrice = activeSL;
          exitReason = slAdjusted ? "TRAIL SL HIT" : "SL HIT";
        } else if (cfg.useFixedTp && activeTP !== null && c.low <= activeTP) {
          exitPrice = activeTP;
          exitReason = "TP HIT";
        }
      } else if (posDir === 1) {
        if (c.low <= activeSL) {
          exitPrice = activeSL;
          exitReason = slAdjusted ? "TRAIL SL HIT" : "SL HIT";
        } else if (cfg.useFixedTp && activeTP !== null && c.high >= activeTP) {
          exitPrice = activeTP;
          exitReason = "TP HIT";
        }
      }

      if (exitPrice !== null) {
        const grossPnl =
          posDir === -1 ? (activeEntry - exitPrice) * cfg.lotSize : (exitPrice - activeEntry) * cfg.lotSize;
        const fees = (activeEntry + exitPrice) * cfg.lotSize * (cfg.feePct / 200);
        const netPnl = grossPnl - fees;

        trades.push({
          dir: posDir === -1 ? "SELL" : "BUY",
          entryTime: activeEntryTime,
          exitTime: c.time,
          entry: activeEntry,
          exit: exitPrice,
          reason: exitReason,
          pnl: netPnl,
          win: netPnl > 0,
        });

        events.push({
          id: `exit-${c.time}-${posDir}`,
          type: "CLOSE",
          dir: posDir === -1 ? "SELL" : "BUY",
          time: c.time,
          price: exitPrice,
          reason: exitReason,
          pnl: netPnl,
          msg: `${posDir === -1 ? "SELL" : "BUY"} CLOSED (${exitReason}) @ ${exitPrice.toFixed(2)} | PnL: ${
            netPnl >= 0 ? "+" : ""
          }$${netPnl.toFixed(2)}`,
        });

        posDir = 0;
        activeEntry = null;
        activeSL = null;
        activeSlDist = null;
        activeTP = null;
        activeEntryTime = null;
        beHit = false;
        slAdjusted = false;
        lastCloseBar = i;
      }
    }

    if (!barConfirmed) continue;

    // 2. Detect Pivot High (SELL Setup)
    const ph = isPivotHigh(candles, i, cfg.swingLeft, cfg.swingRight);
    if (ph) {
      lastHighPrice = ph.price;
      lastHighBar = ph.barIdx;

      if (cfg.enableSell) {
        let minOpen = null;
        let minIdx = null;
        let gCount = 0;

        if (cfg.candleMode === "consecutive") {
          let startIdx = null;
          const maxGap = Math.min(cfg.maxGapFromSwing, ph.barIdx);
          for (let g = 0; g <= maxGap; g++) {
            const idx = ph.barIdx - g;
            if (isGreen(idx)) {
              startIdx = idx;
              break;
            }
          }
          if (startIdx !== null) {
            for (let k = 0; k <= Math.min(100, startIdx); k++) {
              const idx = startIdx - k;
              if (isGreen(idx)) {
                gCount++;
                if (minOpen === null || candles[idx].open < minOpen) {
                  minOpen = candles[idx].open;
                  minIdx = idx;
                }
              } else break;
            }
          }
        } else {
          const maxBack = Math.min(cfg.lookbackBars - 1, ph.barIdx);
          for (let k = 0; k <= maxBack; k++) {
            const idx = ph.barIdx - k;
            if (isGreen(idx)) {
              gCount++;
              if (minOpen === null || candles[idx].open < minOpen) {
                minOpen = candles[idx].open;
                minIdx = idx;
              }
            }
          }
        }

        if (minOpen !== null && minIdx !== null) {
          lowestGreenOp = minOpen;
          sellOriginBar = minIdx;
          greenCount = gCount;
          sellArmedAt = i;
          sellArmed = true;

          markers.push({
            time: candles[lastHighBar].time,
            position: "aboveBar",
            color: "#ef4444",
            shape: "circle",
            text: "HIGH",
          });
        }
      }
    }

    // 3. Detect Pivot Low After Last High (BUY Setup)
    const pl = isPivotLow(candles, i, cfg.swingLeft, cfg.swingRight);
    if (cfg.enableBuy && pl) {
      const afterHighOk = !cfg.requireLowAfterHigh || (lastHighBar !== null && pl.barIdx > lastHighBar);
      if (afterHighOk) {
        let maxOpen = null;
        let maxIdx = null;
        let rCount = 0;

        if (cfg.candleMode === "consecutive") {
          let startIdx = null;
          const maxGap = Math.min(cfg.maxGapFromSwing, pl.barIdx);
          for (let g = 0; g <= maxGap; g++) {
            const idx = pl.barIdx - g;
            if (isRed(idx)) {
              startIdx = idx;
              break;
            }
          }
          if (startIdx !== null) {
            for (let k = 0; k <= Math.min(100, startIdx); k++) {
              const idx = startIdx - k;
              if (isRed(idx)) {
                rCount++;
                if (maxOpen === null || candles[idx].open > maxOpen) {
                  maxOpen = candles[idx].open;
                  maxIdx = idx;
                }
              } else break;
            }
          }
        } else {
          const maxBack = Math.min(cfg.lookbackBars - 1, pl.barIdx);
          for (let k = 0; k <= maxBack; k++) {
            const idx = pl.barIdx - k;
            if (isRed(idx)) {
              rCount++;
              if (maxOpen === null || candles[idx].open > maxOpen) {
                maxOpen = candles[idx].open;
                maxIdx = idx;
              }
            }
          }
        }

        if (maxOpen !== null && maxIdx !== null) {
          lastLowPrice = pl.price;
          lastLowBar = pl.barIdx;
          highestRedOp = maxOpen;
          buyOriginBar = maxIdx;
          redCount = rCount;
          buyArmedAt = i;
          buyArmed = true;

          markers.push({
            time: candles[lastLowBar].time,
            position: "belowBar",
            color: "#22c55e",
            shape: "circle",
            text: "LOW",
          });
        }
      }
    }

    // 4. Update Armed High/Low & Expire Old Setups
    if (sellArmed) {
      if (c.high > lastHighPrice) {
        lastHighPrice = c.high;
        lastHighBar = i;
      }
      if (cfg.useMaxWait && i - sellArmedAt > cfg.maxWaitBars) sellArmed = false;
    }
    if (buyArmed) {
      if (c.low < lastLowPrice) {
        lastLowPrice = c.low;
        lastLowBar = i;
      }
      if (cfg.useMaxWait && i - buyArmedAt > cfg.maxWaitBars) buyArmed = false;
    }

    // Skip confirmation checks until indicators warm up
    if (
      emaFast[i] === null ||
      emaSlow[i] === null ||
      i < 3 ||
      emaSlow[i - 3] === null ||
      rsi[i] === null ||
      rsi[i - 1] === null ||
      volSma[i] === null ||
      atr[i] === null ||
      adx[i] === null
    ) {
      continue;
    }

    const htf = getHtfAt(c.time);
    const cooldownOk = lastCloseBar === null || i - lastCloseBar >= cfg.cooldownBars;

    const cRange = c.high - c.low;
    const bodyRatio = cRange > 0 ? Math.abs(c.close - c.open) / cRange : 0;
    const volOk = !cfg.useVolConf || c.volume > volSma[i] * cfg.volMult;
    const candleAtrOk = !cfg.useAtrFilter || cRange <= atr[i] * cfg.maxCandleAtr;

    const sellHtfOk = !cfg.useHtfTrend || (htf.close !== null && htf.close < htf.ema);
    const buyHtfOk = !cfg.useHtfTrend || (htf.close !== null && htf.close > htf.ema);

    const sellRibbonOk = !cfg.useRibbonConf || (c.close < emaFast[i] && emaFast[i] < emaSlow[i] && emaSlow[i] < emaSlow[i - 3]);
    const buyRibbonOk = !cfg.useRibbonConf || (c.close > emaFast[i] && emaFast[i] > emaSlow[i] && emaSlow[i] > emaSlow[i - 3]);

    const sellAdxOk = !cfg.useAdxConf || (adx[i] >= cfg.adxMin && diMinus[i] > diPlus[i]);
    const buyAdxOk = !cfg.useAdxConf || (adx[i] >= cfg.adxMin && diPlus[i] > diMinus[i]);

    const sellBodyOk = !cfg.useBodyConf || (c.close < c.open && bodyRatio >= cfg.minBodyRatio);
    const buyBodyOk = !cfg.useBodyConf || (c.close > c.open && bodyRatio >= cfg.minBodyRatio);

    const sellRsiOk = !cfg.useRsiConf || (rsi[i] > 30 && rsi[i] < 50 && rsi[i] < rsi[i - 1]);
    const buyRsiOk = !cfg.useRsiConf || (rsi[i] > 50 && rsi[i] < 70 && rsi[i] > rsi[i - 1]);

    const sellVwapOk = !cfg.useVwapConf || c.close < vwap[i];
    const buyVwapOk = !cfg.useVwapConf || c.close > vwap[i];

    const estRoundFee = cfg.lotSize * c.close * (cfg.feePct / 100);
    const maxSlMove = Math.max(10.0, (cfg.maxLossUsd - estRoundFee) / cfg.lotSize);
    const slBuf = atr[i] * cfg.slAtrBuf;

    const rawSellSl = sellArmed ? lastHighPrice + slBuf : null;
    const rawSellDist = rawSellSl !== null ? rawSellSl - c.close : null;
    const sellSlAtrOk = !cfg.useAtrFilter || (rawSellDist !== null && rawSellDist >= atr[i] * cfg.minSlAtr);
    const sellWithinMax = cfg.maxLossMode === "cap" || (rawSellDist !== null && rawSellDist <= maxSlMove);

    const rawBuySl = buyArmed ? lastLowPrice - slBuf : null;
    const rawBuyDist = rawBuySl !== null ? c.close - rawBuySl : null;
    const buySlAtrOk = !cfg.useAtrFilter || (rawBuyDist !== null && rawBuyDist >= atr[i] * cfg.minSlAtr);
    const buyWithinMax = cfg.maxLossMode === "cap" || (rawBuyDist !== null && rawBuyDist <= maxSlMove);

    const sellScore =
      (sellHtfOk ? 1 : 0) +
      (sellRibbonOk ? 1 : 0) +
      (sellAdxOk ? 1 : 0) +
      (sellBodyOk ? 1 : 0) +
      (volOk ? 1 : 0) +
      (sellRsiOk ? 1 : 0) +
      (sellVwapOk ? 1 : 0) +
      (candleAtrOk && sellSlAtrOk ? 1 : 0);

    const buyScore =
      (buyHtfOk ? 1 : 0) +
      (buyRibbonOk ? 1 : 0) +
      (buyAdxOk ? 1 : 0) +
      (buyBodyOk ? 1 : 0) +
      (volOk ? 1 : 0) +
      (buyRsiOk ? 1 : 0) +
      (buyVwapOk ? 1 : 0) +
      (candleAtrOk && buySlAtrOk ? 1 : 0);

    const minReq = cfg.minConf ?? 8;
    const sellConfOk = sellScore >= minReq;
    const buyConfOk = buyScore >= minReq;

    latestChecks = {
      htfBias: htf.close === null ? "LOADING" : htf.close > htf.ema ? "BULL" : "BEAR",
      adx: adx[i],
      rsi: rsi[i],
      atr: atr[i],
      sell: {
        htf: sellHtfOk,
        ribbon: sellRibbonOk,
        adx: sellAdxOk,
        body: sellBodyOk,
        vol: volOk,
        rsi: sellRsiOk,
        vwap: sellVwapOk,
        atr: candleAtrOk && sellSlAtrOk,
      },
      buy: {
        htf: buyHtfOk,
        ribbon: buyRibbonOk,
        adx: buyAdxOk,
        body: buyBodyOk,
        vol: volOk,
        rsi: buyRsiOk,
        vwap: buyVwapOk,
        atr: candleAtrOk && buySlAtrOk,
      },
    };

    // 5. New Order Entries (when flat)
    const sellTrigger =
      cfg.enableSell &&
      sellArmed &&
      sellConfOk &&
      cooldownOk &&
      posDir === 0 &&
      c.close < lowestGreenOp &&
      lastHighPrice > c.close &&
      sellWithinMax;

    const buyTrigger =
      cfg.enableBuy &&
      buyArmed &&
      buyConfOk &&
      cooldownOk &&
      posDir === 0 &&
      c.close > highestRedOp &&
      lastLowPrice < c.close &&
      buyWithinMax &&
      !sellTrigger;

    const exitMode = cfg.exitMode || "hybrid";
    const useOppConfExit = exitMode === "opp_conf" || exitMode === "hybrid";
    const useTrailAndBe = exitMode !== "opp_conf";

    if (sellTrigger) {
      const entryPx = c.close;
      const slPx = exitMode === "opp_conf" ? entryPx + maxSlMove : Math.min(rawSellSl, entryPx + maxSlMove);
      const slDist = slPx - entryPx;
      const tpPx = entryPx - slDist * cfg.rrRatio;
      const riskUsd = slDist * cfg.lotSize;

      posDir = -1;
      activeEntry = entryPx;
      activeSL = slPx;
      activeSlDist = slDist;
      activeTP = cfg.useFixedTp ? tpPx : null;
      activeEntryTime = c.time;
      beHit = false;
      slAdjusted = false;
      sellArmed = false;

      markers.push({
        time: c.time,
        position: "aboveBar",
        color: "#ef4444",
        shape: "arrowDown",
        text: "SELL",
      });

      events.push({
        id: `sell-${c.time}`,
        type: "SELL",
        dir: "SELL",
        time: c.time,
        price: entryPx,
        sl: slPx,
        tp: activeTP,
        riskUsd,
        msg: `SELL ORDER | Entry: ${entryPx.toFixed(2)} | SL: ${slPx.toFixed(2)} | Risk: $${riskUsd.toFixed(2)}`,
      });
    } else if (buyTrigger) {
      const entryPx = c.close;
      const slPx = exitMode === "opp_conf" ? entryPx - maxSlMove : Math.max(rawBuySl, entryPx - maxSlMove);
      const slDist = entryPx - slPx;
      const tpPx = entryPx + slDist * cfg.rrRatio;
      const riskUsd = slDist * cfg.lotSize;

      posDir = 1;
      activeEntry = entryPx;
      activeSL = slPx;
      activeSlDist = slDist;
      activeTP = cfg.useFixedTp ? tpPx : null;
      activeEntryTime = c.time;
      beHit = false;
      slAdjusted = false;
      buyArmed = false;

      markers.push({
        time: c.time,
        position: "belowBar",
        color: "#22c55e",
        shape: "arrowUp",
        text: "BUY",
      });

      events.push({
        id: `buy-${c.time}`,
        type: "BUY",
        dir: "BUY",
        time: c.time,
        price: entryPx,
        sl: slPx,
        tp: activeTP,
        riskUsd,
        msg: `BUY ORDER | Entry: ${entryPx.toFixed(2)} | SL: ${slPx.toFixed(2)} | Risk: $${riskUsd.toFixed(2)}`,
      });
    } else if (posDir !== 0 && activeSL !== null) {
      // 6A. Opposite Confirmed Setup Exit (for opp_conf and hybrid modes)
      let oppClosed = false;
      if (useOppConfExit) {
        if (posDir === -1 && buyArmed && buyConfOk && c.close > highestRedOp) {
          buyArmed = false;
          oppClosed = true;
        } else if (posDir === 1 && sellArmed && sellConfOk && c.close < lowestGreenOp) {
          sellArmed = false;
          oppClosed = true;
        }
      }

      if (oppClosed) {
        const exitPrice = c.close;
        const dirName = posDir === -1 ? "SELL" : "BUY";
        const oppReason = posDir === -1 ? "OPP CONF BUY" : "OPP CONF SELL";
        const grossPnl = posDir === -1 ? (activeEntry - exitPrice) * cfg.lotSize : (exitPrice - activeEntry) * cfg.lotSize;
        const fees = (activeEntry + exitPrice) * cfg.lotSize * (cfg.feePct / 200);
        const netPnl = grossPnl - fees;

        trades.push({
          dir: dirName,
          entryTime: activeEntryTime,
          exitTime: c.time,
          entry: activeEntry,
          exit: exitPrice,
          reason: oppReason,
          pnl: netPnl,
          win: netPnl > 0,
        });

        markers.push({
          time: c.time,
          position: posDir === -1 ? "belowBar" : "aboveBar",
          color: "#facc15",
          shape: "circle",
          text: "OPP EXIT",
        });

        events.push({
          id: `oppexit-${c.time}-${posDir}`,
          type: "CLOSE",
          dir: dirName,
          time: c.time,
          price: exitPrice,
          reason: oppReason,
          pnl: netPnl,
          msg: `${dirName} CLOSED (${oppReason}) @ ${exitPrice.toFixed(2)} | PnL: ${
            netPnl >= 0 ? "+" : ""
          }$${netPnl.toFixed(2)}`,
        });

        posDir = 0;
        activeEntry = null;
        activeSL = null;
        activeSlDist = null;
        activeTP = null;
        activeEntryTime = null;
        beHit = false;
        slAdjusted = false;
        lastCloseBar = i;
        continue;
      }

      // 6B. Manage Open Trade: Auto BE+ & Smart Trailing SL on New Setup
      const feeBuf = cfg.feePct / 100 + 0.0001;

      if (useTrailAndBe && posDir === -1) {
        if (cfg.useAutoBe && !beHit && activeSlDist && c.low <= activeEntry - activeSlDist * cfg.beTriggerR) {
          beHit = true;
          const beSl = activeEntry * (1 - feeBuf) - activeSlDist * cfg.beLockR;
          if (beSl < activeSL) {
            activeSL = beSl;
            slAdjusted = true;
            markers.push({ time: c.time, position: "aboveBar", color: "#84cc16", shape: "circle", text: "BE+" });
            events.push({
              id: `be-sell-${c.time}`,
              type: "BE+",
              dir: "SELL",
              time: c.time,
              price: activeSL,
              msg: `SELL SL -> BE+ @ ${activeSL.toFixed(2)} (Profit Locked)`,
            });
          }
        }

        if (cfg.useTrailSl) {
          let candSl = null;
          if (cfg.trailMode === "break" && sellArmed && c.close < lowestGreenOp) {
            candSl = lastHighPrice + slBuf;
            sellArmed = false;
          } else if (cfg.trailMode === "swing" && ph) {
            candSl = ph.price + slBuf;
          }
          if (candSl !== null && candSl < activeSL && candSl > c.close) {
            activeSL = candSl;
            slAdjusted = true;
            markers.push({ time: c.time, position: "aboveBar", color: "#06b6d4", shape: "circle", text: "SL ADJ" });
            events.push({
              id: `sladj-sell-${c.time}`,
              type: "SL_ADJ",
              dir: "SELL",
              time: c.time,
              price: activeSL,
              msg: `SELL SL UPDATED (New Setup) -> ${activeSL.toFixed(2)}`,
            });
          }
        }
      } else if (useTrailAndBe && posDir === 1) {
        if (cfg.useAutoBe && !beHit && activeSlDist && c.high >= activeEntry + activeSlDist * cfg.beTriggerR) {
          beHit = true;
          const beSl = activeEntry * (1 + feeBuf) + activeSlDist * cfg.beLockR;
          if (beSl > activeSL) {
            activeSL = beSl;
            slAdjusted = true;
            markers.push({ time: c.time, position: "belowBar", color: "#84cc16", shape: "circle", text: "BE+" });
            events.push({
              id: `be-buy-${c.time}`,
              type: "BE+",
              dir: "BUY",
              time: c.time,
              price: activeSL,
              msg: `BUY SL -> BE+ @ ${activeSL.toFixed(2)} (Profit Locked)`,
            });
          }
        }

        if (cfg.useTrailSl) {
          let candSl = null;
          if (cfg.trailMode === "break" && buyArmed && c.close > highestRedOp) {
            candSl = lastLowPrice - slBuf;
            buyArmed = false;
          } else if (cfg.trailMode === "swing" && pl) {
            candSl = pl.price - slBuf;
          }
          if (candSl !== null && candSl > activeSL && candSl < c.close) {
            activeSL = candSl;
            slAdjusted = true;
            markers.push({ time: c.time, position: "belowBar", color: "#06b6d4", shape: "circle", text: "SL ADJ" });
            events.push({
              id: `sladj-buy-${c.time}`,
              type: "SL_ADJ",
              dir: "BUY",
              time: c.time,
              price: activeSL,
              msg: `BUY SL UPDATED (New Setup) -> ${activeSL.toFixed(2)}`,
            });
          }
        }
      }
    }
  }

  // Compute Stats
  const totalTrades = trades.length;
  const wins = trades.filter((t) => t.win).length;
  const losses = totalTrades - wins;
  const grossProfit = trades.filter((t) => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnl < 0).reduce((s, t) => s + t.pnl, 0));
  const netPnl = trades.reduce((s, t) => s + t.pnl, 0);
  const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99.9 : 0;

  // Format indicator line series for chart
  const toLine = (arr) =>
    candles
      .map((c, idx) => (arr[idx] !== null ? { time: c.time, value: arr[idx] } : null))
      .filter(Boolean);

  return {
    ready: true,
    events: events.reverse(), // newest first
    trades: trades.reverse(),
    markers,
    series: {
      emaFast: toLine(emaFast),
      emaSlow: toLine(emaSlow),
      vwap: toLine(vwap),
    },
    state: {
      sellArmed,
      lastHighPrice,
      lowestGreenOp,
      greenCount,
      buyArmed,
      lastLowPrice,
      highestRedOp,
      redCount,
      posDir,
      activeEntry,
      activeSL,
      activeTP,
      beHit,
      slAdjusted,
      checks: latestChecks,
    },
    stats: {
      totalTrades,
      wins,
      losses,
      winRate,
      profitFactor,
      netPnl,
    },
  };
}
