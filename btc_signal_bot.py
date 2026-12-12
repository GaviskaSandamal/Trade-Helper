#!/usr/bin/env python3
"""
BTC 5m Futures Signal Bot ($15 Account)
Zero external dependencies (Python standard library only).
Mirrors btc_5m_futures_scalper.pine logic with live Binance/Bybit Futures data,
Telegram alerts, Windows sound alerts, CSV logging, and built-in backtesting.
"""

import argparse
import csv
import datetime
import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    import winsound
except ImportError:
    winsound = None

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "config.json")
LOG_CSV_PATH = os.path.join(BASE_DIR, "signals_log.csv")


# ============================================================================
# CONFIG & HELPERS
# ============================================================================
def load_config(path: str = CONFIG_PATH) -> dict:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def http_get_json(url: str, timeout: int = 15):
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "BTC-5m-Signal-Bot/1.0"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def send_telegram(cfg: dict, text: str) -> bool:
    token = (cfg.get("telegram_bot_token") or "").strip()
    chat_id = str(cfg.get("telegram_chat_id") or "").strip()
    if not token or not chat_id:
        return False

    url = f"https://api.telegram.org/bot{token}/sendMessage"
    payload = urllib.parse.urlencode(
        {
            "chat_id": chat_id,
            "text": text,
            "parse_mode": "HTML",
            "disable_web_page_preview": "true",
        }
    ).encode("utf-8")

    req = urllib.request.Request(url, data=payload, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status == 200
    except Exception as exc:
        print(f"[Telegram Error] {exc}")
        return False


def play_alert_sound(cfg: dict):
    if cfg.get("windows_sound_alert", True) and winsound is not None:
        try:
            winsound.Beep(1000, 250)
            winsound.Beep(1400, 350)
        except Exception:
            pass


def fmt_utc(ts_ms: int) -> str:
    dt = datetime.datetime.fromtimestamp(ts_ms / 1000.0, tz=datetime.timezone.utc)
    return dt.strftime("%Y-%m-%d %H:%M UTC")


# ============================================================================
# EXCHANGE DATA FETCHING (BINANCE FUTURES + BYBIT FALLBACK)
# ============================================================================
def fetch_klines(symbol: str = "BTCUSDT", interval: str = "5m", limit: int = 500) -> list:
    """
    Returns list of closed candles:
    [{"open_time": int, "close_time": int, "open": float, "high": float,
      "low": float, "close": float, "volume": float}, ...]
    Drops the currently forming (unclosed) last candle so signals never repaint.
    """
    binance_url = (
        f"https://fapi.binance.com/fapi/v1/klines"
        f"?symbol={urllib.parse.quote(symbol)}&interval={urllib.parse.quote(interval)}&limit={min(limit + 1, 1500)}"
    )
    try:
        raw = http_get_json(binance_url)
        now_ms = int(time.time() * 1000)
        candles = []
        for k in raw:
            close_time = int(k[6])
            if close_time > now_ms:
                continue  # skip still-forming candle
            candles.append(
                {
                    "open_time": int(k[0]),
                    "close_time": close_time,
                    "open": float(k[1]),
                    "high": float(k[2]),
                    "low": float(k[3]),
                    "close": float(k[4]),
                    "volume": float(k[5]),
                }
            )
        if candles:
            return candles[-limit:]
    except Exception as binance_err:
        print(f"[Warn] Binance Futures fetch failed ({binance_err}), trying Bybit...")

    # Fallback: Bybit v5 linear futures
    interval_map = {"1m": "1", "3m": "3", "5m": "5", "15m": "15", "30m": "30", "1h": "60"}
    bybit_interval = interval_map.get(interval, "5")
    bybit_url = (
        f"https://api.bybit.com/v5/market/kline"
        f"?category=linear&symbol={urllib.parse.quote(symbol)}&interval={bybit_interval}&limit={min(limit + 1, 1000)}"
    )
    raw = http_get_json(bybit_url)
    rows = raw.get("result", {}).get("list", [])
    rows.reverse()  # Bybit returns newest first
    step_ms = int(bybit_interval) * 60 * 1000
    now_ms = int(time.time() * 1000)
    candles = []
    for k in rows:
        open_time = int(k[0])
        close_time = open_time + step_ms - 1
        if close_time > now_ms:
            continue
        candles.append(
            {
                "open_time": open_time,
                "close_time": close_time,
                "open": float(k[1]),
                "high": float(k[2]),
                "low": float(k[3]),
                "close": float(k[4]),
                "volume": float(k[5]),
            }
        )
    return candles[-limit:]


# ============================================================================
# INDICATORS (MATCHING TRADINGVIEW PINE SCRIPT v5)
# ============================================================================
def calc_ema(values: list, length: int) -> list:
    n = len(values)
    out = [None] * n
    if n < length:
        return out
    sma = sum(values[:length]) / length
    out[length - 1] = sma
    alpha = 2.0 / (length + 1.0)
    prev = sma
    for i in range(length, n):
        prev = alpha * values[i] + (1.0 - alpha) * prev
        out[i] = prev
    return out


def calc_sma(values: list, length: int) -> list:
    n = len(values)
    out = [None] * n
    if n < length:
        return out
    running = sum(values[:length])
    out[length - 1] = running / length
    for i in range(length, n):
        running += values[i] - values[i - length]
        out[i] = running / length
    return out


def calc_rma(values: list, length: int) -> list:
    """Wilder's moving average (TradingView ta.rma)."""
    n = len(values)
    out = [None] * n
    if n < length:
        return out
    first = sum(values[:length]) / length
    out[length - 1] = first
    alpha = 1.0 / length
    prev = first
    for i in range(length, n):
        prev = alpha * values[i] + (1.0 - alpha) * prev
        out[i] = prev
    return out


def calc_rsi(closes: list, length: int = 14) -> list:
    n = len(closes)
    gains = [0.0] * n
    losses = [0.0] * n
    for i in range(1, n):
        diff = closes[i] - closes[i - 1]
        if diff > 0:
            gains[i] = diff
        else:
            losses[i] = -diff
    avg_gain = calc_rma(gains, length)
    avg_loss = calc_rma(losses, length)
    out = [None] * n
    for i in range(n):
        if avg_gain[i] is None or avg_loss[i] is None:
            continue
        if avg_loss[i] == 0:
            out[i] = 100.0
        else:
            rs = avg_gain[i] / avg_loss[i]
            out[i] = 100.0 - (100.0 / (1.0 + rs))
    return out


def calc_atr(candles: list, length: int = 14) -> list:
    n = len(candles)
    trs = [0.0] * n
    for i in range(n):
        h = candles[i]["high"]
        l = candles[i]["low"]
        if i == 0:
            trs[i] = h - l
        else:
            pc = candles[i - 1]["close"]
            trs[i] = max(h - l, abs(h - pc), abs(l - pc))
    return calc_rma(trs, length)


def calc_daily_vwap(candles: list) -> list:
    """Daily session VWAP resetting at 00:00 UTC (matches TradingView crypto VWAP)."""
    out = []
    cum_pv = 0.0
    cum_v = 0.0
    current_day = None
    for c in candles:
        day = datetime.datetime.fromtimestamp(
            c["open_time"] / 1000.0, tz=datetime.timezone.utc
        ).date()
        if day != current_day:
            current_day = day
            cum_pv = 0.0
            cum_v = 0.0
        hlc3 = (c["high"] + c["low"] + c["close"]) / 3.0
        cum_pv += hlc3 * c["volume"]
        cum_v += c["volume"]
        out.append(cum_pv / cum_v if cum_v > 0 else hlc3)
    return out


def compute_indicators(candles: list, cfg: dict) -> dict:
    closes = [c["close"] for c in candles]
    vols = [c["volume"] for c in candles]
    return {
        "ema_fast": calc_ema(closes, cfg["ema_fast"]),
        "ema_mid": calc_ema(closes, cfg["ema_mid"]),
        "ema_trend": calc_ema(closes, cfg["ema_trend"]),
        "vwap": calc_daily_vwap(candles),
        "rsi": calc_rsi(closes, cfg["rsi_len"]),
        "atr": calc_atr(candles, cfg["atr_len"]),
        "vol_sma": calc_sma(vols, 20),
    }


# ============================================================================
# STRATEGY EVALUATION & FUTURES RISK MATH
# ============================================================================
def calc_risk_metrics(price: float, atr_val: float, cfg: dict) -> dict:
    sl_mode = cfg.get("sl_mode", "ATR").upper()
    if sl_mode == "ATR":
        sl_dist = atr_val * cfg["atr_mult"]
    else:
        sl_dist = price * (cfg["fixed_sl_pct"] / 100.0)

    sl_pct = (sl_dist / price) * 100.0 if price > 0 else 0.0
    leverage = cfg["leverage"]
    risk_usd = cfg["risk_per_trade_usd"]
    rr = cfg["rr_ratio"]
    fee_pct = cfg["fee_round_trip_pct"]

    approx_liq_pct = (100.0 / leverage) * 0.85
    liq_before_sl = sl_pct >= approx_liq_pct

    risk_notional = risk_usd / (sl_pct / 100.0) if sl_pct > 0 else 0.0
    max_notional = risk_usd * leverage
    pos_notional = min(risk_notional, max_notional)
    margin_needed = pos_notional / leverage
    qty_btc = pos_notional / price if price > 0 else 0.0
    est_fee = pos_notional * (fee_pct / 100.0)
    gross_tp = pos_notional * (sl_pct * rr / 100.0)
    net_tp = gross_tp - est_fee

    return {
        "sl_dist": sl_dist,
        "sl_pct": sl_pct,
        "approx_liq_pct": approx_liq_pct,
        "liq_before_sl": liq_before_sl,
        "pos_notional": pos_notional,
        "margin_needed": margin_needed,
        "qty_btc": qty_btc,
        "est_fee": est_fee,
        "gross_tp": gross_tp,
        "net_tp": net_tp,
    }


def evaluate_bar(i: int, candles: list, ind: dict, cfg: dict):
    """Returns 'LONG', 'SHORT', or None for bar index i."""
    if i < 1:
        return None
    ef = ind["ema_fast"][i]
    em = ind["ema_mid"][i]
    et = ind["ema_trend"][i]
    vw = ind["vwap"][i]
    rs = ind["rsi"][i]
    rs_prev = ind["rsi"][i - 1]
    at = ind["atr"][i]
    vs = ind["vol_sma"][i]

    if any(x is None for x in (ef, em, et, vw, rs, rs_prev, at, vs)):
        return None

    c = candles[i]
    o, h, l, cl, vol = c["open"], c["high"], c["low"], c["close"], c["volume"]
    rng = h - l
    if rng <= 0:
        return None

    long_trend_ok = (not cfg["use_trend_filter"]) or (cl > et and ef > em)
    short_trend_ok = (not cfg["use_trend_filter"]) or (cl < et and ef < em)

    long_vwap_ok = (not cfg["use_vwap_filter"]) or (cl > vw)
    short_vwap_ok = (not cfg["use_vwap_filter"]) or (cl < vw)

    vol_ok = (not cfg["use_volume_filter"]) or (vol > vs * cfg["vol_mult"])

    bull_pullback = (l <= ef) and (cl > ef) and (cl > o) and ((cl - o) > rng * 0.35)
    bear_pullback = (h >= ef) and (cl < ef) and (cl < o) and ((o - cl) > rng * 0.35)

    rsi_long_ok = (50 < rs < 70) and (rs > rs_prev)
    rsi_short_ok = (30 < rs < 50) and (rs < rs_prev)

    if long_trend_ok and long_vwap_ok and vol_ok and bull_pullback and rsi_long_ok:
        return "LONG"
    if short_trend_ok and short_vwap_ok and vol_ok and bear_pullback and rsi_short_ok:
        return "SHORT"
    return None


# ============================================================================
# CSV LOGGING & MESSAGE FORMATTING
# ============================================================================
def log_signal_csv(row: dict):
    file_exists = os.path.exists(LOG_CSV_PATH)
    fieldnames = [
        "time_utc",
        "symbol",
        "direction",
        "entry",
        "sl",
        "tp",
        "sl_pct",
        "leverage",
        "pos_notional_usd",
        "margin_usd",
        "est_fee_usd",
        "liq_warning",
    ]
    with open(LOG_CSV_PATH, "a", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        if not file_exists:
            writer.writeheader()
        writer.writerow(row)


def format_signal_message(direction: str, candle: dict, entry: float, sl: float, tp: float, m: dict, cfg: dict) -> str:
    icon = "🟢" if direction == "LONG" else "🔴"
    liq_note = "⚠️ LIQ BEFORE SL! (Lower leverage or tighten SL)" if m["liq_before_sl"] else "✅ SL Safe"
    return (
        f"{icon} <b>BTC 5m FUTURES SIGNAL: {direction}</b>\n"
        f"Time: {fmt_utc(candle['close_time'])}\n"
        f"Symbol: {cfg['symbol']} ({cfg['interval']})\n"
        f"──────────────────\n"
        f"Entry: <code>{entry:,.2f}</code>\n"
        f"Stop Loss: <code>{sl:,.2f}</code> ({m['sl_pct']:.3f}%)\n"
        f"Take Profit: <code>{tp:,.2f}</code> (1:{cfg['rr_ratio']})\n"
        f"──────────────────\n"
        f"Leverage: {cfg['leverage']}x | Risk: ${cfg['risk_per_trade_usd']:.2f}\n"
        f"Position Size: ${m['pos_notional']:,.2f} ({m['qty_btc']:.4f} BTC)\n"
        f"Margin Needed: ${m['margin_needed']:.2f}\n"
        f"Est. Fees: ${m['est_fee']:.2f} | Net TP: ${m['net_tp']:.2f}\n"
        f"Liq Check: {liq_note}"
    )


def print_status_snapshot(candles: list, ind: dict, cfg: dict):
    i = len(candles) - 1
    c = candles[i]
    m = calc_risk_metrics(c["close"], ind["atr"][i], cfg)
    sig = evaluate_bar(i, candles, ind, cfg)
    print("=" * 62)
    print(f" {cfg['symbol']} {cfg['interval']} Snapshot | {fmt_utc(c['close_time'])}")
    print("=" * 62)
    print(f" Close       : ${c['close']:,.2f}")
    print(f" EMA 9/21/200: {ind['ema_fast'][i]:,.2f} / {ind['ema_mid'][i]:,.2f} / {ind['ema_trend'][i]:,.2f}")
    print(f" VWAP        : ${ind['vwap'][i]:,.2f}")
    print(f" RSI (14)    : {ind['rsi'][i]:.2f}")
    print(f" ATR (14)    : ${ind['atr'][i]:.2f}")
    print("-" * 62)
    print(f" Leverage    : {cfg['leverage']}x | Account: ${cfg['account_balance_usd']:.2f} | Risk: ${cfg['risk_per_trade_usd']:.2f}")
    print(f" SL Mode     : {cfg['sl_mode']} | Current SL Dist: {m['sl_pct']:.3f}% (${m['sl_dist']:.2f})")
    print(f" Est. Liq    : {m['approx_liq_pct']:.3f}%  -->  {'WARNING: LIQ BEFORE SL!' if m['liq_before_sl'] else 'SL SAFE'}")
    print(f" Pos Size    : ${m['pos_notional']:,.2f} ({m['qty_btc']:.4f} BTC) | Margin: ${m['margin_needed']:.2f}")
    print(f" Est. Fees   : ${m['est_fee']:.2f} | Est. Net TP Profit: ${m['net_tp']:.2f}")
    print(f" Signal Now  : {sig if sig else 'NO SIGNAL (WAITING)'}")
    print("=" * 62)


# ============================================================================
# BACKTEST MODE (LAST 1000 CLOSED 5M CANDLES)
# ============================================================================
def run_backtest(cfg: dict, limit: int = 1000):
    print(f"Fetching last {limit} closed {cfg['interval']} candles for {cfg['symbol']}...")
    candles = fetch_klines(cfg["symbol"], cfg["interval"], limit=limit)
    ind = compute_indicators(candles, cfg)

    equity = cfg["account_balance_usd"]
    wins = 0
    losses = 0
    liqs = 0
    total_fees = 0.0
    last_sig_idx = -999
    active = None  # {"dir", "entry", "sl", "tp", "liq", "notional", "fee", "margin"}

    for i in range(len(candles)):
        c = candles[i]
        # Check open trade exit
        if active is not None:
            hit_liq = False
            hit_sl = False
            hit_tp = False
            if active["dir"] == "LONG":
                if c["low"] <= active["liq"]:
                    hit_liq = True
                elif c["low"] <= active["sl"]:
                    hit_sl = True
                elif c["high"] >= active["tp"]:
                    hit_tp = True
            else:
                if c["high"] >= active["liq"]:
                    hit_liq = True
                elif c["high"] >= active["sl"]:
                    hit_sl = True
                elif c["low"] <= active["tp"]:
                    hit_tp = True

            if hit_liq:
                equity -= active["margin"]
                losses += 1
                liqs += 1
                active = None
            elif hit_sl:
                loss_usd = active["notional"] * (abs(active["entry"] - active["sl"]) / active["entry"])
                equity -= (loss_usd + active["fee"])
                total_fees += active["fee"]
                losses += 1
                active = None
            elif hit_tp:
                gain_usd = active["notional"] * (abs(active["tp"] - active["entry"]) / active["entry"])
                equity += (gain_usd - active["fee"])
                total_fees += active["fee"]
                wins += 1
                active = None
            continue

        # Check new entry
        if i - last_sig_idx < cfg["min_bars_gap"]:
            continue
        sig = evaluate_bar(i, candles, ind, cfg)
        if sig is not None:
            m = calc_risk_metrics(c["close"], ind["atr"][i], cfg)
            entry = c["close"]
            liq_dist = entry * (m["approx_liq_pct"] / 100.0)
            if sig == "LONG":
                sl = entry - m["sl_dist"]
                tp = entry + m["sl_dist"] * cfg["rr_ratio"]
                liq = entry - liq_dist
            else:
                sl = entry + m["sl_dist"]
                tp = entry - m["sl_dist"] * cfg["rr_ratio"]
                liq = entry + liq_dist

            active = {
                "dir": sig,
                "entry": entry,
                "sl": sl,
                "tp": tp,
                "liq": liq,
                "notional": m["pos_notional"],
                "fee": m["est_fee"],
                "margin": max(m["margin_needed"], cfg["risk_per_trade_usd"]),
            }
            last_sig_idx = i

    total = wins + losses
    win_rate = (wins / total * 100.0) if total > 0 else 0.0
    print("\n" + "=" * 62)
    print(f" BACKTEST SUMMARY ({len(candles)} x {cfg['interval']} candles)")
    print(f" Range: {fmt_utc(candles[0]['open_time'])} -> {fmt_utc(candles[-1]['close_time'])}")
    print("=" * 62)
    print(f" Settings     : {cfg['leverage']}x | Risk ${cfg['risk_per_trade_usd']:.2f} | SL={cfg['sl_mode']} | R:R 1:{cfg['rr_ratio']}")
    print(f" Total Trades : {total}  (Wins: {wins} | Losses: {losses} | Liquidations: {liqs})")
    print(f" Win Rate     : {win_rate:.1f}%")
    print(f" Est. Fees    : ${total_fees:.2f}")
    print(f" Start Equity : ${cfg['account_balance_usd']:.2f}")
    print(f" End Equity   : ${equity:.2f}  (Net: ${equity - cfg['account_balance_usd']:+.2f})")
    print("=" * 62)


# ============================================================================
# LIVE LOOP MODE
# ============================================================================
def run_live(cfg: dict):
    print(f"[Bot Started] Watching {cfg['symbol']} ({cfg['interval']}) | Leverage: {cfg['leverage']}x | Risk: ${cfg['risk_per_trade_usd']:.2f}")
    tg_ready = bool((cfg.get("telegram_bot_token") or "").strip() and str(cfg.get("telegram_chat_id") or "").strip())
    print(f"[Telegram] {'ENABLED' if tg_ready else 'NOT CONFIGURED (add token & chat_id in config.json)'}")
    print("Press Ctrl+C to stop.\n")

    last_processed_close_time = 0
    bars_since_signal = cfg["min_bars_gap"]
    active_trade = None  # {"dir", "entry", "sl", "tp"}

    while True:
        try:
            candles = fetch_klines(cfg["symbol"], cfg["interval"], limit=300)
            ind = compute_indicators(candles, cfg)
            latest = candles[-1]

            if latest["close_time"] > last_processed_close_time:
                last_processed_close_time = latest["close_time"]
                bars_since_signal += 1
                i = len(candles) - 1

                # Check if previous virtual trade closed
                if active_trade is not None:
                    closed_reason = None
                    if active_trade["dir"] == "LONG":
                        if latest["low"] <= active_trade["sl"]:
                            closed_reason = "SL HIT"
                        elif latest["high"] >= active_trade["tp"]:
                            closed_reason = "TP HIT"
                    else:
                        if latest["high"] >= active_trade["sl"]:
                            closed_reason = "SL HIT"
                        elif latest["low"] <= active_trade["tp"]:
                            closed_reason = "TP HIT"

                    if closed_reason:
                        msg = f"ℹ️ Previous {active_trade['dir']} trade closed: <b>{closed_reason}</b> (Close: ${latest['close']:,.2f})"
                        print(f"[{fmt_utc(latest['close_time'])}] Previous {active_trade['dir']} -> {closed_reason}")
                        send_telegram(cfg, msg)
                        active_trade = None

                # Evaluate new signal on closed bar
                sig = None
                if active_trade is None and bars_since_signal >= cfg["min_bars_gap"]:
                    sig = evaluate_bar(i, candles, ind, cfg)

                if sig is not None:
                    m = calc_risk_metrics(latest["close"], ind["atr"][i], cfg)
                    entry = latest["close"]
                    if sig == "LONG":
                        sl = entry - m["sl_dist"]
                        tp = entry + m["sl_dist"] * cfg["rr_ratio"]
                    else:
                        sl = entry + m["sl_dist"]
                        tp = entry - m["sl_dist"] * cfg["rr_ratio"]

                    msg = format_signal_message(sig, latest, entry, sl, tp, m, cfg)
                    print("\n" + msg.replace("<b>", "").replace("</b>", "").replace("<code>", "").replace("</code>", "") + "\n")
                    play_alert_sound(cfg)
                    send_telegram(cfg, msg)

                    log_signal_csv(
                        {
                            "time_utc": fmt_utc(latest["close_time"]),
                            "symbol": cfg["symbol"],
                            "direction": sig,
                            "entry": round(entry, 2),
                            "sl": round(sl, 2),
                            "tp": round(tp, 2),
                            "sl_pct": round(m["sl_pct"], 4),
                            "leverage": cfg["leverage"],
                            "pos_notional_usd": round(m["pos_notional"], 2),
                            "margin_usd": round(m["margin_needed"], 2),
                            "est_fee_usd": round(m["est_fee"], 2),
                            "liq_warning": "YES" if m["liq_before_sl"] else "NO",
                        }
                    )
                    active_trade = {"dir": sig, "entry": entry, "sl": sl, "tp": tp}
                    bars_since_signal = 0
                else:
                    print(
                        f"[{fmt_utc(latest['close_time'])}] Close: ${latest['close']:,.2f} | "
                        f"RSI: {ind['rsi'][i]:.1f} | VWAP: ${ind['vwap'][i]:,.2f} | No signal"
                    )

            # Sleep until ~3 seconds after next 5m candle close
            now_s = time.time()
            sleep_s = max(5, 300 - (int(now_s) % 300) + 3)
            time.sleep(min(sleep_s, 30))

        except KeyboardInterrupt:
            print("\n[Bot Stopped]")
            break
        except Exception as exc:
            print(f"[Error] {exc} — retrying in 15s...")
            time.sleep(15)


# ============================================================================
# CLI ENTRYPOINT
# ============================================================================
def main():
    parser = argparse.ArgumentParser(description="BTC 5m Futures Signal Bot")
    parser.add_argument("--once", action="store_true", help="Fetch latest closed 5m candle once and print snapshot")
    parser.add_argument("--backtest", action="store_true", help="Backtest on last 1000 closed 5m candles")
    parser.add_argument("--test-telegram", action="store_true", help="Send a test alert to Telegram")
    parser.add_argument("--config", default=CONFIG_PATH, help="Path to config.json")
    args = parser.parse_args()

    cfg = load_config(args.config)

    if args.test_telegram:
        ok = send_telegram(cfg, "✅ <b>BTC 5m Signal Bot</b> Telegram connection working!")
        print("Telegram test:", "SUCCESS" if ok else "FAILED (check telegram_bot_token & telegram_chat_id in config.json)")
        return

    if args.once:
        candles = fetch_klines(cfg["symbol"], cfg["interval"], limit=300)
        ind = compute_indicators(candles, cfg)
        print_status_snapshot(candles, ind, cfg)
        return

    if args.backtest:
        run_backtest(cfg, limit=1000)
        return

    run_live(cfg)


if __name__ == "__main__":
    main()
