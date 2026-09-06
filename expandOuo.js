/**
 * ouo.io / ouo.press Expansion Engine
 *
 * Automates resolution for ouo.io / ouo.press shortlinks.
 * Features:
 * - Bright Data Scraping Browser integration with automated Cloudflare Turnstile bypass
 * - Bandwidth-optimized CDP request interception (blocks ads, analytics, trackers)
 * - Popup suppression (window.open neutralizer & auto-closing new target tabs)
 * - 2-Step traversal (Step 1: I'M A HUMAN -> Step 2: 3s Countdown -> GET LINK)
 * - Anti-collision country allocation & IP pinning
 * - Comprehensive performance tracking (bandwidth, duration, proxy geo)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const puppeteer = require('rebrowser-puppeteer-core');

const PROXIES_FILE = path.join(__dirname, 'proxies.txt');

/**
 * Identify if a URL belongs to ouo.io or ouo.press
 */
function isOuo(url) {
  if (!url || typeof url !== 'string') return false;
  return /ouo\.(io|press)/i.test(url);
}

/**
 * Extract ouo token from URL
 */
function extractToken(url) {
  try {
    const match = url.match(/ouo\.(?:io|press)\/(?:go\/)?([a-zA-Z0-9_-]+)/i);
    return match ? match[1] : '';
  } catch (_) {
    return '';
  }
}

/**
 * Load Bright Data Scraping Browser WebSocket endpoint
 */
function getScrapingBrowserConfig(targetCountry = null) {
  const host = process.env.BRD_BROWSER_HOST || 'brd.superproxy.io';
  const port = process.env.BRD_BROWSER_PORT || 9222;
  const user = process.env.BRD_BROWSER_USERNAME;
  const pass = process.env.BRD_BROWSER_PASSWORD;

  if (!user || !pass) return null;

  const sessionId = `ouo${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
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

  let username = user;
  if (countryTag && !username.includes('-country-')) {
    username += countryTag;
  }
  if (!username.includes('-session-')) {
    username += `-session-${sessionId}`;
  }

  const encodedUser = encodeURIComponent(username);
  const encodedPass = encodeURIComponent(pass);
  const wsEndpoint = `wss://${encodedUser}:${encodedPass}@${host}:${port}`;

  return {
    wsEndpoint,
    country: pickedCountry ? pickedCountry.toUpperCase() : 'ANY',
    sessionId,
    source: `Bright Data Scraping Browser (${pickedCountry ? pickedCountry.toUpperCase() : 'Global'})`
  };
}

/**
 * Expands an ouo.io or ouo.press shortlink to its destination URL
 *
 * @param {string} shortlinkUrl
 * @param {object} [options={}]
 * @param {boolean} [options.debug=false]
 * @param {string} [options.country=null]
 * @param {boolean} [options.fullResult=false]
 * @param {object} [options.context={}]
 * @returns {Promise<string|object>}
 */
