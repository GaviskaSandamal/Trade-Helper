// ============================================================================
// HL Open Pro v2 Strategy Engine
// Upgrades over v1:
// 1. 50% Partial TP at 1.0R + Instant BE+ (boosts Profitable Trades %)
// 2. Stage-2 Profit Lock at 2.0R -> SL moves to +1.0R + New-Setup Trailing SL
// 3. EMA-ATR Trend Expansion Filter (avoids tangled sideways chop)
// 4. Dynamic Risk-Based Qty (exact $MaxRisk per trade across ANY coin!)
// ============================================================================

export const SCANNER_SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT"];

export const DEFAULT_CONFIG_V2 = {
  symbol: "BTCUSDT",
  tf: "5m",
  htfTf: "15m",
  enableSell: true,
  enableBuy: true,
  swingLeft: 4,
  swingRight: 2,
  candleMode: "consecutive",
  maxGapFromSwing: 2,
  lookbackBars: 10,
  includeDoji: false,
  requireLowAfterHigh: false, // Allows standalone higher-lows in strong uptrends for more profitable BUY setups
  useMaxWait: true,
  maxWaitBars: 40,

  // Confirmations
  minConf: 8,
  useHtfTrend: true,
  htfEmaLen: 50,
  useRibbonConf: true,
  emaFastLen: 21,
  emaSlowLen: 50,
  minEmaSepAtr: 0.25, // Avoid tangled EMA chop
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
  cooldownBars: 2,

  // v2 Risk, Partial TP & 2-Stage Profit Lock
  accBalance: 6.0,
  riskPerTradeUsd: 3.0, // Risk $3 per trade (safe for $6 account across multiple coins)
  slAtrBuf: 0.25,
  exitMode: "hybrid", // "hybrid" | "opp_conf" | "trail"
  usePartialTp: true,
  partialTpR: 1.0, // Take 50% profit at +1.0R & lock BE+
  partialPct: 0.5,
  useAutoBe: true,
  beLockR: 0.15,
  useStage2Lock: true,
  stage2TriggerR: 2.0,
  stage2LockR: 1.0,
  useTrailSl: true,
  trailMode: "break",
  useFixedTp: false,
  rrRatio: 3.0,
  feePct: 0.08,
};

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
    else out[i] = 100 - 100 / (1 + avgG[i] / avgL[i]);
  }
  return out;
}

function calcATR(candles, len) {
  const n = candles.length;
  const tr = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (i === 0) tr[i] = candles[i].high - candles[i].low;
    else {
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
  return { diPlus, diMinus, adx: calcRMA(dx, len) };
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
    if (i !== p && candles[i].high >= val) return null;
  }
  return { price: val, barIdx: p };
}

function isPivotLow(candles, idx, left, right) {
  const p = idx - right;
  if (p < left || p + right >= candles.length) return null;
  const val = candles[p].low;
  for (let i = p - left; i <= p + right; i++) {
    if (i !== p && candles[i].low <= val) return null;
  }
  return { price: val, barIdx: p };
}

