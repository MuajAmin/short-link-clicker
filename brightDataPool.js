/**
 * Bright Data Multi-Account Pool & Load Balancer (Self-Healing & Auto-Failover)
 *
 * Distributes concurrent worker slots across multiple Bright Data accounts
 * to avoid per-account concurrency throttles, rate limits, and connection caps.
 *
 * Features:
 * - Dynamic health tracking & automatic failover for dead/exhausted/suspended accounts
 * - 15-minute temporary cooldown on auth/proxy failure with auto-recovery probation
 * - Balance checking via Bright Data Admin API
 * - Support for 4+ accounts in parallel
 */

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

// .env file path for persistence
const ENV_FILE = path.join(__dirname, '.env');

// Cooldown period for unhealthy accounts (default: 15 minutes)
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;

// Internal health registry: accountId -> { isHealthy, failedAt, cooldownMs, failReason, consecutiveFails, balance }
const accountHealth = new Map();

// In-memory proxy validation cache (90-second TTL to avoid re-querying lumtest.com on every click)
const proxyValidationCache = new Map();
const VALIDATION_CACHE_TTL_MS = 90 * 1000;

// Registry for accounts whose ISP proxies returned flagged ASNs (e.g. Liberty Global, WS Telecom)
// Cooldown of 30 minutes prevents repeatedly firing 2-cent validation requests to lumtest.com
const flaggedAsnAccountCooldown = new Map();
const FLAGGED_ASN_COOLDOWN_MS = 30 * 60 * 1000;

/**
 * Parses and returns all configured Bright Data accounts from environment.
 * Auto-discovers accounts by scanning env vars for BRD_BROWSER_USERNAME patterns.
 * Supports unlimited accounts (Account 1 = primary, Account 2+ = suffixed with _N).
 */
function getAccounts() {
  const accounts = [];
  const defaultSbrHost = process.env.BRD_BROWSER_HOST || 'brd.superproxy.io';
  const defaultSbrPort = process.env.BRD_BROWSER_PORT || 9222;
  const defaultProxyHost = process.env.BRIGHT_DATA_PROXY_HOST || 'brd.superproxy.io';
  const defaultProxyPort = process.env.BRIGHT_DATA_PROXY_PORT || 22225;

  // Account 1 (Primary / default) — no suffix
  const user1 = process.env.BRD_BROWSER_USERNAME;
  const pass1 = process.env.BRD_BROWSER_PASSWORD;
  if (user1 && pass1) {
    accounts.push({
      id: 1,
      name: process.env.BRD_ACCOUNT_NAME_1 || 'Account 1 (Primary)',
      apiToken: process.env.BRD_API_TOKEN_1 || '',
      sbr: { host: defaultSbrHost, port: defaultSbrPort, user: user1, pass: pass1 },
      proxy: { host: defaultProxyHost, port: defaultProxyPort, user: process.env.BRIGHT_DATA_PROXY_USERNAME || '', pass: process.env.BRIGHT_DATA_PROXY_PASSWORD || '' }
    });
  }

  // Auto-discover Account 2, 3, 4, 5, 6... (suffixed with _N)
  const disabledAccountIds = (process.env.DISABLED_ACCOUNT_IDS || '')
    .split(',')
    .map(s => parseInt(s.trim(), 10))
    .filter(n => !isNaN(n));

  for (let n = 2; n <= 99; n++) {
    if (disabledAccountIds.includes(n)) continue;
    const userKey = `BRD_BROWSER_USERNAME_${n}`;
    const passKey = `BRD_BROWSER_PASSWORD_${n}`;
    const user = process.env[userKey];
    const pass = process.env[passKey];
    if (!user || !pass) continue;

    accounts.push({
      id: n,
      name: process.env[`BRD_ACCOUNT_NAME_${n}`] || `Account ${n}`,
      apiToken: process.env[`BRD_API_TOKEN_${n}`] || '',
      sbr: { host: defaultSbrHost, port: defaultSbrPort, user, pass },
      proxy: {
        host: defaultProxyHost,
        port: defaultProxyPort,
        user: process.env[`BRIGHT_DATA_PROXY_USERNAME_${n}`] || '',
        pass: process.env[`BRIGHT_DATA_PROXY_PASSWORD_${n}`] || ''
      }
    });
  }

  return accounts;
}

/**
 * Returns the next available account ID (finds first gap or max+1)
 */
function getNextAccountId() {
  const usedIds = new Set();
  if (process.env.BRD_BROWSER_USERNAME && process.env.BRD_BROWSER_PASSWORD) {
    usedIds.add(1);
  }
  for (let n = 2; n <= 99; n++) {
    if (process.env[`BRD_BROWSER_USERNAME_${n}`] && process.env[`BRD_BROWSER_PASSWORD_${n}`]) {
      usedIds.add(n);
    }
  }
  if (usedIds.size === 0) return 1;
  for (let i = 1; i <= 99; i++) {
    if (!usedIds.has(i)) return i;
  }
  return usedIds.size + 1;
}

// ──────────────────────────────────────
// .env File Persistence Helpers
// ──────────────────────────────────────

/**
 * Updates or adds an env var in the .env file
 */
