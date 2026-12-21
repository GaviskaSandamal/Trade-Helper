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
string g_lastStatus     = "Waiting for V2 server...";
int    g_pollCount      = 0;
string g_manualAutoTf   = "off"; // "off" | "5m" | "15m"
int    g_manualStPeriod = 10;
double g_manualStMult   = 3.0;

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
   double liveBid = SymbolInfoDouble(xmSym, SYMBOL_BID);
   double liveAsk = SymbolInfoDouble(xmSym, SYMBOL_ASK);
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
              + "&mode=" + UrlEncode(mode)
              + "&bid=" + DoubleToString(liveBid, digits)
              + "&ask=" + DoubleToString(liveAsk, digits);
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
//| Calculate exact KivancOzbilgic SuperTrend (hl2, RMA ATR) on TF   |
//+------------------------------------------------------------------+
bool CalcSuperTrendTf(string xmSym, ENUM_TIMEFRAMES tf, int period, double mult, int &outTrend, double &outLine, bool closedBarOnly = false) {
   outTrend = 0;
   outLine  = 0.0;
   if(period < 2) period = 10;
   if(mult <= 0.0) mult = 3.0;

   SymbolSelect(xmSym, true);
   MqlRates rates[];
   ArraySetAsSeries(rates, false);
   int copied = CopyRates(xmSym, tf, 0, 500, rates);
   if(copied < period + 5) {
      Sleep(250);
      copied = CopyRates(xmSym, tf, 0, 500, rates);
   }
   if(copied < period + 5) return false;

   int endIdx = closedBarOnly ? (copied - 2) : (copied - 1);
   if(endIdx < period) return false;

   double tr[];
   ArrayResize(tr, copied);
   tr[0] = rates[0].high - rates[0].low;
   for(int i = 1; i <= endIdx; i++) {
      double hl = rates[i].high - rates[i].low;
      double hc = MathAbs(rates[i].high - rates[i - 1].close);
      double lc = MathAbs(rates[i].low  - rates[i - 1].close);
      tr[i] = MathMax(hl, MathMax(hc, lc));
   }

   double atr = 0.0;
   for(int i = 0; i < period; i++) atr += tr[i];
   atr /= (double)period;

   double prevUp = 0.0, prevDn = 0.0;
   int trend = 1;
   bool hasPrev = false;

   for(int i = period - 1; i <= endIdx; i++) {
      if(i >= period) {
         atr = (atr * (period - 1) + tr[i]) / (double)period;
      }
      double src = (rates[i].high + rates[i].low) / 2.0;
      double u = src - mult * atr;
      double d = src + mult * atr;
      if(hasPrev) {
         if(rates[i - 1].close > prevUp) u = MathMax(u, prevUp);
         if(rates[i - 1].close < prevDn) d = MathMin(d, prevDn);
         if(trend == -1 && rates[i].close > prevDn) trend = 1;
         else if(trend == 1 && rates[i].close < prevUp) trend = -1;
      }
      prevUp = u;
      prevDn = d;
      hasPrev = true;
   }

   outTrend = trend;
   outLine  = (trend == 1) ? prevUp : prevDn;
   return (outLine > 0.0);
}

