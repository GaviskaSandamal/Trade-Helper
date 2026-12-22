import { MultiCoinBinanceFeed } from "./binance_multi.js?v=32";
import { DEFAULT_COIN_LOTS, DEFAULT_CONFIG_V2, DEFAULT_XM_CONTRACT_SIZES, DEFAULT_XM_SPREAD_PCT, SCANNER_SYMBOLS, runStrategyV2 } from "./strategy_v2.js?v=32";
import { getRangeStartUnixSec, loadHistoricalPortfolio } from "./history_loader.js?v=32";
import { alerts } from "./alerts.js";

const STORAGE_KEY = "st_v2_config";
const TG_STORAGE_KEY = "st_v2_tg_config";
const NTFY_STORAGE_KEY = "st_v2_ntfy_config";
const MT5_STORAGE_KEY = "st_v2_mt5_config";
const DEFAULT_MT5 = {
  enabled: false,
  maxRiskUsd: 6.0,
  maxSpreadPctOfSl: 20,
  tradeEntry: true,
  tradeBe: true,
  tradeTrail: true,
  tradeClose: true,
  perCoinPresets: true,
  manualAutoSl: "off",
  manualStPeriod: 10,
  manualStMult: 3.0,
};
let mt5Config = (() => {
  try { return { ...DEFAULT_MT5, ...JSON.parse(localStorage.getItem(MT5_STORAGE_KEY) || "{}") }; }
  catch { return { ...DEFAULT_MT5 }; }
})();

function syncManualAutoSlUi() {
  const sel = document.getElementById("manualAutoSlSelect");
  if (!sel) return;
  const mode = mt5Config.manualAutoSl === "5m" || mt5Config.manualAutoSl === "15m" ? mt5Config.manualAutoSl : "off";
  sel.value = mode;
  sel.style.borderColor = mode !== "off" ? "#22c55e" : "";
  sel.style.color = mode !== "off" ? "#86efac" : "";
}

async function loadServerMt5Config() {
  try {
    const res = await fetch("./api/mt5/config", { cache: "no-store" });
    if (res.ok) {
      const json = await res.json();
      if (json.ok && json.config) {
        mt5Config = { ...DEFAULT_MT5, ...json.config };
        localStorage.setItem(MT5_STORAGE_KEY, JSON.stringify(mt5Config));
        syncManualAutoSlUi();
      }
    }
  } catch (_) {}
}
loadServerMt5Config();

const xmExecFills = new Map(); // eventId -> { lot, entry, sl }
const seenAutoManualLogIds = new Set();
let autoManualLogsSeeded = false;
let mt5Connected = false;
let mt5Quotes = {}; // sym -> { bid, ask, spread, spreadPct, contractSize, tickSize, tickValue }
let mt5Positions = {}; // sym -> { ticket, dir, lots, openPrice, curPrice, sl, tp, profit, swap, commission, netProfit, openTime, magic }
let lastMt5TelemetrySig = "";

function syncXmFillsFromLogs(logs) {
  let changed = false;
  for (const log of logs || []) {
    if (!log || log.status !== "OK") continue;
    if (log.action !== "OPEN_BUY" && log.action !== "OPEN_SELL") continue;
    if (!log.id || !log.msg) continue;
    const m = /@\s*([0-9.]+)\s+SL=([0-9.]+)/.exec(log.msg);
    const lot = Number(log.lot);
    const entry = m ? Number(m[1]) : 0;
    const sl = m ? Number(m[2]) : 0;
    if (!(lot > 0) || !(entry > 0)) continue;
    const prev = xmExecFills.get(log.id);
    if (!prev || prev.lot !== lot || prev.entry !== entry || prev.sl !== sl) {
      xmExecFills.set(log.id, { lot, entry, sl });
      changed = true;
    }
  }
  return changed;
}

function applyLiveQuotesToCandles() {
  if (!lastData) return;
  for (const sym of SCANNER_SYMBOLS) {
    const d = lastData[sym];
    const q = mt5Quotes[sym];
    if (!d || d.source !== "XM_MT5" || !Array.isArray(d.candles) || !d.candles.length || !(q?.bid > 0)) continue;
    const last = d.candles[d.candles.length - 1];
    if (!last || last.isClosed) continue;
    last.close = q.bid;
    if (q.bid > last.high) last.high = q.bid;
    if (q.bid < last.low) last.low = q.bid;
  }
}

async function pollMt5Status() {
  try {
    const res = await fetch("./api/mt5/status", { cache: "no-store" });
    if (!res.ok) return;
    const st = await res.json();
    mt5Connected = Boolean(st.connected);
    mt5Quotes = st.quotes || {};
    mt5Positions = st.connected ? (st.positions || {}) : {};
    if (st.config && st.config.manualAutoSl && st.config.manualAutoSl !== mt5Config.manualAutoSl) {
      mt5Config.manualAutoSl = st.config.manualAutoSl;
      syncManualAutoSlUi();
    }
    // Toast whenever EA auto-trails a manual position's SL in the background
    for (const lg of st.logs || []) {
      if (lg && lg.action === "AUTO_MANUAL_ST_SL" && lg.id) {
        if (!autoManualLogsSeeded) {
          seenAutoManualLogIds.add(lg.id);
        } else if (!seenAutoManualLogIds.has(lg.id)) {
          seenAutoManualLogIds.add(lg.id);
          showToast({
            type: lg.status === "OK" ? "TP1" : "SELL",
            symbol: lg.symbol || "XM",
            time: Math.floor(Date.now() / 1000),
            msg: `[Auto Manual SL] ${lg.msg}`,
          });
        }
      }
    }
    autoManualLogsSeeded = true;
    const fillsChanged = syncXmFillsFromLogs(st.logs);
    const quoteParts = SCANNER_SYMBOLS.map((s) => {
      const q = mt5Quotes[s];
      const p = mt5Positions[s];
      return `${s}:${q ? `${q.bid}/${q.ask}` : "-"}:${p ? `${p.ticket}/${p.lots}/${p.curPrice}/${p.sl}/${p.netProfit}` : "-"}`;
    }).join("|");
    const telemetryChanged = quoteParts !== lastMt5TelemetrySig;
    lastMt5TelemetrySig = quoteParts;
    if (historyRangeMode === "live" && (fillsChanged || telemetryChanged) && lastData && Object.keys(lastData).length) {
      applyLiveQuotesToCandles();
      recomputeAndRender(lastData, null);
    }
    const btn = document.getElementById("btnMt5Status");
    const info = document.getElementById("mt5ConnInfo");
    if (btn) {
      if (st.connected && mt5Config.enabled) {
        btn.textContent = `🤖 MT5: LIVE (${st.account?.mode || "DEMO"})`;
        btn.style.borderColor = "#22c55e";
        btn.style.color = "#86efac";
      } else if (st.connected) {
        btn.textContent = "🤖 MT5: READY (OFF)";
        btn.style.borderColor = "#f59e0b";
        btn.style.color = "#fcd34d";
      } else {
        btn.textContent = mt5Config.enabled ? "🤖 MT5: WAIT EA" : "🤖 MT5: OFF";
        btn.style.borderColor = "";
        btn.style.color = "";
      }
    }
    if (info) {
      if (st.connected) {
        const lastLog = st.logs?.[0] ? ` • Last: ${st.logs[0].status} ${st.logs[0].action} ${st.logs[0].symbol} (${st.logs[0].msg})` : "";
        info.textContent = `Connected: XM ${st.account?.mode || "DEMO"} #${st.account?.login || ""} | Bal: $${st.account?.balance || "0"}${lastLog}`;
        info.style.color = "#86efac";
      } else {
        info.textContent = "MT5 Bridge: Waiting for SuperTrendV2_XM_Bridge EA on MT5 (allow http://127.0.0.1:3051 in MT5 Tools → Options → Expert Advisors).";
        info.style.color = "#94a3b8";
      }
    }
  } catch (_) {}
}
setInterval(pollMt5Status, 2000);
setTimeout(pollMt5Status, 800);

async function sendMt5CommandForEvent(ev) {
  if (!mt5Config.enabled) return;
  const feedSource = lastData?.[ev.symbol]?.source || "";
  // Safety: NEVER auto-execute Binance fallback signals on XM MT5
  if (feedSource !== "XM_MT5") return;
  let action = null;
  let sl = ev.sl || 0;
  let tp = 0;
  if ((ev.type === "BUY" || ev.type === "SELL") && mt5Config.tradeEntry) {
    action = ev.type === "BUY" ? "OPEN_BUY" : "OPEN_SELL";
    tp = Number(ev.mt5Tp ?? ev.tp) || 0;
  } else if (ev.type === "TP1" && mt5Config.tradeBe) {
    action = "MODIFY_SL";
    sl = ev.price || 0;
  } else if (ev.type === "SL_ADJ" && mt5Config.tradeTrail) {
    action = "MODIFY_SL";
    sl = ev.price || 0;
  } else if (ev.type === "CLOSE" && mt5Config.tradeClose) {
    action = "CLOSE";
  }
  if (!action) return;
  try {
    await fetch("./api/mt5/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: ev.id,
        action,
        symbol: ev.symbol,
        sl,
        tp,
        riskUsd: mt5Config.maxRiskUsd || config.maxLossUsd || 6.0,
        feedSource,
        eventTime: ev.time || 0,
        latestBarTime: lastData?.[ev.symbol]?.candles?.slice(-1)[0]?.time || 0,
        tf: config.tf,
      }),
    });
  } catch (_) {}
}
const DEFAULT_TG = {
  enabled: false,
  botToken: "",
  chatId: "",
  notifyEntry: true,
  notifyBe: true,
  notifyTrail: true,
  notifyClose: true,
};
const DEFAULT_NTFY = {
  enabled: false,
  topic: "",
  serverUrl: "https://ntfy.sh",
  notifyEntry: true,
  notifyBe: true,
  notifyTrail: true,
  notifyClose: true,
};

let ntfyConfig = (() => {
  try {
    return { ...DEFAULT_NTFY, ...JSON.parse(localStorage.getItem(NTFY_STORAGE_KEY) || "{}") };
  } catch {
    return { ...DEFAULT_NTFY };
  }
})();

async function loadServerNtfyConfig() {
  try {
    const res = await fetch("./api/ntfy/config", { cache: "no-store" });
    if (res.ok) {
      const json = await res.json();
      if (json.ok && json.config) {
        ntfyConfig = { ...DEFAULT_NTFY, ...json.config };
        localStorage.setItem(NTFY_STORAGE_KEY, JSON.stringify(ntfyConfig));
      }
    }
  } catch (_) {}
}
loadServerNtfyConfig();

async function sendNtfyAlertForEvent(ev) {
  if (!ntfyConfig.enabled || !ntfyConfig.topic) return;
  if ((ev.type === "BUY" || ev.type === "SELL") && !ntfyConfig.notifyEntry) return;
  if (ev.type === "TP1" && !ntfyConfig.notifyBe) return;
  if (ev.type === "SL_ADJ" && !ntfyConfig.notifyTrail) return;
  if (ev.type === "CLOSE" && !ntfyConfig.notifyClose) return;

  const titleMap = {
    BUY: `NEW BUY - ${ev.symbol} (${config.tf})`,
    SELL: `NEW SELL - ${ev.symbol} (${config.tf})`,
    TP1: `MOVE SL TO BE+ - ${ev.symbol} (${config.tf})`,
    SL_ADJ: `TRAIL SL UPDATE - ${ev.symbol} (${config.tf})`,
    CLOSE: `TRADE CLOSED - ${ev.symbol} (${config.tf})`,
  };
  const tagsMap = {
    BUY: "green_circle,chart_with_upwards_trend",
    SELL: "red_circle,chart_with_downwards_trend",
    TP1: "shield",
    SL_ADJ: "triangular_ruler",
    CLOSE: "white_check_mark",
  };
  const lotPart = ev.lots ? ` ${Number(ev.lots.toFixed(4))} lot` : "";
  const actionLine =
    ev.type === "BUY" || ev.type === "SELL"
      ? `XM Action: Open ${ev.type}${lotPart} on ${ev.symbol} & set SL${ev.tpR > 0 ? ` / TP (${ev.tpR}R)` : ""}`
      : ev.type === "TP1"
        ? `XM Action: Move SL to ${fmtPx(ev.price)} (BE+ Locked)`
        : ev.type === "SL_ADJ"
          ? `XM Action: Trail ${ev.dir} SL to ${fmtPx(ev.price)}`
          : `XM Action: Confirm position closed on XM`;

  try {
    await fetch("./api/ntfy/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topic: ntfyConfig.topic,
        serverUrl: ntfyConfig.serverUrl || "https://ntfy.sh",
        title: titleMap[ev.type] || `${ev.type} - ${ev.symbol}`,
        message: `${ev.msg}\n${actionLine}\nTime: ${fmtDateTime(ev.time)}`,
        priority: ev.type === "SL_ADJ" ? "default" : "high",
        tags: tagsMap[ev.type] || "bell",
      }),
    });
  } catch (_) {}
}

let tgConfig = (() => {
  try {
    return { ...DEFAULT_TG, ...JSON.parse(localStorage.getItem(TG_STORAGE_KEY) || "{}") };
  } catch {
    return { ...DEFAULT_TG };
  }
})();

async function loadServerTelegramConfig() {
  try {
    const res = await fetch("./api/telegram/config", { cache: "no-store" });
    if (res.ok) {
      const json = await res.json();
      if (json.ok && json.config) {
        tgConfig = { ...DEFAULT_TG, ...json.config };
        localStorage.setItem(TG_STORAGE_KEY, JSON.stringify(tgConfig));
      }
    }
  } catch (_) {}
}
loadServerTelegramConfig();

function formatTelegramEvent(ev) {
  const escHtml = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const icon =
    ev.type === "BUY" ? "🟢"
    : ev.type === "SELL" ? "🔴"
    : ev.type === "TP1" ? "🛡️"
    : ev.type === "SL_ADJ" ? "📐"
    : "✅";
  const titleMap = {
    BUY: "NEW BUY ENTRY",
    SELL: "NEW SELL ENTRY",
    TP1: "MOVE SL → BE+",
    SL_ADJ: "TRAIL SL UPDATE",
    CLOSE: "TRADE CLOSED",
  };
  const title = titleMap[ev.type] || ev.type;
  const actionLine =
    ev.type === "BUY" || ev.type === "SELL"
      ? `👉 <b>XM Action:</b> Open <b>${ev.type}</b> on <b>${ev.symbol}</b> &amp; set SL`
      : ev.type === "TP1"
        ? `👉 <b>XM Action:</b> Move SL to <b>${fmtPx(ev.price)}</b> (BE+ Locked)`
        : ev.type === "SL_ADJ"
          ? `👉 <b>XM Action:</b> Trail ${ev.dir} SL to <b>${fmtPx(ev.price)}</b>`
          : `👉 <b>XM Action:</b> Confirm position closed on XM`;
  return (
    `${icon} <b>${title} • ${escHtml(ev.symbol)} (${escHtml(config.tf)})</b>\n` +
    `${escHtml(ev.msg)}\n` +
    `${actionLine}\n` +
    `🕒 ${fmtDateTime(ev.time)}`
  );
}

