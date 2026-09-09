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
const { applyBrowserGeoSpoof } = require('./geoSpoof');
const { applyBrowserStealth, getRandomChromeUA, getRandomAndroidUA } = require('./userAgent');
const { getRandomOrganicReferrer } = require('./referrer');
const { warmBrowserSession } = require('./browserWarming');

const SMART_AD_SCRIPT_STUB = 'window.google_ad_client=1;window.googletag={cmd:[],pubads:()=>({addEventListener:()=>{},enableSingleRequest:()=>{}}),enableServices:()=>{}};window.adblock=false;';
const TRANSPARENT_1PX_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const EMPTY_HTML_STUB = Buffer.from('<!DOCTYPE html><html><head></head><body></body></html>').toString('base64');

const BLOCKED_DOMAINS_OUO = [
  'doubleclick.net', 'googlesyndication.com', 'google-analytics.com',
  'adnxs.com', 'popcash.net', 'propellerads.com', 'exoclick.com',
  'adsterra.com', 'hilltopads.net', 'yandex.ru', 'criteo.com',
  'histats.com', 'onclickalgo.com', 'trafficjunky.com', 'clickadu.com',
  'adservice.google.com', 'taboola.com', 'outbrain.com', 'mgid.com',
  'criteo.net', 'appnexus.com', 'amazon-adsystem.com', 'rubiconproject.com',
  'pubmatic.com', 'casalemedia.com', 'facebook.net', 'connect.facebook.net',
  'clarity.ms', 'hotjar.com', 'newrelic.com', 'sentry.io', 'mixpanel.com',
  'connatix.com', 'anyclip.com', 'primis.tech', 'vidazoo.com', 'playwire.com',
  'jwplayer.com', 'dailymotion.com', 'vimeo.com', 'popads.net', 'adcash.com',
  'monetag.com', 'hilltopads.com', 'juicyads.com', 'ero-advertising.com',
  'trafficstars.com', 'tsyndicate.com', 'zeroredirect1.com', 'exosrv.com',
  'fonts.googleapis.com', 'fonts.gstatic.com',
  'onclckbn.net', 'onclck', 'onclick', 'onetag-sys.com', 'onetag.com',
  'uuidksinc.net', 'adexchangerapid.com', 'adexchanger.com',
  'aads.com', 'a-ads.com', 'displayvertising.com', 'runative-syndicate.com',
  'runative.com', 'pubadx.one', 'adskeeper.com', 'acscdn.com',
  'adsco.re', 'ay267.com', 'bblaa.com', 'luugy.com', 'alwingulla.com',
  'rtbhouse.com', 'smartadserver.com', 'creativecdn.com', 'bidswitch.net',
  'openx.net', 'ad-delivery.net', 'trafficfactory.biz'
];

const BLOCKED_PATTERNS_OUO = [
  /\/ads?\//i, /\/pagead\//i, /\/adservice\//i, /\/gpt\//i,
  /prebid/i, /analytics/i, /tracking/i, /telemetry/i,
  /pixel/i, /beacon/i, /sponsor/i, /popunder/i, /video/i, /stream/i
];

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

const AD_REDIRECT_DOMAINS = [
  'onclckbn.net', 'onclck', 'onclick', 'onetag-sys.com', 'onetag.com',
  'uuidksinc.net', 'adexchangerapid.com', 'adexchanger.com',
  'aads.com', 'a-ads.com', 'displayvertising.com', 'runative-syndicate.com',
  'runative.com', 'pubadx.one', 'adskeeper.com', 'acscdn.com',
  'adsco.re', 'excavatenearbywand.com', 'cuplikenominee.com',
  'walnutneckvariability.com', 'coosync.com', 'adscholars.com',
  'doubleclick.net', 'googlesyndication.com', 'google-analytics.com',
  'popcash.net', 'propellerads.com', 'exoclick.com', 'adsterra.com',
  'hilltopads.net', 'hilltopads.com', 'yandex.ru', 'criteo.com', 'criteo.net',
  'histats.com', 'trafficjunky.com', 'clickadu.com', 'monetag.com',
  'adcash.com', 'popads.net', 'lasedtyponym.cyou', 'bulkagelycium.cfd',
  'kbos.net', 'ay267.com', 'bblaa.com', 'luugy.com', 'alwingulla.com',
  'rtbhouse.com', 'smartadserver.com', 'creativecdn.com', 'bidswitch.net',
  'rubiconproject.com', 'casalemedia.com', 'openx.net', 'pubmatic.com',
  'adnxs.com', 'appnexus.com', 'amazon-adsystem.com', 'taboola.com',
  'outbrain.com', 'mgid.com', 'trafficstars.com', 'tsyndicate.com',
  'zeroredirect1.com', 'exosrv.com', 'ad-delivery.net', 'trafficfactory.biz'
];

