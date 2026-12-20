//+------------------------------------------------------------------+
//|                                     SuperTrendV2_XM_Bridge.mq5   |
//|         SuperTrend Pro v2 <-> XM MT5 Full-Auto Demo Bridge       |
//|   Features: Live XM Spread Guard, Real Spread-Adjusted Lot Size, |
//|             Auto BE+, SuperTrend Trailing SL, Demo Safety Lock   |
//+------------------------------------------------------------------+
#property copyright "SuperTrend Pro v2"
#property version   "2.00"
#property strict

#include <Trade\Trade.mqh>

input string BridgeUrl            = "http://127.0.0.1:3051"; // V2 Local Server URL
input int    PollSeconds          = 2;                       // Poll interval (seconds)
input long   MagicNumber          = 202602;                  // Unique EA Magic Number
input bool   AllowRealAccount     = false;                   // SAFETY: Keep false for Demo Only
input string SymbolSuffix         = "";                      // Optional XM symbol suffix (e.g. # or m)
input string GoldSymbolOverride   = "";                      // Optional exact XM Gold symbol (e.g. GOLD, GOLDmicro)
input string Us500SymbolOverride  = "";                      // Optional exact XM US500 symbol (e.g. US500Cash)
input bool   EnableCandleFeed     = true;                    // Push live XM GOLD/US500 candles to V2 server
input double FallbackMaxSpreadPct = 20.0;                    // Max XM spread % of SL distance
input int    SlippagePoints       = 30;                      // Max slippage in points

CTrade trade;
string g_lastStatus = "Waiting for V2 server...";
int    g_pollCount  = 0;

