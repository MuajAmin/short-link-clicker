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
const { expandDroplink, isDroplink } = require('./expandDroplink');
const { expandShrinkme, isShrinkme } = require('./expandShrinkme');
const { expandOuo, isOuo } = require('./expandOuo');
const { expandCpmlink, isCpmlink } = require('./expandCpmlink');
const { expandShrtfly, isShrtfly } = require('./expandShrtfly');

function isGplinks(url) {
  return /gplinks?\.(co|com)/i.test(url);
}

const bdPool = require('./brightDataPool');
const providerManager = require('./providerManager');
const { bandwidthController } = require('./bandwidthController');
const AsyncBufferedLogger = require('./asyncLogger');

/**
 * Expand shortlinks using the appropriate provider engine (GPLinks, Droplink, ShrinkMe, ouo.io, CPMLink, or ShrtFly)
 */
async function expandLink(url, options = {}) {
  if (isDroplink(url)) {
    return await expandDroplink(url, options);
  }
  if (isShrinkme(url)) {
    return await expandShrinkme(url, options);
  }
  if (isOuo(url)) {
    return await expandOuo(url, options);
  }
  if (isCpmlink(url)) {
    return await expandCpmlink(url, options);
  }
  if (isShrtfly(url)) {
    return await expandShrtfly(url, options);
  }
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
const earningsLogger = new AsyncBufferedLogger(EARNINGS_LOG, { flushIntervalMs: 2000, maxBufferSize: 15 });

// Configurable delays (defaults to 60-180 seconds)
const MIN_DELAY_SEC = parseInt(process.env.MIN_DELAY || '60', 10);
const MAX_DELAY_SEC = parseInt(process.env.MAX_DELAY || '180', 10);

// Parallel concurrency setting (default: 2, range: 1-20)
const CONCURRENCY = Math.max(1, Math.min(20, parseInt(process.env.CONCURRENCY || '2', 10)));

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
  concurrency: CONCURRENCY,
  slots: Array.from({ length: CONCURRENCY }, (_, i) => {
    const rawMode = (process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();
    const isCloud = rawMode === 'scraping_browser' || (rawMode === 'dual' && (i + 1) % 2 === 1);
    const eng = isCloud ? 'scraping_browser' : 'bright_isp';
    const engInfo = providerManager.getEngineInfo(eng);
    return {
      id: i + 1,
      state: 'STARTING',
      link: '',
      cycle: 1,
      linkIndex: 0,
      totalLinks: 0,
      delaySeconds: 0,
      delayStartedAt: null,
      mode: isCloud ? 'scraping_browser' : 'local',
      engine: eng,
      engineLabel: engInfo.shortLabel,
      engineIcon: engInfo.icon
    };
  }),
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
let isPaused = false;
let activeResolvingCount = 0;
const slotSleepResolvers = new Map();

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
  console.log(makeBoxLine('Concurrency', `${CONCURRENCY} parallel slots`, colors.magenta));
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
  earningsLogger.log(entry);
}

// ==========================================
// PROCESS & MEMORY CLEANUP
// ==========================================

/**
 * Kills orphaned chromium processes to avoid memory leaks.
 * In concurrent mode, skips global kill if other slots are actively resolving.
 * @param {boolean} [force=false]
 */
function killOrphanChromium(force = false) {
  if (!force && activeResolvingCount > 0) {
    // Another worker slot is currently resolving in browser, skip global pkill to avoid crashing it
    return;
  }
  try {
    logCleanup(`Running memory cleanup (active browsers: ${activeResolvingCount})...`);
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
 */
function getRandomDelaySeconds(min = null, max = null) {
  const currentMin = (min !== null && min !== undefined) ? min : parseInt(process.env.MIN_DELAY || '60', 10);
  const currentMax = (max !== null && max !== undefined) ? max : parseInt(process.env.MAX_DELAY || '180', 10);
  const lower = Math.min(currentMin, currentMax);
  const upper = Math.max(currentMin, currentMax);
  return Math.floor(Math.random() * (upper - lower + 1)) + lower;
}

/**
 * Slot-specific interruptible sleep
 * @param {number|string} slotId
 * @param {number} ms
 * @returns {Promise<void>}
 */
function slotSleep(slotId, ms) {
  return new Promise((resolve) => {
    if (!isRunning) return resolve();
    const timer = setTimeout(() => {
      slotSleepResolvers.delete(slotId);
      resolve();
    }, ms);
    slotSleepResolvers.set(slotId, () => {
      clearTimeout(timer);
      slotSleepResolvers.delete(slotId);
      resolve();
    });
  });
}

/**
 * Interruptible sleep (backward compatible, uses 'global' slot key)
 * @param {number} ms
 * @returns {Promise<void>}
 */
function interruptibleSleep(ms) {
  return slotSleep('global', ms);
}

/**
 * Wakes all sleeping worker slots immediately
 */
function interruptSleep() {
  for (const resolver of slotSleepResolvers.values()) {
    try { resolver(); } catch (_) {}
  }
  slotSleepResolvers.clear();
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
  earningsLogger.flushSync();
  printStatsSummary(true);

  tgBot.sendShutdownNotification(signal);

  // Give TG message time to send before exiting
  setTimeout(() => process.exit(0), 1000);
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));

// ==========================================
// MAIN WORKER LOOP & MULTI-SLOT RUNNER
// ==========================================

let globalLinkIndex = 0;
let currentCycle = 1;

// ==========================================
// ANTI-SAME-SITE LINK INTERLEAVER
// Ensures consecutive slots never pick links from the same website
// ==========================================

let _interleavedLinks = [];      // cached interleaved order
let _lastLinksFingerprint = '';   // to detect links.txt changes

/**
 * Extracts the website domain group from a URL (e.g. "gplinks.co", "droplink.co")
 * @param {string} url
 * @returns {string}
 */
function getLinkDomain(url) {
  try {
    const u = new URL(url);
    return u.hostname.toLowerCase();
  } catch {
    return 'unknown';
  }
}

/**
 * Interleaves links by domain in round-robin fashion so that
 * consecutive links always come from different websites.
 *
 * Example: if we have gplinks x10, droplink x10, shrinkme x10, ouo x10
 * Output: gplinks[0], droplink[0], shrinkme[0], ouo[0], gplinks[1], droplink[1], ...
 *
 * @param {string[]} links - raw links from links.txt
 * @returns {string[]} - interleaved links
 */
function interleaveByDomain(links) {
  // Group links by their domain
  const domainGroups = new Map();
  for (const link of links) {
    const domain = getLinkDomain(link);
    if (!domainGroups.has(domain)) {
      domainGroups.set(domain, []);
    }
    domainGroups.get(domain).push(link);
  }

  // Shuffle the domain order randomly so it's not always the same starting site
  const domainKeys = [...domainGroups.keys()];
  for (let i = domainKeys.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [domainKeys[i], domainKeys[j]] = [domainKeys[j], domainKeys[i]];
  }

  // Also shuffle links within each domain group
  for (const [, groupLinks] of domainGroups) {
    for (let i = groupLinks.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [groupLinks[i], groupLinks[j]] = [groupLinks[j], groupLinks[i]];
    }
  }

  // Round-robin interleave across domains
  const result = [];
  const iterators = domainKeys.map(k => ({ domain: k, links: domainGroups.get(k), idx: 0 }));
  let remaining = links.length;

  while (remaining > 0) {
    for (const iter of iterators) {
      if (iter.idx < iter.links.length) {
        result.push(iter.links[iter.idx]);
        iter.idx++;
        remaining--;
      }
    }
  }

  return result;
}

/**
 * Gets the interleaved link list, regenerating when links.txt or provider configuration changes
 * @returns {string[]}
 */
function getInterleavedLinks() {
  const rawLinks = readLinks(LINKS_FILE);
  // Filter out any links whose provider is currently disabled
  const activeLinks = rawLinks.filter(l => providerManager.isLinkActive(l));
  const fingerprint = activeLinks.join('|') + '::' + providerManager.getConfigFingerprint();

  if (fingerprint !== _lastLinksFingerprint || _interleavedLinks.length === 0) {
    _interleavedLinks = interleaveByDomain(activeLinks);
    _lastLinksFingerprint = fingerprint;
    if (_interleavedLinks.length > 0) {
      logInfo(`[LinkDistributor] Interleaved ${_interleavedLinks.length} active links across ${new Set(activeLinks.map(getLinkDomain)).size} domains.`);
    }
    // Reset index on re-shuffle to avoid out-of-bounds
    if (globalLinkIndex >= _interleavedLinks.length) {
      globalLinkIndex = 0;
    }
  }

  return _interleavedLinks;
}

/**
 * Thread-safe atomic link distributor for worker slots.
 * Links are interleaved by domain so consecutive slots never pick the same website.
 * @returns {{ link: string, cycle: number, linkIndex: number, totalLinks: number } | null}
 */
function getNextLink() {
  let links = getInterleavedLinks();
  if (links.length === 0) {
    return null;
  }
  if (globalLinkIndex >= links.length) {
    globalLinkIndex = 0;
    currentCycle++;
    // Re-shuffle on each new cycle for extra randomness
    _lastLinksFingerprint = '';
    links = getInterleavedLinks();
    if (links.length === 0) return null;
  }
  const link = links[globalLinkIndex];
  const item = {
    link,
    cycle: currentCycle,
    linkIndex: globalLinkIndex + 1,
    totalLinks: links.length
  };
  globalLinkIndex++;
  return item;
}

// ==========================================
// ANTI-COLLISION COUNTRY ALLOCATOR
// Ensures concurrent slots NEVER pick the same country simultaneously
// ==========================================

const activeSlotCountries = new Map(); // slotId -> countryCode
const lastSlotCountries = new Map();   // slotId -> countryCode

function getAvailableCountriesList() {
  const raw = process.env.BRD_BROWSER_COUNTRIES || process.env.BRIGHT_DATA_COUNTRIES || '';
  return raw.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
}

const TIER1_RESIDENTIAL_COUNTRIES = ['us', 'gb', 'de', 'ca', 'au', 'fr', 'nl', 'es', 'it'];
const ADLINKFLY_CLEAN_COUNTRIES = ['us', 'gb', 'ca', 'de', 'au', 'it', 'se'];
const GPLINKS_CLEAN_COUNTRIES = ['us', 'gb', 'ca', 'de', 'au', 'es'];

function allocateCountryForSlot(slotId, currentLink = '') {
  let all = getAvailableCountriesList();
  if (all.length === 0) return null;

  // For GPLinks, Cloudflare Turnstile trust score is dramatically highest on US residential/ISP subnets.
  // Bright Data generates a distinct residential IP per session, so multiple slots never collide on the same IP.
  const isGplinks = currentLink.includes('gplinks.co') || currentLink.includes('gplinks.com');
  if (isGplinks) {
    if (all.includes('us')) {
      activeSlotCountries.set(slotId, 'us');
      lastSlotCountries.set(slotId, 'us');
      return 'us';
    }
    const gpPool = all.filter(c => GPLINKS_CLEAN_COUNTRIES.includes(c));
    if (gpPool.length > 0) {
      all = gpPool;
    }
  } else {
    // Prioritize clean Tier-1 countries with trusted residential/ISP reputation
    const cleanPool = all.filter(c => TIER1_RESIDENTIAL_COUNTRIES.includes(c));
    if (cleanPool.length > 0) {
      all = cleanPool;
    }
  }

  if (all.length === 1) return all[0];

  // Currently occupied countries by other active slots
  const occupied = [];
  for (const [id, c] of activeSlotCountries.entries()) {
    if (id !== slotId && c) occupied.push(c);
  }

  const lastUsed = lastSlotCountries.get(slotId);

  // Filter 1: not occupied by other slots AND not the last country used by this slot
  let candidates = all.filter(c => !occupied.includes(c) && c !== lastUsed);

  // Fallback 1: if all remaining were lastUsed, just pick any not occupied
  if (candidates.length === 0) {
    candidates = all.filter(c => !occupied.includes(c));
  }

  // Fallback 2: if all countries are occupied, fallback to all
  if (candidates.length === 0) {
    candidates = all;
  }

  const picked = candidates[Math.floor(Math.random() * candidates.length)];
  activeSlotCountries.set(slotId, picked);
  lastSlotCountries.set(slotId, picked);
  return picked;
}

function releaseCountryForSlot(slotId) {
  activeSlotCountries.delete(slotId);
}

/**
 * Independent runner for an individual worker slot
 * @param {number} slotId
 */
async function runSlot(slotId) {
  const slot = stats.slots[slotId - 1];
  logInfo(`[Slot #${slotId}] Worker slot initialized and ready.`);

  while (isRunning) {
    try {
      if (isPaused) {
      slot.state = 'PAUSED';
      await slotSleep(slotId, 3000);
      continue;
    }

    const item = getNextLink();
    if (!item) {
      slot.state = 'NO_LINKS';
      slot.link = '';
      logWarning(`[Slot #${slotId}] No active links in ${LINKS_FILE}. Retrying in 20s...`);
      await slotSleep(slotId, 20 * 1000);
      continue;
    }

    // Adaptive Traffic Shaping & Moving-Average Bandwidth Rate Limiter
    await bandwidthController.throttleIfNeeded((msg) => logInfo(`[Slot #${slotId}] ${msg}`));

    const currentLink = item.link;
    const clickStartTime = Date.now();

    // Check if provider is enabled
    const providerKey = providerManager.getProviderKey(currentLink);
    if (!providerManager.isProviderEnabled(providerKey)) {
      logInfo(`[Slot #${slotId}] Skipping ${currentLink} (Provider "${providerKey}" is currently disabled).`);
      await slotSleep(slotId, 1000);
      continue;
    }

    // Dynamic Browser Mode & Provider Engine Selection
    const globalMode = (process.env.BROWSER_MODE || 'dual').toLowerCase();
    const providerEngine = providerManager.getProviderEngine(providerKey);

    // Determine effective engine & mode for this slot
    let effectiveEngine = providerEngine;
    let slotEngineMode = 'local';
    let isBrowserApi = false;

    // Check if provider uses browser automation vs direct HTTP
    const isBrowserProvider = providerKey === 'gplinks' || providerKey === 'ouo' || providerKey === 'cpmlink';

    if (isBrowserProvider) {
      if (globalMode === 'local') {
        // Global Local mode forces local execution with the provider's proxy engine (or bright_isp)
        effectiveEngine = (providerEngine === 'scraping_browser') ? 'bright_isp' : providerEngine;
        slotEngineMode = 'local';
        isBrowserApi = false;
      } else if (globalMode === 'scraping_browser') {
        // Global Scraping Browser forces Cloud API
        effectiveEngine = 'scraping_browser';
        slotEngineMode = 'scraping_browser';
        isBrowserApi = true;
      } else if (providerEngine !== 'scraping_browser') {
        // If user explicitly configured a specific proxy engine for this provider (e.g. bright_isp, rainproxy, local, direct)
        effectiveEngine = providerEngine;
        slotEngineMode = 'local';
        isBrowserApi = false;
      } else if (globalMode === 'dual') {
        // Dual Hybrid mode on Scraping Browser provider:
        // Odd slots use Cloud Scraping Browser, Even slots use Local Chromium + Bright ISP Proxy
        const isCloudSlot = (slotId % 2 === 1);
        if (isCloudSlot) {
          effectiveEngine = 'scraping_browser';
          slotEngineMode = 'scraping_browser';
          isBrowserApi = true;
        } else {
          effectiveEngine = 'bright_isp';
          slotEngineMode = 'local';
          isBrowserApi = false;
        }
      } else {
        effectiveEngine = providerEngine;
        slotEngineMode = (effectiveEngine === 'scraping_browser') ? 'scraping_browser' : 'local';
        isBrowserApi = (slotEngineMode === 'scraping_browser');
      }
    } else {
      // HTTP providers (Droplink, Shrinkme) use HTTP proxy engines
      effectiveEngine = (providerEngine === 'scraping_browser') ? 'bright_isp' : providerEngine;
      slotEngineMode = 'local';
      isBrowserApi = false;
    }

    const engineInfo = providerManager.getEngineInfo(effectiveEngine);
    const initialEngine = isBrowserApi
      ? 'Browser API'
      : (effectiveEngine === 'bright_isp' ? 'Bright ISP' : (effectiveEngine === 'rainproxy_worldwide' ? 'RainProxy Worldwide' : (effectiveEngine === 'rainproxy' ? 'RainProxy US' : (effectiveEngine === 'local' ? 'Local Proxy' : (effectiveEngine === 'direct' ? 'Direct' : 'Proxy')))));
    const modeTag = globalMode === 'dual'
      ? `${engineInfo.icon} ${engineInfo.shortLabel} [Dual]`
      : `${engineInfo.icon} ${engineInfo.shortLabel}`;

    slot.state = 'RESOLVING';
    slot.link = currentLink;
    slot.cycle = item.cycle;
    slot.linkIndex = item.linkIndex;
    slot.totalLinks = item.totalLinks;
    slot.mode = slotEngineMode;
    slot.engine = effectiveEngine;
    slot.engineLabel = engineInfo.shortLabel;
    slot.engineIcon = engineInfo.icon;
    slot.modeTag = modeTag;

    // Synchronize global status view for dashboard
    stats.currentStatus.state = 'ACTIVE';
    stats.currentStatus.link = currentLink;
    stats.currentStatus.cycle = item.cycle;
    stats.currentStatus.linkIndex = item.linkIndex;
    stats.currentStatus.totalLinks = item.totalLinks;
    stats.currentStatus.mode = slotEngineMode;
    stats.currentStatus.engine = effectiveEngine;
    stats.currentStatus.engineLabel = engineInfo.shortLabel;
    stats.currentStatus.engineIcon = engineInfo.icon;

    // Allocate an anti-collision country exclusively for this slot
    let targetCountry = allocateCountryForSlot(slotId, currentLink);
    const otherActiveList = [...activeSlotCountries.entries()]
      .filter(([id]) => id !== slotId)
      .map(([id, c]) => `Slot #${id}:${c.toUpperCase()}`)
      .join(', ');
    logInfo(`[Slot #${slotId}] Country: ${targetCountry ? targetCountry.toUpperCase() : 'ANY'} | Engine: ${modeTag} (Other active: ${otherActiveList || 'None'})`);

    activeResolvingCount++;
    logInfo(`[Slot #${slotId}] [${modeTag}] Processing link [${item.linkIndex}/${item.totalLinks}]: ${colors.bold}${currentLink}${colors.reset}`);

    let isSuccess = false;
    let finalResult = '';
    let durationMs = 0;

    let expandContext = {
      proxyDetails: {
        country: targetCountry || 'ANY',
        countryCode: targetCountry || 'ANY',
        mode: slotEngineMode,
        engine: initialEngine,
        engineKey: effectiveEngine,
        engineLabel: engineInfo.shortLabel,
        engineIcon: engineInfo.icon,
        ip: initialEngine === 'Browser API' ? 'ScrapingBrowser' : 'Pending...'
      }
    };

    try {
      const isGplinks = currentLink.includes('gplinks.co') || currentLink.includes('gplinks.com');
      const CLICK_TIMEOUT_MS = isGplinks ? 550000 : 270000;
      const failedAccountIds = [];

      const attemptExpand = async (countryToUse = targetCountry, overrideMode = null) => {
        let timeoutHandle;
        const timeoutPromise = new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error(`Click resolution timed out after ${(CLICK_TIMEOUT_MS / 1000).toFixed(0)}s`)), CLICK_TIMEOUT_MS);
        });
        return await Promise.race([
          expandLink(currentLink, {
            debug: true,
            fullResult: true,
            context: expandContext,
            country: countryToUse,
            slotId,
            mode: overrideMode || slotEngineMode,
            proxyEngine: effectiveEngine,
            excludeAccountIds: failedAccountIds
          }),
          timeoutPromise
        ]).finally(() => {
          clearTimeout(timeoutHandle);
        });
      };

      let expandOutput;
      try {
        expandOutput = await attemptExpand(targetCountry);
      } catch (firstErr) {
        const isAccountError = firstErr.message && (
          firstErr.message.includes('407') ||
          firstErr.message.includes('403') ||
          firstErr.message.includes('Unexpected server response') ||
          firstErr.message.includes('Zone not found') ||
          firstErr.message.includes('Proxy Authentication Required') ||
          firstErr.message.includes('suspended') ||
          firstErr.message.includes('Failed] ') ||
          firstErr.message.includes('ERR_TUNNEL_CONNECTION_FAILED') ||
          firstErr.message.includes('ERR_PROXY_CONNECTION_FAILED') ||
          firstErr.message.includes('client_10062') ||
          firstErr.message.includes('destination_ip_unroutable') ||
          firstErr.message.includes('No IPs in selected country')
        );

        if (isAccountError && isRunning && !isPaused) {
          let badAccountId = expandContext.proxyDetails ? expandContext.proxyDetails.accountId : null;
          if (!badAccountId) {
            const accMatch = firstErr.message.match(/Account #(\d+)/i);
            if (accMatch) badAccountId = parseInt(accMatch[1], 10);
          }
          if (!badAccountId) {
            const fallbackAcc = bdPool.selectAccount(slotId);
            if (fallbackAcc) badAccountId = fallbackAcc.id;
          }

          if (badAccountId) {
            bdPool.markAccountFailed(badAccountId, firstErr.message);
            failedAccountIds.push(badAccountId);
          }

          const altAcc = bdPool.selectAccount(slotId, failedAccountIds);
          const altName = altAcc ? altAcc.name : 'Alternative account';
          logWarning(`[Slot #${slotId}] Account #${badAccountId || '?'} failed (${firstErr.message}). 🔄 Auto-Failover: Retrying immediately with ${altName}...`);
          tgBot.sendMessage(
            `⚠️ <b>Auto-Failover Activated</b> [Slot #${slotId}]\n` +
            `❌ Account #${badAccountId || '?'} failed: <code>${firstErr.message.slice(0, 120)}</code>\n` +
            `🔄 Auto-switched to: <b>${altName}</b>\n` +
            `📎 Link: <code>${currentLink}</code>`
          ).catch(() => {});

          await slotSleep(slotId, 3000);
          expandContext = {
            proxyDetails: {
              country: targetCountry || 'ANY',
              countryCode: targetCountry || 'ANY',
              mode: slotEngineMode,
              engine: initialEngine,
              engineKey: effectiveEngine,
              engineLabel: engineInfo.shortLabel,
              engineIcon: engineInfo.icon,
              ip: initialEngine === 'Browser API' ? 'ScrapingBrowser' : 'Pending...'
            }
          };
          targetCountry = allocateCountryForSlot(slotId, currentLink);
          expandOutput = await attemptExpand(targetCountry);
        } else {
          const isRetryable = firstErr.message && (
            firstErr.message.toLowerCase().includes('ouo') ||
            firstErr.message.includes('IP address changed') ||
            firstErr.message.includes('Timed out waiting for destination link') ||
            firstErr.message.includes('timed out') ||
            firstErr.message.includes('Turnstile solver failed') ||
            firstErr.message.includes('Publisher flow did not redirect') ||
            firstErr.message.includes('Cloudflare challenge page') ||
            firstErr.message.includes('challenge-platform') ||
            firstErr.message.includes('ERR_BLOCKED_BY_CLIENT') ||
            firstErr.message.includes('Browser failed to connect') ||
            firstErr.message.includes('Failed to resolve valid external destination URL from ouo') ||
            firstErr.message.includes('got "https://ouo.io/') ||
            firstErr.message.includes('got "https://ouo.press/') ||
            firstErr.message.includes('ouo.io #form-captcha not found') ||
            firstErr.message.includes('ouo shortlink not found') ||
            firstErr.message.includes('ouo server rejected') ||
            firstErr.message.includes('GET LINK') ||
            firstErr.message.includes('rejected earning credit') ||
            firstErr.message.includes('without Earn') ||
            firstErr.message.includes('because proxy') ||
            firstErr.message.includes('not unique') ||
            firstErr.message.includes('flagged proxy/hosting ASNs') ||
            firstErr.message.includes('Failed to resolve Blog 2 redirect location') ||
            firstErr.message.includes('Failed to extract Blog 1 URL') ||
            firstErr.message.includes('Themezon') ||
            firstErr.message.includes('Bad Request.') ||
            firstErr.message.includes('ShrinkMe error') ||
            firstErr.message.includes('Destination host did not contain #go-link form') ||
            firstErr.message.includes('Unexpected Status 502') ||
            firstErr.message.includes('proxy_error') ||
            firstErr.message.includes('peer_err') ||
            firstErr.message.includes('a2a_exception') ||
            firstErr.message.includes('EPROTO') ||
            firstErr.message.includes('wrong version number') ||
            firstErr.message.includes('SSL routines') ||
            firstErr.message.includes('tlsv1 alert') ||
            firstErr.message.includes('ECONNRESET') ||
            firstErr.message.includes('socket hang up') ||
            firstErr.message.includes('Client network socket disconnected') ||
            firstErr.message.includes('ETIMEDOUT') ||
            firstErr.message.includes('ESOCKETTIMEDOUT') ||
            firstErr.message.includes('ECONNREFUSED') ||
            firstErr.message.includes('EHOSTUNREACH') ||
            firstErr.message.includes('ENETUNREACH') ||
            firstErr.message.includes('premature close') ||
            firstErr.message.includes('certificate') ||
            firstErr.message.includes('EPIPE')
          );
          if (isRetryable && isRunning && !isPaused) {
            // If Turnstile, ouo, proxy flagged, or connection failed on this account/IP, avoid retrying with the same account
            if (firstErr.message.toLowerCase().includes('ouo') ||
                firstErr.message.includes('Turnstile solver failed') ||
                firstErr.message.includes('resolve_fail') ||
                firstErr.message.includes('ERR_BLOCKED_BY_CLIENT') ||
                firstErr.message.includes('Failed to resolve valid external destination URL from ouo') ||
                firstErr.message.includes('got "https://ouo.io/') ||
                firstErr.message.includes('got "https://ouo.press/') ||
                firstErr.message.includes('ouo.io #form-captcha not found') ||
                firstErr.message.includes('ouo shortlink not found') ||
                firstErr.message.includes('ouo server rejected') ||
                firstErr.message.includes('GET LINK') ||
                firstErr.message.includes('rejected earning credit') ||
                firstErr.message.includes('without Earn') ||
                firstErr.message.includes('because proxy') ||
                firstErr.message.includes('not unique') ||
                firstErr.message.includes('Failed to resolve Blog 2 redirect location') ||
                firstErr.message.includes('Failed to extract Blog 1 URL') ||
                firstErr.message.includes('Themezon') ||
                firstErr.message.includes('Bad Request.') ||
                firstErr.message.includes('Unexpected Status 502') ||
                firstErr.message.includes('proxy_error') ||
                firstErr.message.includes('flagged proxy/hosting ASNs')) {
              let badAccountId = expandContext.proxyDetails ? expandContext.proxyDetails.accountId : null;
              if (!badAccountId) {
                const accMatch = firstErr.message.match(/Account #(\d+)/i);
                if (accMatch) badAccountId = parseInt(accMatch[1], 10);
              }
              if (!badAccountId) {
                const fallbackAcc = bdPool.selectAccount(slotId);
                if (fallbackAcc) badAccountId = fallbackAcc.id;
              }
              if (badAccountId && !failedAccountIds.includes(badAccountId)) {
                failedAccountIds.push(badAccountId);
                logWarning(`[Slot #${slotId}] Attempt failed on Account #${badAccountId}. Rotating to fresh account for retry...`);
              }
            }
            const isProxyIssue = firstErr.message && (
              firstErr.message.includes('rejected earning credit') ||
              firstErr.message.includes('without Earn') ||
              firstErr.message.includes('because proxy') ||
              firstErr.message.includes('not unique') ||
              firstErr.message.includes('flagged proxy/hosting ASNs') ||
              firstErr.message.includes('Failed to resolve Blog 2 redirect location') ||
              firstErr.message.includes('Failed to extract Blog 1 URL') ||
              firstErr.message.includes('Themezon') ||
              firstErr.message.includes('Bad Request.') ||
              firstErr.message.includes('Destination host did not contain #go-link form') ||
              firstErr.message.includes('Unexpected Status 502') ||
              firstErr.message.includes('redirected to homepage') ||
              firstErr.message.includes('Turnstile solver failed') ||
              firstErr.message.includes('Cloudflare challenge') ||
              firstErr.message.includes('proxy_error') ||
              firstErr.message.includes('peer_err') ||
              firstErr.message.includes('EPROTO') ||
              firstErr.message.includes('wrong version number') ||
              firstErr.message.includes('SSL routines') ||
              firstErr.message.includes('tlsv1 alert') ||
              firstErr.message.includes('ECONNRESET') ||
              firstErr.message.includes('socket hang up') ||
              firstErr.message.includes('Client network socket disconnected')
            );
            const retryPauseSec = isProxyIssue ? 1.5 : 5;
            logWarning(`[Slot #${slotId}] Attempt failed on ${currentLink} (${firstErr.message}). Retrying once with fresh session in ${retryPauseSec}s...`);
            await slotSleep(slotId, Math.round(retryPauseSec * 1000));

            // For Browser API links, stay on Scraping Browser with rotated account
            let retryEngine = initialEngine;
            let retryEngineMode = slotEngineMode;
            let retryModeArg = slotEngineMode;

            if (isBrowserApi) {
              retryEngine = 'Browser API';
              retryEngineMode = 'scraping_browser';
              retryModeArg = 'scraping_browser';
            }

            releaseCountryForSlot(slotId);
            targetCountry = allocateCountryForSlot(slotId, currentLink);

            expandContext = {
              proxyDetails: {
                country: targetCountry || 'ANY',
                countryCode: targetCountry || 'ANY',
                mode: retryEngineMode,
                engine: retryEngine,
                engineKey: effectiveEngine,
                engineLabel: engineInfo.shortLabel,
                engineIcon: engineInfo.icon,
                ip: retryEngine === 'Browser API' ? 'ScrapingBrowser' : 'Pending...'
              }
            };
            expandOutput = await attemptExpand(targetCountry, retryModeArg);
          } else {
            throw firstErr;
          }
        }
      }

      let finalUrl = '';
      if (expandOutput && typeof expandOutput === 'object') {
        finalUrl = expandOutput.destinationUrl || expandOutput.url || '';
        if (expandOutput.proxyDetails) {
          expandContext.proxyDetails = {
            ...expandContext.proxyDetails,
            ...expandOutput.proxyDetails
          };
        }
      } else if (typeof expandOutput === 'string') {
        finalUrl = expandOutput;
      }

      if (typeof finalUrl === 'string' && finalUrl.trim().length > 0) {
        const trimmed = finalUrl.trim();
        // Reject browser error pages, blank pages, and data URIs as false successes
        if (trimmed.startsWith('chrome-error://') || trimmed.startsWith('chrome://') ||
            trimmed.includes('about:blank') || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
          throw new Error(`Browser returned invalid page instead of destination: ${trimmed.substring(0, 80)}`);
        }
        // Must be a valid HTTP or HTTPS URL
        if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
          throw new Error(`Invalid non-HTTP destination URL: ${trimmed.substring(0, 80)}`);
        }
        // Reject if still on the shortener domain (e.g. ouo.io, ouo.press, gplinks, droplink, shrinkme)
        try {
          const u = new URL(trimmed);
          const linkDomain = getLinkDomain(link);
          const destDomain = u.hostname.toLowerCase();
          if (destDomain === linkDomain ||
              destDomain.includes('ouo.io') || destDomain.includes('ouo.press') ||
              destDomain.includes('shrinkme.click') || destDomain.includes('shrinkme.io') ||
              destDomain.includes('gplinks.co') || destDomain.includes('droplink.co') ||
              destDomain.includes('challenges.cloudflare.com') ||
              destDomain.includes('challenge-platform') ||
              destDomain.includes('cf-browser-verification')) {
            throw new Error(`Returned URL is invalid or still on gateway/challenge domain (${destDomain}): ${trimmed}`);
          }
        } catch (urlErr) {
          if (urlErr.message.includes('Returned URL is invalid or still on gateway')) {
            throw urlErr;
          }
        }
        isSuccess = true;
        finalResult = trimmed;
      } else {
        throw new Error('Link expansion returned an empty response');
      }
    } catch (err) {
      isSuccess = false;
      finalResult = err && err.message ? err.message.replace(/^Error:\s*/, '') : String(err);
    } finally {
      activeResolvingCount = Math.max(0, activeResolvingCount - 1);
      releaseCountryForSlot(slotId);
    }

    durationMs = Date.now() - clickStartTime;

    // Track network bandwidth in moving-average controller
    if (expandContext.proxyDetails?.bandwidthKB) {
      bandwidthController.recordTransfer(expandContext.proxyDetails.bandwidthKB * 1024);
    }

    const proxyInfo = expandContext.proxyDetails || {};
    const countryCode = (proxyInfo.countryCode || proxyInfo.country || 'UNKNOWN').toUpperCase();
    if (countryCode && countryCode !== 'UNKNOWN' && countryCode !== 'ANY') {
      stats.countryStats[countryCode] = (stats.countryStats[countryCode] || 0) + 1;
    }

    const isBrowserClick =
      proxyInfo.mode === 'scraping_browser' ||
      proxyInfo.engine === 'Browser API' ||
      slotEngineMode === 'scraping_browser' ||
      isBrowserApi;
    const logModeTag = isBrowserClick ? '☁️ Cloud API' : `${engineInfo.icon} ${engineInfo.shortLabel}`;

    // Atomically update counters and metrics
    stats.totalAttempts += 1;
    stats.durations.push(durationMs);
    if (stats.durations.length > 50) stats.durations.shift();

    // Log result to earnings.log via async buffered queue
    const logEntry = {
      timestamp: new Date().toISOString(),
      link: currentLink,
      result: finalResult,
      success: isSuccess,
      duration_ms: durationMs,
      slot_id: slotId,
      mode: isBrowserClick ? 'browser_api' : 'proxy',
      engine: effectiveEngine,
      engine_label: engineInfo.shortLabel,
      account: proxyInfo.accountName || (proxyInfo.accountId ? `Account #${proxyInfo.accountId}` : null),
      ip: proxyInfo.ip || null,
      country: countryCode || null,
      bandwidth_kb: proxyInfo.bandwidthKB ?? proxyInfo.dataUsedKb ?? 0
    };
    logResult(logEntry);

    stats.lastClick = {
      attempt: stats.totalAttempts,
      slotId,
      success: isSuccess,
      link: currentLink,
      result: finalResult,
      country: countryCode,
      ip: proxyInfo.ip || (isBrowserClick ? 'ScrapingBrowser' : 'Unknown'),
      isp: proxyInfo.isp || (isBrowserClick ? 'Bright Data Scraping Browser' : 'Bright Data ISP'),
      mode: isBrowserClick ? 'Browser API' : 'Proxy',
      engine: effectiveEngine,
      engineLabel: engineInfo.shortLabel,
      engineIcon: engineInfo.icon,
      modeDescription: `${engineInfo.icon} ${engineInfo.name} (${isBrowserClick ? 'Cloud API' : 'Local Chrome'})`,
      account: proxyInfo.accountName || (proxyInfo.accountId ? `Account #${proxyInfo.accountId}` : null),
      bandwidthKB: proxyInfo.bandwidthKB ?? proxyInfo.dataUsedKb ?? 0,
      durationMs,
      timestamp: Date.now()
    };

    const nextDelaySec = isRunning ? getRandomDelaySeconds() : 0;

    if (isSuccess) {
      stats.successes += 1;
      if (expandContext.proxyDetails && expandContext.proxyDetails.accountId) {
        bdPool.markAccountHealthy(expandContext.proxyDetails.accountId);
      }
      logSuccess(`[Slot #${slotId}] [#${stats.totalAttempts}] [${logModeTag}] ${currentLink} -> ${colors.bold}${finalResult}${colors.reset} (${(durationMs / 1000).toFixed(1)}s)`);
      tgBot.sendClickSuccess({
        attempt: stats.totalAttempts,
        slotId,
        link: currentLink,
        destination: finalResult,
        durationMs,
        proxyInfo,
        account: proxyInfo.accountName || (proxyInfo.accountId ? `Account #${proxyInfo.accountId}` : null),
        cycle: item.cycle,
        linkIndex: item.linkIndex,
        totalLinks: item.totalLinks,
        nextDelaySec,
        mode: isBrowserApi ? 'browser_api' : 'proxy',
        slotMode: slotEngineMode,
        engine: effectiveEngine,
        engineInfo,
        modeTag
      });
    } else {
      stats.failures += 1;
      logFailure(`[Slot #${slotId}] [#${stats.totalAttempts}] [${logModeTag}] ${currentLink} failed: ${finalResult} (${(durationMs / 1000).toFixed(1)}s)`);
      tgBot.sendClickFailure({
        attempt: stats.totalAttempts,
        slotId,
        link: currentLink,
        error: finalResult,
        durationMs,
        proxyInfo,
        account: proxyInfo.accountName || (proxyInfo.accountId ? `Account #${proxyInfo.accountId}` : null),
        cycle: item.cycle,
        linkIndex: item.linkIndex,
        totalLinks: item.totalLinks,
        nextDelaySec,
        mode: isBrowserApi ? 'browser_api' : 'proxy',
        slotMode: slotEngineMode,
        engine: effectiveEngine,
        engineInfo,
        modeTag
      });

      // Stochastic anti-clumping delay to prevent fail-fast synchrony across slots
      if (isRunning) {
        const failJitterMs = Math.floor(Math.random() * 8000) + 4000;
        logWait(`[Slot #${slotId}] Anti-clumping desynchronization: waiting ${(failJitterMs / 1000).toFixed(1)}s...`);
        await slotSleep(slotId, failJitterMs);
      }
    }

    // Print stats summary every STATS_INTERVAL clicks & poll account balances
    if (stats.totalAttempts % STATS_INTERVAL === 0) {
      printStatsSummary(false);
      tgBot.sendStatsSummary();
      bdPool.checkAllAccountBalances().catch(() => {});
    }

    // Safe memory cleanup if no other slot is actively resolving
    killOrphanChromium(false);

    // Sleep delay for this specific slot
      if (isRunning && nextDelaySec > 0) {
        slot.state = 'SLEEPING';
        slot.delaySeconds = nextDelaySec;
        slot.delayStartedAt = Date.now();
        const minutes = (nextDelaySec / 60).toFixed(1);
        logWait(`[Slot #${slotId}] Sleeping ${colors.bold}${nextDelaySec}s${colors.reset} (${minutes}m) before next click...`);
        await slotSleep(slotId, nextDelaySec * 1000);
      }
    } catch (slotIterationErr) {
      logError(`[Slot #${slotId}] Unexpected slot iteration error: ${slotIterationErr.message || slotIterationErr}`);
      console.error(slotIterationErr);
      slot.state = 'ERROR';
      slot.link = '';
      releaseCountryForSlot(slotId);
      if (isRunning) {
        await slotSleep(slotId, 5000);
      }
    }
  }
}

