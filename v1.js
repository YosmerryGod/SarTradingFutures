/**
 * ============================================================
 * BINANCE FUTURES BOT + TELEGRAM (COMPLETE VERSION)
 * with HYBRID Take Profit for Maximum Winrate
 * ============================================================
 */

const axios = require('axios');
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

// ================= CONFIG =================
const BASE_URL = 'https://fapi.binance.com';

const MAX_COINS = 10;
const SAR_STEP = 0.01;
const SAR_MAX = 0.1;
const ATR_MULTIPLIER = 1.5;

// ===== TAKE PROFIT SETTINGS =====
const TP_MODE = 'HYBRID';            // Options: 'HYBRID', 'FIXED_RR', 'TRAILING_PERCENT', 'TRAILING_SAR'
const INITIAL_TP_RR = 1.5;           // First TP at 1.5R (for HYBRID mode)
const PARTIAL_EXIT_PERCENT = 0.5;    // Exit 50% at first TP (for HYBRID mode)
const RISK_REWARD_RATIO = 2;         // For FIXED_RR mode only
const TRAILING_PERCENT = 2;          // For TRAILING_PERCENT mode

const BOT_TOKEN = '8597838297:AAGfMe2-UclZ36wADECC9nwa1IR6qAHrf0A';
const CHAT_ID = '6838814141';

// ===== PAPER ACCOUNT =====
let balance = 30;
const INITIAL_BALANCE = 30;
const RISK_PER_TRADE = 0.05;

let totalTrades = 0;
let winTrades = 0;
let lossTrades = 0;

// ===== TRADING MODE =====
const ALLOW_LONG = true;
const ALLOW_SHORT = true;

// ===== SYMBOL SOURCE =====
const SYMBOL_JSON_PATH = path.join(__dirname, 'symbolsFutures.json');

// ===== STATE =====
let volatileSymbols = [];
let lastVolatileUpdate = null;
const positions = {};
const lastProcessedCandle = {};
const highestPrice = {};  // For trailing stop
const lowestPrice = {};   // For trailing stop

// ===== BOT STATE =====
let botRunning = true;
let fastScanInterval = null;
let slowScanInterval = null;

// ===== DATABASE =====
const DB_PATH = path.join(__dirname, 'trading_history.db');
let db;

// ===== LOGGING =====
const LOG_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

const LOG_FILE = path.join(LOG_DIR, `trading_${new Date().toISOString().split('T')[0]}.log`);
const ERROR_FILE = path.join(LOG_DIR, `error_${new Date().toISOString().split('T')[0]}.log`);

function log(level, message, data = null) {
  const t = new Date().toISOString();
  const msg = data
    ? `[${t}] ${level}: ${message} | ${JSON.stringify(data)}`
    : `[${t}] ${level}: ${message}`;

  console.log(msg);
  fs.appendFileSync(level === 'ERROR' ? ERROR_FILE : LOG_FILE, msg + '\n');
}

// ================= DATABASE INITIALIZATION =================
function initDatabase() {
  return new Promise((resolve, reject) => {
    db = new sqlite3.Database(DB_PATH, (err) => {
      if (err) {
        log('ERROR', 'Database connection failed', { error: err.message });
        reject(err);
        return;
      }
      
      log('INFO', 'Database connected');
      
      // Create trades table
      db.run(`
        CREATE TABLE IF NOT EXISTS trades (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          symbol TEXT NOT NULL,
          side TEXT NOT NULL,
          entry_price REAL NOT NULL,
          exit_price REAL NOT NULL,
          quantity REAL NOT NULL,
          pnl REAL NOT NULL,
          pnl_percentage REAL NOT NULL,
          stop_loss REAL NOT NULL,
          take_profit REAL,
          exit_reason TEXT NOT NULL,
          is_partial BOOLEAN DEFAULT 0,
          entry_time DATETIME DEFAULT CURRENT_TIMESTAMP,
          exit_time DATETIME DEFAULT CURRENT_TIMESTAMP,
          balance_after REAL NOT NULL
        )
      `, (err) => {
        if (err) {
          log('ERROR', 'Failed to create trades table', { error: err.message });
          reject(err);
          return;
        }
        
        // Create daily balance snapshots table
        db.run(`
          CREATE TABLE IF NOT EXISTS balance_snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            balance REAL NOT NULL,
            total_trades INTEGER NOT NULL,
            win_trades INTEGER NOT NULL,
            loss_trades INTEGER NOT NULL,
            snapshot_date DATE DEFAULT CURRENT_DATE,
            snapshot_time DATETIME DEFAULT CURRENT_TIMESTAMP
          )
        `, (err) => {
          if (err) {
            log('ERROR', 'Failed to create balance_snapshots table', { error: err.message });
            reject(err);
          } else {
            log('INFO', 'Database tables ready');
            resolve();
          }
        });
      });
    });
  });
}