function setEnvVar(key, value) {
  try {
    if (!fs.existsSync(ENV_FILE)) return;
    let content = fs.readFileSync(ENV_FILE, 'utf8');
    const regex = new RegExp(`^${key}=.*$`, 'm');
    if (regex.test(content)) {
      content = content.replace(regex, `${key}=${value}`);
    } else {
      content += `\n${key}=${value}`;
    }
    fs.writeFileSync(ENV_FILE, content, 'utf8');
    process.env[key] = value;
  } catch (e) {
    console.error(`[bdPool] Failed to set env ${key}:`, e.message);
  }
}

/**
 * Removes an env var from the .env file
 */
function removeEnvVar(key) {
  try {
    if (!fs.existsSync(ENV_FILE)) return;
    let content = fs.readFileSync(ENV_FILE, 'utf8');
    // Remove the line and any comment line directly above it
    content = content.replace(new RegExp(`^#[^\n]*${key}[^\n]*\n`, 'm'), '');
    content = content.replace(new RegExp(`^${key}=.*\n?`, 'm'), '');
    fs.writeFileSync(ENV_FILE, content, 'utf8');
    delete process.env[key];
  } catch (e) {
    console.error(`[bdPool] Failed to remove env ${key}:`, e.message);
  }
}

// ──────────────────────────────────────
// Dynamic Account Management (Add / Remove / Edit)
// ──────────────────────────────────────

/**
 * Adds a new Bright Data account dynamically.
 * Persists to .env and process.env so it's available immediately and survives restart.
 *
 * @param {object} data
 * @param {string} data.name - Friendly account name
 * @param {string} data.sbrUser - Scraping Browser username (required)
 * @param {string} data.sbrPass - Scraping Browser password (required)
 * @param {string} [data.proxyUser] - ISP Proxy username
 * @param {string} [data.proxyPass] - ISP Proxy password
 * @param {string} [data.apiToken] - Admin API token for balance checking
 * @returns {{ success: boolean, id: number, message: string }}
 */