/**
 * Main 24/7 worker orchestrator
 */
async function runWorker() {
  console.log(`${colors.cyan}${colors.bold}`);
  console.log('╔══════════════════════════════════════════════════════════╗');
  console.log('║    SHORTLINK AUTO-CLICKER 24/7 PARALLEL WORKER POOL      ║');
  console.log('╚══════════════════════════════════════════════════════════╝');
  console.log(`${colors.reset}`);
  logInfo(`Target Links File:  ${LINKS_FILE}`);
  logInfo(`Earnings Log:       ${EARNINGS_LOG}`);
  logInfo(`Parallel Slots:     ${CONCURRENCY} workers`);
  logInfo(`Random Delay Range: ${MIN_DELAY_SEC}s - ${MAX_DELAY_SEC}s`);

  // Initialize and check Bright Data account balances
  try {
    const balances = await bdPool.checkAllAccountBalances();
    const balanceSummary = balances.map(b => `${b.name}: ${b.balance !== null ? '$' + b.balance.toFixed(2) : 'Active'}`).join(' | ');
    logInfo(`Bright Data Pool: ${balances.length} accounts loaded (${balanceSummary})`);
  } catch (_) {}

  logInfo('Starting worker pool. Press Ctrl+C to stop gracefully.\n');

  // Connect tgBot to worker stats and controls
  tgBot.setStats(stats);
  tgBot.setWorkerControls({
    interruptSleep,
    pause: () => {
      isPaused = true;
      stats.currentStatus.state = 'PAUSED';
      stats.slots.forEach(s => s.state = 'PAUSED');
    },
    resume: () => {
      isPaused = false;
      stats.currentStatus.state = 'ACTIVE';
      stats.slots.forEach(s => s.state = 'IDLE');
      interruptSleep();
    },
    onModeChanged: (newMode) => {
      logInfo(`[Worker] 🌐 Global Browser Mode changed to: ${newMode}`);
      stats.slots.forEach(s => {
        if (s.state === 'SLEEPING' || s.state === 'IDLE') {
          s.mode = (newMode === 'scraping_browser') ? 'scraping_browser' : 'local';
          if (newMode === 'local') {
            s.engine = 'bright_isp';
            s.engineLabel = 'Bright ISP';
            s.engineIcon = '⚡';
          } else if (newMode === 'scraping_browser') {
            s.engine = 'scraping_browser';
            s.engineLabel = 'Browser API';
            s.engineIcon = '☁️';
          } else if (newMode === 'dual') {
            const isCloud = (s.id % 2 === 1);
            s.engine = isCloud ? 'scraping_browser' : 'bright_isp';
            s.engineLabel = isCloud ? 'Browser API' : 'Bright ISP';
            s.engineIcon = isCloud ? '☁️' : '⚡';
          }
        }
      });
      interruptSleep();
    },
    onRoutingChanged: (provKey, engId) => {
      logInfo(`[Worker] 🔀 Provider "${provKey}" routing changed to: ${engId}`);
      stats.slots.forEach(s => {
        if (s.link && providerManager.getProviderKey(s.link) === provKey) {
          const eng = providerManager.getEngineInfo(engId);
          s.engine = engId;
          s.engineLabel = eng.shortLabel;
          s.engineIcon = eng.icon;
        }
      });
      interruptSleep();
    }
  });

  // Start Telegram bot with inline keyboards
  tgBot.startPolling().catch(err => {
    logWarning(`Telegram bot failed to start: ${err.message}`);
  });

  const availableCountries = (process.env.BRIGHT_DATA_COUNTRIES || 'all')
    .split(',')
    .map(c => c.trim().toUpperCase())
    .filter(Boolean);

  tgBot.sendStartupNotification({
    concurrency: CONCURRENCY,
    countries: availableCountries,
    browserMode: process.env.BROWSER_MODE || 'scraping_browser',
    minDelay: MIN_DELAY_SEC,
    maxDelay: MAX_DELAY_SEC
  });

  // Launch all concurrent worker slots with randomized staggered start times (with jitter)
  const slotPromises = [];
  for (let slotId = 1; slotId <= CONCURRENCY; slotId++) {
    const baseOffset = (slotId - 1) * 6000;
    const jitter = slotId === 1 ? 0 : Math.floor(Math.random() * 7000) + 1500;
    const staggerDelay = baseOffset + jitter;

    slotPromises.push((async () => {
      if (staggerDelay > 0) {
        logInfo(`[Slot #${slotId}] Staggering start by ${(staggerDelay / 1000).toFixed(1)}s (jittered)...`);
        await slotSleep(slotId, staggerDelay);
      }
      while (isRunning) {
        try {
          await runSlot(slotId);
        } catch (slotFatal) {
          console.error(`${getTimestamp()} ${colors.red}[FATAL Slot #${slotId} ERROR]${colors.reset}`, slotFatal);
          if (isRunning) {
            logWarning(`[Slot #${slotId}] Auto-recovering slot in 5s...`);
            await new Promise(r => setTimeout(r, 5000));
          }
        }
      }
    })());
  }

  await Promise.all(slotPromises);
}

// Start worker execution
runWorker().catch((err) => {
  console.error(`${getTimestamp()} ${colors.red}[FATAL RUNNER ERROR]${colors.reset}`, err);
});
