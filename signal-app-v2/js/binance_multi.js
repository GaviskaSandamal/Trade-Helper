// ============================================================================
// Multi-Coin Binance Live Feed (Futures primary, Spot fallback + Auto-Refresh)
// ============================================================================

const ENDPOINTS = [
  { name: "Binance Futures", rest: "https://fapi.binance.com/fapi/v1/klines", ws: "wss://fstream.binance.com/stream" },
  { name: "Binance Spot", rest: "https://api.binance.com/api/v3/klines", ws: "wss://stream.binance.com:9443/stream" },
];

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

export class MultiCoinBinanceFeed {
  constructor({ symbols, tf = "5m", htfTf = "15m", refreshSec = 10, onUpdate, onStatus }) {
    this.symbols = symbols.map((s) => s.toUpperCase());
    this.binanceSymbols = this.symbols.filter((s) => s.endsWith("USDT"));
    this.mt5Symbols = this.symbols.filter((s) => !s.endsWith("USDT"));
    this.tf = tf;
    this.htfTf = htfTf;
    this.refreshSec = refreshSec;
    this.onUpdate = onUpdate;
    this.onStatus = onStatus;

    this.data = {};
    for (const s of this.symbols) this.data[s] = { candles: [], htfCandles: [], source: "" };

    this.ws = null;
    this.endpointIdx = 0;
    this.reconnectTimer = null;
    this.refreshTimer = null;
    this.isRefreshing = false;
    this.stopped = false;
  }

  async start() {
    this.stopped = false;
    this.onStatus("CONNECTING", `Loading ${this.symbols.length} coins from Binance...`);

    let loaded = false;
    for (let idx = 0; idx < ENDPOINTS.length; idx++) {
      try {
        this.endpointIdx = idx;
        await this._fetchAllRest(ENDPOINTS[idx]);
        loaded = true;
        this.onStatus("LIVE", `${ENDPOINTS[idx].name} • ${this.symbols.length} Coins Live`);
        break;
      } catch (err) {
        console.warn(`Endpoint ${ENDPOINTS[idx].name} failed:`, err);
      }
    }

    if (!loaded) {
      this.onStatus("ERROR", "Cannot reach Binance API.");
      return;
    }

    this.onUpdate(this.data, null, false);
    this.connectWS();
    this.startAutoRefresh();
  }

  async _fetchAllRest(ep) {
    const nowMs = Date.now();
    const needBinance = [];

    // 1. Try XM MT5 live candles first for ALL symbols (exact XM prices & SL)
    await Promise.all(
      this.symbols.map(async (sym) => {
        try {
          const res = await fetch(
            `./api/mt5/candles?symbol=${encodeURIComponent(sym)}&tf=${encodeURIComponent(this.tf)}&htf=${encodeURIComponent(this.htfTf)}`,
            { cache: "no-store" }
          );
          if (res.ok) {
            const json = await res.json();
            if (json.ok && json.source === "XM_MT5" && Array.isArray(json.candles) && json.candles.length >= 20) {
              this.data[sym] = {
                candles: json.candles,
                htfCandles: Array.isArray(json.htfCandles) ? json.htfCandles : [],
                source: "XM_MT5",
                xmSymbol: json.xmSymbol || sym,
                quote: json.quote || null,
                position: json.position || null,
              };
              return;
            }
            if (!sym.endsWith("USDT") && json.ok && Array.isArray(json.candles) && json.candles.length) {
              this.data[sym] = {
                candles: json.candles,
                htfCandles: Array.isArray(json.htfCandles) ? json.htfCandles : [],
                source: json.source || "YAHOO_PREVIEW",
                xmSymbol: json.xmSymbol || sym,
              };
              return;
            }
          }
        } catch (err) {
          console.warn(`MT5 candle fetch failed for ${sym}:`, err);
        }
        if (sym.endsWith("USDT")) needBinance.push(sym);
      })
    );

    // 2. Automatic Binance fallback for any crypto coin where XM MT5 candles are offline/not yet synced
    for (let i = 0; i < needBinance.length; i += 2) {
      const batch = needBinance.slice(i, i + 2);
      await Promise.all(
        batch.map(async (sym) => {
          const [mRes, hRes] = await Promise.all([
            fetch(`${ep.rest}?symbol=${sym}&interval=${this.tf}&limit=800`, { cache: "no-store" }),
            fetch(`${ep.rest}?symbol=${sym}&interval=${this.htfTf}&limit=300`, { cache: "no-store" }),
          ]);
          if (!mRes.ok || !hRes.ok) throw new Error(`HTTP ${mRes.status}/${hRes.status}`);
          const [mRaw, hRaw] = await Promise.all([mRes.json(), hRes.json()]);
          this.data[sym] = {
            candles: mRaw.map((k) => parseRestKline(k, nowMs)),
            htfCandles: hRaw.map((k) => parseRestKline(k, nowMs)),
            source: ep.name,
          };
        })
      );
    }
  }

