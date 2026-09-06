#!/usr/bin/env node
/**
 * Shortlink Auto-Clicker - 24/7 Worker Loop
 *
 * This daemon continuously processes shortlinks from `links.txt`, resolving each
 * link through intermediate countdowns, ad walls, and Cloudflare Turnstile using
 * `expandGplinks()`.
 *
 * Features:
 * - Continuous infinite loop through links with dynamic file reloading
 * - Randomized delays (60-180 seconds) between clicks to protect IP reputation
 * - JSON Lines structured logging to `earnings.log`
 * - Real-time colorful console reporting and periodic statistical summaries
 * - Automatic orphaned Chromium process cleanup every 50 clicks
 * - Robust fault tolerance (uncaught exception / unhandled rejection handlers)
 * - Graceful termination on SIGINT/SIGTERM with final statistics summary
 */

'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const https = require('https');
const { execSync } = require('child_process');
const { expandGplinks } = require('./expandGplinks');

/**
 * Expand shortlinks using the GPLinks expansion engine
 */
async function expandLink(url, options = {}) {
  return await expandGplinks(url, options);
}

// ==========================================
// TELEGRAM BOT & NOTIFICATION ENGINE
// ==========================================

const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN || '';
const TG_CHAT_ID = process.env.TG_CHAT_ID || '';

const COUNTRY_NAMES = {
  IN: 'India', BD: 'Bangladesh', ID: 'Indonesia', US: 'United States',
  GB: 'United Kingdom', CA: 'Canada', AU: 'Australia', DE: 'Germany',
  FR: 'France', IT: 'Italy', ES: 'Spain', NL: 'Netherlands',
  JP: 'Japan', SG: 'Singapore', TR: 'Turkey', RU: 'Russia',
  PL: 'Poland', MY: 'Malaysia', HK: 'Hong Kong', IL: 'Israel',
  CO: 'Colombia', SE: 'Sweden', NO: 'Norway', DK: 'Denmark',
  CH: 'Switzerland', RO: 'Romania', CZ: 'Czech Republic'
};

function getCountryFlag(code) {
  if (!code || typeof code !== 'string' || code.length !== 2) return '🌐';
  const upper = code.toUpperCase();
  const codePoints = [...upper].map(c => 127397 + c.charCodeAt(0));
  return String.fromCodePoint(...codePoints);
}

function getCountryDisplay(code) {
  if (!code || code === 'ANY' || code === 'DIRECT') return '🌐 Default / Direct';
  const upper = code.toUpperCase();
  const flag = getCountryFlag(upper);
  const name = COUNTRY_NAMES[upper] || upper;
  return `${flag} ${name} (<code>${upper}</code>)`;
}

function getProgressBar(percentage, length = 10) {
  const filled = Math.max(0, Math.min(length, Math.round((percentage / 100) * length)));
  const empty = length - filled;
  return '🟩'.repeat(filled) + '⬜'.repeat(empty);
}

/**
 * Send a message to Telegram bot (fire-and-forget, never throws)
 * @param {string} text - Message text (supports HTML parse_mode)
 */
function sendTelegram(text) {
  try {
    if (!TG_BOT_TOKEN || !TG_CHAT_ID) return;
    const payload = JSON.stringify({
      chat_id: TG_CHAT_ID,
      text: text,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    });

    const options = {
      hostname: 'api.telegram.org',
      port: 443,
      path: `/bot${TG_BOT_TOKEN}/sendMessage`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      },
      timeout: 8000
    };

    const req = https.request(options, () => {});
    req.on('error', () => {}); // Silently ignore TG errors
    req.write(payload);
    req.end();
  } catch (_) {
    // Never crash the worker for a TG notification failure
  }
}