async function sendTelegramAlertForEvent(ev) {
  if (!tgConfig.enabled || !tgConfig.botToken || !tgConfig.chatId) return;
  if ((ev.type === "BUY" || ev.type === "SELL") && !tgConfig.notifyEntry) return;
  if (ev.type === "TP1" && !tgConfig.notifyBe) return;
  if (ev.type === "SL_ADJ" && !tgConfig.notifyTrail) return;
  if (ev.type === "CLOSE" && !tgConfig.notifyClose) return;

  try {
    await fetch("./api/telegram/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        botToken: tgConfig.botToken,
        chatId: tgConfig.chatId,
        text: formatTelegramEvent(ev),
      }),
    });
  } catch (_) {}
}

function loadConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    let coinLots = { ...DEFAULT_COIN_LOTS, ...(saved.coinLots || {}) };
    const xmContractSizes = { ...DEFAULT_XM_CONTRACT_SIZES, ...(saved.xmContractSizes || {}) };
    // Auto-migrate v1 token-quantity defaults to true XM Lots
    if ((saved.sizingVersion || 1) < 2 && saved.coinLots) {
      for (const sym of SCANNER_SYMBOLS) {
        const cs = xmContractSizes[sym] || 1;
        if (cs > 1 && Number(saved.coinLots[sym]) >= cs / 20) {
          coinLots[sym] = Number((Number(saved.coinLots[sym]) / cs).toFixed(4));
        }
      }
    }
    // Auto-migrate v2 -> v3 -> v6 -> v7 -> v8 -> v9 (5m Pro Multi-Month Profit Setup)
    const upgradeV3 = (saved.sizingVersion || 1) < 3;
    const upgradeV6 = (saved.sizingVersion || 1) < 6;
    const upgradeV7 = (saved.sizingVersion || 1) < 7;
    const upgradeV8 = (saved.sizingVersion || 1) < 8;
    const upgradeV9 = (saved.sizingVersion || 1) < 9;
    const upgradeV10 = (saved.sizingVersion || 1) < 10;
    const curTf = saved.tf || DEFAULT_CONFIG_V2.tf;
    return {
      ...DEFAULT_CONFIG_V2,
      ...saved,
      ...(upgradeV3 ? { sizingMode: "risk", stMult: 3.5, beTriggerR: 1.5, beLockR: 0.2 } : {}),
      ...(upgradeV6 ? { stMult: 3.0, beTriggerR: 1.0, liqTpR: 2.0, useEma200: false } : {}),
      ...(upgradeV7 ? { useVolConfirm: true, volMult: 1.5 } : {}),
      ...(upgradeV8 ? { useSessionFilter: true, sessionStartUtc: 12, sessionEndUtc: 24, useAdxFilter: false, adxMin: 20 } : {}),
      ...(upgradeV9 || upgradeV10
        ? {
            useVolConfirm: true,
            volMult: 1.5,
            useSessionFilter: true,
            sessionStartUtc: 12,
            sessionEndUtc: 24,
            useStreakGuard: true,
            maxLossStreak: 2,
            streakCooldownBars: 24,
            liqTpR: 2.5,
            stTpMode: "liq",
            ...(curTf === "5m" ? { strategyMode: "both", useEma200: true, useHtfSt: true } : {}),
          }
        : {}),
      sizingVersion: 10,
      coinLots,
      xmContractSizes,
    };
  } catch {
    return {
      ...DEFAULT_CONFIG_V2,
      coinLots: { ...DEFAULT_COIN_LOTS },
      xmContractSizes: { ...DEFAULT_XM_CONTRACT_SIZES },
    };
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
const initializedSymSources = new Map(); // sym -> last initialized feed source (prevents replay on Binance->MT5 switch)
let deferredInstallPrompt = null;
const syncedTradeSigs = new Map();
let tradeSyncInFlight = false;
let totalSavedTradesOnDisk = 0;
let bestManualBuyPlan = null;
let bestManualSellPlan = null;
let previewManualPlan = null; // { symbol, dir, entry, sl, tp, tpTag, lots, score } drawn on chart when clicked
let historyRangeMode = "live"; // "live" | "oct1" | "nov1" | "dec1"
let histLoadToken = 0;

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
const fmtUsd = (v) => `${v >= 0 ? "+" : "-"}$${Math.abs(v).toFixed(2)}`;
const fmtQty = (q) => {
  if (!q || Number.isNaN(q)) return "-";
  return q >= 100 ? q.toFixed(1) : q >= 1 ? q.toFixed(3) : q.toFixed(5);
};
const fmtDuration = (entrySec) => {
  if (!entrySec) return "-";
  const diffMin = Math.max(0, Math.floor((Date.now() / 1000 - entrySec) / 60));
  return fmtMins(diffMin);
};
const fmtMins = (diffMin) => {
  if (diffMin === null || diffMin === undefined || Number.isNaN(diffMin)) return "-";
  const d = Math.floor(diffMin / 1440);
  const h = Math.floor((diffMin % 1440) / 60);
  const m = diffMin % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
};
const fmtIsoDateTime = (sec) => {
  if (!sec) return "-";
  const d = new Date(sec * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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
// 3-Month Verified (Oct–Dec) 5m Pro Per-Coin Presets:
// - BTC: ST(10,3.0) + Liquidity Sweep (2.5R) + EMA200 + 15m HTF
// - ETH & Alts: Anti-Chop ST(14,3.0) + ADX >= 25 + Vol 1.8x + EMA200 + 15m HTF (eliminates Nov ETH chop drawdown!)
const MT5_PER_COIN_5M_PRESETS = {
  BTCUSDT: {
    useEma200: true,
    useHtfSt: true,
    stPeriod: 10,
    stMult: 3.0,
    volMult: 1.5,
    maxSpreadPctOfSl: 20,
  },
  ETHUSDT: {
    strategyMode: "supertrend",
    stPeriod: 14,
    stMult: 3.0,
    useEma200: true,
    useHtfSt: true,
    useVolConfirm: true,
    volMult: 1.8,
    useAdxFilter: true,
    adxMin: 25,
    maxSpreadPctOfSl: 18,
  },
  SOLUSDT: {
    strategyMode: "supertrend",
    stPeriod: 14,
    stMult: 3.0,
    useEma200: true,
    useHtfSt: true,
    useVolConfirm: true,
    volMult: 1.8,
    useAdxFilter: true,
    adxMin: 25,
    maxSpreadPctOfSl: 20,
  },
  XRPUSDT: {
    strategyMode: "supertrend",
    stPeriod: 14,
    stMult: 3.0,
    useEma200: true,
    useHtfSt: true,
    useVolConfirm: true,
    volMult: 1.8,
    useAdxFilter: true,
    adxMin: 25,
    maxSpreadPctOfSl: 20,
  },
  DOGEUSDT: {
    strategyMode: "supertrend",
    stPeriod: 14,
    stMult: 3.0,
    useEma200: true,
    useHtfSt: true,
    useVolConfirm: true,
    volMult: 1.8,
    useAdxFilter: true,
    adxMin: 25,
    maxSpreadPctOfSl: 20,
  },
};

function getEffectiveConfigForFeed(sym, feedSource) {
  const isMt5 = feedSource === "XM_MT5";
  const isHistBacktest = feedSource === "HIST_BACKTEST";
  const q = mt5Quotes[sym] || lastData?.[sym]?.quote || null;
  const liveCs = q?.contractSize > 0 ? q.contractSize : (Number(config.xmContractSizes?.[sym]) || DEFAULT_XM_CONTRACT_SIZES[sym] || 1);
  const pointValuePerLot = (q?.tickSize > 0 && q?.tickValue > 0) ? (q.tickValue / q.tickSize) : liveCs;
  const liveSpreadPct = (q?.bid > 0 && q?.ask >= q.bid)
    ? ((q.ask - q.bid) / q.bid) * 100
    : (Number(config.xmSpreadPct?.[sym]) ?? DEFAULT_XM_SPREAD_PCT[sym] ?? 0.1);
  const xmContractSizes = { ...(config.xmContractSizes || DEFAULT_XM_CONTRACT_SIZES), [sym]: liveCs };
  const xmSpreadPct = { ...(config.xmSpreadPct || DEFAULT_XM_SPREAD_PCT), [sym]: liveSpreadPct };

  if (isMt5 || isHistBacktest) {
    const use5mPreset = mt5Config.perCoinPresets !== false && config.tf === "5m";
    const preset = use5mPreset ? (MT5_PER_COIN_5M_PRESETS[sym] || {}) : {};
    const rangeStartSec = isHistBacktest ? getRangeStartUnixSec(historyRangeMode) : 0;
    const baseMaxSpread = mt5Config.enabled && Number(mt5Config.maxSpreadPctOfSl) > 0 ? Number(mt5Config.maxSpreadPctOfSl) : config.maxSpreadPctOfSl;
    return {
      ...config,
      ...preset,
      symbol: sym,
      isMt5Feed: true,
      liveBid: isHistBacktest ? 0 : (q?.bid || 0),
      liveAsk: isHistBacktest ? 0 : (q?.ask || 0),
      liveSpreadAbs: isHistBacktest ? -1 : (q?.bid > 0 && q?.ask >= q.bid ? (q.ask - q.bid) : -1),
      pointValuePerLot,
      xmContractSizes,
      xmSpreadPct,
      feePct: 0,
      useXmSpreadGuard: config.useXmSpreadGuard !== false,
      maxLossUsd: mt5Config.enabled && Number(mt5Config.maxRiskUsd) > 0 ? Number(mt5Config.maxRiskUsd) : config.maxLossUsd,
      maxSpreadPctOfSl: preset.maxSpreadPctOfSl ?? baseMaxSpread,
      tradeFromTime: rangeStartSec,
    };
  }
  return {
    ...config,
    symbol: sym,
    isMt5Feed: false,
    pointValuePerLot,
    xmContractSizes,
    xmSpreadPct,
    feePct: Number.isFinite(Number(config.feePct)) ? Number(config.feePct) : 0.08,
    useXmSpreadGuard: config.useXmSpreadGuard !== false,
  };
}

function applyXmFillToState(sym, r) {
  const st = r?.state;
  if (!st) return;
  const q = mt5Quotes[sym] || lastData?.[sym]?.quote || null;
  const cs = (q?.contractSize > 0 ? q.contractSize : null) || Number(config.xmContractSizes?.[sym]) || DEFAULT_XM_CONTRACT_SIZES[sym] || 1;
  const ptVal = (q?.tickSize > 0 && q?.tickValue > 0) ? (q.tickValue / q.tickSize) : cs;
  const livePos = mt5Connected ? (mt5Positions[sym] || null) : (lastData?.[sym]?.position || null);

  // 1. Direct live open XM MT5 position sync (matches XM Profit, Entry, Current Bid/Ask, Lot & SL 100%)
  if (livePos && livePos.lots > 0 && livePos.openPrice > 0) {
    const pDir = livePos.dir === "SELL" ? -1 : 1;
    const qty = livePos.lots * cs;
    const markPx = livePos.curPrice > 0
      ? livePos.curPrice
      : (pDir === 1 ? (q?.bid || r.lastPrice) : (q?.ask || r.lastPrice));
    const sameStrategyDir = st.posDir === pDir;
    st.posDir = pDir;
    if (!sameStrategyDir) {
      st.activeSource = livePos.magic === 202602 ? (st.activeSource || "ST") : "XM";
      st.beHit = false;
      st.slTrailed = false;
    }
    st.activeEntry = livePos.openPrice;
    st.markPrice = markPx;
    st.activeLots = livePos.lots;
    st.activeQty = qty;
    st.contractSize = cs;
    st.pointValuePerLot = ptVal;
    st.notionalUsd = livePos.openPrice * qty;
    if (livePos.openTime > 0 && (!sameStrategyDir || !st.activeEntryTime)) {
      st.activeEntryTime = livePos.openTime;
    }
    if (livePos.sl > 0) {
      st.activeSL = livePos.sl;
      st.displaySL = livePos.sl;
    } else {
      st.activeSL = null;
      st.displaySL = null;
    }
    if (livePos.tp > 0) {
      st.activeTP = livePos.tp;
      st.displayTP = livePos.tp;
    }
    const calcPnl = (pDir === 1 ? markPx - livePos.openPrice : livePos.openPrice - markPx) * livePos.lots * ptVal;
    st.openPnl = Number.isFinite(livePos.netProfit) ? livePos.netProfit : calcPnl;
    st.openPnlPct = livePos.openPrice > 0
      ? ((pDir === 1 ? markPx - livePos.openPrice : livePos.openPrice - markPx) / livePos.openPrice) * 100
      : 0;
    if (livePos.sl > 0) {
      st.lockedPnl = (pDir === 1 ? livePos.sl - livePos.openPrice : livePos.openPrice - livePos.sl) * livePos.lots * ptVal
        + (livePos.swap || 0) + (livePos.commission || 0);
      if (st.lockedPnl >= 0) st.beHit = true;
    } else {
      st.lockedPnl = null;
    }
    const slDist = livePos.sl > 0 ? Math.abs(livePos.openPrice - livePos.sl) : 0;
    const slRisk = !st.beHit && slDist > 0 ? slDist * livePos.lots * ptVal : 0;
    const riskUsd = slRisk > 0 ? slRisk : (st.activeRiskUsd > 0 ? st.activeRiskUsd : (mt5Config.maxRiskUsd || config.maxLossUsd || 6));
    st.activeRiskUsd = riskUsd;
    st.openR = riskUsd > 0 ? st.openPnl / riskUsd : 0;
    st.xmSynced = true;
    st.xmLivePos = true;
    st.xmIsManual = livePos.magic !== 202602;
    st.xmTicket = livePos.ticket;
    return;
  }

  // 2. Fallback to EA execution ACK log (BUY marks at Bid, SELL marks at Ask)
  if (st.posDir === 0 || !st.activeEntryTime) return;
  const src = (st.activeSource || "ST").toLowerCase();
  const dir = st.posDir === 1 ? "buy" : "sell";
  const evId = `${src}-${dir}-${sym}-${st.activeEntryTime}`;
  const fill = xmExecFills.get(evId);
  if (!fill) return;
  const qty = fill.lot * cs;
  if (!(qty > 0)) return;
  const curBid = q?.bid > 0 ? q.bid : r.lastPrice;
  const curAsk = q?.ask >= curBid ? q.ask : (curBid + (st.liveSpread || 0));
  const markPx = st.posDir === 1 ? curBid : curAsk;
  st.activeEntry = fill.entry;
  st.markPrice = markPx;
  st.activeLots = fill.lot;
  st.activeQty = qty;
  st.notionalUsd = fill.entry * qty;
  if (!st.beHit && !st.slTrailed && fill.sl > 0) {
    st.activeSL = fill.sl;
    st.displaySL = fill.sl;
  }
  const diff = st.posDir === 1 ? markPx - fill.entry : fill.entry - markPx;
  st.openPnl = diff * fill.lot * ptVal;
  st.openPnlPct = fill.entry > 0 ? (diff / fill.entry) * 100 : 0;
  const effSl = st.displaySL ?? st.activeSL;
  if (effSl > 0) {
    st.lockedPnl = (st.posDir === 1 ? effSl - fill.entry : fill.entry - effSl) * fill.lot * ptVal;
  }
  const slDist = effSl ? Math.abs(fill.entry - effSl) : 0;
  const riskUsd = !st.beHit && slDist > 0 ? slDist * fill.lot * ptVal : (st.activeRiskUsd || config.maxLossUsd || 6);
  st.activeRiskUsd = riskUsd;
  st.openR = riskUsd > 0 ? st.openPnl / riskUsd : 0;
  st.xmSynced = true;
}

function recomputeAndRender(data, updatedSym) {
  lastData = data;
  const toRun = updatedSym ? [updatedSym] : SCANNER_SYMBOLS;

  for (const sym of toRun) {
    const d = data[sym];
    if (!d || !d.candles.length) continue;
    resultsBySym[sym] = runStrategyV2(d.candles, d.htfCandles, getEffectiveConfigForFeed(sym, d.source));
    if (historyRangeMode === "live" && (d.source === "XM_MT5" || (mt5Connected && mt5Positions[sym]))) {
      applyXmFillToState(sym, resultsBySym[sym]);
    }
  }

  let totTrades = 0, totWins = 0, totLosses = 0, totPnl = 0, totGrossP = 0, totGrossL = 0;
  let totOpenPnl = 0;
  let openTrades = [];
  let allEvents = [];
  let allClosedChron = [];
  for (const sym of SCANNER_SYMBOLS) {
    const r = resultsBySym[sym];
    if (!r || !r.ready) continue;
    totTrades += r.stats.totalTrades;
    totWins += r.stats.wins;
    totLosses += r.stats.losses;
    totPnl += r.stats.netPnl;
    if (r.state.posDir !== 0 && r.state.openPnl !== null) {
      totOpenPnl += r.state.openPnl;
      openTrades.push({
        sym,
        dir: r.state.posDir,
        beHit: r.state.beHit,
        openPnl: r.state.openPnl,
        openR: r.state.openR,
        openPnlPct: r.state.openPnlPct,
      });
    }
    for (const t of r.trades) {
      if (t.pnl > 0) totGrossP += t.pnl;
      else totGrossL += Math.abs(t.pnl);
      allClosedChron.push(t);
    }
    allEvents = allEvents.concat(r.events);
  }
  allEvents.sort((a, b) => b.time - a.time);
  allClosedChron.sort((a, b) => (a.exitTime || 0) - (b.exitTime || 0));
  let portEq = 0, portPeak = 0, portMaxDd = 0;
  for (const t of allClosedChron) {
    portEq += t.pnl;
    if (portEq > portPeak) portPeak = portEq;
    if (portPeak - portEq > portMaxDd) portMaxDd = portPeak - portEq;
  }

  const combWR = totTrades > 0 ? (totWins / totTrades) * 100 : 0;
  const combPF = totGrossL > 0 ? totGrossP / totGrossL : totGrossP > 0 ? 99.9 : 0;

  document.getElementById("statWinRate").textContent = totTrades > 0 ? `${combWR.toFixed(1)}%` : "0%";
  document.getElementById("statTrades").textContent = `${totWins}W / ${totLosses}L (${totTrades} • 6 Coins)`;
  document.getElementById("statPF").textContent = totTrades > 0 ? combPF.toFixed(2) : "-";
  const curStTp = Number(config.stTpR) || 0;
  const curTpMode = config.stTpMode || (curStTp > 0 ? "fixed_r" : "trail");
  const exitSubEl = document.getElementById("statExitSub");
  if (exitSubEl) {
    exitSubEl.textContent =
      curTpMode === "liq" ? `🧲 Next Liq TP (≥${config.liqTpMinR || 1.25}R) + Trail`
      : curTpMode === "climax" ? "⚡ Momentum Climax + ST Trail"
      : curTpMode === "fixed_r" && curStTp > 0 ? `🎯 TP ${curStTp}R + ST Trail + BE+`
      : `ST Trail SL + BE+ ${config.beTriggerR}R`;
  }
  const stTagEl = document.getElementById("stExitModeTag");
  if (stTagEl) {
    stTagEl.textContent =
      curTpMode === "liq" ? "🧲 Liq Pool TP"
      : curTpMode === "climax" ? "⚡ Climax + Trail"
      : curTpMode === "fixed_r" && curStTp > 0 ? `🎯 TP ${curStTp}R + Trail`
      : "Trail SL-Only";
  }
  document.getElementById("statPnlLabel").textContent =
    config.sizingMode === "risk"
      ? `Net PnL (Auto Risk $${config.maxLossUsd}/Trade)`
      : config.sizingMode === "usd"
        ? `Net PnL ($${config.positionSizeUsd} • SL ≤ $${config.maxLossUsd})`
        : `Net PnL (XM Lots • SL ≤ $${config.maxLossUsd})`;
  const pnlEl = document.getElementById("statPnl");
  pnlEl.textContent = fmtUsd(totPnl);
  pnlEl.className = `stat-val ${totPnl >= 0 ? "up" : "down"}`;
  const statOpenEl = document.getElementById("statOpenPnl");
  const ddSuffix = totTrades > 0 ? ` • Max DD: $${portMaxDd.toFixed(2)}` : "";
  if (openTrades.length > 0) {
    statOpenEl.innerHTML = `Open: <b class="${totOpenPnl >= 0 ? "up" : "down"}">${fmtUsd(totOpenPnl)}</b> (${openTrades.length})${ddSuffix}`;
  } else {
    statOpenEl.textContent = `Open: $0.00${ddSuffix}`;
  }

  // All Open Trades Mini-List inside Current Trade Profit Card
  const openWrap = document.getElementById("openTradesWrap");
  const openList = document.getElementById("openTradesList");
  const openTotEl = document.getElementById("openTradesTotal");
  if (openTrades.length > 0) {
    openWrap.style.display = "block";
    openTotEl.textContent = fmtUsd(totOpenPnl);
    openTotEl.className = totOpenPnl >= 0 ? "up" : "down";
    openList.innerHTML = openTrades.map((ot) => {
      const isSel = ot.sym === activeSymbol;
      const dirCls = ot.dir === 1 ? "tag-buy" : "tag-sell";
      const dirTxt = ot.dir === 1 ? (ot.beHit ? "BUY BE+" : "BUY") : (ot.beHit ? "SELL BE+" : "SELL");
      const pnlCls = ot.openPnl >= 0 ? "up" : "down";
      return `
        <button class="open-trade-row ${isSel ? "active" : ""}" data-sym="${ot.sym}">
          <span class="open-trade-left"><span>${ot.sym.replace("USDT", "")}</span><span class="chip-tag ${dirCls}">${dirTxt}</span></span>
          <span class="open-trade-pnl ${pnlCls}">${fmtUsd(ot.openPnl)} (${ot.openR >= 0 ? "+" : ""}${ot.openR.toFixed(2)}R)</span>
        </button>
      `;
    }).join("");
    openList.querySelectorAll(".open-trade-row").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeSymbol = btn.dataset.sym;
        config.symbol = activeSymbol;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
        renderActiveCoin(true);
        recomputeAndRender(lastData, null);
      });
    });
  } else {
    openWrap.style.display = "none";
    openList.innerHTML = "";
  }

  // 6-Coin Scanner Strip
  const scannerEl = document.getElementById("scannerStrip");
  scannerEl.innerHTML = SCANNER_SYMBOLS.map((sym) => {
    const r = resultsBySym[sym];
    const isSel = sym === activeSymbol;
    if (!r || !r.ready) {
      const waitTxt = !sym.endsWith("USDT") ? "Wait MT5 EA..." : "Loading...";
      return `<button class="coin-chip ${isSel ? "active" : ""}" data-sym="${sym}"><b>${sym.replace("USDT", "")}</b><span>${waitTxt}</span></button>`;
    }
    const st = r.state;
    const up = r.lastPrice >= r.prevPrice;
    const tag =
      st.posDir === 1 ? `<span class="chip-tag tag-buy">IN BUY</span>`
      : st.posDir === -1 ? `<span class="chip-tag tag-sell">IN SELL</span>`
      : st.stTrend === 1 ? `<span class="chip-tag tag-buy">ST UP</span>`
      : `<span class="chip-tag tag-sell">ST DN</span>`;
    let subHtml = `${r.stats.wins}W/${r.stats.losses}L • ${r.stats.netPnl >= 0 ? "+" : ""}$${r.stats.netPnl.toFixed(1)}`;
    if (st.posDir !== 0 && st.openPnl !== null) {
      const rTxt = st.openR !== null ? ` (${st.openR >= 0 ? "+" : ""}${st.openR.toFixed(1)}R)` : "";
      subHtml = `Live: <b class="${st.openPnl >= 0 ? "up" : "down"}">${fmtUsd(st.openPnl)}${rTxt}</b>`;
    }
    const feedSrc = lastData?.[sym]?.source;
    const srcBadge = feedSrc === "XM_MT5" ? ` <small style="color:#38bdf8;font-weight:600;">MT5</small>` : feedSrc === "YAHOO_PREVIEW" ? ` <small style="color:#f59e0b;font-weight:600;">PRE</small>` : "";
    return `
      <button class="coin-chip ${isSel ? "active" : ""}" data-sym="${sym}">
        <div class="chip-top"><b>${sym.replace("USDT", "")}${srcBadge}</b>${tag}</div>
        <div class="chip-px ${up ? "up" : "down"}">$${fmtPx(r.lastPrice)}</div>
        <div class="chip-sub">${subHtml}</div>
      </button>
    `;
  }).join("");

  scannerEl.querySelectorAll(".coin-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeSymbol = btn.dataset.sym;
      if (previewManualPlan && previewManualPlan.symbol !== activeSymbol) previewManualPlan = null;
      config.symbol = activeSymbol;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
      renderActiveCoin(true);
      recomputeAndRender(lastData, null);
    });
  });

  renderManualAdvisorButtons();

  // Signal Feed
  const feedEl = document.getElementById("signalFeed");
  if (!allEvents.length) {
    feedEl.innerHTML = `<div class="empty-feed">Scanning 8 assets for SuperTrend (${config.stPeriod}, ${config.stMult}) signals...</div>`;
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
    for (const sym of SCANNER_SYMBOLS) {
      if (resultsBySym[sym]?.ready) initializedSymSources.set(sym, lastData?.[sym]?.source || "INIT");
    }
    historyInitialized = true;
    renderActiveCoin(true);
  } else {
    if (!updatedSym || updatedSym === activeSymbol) renderActiveCoin(false);
    // If any symbol just loaded for the first time OR switched feed source (e.g. Binance -> XM_MT5),
    // silently mark its historical events as known so old backtest trades NEVER fire on MT5!
    const newlySeededSyms = new Set();
    for (const sym of SCANNER_SYMBOLS) {
      if (!resultsBySym[sym]?.ready) continue;
      const curSrc = lastData?.[sym]?.source || "INIT";
      if (initializedSymSources.get(sym) !== curSrc) {
        initializedSymSources.set(sym, curSrc);
        newlySeededSyms.add(sym);
      }
    }
    const tfSec = config.tf === "5m" ? 300 : config.tf === "15m" ? 900 : config.tf === "4h" ? 14400 : 3600;
    for (const ev of allEvents) {
      if (knownEventIds.has(ev.id)) continue;
      knownEventIds.add(ev.id);
      if (newlySeededSyms.has(ev.symbol)) continue;
      const symCandles = lastData?.[ev.symbol]?.candles;
      const latestBarTime = symCandles?.length ? symCandles[symCandles.length - 1].time : 0;
      const isFreshLiveBar = historyRangeMode === "live" && latestBarTime > 0 && ev.time > 0 && (latestBarTime - ev.time) <= tfSec * 2;
      if (!isFreshLiveBar) continue;

      alerts.notify(`${ev.type} • ${ev.symbol} (${config.tf})`, ev.msg, ev.type);
      showToast(ev);
      sendNtfyAlertForEvent(ev);
      sendTelegramAlertForEvent(ev);
      sendMt5CommandForEvent(ev);
    }
  }

  if (reportModal && reportModal.classList.contains("open")) {
    renderReportModal();
  }

  syncTradesToFile();
}