//+------------------------------------------------------------------+
//| Set/tighten SL of open manual trades to 5m or 15m SuperTrend     |
//+------------------------------------------------------------------+
void ApplyManualStSl(string id, string actionName, string targetAppSym, ENUM_TIMEFRAMES tf, string tfLbl, int stPeriod, double stMult, bool isAutoMode = false) {
   long accMode = AccountInfoInteger(ACCOUNT_TRADE_MODE);
   if(accMode == ACCOUNT_TRADE_MODE_REAL && !AllowRealAccount) {
      if(!isAutoMode) SendAck(id, actionName, targetAppSym, "BLOCKED", "0", "0", "Real account blocked (AllowRealAccount=false)");
      return;
   }

   string wantXm = "";
   if(targetAppSym != "" && targetAppSym != "ALL") {
      wantXm = ResolveXmSymbol(targetAppSym, false);
   }

   int manualFound = 0;
   int updatedCount = 0;
   int errCount = 0;
   string details = "";

   for(int i = PositionsTotal() - 1; i >= 0; i--) {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      // Only target manually placed trades (non-EA magic)
      if(PositionGetInteger(POSITION_MAGIC) == MagicNumber) continue;

      string posSym = PositionGetString(POSITION_SYMBOL);
      if(targetAppSym != "" && targetAppSym != "ALL") {
         if(wantXm != "" && posSym != wantXm) continue;
         if(wantXm == "" && posSym != targetAppSym) continue;
      }

      long posType = PositionGetInteger(POSITION_TYPE);
      if(posType != POSITION_TYPE_BUY && posType != POSITION_TYPE_SELL) continue;
      manualFound++;

      bool isBuy   = (posType == POSITION_TYPE_BUY);
      double curSL = PositionGetDouble(POSITION_SL);
      double curTP = PositionGetDouble(POSITION_TP);
      int digits   = (int)SymbolInfoInteger(posSym, SYMBOL_DIGITS);
      double point = SymbolInfoDouble(posSym, SYMBOL_POINT);
      double bid   = SymbolInfoDouble(posSym, SYMBOL_BID);
      double ask   = SymbolInfoDouble(posSym, SYMBOL_ASK);
      double spread = MathMax(0.0, ask - bid);
      double stopsDist = SymbolInfoInteger(posSym, SYMBOL_TRADE_STOPS_LEVEL) * point;

      int stTrend = 0;
      double stLine = 0.0;
      // Auto-trail uses confirmed closed bars so intra-bar spikes/spread jitter never prematurely choke trades
      if(!CalcSuperTrendTf(posSym, tf, stPeriod, stMult, stTrend, stLine, isAutoMode)) {
         if(!isAutoMode) {
            if(details != "") details += "; ";
            details += posSym + " " + tfLbl + " bars loading (click again)";
         }
         continue;
      }

      if(isBuy && stTrend != 1) {
         if(!isAutoMode) {
            if(details != "") details += "; ";
            details += posSym + " BUY skipped (" + tfLbl + " ST is DOWN @ " + DoubleToString(stLine, digits) + ")";
         }
         continue;
      }
      if(!isBuy && stTrend != -1) {
         if(!isAutoMode) {
            if(details != "") details += "; ";
            details += posSym + " SELL skipped (" + tfLbl + " ST is UP @ " + DoubleToString(stLine, digits) + ")";
         }
         continue;
      }

      // SELL SL triggers on Ask (Bid + spread), while chart ST line is Bid-based
      double newSL = isBuy
         ? NormalizeDouble(stLine, digits)
         : NormalizeDouble(stLine + spread, digits);

      if(isBuy && newSL >= bid - stopsDist) {
         if(!isAutoMode) {
            if(details != "") details += "; ";
            details += posSym + " BUY " + tfLbl + " ST too close to Bid";
         }
         continue;
      }
      if(!isBuy && newSL <= ask + stopsDist) {
         if(!isAutoMode) {
            if(details != "") details += "; ";
            details += posSym + " SELL " + tfLbl + " ST too close to Ask";
         }
         continue;
      }

      // Rule: Set if NO manual SL (curSL <= 0) OR ST SL gives smaller loss (higher SL for BUY, lower SL for SELL)
      if(curSL > 0.0) {
         double minStep = isAutoMode ? MathMax(point * 10.0, bid * 0.0003) : point;
         if(MathAbs(newSL - curSL) <= minStep) {
            if(!isAutoMode) {
               if(details != "") details += "; ";
               details += posSym + " SL already @ " + tfLbl + " ST (" + DoubleToString(curSL, digits) + ")";
            }
            continue;
         }
         if(isBuy && newSL < curSL + minStep) {
            if(!isAutoMode) {
               if(details != "") details += "; ";
               details += posSym + " kept tighter manual SL " + DoubleToString(curSL, digits) + " > " + tfLbl + " ST " + DoubleToString(newSL, digits);
            }
            continue;
         }
         if(!isBuy && newSL > curSL - minStep) {
            if(!isAutoMode) {
               if(details != "") details += "; ";
               details += posSym + " kept tighter manual SL " + DoubleToString(curSL, digits) + " < " + tfLbl + " ST " + DoubleToString(newSL, digits);
            }
            continue;
         }
      }

      if(trade.PositionModify(ticket, newSL, curTP)) {
         updatedCount++;
         if(details != "") details += "; ";
         details += posSym + " #" + IntegerToString((long)ticket) + " SL -> " + DoubleToString(newSL, digits) + " (" + tfLbl + " ST)";
      } else {
         errCount++;
         if(!isAutoMode) {
            if(details != "") details += "; ";
            details += posSym + " #" + IntegerToString((long)ticket) + " fail: " + trade.ResultRetcodeDescription();
         }
      }
   }

   if(isAutoMode) {
      if(updatedCount > 0) {
         SendAck("auto-manst-" + IntegerToString((long)TimeCurrent()) + "-" + IntegerToString(g_pollCount),
                 "AUTO_MANUAL_ST_SL", "ALL", "OK", IntegerToString(updatedCount), "0", details);
      }
      return;
   }

   string ackSym = (targetAppSym == "" ? "ALL" : targetAppSym);
   if(manualFound == 0) {
      SendAck(id, actionName, ackSym, "SKIP", "0", "0", "No open manual XM trades found");
   } else if(updatedCount > 0) {
      SendAck(id, actionName, ackSym, "OK", IntegerToString(updatedCount), "0", details);
   } else if(errCount > 0) {
      SendAck(id, actionName, ackSym, "ERROR", "0", "0", details);
   } else {
      SendAck(id, actionName, ackSym, "SKIP", "0", "0", details);
   }
}

