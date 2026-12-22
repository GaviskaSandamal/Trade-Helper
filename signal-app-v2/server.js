const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const os = require("os");

const PORT = process.env.PORT || 3051;
const ROOT = __dirname;
const LOGS_DIR = path.join(ROOT, "logs");
const HISTORY_CACHE_DIR = path.join(LOGS_DIR, "history_cache");
const TRADES_JSON = path.join(LOGS_DIR, "trades_history.json");
const TRADES_CSV = path.join(LOGS_DIR, "trades_history.csv");
const TG_CONFIG_FILE = path.join(LOGS_DIR, "telegram_config.json");
const NTFY_CONFIG_FILE = path.join(LOGS_DIR, "ntfy_config.json");
const MT5_CONFIG_FILE = path.join(LOGS_DIR, "mt5_config.json");
const MT5_LOG_FILE = path.join(LOGS_DIR, "mt5_exec_log.json");

const DEFAULT_MT5_CONFIG = {
  enabled: false,
  maxRiskUsd: 6.0,
  maxSpreadPctOfSl: 20, // Skip trade if live XM spread > 20% of SL distance
  tradeEntry: true,
  tradeBe: true,
  tradeTrail: true,
  tradeClose: true,
  perCoinPresets: true,
  manualAutoSl: "off", // "off" | "5m" | "15m"
  manualStPeriod: 10,
  manualStMult: 3.0,
  // Paused: "BNBUSDT", "GOLD", "US500"
  allowedSymbols: ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT"],
};

const MT5_FEED_SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT"];
let mt5SyncCursor = 0;
const YAHOO_FALLBACK_MAP = {
  GOLD: "GC=F",
  US500: "ES=F",
};
const mt5CandleStore = {}; // key: `${sym}|${tf}` -> { candles, updatedAt, xmSymbol }
const mt5SyncLastSent = {}; // key: `${sym}|${tf}` -> timestamp ms
let mt5WantedTfs = { tf: "1h", htf: "4h" };
const yahooCache = {}; // key: `${sym}|${tf}` -> { candles, fetchedAt }

function parseCsvCandles(text) {
  const out = [];
  const lines = String(text || "").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const p = line.split(",");
    if (p.length < 5) continue;
    const time = Math.floor(Number(p[0]));
    const open = parseFloat(p[1]);
    const high = parseFloat(p[2]);
    const low = parseFloat(p[3]);
    const close = parseFloat(p[4]);
    const volume = p.length >= 6 ? parseFloat(p[5]) || 0 : 0;
    if (!Number.isFinite(time) || !Number.isFinite(open) || !Number.isFinite(close) || time <= 0) continue;
    out.push({ time, open, high, low, close, volume, isClosed: true });
  }
  out.sort((a, b) => a.time - b.time);
  if (out.length > 0) out[out.length - 1].isClosed = false;
  return out;
}

const MT5_MAX_CANDLES = 2500;

function upsertCandleSeries(existing, incoming, maxBars = MT5_MAX_CANDLES) {
  const map = new Map();
  for (const c of existing || []) map.set(c.time, c);
  for (const c of incoming || []) map.set(c.time, c);
  const merged = Array.from(map.values()).sort((a, b) => a.time - b.time);
  const sliced = merged.length > maxBars ? merged.slice(-maxBars) : merged;
  for (let i = 0; i < sliced.length; i++) {
    sliced[i].isClosed = i < sliced.length - 1;
  }
  return sliced;
}

function aggregateCandles(candles, factorSec) {
  const buckets = new Map();
  for (const c of candles) {
    const bTime = Math.floor(c.time / factorSec) * factorSec;
    const prev = buckets.get(bTime);
    if (!prev) {
      buckets.set(bTime, { ...c, time: bTime });
    } else {
      prev.high = Math.max(prev.high, c.high);
      prev.low = Math.min(prev.low, c.low);
      prev.close = c.close;
      prev.volume += c.volume || 0;
    }
  }
  const out = Array.from(buckets.values()).sort((a, b) => a.time - b.time);
  for (let i = 0; i < out.length; i++) out[i].isClosed = i < out.length - 1;
  return out;
}

function fetchYahooCandles(appSym, tf) {
  return new Promise((resolve) => {
    const yahooSym = YAHOO_FALLBACK_MAP[appSym];
    if (!yahooSym) return resolve([]);
    const cacheKey = `${appSym}|${tf}`;
    const cached = yahooCache[cacheKey];
    if (cached && Date.now() - cached.fetchedAt < 15000) {
      return resolve(cached.candles);
    }

    const tfMap = {
      "5m": { interval: "5m", range: "5d", aggSec: 0 },
      "15m": { interval: "15m", range: "1mo", aggSec: 0 },
      "1h": { interval: "60m", range: "3mo", aggSec: 0 },
      "4h": { interval: "60m", range: "6mo", aggSec: 4 * 3600 },
    };
    const spec = tfMap[tf] || tfMap["1h"];
    const urlPath = `/v8/finance/chart/${encodeURIComponent(yahooSym)}?interval=${spec.interval}&range=${spec.range}&includePrePost=true`;

    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      resolve(val);
    };

    const req = https.request(
      {
        hostname: "query1.finance.yahoo.com",
        path: urlPath,
        method: "GET",
        family: 4,
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 5000,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => { data += chunk; });
        res.on("end", () => {
          try {
            const json = JSON.parse(data || "{}");
            const r = json?.chart?.result?.[0];
            const ts = r?.timestamp || [];
            const q = r?.indicators?.quote?.[0] || {};
            let candles = [];
            for (let i = 0; i < ts.length; i++) {
              const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
              if (o == null || h == null || l == null || c == null) continue;
              candles.push({
                time: Math.floor(Number(ts[i])),
                open: Number(o),
                high: Number(h),
                low: Number(l),
                close: Number(c),
                volume: Number(q.volume?.[i] || 0),
                isClosed: true,
              });
            }
            if (spec.aggSec > 0) candles = aggregateCandles(candles, spec.aggSec);
            if (candles.length > MT5_MAX_CANDLES) candles = candles.slice(-MT5_MAX_CANDLES);
            if (candles.length > 0) candles[candles.length - 1].isClosed = false;
            yahooCache[cacheKey] = { candles, fetchedAt: Date.now() };
            done(candles);
          } catch (_) {
            done(cached?.candles || []);
          }
        });
      }
    );
    const hardTimer = setTimeout(() => {
      req.destroy();
      yahooCache[cacheKey] = { candles: cached?.candles || [], fetchedAt: Date.now() + 45000 };
      done(cached?.candles || []);
    }, 3500);
    req.on("timeout", () => {
      req.destroy();
      yahooCache[cacheKey] = { candles: cached?.candles || [], fetchedAt: Date.now() + 45000 };
      done(cached?.candles || []);
    });
    req.on("error", () => {
      yahooCache[cacheKey] = { candles: cached?.candles || [], fetchedAt: Date.now() + 45000 };
      done(cached?.candles || []);
    });
    req.end();
  });
}

function readTextBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

let mt5Queue = [];
const mt5ProcessedIds = new Set();
const mt5InFlightCmds = new Map(); // id -> { cmd, retries, sentAt } for CLOSE/MODIFY_SL retries
const MT5_MAX_RETRIES = 2;
let mt5LastHeartbeat = 0;
let mt5AccountInfo = { mode: "", login: "", balance: "", equity: "", server: "" };
const mt5Quotes = {}; // appSym -> { symbol, xmSymbol, bid, ask, spread, spreadPct, contractSize, tickSize, tickValue, updatedAt }
let mt5Positions = {}; // appSym -> { symbol, xmSymbol, ticket, dir, lots, openPrice, curPrice, sl, tp, profit, swap, commission, netProfit, openTime, magic, updatedAt }

function updateFormingCandleWithLiveBid(appSym, bid) {
  if (!(bid > 0)) return;
  for (const tf of [mt5WantedTfs.tf, mt5WantedTfs.htf]) {
    if (!tf) continue;
    const entry = mt5CandleStore[`${appSym}|${tf}`];
    if (!entry || !Array.isArray(entry.candles) || !entry.candles.length) continue;
    const last = entry.candles[entry.candles.length - 1];
    if (!last || last.isClosed) continue;
    last.close = bid;
    if (bid > last.high) last.high = bid;
    if (bid < last.low) last.low = bid;
  }
}

function parseMt5Telemetry(rawText) {
  if (!rawText) return;
  const now = Date.now();
  const nextPositions = {};
  const lines = String(rawText).split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const p = line.split("|");
    if (p[0] === "QUOTE" && p.length >= 5) {
      const appSym = String(p[1] || "").toUpperCase();
      const xmSymbol = String(p[2] || appSym);
      const bid = parseFloat(p[3]);
      const ask = parseFloat(p[4]);
      const contractSize = p.length >= 6 ? parseFloat(p[5]) || 0 : 0;
      const tickSize = p.length >= 7 ? parseFloat(p[6]) || 0 : 0;
      const tickValue = p.length >= 8 ? parseFloat(p[7]) || 0 : 0;
      if (!appSym || !(bid > 0) || !(ask > 0)) continue;
      const spread = Math.max(0, ask - bid);
      const spreadPct = (spread / bid) * 100;
      mt5Quotes[appSym] = {
        symbol: appSym,
        xmSymbol,
        bid,
        ask,
        spread,
        spreadPct,
        contractSize: contractSize > 0 ? contractSize : (mt5Quotes[appSym]?.contractSize || 0),
        tickSize: tickSize > 0 ? tickSize : (mt5Quotes[appSym]?.tickSize || 0),
        tickValue: tickValue > 0 ? tickValue : (mt5Quotes[appSym]?.tickValue || 0),
        updatedAt: now,
      };
      updateFormingCandleWithLiveBid(appSym, bid);
    } else if (p[0] === "POS" && p.length >= 13) {
      const appSym = String(p[1] || "").toUpperCase();
      const xmSymbol = String(p[2] || appSym);
      const ticket = String(p[3] || "");
      const dir = String(p[4] || "").toUpperCase() === "SELL" ? "SELL" : "BUY";
      const lots = parseFloat(p[5]) || 0;
      const openPrice = parseFloat(p[6]) || 0;
      const curPrice = parseFloat(p[7]) || 0;
      const sl = parseFloat(p[8]) || 0;
      const tp = parseFloat(p[9]) || 0;
      const profit = parseFloat(p[10]) || 0;
      const swap = parseFloat(p[11]) || 0;
      let commission = 0;
      let openTime = 0;
      let magic = 0;
      if (p.length >= 15) {
        commission = parseFloat(p[12]) || 0;
        openTime = parseInt(p[13], 10) || 0;
        magic = parseInt(p[14], 10) || 0;
      } else {
        openTime = parseInt(p[12], 10) || 0;
        magic = p.length >= 14 ? parseInt(p[13], 10) || 0 : 0;
      }
      if (!appSym || !(lots > 0) || !(openPrice > 0)) continue;
      const netProfit = Number((profit + swap + commission).toFixed(2));
      const existing = nextPositions[appSym];
      if (!existing) {
        nextPositions[appSym] = {
          symbol: appSym,
          xmSymbol,
          ticket,
          dir,
          lots,
          openPrice,
          curPrice,
          sl,
          tp,
          profit,
          swap,
          commission,
          netProfit,
          openTime,
          magic,
          updatedAt: now,
        };
      } else if (existing.dir === dir) {
        // Aggregate multiple same-direction positions on the same XM symbol
        const totLots = Number((existing.lots + lots).toFixed(4));
        const avgEntry = (existing.openPrice * existing.lots + openPrice * lots) / totLots;
        existing.lots = totLots;
        existing.openPrice = avgEntry;
        existing.curPrice = curPrice || existing.curPrice;
        existing.sl = sl > 0 ? sl : existing.sl;
        existing.tp = tp > 0 ? tp : existing.tp;
        existing.profit = Number((existing.profit + profit).toFixed(2));
        existing.swap = Number((existing.swap + swap).toFixed(2));
        existing.commission = Number((existing.commission + commission).toFixed(2));
        existing.netProfit = Number((existing.netProfit + netProfit).toFixed(2));
        if (openTime > 0 && (!existing.openTime || openTime < existing.openTime)) existing.openTime = openTime;
      } else if (magic === 202602 && existing.magic !== 202602) {
        nextPositions[appSym] = {
          symbol: appSym, xmSymbol, ticket, dir, lots, openPrice, curPrice,
          sl, tp, profit, swap, commission, netProfit, openTime, magic, updatedAt: now,
        };
      }
    }
  }
  mt5Positions = nextPositions;
}
let mt5ExecLogs = (() => {
  try {
    if (fs.existsSync(MT5_LOG_FILE)) return JSON.parse(fs.readFileSync(MT5_LOG_FILE, "utf8")) || [];
  } catch (_) {}
  return [];
})();

