/**
 * Bright Data Multi-Account Pool & Load Balancer
 *
 * Distributes concurrent worker slots across multiple Bright Data accounts
 * to avoid per-account concurrency throttles, rate limits, and connection caps.
 */

'use strict';

const http = require('http');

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
      sbr: { host: process.env.BRD_BROWSER_HOST || 'brd.superproxy.io', port: process.env.BRD_BROWSER_PORT || 9222, user: user3, pass: pass3 },
      proxy: { host: process.env.BRIGHT_DATA_PROXY_HOST || 'brd.superproxy.io', port: process.env.BRIGHT_DATA_PROXY_PORT || 22225, user: proxyUser3, pass: proxyPass3 }
    });
  }

  return accounts;
}

/**
 * Selects an account based on slotId or round-robin
 * @param {number|string} [slotId]
 * @returns {object}
 */
function selectAccount(slotId = null) {
  const accounts = getAccounts();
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
 */
function getScrapingBrowserConfig(targetCountry = null, slotId = null) {
  const acc = selectAccount(slotId);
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
 */
function getProxyConfig(targetCountry = null, slotId = null) {
  const acc = selectAccount(slotId);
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

module.exports = {
  getAccounts,
  selectAccount,
  getScrapingBrowserConfig,
  getProxyConfig
};