async function syncTradesToFile() {
  if (tradeSyncInFlight || historyRangeMode !== "live") return;
  const toSync = [];
  for (const sym of SCANNER_SYMBOLS) {
    const r = resultsBySym[sym];
    if (!r || !r.ready) continue;

    for (const t of r.trades || []) {
      const src = t.source || "ST";
      const id = `${t.symbol}-${config.tf}-${config.strategyMode}-${src}-${t.dir}-${t.entryTime}`;
      const sig = `CLOSED|${t.exitTime}|${t.reason}|${Number(t.pnl).toFixed(2)}`;
      if (syncedTradeSigs.get(id) === sig) continue;
      toSync.push({
        id,
        sig,
        payload: {
          id,
          status: "CLOSED",
          symbol: t.symbol,
          tf: config.tf,
          strategyMode: config.strategyMode,
          source: src,
          dir: t.dir,
          entryTime: t.entryTime,
          exitTime: t.exitTime,
          durationMin: t.durationMin ?? 0,
          entry: t.entry,
          exit: t.exit,
          sl: null,
          tp: null,
          qty: t.qty,
          notionalUsd: t.notionalUsd,
          riskUsd: t.riskUsd,
          fee: t.fee,
          pctMove: t.pctMove,
          rMult: t.rMult,
          reason: t.reason,
          pnl: t.pnl,
        },
      });
    }

    const st = r.state;
    if (st.posDir !== 0 && st.activeEntryTime) {
      const dirName = st.posDir === 1 ? "BUY" : "SELL";
      const src = st.activeSource || "ST";
      const id = `${sym}-${config.tf}-${config.strategyMode}-${src}-${dirName}-${st.activeEntryTime}`;
      const slStr = st.activeSL !== null ? Number(st.activeSL).toFixed(5) : "";
      const sig = `OPEN|${slStr}|${st.beHit ? 1 : 0}`;
      if (syncedTradeSigs.get(id) !== sig) {
        toSync.push({
          id,
          sig,
          payload: {
            id,
            status: "OPEN",
            symbol: sym,
            tf: config.tf,
            strategyMode: config.strategyMode,
            source: src,
            dir: dirName,
            entryTime: st.activeEntryTime,
            exitTime: null,
            durationMin: Math.max(0, Math.round((Date.now() / 1000 - st.activeEntryTime) / 60)),
            entry: st.activeEntry,
            exit: st.markPrice ?? r.lastPrice,
            sl: st.displaySL ?? st.activeSL,
            tp: st.activeTP,
            qty: st.activeQty,
            notionalUsd: st.notionalUsd,
            riskUsd: st.activeRiskUsd,
            fee: (st.activeEntry + (st.markPrice ?? r.lastPrice)) * st.activeQty * ((lastData?.[sym]?.source === "XM_MT5" ? 0 : config.feePct) / 200),
            pctMove: st.openPnlPct ?? 0,
            rMult: st.openR ?? 0,
            reason: st.beHit ? "OPEN (BE+)" : "OPEN",
            pnl: st.openPnl ?? 0,
          },
        });
      }
    }
  }

  if (!toSync.length) return;
  tradeSyncInFlight = true;
  try {
    const res = await fetch("./api/trades/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trades: toSync.map((x) => x.payload) }),
    });
    if (res.ok) {
      const json = await res.json();
      for (const item of toSync) syncedTradeSigs.set(item.id, item.sig);
      if (typeof json.totalSaved === "number") {
        totalSavedTradesOnDisk = json.totalSaved;
        const btn = document.getElementById("btnDownloadSavedLog");
        if (btn) btn.textContent = `💾 Saved Log (${totalSavedTradesOnDisk})`;
      }
    }
  } catch (_) {
    // Ignore when opened without local Node server
  } finally {
    tradeSyncInFlight = false;
  }
}

