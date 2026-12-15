import { MultiCoinBinanceFeed } from "./binance_multi.js";
import { DEFAULT_CONFIG_V2, SCANNER_SYMBOLS, runStrategyV2 } from "./strategy_v2.js";
import { alerts } from "./alerts.js";

function loadConfig() {
  try {
    return { ...DEFAULT_CONFIG_V2, ...JSON.parse(localStorage.getItem("hl_v2_config") || "{}") };
  } catch {
    return { ...DEFAULT_CONFIG_V2 };
  }
}

let config = loadConfig();
let refreshSec = Number(localStorage.getItem("hlv2_refresh_sec") ?? 10);
let activeSymbol = config.symbol || "BTCUSDT";
let feed = null;
let lastData = {};
let resultsBySym = {};
let knownEventIds = new Set();
let historyInitialized = false;
let deferredInstallPrompt = null;

// ============================================================================
// Chart Setup
// ============================================================================
const chartEl = document.getElementById("chart");
const chart = LightweightCharts.createChart(chartEl, {
  layout: { background: { type: "solid", color: "#0b101b" }, textColor: "#94a3b8", fontFamily: "Inter, system-ui, sans-serif" },
  grid: { vertLines: { color: "rgba(148,163,184,0.07)" }, horzLines: { color: "rgba(148,163,184,0.07)" } },
  crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
  rightPriceScale: { borderColor: "rgba(148,163,184,0.15)" },
  timeScale: { borderColor: "rgba(148,163,184,0.15)", timeVisible: true, secondsVisible: false },
});