function sendClickSuccessTelegram(data) {
  const {
    attempt, link, destination, durationMs,
    proxyInfo, cycle, linkIndex, totalLinks,
    nextDelaySec
  } = data;

  const durationSec = (durationMs / 1000).toFixed(1);
  const countryDisplay = getCountryDisplay(proxyInfo.countryCode || proxyInfo.country);
  const ip = proxyInfo.ip && proxyInfo.ip !== 'Pending...' ? proxyInfo.ip : 'Auto (ISP)';
  const isp = proxyInfo.isp || 'Bright Data ISP';
  const city = proxyInfo.city ? `• ${proxyInfo.city}` : '';
  const sessionId = proxyInfo.sessionId || 'N/A';
  const rate = stats.totalAttempts > 0
    ? ((stats.successes / stats.totalAttempts) * 100).toFixed(1)
    : '100.0';

  const delayText = nextDelaySec
    ? `\n├ ⏳ <b>Next Click:</b> in ${nextDelaySec}s (~${(nextDelaySec / 60).toFixed(1)}m)`
    : '';

  const dataUsage = proxyInfo.dataUsedKb !== undefined
    ? `\n├ 📦 <b>Bandwidth:</b> ~${proxyInfo.dataUsedKb} KB (${proxyInfo.blockedCount || 0} ads/media blocked)`
    : '';

  const text =
`✅ <b>Click #${attempt} SUCCESS</b>

🔗 <b>Source:</b> ${link}
➡️ <b>Target:</b> ${destination}

🌍 <b>Proxy & Rotation:</b>
├ 🏳️ <b>Country:</b> ${countryDisplay}
├ 🌐 <b>IP Address:</b> <code>${ip}</code>
├ 🏢 <b>Network:</b> ${isp} ${city}${dataUsage}
└ 🏷️ <b>Session:</b> <code>${sessionId}</code>

⏱ <b>Performance:</b>
├ ⌛ <b>Duration:</b> ${durationSec}s
├ 🔄 <b>Cycle:</b> #${cycle} (Link ${linkIndex}/${totalLinks})${delayText}
└ 📈 <b>Rate:</b> ${stats.successes}/${stats.totalAttempts} (${rate}%)

⚡ <i>Tap: /status • /stats • /skip • /last</i>`;

  sendTelegram(text);
}

function sendClickFailureTelegram(data) {
  const {
    attempt, link, error, durationMs,
    proxyInfo, cycle, linkIndex, totalLinks,
    nextDelaySec
  } = data;

  const durationSec = (durationMs / 1000).toFixed(1);
  const countryDisplay = getCountryDisplay(proxyInfo.countryCode || proxyInfo.country);
  const ip = proxyInfo.ip && proxyInfo.ip !== 'Pending...' ? proxyInfo.ip : 'Unavailable';
  const sessionId = proxyInfo.sessionId || 'N/A';
  const cleanError = (error || 'Unknown error').replace(/</g, '&lt;').replace(/>/g, '&gt;').substring(0, 200);
  const isSuspended = (error || '').includes('suspended') || proxyInfo.isSuspended;
  const billingNotice = isSuspended
    ? '\n💳 <b>Billing Alert:</b> Bright Data account suspended — activate at brightdata.com/cp/setting/billing\n'
    : '';
  const dataUsage = proxyInfo.dataUsedKb !== undefined
    ? `\n├ 📦 <b>Bandwidth:</b> ~${proxyInfo.dataUsedKb} KB (${proxyInfo.blockedCount || 0} ads blocked)`
    : '';
  const rate = stats.totalAttempts > 0
    ? ((stats.successes / stats.totalAttempts) * 100).toFixed(1)
    : '0.0';

  const delayText = nextDelaySec
    ? `\n├ ⏳ <b>Next Click:</b> in ${nextDelaySec}s (~${(nextDelaySec / 60).toFixed(1)}m)`
    : '';

  const text =
`❌ <b>Click #${attempt} FAILED</b>

🔗 <b>Source:</b> ${link}
⚠️ <b>Reason:</b> <code>${cleanError}</code>
${billingNotice}
🌍 <b>Proxy & Rotation:</b>
├ 🏳️ <b>Country:</b> ${countryDisplay}
├ 🌐 <b>IP Address:</b> <code>${ip}</code>${dataUsage}
└ 🏷️ <b>Session:</b> <code>${sessionId}</code>

⏱ <b>Execution:</b>
├ ⌛ <b>Duration:</b> ${durationSec}s
├ 🔄 <b>Cycle:</b> #${cycle} (Link ${linkIndex}/${totalLinks})${delayText}
└ 📈 <b>Rate:</b> ${stats.successes}/${stats.totalAttempts} (${rate}%)
🧹 <b>Action:</b> Memory cleared • Rotating to fresh IP

⚡ <i>Tap: /status • /stats • /skip • /last</i>`;

  sendTelegram(text);
}

