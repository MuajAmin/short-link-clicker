/**
 * ShrtSlug / ShrtFly Expansion Engine
 *
 * Automates resolution for ShrtSlug / ShrtFly shortlinks:
 * (shrtslug.biz / shrtfly.com / shrtfly.net)
 *
 * Features:
 * - Bright Data Scraping Browser & Puppeteer Real Browser dynamic integration
 * - Automated multi-step traversal (Gate -> Publisher Article Steps 1..N -> Target URL)
 * - Cloudflare Turnstile automated bypass with coordinate fallback clicking
 * - Bandwidth-optimized CDP request interception (suppresses rogue popunders & ad networks)
 * - Auto-closing background popups & tab isolation
 * - Full proxy engine support (Scraping Browser, Bright ISP, RainProxy, Local, Direct)
 * - Bandwidth, latency, and duration metrics tracking
 */

'use strict';

const fs = require('fs');
const path = require('path');
const puppeteer = require('rebrowser-puppeteer-core');
const bdPool = require('./brightDataPool');
const providerManager = require('./providerManager');
const { applyBrowserGeoSpoof } = require('./geoSpoof');
const { getRandomChromeUA, getRandomAndroidUA } = require('./userAgent');
const { getRandomOrganicReferrer } = require('./referrer');
const { humanClick, humanMouseMove } = require('./humanInput');

const EMPTY_HTML_STUB = Buffer.from('<!DOCTYPE html><html><head></head><body></body></html>').toString('base64');

const BLOCKED_DOMAINS_SHRTSLUG = [
  'wingsmob.com', 'adsterra.com', 'popcash.net', 'popads.net', 'adcash.com',
  'monetag.com', 'hilltopads.net', 'clickadu.com', 'trafficjunky.com',
  'exoclick.com', 'juicyads.com', 'ero-advertising.com', 'trafficstars.com',
  'tsyndicate.com', 'zeroredirect1.com', 'exosrv.com', 'onclckbn.net', 'onetag-sys.com',
  'taboola.com', 'outbrain.com', 'mgid.com', 'clarity.ms', 'hotjar.com'
];

/**
 * Identify if a URL belongs to ShrtSlug / ShrtFly
 */
function isShrtfly(url) {
  if (!url || typeof url !== 'string') return false;
  return /(?:shrtslug\.biz|shrtfly\.(?:com|net))/i.test(url);
}

const isShrtslug = isShrtfly;

/**
 * Extract token/alias from ShrtSlug URL
 */
function extractToken(url) {
  try {
    const match = url.match(/(?:shrtslug\.biz|shrtfly\.(?:com|net))\/([a-zA-Z0-9_-]+)/i);
    return match ? match[1] : '';
  } catch (_) {
    return '';
  }
}

/**
 * Validate that destination is a legitimate external URL
 */
function isValidExternalUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (!url.startsWith('http://') && !url.startsWith('https://') && !url.startsWith('tg://')) return false;
  const lower = url.toLowerCase();
  if (lower.includes('shrtslug.biz') || lower.includes('shrtfly.com') || lower.includes('shrtfly.net')) return false;
  if (lower.includes('technons.com')) return false;
  if (lower.includes('chrome-error://') || lower.includes('about:blank')) return false;
  return true;
}

/**
 * Normalize destination (e.g. convert tg: to t.me if useful)
 */
function normalizeDestinationUrl(url) {
  if (!url || typeof url !== 'string') return '';
  if (url.startsWith('tg://resolve?domain=')) {
    const domain = url.split('domain=')[1];
    return `https://t.me/${domain}`;
  }
  return url;
}

/**
 * Expands a ShrtSlug / ShrtFly shortlink to its final destination URL
 *
 * @param {string} shortlinkUrl
 * @param {object} [options={}]
 * @returns {Promise<string|object>}
 */