function renderActiveCoin(fit) {
  const r = resultsBySym[activeSymbol];
  const d = lastData[activeSymbol];
  if (!r || !r.ready || !d) return;

  const modeLabel = config.strategyMode === "liquidity" ? "Liquidity Sweep (BSL/SSL)" : config.strategyMode === "both" ? `ST(${config.stPeriod},${config.stMult}) + Liquidity` : `SuperTrend (${config.stPeriod}, ${config.stMult})`;
  document.getElementById("activeCoinTitle").textContent = `${activeSymbol} • ${modeLabel} • ${config.tf}`;
  const priceEl = document.getElementById("livePrice");
  priceEl.textContent = `${activeSymbol.replace("USDT", "")} $${fmtPx(r.lastPrice)}`;
  priceEl.className = `live-price ${r.lastPrice >= r.prevPrice ? "up" : "down"}`;

  candleSeries.setData(d.candles.map((c) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close })));
  stUpSeries.setData(r.series.stUp);
  stDnSeries.setData(r.series.stDn);
  const effCfg = getEffectiveConfigForFeed(activeSymbol, lastData?.[activeSymbol]?.source);
  ema200Series.setData(effCfg.useEma200 ? r.series.ema200 : []);
  candleSeries.setMarkers(r.markers);

  clearPriceLines();
  const st = r.state;
  const curTpMode = config.stTpMode || (Number(config.stTpR) > 0 ? "fixed_r" : "trail");
  if (config.strategyMode === "liquidity" || config.strategyMode === "both" || curTpMode === "liq") {
    if (st.nearestBsl !== null) addPriceLine(st.nearestBsl, "BSL (SELL LIQ)", "#f59e0b", LightweightCharts.LineStyle.Dotted, 1);
    if (st.nearestSsl !== null) addPriceLine(st.nearestSsl, "SSL (BUY LIQ)", "#06b6d4", LightweightCharts.LineStyle.Dotted, 1);
  }
  const shownSL = st.displaySL ?? st.activeSL;
  const shownTP = st.displayTP ?? st.activeTP;
  if (st.posDir !== 0) {
    addPriceLine(st.activeEntry, st.activeSource === "LIQ" ? "LIQ ENTRY" : (st.xmLivePos ? "XM ENTRY" : "ENTRY"), "#94a3b8", LightweightCharts.LineStyle.Dashed, 1);
    addPriceLine(shownSL, st.beHit ? "BE+ / TRAIL SL" : (st.activeSource === "LIQ" ? "LIQ SL" : "ST SL"), st.beHit ? "#06b6d4" : "#ef4444", LightweightCharts.LineStyle.Solid, 2);
    if (shownTP !== null && shownTP > 0) {
      const tpLbl = st.activeSource === "LIQ"
        ? `LIQ TP (${config.liqTpR}R)`
        : st.activeTpLabel
          ? `${st.activeTpLabel} (${st.activeTpR || config.stTpR}R)`
          : (Number(config.stTpR) > 0 ? `TARGET TP (${config.stTpR}R)` : "XM TP");
      addPriceLine(shownTP, tpLbl, "#22c55e", LightweightCharts.LineStyle.Dashed, 2);
    }
  } else if (previewManualPlan && previewManualPlan.symbol === activeSymbol) {
    // Draw live suggested Manual Entry / Safe SL / Target TP lines when user clicks a Best Manual button
    const liveP = previewManualPlan.dir === "BUY" ? st.manualPlans?.buy : st.manualPlans?.sell;
    const mp = liveP || previewManualPlan;
    if (mp.entry > 0) {
      addPriceLine(mp.entry, `MANUAL ${mp.dir} ENTRY`, "#38bdf8", LightweightCharts.LineStyle.Dashed, 1);
    }
    if (mp.sl > 0) {
      addPriceLine(mp.sl, `MANUAL SAFE SL`, "#ef4444", LightweightCharts.LineStyle.Solid, 2);
    }
    if (mp.tp > 0) {
      addPriceLine(mp.tp, `MANUAL TP (${mp.tpTag || "2R"})`, "#22c55e", LightweightCharts.LineStyle.Dashed, 2);
    }
  }

  // Position Badge & Top Strip Current Trade Profit
  const posBadge = document.getElementById("posBadge");
  const ctStatusBadge = document.getElementById("ctStatusBadge");
  const srcPrefix = st.activeSource === "LIQ" ? "LIQ " : (st.activeSource === "XM" ? "XM " : "");
  const xmTag = st.xmLivePos ? " • XM" : "";
  const badgeText =
    st.posDir === 1 ? (st.beHit ? `${srcPrefix}BUY (BE+)${xmTag}` : `IN ${srcPrefix}BUY${xmTag}`)
    : st.posDir === -1 ? (st.beHit ? `${srcPrefix}SELL (BE+)${xmTag}` : `IN ${srcPrefix}SELL${xmTag}`)
    : `${activeSymbol.replace("USDT", "")} FLAT`;
  const badgeCls = st.posDir === 1 ? "badge badge-buy" : st.posDir === -1 ? "badge badge-sell" : "badge badge-flat";
  posBadge.textContent = badgeText;
  posBadge.className = badgeCls;
  ctStatusBadge.textContent = badgeText;
  ctStatusBadge.className = badgeCls;

  document.getElementById("posEntry").textContent = st.posDir !== 0 ? `$${fmtPx(st.activeEntry)}` : "-";
  document.getElementById("posSL").textContent = st.posDir !== 0 ? `$${fmtPx(shownSL)}` : "-";
  const posLockedEl = document.getElementById("posLocked");
  const livePnlEl = document.getElementById("posLivePnl");
  const tradeCard = document.getElementById("currentTradeCard");
  const ctActiveBody = document.getElementById("ctActiveBody");
  const ctEmptyBody = document.getElementById("ctEmptyBody");

  if (st.posDir !== 0 && st.openPnl !== null) {
    const isProfit = st.openPnl >= 0;
    const pnlText = fmtUsd(st.openPnl);
    const rText = `${st.openR >= 0 ? "+" : ""}${st.openR.toFixed(2)}R`;
    const pctText = `${st.openPnlPct >= 0 ? "+" : ""}${st.openPnlPct.toFixed(2)}%`;

    livePnlEl.textContent = `${pnlText} (${rText})`;
    livePnlEl.className = `stat-val ${isProfit ? "up" : "down"}`;

    if (st.lockedPnl !== null) {
      posLockedEl.textContent = fmtUsd(st.lockedPnl);
      posLockedEl.className = st.lockedPnl >= 0 ? "up" : "down";
    } else {
      posLockedEl.textContent = "-";
      posLockedEl.className = "";
    }

    // Sidebar Current Trade Profit Card
    tradeCard.className = `card card-trade ${isProfit ? "trade-profit" : "trade-loss"}`;
    ctActiveBody.style.display = "block";
    ctEmptyBody.style.display = "none";

    const ctPnlUsd = document.getElementById("ctPnlUsd");
    ctPnlUsd.textContent = pnlText;
    ctPnlUsd.className = `trade-pnl-val ${isProfit ? "up" : "down"}`;

    const ctPnlR = document.getElementById("ctPnlR");
    ctPnlR.textContent = rText;
    ctPnlR.className = `pill ${isProfit ? "pill-ok" : "pill-loss"}`;

    const ctPnlPct = document.getElementById("ctPnlPct");
    ctPnlPct.textContent = pctText;
    ctPnlPct.className = `pill ${isProfit ? "pill-ok" : "pill-loss"}`;

    const isXmFeed = d.source === "XM_MT5" || Boolean(st.xmLivePos);
    const entryLbl = document.getElementById("ctEntryLbl");
    const currLbl = document.getElementById("ctCurrentLbl");
    if (entryLbl) entryLbl.textContent = isXmFeed ? `Entry Price (${st.posDir === 1 ? "Ask" : "Bid"})` : "Entry Price";
    if (currLbl) currLbl.textContent = isXmFeed ? `Current Price (${st.posDir === 1 ? "Bid" : "Ask"})` : "Current Price";

    document.getElementById("ctEntry").textContent = `$${fmtPx(st.activeEntry)}`;
    const ctCurr = document.getElementById("ctCurrent");
    ctCurr.textContent = `$${fmtPx(st.markPrice ?? r.lastPrice)}`;
    ctCurr.className = isProfit ? "up" : "down";
    document.getElementById("ctSL").textContent = shownSL ? `$${fmtPx(shownSL)}` : "-";
    const ctTpEl = document.getElementById("ctTP");
    if (ctTpEl) {
      if (shownTP && shownTP > 0) {
        const rSuffix = st.activeTpR > 0 ? ` (${st.activeTpR}R)` : "";
        ctTpEl.textContent = `$${fmtPx(shownTP)}${rSuffix}`;
        ctTpEl.className = "up";
      } else if (curTpMode === "climax") {
        ctTpEl.textContent = "⚡ Climax Watch";
        ctTpEl.className = "txt-aqua";
      } else if (curTpMode === "liq") {
        ctTpEl.textContent = "Open Sky (Trail)";
        ctTpEl.className = "txt-aqua";
      } else {
        ctTpEl.textContent = "Trail Only";
        ctTpEl.className = "";
      }
    }

    const ctLocked = document.getElementById("ctLocked");
    if (st.lockedPnl !== null) {
      ctLocked.textContent = fmtUsd(st.lockedPnl);
      ctLocked.className = st.lockedPnl >= 0 ? "up" : "down";
    } else {
      ctLocked.textContent = "-";
      ctLocked.className = "";
    }

    const baseCoin = activeSymbol.replace(/USDT$/i, "");
    const lotDisp = st.activeLots !== undefined ? fmtQty(st.activeLots) : fmtQty(st.activeQty);
    document.getElementById("ctSize").textContent = `${lotDisp} XM lot • ${fmtQty(st.activeQty)} ${baseCoin} ($${st.notionalUsd.toFixed(0)})`;
    document.getElementById("ctOpened").textContent = st.activeEntryTime ? `${fmtDateTime(st.activeEntryTime)} (${fmtDuration(st.activeEntryTime)})` : "-";
    const cardManRow = document.getElementById("cardManualStRow");
    if (cardManRow) {
      cardManRow.style.display = st.xmLivePos && st.xmIsManual ? "flex" : "none";
    }
  } else {
    const cardManRow = document.getElementById("cardManualStRow");
    if (cardManRow) cardManRow.style.display = "none";
    livePnlEl.textContent = "$0.00";
    livePnlEl.className = "stat-val";
    posLockedEl.textContent = "-";
    posLockedEl.className = "";

    tradeCard.className = "card card-trade";
    ctActiveBody.style.display = "none";
    ctEmptyBody.style.display = "block";
    document.getElementById("ctEmptySym").textContent = activeSymbol;
  }

  // Selected Coin Confirmation Checklists (HL Open Pro style)
  const renderChecklist = (elId, items) => {
    const el = document.getElementById(elId);
    if (!el) return;
    el.innerHTML = (items || [])
      .map((item) => `<span class="pill ${item.ok ? "pill-ok" : "pill-no"}">${item.ok ? "✓" : "✕"} ${item.label}</span>`)
      .join("");
  };
  if (st.checks) {
    const { buy, sell, buyScore, sellScore, total } = st.checks;
    const strengthTag = (score) => {
      const pct = total > 0 ? score / total : 0;
      return pct >= 0.75 ? "STRONG" : pct >= 0.5 ? "MEDIUM" : "WEAK";
    };
    const buyStateTxt = st.posDir === 1 ? "IN BUY" : strengthTag(buyScore);
    const sellStateTxt = st.posDir === -1 ? "IN SELL" : strengthTag(sellScore);
    const buyStatusEl = document.getElementById("buyConfStatus");
    const sellStatusEl = document.getElementById("sellConfStatus");
    if (buyStatusEl) {
      buyStatusEl.textContent = `${buyStateTxt} • ${buyScore}/${total}`;
      buyStatusEl.className = `card-status ${total > 0 && buyScore / total >= 0.75 ? "up" : ""}`;
    }
    if (sellStatusEl) {
      sellStatusEl.textContent = `${sellStateTxt} • ${sellScore}/${total}`;
      sellStatusEl.className = `card-status ${total > 0 && sellScore / total >= 0.75 ? "down" : ""}`;
    }
    renderChecklist("buyChecklist", buy);
    renderChecklist("sellChecklist", sell);
  }

  // Selected Coin SuperTrend Info Card
  document.getElementById("coinStDir").textContent = st.stTrend === 1 ? "UPTREND (GREEN)" : "DOWNTREND (RED)";
  document.getElementById("coinStDir").className = st.stTrend === 1 ? "up" : "down";
  document.getElementById("coinStLine").textContent = `$${fmtPx(st.stLine)}`;
  document.getElementById("coinEma200").textContent = `${st.emaBias} ($${fmtPx(st.ema200)})`;
  document.getElementById("coinEma200").className = st.emaBias === "BULL" ? "up" : "down";
  document.getElementById("coinHtfSt").textContent = config.useHtfSt ? `${st.htfBias} (${config.htfTf})` : "OFF";
  const bslEl = document.getElementById("coinBsl");
  const sslEl = document.getElementById("coinSsl");
  if (st.nearestBsl !== null) {
    const dist = ((st.nearestBsl - r.lastPrice) / r.lastPrice) * 100;
    bslEl.textContent = `$${fmtPx(st.nearestBsl)} (+${dist.toFixed(2)}%)`;
    bslEl.className = "txt-orange";
  } else {
    bslEl.textContent = "-";
    bslEl.className = "";
  }
  if (st.nearestSsl !== null) {
    const dist = ((r.lastPrice - st.nearestSsl) / r.lastPrice) * 100;
    sslEl.textContent = `$${fmtPx(st.nearestSsl)} (-${dist.toFixed(2)}%)`;
    sslEl.className = "txt-aqua";
  } else {
    sslEl.textContent = "-";
    sslEl.className = "";
  }
  const lotTxt =
    config.sizingMode === "risk"
      ? `Auto Risk: $${config.maxLossUsd} • `
      : config.sizingMode === "lots"
        ? `XM Lot: ${config.coinLots[activeSymbol] ?? 0} • `
        : `Size: $${config.positionSizeUsd} • `;
  const skipTxt = r.stats.skippedSignals > 0 ? ` • Skip: ${r.stats.skippedSignals}` : "";
  document.getElementById("coinStats").textContent = `${lotTxt}${r.stats.wins}W / ${r.stats.losses}L • WR ${r.stats.winRate.toFixed(1)}% • PF ${r.stats.profitFactor.toFixed(2)} • ${r.stats.netPnl >= 0 ? "+" : ""}$${r.stats.netPnl.toFixed(2)}${skipTxt}`;

  if (fit) chart.timeScale().fitContent();
}