function loadMt5Config() {
  try {
    if (fs.existsSync(MT5_CONFIG_FILE)) {
      return { ...DEFAULT_MT5_CONFIG, ...JSON.parse(fs.readFileSync(MT5_CONFIG_FILE, "utf8")) };
    }
  } catch (_) {}
  return { ...DEFAULT_MT5_CONFIG };
}

function saveMt5Config(cfg) {
  const rawAuto = String(cfg.manualAutoSl || "off").toLowerCase();
  const manualAutoSl = rawAuto === "5m" || rawAuto === "15m" ? rawAuto : "off";
  const merged = {
    ...DEFAULT_MT5_CONFIG,
    ...cfg,
    enabled: Boolean(cfg.enabled),
    maxRiskUsd: Math.max(0.5, Number(cfg.maxRiskUsd) || 6.0),
    maxSpreadPctOfSl: Math.max(1, Math.min(100, Number(cfg.maxSpreadPctOfSl) || 20)),
    tradeEntry: cfg.tradeEntry !== false,
    tradeBe: cfg.tradeBe !== false,
    tradeTrail: cfg.tradeTrail !== false,
    tradeClose: cfg.tradeClose !== false,
    perCoinPresets: cfg.perCoinPresets !== false,
    manualAutoSl,
    manualStPeriod: Math.max(2, parseInt(cfg.manualStPeriod, 10) || 10),
    manualStMult: Math.max(0.5, parseFloat(cfg.manualStMult) || 3.0),
    allowedSymbols: Array.isArray(cfg.allowedSymbols) && cfg.allowedSymbols.length ? cfg.allowedSymbols : DEFAULT_MT5_CONFIG.allowedSymbols,
  };
  fs.writeFileSync(MT5_CONFIG_FILE, JSON.stringify(merged, null, 2), "utf8");
  mt5ManualCfgSyncCounter = 0; // Push updated manualAutoSl immediately on next MT5 poll
  return merged;
}

let mt5LastSentManualCfg = "";
let mt5ManualCfgSyncCounter = 0;

function addMt5Log(entry) {
  mt5ExecLogs.unshift({ time: new Date().toISOString(), ...entry });
  if (mt5ExecLogs.length > 50) mt5ExecLogs.length = 50;
  try { fs.writeFileSync(MT5_LOG_FILE, JSON.stringify(mt5ExecLogs, null, 2), "utf8"); } catch (_) {}
}

const DEFAULT_TG_CONFIG = {
  enabled: false,
  botToken: "",
  chatId: "",
  notifyEntry: true,
  notifyBe: true,
  notifyTrail: true,
  notifyClose: true,
};

const DEFAULT_NTFY_CONFIG = {
  enabled: false,
  topic: "",
  serverUrl: "https://ntfy.sh",
  notifyEntry: true,
  notifyBe: true,
  notifyTrail: true,
  notifyClose: true,
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".csv": "text/csv; charset=utf-8",
};

fs.mkdirSync(LOGS_DIR, { recursive: true });
fs.mkdirSync(HISTORY_CACHE_DIR, { recursive: true });

function loadSavedTrades() {
  try {
    if (!fs.existsSync(TRADES_JSON)) return {};
    const parsed = JSON.parse(fs.readFileSync(TRADES_JSON, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    console.warn("Could not read trades_history.json, starting fresh:", err.message);
    return {};
  }
}

function fmtIso(sec) {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function csvEsc(v) {
  return `"${String(v ?? "").replace(/"/g, '""')}"`;
}

function writeTradesFiles(tradesMap) {
  const list = Object.values(tradesMap).sort((a, b) => (b.entryTime || 0) - (a.entryTime || 0));
  fs.writeFileSync(TRADES_JSON, JSON.stringify(tradesMap, null, 2), "utf8");

  const header = [
    "Trade ID", "Status", "Coin", "TF", "Mode", "Source", "Side",
    "Entry Time", "Exit Time", "Duration (min)",
    "Entry Price", "Exit/Live Price", "SL", "TP",
    "Qty (Lot)", "Notional ($)", "SL Risk ($)", "Fee ($)",
    "Reason", "Move (%)", "R Multiple", "Net PnL ($)", "Saved At",
  ];
  const lines = [header.join(",")];
  for (const t of list) {
    lines.push([
      t.id,
      t.status,
      t.symbol,
      t.tf,
      t.strategyMode,
      t.source,
      t.dir,
      fmtIso(t.entryTime),
      t.status === "OPEN" ? "LIVE" : fmtIso(t.exitTime),
      t.durationMin ?? "",
      t.entry ?? "",
      t.exit ?? "",
      t.sl ?? "",
      t.tp ?? "",
      t.qty ?? "",
      t.notionalUsd !== undefined && t.notionalUsd !== null ? Number(t.notionalUsd).toFixed(2) : "",
      t.riskUsd !== undefined && t.riskUsd !== null ? Number(t.riskUsd).toFixed(2) : "",
      t.fee !== undefined && t.fee !== null ? Number(t.fee).toFixed(4) : "",
      t.reason ?? "",
      t.pctMove !== undefined && t.pctMove !== null ? Number(t.pctMove).toFixed(3) : "",
      t.rMult !== undefined && t.rMult !== null ? Number(t.rMult).toFixed(3) : "",
      t.pnl !== undefined && t.pnl !== null ? Number(t.pnl).toFixed(2) : "",
      t.savedAt ?? "",
    ].map(csvEsc).join(","));
  }
  fs.writeFileSync(TRADES_CSV, lines.join("\n") + "\n", "utf8");
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch (err) { reject(err); }
    });
    req.on("error", reject);
  });
}

