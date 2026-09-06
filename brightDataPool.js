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

// Cooldown period for unhealthy accounts (default: 15 minutes)
const DEFAULT_COOLDOWN_MS = 15 * 60 * 1000;

// Internal health registry: accountId -> { isHealthy, failedAt, cooldownMs, failReason, consecutiveFails, balance }
const accountHealth = new Map();

/**
 * Parses and returns all configured Bright Data accounts from environment
 */
function getAccounts() {
  const accounts = [];

  // Account 1 (Primary / default)
  const user1 = process.env.BRD_BROWSER_USERNAME;
  const pass1 = process.env.BRD_BROWSER_PASSWORD;
  const proxyUser1 = process.env.BRIGHT_DATA_PROXY_USERNAME;
  const proxyPass1 = process.env.BRIGHT_DATA_PROXY_PASSWORD;

  if (user1 && pass1) {
    accounts.push({
      id: 1,
      name: 'Account 1 (Primary)',
      apiToken: process.env.BRD_API_TOKEN_1 || '',
      sbr: { host: process.env.BRD_BROWSER_HOST || 'brd.superproxy.io', port: process.env.BRD_BROWSER_PORT || 9222, user: user1, pass: pass1 },
      proxy: { host: process.env.BRIGHT_DATA_PROXY_HOST || 'brd.superproxy.io', port: process.env.BRIGHT_DATA_PROXY_PORT || 22225, user: proxyUser1, pass: proxyPass1 }
    });
  }

  // Account 2
  const user2 = process.env.BRD_BROWSER_USERNAME_2;
  const pass2 = process.env.BRD_BROWSER_PASSWORD_2;
  const proxyUser2 = process.env.BRIGHT_DATA_PROXY_USERNAME_2;
  const proxyPass2 = process.env.BRIGHT_DATA_PROXY_PASSWORD_2;

  if (user2 && pass2) {
    accounts.push({
      id: 2,
      name: 'Account 2 (md.muajamin)',
      apiToken: process.env.BRD_API_TOKEN_2 || '',
      sbr: { host: process.env.BRD_BROWSER_HOST || 'brd.superproxy.io', port: process.env.BRD_BROWSER_PORT || 9222, user: user2, pass: pass2 },
      proxy: { host: process.env.BRIGHT_DATA_PROXY_HOST || 'brd.superproxy.io', port: process.env.BRIGHT_DATA_PROXY_PORT || 22225, user: proxyUser2, pass: proxyPass2 }
    });
  }

  // Account 3
  const user3 = process.env.BRD_BROWSER_USERNAME_3;
  const pass3 = process.env.BRD_BROWSER_PASSWORD_3;
  const proxyUser3 = process.env.BRIGHT_DATA_PROXY_USERNAME_3;
  const proxyPass3 = process.env.BRIGHT_DATA_PROXY_PASSWORD_3;

  if (user3 && pass3) {
    accounts.push({
      id: 3,
      name: 'Account 3 (muajamin8)',
      apiToken: process.env.BRD_API_TOKEN_3 || '',
      sbr: { host: process.env.BRD_BROWSER_HOST || 'brd.superproxy.io', port: process.env.BRD_BROWSER_PORT || 9222, user: user3, pass: pass3 },
      proxy: { host: process.env.BRIGHT_DATA_PROXY_HOST || 'brd.superproxy.io', port: process.env.BRIGHT_DATA_PROXY_PORT || 22225, user: proxyUser3, pass: proxyPass3 }
    });
  }

  // Account 4
  const user4 = process.env.BRD_BROWSER_USERNAME_4;
  const pass4 = process.env.BRD_BROWSER_PASSWORD_4;
  const proxyUser4 = process.env.BRIGHT_DATA_PROXY_USERNAME_4;
  const proxyPass4 = process.env.BRIGHT_DATA_PROXY_PASSWORD_4;

  if (user4 && pass4) {
    accounts.push({
      id: 4,
      name: 'Account 4 (bagemadina)',
      apiToken: process.env.BRD_API_TOKEN_4 || '',
      sbr: { host: process.env.BRD_BROWSER_HOST || 'brd.superproxy.io', port: process.env.BRD_BROWSER_PORT || 9222, user: user4, pass: pass4 },
      proxy: { host: process.env.BRIGHT_DATA_PROXY_HOST || 'brd.superproxy.io', port: process.env.BRIGHT_DATA_PROXY_PORT || 22225, user: proxyUser4, pass: proxyPass4 }
    });
  }

  return accounts;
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
  const baseCooldown = (typeof cooldownMs === 'number' && cooldownMs > 0) ? cooldownMs : DEFAULT_COOLDOWN_MS;
  const cooldown = baseCooldown * Math.min(count, 4); // progressive cooldown up to 1 hr

  accountHealth.set(id, {
    isHealthy: false,
    failedAt: Date.now(),
    cooldownMs: cooldown,
    failReason: String(reason).slice(0, 150),
    consecutiveFails: count,
    balance: existing.balance
  });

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
 * Generates Bright Data ISP Proxy configuration for the chosen account & country
 * Automatically fails over to a healthy account if specified accounts are excluded.
 * @param {string} [targetCountry=null]
 * @param {number|string} [slotId=null]
 * @param {number[]} [excludeAccountIds=[]]
 */
function getProxyConfig(targetCountry = null, slotId = null, excludeAccountIds = []) {
  const acc = selectAccount(slotId, excludeAccountIds);
  if (!acc || !acc.proxy.user || !acc.proxy.pass) return null;

  const sessionId = `s${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
  const countriesRaw = process.env.BRIGHT_DATA_COUNTRIES || '';
  const countries = countriesRaw.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
  let countryTag = '';
  let pickedCountry = targetCountry ? targetCountry.toLowerCase() : '';

  if (!pickedCountry && countries.length > 0) {
    pickedCountry = countries[Math.floor(Math.random() * countries.length)];
  }
  if (pickedCountry) {
    countryTag = `-country-${pickedCountry}`;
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
 * Checks live balances for all accounts with configured Admin API tokens
 * Automatically marks accounts with zero balance as unhealthy.
 * @returns {Promise<Array<{ id: number, name: string, balance: number|null, isHealthy: boolean, failReason: string }>>}
 */
async function checkAllAccountBalances() {
  const accounts = getAccounts();
  const results = [];

  for (const acc of accounts) {
    let bal = null;
    if (acc.apiToken) {
      const data = await fetchBalance(acc.apiToken);
      if (data && typeof data.balance === 'number') {
        bal = data.balance;
        const health = accountHealth.get(acc.id) || {};
        health.balance = bal;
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
      consecutiveFails: health.consecutiveFails || 0,
      failReason: health.failReason || '',
      cooldownMinutesRemaining: cooldownRemaining
    };
  });
}

module.exports = {
  getAccounts,
  selectAccount,
  getActiveHealthyAccounts,
  markAccountFailed,
  markAccountHealthy,
  isAccountHealthy,
  getScrapingBrowserConfig,
  getProxyConfig,
  checkAllAccountBalances,
  getAccountHealthStatus
};
