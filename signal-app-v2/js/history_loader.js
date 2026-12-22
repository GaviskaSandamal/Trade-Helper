// ============================================================================
// Historical Range Backtest Loader (Oct 1 / Nov 1 / Dec 1 -> Today)
// Fast parallel chunk fetcher (Binance Futures 1500/req -> Spot fallback)
// + Persistent local disk cache (/api/history/cache) so reloads take <0.2s
// ============================================================================

const HIST_ENDPOINTS = [
  { name: "Binance Futures", url: "https://fapi.binance.com/fapi/v1/klines", maxLimit: 1500 },
  { name: "Binance Spot", url: "https://api.binance.com/api/v3/klines", maxLimit: 1000 },
];

export const TF_SECONDS = {
  "1m": 60,
  "3m": 180,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "4h": 14400,
};

export function getRangeStartUnixSec(rangeKey) {
  const now = new Date();
  const yr = now.getUTCFullYear();
  if (rangeKey === "oct1") return Math.floor(Date.UTC(yr, 9, 1, 0, 0, 0) / 1000);  // Oct 1 00:00 UTC
  if (rangeKey === "nov1") return Math.floor(Date.UTC(yr, 10, 1, 0, 0, 0) / 1000); // Nov 1 00:00 UTC
  if (rangeKey === "dec1") return Math.floor(Date.UTC(yr, 11, 1, 0, 0, 0) / 1000); // Dec 1 00:00 UTC
  return 0;
}

function rowToCandle(r, isLast) {
  return {
    time: Number(r[0]),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[5] || 0),
    isClosed: !isLast,
  };
}

async function readDiskCache(symbol, tf) {
  try {
    const res = await fetch(`./api/history/cache?symbol=${encodeURIComponent(symbol)}&tf=${encodeURIComponent(tf)}`, { cache: "no-store" });
    if (!res.ok) return [];
    const j = await res.json();
    return Array.isArray(j.rows) ? j.rows : [];
  } catch {
    return [];
  }
}

async function writeDiskCache(symbol, tf, rows) {
  if (!rows.length) return;
  try {
    await fetch(`./api/history/cache?symbol=${encodeURIComponent(symbol)}&tf=${encodeURIComponent(tf)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rows }),
    });
  } catch (_) {}
}

async function fetchRangeFromBinance(symbol, tf, startSec, endSec, onChunkProgress) {
  const tfSec = TF_SECONDS[tf] || 300;
  if (endSec <= startSec) return [];

  for (const ep of HIST_ENDPOINTS) {
    try {
      const stepSec = ep.maxLimit * tfSec;
      const windows = [];
      for (let t = startSec; t <= endSec; t += stepSec) {
        windows.push({ sMs: t * 1000, eMs: Math.min(endSec * 1000, (t + stepSec - tfSec) * 1000) });
      }
      const collected = [];
      let doneChunks = 0;
      const batchSize = 5;
      for (let i = 0; i < windows.length; i += batchSize) {
        const batch = windows.slice(i, i + batchSize);
        const batchRes = await Promise.all(
          batch.map(async (w) => {
            const url = `${ep.url}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(tf)}&startTime=${w.sMs}&endTime=${w.eMs}&limit=${ep.maxLimit}`;
            const res = await fetch(url, { cache: "no-store" });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const arr = await res.json();
            if (!Array.isArray(arr)) throw new Error("Invalid klines response");
            return arr.map((k) => [
              Math.floor(Number(k[0]) / 1000),
              parseFloat(k[1]),
              parseFloat(k[2]),
              parseFloat(k[3]),
              parseFloat(k[4]),
              parseFloat(k[5]) || 0,
            ]);
          })
        );
        for (const rows of batchRes) collected.push(...rows);
        doneChunks += batch.length;
        if (onChunkProgress) onChunkProgress(doneChunks, windows.length);
      }
      return collected;
    } catch (err) {
      console.warn(`[HistoryLoader] ${ep.name} failed for ${symbol} ${tf}:`, err.message);
    }
  }
  throw new Error(`Could not download ${symbol} ${tf} historical candles.`);
}

async function loadSymbolTfWithCache(symbol, tf, wantStartSec, nowSec, onProgress) {
  const tfSec = TF_SECONDS[tf] || 300;
  // Include 220 warmup bars before wantStartSec so EMA 200 & SuperTrend are ready at bar #1 of Oct 1
  const fetchStartSec = wantStartSec - 220 * tfSec;
  const cachedRows = await readDiskCache(symbol, tf);

  const map = new Map();
  for (const r of cachedRows) {
    if (Array.isArray(r) && r[0] > 0) map.set(Number(r[0]), r);
  }

  const missingRanges = [];
  if (!cachedRows.length) {
    missingRanges.push([fetchStartSec, nowSec]);
  } else {
    const minCached = cachedRows[0][0];
    const maxCached = cachedRows[cachedRows.length - 1][0];
    if (minCached > fetchStartSec + tfSec * 5) {
      missingRanges.push([fetchStartSec, minCached - tfSec]);
    }
    // Refresh from (maxCached - 2 bars) to nowSec so the last forming/closed bars are up to date
    if (nowSec - maxCached >= tfSec) {
      missingRanges.push([Math.max(fetchStartSec, maxCached - tfSec * 2), nowSec]);
    }
  }

  let fetchedAny = false;
  for (const [sSec, eSec] of missingRanges) {
    const freshRows = await fetchRangeFromBinance(symbol, tf, sSec, eSec, (done, tot) => {
      if (onProgress) onProgress(done, tot);
    });
    if (freshRows.length) {
      for (const r of freshRows) map.set(r[0], r);
      fetchedAny = true;
    }
  }

  const allSorted = Array.from(map.values()).sort((a, b) => a[0] - b[0]);
  if (fetchedAny && allSorted.length) {
    // Save asynchronously to disk cache
    writeDiskCache(symbol, tf, allSorted);
  }

  const filtered = allSorted.filter((r) => r[0] >= fetchStartSec && r[0] <= nowSec + tfSec);
  return filtered.map((r, idx) => rowToCandle(r, idx === filtered.length - 1));
}

export async function loadHistoricalPortfolio({ symbols, tf, htfTf, startSec, onStatus }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const out = {};
  let completed = 0;

  for (const sym of symbols) {
    if (!sym.endsWith("USDT")) continue;
    const coinShort = sym.replace("USDT", "");
    if (onStatus) {
      onStatus("CONNECTING", `📥 Loading ${coinShort} (${tf} + ${htfTf}) from ${new Date(startSec * 1000).toLocaleDateString([], { month: "short", day: "numeric" })}... (${completed + 1}/${symbols.length})`);
    }
    const [candles, htfCandles] = await Promise.all([
      loadSymbolTfWithCache(sym, tf, startSec, nowSec, (done, tot) => {
        if (tot > 2 && onStatus) {
          const pct = Math.round((done / tot) * 100);
          onStatus("CONNECTING", `📥 Downloading ${coinShort} ${tf} (${pct}%) • Coin ${completed + 1}/${symbols.length}...`);
        }
      }),
      loadSymbolTfWithCache(sym, htfTf, startSec, nowSec),
    ]);
    out[sym] = {
      candles,
      htfCandles,
      source: "HIST_BACKTEST",
    };
    completed++;
  }
  return out;
}