//+------------------------------------------------------------------+
//| URL-encode helper for ACK messages                               |
//+------------------------------------------------------------------+
string UrlEncode(string s) {
   string out = "";
   int len = StringLen(s);
   for(int i = 0; i < len; i++) {
      ushort ch = StringGetCharacter(s, i);
      if((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' || ch == '.') {
         out += ShortToString(ch);
      } else if(ch == ' ') {
         out += "%20";
      } else {
         out += StringFormat("%%%02X", ch & 0xFF);
      }
   }
   return out;
}

//+------------------------------------------------------------------+
//| Map App symbol (BTCUSDT, GOLD, US500) -> XM MT5 symbol           |
//+------------------------------------------------------------------+
string TryCandidates(string &candidates[], int n, bool requireLiveBid = true) {
   for(int i = 0; i < n; i++) {
      if(candidates[i] == "") continue;
      bool custom = false;
      if(!SymbolExist(candidates[i], custom)) continue;
      if(SymbolSelect(candidates[i], true)) {
         double bid = SymbolInfoDouble(candidates[i], SYMBOL_BID);
         if(bid > 0) return candidates[i];
         if(!requireLiveBid) return candidates[i];
      }
   }
   return "";
}

string ResolveXmSymbol(string appSym, bool requireLiveBid = true) {
   if(appSym == "GOLD" || appSym == "PAXGUSDT" || appSym == "XAUUSD") {
      string goldCands[11];
      goldCands[0]  = GoldSymbolOverride;
      goldCands[1]  = "GOLD" + SymbolSuffix;
      goldCands[2]  = "GOLD";
      goldCands[3]  = "GOLD#";
      goldCands[4]  = "GOLDm";
      goldCands[5]  = "GOLDmicro";
      goldCands[6]  = "XAUUSD" + SymbolSuffix;
      goldCands[7]  = "XAUUSD";
      goldCands[8]  = "XAUUSD#";
      goldCands[9]  = "XAUUSDm";
      goldCands[10] = "XAUUSDmicro";
      return TryCandidates(goldCands, 11, requireLiveBid);
   }
   if(appSym == "US500") {
      string spCands[12];
      spCands[0]  = Us500SymbolOverride;
      spCands[1]  = "US500Cash" + SymbolSuffix;
      spCands[2]  = "US500Cash";
      spCands[3]  = "US500" + SymbolSuffix;
      spCands[4]  = "US500";
      spCands[5]  = "US500#";
      spCands[6]  = "US500m";
      spCands[7]  = "US500.cash";
      spCands[8]  = "US500-MAR26";
      spCands[9]  = "SPX500";
      spCands[10] = "SP500";
      spCands[11] = "S&P500";
      string found = TryCandidates(spCands, 12, requireLiveBid);
      if(found != "") return found;
      // Non-blocking fallback: scan broker symbols for US500* / SPX500*
      int total = SymbolsTotal(false);
      for(int i = 0; i < total; i++) {
         string nm = SymbolName(i, false);
         string up = nm;
         StringToUpper(up);
         if(StringFind(up, "US500") == 0 || StringFind(up, "SPX500") == 0 || StringFind(up, "SP500") == 0) {
            if(SymbolSelect(nm, true)) {
               double bid = SymbolInfoDouble(nm, SYMBOL_BID);
               if(bid > 0 || !requireLiveBid) return nm;
            }
         }
      }
      return "";
   }

   string base = appSym;
   if(StringFind(base, "USDT") == StringLen(base) - 4 && StringLen(base) > 4) {
      base = StringSubstr(base, 0, StringLen(base) - 4);
   }
   string candidates[6];
   candidates[0] = base + "USD" + SymbolSuffix;
   candidates[1] = base + "USD";
   candidates[2] = base + "USD#";
   candidates[3] = base + "USDm";
   candidates[4] = appSym + SymbolSuffix;
   candidates[5] = appSym;
   return TryCandidates(candidates, 6, requireLiveBid);
}

ENUM_TIMEFRAMES ParseTimeframe(string tfStr) {
   if(tfStr == "5m")  return PERIOD_M5;
   if(tfStr == "15m") return PERIOD_M15;
   if(tfStr == "1h")  return PERIOD_H1;
   if(tfStr == "4h")  return PERIOD_H4;
   return PERIOD_H1;
}

void PushMt5Candles(string appSym, string tfStr, string mode) {
   if(!EnableCandleFeed) return;
   string xmSym = ResolveXmSymbol(appSym, false);
   if(xmSym == "") {
      Print("[V2-MT5] SYNC skip: symbol not found for ", appSym);
      return;
   }

   ENUM_TIMEFRAMES tf = ParseTimeframe(tfStr);
   int count = (mode == "delta") ? 6 : 2500;
   MqlRates rates[];
   ArraySetAsSeries(rates, false);
   int copied = CopyRates(xmSym, tf, 0, count, rates);
   if(copied <= 0) {
      Print("[V2-MT5] SYNC waiting history for ", appSym, " (", xmSym, " ", tfStr, ") err=", GetLastError());
      return;
   }

   int digits = (int)SymbolInfoInteger(xmSym, SYMBOL_DIGITS);
   string csv = "";
   StringReserve(csv, copied * 64);
   for(int i = 0; i < copied; i++) {
      StringAdd(csv, IntegerToString((long)rates[i].time) + ","
                  +  DoubleToString(rates[i].open, digits) + ","
                  +  DoubleToString(rates[i].high, digits) + ","
                  +  DoubleToString(rates[i].low, digits) + ","
                  +  DoubleToString(rates[i].close, digits) + ","
                  +  IntegerToString((long)rates[i].tick_volume) + "\n");
   }

   char post[], result[];
   string resHeaders;
   StringToCharArray(csv, post, 0, StringLen(csv), CP_UTF8);
   string url = BridgeUrl + "/api/mt5/candles?symbol=" + UrlEncode(appSym)
              + "&tf=" + UrlEncode(tfStr)
              + "&xmSym=" + UrlEncode(xmSym)
              + "&mode=" + UrlEncode(mode);
   int timeoutMs = (mode == "full") ? 10000 : 4000;
   int code = WebRequest("POST", url, "Content-Type: text/plain; charset=utf-8\r\n", timeoutMs, post, result, resHeaders);
   if(code == 200 && mode == "full") {
      Print("[V2-MT5] Pushed ", copied, " bars for ", appSym, " (", xmSym, ") ", tfStr);
   } else if(code != 200) {
      Print("[V2-MT5] SYNC push failed for ", appSym, " (", xmSym, " ", tfStr, ") http=", code, " err=", GetLastError());
   }
}

//+------------------------------------------------------------------+
//| Send ACK back to V2 server                                       |
//+------------------------------------------------------------------+
void SendAck(string id, string action, string sym, string status, string lotStr, string spreadPctStr, string msg) {
   string url = BridgeUrl + "/api/mt5/ack?id=" + UrlEncode(id)
              + "&action=" + UrlEncode(action)
              + "&symbol=" + UrlEncode(sym)
              + "&status=" + UrlEncode(status)
              + "&lot=" + UrlEncode(lotStr)
              + "&spreadPct=" + UrlEncode(spreadPctStr)
              + "&msg=" + UrlEncode(msg);
   char post[], result[];
   string headers;
   WebRequest("GET", url, "", 3000, post, result, headers);
   g_lastStatus = status + " " + action + " " + sym + ": " + msg;
   Print("[V2-MT5] ", g_lastStatus);
}

//+------------------------------------------------------------------+
//| Find existing position opened by this EA on xmSym                |
//+------------------------------------------------------------------+
ulong FindPositionTicket(string xmSym, long &outType) {
   outType = -1;
   for(int i = PositionsTotal() - 1; i >= 0; i--) {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      if(PositionGetString(POSITION_SYMBOL) == xmSym && PositionGetInteger(POSITION_MAGIC) == MagicNumber) {
         outType = PositionGetInteger(POSITION_TYPE);
         return ticket;
      }
   }
   return 0;
}

//+------------------------------------------------------------------+
//| Calculate exact XM lot so real SL loss (incl. spread) <= riskUsd |
//+------------------------------------------------------------------+
double CalcSafeLot(string xmSym, double entryPx, double slPx, double riskUsd) {
   double slDist = MathAbs(entryPx - slPx);
   if(slDist <= 0 || riskUsd <= 0) return 0.0;

   double tickSize  = SymbolInfoDouble(xmSym, SYMBOL_TRADE_TICK_SIZE);
   double tickValue = SymbolInfoDouble(xmSym, SYMBOL_TRADE_TICK_VALUE);
   double volMin    = SymbolInfoDouble(xmSym, SYMBOL_VOLUME_MIN);
   double volMax    = SymbolInfoDouble(xmSym, SYMBOL_VOLUME_MAX);
   double volStep   = SymbolInfoDouble(xmSym, SYMBOL_VOLUME_STEP);

   if(tickSize <= 0 || tickValue <= 0 || volStep <= 0) return 0.0;

   double lossPer1Lot = (slDist / tickSize) * tickValue;
   if(lossPer1Lot <= 0) return 0.0;

   double rawLots = riskUsd / lossPer1Lot;
   double stepped = MathFloor(rawLots / volStep) * volStep;
   stepped = NormalizeDouble(stepped, 2);

   if(stepped < volMin) return 0.0; // Even min lot exceeds max riskUsd -> skip safely
   if(stepped > volMax) stepped = volMax;
   return stepped;
}

//+------------------------------------------------------------------+
//| Execute a single command from V2                                 |
//+------------------------------------------------------------------+
void ProcessCommand(string line) {
   string parts[];
   int count = StringSplit(line, '|', parts);
   if(count < 8 || parts[0] != "CMD") return;

   string id          = parts[1];
   string action      = parts[2];
   string binSym      = parts[3];
   double slPx        = StringToDouble(parts[4]);
   double tpPx        = StringToDouble(parts[5]);
   double riskUsd     = StringToDouble(parts[6]);
   double maxSprdPct  = StringToDouble(parts[7]);
   if(maxSprdPct <= 0) maxSprdPct = FallbackMaxSpreadPct;

   // Demo safety check
   long accMode = AccountInfoInteger(ACCOUNT_TRADE_MODE);
   if(accMode == ACCOUNT_TRADE_MODE_REAL && !AllowRealAccount) {
      SendAck(id, action, binSym, "BLOCKED", "0", "0", "Real account blocked (AllowRealAccount=false)");
      return;
   }

   string xmSym = ResolveXmSymbol(binSym);
   if(xmSym == "") {
      SendAck(id, action, binSym, "ERROR", "0", "0", "Symbol not found in XM Market Watch");
      return;
   }

   int digits   = (int)SymbolInfoInteger(xmSym, SYMBOL_DIGITS);
   double point = SymbolInfoDouble(xmSym, SYMBOL_POINT);
   double ask   = SymbolInfoDouble(xmSym, SYMBOL_ASK);
   double bid   = SymbolInfoDouble(xmSym, SYMBOL_BID);
   double spread = ask - bid;
   double stopsDist = SymbolInfoInteger(xmSym, SYMBOL_TRADE_STOPS_LEVEL) * point;

   long posType = -1;
   ulong ticket = FindPositionTicket(xmSym, posType);

   // --- CLOSE ---
   if(action == "CLOSE") {
      if(ticket == 0) {
         SendAck(id, action, xmSym, "SKIP", "0", "0", "No open position to close");
         return;
      }
      if(trade.PositionClose(ticket)) {
         SendAck(id, action, xmSym, "OK", "0", "0", "Position closed #" + IntegerToString(ticket));
      } else {
         SendAck(id, action, xmSym, "ERROR", "0", "0", "Close failed: " + trade.ResultRetcodeDescription());
      }
      return;
   }

   // --- MODIFY SL (BE+ / SuperTrend Trail) ---
   if(action == "MODIFY_SL") {
      if(ticket == 0) {
         SendAck(id, action, xmSym, "SKIP", "0", "0", "No open position to trail");
         return;
      }
      if(!PositionSelectByTicket(ticket)) return;
      double curSL = PositionGetDouble(POSITION_SL);
      double curTP = PositionGetDouble(POSITION_TP);
      // SELL SL triggers on Ask (Bid + spread), while app SL is Bid-based
      double newSL = (posType == POSITION_TYPE_SELL)
         ? NormalizeDouble(slPx + spread, digits)
         : NormalizeDouble(slPx, digits);

      // Only tighten SL in profitable direction + respect broker stops level
      if(posType == POSITION_TYPE_BUY) {
         if(newSL >= bid - stopsDist) {
            SendAck(id, action, xmSym, "SKIP", "0", "0", "SL too close to Bid");
            return;
         }
         if(curSL > 0 && newSL <= curSL + point) return;
      } else {
         if(newSL <= ask + stopsDist) {
            SendAck(id, action, xmSym, "SKIP", "0", "0", "SL too close to Ask");
            return;
         }
         if(curSL > 0 && newSL >= curSL - point) return;
      }

      if(trade.PositionModify(ticket, newSL, curTP)) {
         SendAck(id, action, xmSym, "OK", "0", "0", "SL moved -> " + DoubleToString(newSL, digits));
      } else {
         SendAck(id, action, xmSym, "ERROR", "0", "0", "ModifySL failed: " + trade.ResultRetcodeDescription());
      }
      return;
   }

   // --- OPEN BUY / OPEN SELL ---
   if(action == "OPEN_BUY" || action == "OPEN_SELL") {
      bool isBuy = (action == "OPEN_BUY");
      if(ticket != 0) {
         if((isBuy && posType == POSITION_TYPE_BUY) || (!isBuy && posType == POSITION_TYPE_SELL)) {
            SendAck(id, action, xmSym, "SKIP", "0", "0", "Already in same direction #" + IntegerToString(ticket));
            return;
         }
         // Close opposite position first
         trade.PositionClose(ticket);
         Sleep(200);
      }

      double entryPx = isBuy ? ask : bid;
      // SELL SL triggers on Ask (Bid + spread), so add spread buffer to match app's Bid SL
      double normSL  = isBuy ? NormalizeDouble(slPx, digits) : NormalizeDouble(slPx + spread, digits);
      double normTP  = tpPx > 0 ? NormalizeDouble(tpPx, digits) : 0.0;

      // Validate SL side
      if(isBuy && normSL >= entryPx - stopsDist) {
         SendAck(id, action, xmSym, "SKIP", "0", "0", "Invalid BUY SL >= Ask");
         return;
      }
      if(!isBuy && normSL <= entryPx + stopsDist) {
         SendAck(id, action, xmSym, "SKIP", "0", "0", "Invalid SELL SL <= Bid");
         return;
      }

      // LIVE XM SPREAD GUARD (measured against Bid-based SL distance so guard stays strict)
      double rawSlDist = MathAbs(entryPx - NormalizeDouble(slPx, digits));
      double spreadPctOfSl = rawSlDist > 0 ? (spread / rawSlDist) * 100.0 : 999.0;
      if(spreadPctOfSl > maxSprdPct) {
         SendAck(id, action, xmSym, "SKIP_SPREAD", "0", DoubleToString(spreadPctOfSl, 1),
                 "XM Spread too wide (" + DoubleToString(spreadPctOfSl, 1) + "% of SL > " + DoubleToString(maxSprdPct, 0) + "%)");
         return;
      }

      // REAL XM SPREAD-ADJUSTED LOT SIZE (strictly <= riskUsd)
      double lots = CalcSafeLot(xmSym, entryPx, normSL, riskUsd);
      if(lots <= 0) {
         SendAck(id, action, xmSym, "SKIP_RISK", "0", DoubleToString(spreadPctOfSl, 1),
                 "Even min XM lot exceeds $" + DoubleToString(riskUsd, 2) + " risk");
         return;
      }

      bool ok = isBuy
         ? trade.Buy(lots, xmSym, 0.0, normSL, normTP, "STv2 BUY")
         : trade.Sell(lots, xmSym, 0.0, normSL, normTP, "STv2 SELL");

      if(ok) {
         SendAck(id, action, xmSym, "OK", DoubleToString(lots, 2), DoubleToString(spreadPctOfSl, 1),
                 "Opened #" + IntegerToString(trade.ResultOrder()) + " @ " + DoubleToString(entryPx, digits)
                 + " SL=" + DoubleToString(normSL, digits) + " (Sprd " + DoubleToString(spreadPctOfSl, 1) + "%)");
      } else {
         SendAck(id, action, xmSym, "ERROR", DoubleToString(lots, 2), DoubleToString(spreadPctOfSl, 1),
                 "Order failed: " + trade.ResultRetcodeDescription());
      }
   }
}

//+------------------------------------------------------------------+
//| Expert initialization                                            |
//+------------------------------------------------------------------+
int OnInit() {
   trade.SetExpertMagicNumber(MagicNumber);
   trade.SetDeviationInPoints(SlippagePoints);
   EventSetTimer(MathMax(1, PollSeconds));
   Print("[V2-MT5] Bridge started. Polling ", BridgeUrl, " every ", PollSeconds, "s");
   UpdateHud();
   return(INIT_SUCCEEDED);
}

void OnDeinit(const int reason) {
   EventKillTimer();
   Comment("");
}

void UpdateHud() {
   string modeStr = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO) ? "DEMO" : "REAL";
   Comment(
      "=== SuperTrend Pro v2 <-> XM MT5 Bridge ===\n",
      "Account : ", AccountInfoInteger(ACCOUNT_LOGIN), " (", modeStr, ")\n",
      "Balance : $", DoubleToString(AccountInfoDouble(ACCOUNT_BALANCE), 2),
      " | Equity: $", DoubleToString(AccountInfoDouble(ACCOUNT_EQUITY), 2), "\n",
      "Server  : ", BridgeUrl, " | Polls: ", g_pollCount, "\n",
      "Status  : ", g_lastStatus
   );
}