async function expandOuo(shortlinkUrl, options = {}) {
  const debug = options.debug ?? false;
  const log = (...args) => {
    if (debug) console.log('[ouo.io]', ...args);
  };

  const startTime = Date.now();
  const token = extractToken(shortlinkUrl);
  if (!token) {
    throw new Error(`Invalid ouo.io URL: ${shortlinkUrl}`);
  }

  const targetCountry = options.country || null;
  const sbrConfig = getScrapingBrowserConfig(targetCountry);
  if (!sbrConfig) {
    throw new Error('Bright Data Scraping Browser credentials (BRD_BROWSER_USERNAME / BRD_BROWSER_PASSWORD) are required for ouo.io');
  }

  log(`🚀 Starting expansion for token: ${token} (${shortlinkUrl})`);
  log(`🌍 Proxy Country: ${sbrConfig.country}, Session: ${sbrConfig.sessionId}`);

  const proxyDetails = {
    country: sbrConfig.country,
    countryCode: sbrConfig.country,
    ip: 'ScrapingBrowser',
    city: '',
    source: sbrConfig.source,
    sessionId: sbrConfig.sessionId,
    bandwidthKB: 0
  };

  if (options.context) {
    options.context.proxyDetails = proxyDetails;
  }

  let browser;
  let page;
  let trackerBytes = 0;

  try {
    const maskedWs = sbrConfig.wsEndpoint.replace(/:([^:@]+)@/, ':****@');
    log(`Connecting to Scraping Browser: ${maskedWs}`);
    browser = await puppeteer.connect({ browserWSEndpoint: sbrConfig.wsEndpoint });

    page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });

    // Suppress window.open in page context to eliminate ad popups
    await page.evaluateOnNewDocument(() => {
      window.open = () => null;
      window.alert = () => null;
      window.confirm = () => true;
      window.prompt = () => null;
    });

    // Auto-close any background ad popup tabs
    browser.on('targetcreated', async (target) => {
      try {
        if (target.type() === 'page') {
          const newPage = await target.page();
          if (newPage && page && newPage !== page) {
            log(`[Popup] Suppressed ad popup window: ${target.url()}`);
            await newPage.close().catch(() => {});
          }
        }
      } catch (_) {}
    });

    // Setup CDP Fetch interception to block ads, trackers, and images to save bandwidth
    const cdpSession = await page.createCDPSession();
    await cdpSession.send('Fetch.enable', {
      patterns: [{ requestStage: 'Request' }]
    });

    const BLOCKED_PATTERNS = [
      'doubleclick.net', 'googlesyndication.com', 'google-analytics.com',
      'adnxs.com', 'popcash.net', 'propellerads.com', 'exoclick.com',
      'adsterra.com', 'hilltopads.net', 'yandex.ru', 'criteo.com',
      'histats.com', 'onclickalgo.com', 'trafficjunky.com', 'clickadu.com'
    ];

    cdpSession.on('Fetch.requestPaused', async (evt) => {
      const reqUrl = evt.request.url.toLowerCase();
      const resType = (evt.resourceType || '').toLowerCase();

      // Block heavy media & ad networks
      const isAdNetwork = BLOCKED_PATTERNS.some(pat => reqUrl.includes(pat));
      const isMediaOrImage = ['image', 'media', 'font'].includes(resType) && !reqUrl.includes('turnstile') && !reqUrl.includes('cloudflare');

      if (isAdNetwork || isMediaOrImage) {
        await cdpSession.send('Fetch.failRequest', {
          requestId: evt.requestId,
          errorReason: 'BlockedByClient'
        }).catch(() => {});
        return;
      }

      trackerBytes += 600;
      await cdpSession.send('Fetch.continueRequest', {
        requestId: evt.requestId
      }).catch(() => {});
    });

    // Step 1: Navigate to initial shortlink
    const initialUrl = `https://ouo.io/${token}`;
    log(`[Step 1] Navigating to ${initialUrl}...`);
    await page.goto(initialUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

    // Check for Cloudflare Turnstile on Step 1
    log(`[Step 1] Page loaded ("${await page.title()}"). Waiting for Cloudflare Turnstile resolution...`);
    await page.waitForSelector('#form-captcha', { timeout: 30000 });

    let turnstileSolved = false;
    for (let i = 0; i < 25; i++) {
      const turnstileVal = await page.$eval('input[name="cf-turnstile-response"]', el => el.value).catch(() => '');
      if (turnstileVal && turnstileVal.length > 5) {
        turnstileSolved = true;
        log(`[Step 1] Turnstile solved successfully! (${turnstileVal.substring(0, 15)}...)`);
        break;
      }
      await new Promise(r => setTimeout(r, 1000));
    }

    if (!turnstileSolved) {
      log(`[Step 1] Warning: Turnstile token was not detected in DOM, attempting submit anyway...`);
    }

    // Submit Step 1 form ("I'M A HUMAN")
    log(`[Step 1] Submitting "I'M A HUMAN" form to advance to Step 2...`);
    const navStep2 = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 35000 }).catch(e => {
      log(`[Step 1] Navigation note: ${e.message}`);
    });

    await page.evaluate(() => {
      const form = document.querySelector('#form-captcha');
      if (form) {
        form.submit();
      } else {
        const btn = document.querySelector('#btn-main, button[type=submit], input[type=submit]');
        if (btn) btn.click();
      }
    });

    await navStep2;

    // Step 2: ouo.io/go/<token> Countdown
    log(`[Step 2] Arrived at: ${page.url()}`);
    log(`[Step 2] Waiting for 3-second countdown and "GET LINK" button...`);

    let getLinkReady = false;
    for (let i = 0; i < 20; i++) {
      const btnText = await page.$eval('#btn-main, #form-captcha button, #form-captcha input[type=submit]', el => el.innerText || el.value).catch(() => '');
      const btnDisabled = await page.$eval('#btn-main, #form-captcha button, #form-captcha input[type=submit]', el => el.disabled || el.classList.contains('disabled')).catch(() => false);

      if (btnText.toUpperCase().includes('GET LINK') && !btnDisabled) {
        getLinkReady = true;
        log(`[Step 2] "GET LINK" button is ready! (Text: "${btnText}")`);
        break;
      }
      await new Promise(r => setTimeout(r, 1000));
    }

    if (!getLinkReady) {
      log(`[Step 2] Countdown wait completed, proceeding to trigger GET LINK...`);
    }

    // Step 3: Trigger GET LINK to reach destination URL
    log(`[Step 3] Submitting final form to resolve destination URL...`);
    const navFinal = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 35000 }).catch(e => {
      log(`[Step 3] Final navigation note: ${e.message}`);
    });

    await page.evaluate(() => {
      const form = document.querySelector('#form-captcha');
      if (form) {
        form.submit();
      } else {
        const btn = document.querySelector('#btn-main, button[type=submit], input[type=submit]');
        if (btn) btn.click();
      }
    });

    await navFinal;

    // Settle destination URL
    await new Promise(r => setTimeout(r, 2000));
    const destinationUrl = page.url();

    if (!destinationUrl || destinationUrl.includes('ouo.io/go') || destinationUrl.includes('ouo.io/xreallnk')) {
      throw new Error(`Failed to resolve destination URL from ouo.io (stuck on ${destinationUrl})`);
    }

    const durationMs = Date.now() - startTime;
    const bandwidthKB = (trackerBytes / 1024).toFixed(1);
    proxyDetails.bandwidthKB = parseFloat(bandwidthKB);

    log(`🎉 SUCCESS! Resolved in ${(durationMs / 1000).toFixed(1)}s: ${destinationUrl} (Bandwidth: ~${bandwidthKB} KB)`);

    if (options.fullResult) {
      return {
        destinationUrl,
        url: destinationUrl,
        proxyDetails,
        durationMs,
        message: 'Resolved via ouo.io Turnstile Flow',
        provider: 'ouo'
      };
    }

    return destinationUrl;

  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

module.exports = {
  expandOuo,
  isOuo,
  extractToken
};