function addAccount(data) {
  if (!data.sbrUser || !data.sbrPass) {
    return { success: false, id: 0, message: 'SBR Username and Password are required!' };
  }

  const id = getNextAccountId();
  const suffix = id === 1 ? '' : `_${id}`;

  // If this ID was previously marked disabled in DISABLED_ACCOUNT_IDS, un-disable it
  const currentDisabled = (process.env.DISABLED_ACCOUNT_IDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (currentDisabled.includes(String(id))) {
    const updated = currentDisabled.filter(s => s !== String(id)).join(',');
    if (updated) {
      setEnvVar('DISABLED_ACCOUNT_IDS', updated);
    } else {
      removeEnvVar('DISABLED_ACCOUNT_IDS');
    }
  }

  // Set SBR credentials (required)
  setEnvVar(`BRD_BROWSER_USERNAME${suffix}`, data.sbrUser);
  setEnvVar(`BRD_BROWSER_PASSWORD${suffix}`, data.sbrPass);

  // Set account name
  if (data.name) {
    setEnvVar(`BRD_ACCOUNT_NAME_${id}`, data.name);
  }

  // Set ISP Proxy credentials (optional)
  if (data.proxyUser) {
    setEnvVar(`BRIGHT_DATA_PROXY_USERNAME${suffix}`, data.proxyUser);
  }
  if (data.proxyPass) {
    setEnvVar(`BRIGHT_DATA_PROXY_PASSWORD${suffix}`, data.proxyPass);
  }

  // Set API token (optional)
  if (data.apiToken) {
    setEnvVar(`BRD_API_TOKEN_${id}`, data.apiToken);
  }

  console.log(`[bdPool] ➕ Account #${id} (${data.name || 'Unnamed'}) added successfully.`);
  return { success: true, id, message: `Account #${id} (${data.name || 'Unnamed'}) added successfully!` };
}

/**
 * Removes a Bright Data account by ID.
 * Clears from process.env and deletes from .env file.
 *
 * @param {number} accountId
 * @returns {{ success: boolean, message: string }}
 */
function removeAccount(accountId) {
  const id = Number(accountId);
  if (!id || id < 1) {
    return { success: false, message: 'Invalid account ID!' };
  }

  // Safety guard: Primary account cannot be deleted
  if (id === 1) {
    return { success: false, message: 'Primary Account (#1) cannot be deleted!' };
  }

  // Safety guard: check the account exists
  const accounts = getAccounts();
  const target = accounts.find(a => a.id === id);
  if (!target) {
    return { success: false, message: `Account #${id} not found!` };
  }

  const suffix = id === 1 ? '' : `_${id}`;

  // Remove all env vars for this account
  removeEnvVar(`BRD_BROWSER_USERNAME${suffix}`);
  removeEnvVar(`BRD_BROWSER_PASSWORD${suffix}`);
  removeEnvVar(`BRIGHT_DATA_PROXY_USERNAME${suffix}`);
  removeEnvVar(`BRIGHT_DATA_PROXY_PASSWORD${suffix}`);
  removeEnvVar(`BRD_API_TOKEN_${id}`);
  removeEnvVar(`BRD_ACCOUNT_NAME_${id}`);

  // Clear health data for this account
  accountHealth.delete(id);

  // If this ID was in DISABLED_ACCOUNT_IDS, remove it
  const currentDisabled = (process.env.DISABLED_ACCOUNT_IDS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (currentDisabled.includes(String(id))) {
    const updated = currentDisabled.filter(s => s !== String(id)).join(',');
    if (updated) {
      setEnvVar('DISABLED_ACCOUNT_IDS', updated);
    } else {
      removeEnvVar('DISABLED_ACCOUNT_IDS');
    }
  }

  console.log(`[bdPool] 🗑️ Account #${id} (${target.name}) removed successfully.`);
  return { success: true, message: `Account #${id} (${target.name}) removed successfully!` };
}

/**
 * Edits an existing Bright Data account's credentials.
 *
 * @param {number} accountId
 * @param {object} updates - Fields to update (sbrUser, sbrPass, proxyUser, proxyPass, apiToken, name)
 * @returns {{ success: boolean, message: string }}
 */
function editAccount(accountId, updates) {
  const id = Number(accountId);
  if (!id || id < 1) {
    return { success: false, message: 'Invalid account ID!' };
  }

  const accounts = getAccounts();
  const target = accounts.find(a => a.id === id);
  if (!target) {
    return { success: false, message: `Account #${id} not found!` };
  }

  const suffix = id === 1 ? '' : `_${id}`;
  const updated = [];

  if (updates.sbrUser) {
    setEnvVar(`BRD_BROWSER_USERNAME${suffix}`, updates.sbrUser);
    updated.push('SBR Username');
  }
  if (updates.sbrPass) {
    setEnvVar(`BRD_BROWSER_PASSWORD${suffix}`, updates.sbrPass);
    updated.push('SBR Password');
  }
  if (updates.proxyUser) {
    setEnvVar(`BRIGHT_DATA_PROXY_USERNAME${suffix}`, updates.proxyUser);
    updated.push('Proxy Username');
  }
  if (updates.proxyPass) {
    setEnvVar(`BRIGHT_DATA_PROXY_PASSWORD${suffix}`, updates.proxyPass);
    updated.push('Proxy Password');
  }
  if (updates.apiToken) {
    setEnvVar(`BRD_API_TOKEN_${id}`, updates.apiToken);
    updated.push('API Token');
  }
  if (updates.name) {
    setEnvVar(`BRD_ACCOUNT_NAME_${id}`, updates.name);
    updated.push('Name');
  }

  if (updated.length === 0) {
    return { success: false, message: 'Nothing was updated!' };
  }

  console.log(`[bdPool] ✏️ Account #${id} updated: ${updated.join(', ')}`);
  return { success: true, message: `Account #${id} updated: ${updated.join(', ')}` };
}

/**
 * Marks an account as unhealthy/failed and places it in cooldown
 * @param {number|string} accountId
 * @param {string} reason
 * @param {number} [cooldownMs=DEFAULT_COOLDOWN_MS]
 */
function markAccountFailed(accountId, reason, cooldownMs = DEFAULT_COOLDOWN_MS) {
  const id = Number(accountId);
  if (!id) return;

  const existing = accountHealth.get(id) || {};
  const count = (Number(existing.consecutiveFails) || 0) + 1;
  const isHardFailure = String(reason).includes('403') || String(reason).includes('suspended');
  const baseCooldown = isHardFailure ? (24 * 60 * 60 * 1000) : ((typeof cooldownMs === 'number' && cooldownMs > 0) ? cooldownMs : DEFAULT_COOLDOWN_MS);
  const cooldown = isHardFailure ? baseCooldown : baseCooldown * Math.min(count, 4);

  accountHealth.set(id, {
    isHealthy: false,
    failedAt: Date.now(),
    cooldownMs: cooldown,
    failReason: String(reason).slice(0, 150),
    consecutiveFails: count,
    balance: existing.balance
  });

  // Invalidate cached validation on account failure
  proxyValidationCache.delete(`acc_${id}`);

  const minutes = Math.round(cooldown / 60000);
  console.warn(`[bdPool] ⚠️ Account #${id} marked UNHEALTHY (${reason}). Failover active for ${minutes}m.`);
}

/**
 * Marks an account as healthy / restored
 * @param {number|string} accountId
 */
function markAccountHealthy(accountId) {
  const id = Number(accountId);
  if (!id) return;

  const existing = accountHealth.get(id);
  if (existing && !existing.isHealthy) {
    console.log(`[bdPool] ✅ Account #${id} restored to HEALTHY status.`);
  }

  accountHealth.set(id, {
    isHealthy: true,
    failedAt: 0,
    cooldownMs: 0,
    failReason: '',
    consecutiveFails: 0,
    balance: existing ? existing.balance : undefined
  });
}

/**
 * Checks whether an account is currently considered healthy
 * @param {object} account
 * @returns {boolean}
 */
function isAccountHealthy(account) {
  const health = accountHealth.get(account.id);
  if (!health) return true;
  if (health.isHealthy === false) {
    // Auto-recovery probation: if cooldown expired, give it another chance
    if (Date.now() - health.failedAt > (health.cooldownMs || DEFAULT_COOLDOWN_MS)) {
      return true;
    }
    return false;
  }
  return true;
}

/**
 * Returns all active healthy accounts, optionally excluding specific IDs
 * @param {number[]} [excludeIds=[]]
 * @returns {object[]}
 */
function getActiveHealthyAccounts(excludeIds = []) {
  const accounts = getAccounts();
  if (accounts.length === 0) return [];

  const normalizedExcludes = (Array.isArray(excludeIds) ? excludeIds : [excludeIds])
    .map(Number)
    .filter(Boolean);

  // Filter accounts that are healthy and not excluded
  let candidates = accounts.filter(acc => !normalizedExcludes.includes(acc.id) && isAccountHealthy(acc));
  if (candidates.length > 0) return candidates;

  // Fallback 1: Any account not excluded (even if in cooldown)
  let nonExcluded = accounts.filter(acc => !normalizedExcludes.includes(acc.id));
  if (nonExcluded.length > 0) {
    console.warn(`[bdPool] Notice: All candidate accounts were in cooldown. Using available non-excluded account.`);
    return nonExcluded;
  }

  // Fallback 2: All accounts (safety net to prevent complete deadlock)
  return accounts;
}

/**
 * Selects an account based on slotId or round-robin among HEALTHY accounts
 * @param {number|string} [slotId]
 * @param {number[]} [excludeAccountIds=[]]
 * @returns {object|null}
 */
function selectAccount(slotId = null, excludeAccountIds = []) {
  const accounts = getActiveHealthyAccounts(excludeAccountIds);
  if (accounts.length === 0) {
    return null;
  }
  if (typeof slotId === 'number' && slotId > 0) {
    const index = (slotId - 1) % accounts.length;
    return accounts[index];
  }
  return accounts[Math.floor(Math.random() * accounts.length)];
}

/**
 * Generates Scraping Browser WebSocket configuration for the chosen account & country
 * Automatically fails over to a healthy account if specified accounts are excluded.
 * @param {string} [targetCountry=null]
 * @param {number|string} [slotId=null]
 * @param {number[]} [excludeAccountIds=[]]
 */
function getScrapingBrowserConfig(targetCountry = null, slotId = null, excludeAccountIds = []) {
  const acc = selectAccount(slotId, excludeAccountIds);
  if (!acc || !acc.sbr.user || !acc.sbr.pass) return null;

  const sessionId = `s${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
  const countriesRaw = process.env.BRD_BROWSER_COUNTRIES || process.env.BRIGHT_DATA_COUNTRIES || '';
  const countries = countriesRaw.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
  let countryTag = '';
  let pickedCountry = targetCountry ? targetCountry.toLowerCase() : '';

  if (!pickedCountry && countries.length > 0) {
    pickedCountry = countries[Math.floor(Math.random() * countries.length)];
  }
  if (pickedCountry) {
    countryTag = `-country-${pickedCountry}`;
  }

  let username = acc.sbr.user;
  if (countryTag && !username.includes('-country-')) {
    username += countryTag;
  }
  if (!username.includes('-session-')) {
    username += `-session-${sessionId}`;
  }

  const encodedUser = encodeURIComponent(username);
  const encodedPass = encodeURIComponent(acc.sbr.pass);
  const wsEndpoint = `wss://${encodedUser}:${encodedPass}@${acc.sbr.host}:${acc.sbr.port}`;

  return {
    wsEndpoint,
    country: pickedCountry ? pickedCountry.toUpperCase() : 'ANY',
    sessionId,
    accountId: acc.id,
    accountName: acc.name,
    source: `${acc.name} Scraping Browser (${pickedCountry ? pickedCountry.toUpperCase() : 'Global'})`
  };
}

/**
 * Checks whether an account's ISP proxy supports the requested country
 * (e.g. Account 4's zone-isp is dedicated Brazil IP pool and does not support other countries)
 */
function isProxyCountrySupported(account, targetCountry) {
  if (!account || !targetCountry) return true;
  const requested = targetCountry.toLowerCase();

  // Check if account has explicit allowed countries defined in environment
  const envAllowed = process.env[`BRIGHT_DATA_PROXY_COUNTRIES_${account.id}`] ||
    (account.id === 1 ? process.env.BRIGHT_DATA_PROXY_COUNTRIES : null);
  if (envAllowed) {
    const allowedList = envAllowed.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
    return allowedList.includes(requested);
  }

  // Built-in rule: Account 4's zone-isp is dedicated Brazil IP pool
  if (account.id === 4 || (account.proxy && account.proxy.user && account.proxy.user.includes('358d4928-zone-isp'))) {
    return requested === 'br';
  }

  return true;
}

/**
 * Generates Bright Data ISP Proxy configuration for the chosen account & country.
 * Automatically selects country-compatible accounts to prevent HTTP 400 (client_10062) errors.
 * Automatically fails over to a healthy account if specified accounts are excluded.
 * @param {string} [targetCountry=null]
 * @param {number|string} [slotId=null]
 * @param {number[]} [excludeAccountIds=[]]
 */
function getProxyConfig(targetCountry = null, slotId = null, excludeAccountIds = []) {
  const normalizedExcludes = (Array.isArray(excludeAccountIds) ? excludeAccountIds : [excludeAccountIds])
    .map(Number)
    .filter(Boolean);

  let candidates = getActiveHealthyAccounts(normalizedExcludes);

  // If a targetCountry is requested, prefer accounts whose ISP zone supports that country
  let pickedCountry = targetCountry ? targetCountry.toLowerCase() : '';
  if (pickedCountry) {
    const compatible = candidates.filter(acc => isProxyCountrySupported(acc, pickedCountry));
    if (compatible.length > 0) {
      candidates = compatible;
    }
  }

  if (candidates.length === 0) return null;

  let acc = null;
  if (typeof slotId === 'number' && slotId > 0) {
    const index = (slotId - 1) % candidates.length;
    acc = candidates[index];
  } else {
    acc = candidates[Math.floor(Math.random() * candidates.length)];
  }

  if (!acc || !acc.proxy.user || !acc.proxy.pass) return null;

  const sessionId = `s${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
  const countriesRaw = process.env.BRIGHT_DATA_COUNTRIES || '';
  const countries = countriesRaw.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);

  if (!pickedCountry && countries.length > 0) {
    // If account has country limitation (like Account 4 = BR only), pick compatible country
    const supportedList = countries.filter(c => isProxyCountrySupported(acc, c));
    if (supportedList.length > 0) {
      pickedCountry = supportedList[Math.floor(Math.random() * supportedList.length)];
    } else if (isProxyCountrySupported(acc, 'br')) {
      pickedCountry = 'br';
    }
  }

  let countryTag = '';
  // Only append countryTag if account supports it and it's not Account 4 default BR
  if (pickedCountry && isProxyCountrySupported(acc, pickedCountry)) {
    if (acc.id !== 4 || pickedCountry !== 'br') {
      countryTag = `-country-${pickedCountry}`;
    }
  }

  let usernameWithSession = acc.proxy.user;
  if (countryTag && !usernameWithSession.includes('-country-')) {
    usernameWithSession += countryTag;
  }
  if (!usernameWithSession.includes('-session-')) {
    usernameWithSession += `-session-${sessionId}`;
  }

  return {
    proxy: {
      host: acc.proxy.host,
      port: parseInt(acc.proxy.port, 10),
      username: usernameWithSession,
      password: acc.proxy.pass
    },
    source: `${acc.name} (${pickedCountry ? pickedCountry.toUpperCase() : 'ANY'})`,
    country: pickedCountry ? pickedCountry.toUpperCase() : 'ANY',
    sessionId,
    accountId: acc.id,
    accountName: acc.name
  };
}

/**
 * Queries Bright Data API to check account balance for a specific token
 * @param {string} token
 * @returns {Promise<{ balance: number, credit: number } | null>}
 */
function fetchBalance(token) {
  if (!token) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = https.request({
      host: 'api.brightdata.com',
      path: '/customer/balance',
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`
      },
      timeout: 8000
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolve(null);
          return;
        }
        try {
          const parsed = JSON.parse(data);
          resolve(parsed);
        } catch (_) {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

/**
 * Fetches active zones for a Bright Data account
 * @param {string} token
 * @returns {Promise<Array<{ name: string, type: string }> | null>}
 */
function fetchActiveZones(token) {
  if (!token) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = https.request({
      host: 'api.brightdata.com',
      path: '/zone/get_active_zones',
      method: 'GET',
      headers: { 'Authorization': `Bearer ${token}` },
      timeout: 8000
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode !== 200) { resolve(null); return; }
        try { resolve(JSON.parse(data)); } catch (_) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

/**
 * Fetches this month's cost for a specific zone
 * @param {string} token
 * @param {string} zoneName
 * @returns {Promise<{ cost: number, range: object } | null>}
 */
function fetchZoneCost(token, zoneName) {
  if (!token || !zoneName) return Promise.resolve(null);
  return new Promise((resolve) => {
    const req = https.request({
      host: 'api.brightdata.com',
      path: `/zone/cost?zone=${encodeURIComponent(zoneName)}`,
      method: 'GET',
      headers: { 'Authorization': `Bearer ${token}` },
      timeout: 8000
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode !== 200) { resolve(null); return; }
        try {
          const parsed = JSON.parse(data);
          const custKey = Object.keys(parsed)[0];
          if (custKey && parsed[custKey].back_m0) {
            resolve(parsed[custKey].back_m0);
          } else {
            resolve(null);
          }
        } catch (_) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.end();
  });
}

/**
 * Checks live balances for all accounts with configured Admin API tokens
 * Automatically marks accounts with zero balance as unhealthy.
 * @returns {Promise<Array<{ id: number, name: string, balance: number|null, isHealthy: boolean, failReason: string }>>}
 */
async function checkAllAccountBalances() {
  const accounts = getAccounts();
  const results = [];

  for (const acc of accounts) {
    let bal = null;
    let credit = null;
    let pendingCosts = null;
    let zoneCosts = [];
    if (acc.apiToken) {
      const data = await fetchBalance(acc.apiToken);
      if (data && typeof data.balance === 'number') {
        bal = data.balance;
        credit = typeof data.credit === 'number' ? data.credit : null;
        pendingCosts = typeof data.pending_costs === 'number' ? data.pending_costs : null;

        // Fetch per-zone costs
        try {
          const zones = await fetchActiveZones(acc.apiToken);
          if (Array.isArray(zones)) {
            for (const z of zones) {
              const costData = await fetchZoneCost(acc.apiToken, z.name);
              zoneCosts.push({
                zone: z.name,
                type: z.type,
                cost: costData && typeof costData.cost === 'number' ? costData.cost : 0
              });
            }
          }
        } catch (_) { /* ignore zone cost errors */ }

        const health = accountHealth.get(acc.id) || {};
        health.balance = bal;
        health.credit = credit;
        health.pendingCosts = pendingCosts;
        health.zoneCosts = zoneCosts;
        accountHealth.set(acc.id, health);

        // If balance is 0 or negative, automatically mark failed
        if (bal <= 0) {
          markAccountFailed(acc.id, `Zero balance ($${bal.toFixed(2)})`);
        }
      }
    }

    const currentHealth = accountHealth.get(acc.id);
    results.push({
      id: acc.id,
      name: acc.name,
      balance: bal,
      credit: credit,
      pendingCosts: pendingCosts,
      zoneCosts: zoneCosts,
      isHealthy: currentHealth ? (currentHealth.isHealthy !== false) : true,
      failReason: currentHealth ? currentHealth.failReason : ''
    });
  }

  return results;
}

/**
 * Returns formatted status of all accounts in the pool
 */
function getAccountHealthStatus() {
  const accounts = getAccounts();
  return accounts.map(acc => {
    const health = accountHealth.get(acc.id) || { isHealthy: true, consecutiveFails: 0, failReason: '' };
    const cooldownRemaining = health.failedAt
      ? Math.max(0, Math.round(((health.failedAt + (health.cooldownMs || DEFAULT_COOLDOWN_MS)) - Date.now()) / 60000))
      : 0;

    return {
      id: acc.id,
      name: acc.name,
      isHealthy: isAccountHealthy(acc),
      balance: health.balance !== undefined ? health.balance : null,
      credit: health.credit !== undefined ? health.credit : null,
      pendingCosts: health.pendingCosts !== undefined ? health.pendingCosts : null,
      zoneCosts: Array.isArray(health.zoneCosts) ? health.zoneCosts : [],
      consecutiveFails: health.consecutiveFails || 0,
      failReason: health.failReason || '',
      cooldownMinutesRemaining: cooldownRemaining
    };
  });
}

/**
 * Swaps credentials between Account 1 (Primary) and another account.
 * After swap, the target account becomes the new Primary (#1) and
 * the old Primary moves to the target's slot.
 * All env vars (SBR, Proxy, API Token, Name) are swapped in both
 * process.env and .env file for persistence.
 *
 * @param {number} targetAccountId - The account ID to promote to Primary
 * @returns {{ success: boolean, message: string }}
 */
function swapPrimary(targetAccountId) {
  const id = Number(targetAccountId);
  if (!id || id < 2) {
    return { success: false, message: 'Invalid target account! Must be Account #2 or higher.' };
  }

  const accounts = getAccounts();
  const primary = accounts.find(a => a.id === 1);
  const target = accounts.find(a => a.id === id);

  if (!primary) {
    return { success: false, message: 'Primary account (#1) not found!' };
  }
  if (!target) {
    return { success: false, message: `Account #${id} not found!` };
  }

  const suffix = `_${id}`;

  // Read current values for both accounts
  const swapPairs = [
    // SBR credentials (Account 1 = no suffix, Account N = _N suffix)
    ['BRD_BROWSER_USERNAME', `BRD_BROWSER_USERNAME${suffix}`],
    ['BRD_BROWSER_PASSWORD', `BRD_BROWSER_PASSWORD${suffix}`],
    // ISP Proxy credentials
    ['BRIGHT_DATA_PROXY_USERNAME', `BRIGHT_DATA_PROXY_USERNAME${suffix}`],
    ['BRIGHT_DATA_PROXY_PASSWORD', `BRIGHT_DATA_PROXY_PASSWORD${suffix}`],
  ];

  // API tokens and names use _1 and _N suffix format
  const swapPairsKeyed = [
    ['BRD_API_TOKEN_1', `BRD_API_TOKEN_${id}`],
    ['BRD_ACCOUNT_NAME_1', `BRD_ACCOUNT_NAME_${id}`],
  ];

  // Perform the swap for SBR/Proxy vars
  for (const [key1, keyN] of swapPairs) {
    const val1 = process.env[key1] || '';
    const valN = process.env[keyN] || '';
    if (val1 || valN) {
      setEnvVar(key1, valN);
      setEnvVar(keyN, val1);
    }
  }

  // Perform the swap for API token and name vars
  for (const [key1, keyN] of swapPairsKeyed) {
    const val1 = process.env[key1] || '';
    const valN = process.env[keyN] || '';
    if (val1 || valN) {
      setEnvVar(key1, valN);
      setEnvVar(keyN, val1);
    }
  }

  // Clear health data for both accounts (fresh start after swap)
  accountHealth.delete(1);
  accountHealth.delete(id);

  const oldPrimaryName = primary.name;
  const newPrimaryName = target.name;

  console.log(`[bdPool] 🔄 PRIMARY SWAP: ${newPrimaryName} (#${id}) → Primary (#1) | ${oldPrimaryName} → #${id}`);
  return {
    success: true,
    message: `Primary swapped! ${newPrimaryName} is now Primary (#1), ${oldPrimaryName} moved to #${id}.`
  };
}

/**
 * Resets all account health states and cooldowns
 */
function resetAllHealth() {
  accountHealth.clear();
  proxyValidationCache.clear();
  flaggedAsnAccountCooldown.clear();
  console.log('[bdPool] 🔄 All account health states, ASN cooldowns, and failover states have been reset.');
}

/**
 * Fast connectivity and health test for a proxy candidate (5s default timeout for residential routing)
 * Queries lumtest.com/myip.json via proxy
 * @param {object} proxy - { host, port, username, password }
 * @param {number} [timeoutMs=5000]
 * @returns {Promise<{ alive: boolean, data?: object, error?: string, latencyMs?: number, isSuspended?: boolean }>}
 */
function validateProxy(proxy, timeoutMs = 5000) {
  if (!proxy || !proxy.host || !proxy.port) {
    return Promise.resolve({ alive: false, error: 'Invalid proxy configuration' });
  }

  const startTime = Date.now();
  return new Promise((resolve) => {
    const auth = proxy.username && proxy.password
      ? 'Basic ' + Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')
      : null;

    const req = http.request({
      host: proxy.host,
      port: proxy.port,
      path: 'http://lumtest.com/myip.json',
      headers: Object.assign({ 'Host': 'lumtest.com' }, auth ? { 'Proxy-Authorization': auth } : {}),
      timeout: timeoutMs
    }, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        const latencyMs = Date.now() - startTime;
        if (res.statusCode < 400) {
          try {
            const parsed = JSON.parse(data);
            const asnum = parsed.asn ? parsed.asn.asnum : null;
            const orgName = parsed.asn ? (parsed.asn.org_name || '') : '';
            const ip = parsed.ip || '';
            const isFlaggedSubnet = ip.startsWith('178.171.') || ip.startsWith('31.204.') || ip.startsWith('158.46.') ||
              ip.startsWith('89.184.') || ip.startsWith('176.100.') || ip.startsWith('91.108.') ||
              ip.startsWith('80.255.') || ip.startsWith('176.117.') || ip.startsWith('66.17.') ||
              ip.startsWith('185.246.') || ip.startsWith('185.97.') || ip.startsWith('80.243.') ||
              ip.startsWith('85.28.') || ip.startsWith('95.214.');
            const FLAGGED_ORGS_REGEX = /ws telecom|liberty global|bite lietuva|uab bite|e-light|m247|leaseweb|ovh|scaleway|worldstream|serverius|fastly|akamai|telecom inc|digitalocean|linode|hetzner|vultr|choopa|datacamp|contabo|hostinger|upcloud|cogent|colocrossing|fdcservers|quadranet|frantech|psychz|hivelocity|ip-projects|claranet|iomart|telehouse/i;
            const FLAGGED_ASNS = new Set([
              6830,    // Liberty Global Europe Holding B.V. (flagged by AdLinkFly in ES/DE)
              199527,  // UAB Bite Lietuva
              209372,  // WS Telecom Inc
              213541,  // WS Telecom Inc
              9009,    // M247 Europe SRL
              16276,   // OVH SAS
              14061,   // DigitalOcean
              20473,   // Choopa / Vultr
              60068,   // Datacamp
              24940,   // Hetzner
              63949,   // Linode / Akamai
              51167,   // Contabo
              202053,  // E-Light
              13335,   // Cloudflare
              16509,   // Amazon AWS
              14618    // Amazon AWS
            ]);
            const isFlaggedAsn = isFlaggedSubnet || FLAGGED_ASNS.has(asnum) || FLAGGED_ORGS_REGEX.test(orgName);
            parsed.isFlaggedAsn = isFlaggedAsn;
            resolve({ alive: true, data: parsed, latencyMs, statusCode: res.statusCode, isFlaggedAsn });
          } catch (_) {
            resolve({ alive: true, data: null, latencyMs, statusCode: res.statusCode, isFlaggedAsn: false });
          }
        } else {
          const errMsg = res.headers['x-brd-err-msg'] || res.headers['x-brd-error'] || data.trim() || `HTTP ${res.statusCode}`;
          resolve({
            alive: false,
            error: errMsg,
            statusCode: res.statusCode,
            latencyMs,
            isSuspended: String(errMsg).toLowerCase().includes('suspended') || res.statusCode === 407
          });
        }
      });
    });

    req.on('error', (err) => resolve({ alive: false, error: err.message, latencyMs: Date.now() - startTime }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ alive: false, error: `Proxy pre-flight timed out after ${timeoutMs}ms`, latencyMs: timeoutMs });
    });
    req.end();
  });
}