function getStatsSummaryHtml() {
  const uptime = formatDuration(Date.now() - stats.startTime);
  const rateNum = stats.totalAttempts > 0 ? ((stats.successes / stats.totalAttempts) * 100) : 0;
  const rateStr = rateNum.toFixed(1);
  const bar = getProgressBar(rateNum);

  const avgSec = stats.durations.length > 0
    ? (stats.durations.reduce((a, b) => a + b, 0) / stats.durations.length / 1000).toFixed(1)
    : '0.0';

  const countryEntries = Object.entries(stats.countryStats).sort((a, b) => b[1] - a[1]);
  const countryText = countryEntries.length > 0
    ? countryEntries.slice(0, 10).map(([code, count]) => `${getCountryFlag(code)} ${code}: <b>${count}</b>`).join('  •  ')
    : 'None yet';

  const memMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);

  return (
`📊 <b>AUTO-CLICKER PERFORMANCE SUMMARY</b>

⏰ <b>Uptime:</b> ${uptime}
🎯 <b>Total Clicks:</b> ${stats.totalAttempts}
✅ <b>Success:</b> ${stats.successes} (${rateStr}%)
❌ <b>Failed:</b> ${stats.failures}
📈 <b>Success Rate:</b>
${bar} <b>${rateStr}%</b>
⚡ <b>Avg Speed:</b> ${avgSec}s / click

🌍 <b>Top Countries Visited:</b>
${countryText}

💾 <b>System State:</b>
├ 🧠 <b>RAM:</b> ${memMb} MB
├ 🔄 <b>Cycle:</b> #${stats.currentStatus.cycle || 1} [Link ${stats.currentStatus.linkIndex || 0}/${stats.currentStatus.totalLinks || 0}]
└ 🟢 <b>State:</b> ${stats.currentStatus.state || 'ACTIVE'}

⚡ <i>Tap: /status • /stats • /skip • /links • /last</i>`
  );
}

let lastTelegramUpdateId = 0;

async function fetchTelegramUpdates(offset) {
  return new Promise((resolve) => {
    if (!TG_BOT_TOKEN) return resolve([]);
    const req = https.get(
      `https://api.telegram.org/bot${TG_BOT_TOKEN}/getUpdates?timeout=5&offset=${offset}`,
      { timeout: 8000 },
      (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed && parsed.ok && Array.isArray(parsed.result)) {
              resolve(parsed.result);
            } else {
              resolve([]);
            }
          } catch (_) {
            resolve([]);
          }
        });
      }
    );
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });
}

async function handleBotCommand(cmd) {
  const lower = cmd.trim().toLowerCase().split(' ')[0].replace(/@\w+/, '');

  if (lower === '/start' || lower === '/help') {
    const helpMsg =
`👋 <b>Shortlink Auto-Clicker Bot</b>

You are connected as authorized admin. Available commands:

🟢 /status — Check live runner state & delay countdown
📊 /stats — View detailed statistics & country distribution
⏩ /skip — Skip countdown delay & start next click immediately
📂 /links — List all active shortlinks in links.txt
🔍 /last — Inspect the most recent click details
ℹ️ /help — Show this help menu`;
    sendTelegram(helpMsg);
  } else if (lower === '/status') {
    const uptime = formatDuration(Date.now() - stats.startTime);
    const memMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
    let stateDesc = stats.currentStatus.state;
    if (stats.currentStatus.state === 'SLEEPING' && stats.currentStatus.delayStartedAt) {
      const elapsed = Math.floor((Date.now() - stats.currentStatus.delayStartedAt) / 1000);
      const rem = Math.max(0, stats.currentStatus.delaySeconds - elapsed);
      stateDesc = `SLEEPING (${rem}s left) — send /skip to bypass`;
    }
    const currentLinkInfo = stats.currentStatus.link ? `<code>${stats.currentStatus.link}</code>` : 'None';
    const statusMsg =
`🟢 <b>AutoClicker Status: ONLINE</b>

🔄 <b>Cycle:</b> #${stats.currentStatus.cycle || 1} [Link ${stats.currentStatus.linkIndex || 0}/${stats.currentStatus.totalLinks || 0}]
📌 <b>Current Link:</b> ${currentLinkInfo}
⏳ <b>State:</b> ${stateDesc}
⏰ <b>Uptime:</b> ${uptime}
📊 <b>Clicks:</b> ✅ ${stats.successes} | ❌ ${stats.failures} (Total: ${stats.totalAttempts})
🧠 <b>Memory:</b> ${memMb} MB RAM

⚡ <i>Tap: /stats • /skip • /last</i>`;
    sendTelegram(statusMsg);
  } else if (lower === '/stats') {
    sendTelegram(getStatsSummaryHtml());
  } else if (lower === '/links') {
    const links = readLinks(LINKS_FILE);
    const list = links.map((l, i) => `${i + 1}. <code>${l}</code>`).join('\n');
    sendTelegram(`📂 <b>Active Target Links (${links.length}):</b>\n\n${list || 'No links found'}`);
  } else if (lower === '/last') {
    if (!stats.lastClick) {
      sendTelegram('ℹ️ No clicks recorded yet in this session.');
      return;
    }
    const lc = stats.lastClick;
    const lastMsg =
`🔍 <b>Last Click Details (#${lc.attempt})</b>

Status: ${lc.success ? '✅ SUCCESS' : '❌ FAILED'}
🔗 <b>Link:</b> ${lc.link}
➡️ <b>Result:</b> ${lc.result}
🌍 <b>Country:</b> ${getCountryDisplay(lc.country)}
🌐 <b>IP:</b> <code>${lc.ip}</code>
🏢 <b>ISP:</b> ${lc.isp}
⏱ <b>Duration:</b> ${(lc.durationMs / 1000).toFixed(1)}s
🕐 <b>Time:</b> ${new Date(lc.timestamp).toLocaleTimeString()}`;
    sendTelegram(lastMsg);
  } else if (lower === '/skip') {
    if (stats.currentStatus.state === 'SLEEPING') {
      sendTelegram('⏩ <b>Delay skipped!</b> Starting next click immediately...');
      interruptSleep();
    } else {
      sendTelegram('ℹ️ Worker is currently resolving a link, not in countdown delay.');
    }
  }
}

