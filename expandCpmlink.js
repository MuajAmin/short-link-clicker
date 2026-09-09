/**
 * CPMLink Expansion Engine
 *
 * Automates resolution for CPMLink shortlinks:
 * (cpmlink.co / cpmlink.pro / cpmlink.net / cpm.link)
 *
 * Features:
 * - Bright Data Scraping Browser & Puppeteer Real Browser dynamic integration
 * - Automated countdown wait with human mouse movement simulation (visitor telemetry)
 * - Bandwidth-optimized CDP request interception (blocks streaming video & heavy ads)
 * - Popup & anti-adblock suppression (neutralizes window.open & popunders)
 * - Automatic token extraction & JSON redirect capture (/links/go2)
 * - Full proxy engine support (Scraping Browser, RainProxy, Bright ISP, Local, Direct)
 * - Bandwidth, latency, and duration metrics tracking
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const puppeteer = require('rebrowser-puppeteer-core');
const bdPool = require('./brightDataPool');
const providerManager = require('./providerManager');
const { applyBrowserGeoSpoof } = require('./geoSpoof');
const { applyBrowserStealth, getRandomChromeUA, getRandomAndroidUA } = require('./userAgent');
const { getRandomOrganicReferrer } = require('./referrer');
const { humanClick, humanMouseMove } = require('./humanInput');

const EMPTY_HTML_STUB = Buffer.from('<!DOCTYPE html><html><head></head><body></body></html>').toString('base64');

const BLOCKED_DOMAINS_CPM = [
  'doubleclick.net', 'googlesyndication.com', 'google-analytics.com',
  'adnxs.com', 'popcash.net', 'propellerads.com', 'exoclick.com',
  'adsterra.com', 'hilltopads.net', 'criteo.com', 'histats.com',
  'onclickalgo.com', 'trafficjunky.com', 'clickadu.com', 'adservice.google.com',
  'taboola.com', 'outbrain.com', 'mgid.com', 'appnexus.com',
  'clarity.ms', 'hotjar.com', 'newrelic.com', 'sentry.io',
  'popads.net', 'adcash.com', 'monetag.com', 'hilltopads.com',
  'juicyads.com', 'ero-advertising.com', 'trafficstars.com', 'tsyndicate.com',
  'zeroredirect1.com', 'exosrv.com', 'onclckbn.net', 'onetag-sys.com'
];

/**
 * Identify if a URL belongs to CPMLink
 */
function isCpmlink(url) {
  if (!url || typeof url !== 'string') return false;
  return /(?:cpmlink\.(?:co|pro|net)|cpm\.link)/i.test(url);
}

/**
 * Extract token from CPMLink URL
 */
function extractToken(url) {
  try {
    const match = url.match(/(?:cpmlink\.(?:co|pro|net)|cpm\.link)\/(?:links\/go2\/)?([a-zA-Z0-9_-]+)/i);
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
  if (!url.startsWith('http://') && !url.startsWith('https://')) return false;
  const lower = url.toLowerCase();
  if (lower.includes('cpmlink.') || lower.includes('cpm.link')) return false;
  if (lower.includes('chrome-error://') || lower.includes('about:blank')) return false;
  if (lower.includes('popcent.org') || lower.includes('aylink.co') || lower.includes('ppcnt.us')) return false;
  if (lower.includes('bildirim.link') || lower.includes('bildirim.')) return false;
  return true;
}

/**
 * Resolves intermediate notification/ad gates (e.g. bildirim.link) to genuine destination URL
 *
 * @param {string} gateUrl
 * @param {object} [customHeaders={}]
 * @returns {Promise<string|null>}
 */
async function resolveIntermediateGateUrl(gateUrl, customHeaders = {}) {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(gateUrl);
      const lib = parsed.protocol === 'https:' ? https : http;
      const reqHeaders = {
        'User-Agent': customHeaders['User-Agent'] || customHeaders['user-agent'] || 'Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.205 Mobile Safari/537.36',
        'Sec-CH-UA': customHeaders['Sec-CH-UA'] || '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
        'Sec-CH-UA-Mobile': customHeaders['Sec-CH-UA-Mobile'] || '?1',
        'Sec-CH-UA-Platform': customHeaders['Sec-CH-UA-Platform'] || '"Android"',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        ...customHeaders
      };

      const req = lib.get(gateUrl, { headers: reqHeaders, timeout: 12000 }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          let loc = res.headers.location;
          if (!loc.startsWith('http')) {
            loc = new URL(loc, gateUrl).href;
          }
          if (isValidExternalUrl(loc)) {
            return resolve(loc);
          }
          return resolve(resolveIntermediateGateUrl(loc, customHeaders));
        }

        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          const matchVar = body.match(/\burl\s*=\s*['"](https?:\/\/[^'"]+)['"]/i) ||
                           body.match(/let\s+url\s*=\s*['"](https?:\/\/[^'"]+)['"]/i) ||
                           body.match(/url\s*:\s*['"](https?:\/\/[^'"]+)['"]/i) ||
                           body.match(/window\.location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/i) ||
                           body.match(/window\.location\.replace\(['"](https?:\/\/[^'"]+)['"]\)/i);
          if (matchVar && isValidExternalUrl(matchVar[1])) {
            return resolve(matchVar[1]);
          }

          const matchMeta = body.match(/content=["']\d+;\s*url=([^"']+)["']/i);
          if (matchMeta && isValidExternalUrl(matchMeta[1])) {
            return resolve(matchMeta[1]);
          }

          const matchTg = body.match(/https?:\/\/t\.me\/[a-zA-Z0-9_+]+/i);
          if (matchTg && isValidExternalUrl(matchTg[0])) {
            return resolve(matchTg[0]);
          }

          resolve(null);
        });
      });

      req.on('error', () => resolve(null));
      req.on('timeout', () => { req.destroy(); resolve(null); });
    } catch (_) {
      resolve(null);
    }
  });
}