// ================= DATABASE FUNCTIONS =================
function saveTradeHistory(symbol, side, entry, exit, qty, pnl, sl, tp, exitReason, isPartial = false) {
  const pnlPercentage = side === 'LONG' 
    ? ((exit - entry) / entry) * 100
    : ((entry - exit) / entry) * 100;
  
  return new Promise((resolve, reject) => {
    db.run(`
      INSERT INTO trades (symbol, side, entry_price, exit_price, quantity, pnl, pnl_percentage, stop_loss, take_profit, exit_reason, is_partial, balance_after)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [symbol, side, entry, exit, qty, pnl, pnlPercentage, sl, tp, exitReason, isPartial ? 1 : 0, balance], (err) => {
      if (err) {
        log('ERROR', 'Failed to save trade history', { error: err.message });
        reject(err);
      } else {
        log('INFO', 'Trade saved to history', { symbol, side, pnl, exitReason, isPartial });
        resolve();
      }
    });
  });
}

function saveBalanceSnapshot() {
  return new Promise((resolve, reject) => {
    db.run(`
      INSERT INTO balance_snapshots (balance, total_trades, win_trades, loss_trades)
      VALUES (?, ?, ?, ?)
    `, [balance, totalTrades, winTrades, lossTrades], (err) => {
      if (err) {
        log('ERROR', 'Failed to save balance snapshot', { error: err.message });
        reject(err);
      } else {
        resolve();
      }
    });
  });
}

function getTradeHistory(limit = 10) {
  return new Promise((resolve, reject) => {
    db.all(`
      SELECT * FROM trades
      ORDER BY exit_time DESC
      LIMIT ?
    `, [limit], (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

function getAccountGrowth() {
  return new Promise((resolve, reject) => {
    db.all(`
      SELECT 
        DATE(snapshot_date) as date,
        balance,
        total_trades,
        win_trades,
        loss_trades
      FROM balance_snapshots
      ORDER BY snapshot_date DESC
      LIMIT 30
    `, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

function getTradeStats() {
  return new Promise((resolve, reject) => {
    db.get(`
      SELECT 
        COUNT(*) as total,
        SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END) as wins,
        SUM(CASE WHEN pnl < 0 THEN 1 ELSE 0 END) as losses,
        SUM(pnl) as total_pnl,
        AVG(pnl) as avg_pnl,
        MAX(pnl) as max_win,
        MIN(pnl) as max_loss,
        AVG(CASE WHEN pnl > 0 THEN pnl END) as avg_win,
        AVG(CASE WHEN pnl < 0 THEN pnl END) as avg_loss
      FROM trades
    `, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

// ================= BINANCE SAFE REQUEST =================
async function binanceGet(url, params = {}, retries = 2) {
  try {
    return await axios.get(url, { params, timeout: 10000 });
  } catch (err) {
    if (retries > 0 && err.code === 'ECONNABORTED') {
      await new Promise(r => setTimeout(r, 300));
      return binanceGet(url, params, retries - 1);
    }
    throw err;
  }
}

// ================= TELEGRAM =================
async function sendTelegram(text) {
  try {
    await axios.post(
      `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`,
      {
        chat_id: CHAT_ID,
        text,
        parse_mode: 'Markdown'
      }
    );
  } catch (err) {
    log('ERROR', 'Telegram send failed', { error: err.message });
  }
}

// ================= TELEGRAM COMMAND HANDLER =================
async function handleTelegramCommand(msg) {
  const text = msg.text || '';
  const chatId = msg.chat.id;

  if (chatId.toString() !== CHAT_ID.toString()) return;

  if (text === '/start' || text === '/help') {
    return sendTelegram(
      `🤖 *BOT COMMANDS*\n\n` +
      `*📊 Status & Info:*\n` +
      `/status - Bot status & stats\n` +
      `/positions - Open positions\n` +
      `/balance - Account balance\n` +
      `/mode - TP mode settings\n` +
      `/risk - Risk management info\n\n` +
      `*📈 Performance:*\n` +
      `/history - Last 10 trades\n` +
      `/stats - Trading statistics\n` +
      `/performance - Performance metrics\n` +
      `/growth - 30-day growth\n\n` +
      `*🎛️ Controls:*\n` +
      `/pause - Pause trading\n` +
      `/resume - Resume trading\n` +
      `/reset - Reset bot (WARNING)`
    );
  }

  if (text === '/status') {
    const winRate = totalTrades > 0 ? ((winTrades / totalTrades) * 100).toFixed(1) : 0;
    const growth = ((balance - INITIAL_BALANCE) / INITIAL_BALANCE * 100).toFixed(2);
    
    return sendTelegram(
      `📊 *BOT STATUS*\n\n` +
      `Running: ${botRunning ? '✅ YES' : '❌ NO'}\n` +
      `TP Mode: ${TP_MODE}\n` +
      `Balance: $${balance.toFixed(2)}\n` +
      `Growth: ${growth}%\n` +
      `Trades: ${totalTrades}\n` +
      `Win/Loss: ${winTrades}/${lossTrades}\n` +
      `Win Rate: ${winRate}%`
    );
  }

  if (text === '/positions') {
    if (!Object.keys(positions).length) {
      return sendTelegram('📭 No open positions');
    }

    let msgText = '*📈 OPEN POSITIONS*\n\n';
    for (const s in positions) {
      const p = positions[s];
      const currentPrice = await getPrice(s);
      
      let unrealizedPnl = 'N/A';
      if (currentPrice) {
        unrealizedPnl = p.side === 'LONG'
          ? ((currentPrice - p.entry) * p.qty).toFixed(2)
          : ((p.entry - currentPrice) * p.qty).toFixed(2);
      }
      
      const sideEmoji = p.side === 'LONG' ? '🟢' : '🔴';
      const partialStatus = p.partialTaken ? ' (Partial Taken ✅)' : '';
      
      msgText += `${sideEmoji} *${s}* (${p.side})${partialStatus}\n`;
      msgText += `Entry: $${p.entry.toFixed(4)}\n`;
      msgText += `Current: $${currentPrice?.toFixed(4) || 'N/A'}\n`;
      msgText += `SL: $${p.sl.toFixed(4)}`;
      if (p.tp && !p.partialTaken) msgText += ` | TP: $${p.tp.toFixed(4)}`;
      msgText += `\nQty: ${p.qty.toFixed(4)}\n`;
      msgText += `Unrealized PnL: $${unrealizedPnl}\n\n`;
    }
    return sendTelegram(msgText);
  }

  if (text === '/balance') {
    const growth = ((balance - INITIAL_BALANCE) / INITIAL_BALANCE * 100).toFixed(2);
    return sendTelegram(
      `💰 *ACCOUNT BALANCE*\n\n` +
      `Current: $${balance.toFixed(2)}\n` +
      `Initial: $${INITIAL_BALANCE.toFixed(2)}\n` +
      `Growth: ${growth}%\n` +
      `Profit/Loss: $${(balance - INITIAL_BALANCE).toFixed(2)}`
    );
  }

  if (text === '/history') {
    try {
      const trades = await getTradeHistory(10);
      
      if (!trades.length) {
        return sendTelegram('📭 No trade history yet');
      }

      let msgText = '*📜 LAST 10 TRADES*\n\n';
      
      for (const t of trades) {
        const emoji = t.pnl > 0 ? '✅' : '❌';
        const sideEmoji = t.side === 'LONG' ? '🟢' : '🔴';
        const exitEmoji = t.exit_reason === 'TP' || t.exit_reason === 'PARTIAL_TP' ? '🎯' : 
                          t.exit_reason === 'SAR_FLIP' ? '🔄' :
                          t.exit_reason === 'BREAKEVEN' ? '⚖️' : '🛑';
        const partialLabel = t.is_partial ? ' (Partial)' : '';
        
        msgText += `${emoji} ${sideEmoji} *${t.symbol}* (${t.side})${partialLabel}\n`;
        msgText += `Entry: $${t.entry_price.toFixed(4)} → Exit: $${t.exit_price.toFixed(4)}\n`;
        msgText += `PnL: $${t.pnl.toFixed(2)} (${t.pnl_percentage.toFixed(2)}%)\n`;
        msgText += `Exit: ${exitEmoji} ${t.exit_reason}\n`;
        msgText += `Time: ${new Date(t.exit_time).toLocaleString()}\n\n`;
      }
      
      return sendTelegram(msgText);
    } catch (err) {
      log('ERROR', 'Failed to get trade history', { error: err.message });
      return sendTelegram('❌ Failed to retrieve trade history');
    }
  }

  if (text === '/stats') {
    try {
      const stats = await getTradeStats();
      
      if (!stats || stats.total === 0) {
        return sendTelegram('📭 No trading statistics yet');
      }

      const winRate = ((stats.wins / stats.total) * 100).toFixed(1);
      const profitFactor = stats.avg_loss !== 0 
        ? Math.abs(stats.avg_win / stats.avg_loss).toFixed(2) 
        : 'N/A';
      
      return sendTelegram(
        `📊 *TRADING STATISTICS*\n\n` +
        `Total Trades: ${stats.total}\n` +
        `Wins: ${stats.wins} | Losses: ${stats.losses}\n` +
        `Win Rate: ${winRate}%\n\n` +
        `Total PnL: $${stats.total_pnl.toFixed(2)}\n` +
        `Average PnL: $${stats.avg_pnl.toFixed(2)}\n\n` +
        `Best Win: $${stats.max_win?.toFixed(2) || 0}\n` +
        `Worst Loss: $${stats.max_loss?.toFixed(2) || 0}\n\n` +
        `Avg Win: $${stats.avg_win?.toFixed(2) || 0}\n` +
        `Avg Loss: $${stats.avg_loss?.toFixed(2) || 0}\n` +
        `Profit Factor: ${profitFactor}`
      );
    } catch (err) {
      log('ERROR', 'Failed to get stats', { error: err.message });
      return sendTelegram('❌ Failed to retrieve statistics');
    }
  }

  if (text === '/growth') {
    try {
      const growth = await getAccountGrowth();
      
      if (!growth.length) {
        return sendTelegram('📭 No growth data yet');
      }

      let msgText = '*📈 ACCOUNT GROWTH (30 Days)*\n\n';
      
      for (const g of growth) {
        const dailyGrowth = g.balance - INITIAL_BALANCE;
        const dailyGrowthPct = ((dailyGrowth / INITIAL_BALANCE) * 100).toFixed(2);
        const winRate = g.total_trades > 0 
          ? ((g.win_trades / g.total_trades) * 100).toFixed(1) 
          : 0;
        
        msgText += `*${g.date}*\n`;
        msgText += `Balance: $${g.balance.toFixed(2)} (${dailyGrowthPct}%)\n`;
        msgText += `Trades: ${g.total_trades} | WR: ${winRate}%\n\n`;
      }
      
      return sendTelegram(msgText);
    } catch (err) {
      log('ERROR', 'Failed to get growth data', { error: err.message });
      return sendTelegram('❌ Failed to retrieve growth data');
    }
  }

  if (text === '/pause') {
    botRunning = false;
    return sendTelegram('⏸ Bot paused');
  }

  if (text === '/resume') {
    botRunning = true;
    return sendTelegram('▶️ Bot resumed');
  }

  if (text === '/mode') {
    return sendTelegram(
      `⚙️ *CURRENT TP MODE*\n\n` +
      `Mode: ${TP_MODE}\n\n` +
      `*Available Modes:*\n` +
      `• HYBRID - Partial TP + Trailing SAR (Best winrate)\n` +
      `• FIXED_RR - Fixed take profit at ${RISK_REWARD_RATIO}R\n` +
      `• TRAILING_SAR - Exit on SAR flip\n` +
      `• TRAILING_PERCENT - Trailing ${TRAILING_PERCENT}%\n\n` +
      `*Current Settings:*\n` +
      `Partial TP: ${INITIAL_TP_RR}R (${PARTIAL_EXIT_PERCENT * 100}%)\n` +
      `Risk per trade: ${RISK_PER_TRADE * 100}%\n` +
      `ATR Multiplier: ${ATR_MULTIPLIER}x`
    );
  }

  if (text === '/performance') {
    try {
      const stats = await getTradeStats();
      if (!stats || stats.total === 0) {
        return sendTelegram('📭 No performance data yet');
      }

      const winRate = ((stats.wins / stats.total) * 100).toFixed(1);
      const avgRR = stats.avg_loss !== 0 
        ? Math.abs(stats.avg_win / stats.avg_loss).toFixed(2)
        : 'N/A';
      const expectancy = (stats.avg_pnl || 0).toFixed(2);
      const roi = ((balance - INITIAL_BALANCE) / INITIAL_BALANCE * 100).toFixed(2);

      return sendTelegram(
        `📈 *PERFORMANCE METRICS*\n\n` +
        `ROI: ${roi}%\n` +
        `Win Rate: ${winRate}%\n` +
        `Avg R:R: ${avgRR}\n` +
        `Expectancy: $${expectancy}\n\n` +
        `Total Trades: ${stats.total}\n` +
        `Profitable: ${stats.wins}\n` +
        `Losers: ${stats.losses}\n\n` +
        `Best Trade: $${stats.max_win?.toFixed(2) || 0}\n` +
        `Worst Trade: $${stats.max_loss?.toFixed(2) || 0}\n\n` +
        `Total PnL: $${stats.total_pnl?.toFixed(2) || 0}`
      );
    } catch (err) {
      log('ERROR', 'Failed to get performance', { error: err.message });
      return sendTelegram('❌ Failed to retrieve performance data');
    }
  }

  if (text === '/risk') {
    const currentRisk = balance * RISK_PER_TRADE;
    const maxPositions = Math.floor(1 / RISK_PER_TRADE);
    
    return sendTelegram(
      `⚠️ *RISK MANAGEMENT*\n\n` +
      `Risk per trade: ${(RISK_PER_TRADE * 100).toFixed(1)}%\n` +
      `Current risk: $${currentRisk.toFixed(2)}\n` +
      `Max positions: ${maxPositions}\n` +
      `ATR Multiplier: ${ATR_MULTIPLIER}x\n\n` +
      `*Current Exposure:*\n` +
      `Open positions: ${Object.keys(positions).length}\n` +
      `Max allowed: ${MAX_COINS}`
    );
  }

  if (text === '/reset') {
    const confirmed = await new Promise((resolve) => {
      setTimeout(() => resolve(false), 10000);
    });
    
    return sendTelegram(
      `⚠️ *RESET WARNING*\n\n` +
      `This will reset:\n` +
      `• Balance to $${INITIAL_BALANCE}\n` +
      `• All statistics\n` +
      `• Close all positions\n\n` +
      `Database history will be preserved.\n\n` +
      `Send /confirmreset to proceed`
    );
  }

  if (text === '/confirmreset') {
    // Close all positions
    for (const s in positions) {
      delete positions[s];
    }
    
    balance = INITIAL_BALANCE;
    totalTrades = 0;
    winTrades = 0;
    lossTrades = 0;
    
    return sendTelegram(
      `✅ *BOT RESET*\n\n` +
      `Balance: $${balance.toFixed(2)}\n` +
      `All positions closed\n` +
      `Statistics reset`
    );
  }
}

// ================= TELEGRAM POLLING =================
async function startTelegramPolling() {
  let offset = 0;

  async function poll() {
    try {
      const res = await axios.get(
        `https://api.telegram.org/bot${BOT_TOKEN}/getUpdates`,
        {
          params: { offset, timeout: 30 },
          timeout: 35000
        }
      );

      for (const u of res.data.result || []) {
        if (u.message) await handleTelegramCommand(u.message);
        offset = u.update_id + 1;
      }
    } catch (err) {
      log('ERROR', 'Telegram polling error', { error: err.message });
    }

    setTimeout(poll, 1000);
  }

  poll();
  log('INFO', 'Telegram polling started');
}