void RunAutoManualTrailIfEnabled() {
   if(g_manualAutoTf != "5m" && g_manualAutoTf != "15m") return;
   if(g_pollCount % 2 != 0) return; // Check every ~4 seconds
   bool hasManual = false;
   for(int i = PositionsTotal() - 1; i >= 0; i--) {
      ulong ticket = PositionGetTicket(i);
      if(ticket > 0 && PositionGetInteger(POSITION_MAGIC) != MagicNumber) {
         hasManual = true;
         break;
      }
   }
   if(!hasManual) return;
   bool is5m = (g_manualAutoTf == "5m");
   ApplyManualStSl("auto", "AUTO_MANUAL_ST_SL", "ALL", is5m ? PERIOD_M5 : PERIOD_M15, is5m ? "5m" : "15m", g_manualStPeriod, g_manualStMult, true);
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

   if(action == "MANUAL_ST5_SL" || action == "MANUAL_ST15_SL") {
      int stPeriod = (int)MathRound(slPx);
      double stMult = tpPx;
      bool is5m = (action == "MANUAL_ST5_SL");
      ApplyManualStSl(id, action, binSym, is5m ? PERIOD_M5 : PERIOD_M15, is5m ? "5m" : "15m", stPeriod, stMult);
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
         double fillPx = (trade.ResultPrice() > 0) ? trade.ResultPrice() : entryPx;
         SendAck(id, action, xmSym, "OK", DoubleToString(lots, 2), DoubleToString(spreadPctOfSl, 1),
                 "Opened #" + IntegerToString(trade.ResultOrder()) + " @ " + DoubleToString(fillPx, digits)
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
   string autoManStr = (g_manualAutoTf == "5m" || g_manualAutoTf == "15m") ? (g_manualAutoTf + " SuperTrend (ON)") : "OFF";
   Comment(
      "=== SuperTrend Pro v2 <-> XM MT5 Bridge ===\n",
      "Account : ", AccountInfoInteger(ACCOUNT_LOGIN), " (", modeStr, ")\n",
      "Balance : $", DoubleToString(AccountInfoDouble(ACCOUNT_BALANCE), 2),
      " | Equity: $", DoubleToString(AccountInfoDouble(ACCOUNT_EQUITY), 2), "\n",
      "Server  : ", BridgeUrl, " | Polls: ", g_pollCount, "\n",
      "Manual Auto-SL : ", autoManStr, "\n",
      "Status  : ", g_lastStatus
   );
}

//+------------------------------------------------------------------+
//| Build live Bid/Ask quotes & open XM positions telemetry          |
//+------------------------------------------------------------------+
string MapXmSymbolToApp(string posXmSym, string &appSyms[], string &xmSyms[], int count) {
   for(int i = 0; i < count; i++) {
      if(xmSyms[i] != "" && posXmSym == xmSyms[i]) return appSyms[i];
   }
   string up = posXmSym;
   StringToUpper(up);
   if(StringFind(up, "GOLD") == 0 || StringFind(up, "XAUUSD") == 0) return "GOLD";
   if(StringFind(up, "US500") == 0 || StringFind(up, "SPX500") == 0 || StringFind(up, "SP500") == 0) return "US500";
   if(StringFind(up, "BTCUSD") == 0) return "BTCUSDT";
   if(StringFind(up, "ETHUSD") == 0) return "ETHUSDT";
   if(StringFind(up, "SOLUSD") == 0) return "SOLUSDT";
   if(StringFind(up, "BNBUSD") == 0) return "BNBUSDT";
   if(StringFind(up, "XRPUSD") == 0) return "XRPUSDT";
   if(StringFind(up, "DOGEUSD") == 0) return "DOGEUSDT";
   return "";
}

double CalcPositionCommission(long posIdentifier) {
   if(posIdentifier <= 0) return 0.0;
   if(!HistorySelectByPosition(posIdentifier)) return 0.0;
   double comm = 0.0;
   int deals = HistoryDealsTotal();
   for(int d = 0; d < deals; d++) {
      ulong dt = HistoryDealGetTicket(d);
      if(dt > 0) comm += HistoryDealGetDouble(dt, DEAL_COMMISSION);
   }
   return comm;
}

string BuildLiveTelemetryPayload() {
   string appSyms[8] = {"BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT", "GOLD", "US500"};
   string xmSyms[8];
   string out = "";

   for(int i = 0; i < 8; i++) {
      xmSyms[i] = ResolveXmSymbol(appSyms[i], false);
      if(xmSyms[i] == "") continue;
      double bid = SymbolInfoDouble(xmSyms[i], SYMBOL_BID);
      double ask = SymbolInfoDouble(xmSyms[i], SYMBOL_ASK);
      if(bid <= 0 || ask <= 0) continue;
      int digits = (int)SymbolInfoInteger(xmSyms[i], SYMBOL_DIGITS);
      double cs  = SymbolInfoDouble(xmSyms[i], SYMBOL_TRADE_CONTRACT_SIZE);
      double ts  = SymbolInfoDouble(xmSyms[i], SYMBOL_TRADE_TICK_SIZE);
      double tv  = SymbolInfoDouble(xmSyms[i], SYMBOL_TRADE_TICK_VALUE);
      out += "QUOTE|" + appSyms[i] + "|" + xmSyms[i]
           + "|" + DoubleToString(bid, digits)
           + "|" + DoubleToString(ask, digits)
           + "|" + DoubleToString(cs, 4)
           + "|" + DoubleToString(ts, 8)
           + "|" + DoubleToString(tv, 8) + "\n";
   }

   int totalPos = PositionsTotal();
   for(int i = 0; i < totalPos; i++) {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0) continue;
      long pType = PositionGetInteger(POSITION_TYPE);
      if(pType != POSITION_TYPE_BUY && pType != POSITION_TYPE_SELL) continue;
      string posXmSym = PositionGetString(POSITION_SYMBOL);
      string appSym = MapXmSymbolToApp(posXmSym, appSyms, xmSyms, 8);
      if(appSym == "") continue;

      int pDigits     = (int)SymbolInfoInteger(posXmSym, SYMBOL_DIGITS);
      string sideStr  = (pType == POSITION_TYPE_BUY) ? "BUY" : "SELL";
      double lots     = PositionGetDouble(POSITION_VOLUME);
      double openPx   = PositionGetDouble(POSITION_PRICE_OPEN);
      double curPx    = PositionGetDouble(POSITION_PRICE_CURRENT);
      double sl       = PositionGetDouble(POSITION_SL);
      double tp       = PositionGetDouble(POSITION_TP);
      double profit   = PositionGetDouble(POSITION_PROFIT);
      double swap     = PositionGetDouble(POSITION_SWAP);
      double comm     = CalcPositionCommission(PositionGetInteger(POSITION_IDENTIFIER));
      long openTime   = PositionGetInteger(POSITION_TIME);
      long magic      = PositionGetInteger(POSITION_MAGIC);

      out += "POS|" + appSym + "|" + posXmSym
           + "|" + IntegerToString((long)ticket)
           + "|" + sideStr
           + "|" + DoubleToString(lots, 4)
           + "|" + DoubleToString(openPx, pDigits)
           + "|" + DoubleToString(curPx, pDigits)
           + "|" + DoubleToString(sl, pDigits)
           + "|" + DoubleToString(tp, pDigits)
           + "|" + DoubleToString(profit, 2)
           + "|" + DoubleToString(swap, 2)
           + "|" + DoubleToString(comm, 2)
           + "|" + IntegerToString(openTime)
           + "|" + IntegerToString(magic) + "\n";
   }
   return out;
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

   string telemetry = BuildLiveTelemetryPayload();
   char post[], result[];
   if(StringLen(telemetry) > 0) {
      StringToCharArray(telemetry, post, 0, StringLen(telemetry), CP_UTF8);
   }
   string headers;
   int res = WebRequest("POST", url, "Content-Type: text/plain; charset=utf-8\r\n", 3000, post, result, headers);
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
      RunAutoManualTrailIfEnabled();
      UpdateHud();
      return;
   }

   string lines[];
   int n = StringSplit(body, '\n', lines);
   for(int i = 0; i < n; i++) {
      StringTrimRight(lines[i]);
      StringTrimLeft(lines[i]);
      if(StringLen(lines[i]) == 0) continue;
      if(StringFind(lines[i], "MANUAL_CFG|") == 0) {
         string mp[];
         if(StringSplit(lines[i], '|', mp) >= 4) {
            g_manualAutoTf   = mp[1];
            g_manualStPeriod = MathMax(2, (int)StringToInteger(mp[2]));
            g_manualStMult   = MathMax(0.5, StringToDouble(mp[3]));
         }
      } else if(StringFind(lines[i], "SYNC|") == 0) {
         string sp[];
         if(StringSplit(lines[i], '|', sp) >= 4) {
            PushMt5Candles(sp[1], sp[2], sp[3]);
         }
      } else {
         ProcessCommand(lines[i]);
      }
   }
   RunAutoManualTrailIfEnabled();
   UpdateHud();
}
//+------------------------------------------------------------------+