async function startTelegramCommandListener() {
  if (!TG_BOT_TOKEN) return;

  // Initialize offset so past messages are not reprocessed
  try {
    const initial = await fetchTelegramUpdates(-1);
    if (initial.length > 0) {
      lastTelegramUpdateId = initial[initial.length - 1].update_id;
    }
  } catch (_) {}

  while (isRunning) {
    try {
      const updates = await fetchTelegramUpdates(lastTelegramUpdateId + 1);
      for (const update of updates) {
        lastTelegramUpdateId = update.update_id;
        if (!update.message || !update.message.text) continue;
        const msgChatId = String(update.message.chat.id);
        if (msgChatId !== String(TG_CHAT_ID)) continue; // strict security: authorized user only

        const text = update.message.text;
        await handleBotCommand(text);
      }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 2500));
  }
}

// ==========================================
// CONFIGURATION & CONSTANTS
// ==========================================

const LINKS_FILE = path.join(__dirname, 'links.txt');
const EARNINGS_LOG = path.join(__dirname, 'earnings.log');

// Configurable delays (defaults to 60-180 seconds)
const MIN_DELAY_SEC = parseInt(process.env.MIN_DELAY || '60', 10);
const MAX_DELAY_SEC = parseInt(process.env.MAX_DELAY || '180', 10);

// Intervals for summaries and cleanup
const STATS_INTERVAL = 10;   // Print stats every 10 clicks
const CLEANUP_INTERVAL = 15; // Kill orphaned chromium processes every 15 clicks

// Optional debug mode for expandGplinks
const DEBUG_MODE = process.env.DEBUG === 'true' || process.env.DEBUG === '1' || process.argv.includes('--debug');

// ==========================================
// ANSI COLORS & STYLES
// ==========================================

const colors = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m'
};

// ==========================================
// STATE & STATISTICS
// ==========================================

const stats = {
  totalAttempts: 0,
  successes: 0,
  failures: 0,
  startTime: Date.now(),
  countryStats: {},
  durations: [],
  lastClick: null,
  currentStatus: {
    state: 'STARTING',
    link: '',
    cycle: 1,
    linkIndex: 0,
    totalLinks: 0,
    delaySeconds: 0,
    delayStartedAt: null
  }
};

let isRunning = true;
let isShuttingDown = false;
let currentSleepTimer = null;
let currentSleepResolve = null;

// ==========================================
// HELPER FUNCTIONS: LOGGING & FORMATTING
// ==========================================

/**
 * Returns formatted current timestamp: [YYYY-MM-DD HH:mm:ss]
 * @returns {string}
 */
function getTimestamp() {
  const now = new Date();
  const dateStr = now.toISOString().replace('T', ' ').slice(0, 19);
  return `${colors.gray}[${dateStr}]${colors.reset}`;
}

/**
 * Formats a duration in milliseconds into a readable human string (e.g. 2d 5h 12m 30s)
 * @param {number} ms
 * @returns {string}
 */
function formatDuration(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  if (minutes > 0 || hours > 0 || days > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);

  return parts.join(' ');
}

/**
 * Log informational message
 * @param {string} msg
 */
function logInfo(msg) {
  console.log(`${getTimestamp()} ${colors.cyan}[INFO]${colors.reset} ${msg}`);
}