// ================= SYMBOL LOADER =================
function loadSymbolsFromJson() {
  const raw = fs.readFileSync(SYMBOL_JSON_PATH, 'utf8');
  const json = JSON.parse(raw);
  return json.data.filter(s => s.symbol.endsWith('USDT'));
}

// ================= BINANCE HELPERS =================
async function getPrice(symbol) {
  try {
    const res = await binanceGet(`${BASE_URL}/fapi/v1/ticker/price`, { symbol });
    return +res.data.price;
  } catch {
    return null;
  }
}

async function getCandles(symbol, interval, limit) {
  try {
    const res = await binanceGet(`${BASE_URL}/fapi/v1/klines`, {
      symbol,
      interval,
      limit
    });
    return res.data.map(c => ({
      openTime: c[0],
      open: +c[1],
      high: +c[2],
      low: +c[3],
      close: +c[4]
    }));
  } catch {
    return null;
  }
}

// ================= INDICATORS =================
function EMA(values, period) {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

function calculateATR(candles, period = 14) {
  if (candles.length <= period) return null;
  let tr = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    tr.push(
      Math.max(
        c.high - c.low,
        Math.abs(c.high - p.close),
        Math.abs(c.low - p.close)
      )
    );
  }
  let atr = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < tr.length; i++) {
    atr = ((atr * (period - 1)) + tr[i]) / period;
  }
  return atr;
}