/**
 * Pre-flight validates a proxy is responsive before assigning to an expansion session.
 * If candidate proxy is slow/dead/suspended, automatically marks account failed and fails over.
 * @param {string} [targetCountry=null]
 * @param {number|string} [slotId=null]
 * @param {number[]} [excludeAccountIds=[]]
 * @param {number} [maxAttempts=3]
 * @param {number} [timeoutMs=2500]
 * @param {boolean} [preferCleanAsn=false]
 * @returns {Promise<object|null>} Validated proxy config or null
 */
async function getValidatedProxyConfig(targetCountry = null, slotId = null, excludeAccountIds = [], maxAttempts = 3, timeoutMs = 2500, preferCleanAsn = false) {
  const currentExcludes = [...(Array.isArray(excludeAccountIds) ? excludeAccountIds : [excludeAccountIds])];
  const now = Date.now();

  // Fast screening: If clean ASN is required, filter out accounts whose ISP pool is already known to be on flagged ASNs
  if (preferCleanAsn) {
    for (const [accId, timestamp] of flaggedAsnAccountCooldown.entries()) {
      if (now - timestamp < FLAGGED_ASN_COOLDOWN_MS) {
        if (!currentExcludes.includes(accId)) {
          currentExcludes.push(accId);
        }
      } else {
        flaggedAsnAccountCooldown.delete(accId);
      }
    }

    // Check if any candidate accounts remain without flagged ASN cooldown
    const accounts = getAccounts();
    const available = accounts.filter(acc => !currentExcludes.includes(acc.id) && isAccountHealthy(acc));
    if (available.length === 0) {
      console.log(`[bdPool] ⚡ All candidate accounts currently in flagged ASN cooldown (30m). Skipping paid lumtest requests to preserve balance.`);
      return null;
    }
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const config = getProxyConfig(targetCountry, slotId, currentExcludes);
    if (!config || !config.proxy) {
      return null;
    }

    const cacheKey = config.accountId ? `acc_${config.accountId}` : `${config.proxy.host}:${config.proxy.port}`;
    const cached = proxyValidationCache.get(cacheKey);

    // If cached within TTL, use cache to save balance (avoids burning 2 cents per request)
    if (cached && (now - cached.timestamp) < VALIDATION_CACHE_TTL_MS) {
      if (preferCleanAsn && cached.isFlaggedAsn) {
        if (config.accountId) {
          flaggedAsnAccountCooldown.set(config.accountId, now);
          currentExcludes.push(config.accountId);
        }
        continue;
      }
      config.preflight = {
        validated: true,
        cached: true,
        data: cached.data,
        latencyMs: cached.latencyMs
      };
      return config;
    }

    const testResult = await validateProxy(config.proxy, timeoutMs);
    if (testResult.alive) {
      // Store in validation cache including ASN status
      proxyValidationCache.set(cacheKey, {
        timestamp: now,
        data: testResult.data,
        latencyMs: testResult.latencyMs,
        isFlaggedAsn: !!testResult.isFlaggedAsn
      });

      // If preferCleanAsn is true and IP is on known blocked proxy ASN
      if (preferCleanAsn && testResult.isFlaggedAsn) {
        console.log(`[bdPool] ⚠️ Account #${config.accountId} (${config.accountName}) ISP IP ${testResult.data?.ip} is on flagged proxy ASN (${testResult.data?.asn?.org_name || 'WS Telecom'}). Putting account on 30m ASN cooldown to stop paid requests.`);

        if (config.accountId) {
          flaggedAsnAccountCooldown.set(config.accountId, now);
          currentExcludes.push(config.accountId);
        }

        // Static ISP pools do not change IPs between retries within the same account.
        // Check if any other accounts exist before attempting again.
        const remaining = getAccounts().filter(acc => !currentExcludes.includes(acc.id) && isAccountHealthy(acc));
        if (remaining.length === 0) {
          console.warn(`[bdPool] ⚠️ No remaining accounts with clean ASN. Aborting click preflight without further paid requests.`);
          return null;
        }

        continue;
      }

      config.preflight = {
        validated: true,
        cached: false,
        data: testResult.data,
        latencyMs: testResult.latencyMs
      };
      return config;
    }

    // Invalidate stale cache on failure
    proxyValidationCache.delete(cacheKey);

    // Proxy failed pre-flight: check if hard error (407 / suspended) or soft latency timeout
    if (config.accountId) {
      const isHardError = testResult.isSuspended || testResult.statusCode === 407;
      if (isHardError) {
        console.warn(`[bdPool] ⚠️ Pre-flight hard failure for Account #${config.accountId} (${config.accountName}): ${testResult.error}. Locking account...`);
        markAccountFailed(config.accountId, `Pre-flight hard failure: ${testResult.error}`);
      } else {
        console.warn(`[bdPool] ⚠️ Pre-flight slow/unresponsive for Account #${config.accountId} (${config.accountName}) [attempt ${attempt}/${maxAttempts}]: ${testResult.error}. Failing over...`);
        // If it failed consecutively at max attempts, mark as cooldown
        if (attempt >= maxAttempts) {
          markAccountFailed(config.accountId, `Pre-flight timed out repeatedly: ${testResult.error}`);
        }
      }
      currentExcludes.push(config.accountId);
    }
  }

  return null;
}

module.exports = {
  getAccounts,
  getNextAccountId,
  selectAccount,
  getActiveHealthyAccounts,
  markAccountFailed,
  markAccountHealthy,
  resetAllHealth,
  isAccountHealthy,
  getScrapingBrowserConfig,
  getProxyConfig,
  getValidatedProxyConfig,
  validateProxy,
  checkAllAccountBalances,
  getAccountHealthStatus,
  addAccount,
  removeAccount,
  editAccount,
  swapPrimary,
  isProxyCountrySupported,
  proxyValidationCache
};