/**
 * Log success message
 * @param {string} msg
 */
function logSuccess(msg) {
  console.log(`${getTimestamp()} ${colors.green}[SUCCESS]${colors.reset} ${msg}`);
}

/**
 * Log failure message
 * @param {string} msg
 */
function logFailure(msg) {
  console.log(`${getTimestamp()} ${colors.red}[FAILURE]${colors.reset} ${msg}`);
}

/**
 * Log warning message
 * @param {string} msg
 */
function logWarning(msg) {
  console.log(`${getTimestamp()} ${colors.yellow}[WARNING]${colors.reset} ${msg}`);
}

/**
 * Log delay countdown / wait message
 * @param {string} msg
 */
function logWait(msg) {
  console.log(`${getTimestamp()} ${colors.yellow}[DELAY]${colors.reset} ${msg}`);
}

/**
 * Log process cleanup message
 * @param {string} msg
 */
function logCleanup(msg) {
  console.log(`${getTimestamp()} ${colors.magenta}[CLEANUP]${colors.reset} ${msg}`);
}

/**
 * Prints a formatted statistics summary box
 * @param {boolean} isFinal - True if printing final stats upon exit
 */
function printStatsSummary(isFinal = false) {
  const uptime = formatDuration(Date.now() - stats.startTime);
  const successRate = stats.totalAttempts > 0
    ? `${((stats.successes / stats.totalAttempts) * 100).toFixed(1)}%`
    : '0.0%';

  const title = isFinal ? 'FINAL WORKER STATISTICS' : 'RUNNING STATS SUMMARY';
  const boxWidth = 58;

  function makeBoxLine(label, value, valColor = colors.white) {
    const plain = `  ${label}: ${value}`;
    const pad = Math.max(0, boxWidth - plain.length);
    return `${colors.cyan}║${colors.reset}  ${colors.dim}${label}:${colors.reset} ${valColor}${value}${colors.reset}${' '.repeat(pad)}${colors.cyan}║${colors.reset}`;
  }

  const headerPadLeft = Math.floor((boxWidth - title.length) / 2);
  const headerPadRight = boxWidth - title.length - headerPadLeft;
  const header = `${colors.cyan}║${colors.reset}${' '.repeat(headerPadLeft)}${colors.bold}${colors.cyan}${title}${colors.reset}${' '.repeat(headerPadRight)}${colors.cyan}║${colors.reset}`;

  console.log(`\n${colors.cyan}╔${'═'.repeat(boxWidth)}╗${colors.reset}`);
  console.log(header);
  console.log(`${colors.cyan}╠${'═'.repeat(boxWidth)}╣${colors.reset}`);
  console.log(makeBoxLine('Uptime', uptime, colors.white));
  console.log(makeBoxLine('Total Attempts', String(stats.totalAttempts), colors.white));
  console.log(makeBoxLine('Successes', `${stats.successes} (${stats.totalAttempts > 0 ? ((stats.successes / stats.totalAttempts) * 100).toFixed(1) : 0}%)`, colors.green));
  console.log(makeBoxLine('Failures', `${stats.failures} (${stats.totalAttempts > 0 ? ((stats.failures / stats.totalAttempts) * 100).toFixed(1) : 0}%)`, colors.red));
  console.log(makeBoxLine('Success Rate', successRate, colors.yellow));
  console.log(`${colors.cyan}╚${'═'.repeat(boxWidth)}╝${colors.reset}\n`);
}

// ==========================================
// FILE I/O: LINKS & LOGS
// ==========================================

/**
 * Reads shortlinks from links.txt (one URL per line, skips empty lines and comments)
 * @param {string} filePath
 * @returns {string[]}
 */
function readLinks(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      logWarning(`Links file does not exist at: ${filePath}`);
      return [];
    }

    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    const links = [];

    for (const rawLine of lines) {
      const line = rawLine.trim();
      // Skip empty lines and lines starting with '#'
      if (!line || line.startsWith('#')) {
        continue;
      }
      links.push(line);
    }

    return links;
  } catch (err) {
    logWarning(`Failed to read links file (${filePath}): ${err.message}`);
    return [];
  }
}

/**
 * Logs click result to earnings.log as JSON line
 * @param {object} entry - Log record
 * @param {string} entry.timestamp - ISO timestamp
 * @param {string} entry.link - Target URL
 * @param {string} entry.result - Final resolved destination URL or error description
 * @param {boolean} entry.success - True if expansion succeeded
 * @param {number} entry.duration_ms - Duration of the request in milliseconds
 */