function calculateSAR(candles) {
  if (candles.length < 2) return null;
  let trend = candles[1].close >= candles[0].close ? 'UP' : 'DOWN';
  let af = SAR_STEP;
  let ep, sar;

  if (trend === 'UP') {
    ep = Math.max(candles[0].high, candles[1].high);
    sar = Math.min(candles[0].low, candles[1].low);
  } else {
    ep = Math.min(candles[0].low, candles[1].low);
    sar = Math.max(candles[0].high, candles[1].high);
  }

  const out = [null, null];

  for (let i = 2; i < candles.length; i++) {
    sar = sar + af * (ep - sar);
    const c = candles[i];
    const p1 = candles[i - 1];
    const p2 = candles[i - 2];

    if (trend === 'UP') {
      sar = Math.min(sar, p1.low, p2.low);
      if (c.low < sar) {
        trend = 'DOWN';
        sar = ep;
        ep = c.low;
        af = SAR_STEP;
      } else if (c.high > ep) {
        ep = c.high;
        af = Math.min(af + SAR_STEP, SAR_MAX);
      }
    } else {
      sar = Math.max(sar, p1.high, p2.high);
      if (c.high > sar) {
        trend = 'UP';
        sar = ep;
        ep = c.high;
        af = SAR_STEP;
      } else if (c.low < ep) {
        ep = c.low;
        af = Math.min(af + SAR_STEP, SAR_MAX);
      }
    }

    out.push({ sar, trend });
  }

  return out;
}