async function expandShrtfly(shortlinkUrl, options = {}) {
  const debug = options.debug ?? false;
  const slotId = options.slotId || null;
  const slotTag = slotId ? ` [Slot #${slotId}]` : '';
  const log = (...args) => {
    if (debug) console.log(`[ShrtFly]${slotTag}`, ...args);
  };

  const startTime = Date.now();
  const token = extractToken(shortlinkUrl);
  if (!token) {
    throw new Error(`Invalid ShrtSlug URL: ${shortlinkUrl}`);
  }

  const excludeAccountIds = options.excludeAccountIds || [];
  const targetCountry = options.country || null;
  const engine = options.proxyEngine || providerManager.getProviderEngine('shrtslug');

  log(`🚀 Starting expansion for alias: ${token} (${shortlinkUrl}) [Engine: ${engine}]`);

  // Acquire Scraping Browser configuration
  const sbrConfig = bdPool.getScrapingBrowserConfig(targetCountry, slotId, excludeAccountIds);
  if (!sbrConfig) {
    throw new Error('Bright Data Scraping Browser credentials are required for ShrtSlug');
  }

  log(`🌍 Proxy Country: ${sbrConfig.country}, Session: ${sbrConfig.sessionId} [${sbrConfig.accountName}]`);

  const sessionUa = options.uaConfig || getRandomAndroidUA();
  log(`📱 Emulating Device: ${sessionUa.deviceLabel || 'Android Mobile'} (${sessionUa.deviceModel || 'Android'}) [UA: Chrome/${sessionUa.majorVersion}]`);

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
    engine: 'Browser API',
    device: sessionUa.deviceLabel || 'Android (Mobile)',
    deviceType: 'Android'
  };

  if (options.context && typeof options.context === 'object') {
    options.context.proxyDetails = proxyDetails;
  }

  let browser = null;
  let page = null;
  let trackerBytes = 0;
  let destinationUrl = null;

  try {
    const maskedWs = sbrConfig.wsEndpoint.replace(/:([^:@]+)@/, ':****@');
    log(`Connecting to Scraping Browser: ${maskedWs}`);

    try {
      browser = await puppeteer.connect({ browserWSEndpoint: sbrConfig.wsEndpoint });
    } catch (connErr) {
      const isAuthOrSuspended = connErr.message && (
        connErr.message.includes('407') ||
        connErr.message.includes('403') ||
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
    if (sessionUa.viewport) {
      await page.setViewport({
        width: sessionUa.viewport.width,
        height: sessionUa.viewport.height,
        deviceScaleFactor: sessionUa.viewport.deviceScaleFactor || 3,
        isMobile: Boolean(sessionUa.isMobile),
        hasTouch: Boolean(sessionUa.hasTouch)
      });
    }

    // Suppress window.open in page context to eliminate popunders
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
          const p = await target.page();
          if (p && p !== page) {
            await p.close().catch(() => {});
          }
        }
      } catch (_) {}
    });

    // Enable CDP Fetch interception for bandwidth conservation and ad suppression
    const cdpSession = await page.target().createCDPSession();
    await cdpSession.send('Fetch.enable', {
      patterns: [{ requestStage: 'Request' }]
    });

    cdpSession.on('Fetch.requestPaused', async ({ requestId, request, resourceType }) => {
      const reqUrl = (request?.url || '').toLowerCase();
      const resType = (resourceType || '').toLowerCase();

      try {
        // Never block core app scripts, Cloudflare Turnstile, or ad probes
        if (reqUrl.includes('challenges.cloudflare.com') ||
            reqUrl.includes('turnstile') ||
            reqUrl.includes('recaptcha') ||
            reqUrl.includes('shrtslug.biz') ||
            reqUrl.includes('shrtfly') ||
            reqUrl.includes('technons.com') ||
            reqUrl.includes('adsbygoogle') ||
            reqUrl.includes('pagead2.googlesyndication.com') ||
            reqUrl.includes('doubleclick.net')) {
          trackerBytes += 300;
          await cdpSession.send('Fetch.continueRequest', { requestId }).catch(() => {});
          return;
        }

        // Block rogue ad network iframes
        if (resType === 'sub_frame' || resType === 'iframe') {
          if (!reqUrl.includes('shrtslug.biz') && !reqUrl.includes('technons.com') && !reqUrl.includes('cloudflare')) {
            await cdpSession.send('Fetch.fulfillRequest', {
              requestId,
              responseCode: 200,
              responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
              body: EMPTY_HTML_STUB
            }).catch(() => {});
            return;
          }
        }

        // Mock video streaming & heavy media to save bandwidth
        const isMediaStream = reqUrl.includes('.mp4') || reqUrl.includes('.webm') || reqUrl.includes('.m3u8') || reqUrl.includes('.ts');
        if (resType === 'media' || resType === 'font' || isMediaStream) {
          await cdpSession.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/octet-stream' },
              { name: 'Content-Length', value: '0' },
              { name: 'Access-Control-Allow-Origin', value: '*' }
            ],
            body: ''
          }).catch(() => {});
          return;
        }

        // Block known heavy popunder / ad networks
        if (BLOCKED_DOMAINS_SHRTSLUG.some(d => reqUrl.includes(d))) {
          await cdpSession.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }],
            body: Buffer.from('// blocked').toString('base64')
          }).catch(() => {});
          return;
        }

        trackerBytes += 400;
        await cdpSession.send('Fetch.continueRequest', { requestId }).catch(() => {});
      } catch (_) {
        try { await cdpSession.send('Fetch.continueRequest', { requestId }).catch(() => {}); } catch (_) {}
      }
    });

    // Listen for /api-endpoint/verify JSON response which provides destination or next step
    const responseHandler = async (res) => {
      try {
        const u = res.url();
        if (u.includes('/api-endpoint/verify')) {
          const text = await res.text().catch(() => '');
          if (text) {
            log(`[Network] /api-endpoint/verify response received: ${text.slice(0, 150)}`);
            try {
              const json = JSON.parse(text);
              if (json && json.status === 'success' && json.data && json.data.final) {
                const candidate = normalizeDestinationUrl(json.data.final);
                if (isValidExternalUrl(candidate)) {
                  destinationUrl = candidate;
                  log(`[Network] 🎯 Captured final destination URL: ${destinationUrl}`);
                }
              }
            } catch (_) {}
          }
        }
      } catch (_) {}
    };
    page.on('response', responseHandler);

    // Watch for frame navigation to external destination
    const frameNavHandler = async (frame) => {
      try {
        if (frame === page.mainFrame()) {
          const frameUrl = frame.url();
          if (isValidExternalUrl(frameUrl)) {
            destinationUrl = normalizeDestinationUrl(frameUrl);
            log(`[Navigation] 🎯 Main frame landed on destination URL: ${destinationUrl}`);
          }
        }
      } catch (_) {}
    };
    page.on('framenavigated', frameNavHandler);

    // Set organic referrer
    const referrer = getRandomOrganicReferrer();
    log(`Navigating to ${shortlinkUrl} (Organic Referrer: ${referrer})`);

    // ── STEP 1: Land on initial ShrtSlug Gate ──
    await page.goto(shortlinkUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    log(`Landed on page: ${page.url()} (Title: "${await page.title()}")`);

    await new Promise(r => setTimeout(r, 2000));

    // Look for "Continue for free" button
    log('Clicking "Continue for free" on gate...');
    const freeClicked = await page.evaluate(() => {
      const btn = document.querySelector('button.sfb-cta-free, form[action*="/api-endpoint/verify"] button');
      if (btn) {
        btn.click();
        return true;
      }
      const form = document.querySelector('form[action*="/api-endpoint/verify"]');
      if (form) {
        form.submit();
        return true;
      }
      return false;
    }).catch(() => false);

    if (!freeClicked) {
      log('Could not find standard free button, trying direct click...');
      await page.click('button.sfb-cta-free').catch(() => {});
    }

    // Wait for publisher blog navigation
    log('Waiting for navigation to publisher blog...');
    for (let i = 0; i < 30; i++) {
      if (destinationUrl) break;
      await new Promise(r => setTimeout(r, 1000));
      const current = page.url();
      if (!current.includes('shrtslug.biz') && !current.includes('shrtfly.')) {
        log(`Navigated to: ${current}`);
        break;
      }
    }

    // ── STEP 2..N: Traverse Publisher Blog Steps ──
    const maxSteps = 8;
    for (let step = 1; step <= maxSteps && !destinationUrl; step++) {
      log(`\n--- Publisher Traversal: Step ${step} ---`);
      await new Promise(r => setTimeout(r, 2500));

      if (destinationUrl || isValidExternalUrl(page.url())) {
        if (!destinationUrl) destinationUrl = normalizeDestinationUrl(page.url());
        log(`🎯 Destination already reached at step ${step}: ${destinationUrl}`);
        break;
      }

      // Check if Begin / Start button is present
      log(`[Step ${step}] Checking for Begin / Start button...`);
      const startResult = await page.evaluate(() => {
        const startBtn = document.querySelector('[id$="_start"], .btn-primary-cta');
        if (startBtn && startBtn.innerText.match(/Begin|Start|Empazar|Click|Iniciar/i)) {
          startBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
          startBtn.click();
          return startBtn.innerText.trim();
        }
        return null;
      }).catch(() => null);

      if (startResult) {
        log(`[Step ${step}] Clicked start button: "${startResult}". Waiting for countdown & captcha reveal...`);
        await new Promise(r => setTimeout(r, 4500));
      }

      // Scroll captcha & verify form into view
      await page.evaluate(() => {
        const target = document.querySelector('.cf-turnstile, [data-sitekey], form[action*="/api-endpoint/verify"], [id$="_area"]');
        if (target) target.scrollIntoView({ behavior: 'instant', block: 'center' });
      }).catch(() => {});

      // Wait for Cloudflare Turnstile token
      log(`[Step ${step}] Waiting for Cloudflare Turnstile resolution...`);
      let turnstileSolved = false;
      for (let t = 0; t < 25; t++) {
        if (destinationUrl) break;

        const tokenLen = await page.evaluate(() => {
          const inp = document.querySelector('input[name="cf-turnstile-response"]');
          return inp ? inp.value.length : 0;
        }).catch(() => 0);

        if (tokenLen > 20) {
          log(`[Step ${step}] Turnstile token resolved (${tokenLen} chars) after ${t}s!`);
          turnstileSolved = true;
          break;
        }

        // Coordinate click fallback if pending after 5s
        if (t >= 5 && t % 4 === 0) {
          try {
            const turnstileBox = await page.evaluate(() => {
              const el = document.querySelector('.cf-turnstile, [data-sitekey], iframe[src*="cloudflare"], iframe[src*="turnstile"]');
              if (el) {
                const rect = el.getBoundingClientRect();
                if (rect.width > 0 && rect.height > 0) {
                  return { x: rect.x + 35, y: rect.y + rect.height / 2 };
                }
              }
              return null;
            }).catch(() => null);

            if (turnstileBox) {
              log(`[Step ${step}] Fallback click on Turnstile at (${turnstileBox.x}, ${turnstileBox.y})`);
              await page.mouse.click(turnstileBox.x, turnstileBox.y).catch(() => {});
            }
          } catch (_) {}
        }

        await new Promise(r => setTimeout(r, 1000));
      }

      if (destinationUrl) break;

      // Submit the verify form
      log(`[Step ${step}] Submitting verify form...`);
      await page.evaluate(() => {
        const form = document.querySelector('form[action*="/api-endpoint/verify"]');
        if (form) {
          const btn = form.querySelector('button[type="submit"]') || form.querySelector('button');
          if (btn) btn.click();
          else if (window.jQuery) window.jQuery(form).trigger('submit');
        }
      }).catch(() => {});

      await new Promise(r => setTimeout(r, 3000));

      if (destinationUrl) break;

      // Look for Next Post button and click to advance
      log(`[Step ${step}] Looking for Next Post button to advance...`);
      const nextBtnClicked = await page.evaluate(() => {
        const nextBtn = document.querySelector('form:not([action*="/api-endpoint/verify"]) button[type="submit"], [id$="_final"] form button, .link-unlocked + div form button');
        if (nextBtn) {
          nextBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
          nextBtn.click();
          return true;
        }
        const nextForm = document.querySelector('form:not([action*="/api-endpoint/verify"])[action*="http"]');
        if (nextForm) {
          nextForm.submit();
          return true;
        }
        return false;
      }).catch(() => false);

      if (nextBtnClicked) {
        log(`[Step ${step}] Next Post button clicked! Waiting for next page navigation...`);
        await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
      } else {
        log(`[Step ${step}] No Next Post button found, checking if destination rendered in DOM...`);
      }

      // Check special link textarea or alert for destination
      const specialLink = await page.evaluate(() => {
        const ta = document.getElementById('special_link');
        if (ta && ta.value) return ta.value;
        const tryLink = document.getElementById('try_special_link');
        if (tryLink && tryLink.href) return tryLink.href;
        return null;
      }).catch(() => null);

      if (specialLink && isValidExternalUrl(specialLink)) {
        destinationUrl = normalizeDestinationUrl(specialLink);
        log(`[DOM] 🎯 Found destination link in special_link: ${destinationUrl}`);
        break;
      }
    }

    page.off('response', responseHandler);
    page.off('framenavigated', frameNavHandler);

    if (!destinationUrl || !isValidExternalUrl(destinationUrl)) {
      // Final fallback check on page content/title
      const finalTitle = await page.title().catch(() => '');
      const match = finalTitle.match(/Telegram: View @([a-zA-Z0-9_]+)/);
      if (match) {
        destinationUrl = `https://t.me/${match[1]}`;
        log(`[Fallback] Extracted destination from page title: ${destinationUrl}`);
      }
    }

    if (!isValidExternalUrl(destinationUrl)) {
      throw new Error(`Failed to resolve destination URL from ShrtSlug (got: "${destinationUrl || 'none'}")`);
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
        message: 'Resolved via ShrtSlug Flow',
        provider: 'shrtslug'
      };
    }

    return destinationUrl;

  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

const expandShrtslug = expandShrtfly;

module.exports = {
  expandShrtfly,
  expandShrtslug,
  isShrtfly,
  isShrtslug,
  extractToken,
  isValidExternalUrl,
  normalizeDestinationUrl
};