export function runStrategyV2(candles, htfCandles, cfgInput = {}) {
  const cfg = { ...DEFAULT_CONFIG_V2, ...cfgInput };
  const n = candles.length;
  if (n < 60) {
    return {
      ready: false,
      symbol: cfg.symbol,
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

  const htfCloses = htfCandles.map((c) => c.close);
  const htfEmaArr = calcEMA(htfCloses, cfg.htfEmaLen);

  function getHtfAt(barTime) {
    for (let j = htfCandles.length - 1; j >= 0; j--) {
      if (htfCandles[j].isClosed !== false && htfCandles[j].time < barTime) {
        return htfEmaArr[j] !== null ? { close: htfCandles[j].close, ema: htfEmaArr[j] } : { close: null, ema: null };
      }
    }
    return { close: null, ema: null };
  }

  const isGreen = (idx) => (cfg.includeDoji ? candles[idx].close >= candles[idx].open : candles[idx].close > candles[idx].open);
  const isRed = (idx) => (cfg.includeDoji ? candles[idx].close <= candles[idx].open : candles[idx].close < candles[idx].open);
  const dp = candles[n - 1].close < 1 ? 5 : candles[n - 1].close < 20 ? 4 : 2;
  const fPx = (v) => Number(v).toFixed(dp);

  let sellArmed = false, lastHighPrice = null, lastHighBar = null, lowestGreenOp = null, greenCount = 0, sellArmedAt = null;
  let buyArmed = false, lastLowPrice = null, lastLowBar = null, highestRedOp = null, redCount = 0, buyArmedAt = null;

  let posDir = 0;
  let activeEntry = null, activeSL = null, activeSlDist = null, activeTP = null, activeQty = 0, remQty = 0;
  let activeEntryTime = null, realizedPartialPnl = 0;
  let partialHit = false, stage2Hit = false, slAdjusted = false, lastCloseBar = null;

  const events = [], trades = [], markers = [];
  let latestChecks = { sell: {}, buy: {}, htfBias: "LOADING", adx: 0, rsi: 50, atr: 0 };

  const exitMode = cfg.exitMode || "hybrid";
  const useOppConfExit = exitMode === "opp_conf" || exitMode === "hybrid";
  const useTrailAndBe = exitMode !== "opp_conf";

  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const barConfirmed = c.isClosed !== false;

    // 1. Check active position Partial TP, Stage-2 Lock & SL/TP Hit
    if (posDir !== 0 && activeSL !== null) {
      // Check Partial TP intra-bar first (if target hit before SL)
      if (cfg.usePartialTp && !partialHit && activeSlDist) {
        const ptPrice = posDir === -1 ? activeEntry - activeSlDist * cfg.partialTpR : activeEntry + activeSlDist * cfg.partialTpR;
        const ptHit = posDir === -1 ? c.low <= ptPrice : c.high >= ptPrice;
        if (ptHit) {
          partialHit = true;
          const pQty = activeQty * cfg.partialPct;
          remQty = activeQty - pQty;
          const gross = posDir === -1 ? (activeEntry - ptPrice) * pQty : (ptPrice - activeEntry) * pQty;
          const fee = (activeEntry + ptPrice) * pQty * (cfg.feePct / 200);
          realizedPartialPnl += gross - fee;

          // Move SL to BE+
          const feeBuf = cfg.feePct / 100 + 0.0001;
          if (cfg.useAutoBe) {
            const beSl = posDir === -1
              ? activeEntry * (1 - feeBuf) - activeSlDist * cfg.beLockR
              : activeEntry * (1 + feeBuf) + activeSlDist * cfg.beLockR;
            if ((posDir === -1 && beSl < activeSL) || (posDir === 1 && beSl > activeSL)) {
              activeSL = beSl;
              slAdjusted = true;
            }
          }

          markers.push({
            time: c.time,
            position: posDir === -1 ? "belowBar" : "aboveBar",
            color: "#84cc16",
            shape: "circle",
            text: "TP1 50%",
          });
          events.push({
            id: `tp1-${cfg.symbol}-${c.time}`,
            symbol: cfg.symbol,
            type: "TP1",
            dir: posDir === -1 ? "SELL" : "BUY",
            time: c.time,
            price: ptPrice,
            msg: `[${cfg.symbol}] 50% TP1 @ ${fPx(ptPrice)} (+$${realizedPartialPnl.toFixed(2)}) • SL -> BE+ ${fPx(activeSL)}`,
          });
        }
      }

      // Stage 2 Profit Lock (+2.0R -> SL to +1.0R)
      if (useTrailAndBe && cfg.useStage2Lock && !stage2Hit && activeSlDist) {
        const s2Trigger = posDir === -1 ? activeEntry - activeSlDist * cfg.stage2TriggerR : activeEntry + activeSlDist * cfg.stage2TriggerR;
        if ((posDir === -1 && c.low <= s2Trigger) || (posDir === 1 && c.high >= s2Trigger)) {
          stage2Hit = true;
          const s2Sl = posDir === -1 ? activeEntry - activeSlDist * cfg.stage2LockR : activeEntry + activeSlDist * cfg.stage2LockR;
          if ((posDir === -1 && s2Sl < activeSL) || (posDir === 1 && s2Sl > activeSL)) {
            activeSL = s2Sl;
            slAdjusted = true;
            events.push({
              id: `s2-${cfg.symbol}-${c.time}`,
              symbol: cfg.symbol,
              type: "SL_ADJ",
              dir: posDir === -1 ? "SELL" : "BUY",
              time: c.time,
              price: activeSL,
              msg: `[${cfg.symbol}] STAGE-2 LOCK (+${cfg.stage2LockR}R) -> SL ${fPx(activeSL)}`,
            });
          }
        }
      }

      // Check SL / Final TP Hit
      let exitPrice = null, exitReason = null;
      if (posDir === -1) {
        if (c.high >= activeSL) {
          exitPrice = activeSL;
          exitReason = partialHit ? "BE+/TRAIL EXIT" : slAdjusted ? "TRAIL SL" : "SL HIT";
        } else if (cfg.useFixedTp && activeTP !== null && c.low <= activeTP) {
          exitPrice = activeTP;
          exitReason = "FINAL TP";
        }
      } else {
        if (c.low <= activeSL) {
          exitPrice = activeSL;
          exitReason = partialHit ? "BE+/TRAIL EXIT" : slAdjusted ? "TRAIL SL" : "SL HIT";
        } else if (cfg.useFixedTp && activeTP !== null && c.high >= activeTP) {
          exitPrice = activeTP;
          exitReason = "FINAL TP";
        }
      }

      if (exitPrice !== null) {
        const grossRem = posDir === -1 ? (activeEntry - exitPrice) * remQty : (exitPrice - activeEntry) * remQty;
        const feeRem = (activeEntry + exitPrice) * remQty * (cfg.feePct / 200);
        const totalPnl = realizedPartialPnl + (grossRem - feeRem);
        const dirName = posDir === -1 ? "SELL" : "BUY";

        trades.push({
          symbol: cfg.symbol,
          dir: dirName,
          entryTime: activeEntryTime,
          exitTime: c.time,
          entry: activeEntry,
          exit: exitPrice,
          reason: exitReason,
          pnl: totalPnl,
          win: totalPnl > 0,
        });
        events.push({
          id: `exit-${cfg.symbol}-${c.time}-${posDir}`,
          symbol: cfg.symbol,
          type: "CLOSE",
          dir: dirName,
          time: c.time,
          price: exitPrice,
          reason: exitReason,
          pnl: totalPnl,
          msg: `[${cfg.symbol}] ${dirName} CLOSED (${exitReason}) @ ${fPx(exitPrice)} | PnL: ${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)}`,
        });

        posDir = 0; activeEntry = null; activeSL = null; activeSlDist = null; activeTP = null;
        activeQty = 0; remQty = 0; realizedPartialPnl = 0; partialHit = false; stage2Hit = false; slAdjusted = false;
        lastCloseBar = i;
      }
    }

    if (!barConfirmed) continue;

    // 2. Detect Pivot High -> Lowest Green Open
    const ph = isPivotHigh(candles, i, cfg.swingLeft, cfg.swingRight);
    if (ph) {
      lastHighPrice = ph.price;
      lastHighBar = ph.barIdx;
      if (cfg.enableSell) {
        let minOpen = null, gCount = 0;
        if (cfg.candleMode === "consecutive") {
          let startIdx = null;
          for (let g = 0; g <= Math.min(cfg.maxGapFromSwing, ph.barIdx); g++) {
            if (isGreen(ph.barIdx - g)) { startIdx = ph.barIdx - g; break; }
          }
          if (startIdx !== null) {
            for (let k = 0; k <= Math.min(100, startIdx); k++) {
              const idx = startIdx - k;
              if (isGreen(idx)) { gCount++; if (minOpen === null || candles[idx].open < minOpen) minOpen = candles[idx].open; }
              else break;
            }
          }
        } else {
          for (let k = 0; k <= Math.min(cfg.lookbackBars - 1, ph.barIdx); k++) {
            const idx = ph.barIdx - k;
            if (isGreen(idx)) { gCount++; if (minOpen === null || candles[idx].open < minOpen) minOpen = candles[idx].open; }
          }
        }
        if (minOpen !== null) {
          lowestGreenOp = minOpen; greenCount = gCount; sellArmedAt = i; sellArmed = true;
          markers.push({ time: candles[lastHighBar].time, position: "aboveBar", color: "#ef4444", shape: "circle", text: "H" });
        }
      }
    }

    // 3. Detect Pivot Low -> Highest Red Open
    const pl = isPivotLow(candles, i, cfg.swingLeft, cfg.swingRight);
    if (cfg.enableBuy && pl) {
      const afterHighOk = !cfg.requireLowAfterHigh || (lastHighBar !== null && pl.barIdx > lastHighBar);
      if (afterHighOk) {
        let maxOpen = null, rCount = 0;
        if (cfg.candleMode === "consecutive") {
          let startIdx = null;
          for (let g = 0; g <= Math.min(cfg.maxGapFromSwing, pl.barIdx); g++) {
            if (isRed(pl.barIdx - g)) { startIdx = pl.barIdx - g; break; }
          }
          if (startIdx !== null) {
            for (let k = 0; k <= Math.min(100, startIdx); k++) {
              const idx = startIdx - k;
              if (isRed(idx)) { rCount++; if (maxOpen === null || candles[idx].open > maxOpen) maxOpen = candles[idx].open; }
              else break;
            }
          }
        } else {
          for (let k = 0; k <= Math.min(cfg.lookbackBars - 1, pl.barIdx); k++) {
            const idx = pl.barIdx - k;
            if (isRed(idx)) { rCount++; if (maxOpen === null || candles[idx].open > maxOpen) maxOpen = candles[idx].open; }
          }
        }
        if (maxOpen !== null) {
          lastLowPrice = pl.price; lastLowBar = pl.barIdx; highestRedOp = maxOpen; redCount = rCount; buyArmedAt = i; buyArmed = true;
          markers.push({ time: candles[lastLowBar].time, position: "belowBar", color: "#22c55e", shape: "circle", text: "L" });
        }
      }
    }

    if (sellArmed) {
      if (c.high > lastHighPrice) { lastHighPrice = c.high; lastHighBar = i; }
      if (cfg.useMaxWait && i - sellArmedAt > cfg.maxWaitBars) sellArmed = false;
    }
    if (buyArmed) {
      if (c.low < lastLowPrice) { lastLowPrice = c.low; lastLowBar = i; }
      if (cfg.useMaxWait && i - buyArmedAt > cfg.maxWaitBars) buyArmed = false;
    }

    if (emaFast[i] === null || emaSlow[i] === null || i < 3 || emaSlow[i - 3] === null || rsi[i] === null || rsi[i - 1] === null || volSma[i] === null || atr[i] === null || adx[i] === null) continue;

    const htf = getHtfAt(c.time);
    const cooldownOk = lastCloseBar === null || i - lastCloseBar >= cfg.cooldownBars;
    const cRange = c.high - c.low;
    const bodyRatio = cRange > 0 ? Math.abs(c.close - c.open) / cRange : 0;
    const emaSepOk = Math.abs(emaFast[i] - emaSlow[i]) >= atr[i] * cfg.minEmaSepAtr;

    const volOk = !cfg.useVolConf || c.volume > volSma[i] * cfg.volMult;
    const candleAtrOk = !cfg.useAtrFilter || cRange <= atr[i] * cfg.maxCandleAtr;

    const sellHtfOk = !cfg.useHtfTrend || (htf.close !== null && htf.close < htf.ema);
    const buyHtfOk = !cfg.useHtfTrend || (htf.close !== null && htf.close > htf.ema);
    const sellRibbonOk = !cfg.useRibbonConf || (c.close < emaFast[i] && emaFast[i] < emaSlow[i] && emaSlow[i] < emaSlow[i - 3] && emaSepOk);
    const buyRibbonOk = !cfg.useRibbonConf || (c.close > emaFast[i] && emaFast[i] > emaSlow[i] && emaSlow[i] > emaSlow[i - 3] && emaSepOk);
    const sellAdxOk = !cfg.useAdxConf || (adx[i] >= cfg.adxMin && diMinus[i] > diPlus[i]);
    const buyAdxOk = !cfg.useAdxConf || (adx[i] >= cfg.adxMin && diPlus[i] > diMinus[i]);
    const sellBodyOk = !cfg.useBodyConf || (c.close < c.open && bodyRatio >= cfg.minBodyRatio);
    const buyBodyOk = !cfg.useBodyConf || (c.close > c.open && bodyRatio >= cfg.minBodyRatio);
    const sellRsiOk = !cfg.useRsiConf || (rsi[i] > 28 && rsi[i] < 50 && rsi[i] < rsi[i - 1]);
    const buyRsiOk = !cfg.useRsiConf || (rsi[i] > 50 && rsi[i] < 72 && rsi[i] > rsi[i - 1]);
    const sellVwapOk = !cfg.useVwapConf || c.close < vwap[i];
    const buyVwapOk = !cfg.useVwapConf || c.close > vwap[i];

    const slBuf = atr[i] * cfg.slAtrBuf;
    const rawSellSl = sellArmed ? lastHighPrice + slBuf : null;
    const rawSellDist = rawSellSl !== null ? rawSellSl - c.close : null;
    const sellSlAtrOk = !cfg.useAtrFilter || (rawSellDist !== null && rawSellDist >= atr[i] * cfg.minSlAtr);

    const rawBuySl = buyArmed ? lastLowPrice - slBuf : null;
    const rawBuyDist = rawBuySl !== null ? c.close - rawBuySl : null;
    const buySlAtrOk = !cfg.useAtrFilter || (rawBuyDist !== null && rawBuyDist >= atr[i] * cfg.minSlAtr);

    const sellScore = (sellHtfOk?1:0)+(sellRibbonOk?1:0)+(sellAdxOk?1:0)+(sellBodyOk?1:0)+(volOk?1:0)+(sellRsiOk?1:0)+(sellVwapOk?1:0)+((candleAtrOk && sellSlAtrOk)?1:0);
    const buyScore = (buyHtfOk?1:0)+(buyRibbonOk?1:0)+(buyAdxOk?1:0)+(buyBodyOk?1:0)+(volOk?1:0)+(buyRsiOk?1:0)+(buyVwapOk?1:0)+((candleAtrOk && buySlAtrOk)?1:0);

    const minReq = cfg.minConf ?? 8;
    const sellConfOk = sellScore >= minReq;
    const buyConfOk = buyScore >= minReq;

    latestChecks = {
      htfBias: htf.close === null ? "LOADING" : htf.close > htf.ema ? "BULL" : "BEAR",
      adx: adx[i], rsi: rsi[i], atr: atr[i], sellScore, buyScore,
      sell: { htf: sellHtfOk, ribbon: sellRibbonOk, adx: sellAdxOk, body: sellBodyOk, vol: volOk, rsi: sellRsiOk, vwap: sellVwapOk, atr: candleAtrOk && sellSlAtrOk },
      buy: { htf: buyHtfOk, ribbon: buyRibbonOk, adx: buyAdxOk, body: buyBodyOk, vol: volOk, rsi: buyRsiOk, vwap: buyVwapOk, atr: candleAtrOk && buySlAtrOk },
    };

    const sellTrigger = cfg.enableSell && sellArmed && sellConfOk && cooldownOk && posDir === 0 && c.close < lowestGreenOp && lastHighPrice > c.close;
    const buyTrigger = cfg.enableBuy && buyArmed && buyConfOk && cooldownOk && posDir === 0 && c.close > highestRedOp && lastLowPrice < c.close && !sellTrigger;

    if (sellTrigger) {
      const entryPx = c.close;
      const slPx = rawSellSl;
      const slDist = slPx - entryPx;
      // Dynamic risk-normalized qty so max loss = riskPerTradeUsd (incl. fees)
      const denom = slDist + entryPx * (cfg.feePct / 100);
      const qty = denom > 0 ? cfg.riskPerTradeUsd / denom : 0;
      const tpPx = entryPx - slDist * cfg.rrRatio;

      posDir = -1; activeEntry = entryPx; activeSL = slPx; activeSlDist = slDist; activeTP = cfg.useFixedTp ? tpPx : null;
      activeQty = qty; remQty = qty; activeEntryTime = c.time; realizedPartialPnl = 0; partialHit = false; stage2Hit = false; slAdjusted = false;
      sellArmed = false;

      markers.push({ time: c.time, position: "aboveBar", color: "#ef4444", shape: "arrowDown", text: "SELL" });
      events.push({
        id: `sell-${cfg.symbol}-${c.time}`,
        symbol: cfg.symbol,
        type: "SELL",
        dir: "SELL",
        time: c.time,
        price: entryPx,
        sl: slPx,
        tp1: entryPx - slDist * cfg.partialTpR,
        msg: `[${cfg.symbol}] SELL @ ${fPx(entryPx)} | SL: ${fPx(slPx)} | TP1(50%): ${fPx(entryPx - slDist * cfg.partialTpR)} | Risk: $${cfg.riskPerTradeUsd.toFixed(2)}`,
      });
    } else if (buyTrigger) {
      const entryPx = c.close;
      const slPx = rawBuySl;
      const slDist = entryPx - slPx;
      const denom = slDist + entryPx * (cfg.feePct / 100);
      const qty = denom > 0 ? cfg.riskPerTradeUsd / denom : 0;
      const tpPx = entryPx + slDist * cfg.rrRatio;

      posDir = 1; activeEntry = entryPx; activeSL = slPx; activeSlDist = slDist; activeTP = cfg.useFixedTp ? tpPx : null;
      activeQty = qty; remQty = qty; activeEntryTime = c.time; realizedPartialPnl = 0; partialHit = false; stage2Hit = false; slAdjusted = false;
      buyArmed = false;

      markers.push({ time: c.time, position: "belowBar", color: "#22c55e", shape: "arrowUp", text: "BUY" });
      events.push({
        id: `buy-${cfg.symbol}-${c.time}`,
        symbol: cfg.symbol,
        type: "BUY",
        dir: "BUY",
        time: c.time,
        price: entryPx,
        sl: slPx,
        tp1: entryPx + slDist * cfg.partialTpR,
        msg: `[${cfg.symbol}] BUY @ ${fPx(entryPx)} | SL: ${fPx(slPx)} | TP1(50%): ${fPx(entryPx + slDist * cfg.partialTpR)} | Risk: $${cfg.riskPerTradeUsd.toFixed(2)}`,
      });
    } else if (posDir !== 0 && activeSL !== null) {
      // Opposite Confirmed Setup Exit
      let oppClosed = false;
      if (useOppConfExit) {
        if (posDir === -1 && buyArmed && buyConfOk && c.close > highestRedOp) { buyArmed = false; oppClosed = true; }
        else if (posDir === 1 && sellArmed && sellConfOk && c.close < lowestGreenOp) { sellArmed = false; oppClosed = true; }
      }
      if (oppClosed) {
        const exitPrice = c.close;
        const dirName = posDir === -1 ? "SELL" : "BUY";
        const grossRem = posDir === -1 ? (activeEntry - exitPrice) * remQty : (exitPrice - activeEntry) * remQty;
        const feeRem = (activeEntry + exitPrice) * remQty * (cfg.feePct / 200);
        const totalPnl = realizedPartialPnl + (grossRem - feeRem);

        trades.push({ symbol: cfg.symbol, dir: dirName, entryTime: activeEntryTime, exitTime: c.time, entry: activeEntry, exit: exitPrice, reason: "OPP CONF EXIT", pnl: totalPnl, win: totalPnl > 0 });
        markers.push({ time: c.time, position: posDir === -1 ? "belowBar" : "aboveBar", color: "#facc15", shape: "circle", text: "OPP EXIT" });
        events.push({
          id: `opp-${cfg.symbol}-${c.time}`,
          symbol: cfg.symbol,
          type: "CLOSE",
          dir: dirName,
          time: c.time,
          price: exitPrice,
          pnl: totalPnl,
          msg: `[${cfg.symbol}] ${dirName} CLOSED (OPP CONF) @ ${fPx(exitPrice)} | PnL: ${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)}`,
        });
        posDir = 0; activeEntry = null; activeSL = null; activeSlDist = null; activeTP = null;
        activeQty = 0; remQty = 0; realizedPartialPnl = 0; partialHit = false; stage2Hit = false; slAdjusted = false;
        lastCloseBar = i;
        continue;
      }

      // New-Setup Trailing SL
      if (useTrailAndBe && cfg.useTrailSl) {
        if (posDir === -1) {
          let candSl = null;
          if (cfg.trailMode === "break" && sellArmed && c.close < lowestGreenOp) { candSl = lastHighPrice + slBuf; sellArmed = false; }
          else if (cfg.trailMode === "swing" && ph) candSl = ph.price + slBuf;
          if (candSl !== null && candSl < activeSL && candSl > c.close) {
            activeSL = candSl; slAdjusted = true;
            markers.push({ time: c.time, position: "aboveBar", color: "#06b6d4", shape: "circle", text: "SL ADJ" });
            events.push({ id: `sladj-${cfg.symbol}-${c.time}`, symbol: cfg.symbol, type: "SL_ADJ", dir: "SELL", time: c.time, price: activeSL, msg: `[${cfg.symbol}] SELL SL UPDATED -> ${fPx(activeSL)}` });
          }
        } else {
          let candSl = null;
          if (cfg.trailMode === "break" && buyArmed && c.close > highestRedOp) { candSl = lastLowPrice - slBuf; buyArmed = false; }
          else if (cfg.trailMode === "swing" && pl) candSl = pl.price - slBuf;
          if (candSl !== null && candSl > activeSL && candSl < c.close) {
            activeSL = candSl; slAdjusted = true;
            markers.push({ time: c.time, position: "belowBar", color: "#06b6d4", shape: "circle", text: "SL ADJ" });
            events.push({ id: `sladj-${cfg.symbol}-${c.time}`, symbol: cfg.symbol, type: "SL_ADJ", dir: "BUY", time: c.time, price: activeSL, msg: `[${cfg.symbol}] BUY SL UPDATED -> ${fPx(activeSL)}` });
          }
        }
      }
    }
  }

  const totalTrades = trades.length;
  const wins = trades.filter((t) => t.win).length;
  const losses = totalTrades - wins;
  const grossProfit = trades.filter((t) => t.pnl > 0).reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(trades.filter((t) => t.pnl < 0).reduce((s, t) => s + t.pnl, 0));
  const netPnl = trades.reduce((s, t) => s + t.pnl, 0);
  const winRate = totalTrades > 0 ? (wins / totalTrades) * 100 : 0;
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 99.9 : 0;
  const toLine = (arr) => candles.map((c, idx) => (arr[idx] !== null ? { time: c.time, value: arr[idx] } : null)).filter(Boolean);

  return {
    ready: true,
    symbol: cfg.symbol,
    lastPrice: candles[n - 1].close,
    prevPrice: candles[n - 2]?.close ?? candles[n - 1].close,
    events: events.reverse(),
    trades: trades.reverse(),
    markers,
    series: { emaFast: toLine(emaFast), emaSlow: toLine(emaSlow), vwap: toLine(vwap) },
    state: {
      sellArmed, lastHighPrice, lowestGreenOp, greenCount,
      buyArmed, lastLowPrice, highestRedOp, redCount,
      posDir, activeEntry, activeSL, activeTP, activeSlDist, activeQty, remQty, realizedPartialPnl, partialHit, slAdjusted,
      checks: latestChecks,
    },
    stats: { totalTrades, wins, losses, winRate, profitFactor, netPnl },
  };
}