// ================= VOLATILITY =================
async function getTopVolatileSymbols() {
  const symbols = loadSymbolsFromJson();
  const scored = [];

  for (const s of symbols) {
    try {
      const ticker = await binanceGet(`${BASE_URL}/fapi/v1/ticker/24hr`, {
        symbol: s.symbol
      });

      const candles = await getCandles(s.symbol, '1h', 2);
      if (!candles) continue;

      const hourly =
        ((candles[1].close - candles[0].open) / candles[0].open) * 100;

      const vol24h = Math.abs(+ticker.data.priceChangePercent);
      const volume = +ticker.data.quoteAssetVolume;

      if (volume < 100000) continue;

      scored.push({
        symbol: s.symbol,
        combinedScore: vol24h + Math.abs(hourly)
      });

      await new Promise(r => setTimeout(r, 120));
    } catch {}
  }

  return scored
    .sort((a, b) => b.combinedScore - a.combinedScore)
    .slice(0, MAX_COINS);
}

// ================= DAILY UPDATE =================
async function updateVolatileSymbolsIfNeeded() {
  const today = new Date().toDateString();
  if (lastVolatileUpdate === today) return;

  volatileSymbols = await getTopVolatileSymbols();
  lastVolatileUpdate = today;

  // Save daily balance snapshot
  await saveBalanceSnapshot();

  await sendTelegram(
    `🔄 Daily symbols updated:\n${volatileSymbols.map(s => s.symbol).join(', ')}`
  );
}