/**
 * Main CPMLink expansion function
 *
 * @param {string} shortlinkUrl
 * @param {object} [options={}]
 * @returns {Promise<string|object>}
 */
async function expandCpmlink(shortlinkUrl, options = {}) {
  const debug = options.debug ?? false;
  const log = (...args) => {
    if (debug) console.log('[CPMLink]', ...args);
  };

  const startTime = Date.now();
  const token = extractToken(shortlinkUrl);
  if (!token) {
    throw new Error(`Invalid CPMLink URL: ${shortlinkUrl}`);
  }

  const slotId = options.slotId || null;
  const excludeAccountIds = options.excludeAccountIds || [];
  const targetCountry = options.country || null;
  const engine = options.proxyEngine || providerManager.getProviderEngine('cpmlink');

  log(`🚀 Starting expansion for token: ${token} (${shortlinkUrl}) [Engine: ${engine}]`);

  // Acquire Scraping Browser configuration
  const sbrConfig = bdPool.getScrapingBrowserConfig(targetCountry, slotId, excludeAccountIds);
  if (!sbrConfig) {
    throw new Error('Bright Data Scraping Browser credentials are required for CPMLink');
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

    // Setup CDP Fetch interception to block heavy media/ads and save bandwidth
    const cdpSession = await page.createCDPSession();
    await applyBrowserGeoSpoof(page, cdpSession, sbrConfig.country || 'us');
    await applyBrowserStealth(page, sessionUa, cdpSession);

    await cdpSession.send('Fetch.enable', {
      patterns: [
        { requestStage: 'Request' },
        { requestStage: 'Response' }
      ]
    });

    cdpSession.on('Fetch.requestPaused', async (evt) => {
      const { requestId, request, resourceType, responseStatusCode, responseHeaders } = evt;

      // Strip internal Bright Data proxy signature headers
      if (responseStatusCode !== undefined) {
        try {
          if (responseHeaders && Array.isArray(responseHeaders)) {
            const hasBrd = responseHeaders.some(h => {
              const n = (h.name || '').toLowerCase();
              return n.startsWith('x-brd-') || n.startsWith('x-luminati-') || n === 'proxy-status';
            });
            if (hasBrd) {
              const cleaned = responseHeaders.filter(h => {
                const n = (h.name || '').toLowerCase();
                return !n.startsWith('x-brd-') && !n.startsWith('x-luminati-') && n !== 'proxy-status';
              });
              await cdpSession.send('Fetch.continueResponse', {
                requestId,
                responseCode: responseStatusCode,
                responseHeaders: cleaned
              }).catch(() => {});
              return;
            }
          }
          await cdpSession.send('Fetch.continueResponse', { requestId }).catch(() => {});
        } catch (_) {
          try { await cdpSession.send('Fetch.continueResponse', { requestId }).catch(() => {}); } catch (_) {}
        }
        return;
      }

      const reqUrl = (request?.url || '').toLowerCase();
      const resType = (resourceType || '').toLowerCase();

      try {
        // Never block verification / captcha / core app scripts
        if (reqUrl.includes('challenges.cloudflare.com') ||
            reqUrl.includes('recaptcha') ||
            reqUrl.includes('ajax.googleapis.com') ||
            reqUrl.includes('cpmlink.') ||
            reqUrl.includes('cpm.link')) {
          trackerBytes += 300;
          await cdpSession.send('Fetch.continueRequest', { requestId }).catch(() => {});
          return;
        }

        // Block rogue ad network iframes
        if (resType === 'sub_frame' || resType === 'iframe') {
          if (!reqUrl.includes('cpmlink.') && !reqUrl.includes('cpm.link')) {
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

        // Block known heavy ad networks
        if (BLOCKED_DOMAINS_CPM.some(d => reqUrl.includes(d))) {
          await cdpSession.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
            body: EMPTY_HTML_STUB
          }).catch(() => {});
          return;
        }

        trackerBytes += 500;
        await cdpSession.send('Fetch.continueRequest', { requestId }).catch(() => {});
      } catch (_) {
        try { await cdpSession.send('Fetch.continueRequest', { requestId }).catch(() => {}); } catch (_) {}
      }
    });

    const gateHeaders = {
      'User-Agent': sessionUa.userAgent,
      'Sec-CH-UA-Mobile': sessionUa.secChUaMobile || '?1',
      'Sec-CH-UA-Platform': sessionUa.secChUaPlatform || '"Android"'
    };
    if (sessionUa.secChUa) gateHeaders['Sec-CH-UA'] = sessionUa.secChUa;
    if (sessionUa.secChUaModel) gateHeaders['Sec-CH-UA-Model'] = sessionUa.secChUaModel;
    if (sessionUa.secChUaPlatformVersion) gateHeaders['Sec-CH-UA-Platform-Version'] = sessionUa.secChUaPlatformVersion;

    // Listen for /links/go2 AJAX response which provides the destination link or gate
    const responseHandler = async (res) => {
      try {
        const u = res.url();
        if (u.includes('/links/go2') || u.includes('/links/go')) {
          const text = await res.text().catch(() => '');
          if (text) {
            log(`[Network] /links/go response received: ${text.slice(0, 100)}`);
            try {
              const json = JSON.parse(text);
              if (json && json.url) {
                if (isValidExternalUrl(json.url)) {
                  destinationUrl = json.url;
                  log(`[Network] Captured direct destination URL: ${destinationUrl}`);
                } else if (json.url.includes('bildirim.link') || json.url.includes('bildirim.')) {
                  log(`[Network] Captured intermediate gate: ${json.url}. Resolving genuine target with Android headers...`);
                  const resolved = await resolveIntermediateGateUrl(json.url, gateHeaders);
                  if (resolved && isValidExternalUrl(resolved)) {
                    destinationUrl = resolved;
                    log(`[Network] 🎯 Resolved final destination URL via gate: ${destinationUrl}`);
                  }
                }
              }
            } catch (_) {}
          }
        }
      } catch (_) {}
    };
    page.on('response', responseHandler);

    // Also watch for frame navigation to external destination
    const frameNavHandler = async (frame) => {
      try {
        if (frame === page.mainFrame()) {
          const frameUrl = frame.url();
          if (isValidExternalUrl(frameUrl)) {
            destinationUrl = frameUrl;
            log(`[Navigation] Main frame landed on destination URL: ${destinationUrl}`);
          } else if (frameUrl.includes('bildirim.link') || frameUrl.includes('bildirim.')) {
            log(`[Navigation] Main frame landed on gate: ${frameUrl}. Resolving genuine target...`);
            const resolved = await resolveIntermediateGateUrl(frameUrl, gateHeaders);
            if (resolved && isValidExternalUrl(resolved)) {
              destinationUrl = resolved;
              log(`[Navigation] 🎯 Resolved final destination URL via gate: ${destinationUrl}`);
            }
          }
        }
      } catch (_) {}
    };
    page.on('framenavigated', frameNavHandler);

    // Set organic referrer
    const referrer = getRandomOrganicReferrer();
    log(`Navigating to ${shortlinkUrl} (Organic Referrer: ${referrer})`);

    await page.goto(shortlinkUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    const currentUrl = page.url();
    log(`Landed on page: ${currentUrl} (Title: "${await page.title()}")`);

    // Check countdown duration
    const waitSeconds = await page.evaluate(() => {
      const btn = document.getElementById('continueButton');
      if (btn) {
        return parseInt(btn.getAttribute('data-second'), 10) || 9;
      }
      return 9;
    }).catch(() => 9);
    log(`Countdown timer duration: ${waitSeconds}s`);

    // Simulate authentic mobile user activity: touchstart, touchmove, touchend, touchscreen tap, and scroll
    const maxX = Math.max(160, (sessionUa.viewport?.width || 360) - 40);
    const maxY = Math.max(240, (sessionUa.viewport?.height || 640) - 80);
    const countdownEndTime = Date.now() + (waitSeconds + 1.5) * 1000;
    while (Date.now() < countdownEndTime && !destinationUrl) {
      try {
        const randX = Math.floor(Math.random() * maxX) + 20;
        const randY = Math.floor(Math.random() * maxY) + 20;

        await page.evaluate((x, y) => {
          try {
            const touch = new Touch({
              identifier: Date.now(),
              target: document.body,
              clientX: x,
              clientY: y,
              screenX: x,
              screenY: y,
              pageX: x,
              pageY: y
            });
            const touchStart = new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [touch] });
            document.dispatchEvent(touchStart);

            const touchMove = new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [touch] });
            document.dispatchEvent(touchMove);

            const touchEnd = new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [] });
            document.dispatchEvent(touchEnd);

            window.scrollBy(0, Math.floor(Math.random() * 30) - 15);
          } catch (_) {}
        }, randX, randY).catch(() => {});

        if (page.touchscreen && typeof page.touchscreen.tap === 'function') {
          await page.touchscreen.tap(randX, randY).catch(() => {});
        }
      } catch (_) {}
      await new Promise(r => setTimeout(r, 1100));
    }

    // Wait for continueButton to be ready (btn-go or not disabled)
    log('Waiting for continueButton activation...');
    try {
      await page.waitForFunction(() => {
        const btn = document.getElementById('continueButton');
        return btn && (btn.classList.contains('btn-go') || !btn.classList.contains('disabled'));
      }, { timeout: 15000, polling: 500 });
      log('continueButton is ACTIVE!');
    } catch (e) {
      log('waitForFunction notice:', e.message);
    }

    // Click / tap on continueButton
    if (!destinationUrl) {
      log('Performing click / tap on #continueButton...');
      try {
        const btnBox = await page.$('#continueButton');
        if (btnBox) {
          const box = await btnBox.boundingBox();
          if (box && page.touchscreen && typeof page.touchscreen.tap === 'function') {
            await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
          }
        }
      } catch (_) {}

      await page.evaluate(() => {
        const btn = document.getElementById('continueButton');
        if (btn) btn.click();
      }).catch(() => {});
    }

    // Wait for link resolution (poll up to 25s)
    log('Waiting for destination link resolution...');
    for (let i = 0; i < 25; i++) {
      if (destinationUrl) break;

      // If not resolved after 4s, trigger re-click
      if (i === 4 && !destinationUrl) {
        await page.evaluate(() => {
          const btn = document.getElementById('continueButton');
          if (btn && (btn.classList.contains('btn-go') || !btn.classList.contains('disabled'))) {
            btn.click();
          }
        }).catch(() => {});
      }

      // Check if main onclick has destination URL
      try {
        const mainOnClick = await page.evaluate(() => {
          const main = document.getElementById('main');
          return main ? main.getAttribute('onclick') : null;
        });
        if (mainOnClick && mainOnClick.includes('http')) {
          const match = mainOnClick.match(/https?:\/\/[^"'\s]+/);
          if (match) {
            if (isValidExternalUrl(match[0])) {
              destinationUrl = match[0];
              log(`[DOM] Found destination URL on #main onclick: ${destinationUrl}`);
              break;
            } else if (match[0].includes('bildirim.link') || match[0].includes('bildirim.')) {
              log(`[DOM] Found intermediate gate on #main onclick: ${match[0]}`);
              const resolved = await resolveIntermediateGateUrl(match[0], gateHeaders);
              if (resolved && isValidExternalUrl(resolved)) {
                destinationUrl = resolved;
                log(`[DOM] 🎯 Resolved final destination URL via gate: ${destinationUrl}`);
                break;
              }
            }
          }
        }
      } catch (_) {}

      await new Promise(r => setTimeout(r, 1000));
    }

    page.off('response', responseHandler);
    page.off('framenavigated', frameNavHandler);

    if (!isValidExternalUrl(destinationUrl)) {
      throw new Error(`Failed to resolve valid external destination URL from CPMLink (got: "${destinationUrl || 'none'}")`);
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
        message: 'Resolved via CPMLink Flow',
        provider: 'cpmlink'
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
  expandCpmlink,
  isCpmlink,
  extractToken,
  isValidExternalUrl,
  resolveIntermediateGateUrl
};