function renderManualAdvisorButtons() {
  const buyBtn = document.getElementById("btnBestManualBuy");
  const sellBtn = document.getElementById("btnBestManualSell");
  if (!buyBtn || !sellBtn) return;

  const buyCands = [];
  const sellCands = [];
  for (const sym of SCANNER_SYMBOLS) {
    const mp = resultsBySym[sym]?.state?.manualPlans;
    if (!mp) continue;
    if (mp.buy) buyCands.push(mp.buy);
    if (mp.sell) sellCands.push(mp.sell);
  }
  if (!buyCands.length && !sellCands.length) return;

  const rankFn = (a, b) => {
    const vRank = (v) => (v === "STRONG" ? 2 : v === "GOOD" ? 1 : 0);
    if (vRank(b.verdict) !== vRank(a.verdict)) return vRank(b.verdict) - vRank(a.verdict);
    return b.score - a.score;
  };
  buyCands.sort(rankFn);
  sellCands.sort(rankFn);

  const topBuy = buyCands[0] || null;
  const topSell = sellCands[0] || null;
  bestManualBuyPlan = topBuy;
  bestManualSellPlan = topSell;

  const buyValid = topBuy && topBuy.verdict !== "WAIT";
  const sellValid = topSell && topSell.verdict !== "WAIT";
  let winnerDir = "NONE";
  if (buyValid && (!sellValid || topBuy.score >= topSell.score)) winnerDir = "BUY";
  else if (sellValid) winnerDir = "SELL";

  const applyBtnUi = (btn, plan, dir, badgeId, mainId, reasonsId, planId) => {
    if (!plan) return;
    const isWinner = winnerDir === dir;
    const isGood = plan.verdict !== "WAIT";
    btn.classList.toggle("is-winner", isWinner);
    btn.classList.toggle("is-good", isGood && !isWinner);
    btn.classList.toggle("is-wait", !isGood);

    const badgeEl = document.getElementById(badgeId);
    const mainEl = document.getElementById(mainId);
    const reasonsEl = document.getElementById(reasonsId);
    const planEl = document.getElementById(planId);

    const coinShort = plan.symbol.replace("USDT", "");
    if (badgeEl) {
      if (isWinner) {
        badgeEl.textContent = `★ BEST NOW: ${dir} • ${plan.score}%`;
      } else if (isGood) {
        badgeEl.textContent = `✅ READY • ${plan.score}%`;
      } else {
        const warn = !plan.spreadOk ? "SPREAD WIDE" : !plan.riskOk ? "RISK HIGH" : (plan.adx !== null && plan.adx < 18 ? "CHOP / WAIT" : "WAIT");
        badgeEl.textContent = `⚠️ ${warn} • ${plan.score}%`;
      }
    }
    if (mainEl) {
      mainEl.textContent = `${coinShort} @ $${fmtPx(plan.entry)}`;
    }
    if (reasonsEl) {
      reasonsEl.textContent = plan.reasons.length
        ? plan.reasons.join(" • ")
        : (plan.adx !== null ? `ADX ${plan.adx.toFixed(0)} (No Trend)` : "Low Confirmation");
    }
    if (planEl) {
      const lotStr = plan.lots > 0 ? `${Number(plan.lots.toFixed(2))}L` : "MinLot>Risk";
      const riskStr = plan.riskUsd !== null ? ` ($${plan.riskUsd.toFixed(1)})` : "";
      const slStr = plan.sl > 0 ? `$${fmtPx(plan.sl)}` : "-";
      const tpStr = plan.tp > 0 ? `$${fmtPx(plan.tp)} (${plan.tpTag})` : "-";
      planEl.textContent = `Lot: ${lotStr}${riskStr} | SL: ${slStr} | TP: ${tpStr}`;
    }
  };

  applyBtnUi(buyBtn, topBuy, "BUY", "bestBuyBadge", "bestBuyMain", "bestBuyReasons", "bestBuyPlan");
  applyBtnUi(sellBtn, topSell, "SELL", "bestSellBadge", "bestSellMain", "bestSellReasons", "bestSellPlan");
}

function handleManualAdvisorClick(dir) {
  const plan = dir === "BUY" ? bestManualBuyPlan : bestManualSellPlan;
  if (!plan) return;
  activeSymbol = plan.symbol;
  config.symbol = activeSymbol;
  previewManualPlan = plan;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  renderActiveCoin(true);
  recomputeAndRender(lastData, null);

  const coinXm = plan.symbol.replace("USDT", "USD");
  const lotStr = plan.lots > 0 ? Number(plan.lots.toFixed(2)) : 0.01;
  const summary = `${coinXm} ${plan.dir} @ ${fmtPx(plan.entry)} | Lot: ${lotStr} | SL: ${fmtPx(plan.sl)} | TP: ${fmtPx(plan.tp)} (${plan.tpTag})`;
  try { navigator.clipboard?.writeText(summary); } catch (_) {}

  const warnPrefix = plan.verdict === "WAIT" ? "⚠️ [WAIT / LOW SCORE] " : `★ [BEST MANUAL ${plan.dir} • ${plan.score}%] `;
  showToast({
    type: plan.verdict === "WAIT" ? "SL_ADJ" : plan.dir,
    symbol: plan.symbol,
    time: Math.floor(Date.now() / 1000),
    msg: `${warnPrefix}${summary} (Chart lines shown & copied!)`,
  });
}

document.getElementById("btnBestManualBuy")?.addEventListener("click", () => handleManualAdvisorClick("BUY"));
document.getElementById("btnBestManualSell")?.addEventListener("click", () => handleManualAdvisorClick("SELL"));

// ============================================================================
// Feed & Controls (Live Real-Time + Oct 1 / Nov 1 / Dec 1 Historical Backtest)
// ============================================================================
async function startFeed() {
  if (feed) {
    feed.stop();
    feed = null;
  }
  const myToken = ++histLoadToken;
  historyInitialized = false;
  knownEventIds.clear();
  initializedSymSources.clear();
  resultsBySym = {};

  const setWs = (state, detail) => {
    const dot = document.getElementById("wsDot");
    const txt = document.getElementById("wsText");
    if (dot) dot.className = `dot ${state === "LIVE" ? "dot-live" : state === "ERROR" ? "dot-err" : "dot-wait"}`;
    if (txt) txt.textContent = detail;
  };

  if (historyRangeMode !== "live") {
    const startSec = getRangeStartUnixSec(historyRangeMode);
    const labelMap = { oct1: "Oct 1", nov1: "Nov 1", dec1: "Dec 1" };
    const startLbl = labelMap[historyRangeMode] || "Oct 1";
    try {
      const histData = await loadHistoricalPortfolio({
        symbols: SCANNER_SYMBOLS,
        tf: config.tf,
        htfTf: config.htfTf,
        startSec,
        onStatus: (st, msg) => {
          if (myToken === histLoadToken) setWs(st, msg);
        },
      });
      if (myToken !== histLoadToken) return;
      const sampleBars = histData[activeSymbol]?.candles?.length || histData[SCANNER_SYMBOLS[0]]?.candles?.length || 0;
      setWs("LIVE", `📅 BACKTEST: ${startLbl} → Now • ${sampleBars.toLocaleString()} (${config.tf}) bars/coin • XM Spread Applied`);
      recomputeAndRender(histData, null);
    } catch (err) {
      if (myToken !== histLoadToken) return;
      setWs("ERROR", `Backtest load failed: ${err.message}`);
    }
    return;
  }

  feed = new MultiCoinBinanceFeed({
    symbols: SCANNER_SYMBOLS,
    tf: config.tf,
    htfTf: config.htfTf,
    refreshSec,
    onStatus: setWs,
    onUpdate: (data, sym) => {
      if (historyRangeMode === "live") recomputeAndRender(data, sym);
    },
  });
  feed.start();
}

const tfSel = document.getElementById("tfSelect");
const modeSel = document.getElementById("strategyModeSelect");
const filterSel = document.getElementById("filterPresetSelect");
const tpPresetSel = document.getElementById("tpPresetSelect");
const rangeModeSel = document.getElementById("rangeModeSelect");
const refreshSel = document.getElementById("refreshSelect");
tfSel.value = config.tf;
modeSel.value = config.strategyMode || "supertrend";
filterSel.value = config.useEma200 && config.useHtfSt ? "both" : config.useHtfSt ? "htf" : config.useEma200 ? "ema200" : "pure";
refreshSel.value = String(refreshSec);

function syncRangeSelectStyle() {
  if (!rangeModeSel) return;
  const isBt = historyRangeMode !== "live";
  rangeModeSel.style.borderColor = isBt ? "#facc15" : "";
  rangeModeSel.style.color = isBt ? "#fef08a" : "";
}
rangeModeSel?.addEventListener("change", () => {
  historyRangeMode = rangeModeSel.value || "live";
  syncRangeSelectStyle();
  startFeed();
});

function syncTpPresetSelect() {
  if (!tpPresetSel) return;
  const v = Number(config.stTpR) || 0;
  const m = config.stTpMode || (v > 0 ? "fixed_r" : "trail");
  const customOpt = tpPresetSel.querySelector('option[value="custom"]');
  if (m === "trail" || (m === "fixed_r" && !(v > 0))) {
    if (customOpt) customOpt.style.display = "none";
    tpPresetSel.value = "trail";
  } else if (m === "liq" || m === "climax") {
    if (customOpt) customOpt.style.display = "none";
    tpPresetSel.value = m;
  } else {
    const presets = ["1.5", "2", "2.5", "3"];
    const strV = String(v);
    if (presets.includes(strV)) {
      if (customOpt) customOpt.style.display = "none";
      tpPresetSel.value = strV;
    } else {
      if (customOpt) {
        customOpt.style.display = "";
        customOpt.textContent = `🎯 Fixed TP: ${v}R + Trail SL`;
      }
      tpPresetSel.value = "custom";
    }
  }
}
syncTpPresetSelect();

tpPresetSel?.addEventListener("change", () => {
  const val = tpPresetSel.value;
  if (val === "custom") return;
  if (val === "trail") {
    config.stTpMode = "trail";
    config.stTpR = 0;
  } else if (val === "liq" || val === "climax") {
    config.stTpMode = val;
  } else {
    config.stTpMode = "fixed_r";
    config.stTpR = Math.max(0, parseFloat(val) || 2.0);
  }
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  syncTpPresetSelect();
  recomputeAndRender(lastData, null);
});

modeSel.addEventListener("change", () => {
  config.strategyMode = modeSel.value;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  recomputeAndRender(lastData, null);
});