function loadTelegramConfig() {
  try {
    if (fs.existsSync(TG_CONFIG_FILE)) {
      return { ...DEFAULT_TG_CONFIG, ...JSON.parse(fs.readFileSync(TG_CONFIG_FILE, "utf8")) };
    }
    // Optional fallback: prefill from ../config.json if user already configured Telegram there
    const parentCfgPath = path.join(ROOT, "..", "config.json");
    if (fs.existsSync(parentCfgPath)) {
      const p = JSON.parse(fs.readFileSync(parentCfgPath, "utf8"));
      if (p.telegram_bot_token || p.telegram_chat_id) {
        return {
          ...DEFAULT_TG_CONFIG,
          botToken: String(p.telegram_bot_token || "").trim(),
          chatId: String(p.telegram_chat_id || "").trim(),
        };
      }
    }
  } catch (_) {}
  return { ...DEFAULT_TG_CONFIG };
}

function saveTelegramConfig(cfg) {
  const merged = {
    ...DEFAULT_TG_CONFIG,
    ...cfg,
    botToken: String(cfg.botToken || "").trim(),
    chatId: String(cfg.chatId || "").trim(),
  };
  fs.writeFileSync(TG_CONFIG_FILE, JSON.stringify(merged, null, 2), "utf8");
  return merged;
}

function sendTelegramMessage(botToken, chatId, text) {
  return new Promise((resolve, reject) => {
    if (!botToken || !chatId) return reject(new Error("Bot Token and Chat ID are required."));
    const payload = JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
    const req = https.request(
      {
        hostname: "api.telegram.org",
        path: `/bot${encodeURIComponent(botToken)}/sendMessage`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: 10000,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => { data += chunk; });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(data || "{}");
            if (parsed.ok) resolve(parsed);
            else reject(new Error(parsed.description || `Telegram HTTP ${res.statusCode}`));
          } catch (err) {
            reject(new Error(`Invalid Telegram response (${res.statusCode})`));
          }
        });
      }
    );
    req.on("timeout", () => { req.destroy(new Error("Telegram request timed out")); });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function loadNtfyConfig() {
  try {
    if (fs.existsSync(NTFY_CONFIG_FILE)) {
      return { ...DEFAULT_NTFY_CONFIG, ...JSON.parse(fs.readFileSync(NTFY_CONFIG_FILE, "utf8")) };
    }
  } catch (_) {}
  return { ...DEFAULT_NTFY_CONFIG };
}

function saveNtfyConfig(cfg) {
  const merged = {
    ...DEFAULT_NTFY_CONFIG,
    ...cfg,
    topic: String(cfg.topic || "").trim().replace(/[^a-zA-Z0-9_-]/g, ""),
    serverUrl: String(cfg.serverUrl || "https://ntfy.sh").trim().replace(/\/+$/, ""),
  };
  fs.writeFileSync(NTFY_CONFIG_FILE, JSON.stringify(merged, null, 2), "utf8");
  return merged;
}

function sendNtfyMessage(serverUrl, topic, title, message, priority = "high", tags = "") {
  return new Promise((resolve, reject) => {
    const cleanTopic = String(topic || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
    if (!cleanTopic) return reject(new Error("Topic name is required (letters, numbers, - or _)."));
    let parsedUrl;
    try {
      parsedUrl = new URL(`${(serverUrl || "https://ntfy.sh").replace(/\/+$/, "")}/${encodeURIComponent(cleanTopic)}`);
    } catch (_) {
      return reject(new Error("Invalid ntfy server URL."));
    }
    const client = parsedUrl.protocol === "http:" ? http : https;
    const bodyBuf = Buffer.from(String(message || ""), "utf8");
    const safeTitle = String(title || "SuperTrend Pro v2").replace(/[^\x20-\x7E]/g, "");
    const headers = {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": bodyBuf.length,
      Title: safeTitle,
      Priority: priority || "high",
    };
    if (tags) headers.Tags = tags;

    const req = client.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === "http:" ? 80 : 443),
        path: parsedUrl.pathname,
        method: "POST",
        family: 4,
        headers,
        timeout: 10000,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => { data += chunk; });
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve({ ok: true, status: res.statusCode });
          else reject(new Error(`ntfy HTTP ${res.statusCode}: ${data.slice(0, 120)}`));
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("ntfy request timed out")));
    req.on("error", reject);
    req.write(bodyBuf);
    req.end();
  });
}

// Initialize empty CSV/JSON files on startup if not present
if (!fs.existsSync(TRADES_JSON) || !fs.existsSync(TRADES_CSV)) {
  writeTradesFiles(loadSavedTrades());
}

