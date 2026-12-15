import { MultiCoinBinanceFeed } from "./binance_multi.js";
import { DEFAULT_CONFIG_V2, SCANNER_SYMBOLS, runStrategyV2 } from "./strategy_v2.js";
import { alerts } from "./alerts.js";

const STORAGE_KEY = "st_v2_config";

function loadConfig() {
  try {
    return { ...DEFAULT_CONFIG_V2, ...JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") };
  } catch {
    return { ...DEFAULT_CONFIG_V2 };
  }
}

let config = loadConfig();
let refreshSec = Number(localStorage.getItem("stv2_refresh_sec") ?? 10);
let activeSymbol = config.symbol || "BTCUSDT";
let feed = null;
let lastData = {};
let resultsBySym = {};
let knownEventIds = new Set();
let historyInitialized = false;
let deferredInstallPrompt = null;

// ============================================================================
// TradingView Lightweight Charts Setup (Candles + SuperTrend Up/Dn + EMA 200)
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
const stUpSeries = chart.addLineSeries({ color: "#22c55e", lineWidth: 2, priceLineVisible: false, lastValueVisible: false });
const stDnSeries = chart.addLineSeries({ color: "#ef4444", lineWidth: 2, priceLineVisible: false, lastValueVisible: false });
const ema200Series = chart.addLineSeries({ color: "rgba(248,250,252,0.75)", lineWidth: 2, priceLineVisible: false, lastValueVisible: false });

let activePriceLines = [];
function clearPriceLines() {
  for (const pl of activePriceLines) { try { candleSeries.removePriceLine(pl); } catch (_) {} }
  activePriceLines = [];
}
function addPriceLine(price, title, color, style = LightweightCharts.LineStyle.Solid, width = 2) {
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

// ============================================================================
// Render All 6 Coins + Active Chart
// ============================================================================
function recomputeAndRender(data, updatedSym) {
  lastData = data;
  const toRun = updatedSym ? [updatedSym] : SCANNER_SYMBOLS;

  for (const sym of toRun) {
    const d = data[sym];
    if (!d || !d.candles.length) continue;
    resultsBySym[sym] = runStrategyV2(d.candles, d.htfCandles, { ...config, symbol: sym });
  }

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

  // 6-Coin Scanner Strip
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
      : st.stTrend === 1 ? `<span class="chip-tag tag-buy">ST UP</span>`
      : `<span class="chip-tag tag-sell">ST DN</span>`;
    let subHtml = `${r.stats.wins}W/${r.stats.losses}L • ${r.stats.netPnl >= 0 ? "+" : ""}$${r.stats.netPnl.toFixed(1)}`;
    if (st.posDir !== 0 && st.activeEntry && st.activeQty) {
      const openPnl =
        (st.posDir === 1 ? r.lastPrice - st.activeEntry : st.activeEntry - r.lastPrice) * st.activeQty -
        (st.activeEntry + r.lastPrice) * st.activeQty * (config.feePct / 200);
      subHtml = `Live: <b class="${openPnl >= 0 ? "up" : "down"}">${openPnl >= 0 ? "+" : ""}$${openPnl.toFixed(2)}</b>`;
    }
    return `
      <button class="coin-chip ${isSel ? "active" : ""}" data-sym="${sym}">
        <div class="chip-top"><b>${sym.replace("USDT", "")}</b>${tag}</div>
        <div class="chip-px ${up ? "up" : "down"}">$${fmtPx(r.lastPrice)}</div>
        <div class="chip-sub">${subHtml}</div>
      </button>
    `;
  }).join("");

  scannerEl.querySelectorAll(".coin-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeSymbol = btn.dataset.sym;
      config.symbol = activeSymbol;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
      renderActiveCoin(true);
      recomputeAndRender(lastData, null);
    });
  });

  // Signal Feed
  const feedEl = document.getElementById("signalFeed");
  if (!allEvents.length) {
    feedEl.innerHTML = `<div class="empty-feed">Scanning 6 coins for SuperTrend (${config.stPeriod}, ${config.stMult}) signals...</div>`;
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

  document.getElementById("activeCoinTitle").textContent = `${activeSymbol} • SuperTrend (${config.stPeriod}, ${config.stMult}) • ${config.tf}`;
  const priceEl = document.getElementById("livePrice");
  priceEl.textContent = `${activeSymbol.replace("USDT", "")} $${fmtPx(r.lastPrice)}`;
  priceEl.className = `live-price ${r.lastPrice >= r.prevPrice ? "up" : "down"}`;

  candleSeries.setData(d.candles.map((c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close })));
  stUpSeries.setData(r.series.stUp);
  stDnSeries.setData(r.series.stDn);
  ema200Series.setData(config.useEma200 ? r.series.ema200 : []);
  candleSeries.setMarkers(r.markers);

  clearPriceLines();
  const st = r.state;
  if (st.posDir !== 0) {
    addPriceLine(st.activeEntry, "ENTRY", "#94a3b8", LightweightCharts.LineStyle.Dashed, 1);
    addPriceLine(st.activeSL, st.beHit ? "BE+ / TRAIL SL" : "ST SL", st.beHit ? "#06b6d4" : "#ef4444", LightweightCharts.LineStyle.Solid, 2);
  }

  // Position Badge
  const posBadge = document.getElementById("posBadge");
  if (st.posDir === 1) { posBadge.textContent = st.beHit ? "IN BUY (BE+)" : "IN BUY"; posBadge.className = "badge badge-buy"; }
  else if (st.posDir === -1) { posBadge.textContent = st.beHit ? "IN SELL (BE+)" : "IN SELL"; posBadge.className = "badge badge-sell"; }
  else { posBadge.textContent = `${activeSymbol.replace("USDT", "")} FLAT`; posBadge.className = "badge badge-flat"; }

  document.getElementById("posEntry").textContent = st.posDir !== 0 ? `$${fmtPx(st.activeEntry)}` : "-";
  document.getElementById("posSL").textContent = st.posDir !== 0 ? `$${fmtPx(st.activeSL)}` : "-";
  const livePnlEl = document.getElementById("posLivePnl");
  if (st.posDir !== 0 && st.activeEntry && st.activeQty) {
    const gross = (st.posDir === 1 ? r.lastPrice - st.activeEntry : st.activeEntry - r.lastPrice) * st.activeQty;
    const fee = (st.activeEntry + r.lastPrice) * st.activeQty * (config.feePct / 200);
    const openPnl = gross - fee;
    const rMult = config.maxLossUsd > 0 ? openPnl / config.maxLossUsd : 0;
    livePnlEl.textContent = `${openPnl >= 0 ? "+" : ""}$${openPnl.toFixed(2)} (${rMult >= 0 ? "+" : ""}${rMult.toFixed(2)}R)`;
    livePnlEl.className = openPnl >= 0 ? "up" : "down";
  } else {
    livePnlEl.textContent = "-";
    livePnlEl.className = "";
  }

  // Selected Coin SuperTrend Info Card
  document.getElementById("coinStDir").textContent = st.stTrend === 1 ? "UPTREND (GREEN)" : "DOWNTREND (RED)";
  document.getElementById("coinStDir").className = st.stTrend === 1 ? "up" : "down";
  document.getElementById("coinStLine").textContent = `$${fmtPx(st.stLine)}`;
  document.getElementById("coinEma200").textContent = `${st.emaBias} ($${fmtPx(st.ema200)})`;
  document.getElementById("coinEma200").className = st.emaBias === "BULL" ? "up" : "down";
  document.getElementById("coinHtfSt").textContent = config.useHtfSt ? `${st.htfBias} (${config.htfTf})` : "OFF";
  document.getElementById("coinStats").textContent = `${r.stats.wins}W / ${r.stats.losses}L • WR ${r.stats.winRate.toFixed(1)}% • PF ${r.stats.profitFactor.toFixed(2)} • ${r.stats.netPnl >= 0 ? "+" : ""}$${r.stats.netPnl.toFixed(2)}`;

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
    onUpdate: (data, sym) => recomputeAndRender(data, sym),
  });
  feed.start();
}