tfSel.addEventListener("change", () => {
  config.tf = tfSel.value;
  config.htfTf = config.tf === "5m" ? "15m" : config.tf === "15m" ? "1h" : "4h";
  // Auto-select verified multi-month optimal setup per timeframe
  if (config.tf === "5m") {
    config.strategyMode = "both";
    config.useEma200 = true;
    config.useHtfSt = true;
    config.useVolConfirm = true;
    config.useSessionFilter = true;
    config.stTpMode = "liq";
    config.liqTpR = 2.5;
    config.useStreakGuard = true;
    modeSel.value = "both";
    filterSel.value = "both";
    syncTpPresetSelect();
  } else if (config.tf === "15m") {
    config.useEma200 = true;
    config.useHtfSt = true;
    filterSel.value = "both";
  } else {
    config.useEma200 = true;
    config.useHtfSt = false;
    filterSel.value = "ema200";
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
document.getElementById("btnRefreshNow").addEventListener("click", () => {
  if (historyRangeMode !== "live") startFeed();
  else if (feed) feed.refreshNow();
});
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
const cfgSizingModeEl = document.getElementById("cfg_sizingMode");
const cfgUsdRowEl = document.getElementById("cfg_usdRow");
const cfgLotsSecEl = document.getElementById("cfg_lotsSection");
const syncSizingUi = () => {
  const mode = cfgSizingModeEl.value;
  cfgLotsSecEl.style.display = mode === "lots" ? "block" : "none";
  cfgUsdRowEl.style.display = mode === "usd" ? "flex" : "none";
};
cfgSizingModeEl.addEventListener("change", syncSizingUi);

document.getElementById("btnMt5Status")?.addEventListener("click", () => {
  document.getElementById("btnSettings").click();
  setTimeout(() => document.getElementById("cfg_mt5Section")?.scrollIntoView({ behavior: "smooth" }), 80);
});

async function triggerManualStSl(tf = "15m", targetSymbol = "ALL", triggerBtn = null) {
  const origText = triggerBtn ? triggerBtn.textContent : "";
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = `⏳ ${tf} ST SL...`;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch("./api/mt5/manual-st-sl", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tf,
        symbol: targetSymbol,
        stPeriod: config.stPeriod || 10,
        stMult: config.stMult || 3.0,
      }),
    });
    const json = await res.json();
    if (!res.ok || !json.ok) {
      showToast({
        type: "SELL",
        symbol: targetSymbol,
        time: nowSec,
        msg: json.error || `Could not send ${tf} SuperTrend SL command to MT5.`,
      });
      return;
    }

    // Poll up to ~5s for EA execution ACK so user sees instant confirmation
    let ackLog = null;
    for (let attempt = 0; attempt < 7; attempt++) {
      await new Promise((r) => setTimeout(r, 750));
      const stRes = await fetch("./api/mt5/status", { cache: "no-store" });
      if (!stRes.ok) continue;
      const stJson = await stRes.json();
      ackLog = (stJson.logs || []).find((l) => l.id === json.id);
      if (ackLog) break;
    }
    await pollMt5Status();
    if (ackLog) {
      const toastType = ackLog.status === "OK" ? "BUY" : ackLog.status === "ERROR" || ackLog.status === "BLOCKED" ? "SELL" : "TP1";
      showToast({
        type: toastType,
        symbol: ackLog.symbol || targetSymbol,
        time: Math.floor(Date.now() / 1000),
        msg: `[${tf} ST SL • ${ackLog.status}] ${ackLog.msg}`,
      });
    } else {
      showToast({
        type: "TP1",
        symbol: targetSymbol,
        time: Math.floor(Date.now() / 1000),
        msg: `Command queued to MT5 EA (reload updated EA in MT5 if no response).`,
      });
    }
  } catch (_) {
    showToast({
      type: "SELL",
      symbol: targetSymbol,
      time: nowSec,
      msg: "Server unreachable. Run start_signal_app_v2.bat",
    });
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origText;
    }
  }
}

document.getElementById("btnManualSt5Sl")?.addEventListener("click", (e) => {
  triggerManualStSl("5m", "ALL", e.currentTarget);
});
document.getElementById("btnManualSt15Sl")?.addEventListener("click", (e) => {
  triggerManualStSl("15m", "ALL", e.currentTarget);
});
document.getElementById("btnCardManualSt5Sl")?.addEventListener("click", (e) => {
  triggerManualStSl("5m", activeSymbol, e.currentTarget);
});
document.getElementById("btnCardManualSt15Sl")?.addEventListener("click", (e) => {
  triggerManualStSl("15m", activeSymbol, e.currentTarget);
});

syncManualAutoSlUi();
document.getElementById("manualAutoSlSelect")?.addEventListener("change", async (e) => {
  const mode = e.currentTarget.value;
  mt5Config.manualAutoSl = mode;
  mt5Config.manualStPeriod = config.stPeriod || 10;
  mt5Config.manualStMult = config.stMult || 3.0;
  localStorage.setItem(MT5_STORAGE_KEY, JSON.stringify(mt5Config));
  syncManualAutoSlUi();
  try {
    const res = await fetch("./api/mt5/manual-auto-sl", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode,
        stPeriod: config.stPeriod || 10,
        stMult: config.stMult || 3.0,
      }),
    });
    const json = await res.json();
    if (mode === "off") {
      showToast({
        type: "TP1",
        symbol: "XM MANUAL",
        time: Math.floor(Date.now() / 1000),
        msg: "Auto Manual SuperTrend SL turned OFF.",
      });
    } else {
      showToast({
        type: "BUY",
        symbol: "XM MANUAL",
        time: Math.floor(Date.now() / 1000),
        msg: `Auto Manual SL ON (${mode} SuperTrend) — manual trades will auto-set & trail SL along ${mode} ST!`,
      });
      if (json.id) {
        for (let attempt = 0; attempt < 6; attempt++) {
          await new Promise((r) => setTimeout(r, 750));
          const stRes = await fetch("./api/mt5/status", { cache: "no-store" });
          if (!stRes.ok) continue;
          const stJson = await stRes.json();
          const ackLog = (stJson.logs || []).find((l) => l.id === json.id);
          if (ackLog) {
            await pollMt5Status();
            if (ackLog.status === "OK") {
              showToast({
                type: "BUY",
                symbol: ackLog.symbol || "ALL",
                time: Math.floor(Date.now() / 1000),
                msg: `[${mode} Auto SL • ${ackLog.status}] ${ackLog.msg}`,
              });
            }
            break;
          }
        }
      }
    }
  } catch (_) {}
});

document.getElementById("btnSettings").addEventListener("click", () => {
  document.getElementById("cfg_stPeriod").value = config.stPeriod;
  document.getElementById("cfg_stMult").value = config.stMult;
  document.getElementById("cfg_emaLen").value = config.emaLen;
  cfgSizingModeEl.value = config.sizingMode || "risk";
  document.getElementById("cfg_positionSizeUsd").value = config.positionSizeUsd;
  document.getElementById("cfg_maxLossUsd").value = config.maxLossUsd;
  const curMode = config.stTpMode || (Number(config.stTpR) > 0 ? "fixed_r" : "trail");
  document.getElementById("cfg_stTpMode").value = curMode;
  document.getElementById("cfg_stTpR").value = config.stTpR || 2.0;
  document.getElementById("cfg_liqTpMinR").value = config.liqTpMinR ?? 1.25;
  document.getElementById("cfg_beTriggerR").value = config.beTriggerR;
  document.getElementById("cfg_beLockR").value = config.beLockR;
  document.getElementById("cfg_useEma200").checked = Boolean(config.useEma200);
  document.getElementById("cfg_useHtfSt").checked = Boolean(config.useHtfSt);
  document.getElementById("cfg_useVolConfirm").checked = Boolean(config.useVolConfirm);
  document.getElementById("cfg_volMult").value = config.volMult ?? 1.5;
  document.getElementById("cfg_useSessionFilter").checked = Boolean(config.useSessionFilter);
  document.getElementById("cfg_sessionStartUtc").value = config.sessionStartUtc ?? 12;
  document.getElementById("cfg_sessionEndUtc").value = config.sessionEndUtc ?? 24;
  document.getElementById("cfg_useAdxFilter").checked = Boolean(config.useAdxFilter);
  document.getElementById("cfg_adxMin").value = config.adxMin ?? 20;
  const sgEl = document.getElementById("cfg_useStreakGuard");
  if (sgEl) sgEl.checked = config.useStreakGuard !== false;
  document.getElementById("cfg_useBe").checked = Boolean(config.useBe);
  document.getElementById("cfg_useXmSpreadGuard").checked = config.useXmSpreadGuard !== false;
  document.getElementById("cfg_maxSpreadPctOfSl").value = config.maxSpreadPctOfSl ?? 20;
  document.getElementById("cfg_liqPivotLen").value = config.liqPivotLen ?? 5;
  document.getElementById("cfg_liqMinWickPct").value = Math.round((config.liqMinWickRatio ?? 0.35) * 100);
  document.getElementById("cfg_liqSlBufferPct").value = config.liqSlBufferPct ?? 0.1;
  document.getElementById("cfg_liqTpR").value = config.liqTpR ?? 2.0;
  for (const sym of SCANNER_SYMBOLS) {
    const inp = document.getElementById(`cfg_lot_${sym}`);
    if (inp) inp.value = config.coinLots?.[sym] ?? DEFAULT_COIN_LOTS[sym];
  }
  document.getElementById("cfg_ntfyEnabled").checked = Boolean(ntfyConfig.enabled);
  document.getElementById("cfg_mt5Enabled").checked = Boolean(mt5Config.enabled);
  document.getElementById("cfg_mt5Risk").value = mt5Config.maxRiskUsd ?? config.maxLossUsd ?? 6.0;
  document.getElementById("cfg_mt5MaxSpread").value = mt5Config.maxSpreadPctOfSl ?? 20;
  document.getElementById("cfg_mt5Entry").checked = mt5Config.tradeEntry !== false;
  document.getElementById("cfg_mt5Be").checked = mt5Config.tradeBe !== false;
  document.getElementById("cfg_mt5Trail").checked = mt5Config.tradeTrail !== false;
  document.getElementById("cfg_mt5Close").checked = mt5Config.tradeClose !== false;
  document.getElementById("cfg_mt5PerCoin").checked = mt5Config.perCoinPresets !== false;
  pollMt5Status();
  document.getElementById("cfg_ntfyEntry").checked = ntfyConfig.notifyEntry !== false;
  document.getElementById("cfg_ntfyBe").checked = ntfyConfig.notifyBe !== false;
  document.getElementById("cfg_ntfyTrail").checked = ntfyConfig.notifyTrail !== false;
  document.getElementById("cfg_ntfyClose").checked = ntfyConfig.notifyClose !== false;
  document.getElementById("cfg_ntfyTopic").value = ntfyConfig.topic || "";
  const ntfyStatus = document.getElementById("ntfyTestStatus");
  if (ntfyStatus) { ntfyStatus.textContent = ""; ntfyStatus.className = "tg-test-status"; }

  document.getElementById("cfg_tgEnabled").checked = Boolean(tgConfig.enabled);
  document.getElementById("cfg_tgEntry").checked = tgConfig.notifyEntry !== false;
  document.getElementById("cfg_tgBe").checked = tgConfig.notifyBe !== false;
  document.getElementById("cfg_tgTrail").checked = tgConfig.notifyTrail !== false;
  document.getElementById("cfg_tgClose").checked = tgConfig.notifyClose !== false;
  document.getElementById("cfg_tgToken").value = tgConfig.botToken || "";
  document.getElementById("cfg_tgChatId").value = tgConfig.chatId || "";
  const tgStatus = document.getElementById("tgTestStatus");
  if (tgStatus) { tgStatus.textContent = ""; tgStatus.className = "tg-test-status"; }
  syncSizingUi();
  modal.classList.add("open");
});

document.getElementById("btnTestNtfy").addEventListener("click", async () => {
  const statusEl = document.getElementById("ntfyTestStatus");
  const topic = document.getElementById("cfg_ntfyTopic").value.trim().replace(/[^a-zA-Z0-9_-]/g, "");
  document.getElementById("cfg_ntfyTopic").value = topic;
  if (!topic) {
    statusEl.textContent = "Enter a Secret Topic name first (e.g. xm-signals-mysecret99).";
    statusEl.className = "tg-test-status down";
    return;
  }
  statusEl.textContent = "Sending test push...";
  statusEl.className = "tg-test-status";
  try {
    const res = await fetch("./api/ntfy/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic }),
    });
    const rawText = await res.text();
    let json = {};
    try { json = JSON.parse(rawText); } catch (_) {}
    if (res.ok && json.ok) {
      statusEl.textContent = `✅ Push sent to "${topic}"! Check your ntfy phone app.`;
      statusEl.className = "tg-test-status up";
    } else {
      statusEl.textContent = `❌ ${json.error || rawText || "Failed to send"}`;
      statusEl.className = "tg-test-status down";
    }
  } catch (err) {
    statusEl.textContent = "❌ Server unreachable. Run start_signal_app_v2.bat";
    statusEl.className = "tg-test-status down";
  }
});

document.getElementById("btnTestTelegram").addEventListener("click", async () => {
  const statusEl = document.getElementById("tgTestStatus");
  const botToken = document.getElementById("cfg_tgToken").value.trim();
  const chatId = document.getElementById("cfg_tgChatId").value.trim();
  if (!botToken || !chatId) {
    statusEl.textContent = "Enter Bot Token & Chat ID first.";
    statusEl.className = "tg-test-status down";
    return;
  }
  statusEl.textContent = "Sending test message...";
  statusEl.className = "tg-test-status";
  try {
    const res = await fetch("./api/telegram/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botToken, chatId }),
    });
    const rawText = await res.text();
    let json = {};
    try { json = JSON.parse(rawText); } catch (_) {}
    if (res.ok && json.ok) {
      statusEl.textContent = "✅ Test message sent! Check Telegram.";
      statusEl.className = "tg-test-status up";
    } else if (res.status === 404) {
      statusEl.textContent = "❌ Old server on port 3051. Restart start_signal_app_v2.bat";
      statusEl.className = "tg-test-status down";
    } else {
      statusEl.textContent = `❌ ${json.error || rawText || "Failed to send"}`;
      statusEl.className = "tg-test-status down";
    }
  } catch (err) {
    statusEl.textContent = "❌ Server unreachable. Run start_signal_app_v2.bat";
    statusEl.className = "tg-test-status down";
  }
});
document.getElementById("btnCloseModal").addEventListener("click", () => modal.classList.remove("open"));
modal.addEventListener("click", (e) => { if (e.target === modal) modal.classList.remove("open"); });