function isAdRedirectUrl(url) {
  if (!url || typeof url !== 'string') return true;
  const lower = url.toLowerCase();
  if (AD_REDIRECT_DOMAINS.some(d => lower.includes(d))) return true;
  // Keyword and query parameter checks common to ad networks, bidding exchanges, and user syncing
  if (
    lower.includes('check.html') ||
    lower.includes('/sn/pr/') ||
    lower.includes('/sn/ps/') ||
    lower.includes('/sn/c?') ||
    lower.includes('/usync') ||
    lower.includes('/usersync') ||
    lower.includes('remote_uid=') ||
    lower.includes('sync_id=') ||
    lower.includes('pubid=') ||
    lower.includes('spot_id=') ||
    lower.includes('idzone=') ||
    lower.includes('ad_tags=') ||
    lower.includes('zoneid=') ||
    lower.includes('data=eyj') ||
    lower.includes('/match/') ||
    lower.includes('popunder') ||
    lower.includes('pop_tag') ||
    (lower.includes('source_id=') && lower.includes('source_type=')) ||
    (lower.includes('traffic') && lower.includes('ad'))
  ) return true;
  return false;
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
  // Reject ad networks and popunder redirects
  if (isAdRedirectUrl(trimmed)) return false;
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

  const sessionUa = options.uaConfig || getRandomAndroidUA();
  log(`[Fingerprint] Device: ${sessionUa.deviceLabel || 'Android Mobile'} (${sessionUa.deviceModel || 'Android'}) | Screen: ${sessionUa.screen?.width}x${sessionUa.screen?.height} | Viewport: ${sessionUa.viewport?.width}x${sessionUa.viewport?.height} (Scale: ${sessionUa.viewport?.deviceScaleFactor}) | Mem: ${sessionUa.deviceMemory}GB | Cores: ${sessionUa.hardwareConcurrency}`);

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
        connErr.message.includes('403') ||
        connErr.message.includes('Unexpected server response') ||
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
        deviceScaleFactor: sessionUa.viewport.deviceScaleFactor || (sessionUa.isMobile ? 3 : 1),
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

    // Setup CDP Fetch interception to block ads, trackers, and images to save bandwidth
    const cdpSession = await page.createCDPSession();

    // Anti-Detection: Timezone, Locale & Stealth Spoofing matching SBR country
    await applyBrowserGeoSpoof(page, cdpSession, sbrConfig.country || 'us');
    await applyBrowserStealth(page, sessionUa, cdpSession);

    await cdpSession.send('Fetch.enable', {
      patterns: [
        { requestStage: 'Request' },
        { requestStage: 'Response' }
      ]
    });

    const BLOCKED_PATTERNS = [
      'doubleclick.net', 'googlesyndication.com', 'google-analytics.com',
      'adnxs.com', 'popcash.net', 'propellerads.com', 'exoclick.com',
      'adsterra.com', 'hilltopads.net', 'yandex.ru', 'criteo.com',
      'histats.com', 'onclickalgo.com', 'trafficjunky.com', 'clickadu.com'
    ];

    cdpSession.on('Fetch.requestPaused', async (evt) => {
      const { requestId, request, resourceType, responseStatusCode, responseHeaders } = evt;

      // ── Response Stage: Strip Bright Data proxy signature headers ──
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
        // 1. NEVER block: Cloudflare Turnstile, challenges & Captcha providers
        const isVerification = reqUrl.includes('challenges.cloudflare.com') ||
          reqUrl.includes('cloudflare.com/cdn-cgi/challenge-platform') ||
          reqUrl.includes('recaptcha') ||
          reqUrl.includes('google.com/recaptcha') ||
          reqUrl.includes('gstatic.com/recaptcha') ||
          reqUrl.includes('hcaptcha.com');

        if (isVerification) {
          trackerBytes += 500;
          await cdpSession.send('Fetch.continueRequest', { requestId }).catch(() => {});
          return;
        }

        // 1b. Main document requests (block rogue popunder navigations to ad networks)
        if (resType === 'document') {
          if (isAdRedirectUrl(reqUrl) || BLOCKED_DOMAINS_OUO.some(d => reqUrl.includes(d))) {
            log(`[AdBlock] Blocked rogue top-level document navigation to ad: ${reqUrl.substring(0, 100)}`);
            await cdpSession.send('Fetch.fulfillRequest', {
              requestId,
              responseCode: 200,
              responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
              body: EMPTY_HTML_STUB
            }).catch(() => {});
            return;
          }
          trackerBytes += 1000;
          await cdpSession.send('Fetch.continueRequest', { requestId }).catch(() => {});
          return;
        }

        // 2. Block third-party ad iframes (replace with empty HTML) — but NEVER block captcha frames!
        if (resType === 'sub_frame' || resType === 'iframe') {
          if (!reqUrl.includes('ouo.io') && !reqUrl.includes('ouo.press') && !isVerification) {
            await cdpSession.send('Fetch.fulfillRequest', {
              requestId,
              responseCode: 200,
              responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
              body: EMPTY_HTML_STUB
            }).catch(() => {});
            return;
          }
        }

        // 3. Mock ALL media (video/audio streams) and fonts (0 bandwidth + safe from adblock detectors)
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

        const isAdDomain = BLOCKED_DOMAINS_OUO.some(d => reqUrl.includes(d));
        const isAdPattern = BLOCKED_PATTERNS_OUO.some(p => p.test(reqUrl));

        // 4. Smart mock ad scripts (stub response — 0 bandwidth + satisfies anti-adblockers)
        if (resType === 'script' && (isAdDomain || isAdPattern)) {
          await cdpSession.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/javascript' },
              { name: 'Access-Control-Allow-Origin', value: '*' }
            ],
            body: Buffer.from(SMART_AD_SCRIPT_STUB).toString('base64')
          }).catch(() => {});
          return;
        }

        // 5. Smart mock ad XHR / fetch
        if ((resType === 'xhr' || resType === 'fetch') && (isAdDomain || isAdPattern)) {
          await cdpSession.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/json' },
              { name: 'Access-Control-Allow-Origin', value: '*' }
            ],
            body: Buffer.from('{"status":"ok","success":true}').toString('base64')
          }).catch(() => {});
          return;
        }

        // 6. Block/mock images (except Cloudflare/Turnstile)
        if (resType === 'image') {
          // Return 1x1 transparent GIF (prevents ERR_BLOCKED_BY_CLIENT & anti-adblock detection)
          await cdpSession.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: 'image/gif' },
              { name: 'Access-Control-Allow-Origin', value: '*' }
            ],
            body: TRANSPARENT_1PX_GIF.toString('base64')
          }).catch(() => {});
          return;
        }

        trackerBytes += 400;
        await cdpSession.send('Fetch.continueRequest', { requestId }).catch(() => {});
      } catch (_) {
        try { await cdpSession.send('Fetch.continueRequest', { requestId }).catch(() => {}); } catch (_) {}
      }
    });

    // Anti-Detection: Browser Profile Warming (Seeds cookies, history, cache before shortlink)
    // SBR is a managed cloud browser where every byte is metered.
    // Bypass warming on SBR by default to save 10-15 MB per click (enabled only with WARM_SBR=true)
    const shouldWarmSbr = process.env.WARM_SBR === 'true' || (process.env.WARM_BROWSER === 'true' && !options.skipWarm);
    if (shouldWarmSbr) {
      await warmBrowserSession(page, {
        count: options.warmCount || 1,
        minDwell: options.warmMinDwell || 1000,
        maxDwell: options.warmMaxDwell || 2500,
        log
      });
    } else {
      log(`⚡ [BW-Save] Bypassing browser warming on Scraping Browser (saved ~10MB SBR bandwidth)`);
    }

    // Step 1: Navigate to initial shortlink
    const initialUrl = `https://ouo.io/${token}`;
    log(`[Step 1] Navigating to ${initialUrl}...`);
    const organicReferer = getRandomOrganicReferrer(initialUrl);
    if (organicReferer) {
      log(`[Step 1] Organic referrer selected: ${organicReferer}`);
    }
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
        } else if (i >= 4) {
          // ouo.io Step 2 timer is 3 seconds; if button is active and timer ended, proceed without waiting for dummy x-token
          getLinkReady = true;
          log(`[Step 2] "GET LINK" button is ready (countdown finished after ${i}s)`);
          break;
        } else {
          log(`[Step 2] "GET LINK" button active, waiting for countdown... (${i}s)`);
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
    let nestedOuoUrl = null;
    let isServerRedirectConfirmed = false;

    const frameNavHandler = (frame) => {
      try {
        if (frame === page.mainFrame()) {
          if (isServerRedirectConfirmed) return;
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

        // 1. Capture 3xx redirect Location header (MUST originate from ouo.io form submission)
        if (status >= 300 && status < 400 && locationHeader) {
          const reqUrl = (response.url() || '').toLowerCase();
          if ((reqUrl.includes('ouo.io') || reqUrl.includes('ouo.press')) &&
              (reqUrl.includes('xreallcy') || reqUrl.includes('/go/'))) {
            const trimmedLoc = locationHeader.trim();
            if (isValidExternalUrl(trimmedLoc)) {
              capturedDestUrl = trimmedLoc;
              isServerRedirectConfirmed = true;
              log(`[Step 3] Captured genuine destination URL via ouo server redirect (HTTP ${status}): ${trimmedLoc}`);
            } else if (isOuoDomain(trimmedLoc)) {
              nestedOuoUrl = trimmedLoc;
              isServerRedirectConfirmed = true;
              log(`[Step 3] Captured nested ouo destination via server redirect (HTTP ${status}): ${trimmedLoc}`);
            }
          }
        }

        // 2. Capture main frame 200 navigation response only if server redirect not yet confirmed and URL is valid external
        if (status === 200 && !isServerRedirectConfirmed) {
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
      const form = document.querySelector('#form-go') || document.querySelector('#form-captcha') || document.querySelector('form');
      if (form) {
        // Direct prototype submit bypasses hijacked ad onclick event listeners on buttons
        HTMLFormElement.prototype.submit.call(form);
      } else {
        const btn = document.querySelector('#btn-main, button[type=submit], input[type=submit]');
        if (btn) btn.click();
      }
    });

    await navFinal;

    // Settle destination URL with listeners active (handles delayed 302 redirects and meta-refreshes)
    let destinationUrl = page.url();
    const waitDeadline = Date.now() + 12000;
    while (Date.now() < waitDeadline) {
      if (isServerRedirectConfirmed && capturedDestUrl && isValidExternalUrl(capturedDestUrl)) {
        destinationUrl = capturedDestUrl;
        log(`[Step 3] Destination URL confirmed via ouo server redirect: ${destinationUrl}`);
        break;
      }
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

      // If server confirmed redirect to a nested ouo link, stop waiting for ads to appear
      if (isServerRedirectConfirmed && nestedOuoUrl) {
        log(`[Step 3] Nested ouo link confirmed by server (${nestedOuoUrl}), proceeding...`);
        break;
      }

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

    // Check for nested ouo link (e.g. ouo.io/HY9WcB -> ouo.io/brscUuf -> https://t.me/...)
    const candidateNestedOuo = nestedOuoUrl || (isOuoDomain(destinationUrl) && extractToken(destinationUrl) !== token ? destinationUrl : null);
    if (!isValidExternalUrl(destinationUrl) && candidateNestedOuo && (options._depth || 0) < 2) {
      log(`[Step 3] Shortlink is nested (${shortlinkUrl} -> ${candidateNestedOuo}). Resolving nested link...`);
      try {
        if (page) await page.close().catch(() => {});
        if (browser) await browser.close().catch(() => {});
      } catch (_) {}
      page = null;
      browser = null;
      return await expandOuo(candidateNestedOuo, {
        ...options,
        _depth: (options._depth || 0) + 1
      });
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