const candleSeries = chart.addCandlestickSeries({
  upColor: "#22c55e", downColor: "#ef4444", borderVisible: false, wickUpColor: "#22c55e", wickDownColor: "#ef4444",
});
const emaFastSeries = chart.addLineSeries({ color: "rgba(56,189,248,0.75)", lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
const emaSlowSeries = chart.addLineSeries({ color: "rgba(248,250,252,0.65)", lineWidth: 2, priceLineVisible: false, lastValueVisible: false });
const vwapSeries = chart.addLineSeries({ color: "rgba(250,204,21,0.7)", lineWidth: 1, lineStyle: LightweightCharts.LineStyle.Dotted, priceLineVisible: false, lastValueVisible: false });

let activePriceLines = [];
function clearPriceLines() {
  for (const pl of activePriceLines) { try { candleSeries.removePriceLine(pl); } catch (_) {} }
  activePriceLines = [];
}
function addPriceLine(price, title, color, style = LightweightCharts.LineStyle.Dashed, width = 2) {
  if (price === null || price === undefined || Number.isNaN(price)) return;
  activePriceLines.push(candleSeries.createPriceLine({ price, color, lineWidth: width, lineStyle: style, axisLabelVisible: true, title }));
}

new ResizeObserver(() => {
  chart.applyOptions({ width: chartEl.clientWidth, height: chartEl.clientHeight });
}).observe(chartEl);

// ============================================================================
// Helpers
// ============================================================================
const fmtPx = (p) => {
  if (p === null || p === undefined || Number.isNaN(p)) return "-";
  const v = Number(p);
  return v < 1 ? v.toFixed(5) : v < 20 ? v.toFixed(4) : v.toFixed(2);
};
const fmtTime = (sec) => new Date(sec * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
const fmtDateTime = (sec) => {
  const d = new Date(sec * 1000);
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${fmtTime(sec)}`;
};

function showToast(ev) {
  const box = document.getElementById("toastContainer");
  const div = document.createElement("div");
  const cls = ev.type === "BUY" ? "toast-buy" : ev.type === "SELL" ? "toast-sell" : ev.type === "TP1" ? "toast-tp" : "toast-info";
  div.className = `toast ${cls}`;
  div.innerHTML = `<div class="toast-head"><strong>${ev.type} • ${ev.symbol} (${config.tf})</strong><span>${fmtTime(ev.time)}</span></div><div class="toast-body">${ev.msg}</div>`;
  box.prepend(div);
  setTimeout(() => { div.classList.add("toast-hide"); setTimeout(() => div.remove(), 350); }, 8500);
}

function renderChecklist(id, checks) {
  const el = document.getElementById(id);
  if (!el || !checks) return;
  const items = [["HTF", checks.htf], ["EMA", checks.ribbon], ["ADX+DI", checks.adx], ["Body", checks.body], ["Vol", checks.vol], ["RSI", checks.rsi], ["VWAP", checks.vwap], ["ATR", checks.atr]];
  el.innerHTML = items.map(([lbl, ok]) => `<span class="pill ${ok ? "pill-ok" : "pill-no"}">${ok ? "✓" : "✕"} ${lbl}</span>`).join("");
}

// ============================================================================
// Render All Coins + Active Chart
// ============================================================================
function recomputeAndRender(data, updatedSym, isClosed) {
  lastData = data;
  const toRun = updatedSym ? [updatedSym] : SCANNER_SYMBOLS;

  for (const sym of toRun) {
    const d = data[sym];
    if (!d || !d.candles.length) continue;
    resultsBySym[sym] = runStrategyV2(d.candles, d.htfCandles, { ...config, symbol: sym });
  }

  // Combined Multi-Coin Portfolio Stats
  let totTrades = 0, totWins = 0, totLosses = 0, totPnl = 0, totGrossP = 0, totGrossL = 0;
  let allEvents = [];
  for (const sym of SCANNER_SYMBOLS) {
    const r = resultsBySym[sym];
    if (!r || !r.ready) continue;
    totTrades += r.stats.totalTrades;
    totWins += r.stats.wins;
    totLosses += r.stats.losses;
    totPnl += r.stats.netPnl;
    for (const t of r.trades) {
      if (t.pnl > 0) totGrossP += t.pnl;
      else totGrossL += Math.abs(t.pnl);
    }
    allEvents = allEvents.concat(r.events);
  }
  allEvents.sort((a, b) => b.time - a.time);

  const combWR = totTrades > 0 ? (totWins / totTrades) * 100 : 0;
  const combPF = totGrossL > 0 ? totGrossP / totGrossL : totGrossP > 0 ? 99.9 : 0;

  document.getElementById("statWinRate").textContent = totTrades > 0 ? `${combWR.toFixed(1)}%` : "0%";
  document.getElementById("statTrades").textContent = `${totWins}W / ${totLosses}L (${totTrades} • 6 Coins)`;
  document.getElementById("statPF").textContent = totTrades > 0 ? combPF.toFixed(2) : "-";
  const pnlEl = document.getElementById("statPnl");
  pnlEl.textContent = `${totPnl >= 0 ? "+" : ""}$${totPnl.toFixed(2)}`;
  pnlEl.className = `stat-val ${totPnl >= 0 ? "up" : "down"}`;

  // Render 6-Coin Scanner Strip
  const scannerEl = document.getElementById("scannerStrip");
  scannerEl.innerHTML = SCANNER_SYMBOLS.map((sym) => {
    const r = resultsBySym[sym];
    const isSel = sym === activeSymbol;
    if (!r || !r.ready) {
      return `<button class="coin-chip ${isSel ? "active" : ""}" data-sym="${sym}"><b>${sym.replace("USDT", "")}</b><span>Loading...</span></button>`;
    }
    const st = r.state;
    const up = r.lastPrice >= r.prevPrice;
    const tag =
      st.posDir === 1 ? `<span class="chip-tag tag-buy">IN BUY</span>`
      : st.posDir === -1 ? `<span class="chip-tag tag-sell">IN SELL</span>`
      : st.checks.sellScore >= config.minConf - 1 || st.checks.buyScore >= config.minConf - 1
      ? `<span class="chip-tag tag-hot">HOT ${Math.max(st.checks.sellScore, st.checks.buyScore)}/8</span>`
      : `<span class="chip-tag tag-flat">${st.checks.htfBias}</span>`;
    return `
      <button class="coin-chip ${isSel ? "active" : ""}" data-sym="${sym}">
        <div class="chip-top"><b>${sym.replace("USDT", "")}</b>${tag}</div>
        <div class="chip-px ${up ? "up" : "down"}">$${fmtPx(r.lastPrice)}</div>
        <div class="chip-sub">${r.stats.wins}W/${r.stats.losses}L • ${r.stats.netPnl >= 0 ? "+" : ""}$${r.stats.netPnl.toFixed(1)}</div>
      </button>
    `;
  }).join("");

  scannerEl.querySelectorAll(".coin-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeSymbol = btn.dataset.sym;
      config.symbol = activeSymbol;
      localStorage.setItem("hl_v2_config", JSON.stringify(config));
      renderActiveCoin(true);
      recomputeAndRender(lastData, null, false);
    });
  });

  // Render Unified Multi-Coin Signal Feed
  const feedEl = document.getElementById("signalFeed");
  if (!allEvents.length) {
    feedEl.innerHTML = `<div class="empty-feed">Scanning 6 coins for high-probability ${config.minConf}/8 setups...</div>`;
  } else {
    feedEl.innerHTML = allEvents.slice(0, 50).map((ev) => {
      const cls = ev.type === "BUY" ? "ev-buy" : ev.type === "SELL" ? "ev-sell" : ev.type === "TP1" ? "ev-tp" : ev.type === "SL_ADJ" ? "ev-info" : "ev-close";
      return `<div class="feed-item ${cls}" data-sym="${ev.symbol}"><div class="feed-top"><span class="feed-tag">${ev.type} • ${ev.symbol}</span><span class="feed-time">${fmtDateTime(ev.time)}</span></div><div class="feed-msg">${ev.msg}</div></div>`;
    }).join("");
    feedEl.querySelectorAll(".feed-item").forEach((el) => {
      el.addEventListener("click", () => {
        activeSymbol = el.dataset.sym;
        renderActiveCoin(true);
      });
    });
  }

  // Trigger Live Alerts for new events across ALL 6 coins
  if (!historyInitialized) {
    allEvents.forEach((ev) => knownEventIds.add(ev.id));
    historyInitialized = true;
    renderActiveCoin(true);
  } else {
    if (!updatedSym || updatedSym === activeSymbol) renderActiveCoin(false);
    for (const ev of allEvents) {
      if (!knownEventIds.has(ev.id)) {
        knownEventIds.add(ev.id);
        alerts.notify(`${ev.type} • ${ev.symbol} (${config.tf})`, ev.msg, ev.type);
        showToast(ev);
      }
    }
  }
}

function renderActiveCoin(fit) {
  const r = resultsBySym[activeSymbol];
  const d = lastData[activeSymbol];
  if (!r || !r.ready || !d) return;

  document.getElementById("activeCoinTitle").textContent = `${activeSymbol} (${config.tf} + ${config.htfTf} HTF)`;
  const priceEl = document.getElementById("livePrice");
  priceEl.textContent = `${activeSymbol.replace("USDT", "")} $${fmtPx(r.lastPrice)}`;
  priceEl.className = `live-price ${r.lastPrice >= r.prevPrice ? "up" : "down"}`;

  candleSeries.setData(d.candles.map((c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close })));
  emaFastSeries.setData(config.useRibbonConf ? r.series.emaFast : []);
  emaSlowSeries.setData(config.useRibbonConf ? r.series.emaSlow : []);
  vwapSeries.setData(config.useVwapConf ? r.series.vwap : []);
  candleSeries.setMarkers(r.markers);

  clearPriceLines();
  const st = r.state;
  if (st.sellArmed && st.lowestGreenOp) {
    addPriceLine(st.lowestGreenOp, "G-OPEN (SELL)", "#f97316", LightweightCharts.LineStyle.Dashed, 2);
    addPriceLine(st.lastHighPrice, "HIGH", "rgba(239,68,68,0.65)", LightweightCharts.LineStyle.Dotted, 1);
  }
  if (st.buyArmed && st.highestRedOp) {
    addPriceLine(st.highestRedOp, "R-OPEN (BUY)", "#06b6d4", LightweightCharts.LineStyle.Dashed, 2);
    addPriceLine(st.lastLowPrice, "LOW", "rgba(34,197,94,0.65)", LightweightCharts.LineStyle.Dotted, 1);
  }
  if (st.posDir !== 0) {
    addPriceLine(st.activeEntry, `ENTRY`, "#94a3b8", LightweightCharts.LineStyle.Solid, 1);
    addPriceLine(st.activeSL, st.slAdjusted ? "TRAIL/BE+ SL" : "SL", st.slAdjusted ? "#06b6d4" : "#ef4444", LightweightCharts.LineStyle.Solid, 2);
    if (config.usePartialTp && !st.partialHit && st.activeSlDist) {
      const tp1 = st.posDir === -1 ? st.activeEntry - st.activeSlDist * config.partialTpR : st.activeEntry + st.activeSlDist * config.partialTpR;
      addPriceLine(tp1, "TP1 (50%)", "#84cc16", LightweightCharts.LineStyle.Dashed, 1);
    }
  }

  // Active coin position & setups
  const posBadge = document.getElementById("posBadge");
  if (st.posDir === -1) { posBadge.textContent = st.partialHit ? "IN SELL (50% LOCKED)" : "IN SELL"; posBadge.className = "badge badge-sell"; }
  else if (st.posDir === 1) { posBadge.textContent = st.partialHit ? "IN BUY (50% LOCKED)" : "IN BUY"; posBadge.className = "badge badge-buy"; }
  else { posBadge.textContent = `${activeSymbol.replace("USDT", "")} FLAT`; posBadge.className = "badge badge-flat"; }

  document.getElementById("posEntry").textContent = st.posDir !== 0 ? `$${fmtPx(st.activeEntry)}` : "-";
  document.getElementById("posSL").textContent = st.posDir !== 0 ? `$${fmtPx(st.activeSL)}` : "-";

  document.getElementById("sellStatus").textContent = st.sellArmed ? `ARMED • ${st.checks.sellScore}/8 (Min ${config.minConf})` : "WAITING HIGH";
  document.getElementById("sellHigh").textContent = st.sellArmed ? `$${fmtPx(st.lastHighPrice)}` : "-";
  document.getElementById("sellBreak").textContent = st.sellArmed ? `$${fmtPx(st.lowestGreenOp)}` : "-";
  renderChecklist("sellChecklist", st.checks.sell);

  document.getElementById("buyStatus").textContent = st.buyArmed ? `ARMED • ${st.checks.buyScore}/8 (Min ${config.minConf})` : "WAITING LOW";
  document.getElementById("buyLow").textContent = st.buyArmed ? `$${fmtPx(st.lastLowPrice)}` : "-";
  document.getElementById("buyBreak").textContent = st.buyArmed ? `$${fmtPx(st.highestRedOp)}` : "-";
  renderChecklist("buyChecklist", st.checks.buy);

  if (fit) chart.timeScale().fitContent();
}

// ============================================================================
// Feed & Controls
// ============================================================================
function startFeed() {
  if (feed) feed.stop();
  historyInitialized = false;
  knownEventIds.clear();
  resultsBySym = {};
  feed = new MultiCoinBinanceFeed({
    symbols: SCANNER_SYMBOLS,
    tf: config.tf,
    htfTf: config.htfTf,
    refreshSec,
    onStatus: (state, detail) => {
      document.getElementById("wsDot").className = `dot ${state === "LIVE" ? "dot-live" : state === "ERROR" ? "dot-err" : "dot-wait"}`;
      document.getElementById("wsText").textContent = detail;
    },
    onUpdate: (data, sym, isClosed) => recomputeAndRender(data, sym, isClosed),
  });
  feed.start();
}

const tfSel = document.getElementById("tfSelect");
const minConfSel = document.getElementById("minConfSelect");
const exitModeSel = document.getElementById("exitModeSelect");
const refreshSel = document.getElementById("refreshSelect");
tfSel.value = config.tf;
minConfSel.value = String(config.minConf ?? 8);
exitModeSel.value = config.exitMode || "hybrid";
refreshSel.value = String(refreshSec);

tfSel.addEventListener("change", () => {
  config.tf = tfSel.value;
  config.htfTf = config.tf === "1m" ? "5m" : config.tf === "3m" ? "15m" : config.tf === "5m" ? "15m" : "1h";
  localStorage.setItem("hl_v2_config", JSON.stringify(config));
  startFeed();
});
minConfSel.addEventListener("change", () => {
  config.minConf = Number(minConfSel.value);
  localStorage.setItem("hl_v2_config", JSON.stringify(config));
  recomputeAndRender(lastData, null, false);
});
exitModeSel.addEventListener("change", () => {
  config.exitMode = exitModeSel.value;
  localStorage.setItem("hl_v2_config", JSON.stringify(config));
  recomputeAndRender(lastData, null, false);
});
refreshSel.addEventListener("change", () => {
  refreshSec = Number(refreshSel.value);
  localStorage.setItem("hlv2_refresh_sec", String(refreshSec));
  if (feed) feed.setRefreshSec(refreshSec);
});
document.getElementById("btnRefreshNow").addEventListener("click", () => { if (feed) feed.refreshNow(); });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && feed) feed.refreshNow(); });
window.addEventListener("online", () => { if (feed) feed.refreshNow(); });

const btnSound = document.getElementById("btnSound");
const syncSound = () => { btnSound.textContent = alerts.soundEnabled ? "🔊 Sound" : "🔇 Muted"; btnSound.classList.toggle("btn-active", alerts.soundEnabled); };
syncSound();
btnSound.addEventListener("click", () => { alerts.setSoundEnabled(!alerts.soundEnabled); syncSound(); if (alerts.soundEnabled) alerts.playTone("BUY"); });

const btnNotify = document.getElementById("btnNotify");
const syncNotify = () => {
  if (!("Notification" in window)) { btnNotify.textContent = "🔔 N/A"; btnNotify.disabled = true; return; }
  btnNotify.textContent = Notification.permission === "granted" ? "🔔 Alerts ON" : "🔔 Alerts";
  btnNotify.classList.toggle("btn-active", Notification.permission === "granted");
};
syncNotify();
btnNotify.addEventListener("click", async () => {
  const p = await alerts.requestPermission();
  syncNotify();
  if (p === "granted") alerts.notify("HL Open Pro v2 Active", "Scanning 6 coins live for profitable setups.", "BUY");
});

// Settings Modal
const modal = document.getElementById("settingsModal");
document.getElementById("btnSettings").addEventListener("click", () => {
  for (const id of ["usePartialTp", "useAutoBe", "useStage2Lock", "useTrailSl", "useHtfTrend", "useRibbonConf", "useAdxConf", "useVolConf", "useVwapConf", "requireLowAfterHigh"]) {
    const el = document.getElementById(`cfg_${id}`);
    if (el) el.checked = Boolean(config[id]);
  }
  for (const id of ["riskPerTradeUsd", "partialTpR", "beLockR", "stage2TriggerR", "stage2LockR", "slAtrBuf", "minEmaSepAtr", "adxMin"]) {
    const el = document.getElementById(`cfg_${id}`);
    if (el) el.value = config[id];
  }
  modal.classList.add("open");
});
document.getElementById("btnCloseModal").addEventListener("click", () => modal.classList.remove("open"));
modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.remove("open"); });

document.getElementById("btnSaveSettings").addEventListener("click", () => {
  for (const id of ["usePartialTp", "useAutoBe", "useStage2Lock", "useTrailSl", "useHtfTrend", "useRibbonConf", "useAdxConf", "useVolConf", "useVwapConf", "requireLowAfterHigh"]) {
    const el = document.getElementById(`cfg_${id}`);
    if (el) config[id] = el.checked;
  }
  for (const id of ["riskPerTradeUsd", "partialTpR", "beLockR", "stage2TriggerR", "stage2LockR", "slAtrBuf", "minEmaSepAtr", "adxMin"]) {
    const el = document.getElementById(`cfg_${id}`);
    if (el) config[id] = parseFloat(el.value);
  }
  localStorage.setItem("hl_v2_config", JSON.stringify(config));
  modal.classList.remove("open");
  recomputeAndRender(lastData, null, false);
});

document.getElementById("btnResetSettings").addEventListener("click", () => {
  config = { ...DEFAULT_CONFIG_V2, symbol: activeSymbol };
  localStorage.setItem("hl_v2_config", JSON.stringify(config));
  tfSel.value = config.tf; minConfSel.value = String(config.minConf); exitModeSel.value = config.exitMode;
  modal.classList.remove("open");
  startFeed();
});

if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
const btnInstall = document.getElementById("btnInstall");
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredInstallPrompt = e; btnInstall.style.display = "inline-flex"; });
btnInstall.addEventListener("click", async () => { if (!deferredInstallPrompt) return; deferredInstallPrompt.prompt(); await deferredInstallPrompt.userChoice; deferredInstallPrompt = null; btnInstall.style.display = "none"; });

startFeed();