document.getElementById("btnSaveSettings").addEventListener("click", () => {
  config.stPeriod = parseInt(document.getElementById("cfg_stPeriod").value, 10) || 10;
  config.stMult = parseFloat(document.getElementById("cfg_stMult").value) || 3.0;
  config.emaLen = parseInt(document.getElementById("cfg_emaLen").value, 10) || 200;
  config.sizingMode = cfgSizingModeEl.value || "risk";
  config.positionSizeUsd = parseFloat(document.getElementById("cfg_positionSizeUsd").value) || 200;
  config.maxLossUsd = parseFloat(document.getElementById("cfg_maxLossUsd").value) || 6.0;
  const selTpMode = document.getElementById("cfg_stTpMode").value || "trail";
  const rawStTpR = parseFloat(document.getElementById("cfg_stTpR").value);
  const rawLiqMinR = parseFloat(document.getElementById("cfg_liqTpMinR").value);
  config.stTpMode = selTpMode;
  config.stTpR = selTpMode === "trail" ? 0 : (Number.isFinite(rawStTpR) && rawStTpR > 0 ? rawStTpR : 2.0);
  config.liqTpMinR = Number.isFinite(rawLiqMinR) && rawLiqMinR >= 0.8 ? rawLiqMinR : 1.25;
  config.beTriggerR = parseFloat(document.getElementById("cfg_beTriggerR").value) || 1.0;
  config.beLockR = parseFloat(document.getElementById("cfg_beLockR").value) || 0.15;
  config.useEma200 = document.getElementById("cfg_useEma200").checked;
  config.useHtfSt = document.getElementById("cfg_useHtfSt").checked;
  config.useVolConfirm = document.getElementById("cfg_useVolConfirm").checked;
  config.volMult = parseFloat(document.getElementById("cfg_volMult").value) || 1.5;
  config.useSessionFilter = document.getElementById("cfg_useSessionFilter").checked;
  const sUtc = parseInt(document.getElementById("cfg_sessionStartUtc").value, 10);
  const eUtc = parseInt(document.getElementById("cfg_sessionEndUtc").value, 10);
  config.sessionStartUtc = Number.isFinite(sUtc) ? Math.max(0, Math.min(23, sUtc)) : 12;
  config.sessionEndUtc = Number.isFinite(eUtc) ? Math.max(1, Math.min(24, eUtc)) : 24;
  config.useAdxFilter = document.getElementById("cfg_useAdxFilter").checked;
  config.adxMin = parseInt(document.getElementById("cfg_adxMin").value, 10) || 20;
  const sgSaveEl = document.getElementById("cfg_useStreakGuard");
  if (sgSaveEl) config.useStreakGuard = sgSaveEl.checked;
  config.useBe = document.getElementById("cfg_useBe").checked;
  config.useXmSpreadGuard = document.getElementById("cfg_useXmSpreadGuard").checked;
  config.maxSpreadPctOfSl = parseFloat(document.getElementById("cfg_maxSpreadPctOfSl").value) || 20;
  config.liqPivotLen = parseInt(document.getElementById("cfg_liqPivotLen").value, 10) || 5;
  config.liqMinWickRatio = (parseFloat(document.getElementById("cfg_liqMinWickPct").value) || 35) / 100;
  const slBuf = parseFloat(document.getElementById("cfg_liqSlBufferPct").value);
  config.liqSlBufferPct = Number.isFinite(slBuf) && slBuf >= 0 ? slBuf : 0.1;
  const tpR = parseFloat(document.getElementById("cfg_liqTpR").value);
  config.liqTpR = Number.isFinite(tpR) && tpR >= 0 ? tpR : 2.0;
  config.coinLots = { ...DEFAULT_COIN_LOTS, ...(config.coinLots || {}) };
  for (const sym of SCANNER_SYMBOLS) {
    const inp = document.getElementById(`cfg_lot_${sym}`);
    if (inp) {
      const val = parseFloat(inp.value);
      config.coinLots[sym] = Number.isFinite(val) && val >= 0 ? val : DEFAULT_COIN_LOTS[sym];
    }
  }
  mt5Config = {
    ...mt5Config,
    enabled: document.getElementById("cfg_mt5Enabled").checked,
    maxRiskUsd: parseFloat(document.getElementById("cfg_mt5Risk").value) || config.maxLossUsd || 6.0,
    maxSpreadPctOfSl: parseFloat(document.getElementById("cfg_mt5MaxSpread").value) || 20,
    tradeEntry: document.getElementById("cfg_mt5Entry").checked,
    tradeBe: document.getElementById("cfg_mt5Be").checked,
    tradeTrail: document.getElementById("cfg_mt5Trail").checked,
    tradeClose: document.getElementById("cfg_mt5Close").checked,
    perCoinPresets: document.getElementById("cfg_mt5PerCoin").checked,
    manualStPeriod: config.stPeriod || 10,
    manualStMult: config.stMult || 3.0,
  };
  localStorage.setItem(MT5_STORAGE_KEY, JSON.stringify(mt5Config));
  fetch("./api/mt5/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(mt5Config),
  }).then(() => pollMt5Status()).catch(() => {});

  ntfyConfig = {
    enabled: document.getElementById("cfg_ntfyEnabled").checked,
    notifyEntry: document.getElementById("cfg_ntfyEntry").checked,
    notifyBe: document.getElementById("cfg_ntfyBe").checked,
    notifyTrail: document.getElementById("cfg_ntfyTrail").checked,
    notifyClose: document.getElementById("cfg_ntfyClose").checked,
    topic: document.getElementById("cfg_ntfyTopic").value.trim().replace(/[^a-zA-Z0-9_-]/g, ""),
    serverUrl: "https://ntfy.sh",
  };
  localStorage.setItem(NTFY_STORAGE_KEY, JSON.stringify(ntfyConfig));
  fetch("./api/ntfy/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(ntfyConfig),
  }).catch(() => {});

  tgConfig = {
    enabled: document.getElementById("cfg_tgEnabled").checked,
    notifyEntry: document.getElementById("cfg_tgEntry").checked,
    notifyBe: document.getElementById("cfg_tgBe").checked,
    notifyTrail: document.getElementById("cfg_tgTrail").checked,
    notifyClose: document.getElementById("cfg_tgClose").checked,
    botToken: document.getElementById("cfg_tgToken").value.trim(),
    chatId: document.getElementById("cfg_tgChatId").value.trim(),
  };
  localStorage.setItem(TG_STORAGE_KEY, JSON.stringify(tgConfig));
  fetch("./api/telegram/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(tgConfig),
  }).catch(() => {});
  filterSel.value = config.useEma200 && config.useHtfSt ? "both" : config.useHtfSt ? "htf" : config.useEma200 ? "ema200" : "pure";
  syncTpPresetSelect();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  modal.classList.remove("open");
  recomputeAndRender(lastData, null);
});

document.getElementById("btnResetSettings").addEventListener("click", () => {
  config = { ...DEFAULT_CONFIG_V2, coinLots: { ...DEFAULT_COIN_LOTS }, xmContractSizes: { ...DEFAULT_XM_CONTRACT_SIZES }, symbol: activeSymbol };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  tfSel.value = config.tf;
  modeSel.value = config.strategyMode;
  filterSel.value = "ema200";
  syncTpPresetSelect();
  modal.classList.remove("open");
  startFeed();
});

// ============================================================================
// Full Trade History & Performance Report Modal + CSV / HTML / Print Export
// ============================================================================
const reportModal = document.getElementById("reportModal");
const repCoinFilter = document.getElementById("repCoinFilter");
const repDirFilter = document.getElementById("repDirFilter");
const repResFilter = document.getElementById("repResFilter");

function buildReportData() {
  const coinF = repCoinFilter.value;
  const dirF = repDirFilter.value;
  const resF = repResFilter.value;
  const syms = coinF === "ALL" ? SCANNER_SYMBOLS : [coinF];

  const closedTrades = [];
  const openRows = [];
  const coinRows = [];

  for (const sym of syms) {
    const r = resultsBySym[sym];
    if (!r || !r.ready) continue;

    const symTrades = (r.trades || []).filter((t) => {
      if (dirF !== "ALL" && t.dir !== dirF) return false;
      if (resF === "WIN" && !t.win) return false;
      if (resF === "LOSS" && t.win) return false;
      return true;
    });
    closedTrades.push(...symTrades);

    const st = r.state;
    let symOpenPnl = 0;
    if (st.posDir !== 0 && st.openPnl !== null) {
      const dirName = st.posDir === 1 ? "BUY" : "SELL";
      const dirOk = dirF === "ALL" || dirF === dirName;
      const resOk = resF === "ALL" || (resF === "WIN" && st.openPnl >= 0) || (resF === "LOSS" && st.openPnl < 0);
      if (dirOk && resOk) {
        symOpenPnl = st.openPnl;
        const durationMin = st.activeEntryTime ? Math.max(0, Math.round((Date.now() / 1000 - st.activeEntryTime) / 60)) : 0;
        openRows.push({
          isOpen: true,
          symbol: sym,
          dir: dirName,
          entryTime: st.activeEntryTime,
          exitTime: null,
          durationMin,
          entry: st.activeEntry,
          exit: st.markPrice ?? r.lastPrice,
          qty: st.activeQty,
          notionalUsd: st.notionalUsd || 0,
          fee: (st.activeEntry + (st.markPrice ?? r.lastPrice)) * st.activeQty * ((lastData?.[sym]?.source === "XM_MT5" ? 0 : config.feePct) / 200),
          pctMove: st.openPnlPct ?? 0,
          rMult: st.openR ?? 0,
          reason: st.beHit ? "OPEN (BE+)" : "OPEN",
          pnl: st.openPnl,
          win: st.openPnl >= 0,
        });
      }
    }

    const sWins = symTrades.filter((t) => t.win).length;
    const sLosses = symTrades.length - sWins;
    const sGP = symTrades.filter((t) => t.pnl > 0).reduce((a, b) => a + b.pnl, 0);
    const sGL = Math.abs(symTrades.filter((t) => t.pnl < 0).reduce((a, b) => a + b.pnl, 0));
    const sClosedPnl = symTrades.reduce((a, b) => a + b.pnl, 0);
    coinRows.push({
      symbol: sym,
      total: symTrades.length,
      wins: sWins,
      losses: sLosses,
      winRate: symTrades.length > 0 ? (sWins / symTrades.length) * 100 : 0,
      pf: sGL > 0 ? sGP / sGL : sGP > 0 ? 99.9 : 0,
      closedPnl: sClosedPnl,
      openPnl: symOpenPnl,
      totalPnl: sClosedPnl + symOpenPnl,
    });
  }

  // Sort closed trades newest first for display
  closedTrades.sort((a, b) => (b.exitTime || 0) - (a.exitTime || 0));

  // Compute equity curve & max drawdown chronologically
  const chrono = [...closedTrades].sort((a, b) => (a.exitTime || 0) - (b.exitTime || 0));
  let eq = 0, peak = 0, maxDD = 0;
  for (const t of chrono) {
    eq += t.pnl;
    if (eq > peak) peak = eq;
    const dd = peak - eq;
    if (dd > maxDD) maxDD = dd;
  }

  const total = closedTrades.length;
  const winsArr = closedTrades.filter((t) => t.win);
  const lossArr = closedTrades.filter((t) => !t.win);
  const wins = winsArr.length;
  const losses = lossArr.length;
  const grossP = winsArr.reduce((a, b) => a + b.pnl, 0);
  const grossL = Math.abs(lossArr.reduce((a, b) => a + b.pnl, 0));
  const netPnl = closedTrades.reduce((a, b) => a + b.pnl, 0);
  const totalR = closedTrades.reduce((a, b) => a + (b.rMult ?? 0), 0);
  const winRate = total > 0 ? (wins / total) * 100 : 0;
  const pf = grossL > 0 ? grossP / grossL : grossP > 0 ? 99.9 : 0;
  const avgWin = wins > 0 ? grossP / wins : 0;
  const avgLoss = losses > 0 ? -grossL / losses : 0;
  const bestTrade = total > 0 ? Math.max(...closedTrades.map((t) => t.pnl)) : 0;
  const worstTrade = total > 0 ? Math.min(...closedTrades.map((t) => t.pnl)) : 0;
  const openPnlTotal = openRows.reduce((a, b) => a + b.pnl, 0);

  const firstTime = chrono.length ? chrono[0].entryTime : openRows[0]?.entryTime || null;
  const lastTime = chrono.length ? chrono[chrono.length - 1].exitTime : null;

  return {
    coinF, dirF, resF,
    closedTrades, openRows, coinRows,
    summary: {
      total, wins, losses, winRate, pf, netPnl, totalR,
      avgWin, avgLoss, bestTrade, worstTrade, maxDD,
      openPnlTotal, openCount: openRows.length,
      firstTime, lastTime,
    },
  };
}