function logResult(entry) {
  try {
    const jsonLine = JSON.stringify(entry) + '\n';
    fs.appendFileSync(EARNINGS_LOG, jsonLine, 'utf8');
  } catch (err) {
    console.error(`${colors.red}[LOG ERROR]${colors.reset} Failed to write to ${EARNINGS_LOG}: ${err.message}`);
  }
}

// ==========================================
// PROCESS & MEMORY CLEANUP
// ==========================================

/**
 * Kills orphaned chromium processes to avoid memory leaks
 */
function killOrphanChromium() {
  try {
    logCleanup(`Running periodic memory cleanup (at click #${stats.totalAttempts})...`);
    execSync('pkill -9 -x chrome 2>/dev/null || true; pkill -9 -x chromium 2>/dev/null || true; pkill -9 -x chromium-browse 2>/dev/null || true', { stdio: 'ignore' });
    logCleanup('Orphaned Chromium processes successfully terminated.');
  } catch (err) {
    logWarning(`Orphan cleanup encountered an issue: ${err.message}`);
  }
}

// ==========================================
// SLEEP & RANDOM DELAY UTILITIES
// ==========================================

/**
 * Generates a random integer delay in seconds within [min, max]
 * @param {number} [min=MIN_DELAY_SEC]
 * @param {number} [max=MAX_DELAY_SEC]
 * @returns {number}
 */
function getRandomDelaySeconds(min = MIN_DELAY_SEC, max = MAX_DELAY_SEC) {
  const lower = Math.min(min, max);
  const upper = Math.max(min, max);
  return Math.floor(Math.random() * (upper - lower + 1)) + lower;
}

/**
 * Interruptible sleep that immediately resolves if shutdown is triggered
 * @param {number} ms
 * @returns {Promise<void>}
 */
function interruptibleSleep(ms) {
  return new Promise((resolve) => {
    if (!isRunning) {
      return resolve();
    }
    currentSleepResolve = resolve;
    currentSleepTimer = setTimeout(() => {
      currentSleepTimer = null;
      currentSleepResolve = null;
      resolve();
    }, ms);
  });
}

/**
 * Wakes any sleeping promise immediately
 */
function interruptSleep() {
  if (currentSleepTimer) {
    clearTimeout(currentSleepTimer);
    currentSleepTimer = null;
  }
  if (currentSleepResolve) {
    currentSleepResolve();
    currentSleepResolve = null;
  }
}

// ==========================================
// ERROR & SIGNAL HANDLERS
// ==========================================

// Handle unhandled promise rejections gracefully
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
  console.error(`${getTimestamp()} ${colors.red}[UNHANDLED REJECTION]${colors.reset} ${msg}`);
});

// Handle uncaught exceptions gracefully
process.on('uncaughtException', (err) => {
  const msg = err instanceof Error ? err.stack || err.message : String(err);
  console.error(`${getTimestamp()} ${colors.red}[UNCAUGHT EXCEPTION]${colors.reset} ${msg}`);
});

/**
 * Handles graceful shutdown on SIGINT or SIGTERM
 * @param {string} signal
 */
function handleShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  isRunning = false;

  console.log(`\n${colors.yellow}[SHUTDOWN]${colors.reset} Received ${signal}. Terminating worker gracefully...`);
  interruptSleep();
  printStatsSummary(true);

  const uptime = formatDuration(Date.now() - stats.startTime);
  const rate = stats.totalAttempts > 0 ? ((stats.successes / stats.totalAttempts) * 100).toFixed(1) : '0.0';
  sendTelegram(
`🛑 <b>AutoClicker STOPPED</b> (${signal})

⏰ <b>Total Uptime:</b> ${uptime}
🎯 <b>Clicks Processed:</b> ${stats.totalAttempts} (✅ ${stats.successes} | ❌ ${stats.failures})
📈 <b>Final Success Rate:</b> ${rate}%
🕐 <i>Stopped at: ${new Date().toLocaleTimeString()} UTC</i>`
  );

  // Give TG message time to send before exiting
  setTimeout(() => process.exit(0), 1000);
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));

// ==========================================
// MAIN WORKER LOOP
// ==========================================

/**
 * Main 24/7 worker loop
 */
