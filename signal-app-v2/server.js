const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const os = require("os");

const PORT = process.env.PORT || 3051;
const ROOT = __dirname;
const LOGS_DIR = path.join(ROOT, "logs");
const TRADES_JSON = path.join(LOGS_DIR, "trades_history.json");
const TRADES_CSV = path.join(LOGS_DIR, "trades_history.csv");
const TG_CONFIG_FILE = path.join(LOGS_DIR, "telegram_config.json");
const NTFY_CONFIG_FILE = path.join(LOGS_DIR, "ntfy_config.json");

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
  const urlPath = (req.url || "/").split("?")[0];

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
    res.writeHead(200, { "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream" });
    res.end(data);
  });
}).listen(PORT, "0.0.0.0", () => {
  console.log("====================================================");
  console.log("  SuperTrend Pro v2 — 6-Coin Scanner Running!");
  console.log(`  PC URL     : http://localhost:${PORT}`);
  const nets = os.networkInterfaces();
  for (const k of Object.keys(nets)) {
    for (const n of nets[k] || []) if (n.family === "IPv4" && !n.internal) console.log(`  Phone URL  : http://${n.address}:${PORT}`);
  }
  console.log(`  Trade Logs : ${TRADES_CSV}`);
  console.log("====================================================");
});