function renderReportModal() {
  const data = buildReportData();
  const s = data.summary;
  const filterName = config.useEma200 && config.useHtfSt ? "EMA200+HTF" : config.useHtfSt ? "HTF ST" : config.useEma200 ? "EMA200" : "Pure ST";
  const rangeStr = s.firstTime ? ` • ${fmtDateTime(s.firstTime)} → ${s.lastTime ? fmtDateTime(s.lastTime) : "Now"}` : "";
  const sizingTxt = config.sizingMode === "risk" ? `Auto Risk $${config.maxLossUsd}` : config.sizingMode === "usd" ? `Size $${config.positionSizeUsd}` : "Per-Coin Lots";
  const modeTxt = config.strategyMode === "liquidity" ? "Liquidity Sweep" : config.strategyMode === "both" ? "ST + Liquidity" : `ST(${config.stPeriod},${config.stMult})`;
  document.getElementById("reportMeta").textContent =
    `${modeTxt} • ${config.tf} • ${filterName} • ${sizingTxt} • Max SL ≤ $${config.maxLossUsd.toFixed(2)}${rangeStr}`;

  document.getElementById("repKpiGrid").innerHTML = `
    <div class="rep-kpi">
      <small>Closed Trades</small>
      <strong>${s.total}</strong>
      <span>${s.wins}W / ${s.losses}L</span>
    </div>
    <div class="rep-kpi">
      <small>Win Rate</small>
      <strong class="${s.winRate >= 50 ? "up" : "down"}">${s.winRate.toFixed(1)}%</strong>
      <span>PF: ${s.total > 0 ? s.pf.toFixed(2) : "-"}</span>
    </div>
    <div class="rep-kpi">
      <small>Net Closed PnL</small>
      <strong class="${s.netPnl >= 0 ? "up" : "down"}">${fmtUsd(s.netPnl)}</strong>
      <span>${s.totalR >= 0 ? "+" : ""}${s.totalR.toFixed(2)}R total</span>
    </div>
    <div class="rep-kpi">
      <small>Open Floating PnL</small>
      <strong class="${s.openPnlTotal >= 0 ? "up" : "down"}">${fmtUsd(s.openPnlTotal)}</strong>
      <span>${s.openCount} active trade${s.openCount === 1 ? "" : "s"}</span>
    </div>
    <div class="rep-kpi">
      <small>Avg Win</small>
      <strong class="up">${fmtUsd(s.avgWin)}</strong>
      <span>Best: ${fmtUsd(s.bestTrade)}</span>
    </div>
    <div class="rep-kpi">
      <small>Avg Loss</small>
      <strong class="down">${fmtUsd(s.avgLoss)}</strong>
      <span>Worst: ${fmtUsd(s.worstTrade)}</span>
    </div>
    <div class="rep-kpi">
      <small>Max Drawdown</small>
      <strong class="down">-$${s.maxDD.toFixed(2)}</strong>
      <span>Peak-to-trough</span>
    </div>
    <div class="rep-kpi">
      <small>Combined Equity</small>
      <strong class="${s.netPnl + s.openPnlTotal >= 0 ? "up" : "down"}">${fmtUsd(s.netPnl + s.openPnlTotal)}</strong>
      <span>Closed + Open</span>
    </div>
  `;

  // Per-Coin Breakdown
  const breakdownWrap = document.getElementById("repCoinBreakdownWrap");
  if (data.coinF === "ALL") {
    breakdownWrap.style.display = "flex";
    document.getElementById("repCoinTableBody").innerHTML = data.coinRows.map((c) => `
      <tr>
        <td><b>${c.symbol}</b></td>
        <td>${c.wins}W / ${c.losses}L (${c.total})</td>
        <td class="${c.winRate >= 50 ? "up" : "down"}">${c.total > 0 ? c.winRate.toFixed(1) + "%" : "-"}</td>
        <td>${c.total > 0 ? c.pf.toFixed(2) : "-"}</td>
        <td class="${c.closedPnl >= 0 ? "up" : "down"}">${fmtUsd(c.closedPnl)}</td>
        <td class="${c.openPnl >= 0 ? "up" : "down"}">${c.openPnl !== 0 ? fmtUsd(c.openPnl) : "-"}</td>
        <td class="${c.totalPnl >= 0 ? "up" : "down"}"><b>${fmtUsd(c.totalPnl)}</b></td>
      </tr>
    `).join("");
  } else {
    breakdownWrap.style.display = "none";
  }

  // Full Trade History Table (OPEN trades pinned at top + ALL closed trades)
  const allRows = [...data.openRows, ...data.closedTrades];
  document.getElementById("repTradeCount").textContent = `${data.closedTrades.length} closed${data.openRows.length ? ` • ${data.openRows.length} open` : ""}`;
  const tbody = document.getElementById("repHistoryBody");
  if (!allRows.length) {
    tbody.innerHTML = `<tr><td colspan="12" class="rep-empty">No trades match the current filters.</td></tr>`;
    return;
  }

  let closedNum = data.closedTrades.length;
  tbody.innerHTML = allRows.map((t) => {
    const idxLabel = t.isOpen ? `<span class="chip-tag tag-hot">LIVE</span>` : closedNum--;
    const sideTag = t.dir === "BUY" ? `<span class="chip-tag tag-buy">BUY</span>` : `<span class="chip-tag tag-sell">SELL</span>`;
    const pnlCls = t.pnl >= 0 ? "up" : "down";
    const pct = t.pctMove ?? 0;
    const rVal = t.rMult ?? (config.maxLossUsd > 0 ? t.pnl / config.maxLossUsd : 0);
    return `
      <tr class="${t.isOpen ? "row-open" : ""}">
        <td>${idxLabel}</td>
        <td><b>${t.symbol.replace("USDT", "")}</b></td>
        <td>${sideTag}</td>
        <td>${t.entryTime ? fmtDateTime(t.entryTime) : "-"}</td>
        <td>${t.isOpen ? "<i>Live</i>" : (t.exitTime ? fmtDateTime(t.exitTime) : "-")}</td>
        <td>${fmtMins(t.durationMin)}</td>
        <td>$${fmtPx(t.entry)}</td>
        <td>$${fmtPx(t.exit)}</td>
        <td>${t.reason}</td>
        <td class="${pct >= 0 ? "up" : "down"}">${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%</td>
        <td class="${rVal >= 0 ? "up" : "down"}">${rVal >= 0 ? "+" : ""}${rVal.toFixed(2)}R</td>
        <td class="${pnlCls}"><b>${fmtUsd(t.pnl)}</b></td>
      </tr>
    `;
  }).join("");
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportReportCsv() {
  const data = buildReportData();
  const allRows = [...data.openRows, ...data.closedTrades];
  const header = [
    "Status", "Coin", "Side", "Entry Time", "Exit Time", "Duration (min)",
    "Entry Price", "Exit/Live Price", "Qty", "Notional ($)", "Fee ($)",
    "Reason", "Move (%)", "R Multiple", "Net PnL ($)",
  ];
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [header.join(",")];
  for (const t of allRows) {
    const rVal = t.rMult ?? (config.maxLossUsd > 0 ? t.pnl / config.maxLossUsd : 0);
    lines.push([
      t.isOpen ? "OPEN" : "CLOSED",
      t.symbol,
      t.dir,
      fmtIsoDateTime(t.entryTime),
      t.isOpen ? "LIVE" : fmtIsoDateTime(t.exitTime),
      t.durationMin ?? 0,
      fmtPx(t.entry),
      fmtPx(t.exit),
      t.qty ? t.qty.toFixed(6) : "",
      t.notionalUsd ? t.notionalUsd.toFixed(2) : "",
      t.fee ? t.fee.toFixed(4) : "",
      t.reason,
      (t.pctMove ?? 0).toFixed(3),
      rVal.toFixed(3),
      t.pnl.toFixed(2),
    ].map(esc).join(","));
  }
  const stamp = new Date().toISOString().slice(0, 10);
  downloadFile(`supertrend-v2-history-${data.coinF}-${config.tf}-${stamp}.csv`, lines.join("\n"), "text/csv;charset=utf-8;");
}

function buildStandaloneHtmlReport() {
  const data = buildReportData();
  const s = data.summary;
  const allRows = [...data.openRows, ...data.closedTrades];
  const generatedAt = new Date().toLocaleString();
  const filterName = config.useEma200 && config.useHtfSt ? "EMA200+HTF" : config.useHtfSt ? "HTF ST" : config.useEma200 ? "EMA200" : "Pure ST";

  const modeTxt = config.strategyMode === "liquidity" ? "Liquidity Sweep" : config.strategyMode === "both" ? "ST + Liquidity" : `ST(${config.stPeriod},${config.stMult})`;

  const coinTableHtml = data.coinF === "ALL" ? `
    <h2>Per-Coin Performance Breakdown</h2>
    <table>
      <thead><tr><th>Coin</th><th>Trades</th><th>Win Rate</th><th>Profit Factor</th><th>Closed PnL</th><th>Open PnL</th><th>Total PnL</th></tr></thead>
      <tbody>
        ${data.coinRows.map((c) => `
          <tr>
            <td><b>${c.symbol}</b></td>
            <td>${c.wins}W / ${c.losses}L (${c.total})</td>
            <td class="${c.winRate >= 50 ? "up" : "down"}">${c.total > 0 ? c.winRate.toFixed(1) + "%" : "-"}</td>
            <td>${c.total > 0 ? c.pf.toFixed(2) : "-"}</td>
            <td class="${c.closedPnl >= 0 ? "up" : "down"}">${fmtUsd(c.closedPnl)}</td>
            <td class="${c.openPnl >= 0 ? "up" : "down"}">${c.openPnl !== 0 ? fmtUsd(c.openPnl) : "-"}</td>
            <td class="${c.totalPnl >= 0 ? "up" : "down"}"><b>${fmtUsd(c.totalPnl)}</b></td>
          </tr>`).join("")}
      </tbody>
    </table>` : "";

  let closedNum = data.closedTrades.length;
  const tradeRowsHtml = allRows.map((t) => {
    const rVal = t.rMult ?? (config.maxLossUsd > 0 ? t.pnl / config.maxLossUsd : 0);
    return `
      <tr class="${t.isOpen ? "open-row" : ""}">
        <td>${t.isOpen ? "LIVE" : closedNum--}</td>
        <td><b>${t.symbol}</b></td>
        <td class="${t.dir === "BUY" ? "up" : "down"}"><b>${t.dir}</b></td>
        <td>${fmtIsoDateTime(t.entryTime)}</td>
        <td>${t.isOpen ? "LIVE" : fmtIsoDateTime(t.exitTime)}</td>
        <td>${fmtMins(t.durationMin)}</td>
        <td>$${fmtPx(t.entry)}</td>
        <td>$${fmtPx(t.exit)}</td>
        <td>${t.reason}</td>
        <td class="${(t.pctMove ?? 0) >= 0 ? "up" : "down"}">${(t.pctMove ?? 0) >= 0 ? "+" : ""}${(t.pctMove ?? 0).toFixed(2)}%</td>
        <td class="${rVal >= 0 ? "up" : "down"}">${rVal >= 0 ? "+" : ""}${rVal.toFixed(2)}R</td>
        <td class="${t.pnl >= 0 ? "up" : "down"}"><b>${fmtUsd(t.pnl)}</b></td>
      </tr>`;
  }).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>SuperTrend Pro v2 — Trade Performance Report</title>
<style>
  body { font-family: Inter, system-ui, -apple-system, sans-serif; background: #0b101b; color: #e2e8f0; margin: 0; padding: 24px; }
  .wrap { max-width: 1100px; margin: 0 auto; }
  h1 { margin: 0 0 4px; font-size: 1.4rem; }
  .meta { color: #94a3b8; font-size: 0.82rem; margin-bottom: 18px; }
  h2 { font-size: 0.92rem; text-transform: uppercase; letter-spacing: 0.4px; color: #06b6d4; margin: 22px 0 8px; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
  .kpi { background: #111827; border: 1px solid #1f2937; border-radius: 8px; padding: 10px 12px; }
  .kpi small { display: block; color: #94a3b8; font-size: 0.72rem; text-transform: uppercase; }
  .kpi strong { display: block; font-size: 1.15rem; margin-top: 2px; }
  .kpi span { font-size: 0.75rem; color: #94a3b8; }
  table { width: 100%; border-collapse: collapse; font-size: 0.78rem; background: #111827; border: 1px solid #1f2937; }
  th, td { padding: 7px 8px; border-bottom: 1px solid #1f2937; text-align: left; white-space: nowrap; }
  th { background: #151f33; color: #94a3b8; }
  .open-row td { background: rgba(6,182,212,0.1); }
  .up { color: #22c55e; } .down { color: #ef4444; }
  @media print {
    body { background: #fff; color: #0f172a; padding: 10px; }
    .kpi, table { background: #fff; border-color: #cbd5e1; }
    th { background: #f1f5f9; color: #334155; }
    th, td { border-color: #e2e8f0; }
    .meta, .kpi small, .kpi span { color: #475569; }
    h2 { color: #0369a1; }
  }
</style>
</head>
<body>
<div class="wrap">
  <h1>SuperTrend Pro v2 — Trade Performance Report</h1>
  <div class="meta">Generated: ${generatedAt} • Filter: ${data.coinF} / ${data.dirF} / ${data.resF} • TF: ${config.tf} • ${modeTxt} • ${filterName} • ${config.sizingMode === "risk" ? `Auto Risk $${config.maxLossUsd}` : config.sizingMode === "usd" ? `Size $${config.positionSizeUsd}` : "Per-Coin Lots"} • Max SL ≤ $${config.maxLossUsd.toFixed(2)}</div>
  <div class="kpis">
    <div class="kpi"><small>Closed Trades</small><strong>${s.total}</strong><span>${s.wins}W / ${s.losses}L</span></div>
    <div class="kpi"><small>Win Rate</small><strong class="${s.winRate >= 50 ? "up" : "down"}">${s.winRate.toFixed(1)}%</strong><span>PF: ${s.total > 0 ? s.pf.toFixed(2) : "-"}</span></div>
    <div class="kpi"><small>Net Closed PnL</small><strong class="${s.netPnl >= 0 ? "up" : "down"}">${fmtUsd(s.netPnl)}</strong><span>${s.totalR >= 0 ? "+" : ""}${s.totalR.toFixed(2)}R</span></div>
    <div class="kpi"><small>Open Floating PnL</small><strong class="${s.openPnlTotal >= 0 ? "up" : "down"}">${fmtUsd(s.openPnlTotal)}</strong><span>${s.openCount} active</span></div>
    <div class="kpi"><small>Avg Win / Best</small><strong class="up">${fmtUsd(s.avgWin)}</strong><span>Best: ${fmtUsd(s.bestTrade)}</span></div>
    <div class="kpi"><small>Avg Loss / Worst</small><strong class="down">${fmtUsd(s.avgLoss)}</strong><span>Worst: ${fmtUsd(s.worstTrade)}</span></div>
    <div class="kpi"><small>Max Drawdown</small><strong class="down">-$${s.maxDD.toFixed(2)}</strong><span>Peak-to-trough</span></div>
    <div class="kpi"><small>Combined Equity</small><strong class="${s.netPnl + s.openPnlTotal >= 0 ? "up" : "down"}">${fmtUsd(s.netPnl + s.openPnlTotal)}</strong><span>Closed + Open</span></div>
  </div>
  ${coinTableHtml}
  <h2>Full Trade History (${allRows.length} rows)</h2>
  <table>
    <thead><tr><th>#</th><th>Coin</th><th>Side</th><th>Entry Time</th><th>Exit Time</th><th>Dur</th><th>Entry</th><th>Exit / Live</th><th>Reason</th><th>Move %</th><th>R</th><th>Net PnL</th></tr></thead>
    <tbody>${tradeRowsHtml || `<tr><td colspan="12">No trades available.</td></tr>`}</tbody>
  </table>
</div>
</body>
</html>`;
}

function exportReportHtml() {
  const html = buildStandaloneHtmlReport();
  const stamp = new Date().toISOString().slice(0, 10);
  downloadFile(`supertrend-v2-report-${repCoinFilter.value}-${config.tf}-${stamp}.html`, html, "text/html;charset=utf-8;");
}

function printReport() {
  const html = buildStandaloneHtmlReport();
  const win = window.open("", "_blank");
  if (!win) {
    exportReportHtml();
    return;
  }
  win.document.open();
  win.document.write(html);
  win.document.close();
  win.focus();
  setTimeout(() => win.print(), 250);
}

document.getElementById("btnReport").addEventListener("click", () => {
  renderReportModal();
  reportModal.classList.add("open");
});
document.getElementById("btnCloseReport").addEventListener("click", () => reportModal.classList.remove("open"));
reportModal.addEventListener("click", (e) => { if (e.target === reportModal) reportModal.classList.remove("open"); });
repCoinFilter.addEventListener("change", renderReportModal);
repDirFilter.addEventListener("change", renderReportModal);
repResFilter.addEventListener("change", renderReportModal);
document.getElementById("btnDownloadSavedLog").addEventListener("click", () => {
  window.open("./api/trades/csv", "_blank");
});
document.getElementById("btnExportCsv").addEventListener("click", exportReportCsv);
document.getElementById("btnExportHtml").addEventListener("click", exportReportHtml);
document.getElementById("btnPrintReport").addEventListener("click", printReport);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
const btnInstall = document.getElementById("btnInstall");
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferredInstallPrompt = e; btnInstall.style.display = "inline-flex"; });
btnInstall.addEventListener("click", async () => { if (!deferredInstallPrompt) return; deferredInstallPrompt.prompt(); await deferredInstallPrompt.userChoice; deferredInstallPrompt = null; btnInstall.style.display = "none"; });

startFeed();
