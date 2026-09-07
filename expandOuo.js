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

const bdPool = require('./brightDataPool');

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
 * Check if a URL belongs to ouo shortener domain
 */
function isOuoDomain(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return host.includes('ouo.io') || host.includes('ouo.press');
  } catch {
    return url.includes('ouo.io') || url.includes('ouo.press');
  }
}

/**
 * Validates that a destination URL is a real external HTTP(S) URL
 */
function isValidExternalUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) return false;
  if (trimmed.startsWith('chrome-error://') || trimmed.startsWith('chrome://')) return false;
  if (trimmed.includes('about:blank') || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return false;
  if (isOuoDomain(trimmed)) return false;
  // Cloudflare challenge platform URLs must never be treated as valid destination
  if (trimmed.includes('challenges.cloudflare.com') ||
      trimmed.includes('challenge-platform') ||
      trimmed.includes('cf-browser-verification')) {
    return false;
  }
  return true;
}

/**
 * Load Bright Data Scraping Browser WebSocket endpoint from pool
 */
function getScrapingBrowserConfig(targetCountry = null, slotId = null, excludeAccountIds = []) {
  return bdPool.getScrapingBrowserConfig(targetCountry, slotId, excludeAccountIds);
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

  const slotId = options.slotId || null;
  const excludeAccountIds = options.excludeAccountIds || [];
  const targetCountry = options.country || null;
  const sbrConfig = getScrapingBrowserConfig(targetCountry, slotId, excludeAccountIds);
  if (!sbrConfig) {
    throw new Error('Bright Data Scraping Browser credentials are required for ouo.io');
  }

  log(`🚀 Starting expansion for token: ${token} (${shortlinkUrl}) [${sbrConfig.accountName}]`);
  log(`🌍 Proxy Country: ${sbrConfig.country}, Session: ${sbrConfig.sessionId}`);

  const proxyDetails = {
    country: sbrConfig.country,
    countryCode: sbrConfig.country,
    ip: 'ScrapingBrowser',
    city: '',
    source: sbrConfig.source,
    sessionId: sbrConfig.sessionId,
    accountId: sbrConfig.accountId,
    accountName: sbrConfig.accountName,
    bandwidthKB: 0,
    mode: 'scraping_browser',
    engine: 'Browser API'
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
    try {
      browser = await puppeteer.connect({ browserWSEndpoint: sbrConfig.wsEndpoint });
    } catch (connErr) {
      const isAuthOrSuspended = connErr.message && (
        connErr.message.includes('407') ||
        connErr.message.includes('authentication') ||
        connErr.message.includes('suspended') ||
        connErr.message.includes('Zone not found')
      );
      if (isAuthOrSuspended) {
        bdPool.markAccountFailed(sbrConfig.accountId, connErr.message);
        throw new Error(`[Account #${sbrConfig.accountId} Failed] ${connErr.message}`);
      }
      throw connErr;
    }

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

    // Detect and solve Cloudflare challenge before looking for #form-captcha
    log(`[Step 1] Page loaded ("${await page.title().catch(() => '')}"). Checking for Cloudflare challenge...`);

    // Trigger Captcha.solve early via CDP (non-blocking) — this handles both
    // Cloudflare interstitial challenges AND Turnstile captchas on the form page
    const cdpCaptcha = await page.createCDPSession().catch(() => null);
    if (cdpCaptcha) {
      cdpCaptcha.send('Captcha.solve', { detectTimeout: 45000 }).then(res => {
        log(`[Step 1] Captcha.solve response: ${JSON.stringify(res)}`);
      }).catch(err => {
        log(`[Step 1] Captcha.solve note: ${err.message}`);
      });
    }

    // Wait for #form-captcha to appear — with Cloudflare challenge handling
    // If CF challenge is present, the page will auto-reload after solving,
    // so we poll for the form instead of a hard waitForSelector
    let formFound = false;
    const formWaitStart = Date.now();
    const formWaitMaxMs = 60000; // 60s total (CF challenge can take 15-30s)

    while (Date.now() - formWaitStart < formWaitMaxMs) {
      const pageState = await page.evaluate(() => {
        const form = document.querySelector('#form-captcha');
        const isCfChallenge = !!(
          document.querySelector('#challenge-running') ||
          document.querySelector('#challenge-stage') ||
          document.querySelector('.challenge-platform') ||
          document.querySelector('#cf-challenge-running') ||
          document.title.toLowerCase().includes('just a moment') ||
          document.title.toLowerCase().includes('attention required')
        );
        return {
          hasForm: !!form,
          isCfChallenge,
          title: document.title,
          url: window.location.href
        };
      }).catch(() => ({ hasForm: false, isCfChallenge: false, title: '', url: '' }));

      if (pageState.hasForm) {
        formFound = true;
        log(`[Step 1] #form-captcha found! (${((Date.now() - formWaitStart) / 1000).toFixed(1)}s)`);
        break;
      }

      if (pageState.isCfChallenge) {
        log(`[Step 1] Cloudflare challenge detected ("${pageState.title}"), waiting for auto-solve...`);
      }

      // Check if page navigated away from challenge to actual ouo.io page
      if (pageState.url.includes('ouo.io') && !pageState.isCfChallenge && !pageState.hasForm) {
        // Page loaded but form not found yet — wait a bit more for DOM render
        log(`[Step 1] On ouo.io page but form not yet rendered, waiting...`);
      }

      await new Promise(r => setTimeout(r, 1500));
    }

    if (!formFound) {
      // Last resort: try reloading the page in case CF challenge passed but DOM didn't update
      log(`[Step 1] Form not found after ${(formWaitMaxMs/1000)}s. Attempting page reload...`);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await page.waitForSelector('#form-captcha, form[action*="ouo"]', { timeout: 15000 }).catch(() => {});
      formFound = await page.$('#form-captcha').then(el => !!el).catch(() => false);

      if (!formFound) {
        const finalTitle = await page.title().catch(() => '');
        const finalUrl = page.url();
        throw new Error(`ouo.io #form-captcha not found after Cloudflare challenge (title="${finalTitle}", url=${finalUrl})`);
      }
    }

    // Wait for Turnstile token to be populated inside the form
    let turnstileSolved = false;
    for (let i = 0; i < 30; i++) {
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
    log(`[Step 2] Waiting for countdown and "GET LINK" button...`);

    // Attach fresh CDP session to Step 2 page target for Captcha.solve
    let step2Cdp = null;
    try {
      step2Cdp = await page.target().createCDPSession();
      step2Cdp.send('Captcha.solve', { detectTimeout: 45000 }).then(res => {
        log(`[Step 2] Captcha.solve response: ${JSON.stringify(res)}`);
      }).catch(err => {
        log(`[Step 2] Captcha.solve note: ${err.message}`);
      });
    } catch (e) {
      log(`[Step 2] Note: could not attach fresh CDP session: ${e.message}`);
    }

    let getLinkReady = false;
    for (let i = 0; i < 35; i++) {
      // Check if still on Cloudflare challenge
      const isCf = await page.evaluate(() =>
        !!(document.querySelector('#challenge-running') ||
           document.querySelector('#challenge-stage') ||
           document.title.toLowerCase().includes('just a moment'))
      ).catch(() => false);

      if (isCf) {
        log(`[Step 2] Cloudflare challenge still active, waiting...`);
        await new Promise(r => setTimeout(r, 1500));
        continue;
      }

      // Check button text, disabled status, and x-token value
      const status = await page.evaluate(() => {
        const btn = document.querySelector('#btn-main, #form-go button, #form-captcha button, button[type=submit]');
        const xToken = document.querySelector('#x-token, input[name="x-token"]');
        const btnText = btn ? (btn.innerText || btn.value || '') : '';
        const btnDisabled = btn ? (btn.disabled || btn.classList.contains('disabled')) : true;
        const hasXToken = !!(xToken && xToken.value && xToken.value.length > 5);
        return { btnText, btnDisabled, hasXToken };
      }).catch(() => ({ btnText: '', btnDisabled: true, hasXToken: false }));

      if (status.btnText.toUpperCase().includes('GET LINK') && !status.btnDisabled) {
        if (status.hasXToken) {
          getLinkReady = true;
          log(`[Step 2] "GET LINK" button is ready and x-token is populated! (Text: "${status.btnText}")`);
          break;
        } else {
          // If button is active but x-token not yet populated, click button to trigger reCAPTCHA execute handler
          if (i > 2 && i % 3 === 0) {
            log(`[Step 2] "GET LINK" button active — clicking to trigger reCAPTCHA... (${i}s)`);
            await page.evaluate(() => {
              const btn = document.querySelector('#btn-main, #form-go button, button[type=submit]');
              if (btn) {
                btn.click();
                btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
              }
            }).catch(() => {});
          } else {
            log(`[Step 2] "GET LINK" button active, waiting for captcha x-token to populate... (${i}s)`);
          }
        }
      }
      await new Promise(r => setTimeout(r, 1000));
    }

    if (!getLinkReady) {
      log(`[Step 2] Countdown wait completed, proceeding to trigger GET LINK...`);
    }

    // Step 3: Trigger GET LINK to reach destination URL
    log(`[Step 3] Submitting final form to resolve destination URL...`);

    // Capture destination URL via frame navigation BEFORE chrome-error can replace it
    let capturedDestUrl = null;
    const frameNavHandler = (frame) => {
      try {
        if (frame === page.mainFrame()) {
          const u = frame.url();
          if (isValidExternalUrl(u)) {
            capturedDestUrl = u;
            log(`[Step 3] Captured destination URL via frame navigation: ${u}`);
          }
        }
      } catch (_) {}
    };
    page.on('framenavigated', frameNavHandler);

    // Also capture via redirect Location header or navigation response
    const responseHandler = (response) => {
      try {
        const status = response.status();
        const headers = response.headers();
        const locationHeader = headers['location'];

        // 1. Capture 3xx redirect Location header (e.g. 302 from /xreallcygo/<token> -> destination)
        if (status >= 300 && status < 400 && locationHeader) {
          if (isValidExternalUrl(locationHeader)) {
            if (!capturedDestUrl) {
              capturedDestUrl = locationHeader;
              log(`[Step 3] Captured destination URL via redirect Location header (HTTP ${status}): ${locationHeader}`);
            }
          }
        }

        // 2. Capture main frame 200 navigation response
        if (status === 200) {
          const u = response.url();
          const req = response.request();
          const isNav = req && (typeof req.isNavigationRequest === 'function' ? req.isNavigationRequest() : false);
          if (isNav && isValidExternalUrl(u)) {
            if (!capturedDestUrl) {
              capturedDestUrl = u;
              log(`[Step 3] Captured destination URL via main frame response (HTTP 200): ${u}`);
            }
          }
        }
      } catch (_) {}
    };
    page.on('response', responseHandler);

    const navFinal = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 35000 }).catch(e => {
      log(`[Step 3] Final navigation note: ${e.message}`);
    });

    await page.evaluate(() => {
      // First try clicking the button to trigger onsubmit/handlers
      const btn = document.querySelector('#btn-main, button[type=submit], input[type=submit]');
      if (btn) {
        btn.click();
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      }
      // If form exists and has x-token, submit
      const form = document.querySelector('#form-go, #form-captcha');
      const xToken = document.querySelector('#x-token, input[name="x-token"]');
      if (form && xToken && xToken.value) {
        form.submit();
      }
    });

    await navFinal;

    // Settle destination URL with listeners active (handles delayed 302 redirects and meta-refreshes)
    let destinationUrl = page.url();
    const waitDeadline = Date.now() + 12000;
    while (Date.now() < waitDeadline) {
      destinationUrl = page.url();
      if (isValidExternalUrl(destinationUrl)) {
        log(`[Step 3] Destination URL confirmed via page.url(): ${destinationUrl}`);
        break;
      }
      if (capturedDestUrl && isValidExternalUrl(capturedDestUrl)) {
        destinationUrl = capturedDestUrl;
        log(`[Step 3] Destination URL confirmed via captured redirect: ${destinationUrl}`);
        break;
      }

      // Check for meta-refresh or external link on the intermediate page
      try {
        const bodyRedirect = await page.evaluate(() => {
          const meta = document.querySelector('meta[http-equiv="refresh" i]');
          if (meta && meta.content) {
            const m = meta.content.match(/url=['"]?([^'"]+)['"]?/i);
            if (m) return m[1];
          }
          const a = document.querySelector('a[href^="http"]');
          if (a && !a.href.includes('ouo.io') && !a.href.includes('ouo.press')) return a.href;
          return null;
        });
        if (bodyRedirect && isValidExternalUrl(bodyRedirect)) {
          destinationUrl = bodyRedirect;
          log(`[Step 3] Destination URL resolved via page content: ${destinationUrl}`);
          break;
        }
      } catch (_) {}

      await new Promise(r => setTimeout(r, 1000));
    }

    // Clean up listeners after settling
    page.off('framenavigated', frameNavHandler);
    page.off('response', responseHandler);

    // If browser landed on chrome-error, ouo internal page, blank or data URI, recover real destination URL
    if (!isValidExternalUrl(destinationUrl)) {
      // Fallback 1: Use URL captured from framenavigated/response events
      if (capturedDestUrl && isValidExternalUrl(capturedDestUrl)) {
        log(`[Step 3] Browser landed on invalid page (${destinationUrl}). Using captured redirect URL: ${capturedDestUrl}`);
        destinationUrl = capturedDestUrl;
      } else {
        // Fallback 2: Extract URL from chrome-error page body text
        const extractedUrl = await page.evaluate(() => {
          const body = document.body ? document.body.innerText : '';
          const match = body.match(/https?:\/\/[^\s<>"']+/);
          return match ? match[0] : null;
        }).catch(() => null);

        if (extractedUrl && isValidExternalUrl(extractedUrl)) {
          log(`[Step 3] Extracted destination URL from error page body: ${extractedUrl}`);
          destinationUrl = extractedUrl;
        }
      }
    }

    // Final strict validation
    if (!isValidExternalUrl(destinationUrl)) {
      throw new Error(`Failed to resolve valid external destination URL from ouo (got "${destinationUrl}")`);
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