  connectWS() {
    if (this.stopped || !this.binanceSymbols.length) return;
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
    }
    const ep = ENDPOINTS[this.endpointIdx];
    const streams = this.binanceSymbols
      .flatMap((s) => {
        const low = s.toLowerCase();
        return [`${low}@kline_${this.tf}`, `${low}@kline_${this.htfTf}`];
      })
      .join("/");

    this.ws = new WebSocket(`${ep.ws}?streams=${streams}`);
    this.ws.onopen = () => this.onStatus("LIVE", `${ep.name} + XM MT5 • ${this.symbols.length} Assets Live`);
    this.ws.onmessage = (evt) => {
      try {
        const payload = JSON.parse(evt.data);
        const k = payload?.data?.k;
        if (!k) return;
        const sym = String(k.s).toUpperCase();
        if (!this.data[sym] || this.data[sym].source === "XM_MT5") return;

        const candle = {
          time: Math.floor(Number(k.t) / 1000),
          open: parseFloat(k.o),
          high: parseFloat(k.h),
          low: parseFloat(k.l),
          close: parseFloat(k.c),
          volume: parseFloat(k.v),
          isClosed: Boolean(k.x),
        };

        let mainClosed = false;
        if (k.i === this.tf) {
          this._upsert(this.data[sym].candles, candle, 550);
          mainClosed = candle.isClosed;
        } else if (k.i === this.htfTf) {
          this._upsert(this.data[sym].htfCandles, candle, 220);
        }
        this.onUpdate(this.data, sym, mainClosed);
      } catch (err) {
        console.error("WS parse error:", err);
      }
    };
    this.ws.onerror = () => this.onStatus("RECONNECTING", "Stream interrupted...");
    this.ws.onclose = () => {
      if (this.stopped) return;
      this.onStatus("RECONNECTING", "Reconnecting in 3s...");
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connectWS(), 3000);
    };
  }

  startAutoRefresh() {
    clearInterval(this.refreshTimer);
    if (this.stopped || !this.refreshSec || this.refreshSec <= 0) return;
    this.refreshTimer = setInterval(() => this.refreshNow(), this.refreshSec * 1000);
  }

  setRefreshSec(sec) {
    this.refreshSec = Number(sec) || 0;
    this.startAutoRefresh();
  }

  async refreshNow() {
    if (this.stopped || this.isRefreshing) return;
    this.isRefreshing = true;
    try {
      const ep = ENDPOINTS[this.endpointIdx] || ENDPOINTS[0];
      await this._fetchAllRest(ep);
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED) this.connectWS();
      this.onStatus("LIVE", `${ep.name} • Synced ${new Date().toLocaleTimeString([], { hour12: false })}`);
      this.onUpdate(this.data, null, true);
    } catch (err) {
      console.warn("Refresh failed:", err);
    } finally {
      this.isRefreshing = false;
    }
  }

  _upsert(list, candle, maxLen) {
    const last = list[list.length - 1];
    if (last && last.time === candle.time) list[list.length - 1] = candle;
    else if (!last || candle.time > last.time) {
      list.push(candle);
      if (list.length > maxLen) list.shift();
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.refreshTimer);
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
    }
  }
}
