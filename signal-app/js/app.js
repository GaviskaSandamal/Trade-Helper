import { BinanceFeed } from "./binance.js";
import { DEFAULT_CONFIG, runStrategy } from "./strategy.js";
import { alerts } from "./alerts.js";

// ============================================================================
// State & Persisted Config
// ============================================================================
function loadConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem("hl_pro_config") || "{}");
    return { ...DEFAULT_CONFIG, ...saved };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

let config = loadConfig();
let refreshSec = Number(localStorage.getItem("hl_refresh_sec") ?? 10);
let feed = null;
let lastKnownEventIds = new Set();
let initializedHistory = false;
let lastCandles = [];
let lastHtfCandles = [];
let deferredInstallPrompt = null;

// ============================================================================
// TradingView Lightweight Charts Setup
// ============================================================================
const chartEl = document.getElementById("chart");
const chart = LightweightCharts.createChart(chartEl, {
  layout: {
    background: { type: "solid", color: "#0b101b" },
    textColor: "#94a3b8",
    fontFamily: "Inter, system-ui, sans-serif",
  },
  grid: {
    vertLines: { color: "rgba(148, 163, 184, 0.07)" },
    horzLines: { color: "rgba(148, 163, 184, 0.07)" },
  },
  crosshair: {
    mode: LightweightCharts.CrosshairMode.Normal,
  },
  rightPriceScale: {
    borderColor: "rgba(148, 163, 184, 0.15)",
  },
  timeScale: {
    borderColor: "rgba(148, 163, 184, 0.15)",
    timeVisible: true,
    secondsVisible: false,
  },
});

const candleSeries = chart.addCandlestickSeries({
  upColor: "#22c55e",
  downColor: "#ef4444",
  borderVisible: false,
  wickUpColor: "#22c55e",
  wickDownColor: "#ef4444",
});

const emaFastSeries = chart.addLineSeries({
  color: "rgba(56, 189, 248, 0.75)",
  lineWidth: 1,
  priceLineVisible: false,
  lastValueVisible: false,
});

const emaSlowSeries = chart.addLineSeries({
  color: "rgba(248, 250, 252, 0.65)",
  lineWidth: 2,
  priceLineVisible: false,
  lastValueVisible: false,
});

const vwapSeries = chart.addLineSeries({
  color: "rgba(250, 204, 21, 0.7)",
  lineWidth: 1,
  lineStyle: LightweightCharts.LineStyle.Dotted,
  priceLineVisible: false,
  lastValueVisible: false,
});

let activePriceLines = [];

function clearPriceLines() {
  for (const pl of activePriceLines) {
    try {
      candleSeries.removePriceLine(pl);
    } catch (_) {}
  }
  activePriceLines = [];
}

function addPriceLine(price, title, color, lineStyle = LightweightCharts.LineStyle.Dashed, lineWidth = 2) {
  if (price === null || price === undefined || Number.isNaN(price)) return;
  const pl = candleSeries.createPriceLine({
    price,
    color,
    lineWidth,
    lineStyle,
    axisLabelVisible: true,
    title,
  });
  activePriceLines.push(pl);
}

const resizeObserver = new ResizeObserver(() => {
  chart.applyOptions({ width: chartEl.clientWidth, height: chartEl.clientHeight });
});
resizeObserver.observe(chartEl);