http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
  const urlPath = parsedUrl.pathname;

  // API: Sync trades into persistent JSON + CSV files
  if (urlPath === "/api/trades/sync" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const incoming = Array.isArray(body.trades) ? body.trades : [];
      const tradesMap = loadSavedTrades();
      const nowIso = new Date().toISOString();
      let added = 0;
      let updated = 0;

      for (const t of incoming) {
        if (!t || !t.id || !t.symbol) continue;
        const prev = tradesMap[t.id];
        if (!prev) {
          tradesMap[t.id] = { ...t, savedAt: nowIso };
          added++;
          console.log(`[TRADE SAVED] ${t.status} ${t.symbol} ${t.dir} (${t.source || "ST"}) @ ${t.entry} | PnL: ${t.pnl ?? 0}`);
        } else {
          // Do not downgrade CLOSED back to OPEN
          if (prev.status === "CLOSED" && t.status === "OPEN") continue;
          const statusChanged = prev.status !== t.status;
          const meaningfulChange =
            statusChanged ||
            prev.exitTime !== t.exitTime ||
            prev.reason !== t.reason ||
            prev.sl !== t.sl ||
            (t.status === "CLOSED" && prev.pnl !== t.pnl);
          if (meaningfulChange) {
            tradesMap[t.id] = { ...prev, ...t, savedAt: nowIso };
            updated++;
            if (statusChanged && t.status === "CLOSED") {
              console.log(`[TRADE CLOSED] ${t.symbol} ${t.dir} (${t.reason}) @ ${t.exit} | PnL: ${t.pnl >= 0 ? "+" : ""}$${Number(t.pnl).toFixed(2)}`);
            }
          }
        }
      }

      if (added > 0 || updated > 0) {
        writeTradesFiles(tradesMap);
      }

      return sendJson(res, 200, {
        ok: true,
        totalSaved: Object.keys(tradesMap).length,
        added,
        updated,
        csvPath: TRADES_CSV,
        jsonPath: TRADES_JSON,
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // API: List all saved trades
  if (urlPath === "/api/trades" && req.method === "GET") {
    const tradesMap = loadSavedTrades();
    const list = Object.values(tradesMap).sort((a, b) => (b.entryTime || 0) - (a.entryTime || 0));
    return sendJson(res, 200, { ok: true, total: list.length, trades: list, csvPath: TRADES_CSV, jsonPath: TRADES_JSON });
  }

  // API: ntfy.sh config get/save + send + test
  if (urlPath === "/api/ntfy/config" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, config: loadNtfyConfig() });
  }
  if (urlPath === "/api/ntfy/config" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const saved = saveNtfyConfig(body || {});
      return sendJson(res, 200, { ok: true, config: saved });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (urlPath === "/api/ntfy/test" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const saved = loadNtfyConfig();
      const topic = String(body.topic || saved.topic || "").trim();
      const serverUrl = String(body.serverUrl || saved.serverUrl || "https://ntfy.sh").trim();
      await sendNtfyMessage(
        serverUrl,
        topic,
        "SuperTrend Pro v2 Connected!",
        "Phone push alerts are active!\n• New BUY & SELL Entries\n• Move SL -> BE+\n• Trail SL Updates\n• Trade Closed & Final PnL",
        "high",
        "white_check_mark,chart_with_upwards_trend"
      );
      console.log(`[NTFY] Test push sent to topic "${topic}".`);
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      console.warn("[NTFY] Test failed:", err.message);
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (urlPath === "/api/ntfy/send" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const saved = loadNtfyConfig();
      const topic = String(body.topic || saved.topic || "").trim();
      const serverUrl = String(body.serverUrl || saved.serverUrl || "https://ntfy.sh").trim();
      await sendNtfyMessage(serverUrl, topic, body.title, body.message, body.priority, body.tags);
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      console.warn("[NTFY] Send failed:", err.message);
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // API: Telegram config get/save + send + test
  if (urlPath === "/api/telegram/config" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, config: loadTelegramConfig() });
  }
  if (urlPath === "/api/telegram/config" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const saved = saveTelegramConfig(body || {});
      return sendJson(res, 200, { ok: true, config: saved });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (urlPath === "/api/telegram/test" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const saved = loadTelegramConfig();
      const token = String(body.botToken || saved.botToken || "").trim();
      const chatId = String(body.chatId || saved.chatId || "").trim();
      const testText =
        `✅ <b>SuperTrend Pro v2 Connected!</b>\n` +
        `Telegram alerts are active for:\n` +
        `• 🟢/🔴 New BUY &amp; SELL Entries\n` +
        `• 🛡️ Move SL → BE+ Alerts\n` +
        `• 📐 Trailing SL Updates\n` +
        `• ✅ Trade Closed &amp; Final PnL`;
      await sendTelegramMessage(token, chatId, testText);
      console.log("[TELEGRAM] Test message sent successfully.");
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      console.warn("[TELEGRAM] Test failed:", err.message);
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (urlPath === "/api/telegram/send" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const saved = loadTelegramConfig();
      const token = String(body.botToken || saved.botToken || "").trim();
      const chatId = String(body.chatId || saved.chatId || "").trim();
      const text = String(body.text || "").trim();
      if (!text) return sendJson(res, 400, { ok: false, error: "Empty message" });
      await sendTelegramMessage(token, chatId, text);
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      console.warn("[TELEGRAM] Send failed:", err.message);
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // API: XM MT5 Auto-Trade Bridge
  if (urlPath === "/api/mt5/config" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, config: loadMt5Config() });
  }
  if (urlPath === "/api/mt5/config" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const saved = saveMt5Config(body || {});
      console.log(`[MT5] Config updated: enabled=${saved.enabled}, risk=$${saved.maxRiskUsd}, maxSpread=${saved.maxSpreadPctOfSl}%`);
      return sendJson(res, 200, { ok: true, config: saved });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (urlPath === "/api/mt5/status" && req.method === "GET") {
    const ageSec = mt5LastHeartbeat ? Math.round((Date.now() - mt5LastHeartbeat) / 1000) : null;
    const connected = ageSec !== null && ageSec <= 15;
    return sendJson(res, 200, {
      ok: true,
      connected,
      lastHeartbeatSecAgo: ageSec,
      account: mt5AccountInfo,
      quotes: mt5Quotes,
      positions: connected ? mt5Positions : {},
      pendingCount: mt5Queue.length,
      logs: mt5ExecLogs.slice(0, 30),
      config: loadMt5Config(),
    });
  }
  if (urlPath === "/api/mt5/command" && req.method === "POST") {
    try {
      const cfg = loadMt5Config();
      const body = await readJsonBody(req);
      if (!cfg.enabled) return sendJson(res, 200, { ok: true, skipped: "MT5 Auto-Trade disabled" });
      const mt5Online = mt5LastHeartbeat > 0 && Date.now() - mt5LastHeartbeat <= 15000;
      if (!mt5Online) return sendJson(res, 200, { ok: true, skipped: "MT5 EA not connected" });
      const feedSource = String(body.feedSource || "").toUpperCase();
      if (feedSource !== "XM_MT5") return sendJson(res, 200, { ok: true, skipped: "Binance fallback signal blocked from XM auto-trade" });
      const evTime = Number(body.eventTime) || 0;
      const latestBarTime = Number(body.latestBarTime) || 0;
      const tfStr = String(body.tf || mt5WantedTfs.tf || "5m");
      const tfSec = tfStr === "5m" ? 300 : tfStr === "15m" ? 900 : tfStr === "4h" ? 14400 : 3600;
      if (evTime > 0 && latestBarTime > 0 && latestBarTime - evTime > tfSec * 2) {
        return sendJson(res, 200, { ok: true, skipped: "Historical backtest event blocked from XM auto-trade" });
      }
      const id = String(body.id || `cmd-${Date.now()}`).replace(/[|\r\n]/g, "_");
      const action = String(body.action || "").toUpperCase();
      const symbol = String(body.symbol || "").toUpperCase();
      if (!action || !symbol) return sendJson(res, 400, { ok: false, error: "Missing action or symbol" });
      if (!cfg.allowedSymbols.includes(symbol)) return sendJson(res, 200, { ok: true, skipped: "Symbol not enabled for MT5" });
      if (mt5ProcessedIds.has(id)) return sendJson(res, 200, { ok: true, duplicate: true });

      const cmd = {
        id,
        action,
        symbol,
        sl: Number(body.sl) || 0,
        tp: Number(body.tp) || 0,
        riskUsd: Number(body.riskUsd) || cfg.maxRiskUsd,
        maxSpreadPct: cfg.maxSpreadPctOfSl,
        createdAt: Date.now(),
      };
      mt5ProcessedIds.add(id);
      if (mt5ProcessedIds.size > 500) {
        const first = mt5ProcessedIds.values().next().value;
        mt5ProcessedIds.delete(first);
      }
      mt5Queue.push(cmd);
      if (mt5Queue.length > 30) mt5Queue.shift();
      console.log(`[MT5 QUEUE] ${cmd.action} ${cmd.symbol} | SL=${cmd.sl} | Risk=$${cmd.riskUsd}`);
      return sendJson(res, 200, { ok: true, queued: cmd });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  // User-triggered button: Set/tighten SL of open manual XM trades to 5m or 15m SuperTrend line
  if (urlPath === "/api/mt5/manual-st-sl" && req.method === "POST") {
    try {
      const mt5Online = mt5LastHeartbeat > 0 && Date.now() - mt5LastHeartbeat <= 15000;
      if (!mt5Online) {
        return sendJson(res, 200, { ok: false, error: "MT5 EA is offline. Attach SuperTrendV2_XM_Bridge on MT5." });
      }
      const body = await readJsonBody(req);
      const tf = String(body.tf || "15m").toLowerCase() === "5m" ? "5m" : "15m";
      const action = tf === "5m" ? "MANUAL_ST5_SL" : "MANUAL_ST15_SL";
      const symbol = String(body.symbol || "ALL").toUpperCase().replace(/[|\r\n]/g, "");
      const stPeriod = Math.max(2, parseInt(body.stPeriod, 10) || 10);
      const stMult = Math.max(0.5, parseFloat(body.stMult) || 3.0);
      const id = `manst-${tf}-${Date.now()}`;
      const cmd = {
        id,
        action,
        symbol: symbol || "ALL",
        sl: stPeriod,
        tp: stMult,
        riskUsd: 0,
        maxSpreadPct: 0,
        createdAt: Date.now(),
      };
      mt5Queue.push(cmd);
      if (mt5Queue.length > 30) mt5Queue.shift();
      console.log(`[MT5 QUEUE] ${action} (${cmd.symbol}) | ${tf} ST(${stPeriod}, ${stMult})`);
      return sendJson(res, 200, { ok: true, id, tf, queued: cmd });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  // Toggle continuous Auto-Trailing SL for manual XM trades ("off" | "5m" | "15m")
  if (urlPath === "/api/mt5/manual-auto-sl" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const curCfg = loadMt5Config();
      const rawMode = String(body.mode || "off").toLowerCase();
      const mode = rawMode === "5m" || rawMode === "15m" ? rawMode : "off";
      const stPeriod = Math.max(2, parseInt(body.stPeriod, 10) || curCfg.manualStPeriod || 10);
      const stMult = Math.max(0.5, parseFloat(body.stMult) || curCfg.manualStMult || 3.0);
      const saved = saveMt5Config({
        ...curCfg,
        manualAutoSl: mode,
        manualStPeriod: stPeriod,
        manualStMult: stMult,
      });
      console.log(`[MT5 MANUAL AUTO-SL] Mode=${mode.toUpperCase()} | ST(${stPeriod}, ${stMult})`);

      // Also fire an immediate 1-shot SL snap when turned ON while MT5 is online
      let immediateId = null;
      const mt5Online = mt5LastHeartbeat > 0 && Date.now() - mt5LastHeartbeat <= 15000;
      if ((mode === "5m" || mode === "15m") && mt5Online) {
        immediateId = `manst-${mode}-${Date.now()}`;
        mt5Queue.push({
          id: immediateId,
          action: mode === "5m" ? "MANUAL_ST5_SL" : "MANUAL_ST15_SL",
          symbol: "ALL",
          sl: stPeriod,
          tp: stMult,
          riskUsd: 0,
          maxSpreadPct: 0,
          createdAt: Date.now(),
        });
      }
      return sendJson(res, 200, { ok: true, mode, id: immediateId, config: saved });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  // Plain-text poll endpoint for MQL5 EA (GET or POST with live Bid/Ask quotes & open XM positions)
  if (urlPath === "/api/mt5/poll" && (req.method === "GET" || req.method === "POST")) {
    mt5LastHeartbeat = Date.now();
    if (req.method === "POST") {
      try {
        const rawBody = await readTextBody(req);
        parseMt5Telemetry(rawBody);
      } catch (_) {}
    }
    const q = parsedUrl.searchParams;
    if (q.get("login")) {
      mt5AccountInfo = {
        mode: q.get("mode") || "DEMO",
        login: q.get("login") || "",
        balance: q.get("balance") || "",
        equity: q.get("equity") || "",
        server: q.get("server") || "",
      };
    }
    // Drop stale entry commands older than 5 minutes so EA never opens late trades
    const now = Date.now();
    mt5Queue = mt5Queue.filter((c) => now - c.createdAt < 5 * 60 * 1000);
    const lines = mt5Queue.map(
      (c) => `CMD|${c.id}|${c.action}|${c.symbol}|${c.sl}|${c.tp}|${c.riskUsd}|${c.maxSpreadPct}`
    );
    // Track CLOSE / MODIFY_SL commands in-flight so transient timeout/connection errors can auto-retry
    for (const [id, info] of mt5InFlightCmds.entries()) {
      if (now - info.sentAt > 5 * 60 * 1000) mt5InFlightCmds.delete(id);
    }
    for (const c of mt5Queue) {
      if (c.action === "CLOSE" || c.action === "MODIFY_SL") {
        const prev = mt5InFlightCmds.get(c.id);
        mt5InFlightCmds.set(c.id, { cmd: c, retries: prev ? prev.retries : 0, sentAt: now });
      }
    }
    // Clear queue once delivered (EA will ack result)
    mt5Queue = [];

    // Keep EA's Manual Auto-SL setting synced on config change & periodic heartbeat (survives EA re-attach)
    const activeMt5Cfg = loadMt5Config();
    const manualCfgLine = `MANUAL_CFG|${activeMt5Cfg.manualAutoSl || "off"}|${activeMt5Cfg.manualStPeriod || 10}|${activeMt5Cfg.manualStMult || 3.0}`;
    if (manualCfgLine !== mt5LastSentManualCfg || mt5ManualCfgSyncCounter % 15 === 0) {
      lines.unshift(manualCfgLine);
      mt5LastSentManualCfg = manualCfgLine;
    }
    mt5ManualCfgSyncCounter++;

    // Request live XM MT5 candles (GOLD & US500 prioritized + round-robin so no symbol starves)
    const wantedList = [mt5WantedTfs.tf];
    if (mt5WantedTfs.htf && mt5WantedTfs.htf !== mt5WantedTfs.tf) wantedList.push(mt5WantedTfs.htf);
    let fullSentThisPoll = 0;
    let deltaSentThisPoll = 0;
    const totalSyms = MT5_FEED_SYMBOLS.length;
    // Always prioritize BTC if missing, then round-robin active symbols
    const ordered = [];
    for (const prio of ["BTCUSDT"]) {
      if (!MT5_FEED_SYMBOLS.includes(prio)) continue;
      const hasMain = mt5CandleStore[`${prio}|${mt5WantedTfs.tf}`]?.candles?.length >= 50;
      if (!hasMain) ordered.push(prio);
    }
    for (let i = 0; i < totalSyms; i++) {
      const s = MT5_FEED_SYMBOLS[(mt5SyncCursor + i) % totalSyms];
      if (!ordered.includes(s)) ordered.push(s);
    }
    mt5SyncCursor = (mt5SyncCursor + 1) % totalSyms;

    for (const sym of ordered) {
      for (const tf of wantedList) {
        const key = `${sym}|${tf}`;
        const entry = mt5CandleStore[key];
        const lastSent = mt5SyncLastSent[key] || 0;
        const hasFull = entry && entry.candles && entry.candles.length >= 50;
        if (!hasFull && now - lastSent >= 15000 && fullSentThisPoll < 4) {
          lines.push(`SYNC|${sym}|${tf}|full`);
          mt5SyncLastSent[key] = now;
          fullSentThisPoll++;
        } else if (hasFull && now - entry.updatedAt >= 10000 && now - lastSent >= 8000 && deltaSentThisPoll < 6) {
          lines.push(`SYNC|${sym}|${tf}|delta`);
          mt5SyncLastSent[key] = now;
          deltaSentThisPoll++;
        }
      }
    }

    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(lines.length ? lines.join("\n") : "NONE");
  }
  // Receive live OHLCV candles pushed from XM MT5 EA (plain CSV: time,o,h,l,c,v)
  if (urlPath === "/api/mt5/candles" && req.method === "POST") {
    try {
      const q = parsedUrl.searchParams;
      const sym = String(q.get("symbol") || "").toUpperCase();
      const tf = String(q.get("tf") || "1h");
      const xmSym = String(q.get("xmSym") || sym);
      const mode = String(q.get("mode") || "full").toLowerCase();
      const qBid = parseFloat(q.get("bid") || "0");
      const qAsk = parseFloat(q.get("ask") || "0");
      if (!sym) return sendJson(res, 400, { ok: false, error: "Missing symbol" });
      if (qBid > 0 && qAsk > 0) {
        const spread = Math.max(0, qAsk - qBid);
        mt5Quotes[sym] = {
          ...(mt5Quotes[sym] || {}),
          symbol: sym,
          xmSymbol: xmSym,
          bid: qBid,
          ask: qAsk,
          spread,
          spreadPct: (spread / qBid) * 100,
          updatedAt: Date.now(),
        };
      }
      const rawText = await readTextBody(req);
      const incoming = parseCsvCandles(rawText);
      if (!incoming.length) return sendJson(res, 200, { ok: true, count: 0 });
      const key = `${sym}|${tf}`;
      const prev = mt5CandleStore[key]?.candles || [];
      const candles = mode === "delta" && prev.length ? upsertCandleSeries(prev, incoming, MT5_MAX_CANDLES) : incoming.slice(-MT5_MAX_CANDLES);
      mt5CandleStore[key] = { candles, updatedAt: Date.now(), xmSymbol: xmSym };
      if (mode === "full") {
        console.log(`[MT5 CANDLES] Synced ${candles.length} bars for ${sym} (${xmSym}) ${tf}`);
      }
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(`OK|${candles.length}`);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  // Serve MT5 live candles (with Yahoo Finance preview fallback when MT5 EA is offline)
  if (urlPath === "/api/mt5/candles" && req.method === "GET") {
    const q = parsedUrl.searchParams;
    const sym = String(q.get("symbol") || "").toUpperCase();
    const tf = String(q.get("tf") || "1h");
    const htf = String(q.get("htf") || "4h");
    if (!sym) return sendJson(res, 400, { ok: false, error: "Missing symbol" });
    mt5WantedTfs = { tf, htf };

    const mainEntry = mt5CandleStore[`${sym}|${tf}`];
    const htfEntry = mt5CandleStore[`${sym}|${htf}`];
    const mt5Fresh = mainEntry && mainEntry.candles.length >= 20 && Date.now() - mainEntry.updatedAt < 120000;

    if (mt5Fresh) {
      return sendJson(res, 200, {
        ok: true,
        symbol: sym,
        xmSymbol: mainEntry.xmSymbol || sym,
        source: "XM_MT5",
        updatedAt: mainEntry.updatedAt,
        quote: mt5Quotes[sym] || null,
        position: mt5Positions[sym] || null,
        candles: mainEntry.candles,
        htfCandles: htfEntry?.candles?.length ? htfEntry.candles : [],
      });
    }

    if (sym.endsWith("USDT")) {
      return sendJson(res, 200, {
        ok: true,
        symbol: sym,
        xmSymbol: sym,
        source: "FALLBACK_BINANCE",
        updatedAt: Date.now(),
        candles: [],
        htfCandles: [],
      });
    }

    const [fbMain, fbHtf] = await Promise.all([
      fetchYahooCandles(sym, tf),
      fetchYahooCandles(sym, htf),
    ]);
    return sendJson(res, 200, {
      ok: true,
      symbol: sym,
      xmSymbol: YAHOO_FALLBACK_MAP[sym] || sym,
      source: fbMain.length ? "YAHOO_PREVIEW" : "WAITING_MT5",
      updatedAt: Date.now(),
      candles: fbMain,
      htfCandles: fbHtf,
    });
  }
  if (urlPath === "/api/mt5/ack" && req.method === "GET") {
    const q = parsedUrl.searchParams;
    const entry = {
      id: q.get("id") || "",
      action: q.get("action") || "",
      symbol: q.get("symbol") || "",
      status: q.get("status") || "INFO",
      lot: q.get("lot") || "",
      spreadPct: q.get("spreadPct") || "",
      msg: q.get("msg") || "",
    };
    addMt5Log(entry);
    console.log(`[MT5 ACK] ${entry.status} ${entry.action} ${entry.symbol} | Lot=${entry.lot} | ${entry.msg}`);

    const tracked = entry.id ? mt5InFlightCmds.get(entry.id) : null;
    const isTransientErr =
      entry.status === "ERROR" &&
      (entry.action === "CLOSE" || entry.action === "MODIFY_SL") &&
      /timeout|no connection|requote|busy|off quotes/i.test(entry.msg);

    if (tracked && isTransientErr && tracked.retries < MT5_MAX_RETRIES) {
      tracked.retries += 1;
      tracked.cmd.createdAt = Date.now();
      mt5Queue.push(tracked.cmd);
      if (mt5Queue.length > 30) mt5Queue.shift();
      console.log(
        `[MT5 RETRY] ${tracked.cmd.action} ${tracked.cmd.symbol} (${tracked.retries}/${MT5_MAX_RETRIES}) after: ${entry.msg}`
      );
    } else if (entry.id) {
      mt5InFlightCmds.delete(entry.id);
    }

    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("OK");
  }

  // API: Local Disk Historical Candle Cache (Oct 1+ Backtest fast loader)
  if (urlPath === "/api/history/cache" && req.method === "GET") {
    const q = parsedUrl.searchParams;
    const sym = String(q.get("symbol") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const tf = String(q.get("tf") || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!sym || !tf) return sendJson(res, 400, { ok: false, error: "Missing symbol or tf" });
    const fp = path.join(HISTORY_CACHE_DIR, `${sym}_${tf}.json`);
    if (!fs.existsSync(fp)) return sendJson(res, 200, { ok: true, rows: [] });
    try {
      const rows = JSON.parse(fs.readFileSync(fp, "utf8"));
      return sendJson(res, 200, { ok: true, rows: Array.isArray(rows) ? rows : [] });
    } catch (_) {
      return sendJson(res, 200, { ok: true, rows: [] });
    }
  }
  if (urlPath === "/api/history/cache" && req.method === "POST") {
    try {
      const q = parsedUrl.searchParams;
      const sym = String(q.get("symbol") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      const tf = String(q.get("tf") || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      if (!sym || !tf) return sendJson(res, 400, { ok: false, error: "Missing symbol or tf" });
      const body = await readJsonBody(req);
      const incoming = Array.isArray(body.rows) ? body.rows : [];
      const fp = path.join(HISTORY_CACHE_DIR, `${sym}_${tf}.json`);
      const map = new Map();
      if (fs.existsSync(fp)) {
        try {
          const prev = JSON.parse(fs.readFileSync(fp, "utf8"));
          if (Array.isArray(prev)) {
            for (const r of prev) if (Array.isArray(r) && r[0] > 0) map.set(r[0], r);
          }
        } catch (_) {}
      }
      for (const r of incoming) {
        if (Array.isArray(r) && Number(r[0]) > 0) map.set(Number(r[0]), r);
      }
      const merged = Array.from(map.values()).sort((a, b) => a[0] - b[0]);
      const capped = merged.length > 40000 ? merged.slice(-40000) : merged;
      fs.writeFileSync(fp, JSON.stringify(capped), "utf8");
      return sendJson(res, 200, { ok: true, total: capped.length });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  // API: Download full persistent CSV log
  if (urlPath === "/api/trades/csv" && req.method === "GET") {
    if (!fs.existsSync(TRADES_CSV)) writeTradesFiles(loadSavedTrades());
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="trades_history.csv"',
      "Cache-Control": "no-store",
    });
    return fs.createReadStream(TRADES_CSV).pipe(res);
  }

  // Static files
  const filePath = path.resolve(ROOT, urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, ""));
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); return res.end("Forbidden"); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not Found"); }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-store, no-cache, must-revalidate",
    });
    res.end(data);
  });
}).listen(PORT, "0.0.0.0", () => {
  console.log("====================================================");
  console.log("  SuperTrend Pro v2 — 8-Asset Scanner (Crypto + GOLD + US500)");
  console.log(`  PC URL     : http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const k of Object.keys(nets)) {
    for (const n of nets[k] || []) if (n.family === "IPv4" && !n.internal) console.log(`  Phone URL  : http://${n.address}:${PORT}`);
  }
  console.log(`  Trade Logs : ${TRADES_CSV}`);
  console.log("====================================================");
});
