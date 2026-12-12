// ============================================================================
// Binance Live Data Feed (Futures primary, Spot automatic fallback)
// ============================================================================

const ENDPOINTS = [
  {
    name: "Binance Futures",
    rest: "https://fapi.binance.com/fapi/v1/klines",
    ws: "wss://fstream.binance.com/stream",
  },
  {
    name: "Binance Spot",
    rest: "https://api.binance.com/api/v3/klines",
    ws: "wss://stream.binance.com:9443/stream",
  },
];

function parseRestKline(k, nowMs) {
  const closeTime = Number(k[6]);
  return {
    time: Math.floor(Number(k[0]) / 1000),
    open: parseFloat(k[1]),
    high: parseFloat(k[2]),
    low: parseFloat(k[3]),
    close: parseFloat(k[4]),
    volume: parseFloat(k[5]),
    isClosed: closeTime <= nowMs,
  };
}

export class BinanceFeed {
  constructor({ symbol = "BTCUSDT", tf = "5m", htfTf = "15m", refreshSec = 10, onUpdate, onStatus }) {
    this.symbol = symbol.toUpperCase();
    this.tf = tf;
    this.htfTf = htfTf;
    this.refreshSec = refreshSec;
    this.onUpdate = onUpdate;
    this.onStatus = onStatus;

    this.candles = [];
    this.htfCandles = [];
    this.ws = null;
    this.endpointIdx = 0;
    this.reconnectTimer = null;
    this.refreshTimer = null;
    this.isRefreshing = false;
    this.stopped = false;
  }

  async start() {
    this.stopped = false;
    this.onStatus("CONNECTING", "Loading Binance history...");

    let loaded = false;
    for (let idx = 0; idx < ENDPOINTS.length; idx++) {
      try {
        this.endpointIdx = idx;
        const ep = ENDPOINTS[idx];
        const [mainRes, htfRes] = await Promise.all([
          fetch(`${ep.rest}?symbol=${this.symbol}&interval=${this.tf}&limit=500`),
          fetch(`${ep.rest}?symbol=${this.symbol}&interval=${this.htfTf}&limit=200`),
        ]);
        if (!mainRes.ok || !htfRes.ok) throw new Error(`HTTP ${mainRes.status}/${htfRes.status}`);

        const [mainRaw, htfRaw] = await Promise.all([mainRes.json(), htfRes.json()]);
        const nowMs = Date.now();
        this.candles = mainRaw.map((k) => parseRestKline(k, nowMs));
        this.htfCandles = htfRaw.map((k) => parseRestKline(k, nowMs));
        loaded = true;
        this.onStatus("LIVE", `${ep.name} connected`);
        break;
      } catch (err) {
        console.warn(`Endpoint ${ENDPOINTS[idx].name} failed:`, err);
      }
    }

    if (!loaded) {
      this.onStatus("ERROR", "Cannot reach Binance API. Check internet/VPN.");
      return;
    }

    this.onUpdate(this.candles, this.htfCandles, false);
    this.connectWS();
    this.startAutoRefresh();
  }

  startAutoRefresh() {
    clearInterval(this.refreshTimer);
    if (this.stopped || !this.refreshSec || this.refreshSec <= 0) return;
    this.refreshTimer = setInterval(() => {
      this.refreshNow();
    }, this.refreshSec * 1000);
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
      const [mainRes, htfRes] = await Promise.all([
        fetch(`${ep.rest}?symbol=${this.symbol}&interval=${this.tf}&limit=500`, { cache: "no-store" }),
        fetch(`${ep.rest}?symbol=${this.symbol}&interval=${this.htfTf}&limit=200`, { cache: "no-store" }),
      ]);
      if (!mainRes.ok || !htfRes.ok) throw new Error(`HTTP ${mainRes.status}/${htfRes.status}`);
      const [mainRaw, htfRaw] = await Promise.all([mainRes.json(), htfRes.json()]);
      const nowMs = Date.now();
      const prevClosedTime = this.candles.length >= 2 ? this.candles[this.candles.length - 2].time : 0;
      this.candles = mainRaw.map((k) => parseRestKline(k, nowMs));
      this.htfCandles = htfRaw.map((k) => parseRestKline(k, nowMs));
      const newClosedTime = this.candles.length >= 2 ? this.candles[this.candles.length - 2].time : 0;

      // Reconnect WS if it dropped silently
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
        this.connectWS();
      }
      this.onStatus("LIVE", `${ep.name} • Synced ${new Date().toLocaleTimeString([], { hour12: false })}`);
      this.onUpdate(this.candles, this.htfCandles, newClosedTime > prevClosedTime);
    } catch (err) {
      console.warn("Auto-refresh failed:", err);
    } finally {
      this.isRefreshing = false;
    }
  }

  connectWS() {
    if (this.stopped) return;
    if (this.ws) {
      try {
        this.ws.close();
      } catch (_) {}
    }

    const ep = ENDPOINTS[this.endpointIdx];
    const sym = this.symbol.toLowerCase();
    const streams = `${sym}@kline_${this.tf}/${sym}@kline_${this.htfTf}`;
    const url = `${ep.ws}?streams=${streams}`;

    this.ws = new WebSocket(url);

    this.ws.onopen = () => {
      this.onStatus("LIVE", `${ep.name} Live WS`);
    };

    this.ws.onmessage = (evt) => {
      try {
        const payload = JSON.parse(evt.data);
        const k = payload?.data?.k;
        if (!k) return;

        const candle = {
          time: Math.floor(Number(k.t) / 1000),
          open: parseFloat(k.o),
          high: parseFloat(k.h),
          low: parseFloat(k.l),
          close: parseFloat(k.c),
          volume: parseFloat(k.v),
          isClosed: Boolean(k.x),
        };

        const interval = k.i;
        let mainClosed = false;

        if (interval === this.tf) {
          this._upsertCandle(this.candles, candle, 600);
          mainClosed = candle.isClosed;
        } else if (interval === this.htfTf) {
          this._upsertCandle(this.htfCandles, candle, 250);
        }

        this.onUpdate(this.candles, this.htfCandles, mainClosed);
      } catch (err) {
        console.error("WS parse error:", err);
      }
    };

    this.ws.onerror = () => {
      this.onStatus("RECONNECTING", "Stream interrupted...");
    };

    this.ws.onclose = () => {
      if (this.stopped) return;
      this.onStatus("RECONNECTING", "Reconnecting in 3s...");
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connectWS(), 3000);
    };
  }

  _upsertCandle(list, candle, maxLen) {
    const last = list[list.length - 1];
    if (last && last.time === candle.time) {
      list[list.length - 1] = candle;
    } else if (!last || candle.time > last.time) {
      list.push(candle);
      if (list.length > maxLen) list.shift();
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.refreshTimer);
    if (this.ws) {
      try {
        this.ws.close();
      } catch (_) {}
      this.ws = null;
    }
  }
}