//+------------------------------------------------------------------+
//| Timer poll loop                                                  |
//+------------------------------------------------------------------+
void OnTimer() {
   string modeStr = (AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO) ? "DEMO" : "REAL";
   string url = BridgeUrl + "/api/mt5/poll?mode=" + modeStr
              + "&login=" + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN))
              + "&balance=" + DoubleToString(AccountInfoDouble(ACCOUNT_BALANCE), 2)
              + "&equity=" + DoubleToString(AccountInfoDouble(ACCOUNT_EQUITY), 2)
              + "&server=" + UrlEncode(AccountInfoString(ACCOUNT_SERVER));

   char post[], result[];
   string headers;
   int res = WebRequest("GET", url, "", 3000, post, result, headers);
   if(res == -1) {
      int err = GetLastError();
      if(err == 4014) {
         g_lastStatus = "Add " + BridgeUrl + " to Tools -> Options -> Expert Advisors -> Allow WebRequest!";
      } else {
         g_lastStatus = "Cannot reach V2 server (err " + IntegerToString(err) + ")";
      }
      UpdateHud();
      return;
   }

   g_pollCount++;
   string body = CharArrayToString(result, 0, WHOLE_ARRAY, CP_UTF8);
   if(body == "NONE" || body == "") {
      if(StringFind(g_lastStatus, "Cannot reach") >= 0 || StringFind(g_lastStatus, "Waiting") >= 0 || StringFind(g_lastStatus, "Allow WebRequest") >= 0) {
         g_lastStatus = "CONNECTED (Listening for V2 signals...)";
      }
      UpdateHud();
      return;
   }

   string lines[];
   int n = StringSplit(body, '\n', lines);
   for(int i = 0; i < n; i++) {
      StringTrimRight(lines[i]);
      StringTrimLeft(lines[i]);
      if(StringLen(lines[i]) == 0) continue;
      if(StringFind(lines[i], "SYNC|") == 0) {
         string sp[];
         if(StringSplit(lines[i], '|', sp) >= 4) {
            PushMt5Candles(sp[1], sp[2], sp[3]);
         }
      } else {
         ProcessCommand(lines[i]);
      }
   }
   UpdateHud();
}
//+------------------------------------------------------------------+