// ================= SCANS =================
async function fastScan() {
  if (!botRunning) return;

  for (const s in positions) {
    const price = await getPrice(s);
    if (!price) continue;
    
    const pos = positions[s];
    let exitReason = null;
    let exitPrice = null;
    
    // ===== HYBRID MODE: PARTIAL TAKE PROFIT =====
    if (TP_MODE === 'HYBRID' && pos.tp && !pos.partialTaken) {
      if (pos.side === 'LONG' && price >= pos.tp) {
        // Take partial profit
        const partialQty = pos.qty * PARTIAL_EXIT_PERCENT;
        const partialPnl = (price - pos.entry) * partialQty;
        
        balance += partialPnl;
        totalTrades++;
        winTrades++; // Partial TP = always win
        
        // Save partial exit
        await saveTradeHistory(
          s,
          pos.side,
          pos.entry,
          price,
          partialQty,
          partialPnl,
          pos.initialSl,
          pos.tp,
          'PARTIAL_TP',
          true
        );
        
        // Update position
        pos.qty -= partialQty;
        pos.partialTaken = true;
        
        // Move SL to breakeven
        pos.sl = pos.entry;
        
        const pnlPct = ((price - pos.entry) / pos.entry * 100).toFixed(2);
        
        await sendTelegram(
          `✅ *PARTIAL PROFIT TAKEN*\n\n` +
          `🟢 LONG: ${s}\n` +
          `Exit ${(PARTIAL_EXIT_PERCENT * 100).toFixed(0)}% at $${price.toFixed(4)}\n` +
          `PnL: $${partialPnl.toFixed(2)} (${pnlPct}%)\n` +
          `SL moved to breakeven: $${pos.entry.toFixed(4)}\n` +
          `Remaining: ${pos.qty.toFixed(4)} (trailing with SAR)\n` +
          `Balance: $${balance.toFixed(2)}`
        );
        
        continue;
      } else if (pos.side === 'SHORT' && price <= pos.tp) {
        // Take partial profit SHORT
        const partialQty = pos.qty * PARTIAL_EXIT_PERCENT;
        const partialPnl = (pos.entry - price) * partialQty;
        
        balance += partialPnl;
        totalTrades++;
        winTrades++;
        
        await saveTradeHistory(
          s,
          pos.side,
          pos.entry,
          price,
          partialQty,
          partialPnl,
          pos.initialSl,
          pos.tp,
          'PARTIAL_TP',
          true
        );
        
        pos.qty -= partialQty;
        pos.partialTaken = true;
        pos.sl = pos.entry;
        
        const pnlPct = ((pos.entry - price) / pos.entry * 100).toFixed(2);
        
        await sendTelegram(
          `✅ *PARTIAL PROFIT TAKEN*\n\n` +
          `🔴 SHORT: ${s}\n` +
          `Exit ${(PARTIAL_EXIT_PERCENT * 100).toFixed(0)}% at $${price.toFixed(4)}\n` +
          `PnL: $${partialPnl.toFixed(2)} (${pnlPct}%)\n` +
          `SL moved to breakeven: $${pos.entry.toFixed(4)}\n` +
          `Remaining: ${pos.qty.toFixed(4)} (trailing with SAR)\n` +
          `Balance: $${balance.toFixed(2)}`
        );
        
        continue;
      }
    }
    
    // ===== STOP LOSS CHECK =====
    if (pos.side === 'LONG' && price <= pos.sl) {
      exitReason = pos.partialTaken ? 'BREAKEVEN' : 'SL';
      exitPrice = price;
    } else if (pos.side === 'SHORT' && price >= pos.sl) {
      exitReason = pos.partialTaken ? 'BREAKEVEN' : 'SL';
      exitPrice = price;
    }
    
    // ===== TAKE PROFIT CHECK (for FIXED_RR mode) =====
    if (TP_MODE === 'FIXED_RR' && pos.tp) {
      if (pos.side === 'LONG' && price >= pos.tp) {
        exitReason = 'TP';
        exitPrice = price;
      } else if (pos.side === 'SHORT' && price <= pos.tp) {
        exitReason = 'TP';
        exitPrice = price;
      }
    }
    
    // ===== TRAILING PERCENT STOP =====
    if ((TP_MODE === 'TRAILING_PERCENT' || (TP_MODE === 'HYBRID' && pos.partialTaken))) {
      if (pos.side === 'LONG') {
        if (!highestPrice[s] || price > highestPrice[s]) {
          highestPrice[s] = price;
          const trailStop = highestPrice[s] * (1 - TRAILING_PERCENT / 100);
          pos.sl = Math.max(pos.sl, trailStop);
        }
        if (price <= pos.sl && !exitReason) {
          exitReason = 'TRAILING_STOP';
          exitPrice = price;
        }
      } else {
        if (!lowestPrice[s] || price < lowestPrice[s]) {
          lowestPrice[s] = price;
          const trailStop = lowestPrice[s] * (1 + TRAILING_PERCENT / 100);
          pos.sl = Math.min(pos.sl, trailStop);
        }
        if (price >= pos.sl && !exitReason) {
          exitReason = 'TRAILING_STOP';
          exitPrice = price;
        }
      }
    }
    
    // ===== EXECUTE FINAL EXIT =====
    if (exitReason && exitPrice) {
      const pnl = pos.side === 'LONG'
        ? (exitPrice - pos.entry) * pos.qty
        : (pos.entry - exitPrice) * pos.qty;
      
      balance += pnl;
      totalTrades++;
      
      if (pnl > 0) {
        winTrades++;
      } else {
        lossTrades++;
      }
      
      await saveTradeHistory(
        s,
        pos.side,
        pos.entry,
        exitPrice,
        pos.qty,
        pnl,
        pos.initialSl || pos.sl,
        pos.tp || null,
        exitReason,
        false
      );
      
      const emoji = pnl > 0 ? '✅' : '❌';
      const sideEmoji = pos.side === 'LONG' ? '🟢' : '🔴';
      const exitEmoji = exitReason === 'TP' ? '🎯' : 
                        exitReason === 'TRAILING_STOP' ? '📈' :
                        exitReason === 'BREAKEVEN' ? '⚖️' : '🛑';
      const pnlPct = pos.side === 'LONG'
        ? ((exitPrice - pos.entry) / pos.entry * 100).toFixed(2)
        : ((pos.entry - exitPrice) / pos.entry * 100).toFixed(2);
      
      await sendTelegram(
        `${emoji} *POSITION CLOSED*\n\n` +
        `${sideEmoji} ${pos.side}: ${s}\n` +
        `Entry: $${pos.entry.toFixed(4)}\n` +
        `Exit: $${exitPrice.toFixed(4)}\n` +
        `Exit Reason: ${exitEmoji} ${exitReason}\n` +
        `PnL: $${pnl.toFixed(2)} (${pnlPct}%)\n` +
        `Balance: $${balance.toFixed(2)}`
      );
      
      delete positions[s];
      delete highestPrice[s];
      delete lowestPrice[s];
    }
  }
}