const tfSel = document.getElementById("tfSelect");
const filterSel = document.getElementById("filterPresetSelect");
const refreshSel = document.getElementById("refreshSelect");
tfSel.value = config.tf;
filterSel.value = config.useEma200 && config.useHtfSt ? "both" : config.useHtfSt ? "htf" : config.useEma200 ? "ema200" : "pure";
refreshSel.value = String(refreshSec);

tfSel.addEventListener("change", () => {
  config.tf = tfSel.value;
  config.htfTf = config.tf === "5m" ? "15m" : config.tf === "15m" ? "1h" : "4h";
  // Auto-select optimal filter per timeframe
  if (config.tf === "1h" || config.tf === "4h") {
    config.useEma200 = true; config.useHtfSt = false; filterSel.value = "ema200";
  } else {
    config.useEma200 = false; config.useHtfSt = true; filterSel.value = "htf";
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  startFeed();
});

filterSel.addEventListener("change", () => {
  const v = filterSel.value;
  config.useEma200 = v === "ema200" || v === "both";
  config.useHtfSt = v === "htf" || v === "both";
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  recomputeAndRender(lastData, null);
});

refreshSel.addEventListener("change", () => {
  refreshSec = Number(refreshSel.value);
  localStorage.setItem("stv2_refresh_sec", String(refreshSec));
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
  if (p === "granted") alerts.notify("SuperTrend Pro v2 Active", "Scanning 6 coins live.", "BUY");
});

// Settings Modal
const modal = document.getElementById("settingsModal");
document.getElementById("btnSettings").addEventListener("click", () => {
  document.getElementById("cfg_stPeriod").value = config.stPeriod;
  document.getElementById("cfg_stMult").value = config.stMult;
  document.getElementById("cfg_emaLen").value = config.emaLen;
  document.getElementById("cfg_maxLossUsd").value = config.maxLossUsd;
  document.getElementById("cfg_beTriggerR").value = config.beTriggerR;
  document.getElementById("cfg_beLockR").value = config.beLockR;
  document.getElementById("cfg_useEma200").checked = Boolean(config.useEma200);
  document.getElementById("cfg_useHtfSt").checked = Boolean(config.useHtfSt);
  document.getElementById("cfg_useBe").checked = Boolean(config.useBe);
  modal.classList.add("open");
});
document.getElementById("btnCloseModal").addEventListener("click", () => modal.classList.remove("open"));
modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.remove("open"); });

