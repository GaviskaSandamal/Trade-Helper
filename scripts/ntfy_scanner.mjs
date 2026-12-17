import fs from "node:fs";
import path from "node:path";
import {
  SCANNER_SYMBOLS,
  DEFAULT_CONFIG_V2,
  runStrategyV2,
} from "../signal-app-v2/js/strategy_v2.js";

const RAW_NTFY_TOPIC = (process.env.NTFY_TOPIC || "").trim();
const NTFY_TOPIC = RAW_NTFY_TOPIC.replace(/^https?:\/\/[^/]+\//i, "").replace(/[^a-zA-Z0-9_-]/g, "");
const NTFY_SERVER = (process.env.NTFY_SERVER || "https://ntfy.sh").replace(/\/+$/, "");
const SCAN_TF = (process.env.SCAN_TF || "1h").trim();
const HTF_MAP = { "5m": "15m", "15m": "1h", "1h": "4h", "4h": "1d" };
const SCAN_HTF = HTF_MAP[SCAN_TF] || "4h";
const STRATEGY_MODE = (process.env.STRATEGY_MODE || "supertrend").trim();
const LOOKBACK_MINUTES = Number(process.env.LOOKBACK_MINUTES || (SCAN_TF === "1h" ? 90 : 30));
const TEST_PUSH = String(process.env.TEST_PUSH || "").toLowerCase() === "true";
const DRY_RUN = String(process.env.DRY_RUN || "").toLowerCase() === "true";
const STATE_FILE = process.env.STATE_FILE || path.join(process.cwd(), ".ntfy-cache", "state.json");

const ENDPOINTS = [
  { name: "Binance Vision", rest: "https://data-api.binance.vision/api/v3/klines" },
  { name: "Binance Futures", rest: "https://fapi.binance.com/fapi/v1/klines" },
  { name: "Binance Spot", rest: "https://api.binance.com/api/v3/klines" },
];

function fmtPx(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return "-";
  if (v >= 1000) return `$${v.toFixed(2)}`;
  if (v >= 10) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(4)}`;
}

function fmtSlTime(sec) {
  const d = new Date((sec || Math.floor(Date.now() / 1000)) * 1000);
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Colombo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d) + " SL";
}

function parseRestKline(k, nowMs) {
  return {
    time: Math.floor(Number(k[0]) / 1000),
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),
    isClosed: Number(k[6]) <= nowMs,
  };
}

async function fetchKlines(endpoint, symbol, interval, limit) {
  const url = `${endpoint.rest}?symbol=${symbol}&interval=${interval}&limit=${limit}`;
  const res = await fetch(url, {
    headers: { "User-Agent": "TradeHelper-NtfyScanner/1.0" },
  });
  if (!res.ok) {
    throw new Error(`${endpoint.name} HTTP ${res.status} for ${symbol} ${interval}`);
  }
  const raw = await res.json();
  const nowMs = Date.now();
  return raw.map((k) => parseRestKline(k, nowMs));
}

async function fetchAllMarketData() {
  for (const ep of ENDPOINTS) {
    try {
      const data = {};
      for (const sym of SCANNER_SYMBOLS) {
        const [candles, htfCandles] = await Promise.all([
          fetchKlines(ep, sym, SCAN_TF, 800),
          fetchKlines(ep, sym, SCAN_HTF, 300),
        ]);
        data[sym] = { candles, htfCandles };
      }
      console.log(`Loaded ${SCANNER_SYMBOLS.length} coins via ${ep.name} (${SCAN_TF} / HTF ${SCAN_HTF})`);
      return data;
    } catch (err) {
      console.warn(`Endpoint ${ep.name} failed: ${err.message}`);
    }
  }
  throw new Error("All Binance endpoints failed.");
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return { sent: {} };
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return parsed && typeof parsed.sent === "object" ? parsed : { sent: {} };
  } catch {
    return { sent: {} };
  }
}

function saveState(state) {
  const cutoffSec = Math.floor(Date.now() / 1000) - 7 * 24 * 3600;
  const pruned = {};
  for (const [k, ts] of Object.entries(state.sent || {})) {
    if (ts >= cutoffSec) pruned[k] = ts;
  }
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify({ sent: pruned }, null, 2), "utf8");
}

async function sendNtfy({ title, message, priority = "high", tags = "bell" }) {
  if (DRY_RUN) {
    console.log(`[DRY_RUN] ${title}\n${message}\n`);
    return;
  }
  if (!NTFY_TOPIC) {
    throw new Error("NTFY_TOPIC secret is not set.");
  }
  const url = `${NTFY_SERVER}/${encodeURIComponent(NTFY_TOPIC)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Title: title,
      Priority: priority,
      Tags: tags,
      "Content-Type": "text/plain; charset=utf-8",
    },
    body: message,
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`ntfy HTTP ${res.status}: ${txt}`);
  }
}

