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
// TELEGRAM BOT — Enhanced UI Module
// ==========================================

const TG_BOT_TOKEN = process.env.TG_BOT_TOKEN || '';
const TG_CHAT_ID = process.env.TG_CHAT_ID || '';

const { TelegramBot } = require('./tgbot');
const tgBot = new TelegramBot(TG_BOT_TOKEN, TG_CHAT_ID);

// Legacy helper — kept for console logging only
function getCountryFlag(code) {
  if (!code || typeof code !== 'string' || code.length !== 2) return '🌐';
  const upper = code.toUpperCase();
  return String.fromCodePoint(...[...upper].map(c => 127397 + c.charCodeAt(0)));
}

function getProgressBar(percentage, length = 10) {
  const filled = Math.max(0, Math.min(length, Math.round((percentage / 100) * length)));
  const empty = length - filled;
  return '🟩'.repeat(filled) + '⬜'.repeat(empty);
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

  tgBot.sendShutdownNotification(signal);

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

  // Connect tgBot to worker stats and controls
  tgBot.setStats(stats);
  tgBot.setWorkerControls({
    interruptSleep,
    pause: () => { stats.currentStatus.state = 'PAUSED'; },
    resume: () => { stats.currentStatus.state = 'ACTIVE'; interruptSleep(); }
  });

  // Start enhanced Telegram bot with inline keyboards
  tgBot.startPolling().catch(err => {
    logWarning(`Telegram bot failed to start: ${err.message}`);
  });

  const availableCountries = (process.env.BRIGHT_DATA_COUNTRIES || 'all')
    .split(',')
    .map(c => c.trim().toUpperCase())
    .filter(Boolean);

  tgBot.sendStartupNotification({
    countries: availableCountries,
    browserMode: process.env.BROWSER_MODE || 'scraping_browser',
    minDelay: MIN_DELAY_SEC,
    maxDelay: MAX_DELAY_SEC
  });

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
          // Call expandLink to resolve the link with a hard 270s timeout
          // Budget: Phase1(~30s) + Phase2(~150s) + Phase3(~60s) + margin
          const CLICK_TIMEOUT_MS = 270000;

          const attemptExpand = async () => {
            let timeoutHandle;
            const timeoutPromise = new Promise((_, reject) => {
              timeoutHandle = setTimeout(() => reject(new Error('Click resolution timed out after 270s')), CLICK_TIMEOUT_MS);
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
          tgBot.sendClickSuccess({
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
          tgBot.sendClickFailure({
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
          tgBot.sendStatsSummary();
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