document.getElementById("btnSaveSettings").addEventListener("click", () => {
  config.stPeriod = parseInt(document.getElementById("cfg_stPeriod").value, 10) || 10;
  config.stMult = parseFloat(document.getElementById("cfg_stMult").value) || 3.0;
  config.emaLen = parseInt(document.getElementById("cfg_emaLen").value, 10) || 200;
  config.maxLossUsd = parseFloat(document.getElementById("cfg_maxLossUsd").value) || 6.0;
  config.beTriggerR = parseFloat(document.getElementById("cfg_beTriggerR").value) || 1.0;
  config.beLockR = parseFloat(document.getElementById("cfg_beLockR").value) || 0.15;
  config.useEma200 = document.getElementById("cfg_useEma200").checked;
  config.useHtfSt = document.getElementById("cfg_useHtfSt").checked;
  config.useBe = document.getElementById("cfg_useBe").checked;
  filterSel.value = config.useEma200 && config.useHtfSt ? "both" : config.useHtfSt ? "htf" : config.useEma200 ? "ema200" : "pure";
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  modal.classList.remove("open");
  recomputeAndRender(lastData, null);
});

document.getElementById("btnResetSettings").addEventListener("click", () => {
  config = { ...DEFAULT_CONFIG_V2, symbol: activeSymbol };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  tfSel.value = config.tf;
  filterSel.value = "ema200";
  modal.classList.remove("open");
  startFeed();
});

if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
const btnInstall = document.getElementById("btnInstall");
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredInstallPrompt = e; btnInstall.style.display = "inline-flex"; });
btnInstall.addEventListener("click", async () => { if (!deferredInstallPrompt) return; deferredInstallPrompt.prompt(); await deferredInstallPrompt.userChoice; deferredInstallPrompt = null; btnInstall.style.display = "none"; });

startFeed();