// ============================================================================
// Formatting Helpers
// ============================================================================
const fmtPrice = (p) => (p !== null && p !== undefined && !Number.isNaN(p) ? Number(p).toFixed(2) : "-");
const fmtTime = (sec) => {
  const d = new Date(sec * 1000);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
};
const fmtDateTime = (sec) => {
  const d = new Date(sec * 1000);
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${fmtTime(sec)}`;
};

// ============================================================================
// UI Rendering
// ============================================================================
function renderChecklist(containerId, checksObj) {
  const el = document.getElementById(containerId);
  if (!el || !checksObj) return;
  const items = [
    ["HTF", checksObj.htf],
    ["EMA", checksObj.ribbon],
    ["ADX+DI", checksObj.adx],
    ["Body", checksObj.body],
    ["Vol", checksObj.vol],
    ["RSI", checksObj.rsi],
    ["VWAP", checksObj.vwap],
    ["ATR", checksObj.atr],
  ];
  el.innerHTML = items
    .map(
      ([label, ok]) =>
        `<span class="pill ${ok ? "pill-ok" : "pill-no"}">${ok ? "✓" : "✕"} ${label}</span>`
    )
    .join("");
}

function showToast(ev) {
  const container = document.getElementById("toastContainer");
  const div = document.createElement("div");
  const cls =
    ev.type === "BUY"
      ? "toast-buy"
      : ev.type === "SELL"
      ? "toast-sell"
      : ev.type === "SL_ADJ" || ev.type === "BE+"
      ? "toast-info"
      : "toast-close";
  div.className = `toast ${cls}`;
  div.innerHTML = `
    <div class="toast-head">
      <strong>${ev.type} • ${config.symbol} (${config.tf})</strong>
      <span>${fmtTime(ev.time)}</span>
    </div>
    <div class="toast-body">${ev.msg}</div>
  `;
  container.prepend(div);
  setTimeout(() => {
    div.classList.add("toast-hide");
    setTimeout(() => div.remove(), 350);
  }, 8000);
}

function updateUI(candles, htfCandles, isNewBarClose) {
  if (!candles.length) return;
  lastCandles = candles;
  lastHtfCandles = htfCandles;

  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2] || last;
  const priceEl = document.getElementById("livePrice");
  priceEl.textContent = `$${fmtPrice(last.close)}`;
  priceEl.className = `live-price ${last.close >= prev.close ? "up" : "down"}`;

  // Update chart candles
  candleSeries.setData(
    candles.map((c) => ({
      time: c.time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }))
  );

  // Run full strategy engine
  const res = runStrategy(candles, htfCandles, config);
  if (!res.ready) return;

  emaFastSeries.setData(config.useRibbonConf ? res.series.emaFast : []);
  emaSlowSeries.setData(config.useRibbonConf ? res.series.emaSlow : []);
  vwapSeries.setData(config.useVwapConf ? res.series.vwap : []);
  candleSeries.setMarkers(res.markers);

  // Price lines for armed setups and active trade
  clearPriceLines();
  const st = res.state;

  if (st.sellArmed && st.lowestGreenOp) {
    addPriceLine(st.lowestGreenOp, `G-OPEN (SELL)`, "#f97316", LightweightCharts.LineStyle.Dashed, 2);
    addPriceLine(st.lastHighPrice, `HIGH`, "rgba(239,68,68,0.65)", LightweightCharts.LineStyle.Dotted, 1);
  }
  if (st.buyArmed && st.highestRedOp) {
    addPriceLine(st.highestRedOp, `R-OPEN (BUY)`, "#06b6d4", LightweightCharts.LineStyle.Dashed, 2);
    addPriceLine(st.lastLowPrice, `LOW`, "rgba(34,197,94,0.65)", LightweightCharts.LineStyle.Dotted, 1);
  }
  if (st.posDir !== 0) {
    addPriceLine(st.activeEntry, `ENTRY (${st.posDir === 1 ? "BUY" : "SELL"})`, "#94a3b8", LightweightCharts.LineStyle.Solid, 1);
    addPriceLine(st.activeSL, st.slAdjusted ? "TRAIL SL" : "SL", st.slAdjusted ? "#06b6d4" : "#ef4444", LightweightCharts.LineStyle.Solid, 2);
    if (st.activeTP) {
      addPriceLine(st.activeTP, "TP", "#22c55e", LightweightCharts.LineStyle.Solid, 2);
    }
  }

  // Stats Bar
  document.getElementById("statWinRate").textContent =
    res.stats.totalTrades > 0 ? `${res.stats.winRate.toFixed(1)}%` : "0%";
  document.getElementById("statTrades").textContent = `${res.stats.wins}W / ${res.stats.losses}L (${res.stats.totalTrades})`;
  document.getElementById("statPF").textContent =
    res.stats.totalTrades > 0 ? res.stats.profitFactor.toFixed(2) : "-";
  const pnlEl = document.getElementById("statPnl");
  pnlEl.textContent = `${res.stats.netPnl >= 0 ? "+" : ""}$${res.stats.netPnl.toFixed(2)}`;
  pnlEl.className = `stat-val ${res.stats.netPnl >= 0 ? "up" : "down"}`;

  const htfEl = document.getElementById("statHtf");
  htfEl.textContent = `${st.checks.htfBias} (${config.htfTf})`;
  htfEl.className = `stat-val ${st.checks.htfBias === "BULL" ? "up" : st.checks.htfBias === "BEAR" ? "down" : ""}`;

  // Position Card
  const posBadge = document.getElementById("posBadge");
  if (st.posDir === -1) {
    posBadge.textContent = st.slAdjusted ? "IN SELL (SL ADJ)" : "IN SELL";
    posBadge.className = "badge badge-sell";
  } else if (st.posDir === 1) {
    posBadge.textContent = st.slAdjusted ? "IN BUY (SL ADJ)" : "IN BUY";
    posBadge.className = "badge badge-buy";
  } else {
    posBadge.textContent = "FLAT • SCANNING";
    posBadge.className = "badge badge-flat";
  }

  document.getElementById("posEntry").textContent = st.posDir !== 0 ? `$${fmtPrice(st.activeEntry)}` : "-";
  document.getElementById("posSL").textContent = st.posDir !== 0 ? `$${fmtPrice(st.activeSL)}` : "-";
  const livePnlEl = document.getElementById("posLivePnl");
  if (st.posDir !== 0 && st.activeEntry) {
    const uPnl =
      st.posDir === -1 ? (st.activeEntry - last.close) * config.lotSize : (last.close - st.activeEntry) * config.lotSize;
    livePnlEl.textContent = `${uPnl >= 0 ? "+" : ""}$${uPnl.toFixed(2)}`;
    livePnlEl.className = uPnl >= 0 ? "up" : "down";
  } else {
    livePnlEl.textContent = "-";
    livePnlEl.className = "";
  }

  // Armed Setup Cards
  const sellScore = Object.values(st.checks.sell || {}).filter(Boolean).length;
  const buyScore = Object.values(st.checks.buy || {}).filter(Boolean).length;

  document.getElementById("sellStatus").textContent = st.sellArmed
    ? `ARMED • ${sellScore}/8 (Min ${config.minConf}) • ${st.greenCount}G`
    : "WAITING HIGH";
  document.getElementById("sellHigh").textContent = st.sellArmed ? `$${fmtPrice(st.lastHighPrice)}` : "-";
  document.getElementById("sellBreak").textContent = st.sellArmed ? `$${fmtPrice(st.lowestGreenOp)}` : "-";
  renderChecklist("sellChecklist", st.checks.sell);

  document.getElementById("buyStatus").textContent = st.buyArmed
    ? `ARMED • ${buyScore}/8 (Min ${config.minConf}) • ${st.redCount}R`
    : "WAITING LOW";
  document.getElementById("buyLow").textContent = st.buyArmed ? `$${fmtPrice(st.lastLowPrice)}` : "-";
  document.getElementById("buyBreak").textContent = st.buyArmed ? `$${fmtPrice(st.highestRedOp)}` : "-";
  renderChecklist("buyChecklist", st.checks.buy);

  // Signal Feed
  const feedEl = document.getElementById("signalFeed");
  if (!res.events.length) {
    feedEl.innerHTML = `<div class="empty-feed">No confirmed signals in the last 500 candles with current filters.</div>`;
  } else {
    feedEl.innerHTML = res.events
      .slice(0, 40)
      .map((ev) => {
        const cls =
          ev.type === "BUY"
            ? "ev-buy"
            : ev.type === "SELL"
            ? "ev-sell"
            : ev.type === "SL_ADJ" || ev.type === "BE+"
            ? "ev-info"
            : "ev-close";
        return `
          <div class="feed-item ${cls}">
            <div class="feed-top">
              <span class="feed-tag">${ev.type}</span>
              <span class="feed-time">${fmtDateTime(ev.time)}</span>
            </div>
            <div class="feed-msg">${ev.msg}</div>
          </div>
        `;
      })
      .join("");
  }

  // Trigger Live Alerts ONLY for brand-new events after initial history load
  if (!initializedHistory) {
    res.events.forEach((ev) => lastKnownEventIds.add(ev.id));
    initializedHistory = true;
    chart.timeScale().fitContent();
  } else if (isNewBarClose || res.events.length) {
    for (const ev of res.events) {
      if (!lastKnownEventIds.has(ev.id)) {
        lastKnownEventIds.add(ev.id);
        alerts.notify(`${ev.type} • ${config.symbol} (${config.tf})`, ev.msg, ev.type);
        showToast(ev);
      }
    }
  }
}

// ============================================================================
// Feed Lifecycle
// ============================================================================
function startFeed() {
  if (feed) feed.stop();
  initializedHistory = false;
  lastKnownEventIds.clear();

  feed = new BinanceFeed({
    symbol: config.symbol,
    tf: config.tf,
    htfTf: config.htfTf,
    refreshSec,
    onStatus: (state, detail) => {
      const dot = document.getElementById("wsDot");
      const txt = document.getElementById("wsText");
      dot.className = `dot ${state === "LIVE" ? "dot-live" : state === "ERROR" ? "dot-err" : "dot-wait"}`;
      txt.textContent = detail;
    },
    onUpdate: (candles, htfCandles, isClosed) => {
      updateUI(candles, htfCandles, isClosed);
    },
  });
  feed.start();
}

// ============================================================================
// Controls, Settings Modal & PWA
// ============================================================================
const symbolSel = document.getElementById("symbolSelect");
const tfSel = document.getElementById("tfSelect");
const minConfSel = document.getElementById("minConfSelect");
const exitModeSel = document.getElementById("exitModeSelect");
symbolSel.value = config.symbol;
tfSel.value = config.tf;
minConfSel.value = String(config.minConf ?? 8);
exitModeSel.value = config.exitMode || "hybrid";

minConfSel.addEventListener("change", () => {
  config.minConf = Number(minConfSel.value);
  localStorage.setItem("hl_pro_config", JSON.stringify(config));
  if (lastCandles.length) updateUI(lastCandles, lastHtfCandles, false);
});

exitModeSel.addEventListener("change", () => {
  config.exitMode = exitModeSel.value;
  localStorage.setItem("hl_pro_config", JSON.stringify(config));
  if (lastCandles.length) updateUI(lastCandles, lastHtfCandles, false);
});

symbolSel.addEventListener("change", () => {
  config.symbol = symbolSel.value;
  localStorage.setItem("hl_pro_config", JSON.stringify(config));
  startFeed();
});

tfSel.addEventListener("change", () => {
  config.tf = tfSel.value;
  config.htfTf = config.tf === "1m" ? "5m" : config.tf === "3m" ? "15m" : config.tf === "5m" ? "15m" : "1h";
  localStorage.setItem("hl_pro_config", JSON.stringify(config));
  startFeed();
});

// Auto-Refresh Controls + Tab/Network Wakeup Sync
const refreshSel = document.getElementById("refreshSelect");
refreshSel.value = String(refreshSec);
refreshSel.addEventListener("change", () => {
  refreshSec = Number(refreshSel.value);
  localStorage.setItem("hl_refresh_sec", String(refreshSec));
  if (feed) feed.setRefreshSec(refreshSec);
});

document.getElementById("btnRefreshNow").addEventListener("click", () => {
  if (feed) feed.refreshNow();
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && feed) {
    feed.refreshNow();
  }
});

window.addEventListener("online", () => {
  if (feed) feed.refreshNow();
});

// Sound & Notification Buttons
const btnSound = document.getElementById("btnSound");
function syncSoundBtn() {
  btnSound.textContent = alerts.soundEnabled ? "🔊 Sound ON" : "🔇 Muted";
  btnSound.classList.toggle("btn-active", alerts.soundEnabled);
}
syncSoundBtn();

btnSound.addEventListener("click", () => {
  alerts.setSoundEnabled(!alerts.soundEnabled);
  syncSoundBtn();
  if (alerts.soundEnabled) alerts.playTone("BUY");
});

const btnNotify = document.getElementById("btnNotify");
function syncNotifyBtn() {
  if (!("Notification" in window)) {
    btnNotify.textContent = "🔔 N/A";
    btnNotify.disabled = true;
    return;
  }
  if (Notification.permission === "granted") {
    btnNotify.textContent = "🔔 Alerts ON";
    btnNotify.classList.add("btn-active");
  } else {
    btnNotify.textContent = "🔔 Enable Alerts";
    btnNotify.classList.remove("btn-active");
  }
}
syncNotifyBtn();

btnNotify.addEventListener("click", async () => {
  const perm = await alerts.requestNotificationPermission();
  syncNotifyBtn();
  if (perm === "granted") {
    alerts.notify("HL Open Pro Alerts Active", `Listening for ${config.symbol} ${config.tf} signals.`, "BUY");
  }
});

// Settings Modal
const modal = document.getElementById("settingsModal");
document.getElementById("btnSettings").addEventListener("click", () => {
  populateSettingsForm();
  modal.classList.add("open");
});
document.getElementById("btnCloseModal").addEventListener("click", () => modal.classList.remove("open"));
modal.addEventListener("click", (e) => {
  if (e.target === modal) modal.classList.remove("open");
});

function populateSettingsForm() {
  const ids = [
    "useHtfTrend", "useRibbonConf", "useAdxConf", "useBodyConf",
    "useVolConf", "useRsiConf", "useVwapConf", "useAtrFilter",
    "useTrailSl", "useAutoBe", "useFixedTp", "requireLowAfterHigh"
  ];
  for (const id of ids) {
    const el = document.getElementById(`cfg_${id}`);
    if (el) el.checked = Boolean(config[id]);
  }
  const nums = [
    "minConf", "swingLeft", "swingRight", "adxMin", "minBodyRatio", "volMult",
    "lotSize", "maxLossUsd", "slAtrBuf", "beTriggerR", "beLockR", "rrRatio"
  ];
  for (const id of nums) {
    const el = document.getElementById(`cfg_${id}`);
    if (el) el.value = config[id];
  }
  document.getElementById("cfg_exitMode").value = config.exitMode || "hybrid";
  document.getElementById("cfg_trailMode").value = config.trailMode;
  document.getElementById("cfg_maxLossMode").value = config.maxLossMode;
}

document.getElementById("btnSaveSettings").addEventListener("click", () => {
  const bools = [
    "useHtfTrend", "useRibbonConf", "useAdxConf", "useBodyConf",
    "useVolConf", "useRsiConf", "useVwapConf", "useAtrFilter",
    "useTrailSl", "useAutoBe", "useFixedTp", "requireLowAfterHigh"
  ];
  for (const id of bools) {
    const el = document.getElementById(`cfg_${id}`);
    if (el) config[id] = el.checked;
  }
  const nums = [
    "minConf", "swingLeft", "swingRight", "adxMin", "minBodyRatio", "volMult",
    "lotSize", "maxLossUsd", "slAtrBuf", "beTriggerR", "beLockR", "rrRatio"
  ];
  for (const id of nums) {
    const el = document.getElementById(`cfg_${id}`);
    if (el) config[id] = parseFloat(el.value);
  }
  config.exitMode = document.getElementById("cfg_exitMode").value;
  config.trailMode = document.getElementById("cfg_trailMode").value;
  config.maxLossMode = document.getElementById("cfg_maxLossMode").value;

  localStorage.setItem("hl_pro_config", JSON.stringify(config));
  minConfSel.value = String(config.minConf);
  exitModeSel.value = config.exitMode;
  modal.classList.remove("open");
  if (lastCandles.length) updateUI(lastCandles, lastHtfCandles, false);
});

document.getElementById("btnResetSettings").addEventListener("click", () => {
  config = { ...DEFAULT_CONFIG, symbol: config.symbol, tf: config.tf, htfTf: config.htfTf };
  localStorage.setItem("hl_pro_config", JSON.stringify(config));
  populateSettingsForm();
  if (lastCandles.length) updateUI(lastCandles, lastHtfCandles, false);
});

// PWA Service Worker & Install Prompt
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

const btnInstall = document.getElementById("btnInstall");
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  btnInstall.style.display = "inline-flex";
});

btnInstall.addEventListener("click", async () => {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  btnInstall.style.display = "none";
});

// Boot!
startFeed();