async function slowScan() {
  if (!botRunning) return;

  await updateVolatileSymbolsIfNeeded();

  for (const s of volatileSymbols) {
    const symbol = s.symbol;

    const htf = await getCandles(symbol, '1h', 220);
    if (!htf) continue;

    const ema200 = EMA(htf.map(c => c.close).slice(-200), 200);
    const currentClose = htf.at(-1).close;
    
    // Determine trend direction
    const isUptrend = currentClose > ema200;
    const isDowntrend = currentClose < ema200;
    
    // Skip if no clear trend
    if (!isUptrend && !isDowntrend) continue;

    const ltf = await getCandles(symbol, '15m', 320);
    if (!ltf) continue;

    const candles = ltf.slice(0, -1);
    const last = candles.at(-1);

    if (lastProcessedCandle[symbol] === last.openTime) continue;
    lastProcessedCandle[symbol] = last.openTime;

    const atr = calculateATR(candles);
    const sar = calculateSAR(candles);
    if (!atr || !sar) continue;

    const prev = sar.at(-2);
    const curr = sar.at(-1);

    // ===== TRAILING SAR EXIT CHECK =====
    if ((TP_MODE === 'TRAILING_SAR' || (TP_MODE === 'HYBRID' && positions[symbol]?.partialTaken)) && positions[symbol]) {
      const pos = positions[symbol];
      
      // LONG: Exit when SAR flips bearish
      if (pos.side === 'LONG' && curr.sar > last.close) {
        const exitPrice = last.close;
        const pnl = (exitPrice - pos.entry) * pos.qty;
        
        balance += pnl;
        totalTrades++;
        pnl > 0 ? winTrades++ : lossTrades++;
        
        await saveTradeHistory(
          symbol,
          pos.side,
          pos.entry,
          exitPrice,
          pos.qty,
          pnl,
          pos.initialSl,
          null,
          'SAR_FLIP',
          false
        );
        
        const emoji = pnl > 0 ? '✅' : '❌';
        const pnlPct = ((exitPrice - pos.entry) / pos.entry * 100).toFixed(2);
        
        await sendTelegram(
          `${emoji} *POSITION CLOSED*\n\n` +
          `🟢 LONG: ${symbol}\n` +
          `Entry: $${pos.entry.toFixed(4)}\n` +
          `Exit: $${exitPrice.toFixed(4)}\n` +
          `Exit Reason: 🔄 SAR FLIP\n` +
          `PnL: $${pnl.toFixed(2)} (${pnlPct}%)\n` +
          `Balance: $${balance.toFixed(2)}`
        );
        
        delete positions[symbol];
        continue;
      }
      
      // SHORT: Exit when SAR flips bullish
      if (pos.side === 'SHORT' && curr.sar < last.close) {
        const exitPrice = last.close;
        const pnl = (pos.entry - exitPrice) * pos.qty;
        
        balance += pnl;
        totalTrades++;
        pnl > 0 ? winTrades++ : lossTrades++;
        
        await saveTradeHistory(
          symbol,
          pos.side,
          pos.entry,
          exitPrice,
          pos.qty,
          pnl,
          pos.initialSl,
          null,
          'SAR_FLIP',
          false
        );
        
        const emoji = pnl > 0 ? '✅' : '❌';
        const pnlPct = ((pos.entry - exitPrice) / pos.entry * 100).toFixed(2);
        
        await sendTelegram(
          `${emoji} *POSITION CLOSED*\n\n` +
          `🔴 SHORT: ${symbol}\n` +
          `Entry: $${pos.entry.toFixed(4)}\n` +
          `Exit: $${exitPrice.toFixed(4)}\n` +
          `Exit Reason: 🔄 SAR FLIP\n` +
          `PnL: $${pnl.toFixed(2)} (${pnlPct}%)\n` +
          `Balance: $${balance.toFixed(2)}`
        );
        
        delete positions[symbol];
        continue;
      }
    }

    // ===== LONG ENTRY =====
    if (ALLOW_LONG && 
        !positions[symbol] &&
        isUptrend &&
        prev.sar > candles.at(-2).close &&
        curr.sar < last.close) {

      const entry = last.close;
      const sl = entry - atr * ATR_MULTIPLIER;
      const qty = (balance * RISK_PER_TRADE) / (entry - sl);
      
      let tp = null;
      if (TP_MODE === 'FIXED_RR') {
        const risk = entry - sl;
        tp = entry + (risk * RISK_REWARD_RATIO);
      } else if (TP_MODE === 'HYBRID') {
        const risk = entry - sl;
        tp = entry + (risk * INITIAL_TP_RR);
      }

      positions[symbol] = { 
        side: 'LONG',
        entry, 
        sl,
        initialSl: sl,
        tp,
        qty,
        partialTaken: false
      };
      
      if (TP_MODE === 'TRAILING_PERCENT') {
        highestPrice[symbol] = entry;
      }
      
      let tpText = '';
      if (TP_MODE === 'FIXED_RR') {
        tpText = `\nTake Profit: $${tp.toFixed(4)}`;
      } else if (TP_MODE === 'HYBRID') {
        tpText = `\nPartial TP (${(PARTIAL_EXIT_PERCENT * 100)}%): $${tp.toFixed(4)}\nRemaining: Trailing SAR`;
      } else if (TP_MODE === 'TRAILING_SAR') {
        tpText = '\nExit: Trailing SAR';
      } else if (TP_MODE === 'TRAILING_PERCENT') {
        tpText = `\nExit: Trailing ${TRAILING_PERCENT}%`;
      }
      
      await sendTelegram(
        `🟢 *LONG ENTRY*\n\n` +
        `Symbol: ${symbol}\n` +
        `Entry: $${entry.toFixed(4)}\n` +
        `Stop Loss: $${sl.toFixed(4)}${tpText}\n` +
        `Quantity: ${qty.toFixed(4)}\n` +
        `Risk: $${(balance * RISK_PER_TRADE).toFixed(2)}`
      );
    }
    
    // ===== SHORT ENTRY =====
    if (ALLOW_SHORT && 
        !positions[symbol] &&
        isDowntrend &&
        prev.sar < candles.at(-2).close &&
        curr.sar > last.close) {

      const entry = last.close;
      const sl = entry + atr * ATR_MULTIPLIER;
      const qty = (balance * RISK_PER_TRADE) / (sl - entry);
      
      let tp = null;
      if (TP_MODE === 'FIXED_RR') {
        const risk = sl - entry;
        tp = entry - (risk * RISK_REWARD_RATIO);
      } else if (TP_MODE === 'HYBRID') {
        const risk = sl - entry;
        tp = entry - (risk * INITIAL_TP_RR);
      }

      positions[symbol] = { 
        side: 'SHORT',
        entry, 
        sl,
        initialSl: sl,
        tp,
        qty,
        partialTaken: false
      };
      
      if (TP_MODE === 'TRAILING_PERCENT') {
        lowestPrice[symbol] = entry;
      }
      
      let tpText = '';
      if (TP_MODE === 'FIXED_RR') {
        tpText = `\nTake Profit: $${tp.toFixed(4)}`;
      } else if (TP_MODE === 'HYBRID') {
        tpText = `\nPartial TP (${(PARTIAL_EXIT_PERCENT * 100)}%): $${tp.toFixed(4)}\nRemaining: Trailing SAR`;
      } else if (TP_MODE === 'TRAILING_SAR') {
        tpText = '\nExit: Trailing SAR';
      } else if (TP_MODE === 'TRAILING_PERCENT') {
        tpText = `\nExit: Trailing ${TRAILING_PERCENT}%`;
      }
      
      await sendTelegram(
        `🔴 *SHORT ENTRY*\n\n` +
        `Symbol: ${symbol}\n` +
        `Entry: $${entry.toFixed(4)}\n` +
        `Stop Loss: $${sl.toFixed(4)}${tpText}\n` +
        `Quantity: ${qty.toFixed(4)}\n` +
        `Risk: $${(balance * RISK_PER_TRADE).toFixed(2)}`
      );
    }
  }
}

// ================= START =================
async function start() {
  await initDatabase();
  startTelegramPolling();
  fastScanInterval = setInterval(fastScan, 5000);
  slowScanInterval = setInterval(slowScan, 60000);
  
  log('INFO', 'Bot started successfully');
  await sendTelegram(
    `🤖 *Bot Started*\n\n` +
    `Mode: ${TP_MODE}\n` +
    `Initial Balance: $${balance.toFixed(2)}\n\n` +
    `Type /help for available commands`
  );
}

start().catch(err => {
  log('ERROR', 'Failed to start bot', { error: err.message });
  process.exit(1);
});