function formatEventNotification(symbol, ev) {
  const titleMap = {
    BUY: `NEW BUY - ${symbol} (${SCAN_TF})`,
    SELL: `NEW SELL - ${symbol} (${SCAN_TF})`,
    TP1: `MOVE SL TO BE+ - ${symbol} (${SCAN_TF})`,
    SL_ADJ: `TRAIL SL UPDATE - ${symbol} (${SCAN_TF})`,
    CLOSE: `TRADE CLOSED - ${symbol} (${SCAN_TF})`,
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
      ? `XM Action: Open ${ev.type}${lotPart} on ${symbol} & set SL`
      : ev.type === "TP1"
        ? `XM Action: Move SL to ${fmtPx(ev.price)} (BE+ Locked)`
        : ev.type === "SL_ADJ"
          ? `XM Action: Trail ${ev.dir} SL to ${fmtPx(ev.price)}`
          : `XM Action: Confirm position closed on XM`;

  return {
    title: titleMap[ev.type] || `${ev.type} - ${symbol}`,
    message: `${ev.msg}\n${actionLine}\nTime: ${fmtSlTime(ev.time)}`,
    priority: ev.type === "SL_ADJ" ? "default" : "high",
    tags: tagsMap[ev.type] || "bell",
  };
}

async function main() {
  if (!DRY_RUN && !NTFY_TOPIC) {
    console.error("Missing NTFY_TOPIC environment variable / GitHub Secret.");
    process.exit(1);
  }

  if (TEST_PUSH) {
    await sendNtfy({
      title: `Trade Helper 24/7 NTFY Active (${SCAN_TF})`,
      message: `Cloud scanner is connected and watching ${SCANNER_SYMBOLS.join(", ")}.\nTime: ${fmtSlTime()}`,
      priority: "high",
      tags: "white_check_mark,rocket",
    });
    console.log("Test push sent successfully.");
  }

  const state = loadState();
  const market = await fetchAllMarketData();
  const nowSec = Math.floor(Date.now() / 1000);
  const cutoffSec = nowSec - LOOKBACK_MINUTES * 60;

  let alertsSent = 0;

  for (const symbol of SCANNER_SYMBOLS) {
    const { candles, htfCandles } = market[symbol];
    const res = runStrategyV2(candles, htfCandles, {
      ...DEFAULT_CONFIG_V2,
      symbol,
      tf: SCAN_TF,
      htfTf: SCAN_HTF,
      strategyMode: STRATEGY_MODE,
      useHtfSt: SCAN_TF === "5m" || SCAN_TF === "15m",
    });

    if (!res.ready) {
      console.log(`${symbol}: not enough candles`);
      continue;
    }

    const posStr =
      res.state.posDir === 1 ? "LONG" : res.state.posDir === -1 ? "SHORT" : "FLAT";
    console.log(
      `${symbol}: ${fmtPx(res.lastPrice)} | ST=${res.state.stTrend === 1 ? "UP" : "DN"} | EMA200=${res.state.emaBias} | Pos=${posStr}`
    );

    // Events come newest-first; iterate oldest-first within lookback window
    const recent = (res.events || [])
      .filter((ev) => ev.time >= cutoffSec)
      .reverse();

    for (const ev of recent) {
      const evKey = `${symbol}|${SCAN_TF}|${ev.type}|${ev.time}|${Number(ev.price || 0).toFixed(4)}`;
      if (state.sent[evKey]) continue;

      const payload = formatEventNotification(symbol, ev);
      await sendNtfy(payload);
      state.sent[evKey] = nowSec;
      alertsSent++;
      console.log(`Sent alert: ${payload.title}`);
    }
  }

  saveState(state);
  console.log(`Scan complete. Alerts sent: ${alertsSent}`);
}

main().catch((err) => {
  console.error("Scanner error:", err);
  process.exit(1);
});