async function runWorker() {
  console.log(`${colors.cyan}${colors.bold}`);
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║         SHORTLINK AUTO-CLICKER 24/7 WORKER               ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log(`${colors.reset}`);
  logInfo(`Target Links File: ${LINKS_FILE}`);
  logInfo(`Earnings Log:      ${EARNINGS_LOG}`);
  logInfo(`Random Delay Range: ${MIN_DELAY_SEC}s - ${MAX_DELAY_SEC}s`);
  logInfo('Starting main loop. Press Ctrl+C to stop gracefully.\n');

  // Start background Telegram command listener (/status, /stats, /skip, etc.)
  startTelegramCommandListener().catch(err => {
    logWarning(`Telegram command listener failed to start: ${err.message}`);
  });

  const availableCountries = (process.env.BRIGHT_DATA_COUNTRIES || 'all')
    .split(',')
    .map(c => c.trim().toUpperCase())
    .filter(Boolean);
  const countriesPreview = availableCountries.slice(0, 8).map(c => `${getCountryFlag(c)} ${c}`).join(' ');
  const moreCount = availableCountries.length > 8 ? ` +${availableCountries.length - 8} more` : '';

  sendTelegram(
`🚀 <b>AutoClicker STARTED (v2.0)</b>

📂 <b>Target File:</b> <code>links.txt</code>
🌐 <b>Proxy Zone:</b> <code>isp_proxy3</code>
🌍 <b>Rotations (${availableCountries.length}):</b> ${countriesPreview}${moreCount}
⏳ <b>Delay Range:</b> ${MIN_DELAY_SEC}s - ${MAX_DELAY_SEC}s

⚡ <b>Interactive Commands:</b>
🟢 /status — Live runner state & delay
📊 /stats — Detailed session metrics
⏩ /skip — Skip countdown delay instantly
📂 /links — List all active queue links
🔍 /last — Inspect the last click result
🕐 <i>Started: ${new Date().toLocaleTimeString()} UTC</i>`
  );

  let cycle = 1;

  while (isRunning) {
    try {
      const links = readLinks(LINKS_FILE);

      if (links.length === 0) {
        logWarning(`No valid links found in ${LINKS_FILE}. Waiting 30 seconds before re-checking...`);
        stats.currentStatus.state = 'NO_LINKS';
        await interruptibleSleep(30 * 1000);
        continue;
      }

      logInfo(`${colors.bold}Cycle #${cycle}${colors.reset} - Found ${links.length} active link(s) to process.`);

      for (let i = 0; i < links.length; i++) {
        if (!isRunning) break;

        const currentLink = links[i];
        const linkIndex = i + 1;
        const clickStartTime = Date.now();

        stats.currentStatus.state = 'RESOLVING';
        stats.currentStatus.link = currentLink;
        stats.currentStatus.cycle = cycle;
        stats.currentStatus.linkIndex = linkIndex;
        stats.currentStatus.totalLinks = links.length;

        logInfo(`Processing link [${linkIndex}/${links.length}]: ${colors.bold}${currentLink}${colors.reset}`);

        let isSuccess = false;
        let finalResult = '';
        let durationMs = 0;
        let expandContext = {};

        try {
          // Call expandLink to resolve the link with a hard 160s timeout
          const CLICK_TIMEOUT_MS = 160000;

          const attemptExpand = async () => {
            let timeoutHandle;
            const timeoutPromise = new Promise((_, reject) => {
              timeoutHandle = setTimeout(() => reject(new Error('Click resolution timed out after 160s')), CLICK_TIMEOUT_MS);
            });
            return await Promise.race([
              expandLink(currentLink, { debug: true, fullResult: true, context: expandContext }),
              timeoutPromise
            ]).finally(() => {
              clearTimeout(timeoutHandle);
              // Ensure any residual chromium processes are cleared after this click
              setTimeout(killOrphanChromium, 1500);
            });
          };

          let expandOutput;
          try {
            expandOutput = await attemptExpand();
          } catch (firstErr) {
            // Auto-retry once on "IP address changed", Turnstile failed, or timeout errors with a fresh session
            const isRetryable = firstErr.message && (
              firstErr.message.includes('IP address changed') ||
              firstErr.message.includes('Timed out waiting for destination link') ||
              firstErr.message.includes('timed out') ||
              firstErr.message.includes('Turnstile solver failed') ||
              firstErr.message.includes('Publisher flow did not redirect')
            );
            if (isRetryable) {
              logWarning(`Attempt failed on ${currentLink} (${firstErr.message}). Auto-retrying once with a fresh session in 5s...`);
              killOrphanChromium();
              await new Promise(r => setTimeout(r, 5000));
              expandContext = {};
              expandOutput = await attemptExpand();
            } else {
              throw firstErr;
            }
          }

          let finalUrl = '';
          if (expandOutput && typeof expandOutput === 'object') {
            finalUrl = expandOutput.destinationUrl || expandOutput.url || '';
            if (expandOutput.proxyDetails) {
              expandContext.proxyDetails = expandOutput.proxyDetails;
            }
          } else if (typeof expandOutput === 'string') {
            finalUrl = expandOutput;
          }

          if (typeof finalUrl === 'string' && finalUrl.trim().length > 0) {
            isSuccess = true;
            finalResult = finalUrl.trim();
          } else {
            throw new Error('Link expansion returned an empty response');
          }
        } catch (err) {
          isSuccess = false;
          finalResult = err && err.message ? err.message.replace(/^Error:\s*/, '') : String(err);
        }

        durationMs = Date.now() - clickStartTime;

        // Log result to earnings.log as JSON line
        const logEntry = {
          timestamp: new Date().toISOString(),
          link: currentLink,
          result: finalResult,
          success: isSuccess,
          duration_ms: durationMs
        };
        logResult(logEntry);

        // Update counters and metrics
        stats.totalAttempts += 1;
        stats.durations.push(durationMs);
        if (stats.durations.length > 50) stats.durations.shift();

        const proxyInfo = expandContext.proxyDetails || {};
        const countryCode = (proxyInfo.countryCode || proxyInfo.country || 'UNKNOWN').toUpperCase();
        if (countryCode && countryCode !== 'UNKNOWN' && countryCode !== 'ANY') {
          stats.countryStats[countryCode] = (stats.countryStats[countryCode] || 0) + 1;
        }

        stats.lastClick = {
          attempt: stats.totalAttempts,
          success: isSuccess,
          link: currentLink,
          result: finalResult,
          country: countryCode,
          ip: proxyInfo.ip || 'Unknown',
          isp: proxyInfo.isp || 'Bright Data ISP',
          durationMs,
          timestamp: Date.now()
        };

        // Determine next delay early so it appears in the click notification
        const nextDelaySec = isRunning ? getRandomDelaySeconds(MIN_DELAY_SEC, MAX_DELAY_SEC) : 0;

        if (isSuccess) {
          stats.successes += 1;
          logSuccess(`[#${stats.totalAttempts}] ${currentLink} -> ${colors.bold}${finalResult}${colors.reset} (${(durationMs / 1000).toFixed(1)}s)`);
          sendClickSuccessTelegram({
            attempt: stats.totalAttempts,
            link: currentLink,
            destination: finalResult,
            durationMs,
            proxyInfo,
            cycle,
            linkIndex,
            totalLinks: links.length,
            nextDelaySec
          });
        } else {
          stats.failures += 1;
          logFailure(`[#${stats.totalAttempts}] ${currentLink} failed: ${finalResult} (${(durationMs / 1000).toFixed(1)}s)`);
          sendClickFailureTelegram({
            attempt: stats.totalAttempts,
            link: currentLink,
            error: finalResult,
            durationMs,
            proxyInfo,
            cycle,
            linkIndex,
            totalLinks: links.length,
            nextDelaySec
          });
        }

        // Print stats summary every 10 clicks
        if (stats.totalAttempts % STATS_INTERVAL === 0) {
          printStatsSummary(false);
          sendTelegram(getStatsSummaryHtml());
        }

        // Clean up orphaned processes after every click to guarantee clean state
        killOrphanChromium();

        // Add random delay between clicks (60-180s) to avoid IP bans
        if (isRunning && nextDelaySec > 0) {
          stats.currentStatus.state = 'SLEEPING';
          stats.currentStatus.delaySeconds = nextDelaySec;
          stats.currentStatus.delayStartedAt = Date.now();
          const minutes = (nextDelaySec / 60).toFixed(1);
          logWait(`Sleeping ${colors.bold}${nextDelaySec}s${colors.reset} (${minutes}m) before next click...`);
          await interruptibleSleep(nextDelaySec * 1000);
        }
      }

      cycle += 1;
    } catch (cycleError) {
      // Outer safety catch: never crash
      const msg = cycleError instanceof Error ? cycleError.stack || cycleError.message : String(cycleError);
      logFailure(`Unexpected error in cycle #${cycle}: ${msg}`);
      if (isRunning) {
        logWait('Waiting 10 seconds before resuming cycle...');
        await interruptibleSleep(10 * 1000);
      }
    }
  }
}

// Start worker execution
runWorker().catch((err) => {
  console.error(`${getTimestamp()} ${colors.red}[FATAL RUNNER ERROR]${colors.reset}`, err);
});
