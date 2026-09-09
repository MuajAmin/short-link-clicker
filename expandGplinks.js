/**
 * GPLinks Expansion Engine
 *
 * Automates the complete 3-phase resolution flow for GPLinks (gplinks.co / gplinks.com):
 * Phase 1: Subscription Gate Bypass (Navigate directly via ?skip_sub=1 to publisher article)
 * Phase 2: Publisher Blog Countdown Flow (Handles Step 1..3 verify & continue countdowns via DOM)
 * Phase 3: Final GPLinks Page with Cloudflare Turnstile solver, countdown & Get Link extraction
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { connect } = require('puppeteer-real-browser');
const bdPool = require('./brightDataPool');
const { applyBrowserGeoSpoof } = require('./geoSpoof');
const { applyBrowserStealth, getRandomChromeUA, getRandomAndroidUA } = require('./userAgent');
const { getRandomOrganicReferrer } = require('./referrer');
const { warmBrowserSession } = require('./browserWarming');
const { humanClick, humanMouseMove } = require('./humanInput');

const PROXIES_FILE = path.join(__dirname, 'proxies.txt');

// 1x1 transparent GIF buffer for mocking ad tracking pixels (0 proxy bandwidth)
const TRANSPARENT_1PX_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
);

// Lightweight JavaScript stub returned in place of heavy ad SDKs (Google Ads, Prebid, etc.)
// Prevents anti-adblocker onerror triggers while consuming 0 bytes of external bandwidth.
const SMART_AD_SCRIPT_STUB = [
  'window.canRunAds = true;',
  'window.isAdBlockActive = false;',
  'window.adsbygoogle = window.adsbygoogle || [];',
  'window.adsbygoogle.loaded = true;',
  'if (!window.adsbygoogle.push) { window.adsbygoogle.push = function() { return 1; }; }',
  'window.googletag = window.googletag || {',
  '  cmd: [],',
  '  pubads: function() {',
  '    return {',
  '      addEventListener: function() {},',
  '      enableSingleRequest: function() {},',
  '      setTargeting: function() {},',
  '      collapseEmptyDivs: function() {}',
  '    };',
  '  },',
  '  enableServices: function() {}',
  '};',
  'window.pbjs = window.pbjs || {',
  '  que: [],',
  '  requestBids: function(cb) { if (cb && cb.bidsBackHandler) cb.bidsBackHandler(); }',
  '};'
].join('\n');


/**
 * Locate Chrome / Chromium executable (prefer non-snap Google Chrome)
 */
function getChromePath() {
  const candidates = [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ];
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return undefined;
}

/**
 * Query Bright Data superproxy for IP/geo metadata without consuming traffic
 */
function fetchProxyIpInfo(proxy) {
  if (!proxy || !proxy.host) return Promise.resolve(null);
  return new Promise((resolve) => {
    const auth = proxy.username && proxy.password
      ? 'Basic ' + Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64')
      : null;
    const req = http.request({
      host: proxy.host,
      port: proxy.port,
      path: 'http://lumtest.com/myip.json',
      headers: Object.assign({ 'Host': 'lumtest.com' }, auth ? { 'Proxy-Authorization': auth } : {}),
      timeout: 4000
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 400) {
          const errMsg = res.headers['x-brd-err-msg'] || res.headers['x-brd-error'] || data.trim() || `HTTP ${res.statusCode}`;
          resolve({
            error: errMsg,
            statusCode: res.statusCode,
            isSuspended: String(errMsg).toLowerCase().includes('suspended') || res.statusCode === 407
          });
          return;
        }
        try {
          resolve(JSON.parse(data));
        } catch (_) {
          resolve(null);
        }
      });
    });
    req.on('error', (err) => resolve({ error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ error: 'Proxy IP check timed out' }); });
    req.end();
  });
}

/**
 * Load proxy from Bright Data pool first, then fall back to proxies.txt
 */
function getProxy(targetCountry = null, slotId = null, excludeAccountIds = []) {
  const poolProxy = bdPool.getProxyConfig(targetCountry, slotId, excludeAccountIds);
  if (poolProxy) return poolProxy;

  // Fallback to proxies.txt file
  try {
    if (!fs.existsSync(PROXIES_FILE)) return { proxy: null, source: 'direct', country: 'DIRECT', sessionId: 'none', accountId: null };
    const lines = fs.readFileSync(PROXIES_FILE, 'utf-8').split('\n');
    const proxies = [];

    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;

      const atMatch = line.replace(/^https?:\/\//, '').match(/^(.+?):(.+?)@(.+?):(\d+)$/);
      if (atMatch) {
        proxies.push({ username: atMatch[1], password: atMatch[2], host: atMatch[3], port: parseInt(atMatch[4], 10) });
      } else {
        const parts = line.replace(/^https?:\/\//, '').split(':');
        if (parts.length === 2) {
          proxies.push({ host: parts[0], port: parseInt(parts[1], 10) });
        } else if (parts.length === 4) {
          proxies.push({ host: parts[0], port: parseInt(parts[1], 10), username: parts[2], password: parts[3] });
        }
      }
    }

    if (proxies.length > 0) {
      const picked = proxies[Math.floor(Math.random() * proxies.length)];
      return { proxy: picked, source: 'proxies.txt', country: 'PROXY_FILE', sessionId: 'manual', accountId: null };
    }
  } catch (_) {}

  return { proxy: null, source: 'direct', country: 'DIRECT', sessionId: 'none', accountId: null };
}

/**
 * Load Bright Data Scraping Browser (Browser API) WebSocket configuration from pool
 */
function getScrapingBrowserConfig(targetCountry = null, slotId = null, excludeAccountIds = []) {
  return bdPool.getScrapingBrowserConfig(targetCountry, slotId, excludeAccountIds);
}

/**
 * Expands a GPLinks URL to its final destination URL
 * @param {string} shortlinkUrl
 * @param {object} options
 * @param {boolean} [options.debug=false] - Enable verbose logging
 * @param {object} [options.proxy] - Optional custom proxy configuration
 * @param {boolean} [options.fullResult=false] - Return object with destinationUrl and proxyDetails
 * @param {object} [options.context] - Mutable context object to populate proxy details
 * @returns {Promise<string|object>} final destination URL or result object
 */
async function expandGplinks(shortlinkUrl, options = {}) {
  const debug = options.debug ?? false;
  const slotId = options.slotId || null;
  const slotTag = slotId ? ` [Slot #${slotId}]` : '';
  const log = (...args) => {
    if (debug) console.log(`[GPLinks]${slotTag}`, ...args);
  };

  const excludeAccountIds = options.excludeAccountIds || [];
  let engineMode = (options.mode || process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();
  // GPLinks requires Scraping Browser to solve Cloudflare Turnstile in Phase 3
  if (engineMode === 'dual' || engineMode === 'local' || engineMode === 'proxy') {
    engineMode = 'scraping_browser';
  }
  const targetCountry = options.country || null;
  let sbrConfig = engineMode === 'scraping_browser' ? getScrapingBrowserConfig(targetCountry, slotId, excludeAccountIds) : null;
  let isScrapingBrowser = engineMode === 'scraping_browser' && !!sbrConfig;

  // Fallback to Local Chromium if Scraping Browser credentials/accounts unavailable
  if (engineMode === 'scraping_browser' && !sbrConfig) {
    log('[Engine] Scraping Browser unavailable, falling back to Local Chromium + ISP Proxy');
    isScrapingBrowser = false;
  }

  const sessionUa = options.uaConfig || getRandomAndroidUA();
  log(`[Fingerprint] Device: ${sessionUa.deviceLabel || 'Android Mobile'} (${sessionUa.deviceModel || 'Android'}) | Screen: ${sessionUa.screen?.width}x${sessionUa.screen?.height} | Viewport: ${sessionUa.viewport?.width}x${sessionUa.viewport?.height} (Scale: ${sessionUa.viewport?.deviceScaleFactor}) | Mem: ${sessionUa.deviceMemory}GB | Cores: ${sessionUa.hardwareConcurrency}`);

  let proxyResult;
  let proxy;
  let ipInfoPromise = Promise.resolve(null);

  const proxyDetails = {
    country: 'ANY',
    countryCode: 'ANY',
    ip: 'Pending...',
    city: '',
    region: '',
    isp: isScrapingBrowser ? 'Bright Data Scraping Browser' : '',
    sessionId: '',
    source: isScrapingBrowser ? sbrConfig.source : 'Direct',
    accountId: isScrapingBrowser ? sbrConfig.accountId : null,
    accountName: isScrapingBrowser ? sbrConfig.accountName : null,
    mode: isScrapingBrowser ? 'scraping_browser' : 'local',
    engine: isScrapingBrowser ? 'Browser API' : 'Proxy',
    device: sessionUa.deviceLabel || 'Android (Mobile)',
    deviceType: 'Android'
  };

  if (isScrapingBrowser) {
    proxyDetails.country = sbrConfig.country;
    proxyDetails.countryCode = sbrConfig.country;
    proxyDetails.sessionId = sbrConfig.sessionId;
    log(`[Engine] Using Bright Data Scraping Browser API (WebSocket CDP) [${sbrConfig.accountName}]`);
  } else {
    log(`[Engine] Using Local Chromium + Real-Browser + ISP Proxy`);
    if (options.proxy) {
      proxyResult = { proxy: options.proxy, source: 'custom', country: 'CUSTOM', sessionId: 'custom', accountId: null };
    } else {
      proxyResult = await bdPool.getValidatedProxyConfig(targetCountry, slotId, excludeAccountIds, 3, 5000);
      if (!proxyResult) {
        log(`[Engine] ⚠️ Pre-flight check failed for all candidate accounts; falling back to standard selection.`);
        proxyResult = getProxy(targetCountry, slotId, excludeAccountIds);
      } else {
        log(`[Engine] ⚡ Pre-flight proxy check PASSED in ${proxyResult.preflight?.latencyMs || 0}ms [${proxyResult.accountName}] (IP: ${proxyResult.preflight?.data?.ip || 'Verified'})`);
      }
    }
    proxy = proxyResult ? proxyResult.proxy : null;
    proxyDetails.country = proxyResult?.country || 'ANY';
    proxyDetails.countryCode = proxyResult?.country || 'ANY';
    proxyDetails.sessionId = proxyResult?.sessionId || '';
    proxyDetails.source = proxyResult?.source || 'Direct';
    proxyDetails.accountId = proxyResult?.accountId || null;
    proxyDetails.accountName = proxyResult?.accountName || null;

    if (proxyResult?.preflight?.data) {
      const info = proxyResult.preflight.data;
      if (info.ip) proxyDetails.ip = info.ip;
      if (info.country) proxyDetails.countryCode = info.country;
      if (info.geo && info.geo.city) proxyDetails.city = info.geo.city;
      if (info.geo && info.geo.region_name) proxyDetails.region = info.geo.region_name;
      if (info.asn && info.asn.org_name) proxyDetails.isp = info.asn.org_name;
      ipInfoPromise = Promise.resolve(info);
    } else {
      // Fallback background fetch external IP metadata from Bright Data superproxy
      ipInfoPromise = proxy ? fetchProxyIpInfo(proxy) : Promise.resolve(null);
      ipInfoPromise.then((info) => {
        if (info) {
          if (info.error) {
            proxyDetails.error = info.error;
            proxyDetails.isSuspended = info.isSuspended || false;
            proxyDetails.ip = info.isSuspended ? 'Account Suspended' : (info.statusCode === 407 ? 'Auth Failed' : 'Proxy Error');
            if (info.isSuspended || info.statusCode === 407) {
              if (proxyResult?.accountId) {
                bdPool.markAccountFailed(proxyResult.accountId, info.error);
              }
            }
          } else {
            if (info.ip) proxyDetails.ip = info.ip;
            if (info.country) proxyDetails.countryCode = info.country;
            if (info.geo && info.geo.city) proxyDetails.city = info.geo.city;
            if (info.geo && info.geo.region_name) proxyDetails.region = info.geo.region_name;
            if (info.asn && info.asn.org_name) proxyDetails.isp = info.asn.org_name;
          }
        }
      }).catch(() => {});
    }
  }

  if (options.context) {
    options.context.proxyDetails = proxyDetails;
  }

  let browser;
  let page;
  let cdpClient = null;
  let localInterceptionBypassed = false;
  let cdpFetchTemporarilyDisabled = false;
  let localInterceptionTemporarilyDisabled = false;

  if (isScrapingBrowser) {
    const puppeteer = require('rebrowser-puppeteer-core');
    const maskedWs = sbrConfig.wsEndpoint.replace(/:([^:@]+)@/, ':****@');
    log(`Connecting to Scraping Browser: ${maskedWs}`);
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        browser = await puppeteer.connect({
          browserWSEndpoint: sbrConfig.wsEndpoint
        });
        page = await browser.newPage();
        // Dynamic viewport matching authentic desktop profile
        if (sessionUa.viewport) {
          await page.setViewport({
            width: sessionUa.viewport.width,
            height: sessionUa.viewport.height,
            deviceScaleFactor: sessionUa.viewport.deviceScaleFactor || (sessionUa.isMobile ? 3 : 1),
            isMobile: Boolean(sessionUa.isMobile),
            hasTouch: Boolean(sessionUa.hasTouch)
          });
        }
        proxyDetails.ip = 'Scraping Browser Cloud';
        proxyDetails.isp = 'Bright Data Scraping Browser';
        break;
      } catch (err) {
        log(`Scraping Browser connect attempt ${attempt} failed: ${err.message}`);
        const isAuthOrSuspended = err.message && (
          err.message.includes('407') ||
          err.message.includes('403') ||
          err.message.includes('Unexpected server response') ||
          err.message.includes('authentication') ||
          err.message.includes('suspended') ||
          err.message.includes('Zone not found')
        );
        if (isAuthOrSuspended) {
          bdPool.markAccountFailed(sbrConfig.accountId, err.message);
          throw new Error(`[Account #${sbrConfig.accountId} Failed] ${err.message}`);
        }
        if (attempt === 2) {
          bdPool.markAccountFailed(sbrConfig.accountId, err.message);
          throw new Error(`[Account #${sbrConfig.accountId} Failed] ${err.message}`);
        }
        await new Promise(r => setTimeout(r, 2000));
      }
    }
  } else {
    const chromePath = getChromePath();
    log(`Starting expansion for: ${shortlinkUrl}`);
    log(`Chrome binary: ${chromePath || 'default'}`);

    const chromeArgs = [
      '--disable-gpu', '--disable-software-rasterizer',
      // ── Safe bandwidth savings (undetectable by GPLinks) ──
      '--disable-remote-fonts',           // Don't download web fonts (~200-500KB/page)
      '--autoplay-policy=document-user-activation-required', // Block video autoplay
      '--disable-background-networking',  // No background update checks
      '--disable-component-update',       // No component downloads
      '--disable-default-apps',           // No default app loading
      '--disable-sync',                   // No account sync traffic
      '--mute-audio',                     // No audio decoding/buffering
      '--disable-domain-reliability',     // No telemetry
      // ── Anti-Detection: WebRTC STUN Leak Protection (Safe Policy) ──
      '--force-webrtc-ip-handling-policy=default_public_interface_only',
      '--webrtc-ip-handling-policy=default_public_interface_only',
      '--enforce-webrtc-ip-permission-check',
      // ── Anti-Detection: Dynamic screen & window size ──
      `--window-size=${sessionUa.screen?.width || 1366},${sessionUa.screen?.height || 768}`,
      '--disable-features=Prerender2,SpeculationRulesPrefetchProxy,MediaRouter,OptimizationHints,SubresourceFilter', // No speculative loading or subresource filtering
      '--safebrowsing-disable-download-protection',
      '--disable-extensions',             // No extension resource loading
      '--disable-client-side-phishing-detection', // No safe-browsing downloads
      '--disk-cache-size=104857600',      // 100MB disk cache for reuse across phases
      '--media-cache-size=0'              // Don't waste cache on media
    ];
    if (process.getuid && process.getuid() === 0) {
      // Chromium refuses to launch as root without --no-sandbox
      chromeArgs.push('--no-sandbox', '--disable-setuid-sandbox');
    }

    const connectOptions = {
      headless: false,
      turnstile: true,
      disableXvfb: false,
      args: chromeArgs,
      customConfig: chromePath ? { chromePath } : {}
    };

    if (proxy) {
      connectOptions.proxy = proxy;
      log(`Proxy: ${proxy.host}:${proxy.port}`);
    } else {
      log('Using direct connection (no proxy)');
    }

    let conn;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        conn = await connect(connectOptions);
        break;
      } catch (err) {
        log(`Browser connect attempt ${attempt} failed: ${err.message}`);
        if (attempt === 2) throw err;
        await new Promise(r => setTimeout(r, 2000));
      }
    }

    browser = conn.browser;
    page = conn.page;
  }

  let bytesTransferred = 0;
  let blockedRequestsCount = 0;
  let mockedRequestsCount = 0;
  let allowedRequestsCount = 0;

  // Track network response transfer sizes across all browser modes (Scraping Browser & Local)
  page.on('response', (res) => {
    try {
      const headers = res.headers();
      const len = parseInt(headers['content-length'] || '0', 10);
      if (len > 0) {
        bytesTransferred += len;
      } else {
        bytesTransferred += 500; // minimal estimation for chunked responses
      }
    } catch (_) {}
  });

  try {
    if (isScrapingBrowser) {
      // ── BANDWIDTH OPTIMIZATION FOR SCRAPING BROWSER (CDP Fetch API) ──
      // Bright Data Scraping Browser: 1 MB = 5 credits
      // Without blocking: ~5-20 MB per click = 25-100 credits wasted on ads/images
      // With blocking: ~0.5-2 MB per click = 2-10 credits (80-90% savings!)
      // ──────────────────────────────────────────────────────────────────

      try {
        cdpClient = await page.target().createCDPSession();
        log('[BW-Save] Created CDP session for bandwidth optimization');

        // Bright Data Scraping Browser manages its own stealth, timezone, locale and anti-detection
        // natively at the browser engine level. We deliberately do NOT inject prototype tampering
        // or stealth scripts here, as doing so flags Cloudflare Turnstile heuristics.

        // CDP Fetch-based interception: block/stub ads, images, fonts, media + strip proxy headers
        await cdpClient.send('Fetch.enable', {
          patterns: [
            { requestStage: 'Request' },
            { requestStage: 'Response' }
          ],
          handleAuthRequests: false
        });

        // Blocked ad/tracker domains (same list as local browser)
        const BLOCKED_DOMAINS_SBR = [
          'doubleclick.net', 'googlesyndication.com', 'googleadservices.com',
          'google-analytics.com', 'analytics.google.com', 'googletagmanager.com',
          'googletagservices.com', 'pagead2.googlesyndication.com', '2mdn.net',
          'adservice.google.com', 'taboola.com', 'outbrain.com', 'mgid.com',
          'criteo.com', 'criteo.net', 'adnxs.com', 'appnexus.com',
          'amazon-adsystem.com', 'rubiconproject.com', 'openx.net',
          'pubmatic.com', 'casalemedia.com', 'indexexchange.com',
          'facebook.net', 'connect.facebook.net', 'fbcdn.net',
          'analytics.tiktok.com', 'clarity.ms', 'hotjar.com',
          'newrelic.com', 'nr-data.net', 'sentry.io', 'mixpanel.com',
          'segment.io', 'chartbeat.com', 'scorecardresearch.com',
          'quantserve.com', 'statcounter.com', 'yandex.ru',
          'connatix.com', 'anyclip.com', 'primis.tech', 'vidazoo.com',
          'playwire.com', 'jwplayer.com', 'dailymotion.com', 'vimeo.com',
          'youtube.com', 'ytimg.com', 'popads.net', 'propellerads.com',
          'adcash.com', 'monetag.com', 'hilltopads.com', 'clickadu.com',
          'exoclick.com', 'trafficjunky.com', 'adsterra.com',
          'moatads.com', 'adsrvr.org', 'doubleverify.com',
          'integralads.com', 'disqus.com', 'addthis.com', 'sharethis.com',
          'fonts.googleapis.com', 'fonts.gstatic.com',
          'banchibipack.com', 'wargaming-aff.com', 'popcash.net',
          'revcontent.com', 'media.net', 'inmobi.com', 'bidswitch.net',
          'sharethrough.com', 'triplelift.com', 'smaato.net',
          'smartadserver.com', 'sovrn.com', 'spotxchange.com'
        ];

        const BLOCKED_PATTERNS_SBR = [
          /\/ads?\//i, /\/pagead\//i, /\/adservice\//i, /\/gpt\//i,
          /prebid/i, /analytics/i, /tracking/i, /telemetry/i,
          /pixel/i, /beacon/i, /sponsor/i
        ];

        cdpClient.on('Fetch.requestPaused', async (event) => {
          const { requestId, request, resourceType, responseStatusCode, responseHeaders } = event;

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
                  await cdpClient.send('Fetch.continueResponse', {
                    requestId,
                    responseCode: responseStatusCode,
                    responseHeaders: cleaned
                  }).catch(() => {});
                  return;
                }
              }
              await cdpClient.send('Fetch.continueResponse', { requestId }).catch(() => {});
            } catch (_) {
              try { await cdpClient.send('Fetch.continueResponse', { requestId }).catch(() => {}); } catch (_) {}
            }
            return;
          }

          const url = (request.url || '').toLowerCase();
          const type = (resourceType || '').toLowerCase();

          try {
            // 0. Protect against rogue ad redirects hijacking main page navigation
            if (type === 'document') {
              const isAdDomain = BLOCKED_DOMAINS_SBR.some(d => url.includes(d)) ||
                url.includes('banchibi') || url.includes('wargaming');
              if (isAdDomain) {
                log('[BW-Save] Blocked rogue top-level ad document navigation:', url);
                await cdpClient.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {});
                return;
              }
              allowedRequestsCount++;
              await cdpClient.send('Fetch.continueRequest', { requestId }).catch(() => {});
              return;
            }

            // 1. NEVER block: Cloudflare Turnstile, challenges, insights, beacons & Captcha resources
            const isVerification = url.includes('cloudflare.com') ||
              url.includes('cloudflareinsights.com') ||
              url.includes('challenges.cloudflare.com') ||
              url.includes('cloudflare.net') ||
              url.includes('turnstile') ||
              url.includes('cf-beacon') ||
              url.includes('cdn-cgi') ||
              url.includes('recaptcha') ||
              url.includes('google.com/recaptcha') ||
              url.includes('gstatic.com') ||
              url.includes('hcaptcha');

            if (isVerification) {
              allowedRequestsCount++;
              await cdpClient.send('Fetch.continueRequest', { requestId }).catch(() => {});
              return;
            }

            // 2. NEVER block: GPLinks core pages & essential scripts, and tracki.click tracker
            if (url.includes('gplinks') || url.includes('gplink') || url.includes('tracki.click')) {
              if (type === 'media' || type === 'font') {
                blockedRequestsCount++;
                await cdpClient.send('Fetch.fulfillRequest', {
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
              allowedRequestsCount++;
              await cdpClient.send('Fetch.continueRequest', { requestId }).catch(() => {});
              return;
            }

            // 3. Block ALL media (video/audio streams) and fonts everywhere
            const isMediaStream = url.includes('.mp4') || url.includes('.webm') || url.includes('.m3u8') || url.includes('.ts');
            if (type === 'media' || type === 'font' || isMediaStream) {
              blockedRequestsCount++;
              await cdpClient.send('Fetch.fulfillRequest', {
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

            // 4. Allow WordPress shortlink flow plugin scripts
            if (url.includes('gpf') || url.includes('gplinks') || url.includes('jquery')) {
              allowedRequestsCount++;
              await cdpClient.send('Fetch.continueRequest', { requestId }).catch(() => {});
              return;
            }

            // 5. Check ad/tracker domains and patterns
            const isAdDomain = BLOCKED_DOMAINS_SBR.some(d => url.includes(d));
            const isAdPattern = BLOCKED_PATTERNS_SBR.some(p => p.test(url));

            // 6. Smart mock ad scripts (stub response — 0 bandwidth + no detection)
            if (type === 'script' && (isAdDomain || isAdPattern)) {
              mockedRequestsCount++;
              await cdpClient.send('Fetch.fulfillRequest', {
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

            // 7. Smart mock ad XHR/fetch
            if ((type === 'xhr' || type === 'fetch') && (isAdDomain || isAdPattern)) {
              mockedRequestsCount++;
              await cdpClient.send('Fetch.fulfillRequest', {
                requestId,
                responseCode: 200,
                responseHeaders: [
                  { name: 'Content-Type', value: 'application/json' },
                  { name: 'Access-Control-Allow-Origin', value: '*' }
                ],
                body: Buffer.from('{"status":"ok","success":true,"ads":[]}').toString('base64')
              }).catch(() => {});
              return;
            }

            // 8. Block/mock images (except Cloudflare/Turnstile)
            if (type === 'image') {
              if (url.includes('cloudflare') || url.includes('turnstile')) {
                allowedRequestsCount++;
                await cdpClient.send('Fetch.continueRequest', { requestId }).catch(() => {});
                return;
              }
              // Return 1x1 transparent GIF with CORS header (prevents ERR_BLOCKED_BY_CLIENT & adblock detection)
              mockedRequestsCount++;
              await cdpClient.send('Fetch.fulfillRequest', {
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

            // 9. Block third-party iframes with empty HTML (except Cloudflare/Turnstile)
            if (type === 'sub_frame' || type === 'iframe') {
              if (!url.includes('cloudflare.com') && !url.includes('cloudflare.net') && !url.includes('turnstile') && !url.includes('gplinks') && !url.includes('gplink')) {
                mockedRequestsCount++;
                await cdpClient.send('Fetch.fulfillRequest', {
                  requestId,
                  responseCode: 200,
                  responseHeaders: [
                    { name: 'Content-Type', value: 'text/html' },
                    { name: 'Access-Control-Allow-Origin', value: '*' }
                  ],
                  body: Buffer.from('<!DOCTYPE html><html><head></head><body></body></html>').toString('base64')
                }).catch(() => {});
                return;
              }
            }

            // 10. Block ad stylesheets
            if (type === 'stylesheet' && (isAdDomain || url.includes('fonts.googleapis.com'))) {
              mockedRequestsCount++;
              await cdpClient.send('Fetch.fulfillRequest', {
                requestId,
                responseCode: 200,
                responseHeaders: [
                  { name: 'Content-Type', value: 'text/css' },
                  { name: 'Access-Control-Allow-Origin', value: '*' }
                ],
                body: Buffer.from('').toString('base64')
              }).catch(() => {});
              return;
            }

            // 11. Allow everything else (essential HTML, CSS, JS for the flow)
            allowedRequestsCount++;
            bytesTransferred += 500;
            await cdpClient.send('Fetch.continueRequest', { requestId }).catch(() => {});
          } catch (err) {
            // If CDP session is dead, just try to continue
            try { await cdpClient.send('Fetch.continueRequest', { requestId }).catch(() => {}); } catch (_) {}
          }
        });

        log('[BW-Save] CDP Fetch interception active — ads/images/fonts/media blocked');
      } catch (cdpErr) {
        log('[BW-Save] CDP bandwidth optimization failed (non-fatal):', cdpErr.message);
        // Continue without optimization — better than crashing
      }
    } else if (!isScrapingBrowser) {
      // ── ANTI AD-BLOCKER DETECTION + BANDWIDTH OPTIMIZATION (Local Browser) ──
      // Strategy: Smart Mocking for ad scripts/XHR/pixels (0 proxy bandwidth + 0 detection)
      // and block heavy media/images locally (huge megabyte savings)
      // while faking DOM checks (offsetHeight etc.) for ad elements.
      // ───────────────────────────────────────────────────────────────

      // Anti-Detection: Timezone, Locale & Stealth Spoofing (Local mode)
      try {
        const localCdp = await page.target().createCDPSession();
        const sessionCountry = proxyDetails.countryCode || targetCountry || 'us';
        await applyBrowserGeoSpoof(page, localCdp, sessionCountry);
        await applyBrowserStealth(page, sessionUa, localCdp);
      } catch (_) {
        const sessionCountry = proxyDetails.countryCode || targetCountry || 'us';
        await applyBrowserGeoSpoof(page, null, sessionCountry);
        await applyBrowserStealth(page, sessionUa);
      }

      // Layer 1: Inject anti-detection BEFORE any page script runs.
      // This fakes ad-related DOM checks so GPLinks thinks ads loaded.
      await page.evaluateOnNewDocument(() => {
        // 1a. Fake window.adsbygoogle so push() callbacks don't error
      Object.defineProperty(window, 'adsbygoogle', {
        value: { loaded: true, push() { return this; }, length: 1 },
        writable: true,
        configurable: true
      });
      window.canRunAds = true;
      window.isAdBlockActive = false;

      // 1b. For bait-element detection: if an ad element has 0 height
      //     (because its image didn't load), report fake dimensions.
      //     Only affects elements with ad-specific class/id names.
      const AD_PATTERNS = [
        'adsbygoogle', 'ad-slot', 'ad-container', 'ad_unit',
        'adsbox', 'ad-banner', 'adbanner', 'ad-placeholder',
        'google-ad', 'sponsor', 'adwrapper', 'ad-wrapper'
      ];

      function isAdElement(el) {
        if (!el || !el.getAttribute) return false;
        const id = (el.id || '').toLowerCase();
        const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
        const dataAd = el.getAttribute('data-ad-slot') || el.getAttribute('data-ad-client');
        return dataAd || AD_PATTERNS.some(p => id.includes(p) || cls.includes(p));
      }

      // Patch offsetHeight — if real is 0 and it's an ad element, fake 250
      const origOH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
      if (origOH && origOH.get) {
        Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
          get() {
            const real = origOH.get.call(this);
            return (real === 0 && isAdElement(this)) ? 250 : real;
          },
          configurable: true
        });
      }

      // Patch offsetWidth
      const origOW = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
      if (origOW && origOW.get) {
        Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
          get() {
            const real = origOW.get.call(this);
            return (real === 0 && isAdElement(this)) ? 728 : real;
          },
          configurable: true
        });
      }

      // Patch clientHeight
      const origCH = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');
      if (origCH && origCH.get) {
        Object.defineProperty(Element.prototype, 'clientHeight', {
          get() {
            const real = origCH.get.call(this);
            return (real === 0 && isAdElement(this)) ? 250 : real;
          },
          configurable: true
        });
      }

      // 1c. Override getComputedStyle for ad elements — fake display/visibility
      const origGCS = window.getComputedStyle;
      window.getComputedStyle = function (el, pseudo) {
        const style = origGCS.call(this, el, pseudo);
        if (isAdElement(el)) {
          return new Proxy(style, {
            get(target, prop) {
              if (prop === 'display') return 'block';
              if (prop === 'visibility') return 'visible';
              if (prop === 'opacity') return '1';
              if (prop === 'height') return '250px';
              const val = target[prop];
              return typeof val === 'function' ? val.bind(target) : val;
            }
          });
        }
        return style;
      };
    });

    // Layer 2: Extreme bandwidth-saver request interception.
    // Blocks 100% of ad networks, third-party iframes, video ads, trackers, fonts, and heavy media.
    // Allows ONLY essential HTML documents, GPLinks assets, Turnstile verification, and WordPress flow scripts.
    await page.setRequestInterception(true);
    await page.setCacheEnabled(true); // Cache resources across Phase 1→2→3 navigations

    const BLOCKED_DOMAINS = [
      // Google Ads / DoubleClick / AdSense / Analytics
      'doubleclick.net', 'googlesyndication.com', 'googleadservices.com',
      'google-analytics.com', 'analytics.google.com', 'googletagmanager.com',
      'googletagservices.com', 'pagead2.googlesyndication.com', '2mdn.net',
      'adservice.google.com', 'partner.googleadservices.com', 'googleadsserving.cn',
      // Native Ad Networks & Recommendation Widgets
      'taboola.com', 'outbrain.com', 'mgid.com', 'revcontent.com',
      'criteo.com', 'criteo.net', 'criteo.org',
      // Programmatic Header Bidding, Ad Exchanges & SSPs
      'adnxs.com', 'appnexus.com', 'amazon-adsystem.com', 'aaxads.com',
      'rubiconproject.com', 'openx.net', 'pubmatic.com', 'casalemedia.com',
      'indexexchange.com', 'bidswitch.net', 'sharethrough.com', 'triplelift.com',
      'spotxchange.com', 'spotx.tv', 'smaato.net', 'media.net', 'inmobi.com',
      'yieldmo.com', 'adtechus.com', 'smartadserver.com', 'sovrn.com',
      // Social Trackers & Ad Pixels
      'facebook.net', 'connect.facebook.net', 'fbcdn.net',
      'analytics.tiktok.com', 'ads.twitter.com', 'ads.linkedin.com',
      // Analytics & Session Recorders (huge data hogs!)
      'clarity.ms', 'hotjar.com', 'newrelic.com', 'nr-data.net', 'sentry.io',
      'mixpanel.com', 'segment.io', 'segment.com', 'chartbeat.com',
      'scorecardresearch.com', 'quantserve.com', 'statcounter.com',
      'yandex.ru', 'mc.yandex.ru',
      // Video Ad Streaming & Teasers (massive MB drains!)
      'connatix.com', 'anyclip.com', 'primis.tech', 'vidazoo.com', 'playwire.com',
      'ex.co', 'jwplayer.com', 'dailymotion.com', 'vimeo.com', 'youtube.com', 'ytimg.com',
      // Popups, Popunders & Push Ad Networks
      'popads.net', 'propellerads.com', 'adcash.com', 'monetag.com', 'hilltopads.com',
      'clickadu.com', 'exoclick.com', 'trafficjunky.com', 'adsterra.com', 'richpush.co',
      'banchibipack.com', 'wargaming-aff.com', 'popcash.net',
      // Ad Verification & Telemetry Bloat
      'moatads.com', 'adsrvr.org', 'doubleverify.com', 'integralads.com', 'iasds01.com',
      // Bloat widgets & fonts
      'disqus.com', 'addthis.com', 'sharethis.com', 'fonts.googleapis.com', 'fonts.gstatic.com'
    ];

    const BLOCKED_URL_PATTERNS = [
      /\/ads?\//i,
      /\/pagead\//i,
      /\/adservice\//i,
      /\/gpt\//i,
      /prebid/i,
      /analytics/i,
      /tracking/i,
      /telemetry/i,
      /pixel/i,
      /beacon/i,
      /sponsor/i
    ];

    localInterceptionBypassed = false;
    const LOCAL_CORS_HEADERS = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS, HEAD',
      'access-control-allow-headers': '*'
    };

    page.on('request', (req) => {
      try {
        if (req.isInterceptResolutionHandled && req.isInterceptResolutionHandled()) return;

        if (localInterceptionBypassed) {
          allowedRequestsCount++;
          req.continue().catch(() => {});
          return;
        }

        const type = req.resourceType();
        const url = req.url().toLowerCase();

        // 0. Protect against rogue ad redirects hijacking main page navigation
        const isNav = (typeof req.isNavigationRequest === 'function' && req.isNavigationRequest()) || type === 'document';
        if (isNav) {
          const isAdDomain = BLOCKED_DOMAINS.some(d => url.includes(d)) ||
            url.includes('banchibi') || url.includes('wargaming');
          if (isAdDomain) {
            req.abort().catch(() => {});
            return;
          }
          allowedRequestsCount++;
          req.continue().catch(() => {});
          return;
        }

        // 1. NEVER block: Cloudflare Turnstile & ALL Cloudflare resources
        if (url.includes('cloudflare.com') || url.includes('cloudflare.net') || url.includes('turnstile') || url.includes('cf-beacon') || url.includes('cdn-cgi')) {
          allowedRequestsCount++;
          req.continue().catch(() => {});
          return;
        }

        // 2. NEVER block: GPLinks core pages & essential scripts, and tracki.click tracker
        if (url.includes('gplinks') || url.includes('gplink') || url.includes('tracki.click')) {
          if (type === 'media' || type === 'font') {
            blockedRequestsCount++;
            req.respond({
              status: 200,
              headers: { ...LOCAL_CORS_HEADERS, 'content-type': 'application/octet-stream', 'content-length': '0' },
              body: ''
            }).catch(() => {});
            return;
          }
          allowedRequestsCount++;
          req.continue().catch(() => {});
          return;
        }

        // 3. Mock ALL video/audio media and web fonts everywhere (huge data savings!)
        if (type === 'media' || type === 'font') {
          blockedRequestsCount++;
          req.respond({
            status: 200,
            headers: { ...LOCAL_CORS_HEADERS, 'content-type': 'application/octet-stream', 'content-length': '0' },
            body: ''
          }).catch(() => {});
          return;
        }

        // 4. Check if URL matches ad/tracker domains or patterns
        const isAdDomain = BLOCKED_DOMAINS.some(domain => url.includes(domain));
        const isAdPattern = BLOCKED_URL_PATTERNS.some(p => p.test(url));

        // 5. Always permit WordPress shortlink flow plugin scripts and endpoints
        if (url.includes('gpf') || url.includes('gplinks') || url.includes('jquery')) {
          allowedRequestsCount++;
          req.continue().catch(() => {});
          return;
        }

        // 6. SMART MOCKING: For ad/tracker scripts, respond with HTTP 200 dummy script + CORS
        if (type === 'script') {
          if (isAdDomain || isAdPattern) {
            mockedRequestsCount++;
            req.respond({
              status: 200,
              headers: { ...LOCAL_CORS_HEADERS, 'content-type': 'application/javascript' },
              body: SMART_AD_SCRIPT_STUB
            }).catch(() => {});
            return;
          }
        }

        // 7. SMART MOCKING: For ad/tracker XHR or fetch, return 200 OK JSON + CORS
        if (type === 'xhr' || type === 'fetch') {
          if (isAdDomain || isAdPattern) {
            mockedRequestsCount++;
            req.respond({
              status: 200,
              headers: { ...LOCAL_CORS_HEADERS, 'content-type': 'application/json' },
              body: '{"status":"ok","success":true,"ads":[]}'
            }).catch(() => {});
            return;
          }
        }

        // 8. SMART MOCKING: For ad tracking images/pixels, return 1x1 transparent GIF + CORS
        if (type === 'image') {
          if (url.includes('cloudflare') || url.includes('turnstile')) {
            allowedRequestsCount++;
            req.continue().catch(() => {});
            return;
          }
          mockedRequestsCount++;
          req.respond({
            status: 200,
            headers: { ...LOCAL_CORS_HEADERS, 'content-type': 'image/gif' },
            body: TRANSPARENT_1PX_GIF
          }).catch(() => {});
          return;
        }

        // 9. Block third-party ad iframes (sub_frame) with an empty document (except Cloudflare/Turnstile)
        if (type === 'sub_frame') {
          if (!url.includes('cloudflare.com') && !url.includes('cloudflare.net') && !url.includes('turnstile') && !url.includes('gplinks') && !url.includes('gplink')) {
            mockedRequestsCount++;
            req.respond({
              status: 200,
              headers: { ...LOCAL_CORS_HEADERS, 'content-type': 'text/html' },
              body: '<!DOCTYPE html><html><head></head><body></body></html>'
            }).catch(() => {});
            return;
          }
        }

        // 10. Stylesheets: mock ad stylesheets with empty CSS + CORS
        if (type === 'stylesheet') {
          if (isAdDomain || url.includes('fonts.googleapis.com')) {
            mockedRequestsCount++;
            req.respond({
              status: 200,
              headers: { ...LOCAL_CORS_HEADERS, 'content-type': 'text/css' },
              body: ''
            }).catch(() => {});
            return;
          }
        }

        allowedRequestsCount++;
        req.continue().catch(() => {});
      } catch (_) {
        try { req.continue().catch(() => {}); } catch (_) {}
      }
    });
    }

    // Intercept rogue ad popups and close them gracefully (preserve GPLinks target tabs)
    browser.on('targetcreated', async (target) => {
      try {
        if (target.type() === 'page') {
          const p = await target.page();
          if (p && p !== page) {
            const u = (p.url() || '').toLowerCase();
            if (u.includes('gplinks.co') || u.includes('gplinks.com') || (publisherOrigin && u.startsWith(publisherOrigin))) {
              log('Preserving valid navigation tab for GPLinks:', u);
              page = p;
              return;
            }
            log('Closing rogue ad popup:', u);
            await p.close().catch(() => {});
          }
        }
      } catch (_) {}
    });

    // ----------------------------------------------------
    // PHASE 1: Gate Page Bypass -> Publisher Article
    // ----------------------------------------------------
    const gateBypassUrl = shortlinkUrl.includes('?')
      ? `${shortlinkUrl}&skip_sub=1`
      : `${shortlinkUrl}?skip_sub=1`;
    const shortlinkId = (shortlinkUrl.match(/gplinks\.[^/]+\/([a-zA-Z0-9_-]+)/) || [])[1] || '';

    // Fast-fail if proxy is suspended or authentication has failed
    if (proxy) {
      const earlyCheck = await Promise.race([
        ipInfoPromise,
        new Promise(r => setTimeout(() => r(null), 800))
      ]);
      if (earlyCheck && earlyCheck.error && (earlyCheck.isSuspended || earlyCheck.statusCode === 407)) {
        throw new Error(`Proxy authentication failed: ${earlyCheck.error}`);
      }
    }

    // Anti-Detection: Browser Profile Warming (Seeds cookies, history, cache before shortlink)
    // SBR is a managed cloud browser where every byte is metered.
    // Bypass warming on SBR by default to save 10-15 MB per click (enabled only with WARM_SBR=true)
    const shouldWarm = isScrapingBrowser
      ? (process.env.WARM_SBR === 'true' && !options.skipWarm)
      : (process.env.WARM_BROWSER !== 'false' && !options.skipWarm);

    if (shouldWarm) {
      await warmBrowserSession(page, {
        count: options.warmCount || 1,
        minDwell: options.warmMinDwell || 1000,
        maxDwell: options.warmMaxDwell || 2500,
        log
      });
    } else if (isScrapingBrowser) {
      log(`⚡ [BW-Save] Bypassing browser warming on Scraping Browser (saved ~10MB SBR bandwidth)`);
    }

    log(`Phase 1: Navigating to gate bypass URL: ${gateBypassUrl}`);
    const organicReferer = getRandomOrganicReferrer(gateBypassUrl);
    if (organicReferer && !isScrapingBrowser) {
      log(`Phase 1: Using organic referrer: ${organicReferer}`);
    }
    let phase1Retries = 0;
    const maxPhase1Retries = 3;
    cdpFetchTemporarilyDisabled = false;
    localInterceptionTemporarilyDisabled = false;

    while (phase1Retries <= maxPhase1Retries) {
      try {
        const gotoOptions = { waitUntil: 'domcontentloaded', timeout: 45000 };
        if (organicReferer && !isScrapingBrowser) {
          gotoOptions.referer = organicReferer;
        }
        await page.goto(gateBypassUrl, gotoOptions);
        break;
      } catch (navErr) {
        log('Phase 1 goto notice:', navErr.message);

        // Check if the page already navigated past GPlinks into the redirect chain
        // despite any navigation notice or sub-resource error (e.g. ERR_BLOCKED_BY_CLIENT)
        const curUrl = page.url();
        const isWarmingDomain = curUrl.includes('duckduckgo.com') ||
                                curUrl.includes('news.ycombinator.com') ||
                                curUrl.includes('wikipedia.org') ||
                                curUrl.includes('google.com') ||
                                curUrl.includes('youtube.com') ||
                                curUrl.includes('reddit.com');
        const isPastGplinks = curUrl &&
                              !curUrl.includes('about:blank') &&
                              !curUrl.startsWith('chrome-error://') &&
                              !curUrl.includes('gplinks') &&
                              !curUrl.includes('gplink') &&
                              curUrl !== gateBypassUrl &&
                              !isWarmingDomain;

        if (isPastGplinks) {
          log(`Phase 1: Navigation notice but page already redirected to: ${curUrl} — continuing`);
          break;
        }

        // ERR_BLOCKED_BY_CLIENT during navigation means ad-block detection triggered
        // or request interception blocked a sub-resource in the redirect chain.
        if (navErr.message.includes('ERR_BLOCKED_BY_CLIENT') && phase1Retries < maxPhase1Retries) {
          phase1Retries++;
          const retryDelay = 1500 + (phase1Retries * 1000); // Progressive: 2.5s, 3.5s, 4.5s

          // Temporarily disable request interception so that
          // GPlinks' ad-blocker detection probes pass through 100% unblocked
          log(`Phase 1: ERR_BLOCKED_BY_CLIENT detected — temporarily disabling request interception to bypass ad-block detection (attempt ${phase1Retries + 1}/${maxPhase1Retries + 1})...`);
          if (isScrapingBrowser && cdpClient) {
            await cdpClient.send('Fetch.disable').catch(() => {});
            cdpFetchTemporarilyDisabled = true;
          } else if (!isScrapingBrowser) {
            localInterceptionBypassed = true;
            localInterceptionTemporarilyDisabled = true;
          }

          log(`Phase 1: Retrying navigation in ${retryDelay}ms...`);
          await new Promise(r => setTimeout(r, retryDelay));
          continue;
        }

        // Connection closed/reset or navigation timeout: retry navigation
        if ((navErr.message.includes('timeout') || navErr.message.includes('ERR_CONNECTION_CLOSED') || navErr.message.includes('ERR_FAILED') || navErr.message.includes('ERR_CONNECTION_RESET')) && phase1Retries < maxPhase1Retries) {
          phase1Retries++;
          log(`Phase 1: Connection closed/reset on direct bypass URL — attempting base shortlink fallback: ${shortlinkUrl} (attempt ${phase1Retries}/${maxPhase1Retries})`);
          try {
            await page.goto(shortlinkUrl, gotoOptions);
            const skipClicked = await page.evaluate(() => {
              const btn = document.querySelector('.gate-btn-skip, a[href*="skip_sub"], button[class*="skip"]');
              if (btn) {
                btn.click();
                return true;
              }
              return false;
            }).catch(() => false);
            if (skipClicked) {
              log('Phase 1: Successfully clicked skip button on gate page');
              break;
            }
          } catch (baseErr) {
            log('Phase 1 base goto notice:', baseErr.message);
          }
          await new Promise(r => setTimeout(r, 1500));
          continue;
        }

        const latestIpInfo = await ipInfoPromise.catch(() => null);
        if (latestIpInfo && latestIpInfo.error) {
          throw new Error(`Proxy error: ${latestIpInfo.error}`);
        }

        if (curUrl && !curUrl.includes('about:blank') && !curUrl.startsWith('chrome-error://') && curUrl !== gateBypassUrl && !isWarmingDomain) {
          log('Page already in redirect chain despite goto event error:', curUrl);
          break;
        } else {
          throw navErr;
        }
      }
    }

    // If landed on gate page (with "Continue with ads" button), click it to advance to publisher
    if (page.url().includes('gplinks.co') || page.url().includes('gplinks.com')) {
      const hasGateBtn = await page.evaluate(() => {
        const btn = document.querySelector('.gate-btn-skip, a[href*="skip_sub"], button[class*="skip"]');
        if (btn) {
          btn.click();
          return true;
        }
        return false;
      }).catch(() => false);
      if (hasGateBtn) {
        log('Phase 1: Found gate skip button on page, clicked to advance to publisher');
        await new Promise(r => setTimeout(r, 2000));
      }
    }

    // Re-enable request interception if it was disabled for the final retry
    if (cdpFetchTemporarilyDisabled && cdpClient && isScrapingBrowser) {
      try {
        await cdpClient.send('Fetch.enable', {
          patterns: [
            { requestStage: 'Request' },
            { requestStage: 'Response' }
          ],
          handleAuthRequests: false
        });
        log('[BW-Save] CDP Fetch interception re-enabled after ERR_BLOCKED_BY_CLIENT recovery');
      } catch (reEnableErr) {
        log('[BW-Save] Failed to re-enable CDP Fetch (non-fatal):', reEnableErr.message);
      }
    }
    if (localInterceptionTemporarilyDisabled && !isScrapingBrowser) {
      localInterceptionBypassed = false;
      log('[BW-Save] Local request interception re-enabled after ERR_BLOCKED_BY_CLIENT recovery');
    }


    // Wait for the full redirect chain (GPLinks -> Publisher -> Article) to settle naturally
    const navStart = Date.now();
    let publisherOrigin = '';

    while (Date.now() - navStart < 30000) {
      const u = page.url();
      if (u.startsWith('chrome-error://') || u.startsWith('chrome://')) {
        const latestIpInfo = await ipInfoPromise.catch(() => null);
        if (latestIpInfo && latestIpInfo.error) {
          throw new Error(`Proxy error: ${latestIpInfo.error}`);
        }
        const chromeErr = await page.evaluate(() => {
          const errCodeEl = document.querySelector('.error-code');
          const mainMsgEl = document.querySelector('#main-message');
          return errCodeEl?.innerText?.trim() || mainMsgEl?.innerText?.trim() || '';
        }).catch(() => '');
        throw new Error(`Browser failed to connect: ${chromeErr || u}`);
      }

      if (!u.includes('gplinks.co') && !u.includes('gplinks.com') && !u.includes('about:blank')) {
        try {
          publisherOrigin = new URL(u).origin;
        } catch (_) {}

        // Check if we've arrived on the article post, publisher elements, or gpfConfig is present
        const hasSessionOrArticle = await page.evaluate(() => {
          return (typeof window.gpfConfig !== 'undefined' && !!window.gpfConfig) ||
                 document.querySelector('.gpf-flow') !== null ||
                 document.querySelector('.gpf-flow-mount') !== null ||
                 document.querySelector('#VerifyBtn, .VerifyBtn, #NextBtn, .NextBtn, #myTimerDiv, #myTimer, #StepInfo, #GoNewxtDiv') !== null;
        }).catch(() => false);

        // If URL has an article slug or flow is mounted or publisher elements present, redirect has settled
        if (hasSessionOrArticle || (u.includes('-') && !u.endsWith('.co.in/') && !u.endsWith('.co.in') && !u.endsWith('.com/') && !u.endsWith('.com'))) {
          break;
        }
      }
      await new Promise(r => setTimeout(r, 1000));
    }

    const postPhase1Url = page.url();
    if (postPhase1Url.startsWith('chrome-error://') || postPhase1Url.startsWith('chrome://')) {
      const latestIpInfo = await ipInfoPromise.catch(() => null);
      if (latestIpInfo && latestIpInfo.error) {
        throw new Error(`Proxy error: ${latestIpInfo.error}`);
      }
      throw new Error(`Browser landed on error page: ${postPhase1Url}`);
    }

    log('Landed on URL after Phase 1:', page.url());

    // ----------------------------------------------------
    // PHASE 2: Publisher Blog Countdown Flow (Steps 1..3)
    // ----------------------------------------------------
    log('Phase 2: Handling Publisher Blog steps on:', page.url());

    // Wait for WordPress gplinks-flow plugin or publisher theme to initialize
    const gpfInitTimeout = isScrapingBrowser ? 15000 : 12000;
    await page.waitForFunction(() => {
      // Check all known gpf-flow plugin indicators
      if (typeof window.gpfConfig !== 'undefined' && !!window.gpfConfig) return true;
      if (typeof window.gpfBoot !== 'undefined' && !!window.gpfBoot) return true;
      if (document.querySelector('.gpf-flow')) return true;
      if (document.querySelector('.gpf-flow-mount')) return true;
      if (document.querySelector('[data-gpf]')) return true;
      if (document.querySelector('.gpf-timer-text')) return true;
      if (document.querySelector('.gpf-btn--verify')) return true;
      if (document.querySelector('.gpf-step-info')) return true;
      if (document.querySelector('#gpf-container')) return true;
      if (document.querySelector('.gplinks-flow')) return true;
      // Modern publisher theme elements (e.g. skrresults.com / astra custom theme)
      if (document.querySelector('#VerifyBtn, .VerifyBtn, button[id*="Verify" i], button[class*="Verify" i]')) return true;
      if (document.querySelector('#NextBtn, .NextBtn, [id*="NextBtn" i], [class*="NextBtn" i], #GoNewxtDiv')) return true;
      if (document.querySelector('#myTimerDiv, #myWaitingDiv, #myTimer, [id*="timer" i], [id*="Waiting" i]')) return true;
      if (document.querySelector('#StepInfo, [id*="StepInfo" i], .NextInfo')) return true;
      return false;
    }, { timeout: gpfInitTimeout }).catch(async (err) => {
      // If gpf-flow didn't initialize, try injecting the plugin bootstrap manually
      log('gpf-flow init notice, checking for custom publisher or bootstrap...');
      const bootstrapResult = await page.evaluate(() => {
        // Check if there's a gpf script tag that hasn't executed yet
        const scripts = document.querySelectorAll('script[src*="gpf"], script[src*="gplinks"]');
        if (scripts.length > 0) return { found: true, count: scripts.length };
        // Check if there's a data-gpf-rest attribute anywhere
        const restEl = document.querySelector('[data-gpf-rest]');
        if (restEl) return { found: true, rest: restEl.getAttribute('data-gpf-rest') };
        // Check if custom publisher elements are active
        const hasCustomTheme = document.querySelector('#VerifyBtn, .VerifyBtn, #NextBtn, .NextBtn, #myTimerDiv, #myTimer');
        if (hasCustomTheme) return { found: true, customTheme: true };
        return { found: false };
      }).catch(() => ({ found: false }));
      log('Bootstrap check result:', JSON.stringify(bootstrapResult));
      // Don't throw - let the flow continue to try DOM clicks or REST fallback
    });

    log('gplinks-flow initialized. Advancing through steps via DOM...');

    // Wait for the steps to complete and navigate to GPLinks Phase 3
    const phase2Start = Date.now();
    const phase2MaxWaitMs = 360000; // 360s max for 3 steps (allows up to 120s per publisher step)
    let lastContinueClickTime = 0;
    let lastVerifyClickTime = 0;
    let stuckIterations = 0; // track how many loops without progress
    let lastStepText = '';
    let lastTimerValue = -1;
    let restApiFallbackAttempted = false;
    let state = null;

    // Helper: In-page anchor navigation to bypass Bright Data Scraping Browser CDP navigate_domains_limit
    const domNavigate = async (targetUrl, timeout = 25000) => {
      if (!targetUrl) return;
      log(`[domNavigate] Navigating via DOM anchor to: ${targetUrl}`);
      try {
        const startUrl = page.url();
        await Promise.race([
          Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout }).catch(() => {}),
            page.evaluate((url) => {
              try {
                const a = document.createElement('a');
                a.href = url;
                a.style.display = 'none';
                document.body.appendChild(a);
                a.click();
              } catch (_) {
                window.location.href = url;
              }
            }, targetUrl).catch(() => {})
          ]),
          new Promise((_, reject) => setTimeout(() => reject(new Error('nav timeout')), timeout))
        ]).catch(() => {});

        // Small wait to allow page stabilization
        await new Promise(r => setTimeout(r, 1000));

        // If URL unchanged after anchor click, try location.href
        const curUrl = page.url();
        if (curUrl === startUrl) {
          log('[domNavigate] URL unchanged, trying location.href fallback...');
          await page.evaluate((url) => { window.location.href = url; }, targetUrl).catch(() => {});
          await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
        }
      } catch (err) {
        log('[domNavigate] Notice:', err.message);
      }
    };

    while (Date.now() - phase2Start < phase2MaxWaitMs) {
      const u = page.url();
      if ((u.includes('gplinks.co') || u.includes('gplinks.com')) && (u.includes('?pid=') || u.includes('&vid='))) {
        log('Phase 2 complete! Arrived on GPLinks Phase 3 URL:', u);
        break;
      }
      if (u.includes('link-error')) {
        throw new Error(`Publisher redirect resulted in link-error: ${u}`);
      }

      // Check current DOM step elements with expanded selectors (5s safety timeout)
      state = await Promise.race([
        page.evaluate(() => {
        // Multiple selector patterns for each element type
        const timer = document.querySelector('.gpf-timer-text, .gpf-timer, .timer-text, [class*="timer" i], #myTimer, #myTimerDiv, #myWaitingDiv, [id*="timer" i], [id*="Waiting" i]');
        const verifyBtn = document.querySelector('.gpf-btn--verify, .gpf-verify, button[class*="verify" i], a[class*="verify" i], [data-action="verify"], #VerifyBtn, .VerifyBtn, button[id*="Verify" i]');
        const contBtn = document.querySelector('.gpf-btn--continue, .gpf-continue, button[class*="continue" i], a[class*="continue" i], [data-action="continue"], #NextBtn, .NextBtn, [id*="NextBtn" i], [class*="NextBtn" i], #GoNewxtDiv a, a.NextBtn');
        const contWrap = document.querySelector('.gpf-continue-wrap, .gpf-continue-wrapper, [class*="continue-wrap" i], #GoNewxtDiv, [id*="GoNewxt" i]');
        const info = document.querySelector('.gpf-step-info, .gpf-step, [class*="step-info" i], #StepInfo, [id*="StepInfo" i], .NextInfo');

        // Enhanced visibility check — also check for opacity, display
        function isVisible(el) {
          if (!el) return false;
          if (el.hidden) return false;
          if (el.disabled) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none') return false;
          if (style.visibility === 'hidden') return false;
          if (parseFloat(style.opacity) < 0.1) return false;
          if (el.style && el.style.display === 'none') return false;
          // offsetParent null check (but not for fixed/sticky positioned)
          if (el.offsetParent === null && style.position !== 'fixed' && style.position !== 'sticky') return false;
          return true;
        }

        // Parse timer value — handles "15", "Please wait 15 seconds...", etc.
        let timerValue = -1;
        if (timer) {
          const text = timer.innerText.trim();
          // Try plain number first
          const plainNum = parseInt(text, 10);
          if (!isNaN(plainNum)) {
            timerValue = plainNum;
          } else {
            // Extract number from text like "Please wait 15 seconds..."
            const numMatch = text.match(/(\d+)/);
            if (numMatch) timerValue = parseInt(numMatch[1], 10);
          }
        }

        // In-page tracking for verify button click state
        if (typeof window.__gpfVerifyClicked === 'undefined') {
          window.__gpfVerifyClicked = false;
        }

        // If continue wrap has display:none !important or was revealed by jQuery, unhide it properly
        if (window.__gpfVerifyClicked || (contWrap && (contWrap.style.display === 'block' || contWrap.style.display === 'flex'))) {
          if (contWrap) {
            contWrap.style.removeProperty('display');
            contWrap.style.setProperty('display', 'block', 'important');
            contWrap.style.setProperty('visibility', 'visible', 'important');
            contWrap.hidden = false;
          }
          if (contBtn) {
            contBtn.style.removeProperty('display');
            contBtn.style.setProperty('display', 'inline-block', 'important');
            contBtn.style.setProperty('visibility', 'visible', 'important');
            contBtn.hidden = false;
          }
          if (verifyBtn) {
            verifyBtn.style.removeProperty('display');
            verifyBtn.style.setProperty('display', 'none', 'important');
            verifyBtn.hidden = true;
          }
        }

        const isContVisible = (isVisible(contBtn) || window.__gpfVerifyClicked) &&
          (contWrap ? (!contWrap.hidden && window.getComputedStyle(contWrap).display !== 'none') : true);

        // Auto-reveal verify button ONLY if timer reached 0 AND verify button has NOT yet been clicked AND continue button is not yet visible
        if (timerValue === 0 && verifyBtn && !window.__gpfVerifyClicked && !isVisible(verifyBtn) && !isContVisible) {
          verifyBtn.style.removeProperty('display');
          verifyBtn.style.setProperty('display', 'flex', 'important');
          verifyBtn.style.setProperty('visibility', 'visible', 'important');
          verifyBtn.hidden = false;
        }

        // If continue/next is visible or verify already clicked, verification is complete!
        const isVerifyVisible = !isContVisible && !window.__gpfVerifyClicked && isVisible(verifyBtn);

        // Check if gpfConfig or REST API info is available for direct advance
        let hasGpfConfig = false;
        let gpfRestBase = '';
        let gpfNonce = '';
        try {
          if (window.gpfConfig && window.gpfConfig.rest) {
            hasGpfConfig = true;
            gpfRestBase = window.gpfConfig.rest;
            gpfNonce = window.gpfConfig.nonce || '';
          } else if (window.gpfBoot && window.gpfBoot.rest) {
            hasGpfConfig = true;
            gpfRestBase = window.gpfBoot.rest;
            gpfNonce = window.gpfBoot.nonce || '';
          }
        } catch (_) {}

        // Look for gplinks return URL ONLY if all publisher steps have been completed and verified!
        let gplinksReturnUrl = null;
        try {
          const matchLid = document.cookie.match(/(?:^|;\s*)lid=([^;]+)/);
          const matchPid = document.cookie.match(/(?:^|;\s*)pid=([^;]+)/);
          const matchVid = document.cookie.match(/(?:^|;\s*)vid=([^;]+)/);
          const matchStep = document.cookie.match(/(?:^|;\s*)step_count=([^;]+)/);
          const matchPages = document.cookie.match(/(?:^|;\s*)pages=([^;]+)/);
          if (matchLid && matchPid && matchVid) {
            const stepCount = matchStep ? parseInt(matchStep[1], 10) : 0;
            const pagesCount = matchPages ? parseInt(matchPages[1], 10) : 2;
            // Only advance directly to GPLinks if all required steps were completed AND verify was clicked on final step
            if (stepCount >= pagesCount && pagesCount > 0 && window.__gpfVerifyClicked) {
              gplinksReturnUrl = `https://gplinks.co/${matchLid[1]}?pid=${matchPid[1]}&vid=${matchVid[1]}`;
            }
          }
        } catch (_) {}

        return {
          stepText: info ? info.innerText.trim() : null,
          timerText: timer ? timer.innerText.trim() : null,
          timerValue,
          isVerifyVisible,
          isContVisible,
          hasGpfConfig,
          gpfRestBase,
          gpfNonce,
          gplinksReturnUrl,
          url: window.location.href
        };
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('evaluate timeout')), 5000))
    ]).catch((err) => {
      if (options.debug && err.message !== 'evaluate timeout') log('state evaluate notice:', err.message);
      return null;
    });

      if (state) {
        if ((state.url.includes('gplinks.co') || state.url.includes('gplinks.com')) && (state.url.includes('?pid=') || state.url.includes('&vid='))) {
          log('Phase 2 complete! Arrived on GPLinks Phase 3 URL:', state.url);
          break;
        }

        // If a gplinks return URL is directly available in the page, navigate to it
        if (state.gplinksReturnUrl) {
          log('Found gplinks return URL in page DOM/cookies:', state.gplinksReturnUrl);
          await domNavigate(state.gplinksReturnUrl, 20000);
          await new Promise(r => setTimeout(r, 2000));
          continue;
        }

        // Also check browser cookies if stuck for more than 6 iterations
        if (stuckIterations > 6) {
          try {
            const pageCookies = await page.cookies();
            const cLid = pageCookies.find(c => c.name === 'lid')?.value;
            const cPid = pageCookies.find(c => c.name === 'pid')?.value;
            const cVid = pageCookies.find(c => c.name === 'vid')?.value;
            if (cLid && cPid && cVid) {
              const cStep = parseInt(pageCookies.find(c => c.name === 'step_count')?.value || '0', 10);
              const cPages = parseInt(pageCookies.find(c => c.name === 'pages')?.value || '2', 10);
              if (cStep >= cPages && cPages > 0) {
                const directUrl = `https://gplinks.co/${cLid}?pid=${cPid}&vid=${cVid}`;
                log('All steps completed! Found gplinks return URL in browser cookies:', directUrl);
                await domNavigate(directUrl, 20000);
                await new Promise(r => setTimeout(r, 2000));
                continue;
              }
            }
          } catch (_) {}
        }

        // Track if we're making progress (either stepText changed, or timer is actively counting down)
        const isTimerProgressing = state.timerValue >= 0 && state.timerValue !== lastTimerValue;
        const isStepProgressing = state.stepText && state.stepText !== lastStepText;
        if (isStepProgressing || isTimerProgressing) {
          if (isStepProgressing) lastStepText = state.stepText;
          if (isTimerProgressing) lastTimerValue = state.timerValue;
          stuckIterations = 0;
        } else {
          stuckIterations++;
        }

        log(`Phase 2 step: "${state.stepText}" timer="${state.timerText}" timerVal=${state.timerValue} verify=${state.isVerifyVisible} continue=${state.isContVisible} stuck=${stuckIterations}`);

        if (state.isContVisible) {
          const now = Date.now();
          if (now - lastContinueClickTime > 2000) {
            lastContinueClickTime = now;
            log(`[${state.stepText || 'Flow'}] Verification complete! Clicking CONTINUE / NEXT button...`);
            // Scroll into view
            await page.evaluate(() => {
              const btn = document.querySelector('#NextBtn, .NextBtn, #GoNewxtDiv a, a.NextBtn, .gpf-btn--continue, .gpf-continue, button[class*="continue" i], a[class*="continue" i], [data-action="continue"]');
              if (btn) btn.scrollIntoView({ behavior: 'instant', block: 'center' });
              // Ensure any wrapper link navigates in current tab
              const a = document.querySelector('.gpf-continue-wrap a, [class*="continue-wrap" i] a, #GoNewxtDiv a');
              if (a) {
                a.removeAttribute('target');
                a.target = '_self';
              }
              if (typeof window.playRewardedIfNeeded === 'function') {
                window.playRewardedIfNeeded = function(cb) { if (cb) cb(); };
              }
            }).catch(() => {});
            await new Promise(r => setTimeout(r, 300));

            const preClickUrl = state.url;

            // 1. Extract target navigation information BEFORE triggering any clicks/submits
            const targetInfo = await page.evaluate(() => {
              const getCookie = (n) => {
                const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + n + '=([^;]+)'));
                return m ? decodeURIComponent(m[1]) : '';
              };
              const lid = getCookie('lid');
              const pid = getCookie('pid');
              const vid = getCookie('vid');
              const pages = parseInt(getCookie('pages') || '2', 10);
              const stepCount = parseInt(getCookie('step_count') || '0', 10);
              const nextStep = stepCount + 1;
              const ready = nextStep >= pages;
              const targetFinal = (lid && pid && vid) ? `https://gplinks.co/${lid}?pid=${pid}&vid=${vid}` : '';

              let nextTgt = '';
              if (ready) {
                nextTgt = targetFinal;
              } else {
                const curClean = window.location.href.replace(/#.*$/, '').replace(/\/$/, '');
                if (Array.isArray(window.postsArray) && window.postsArray.length > 0) {
                  const candidate = window.postsArray.find(p => p && p.replace(/#.*$/, '').replace(/\/$/, '') !== curClean);
                  if (candidate) nextTgt = candidate;
                }
                if (!nextTgt && window.randPost && window.randPost.replace(/#.*$/, '').replace(/\/$/, '') !== curClean) {
                  nextTgt = window.randPost;
                }
                if (!nextTgt) {
                  const articleLinks = Array.from(document.querySelectorAll('article a[href], h2.entry-title a[href], .entry-title a[href]'));
                  for (const a of articleLinks) {
                    if (a.href && !a.href.includes('/category/') && !a.href.includes('/author/') && a.href.replace(/\/$/, '') !== curClean) {
                      nextTgt = a.href;
                      break;
                    }
                  }
                }
              }
              return { nextTgt, nextStep, ready, lid, pid, vid, pages, stepCount };
            }).catch(() => null);

            // 2. Submit #adsForm if present (records step on publisher server & triggers HTTP 302 redirect)
            const preNavUrl = page.url();
            const formSubmission = await page.evaluate(() => {
              if (typeof window.playRewardedIfNeeded === 'function') {
                window.playRewardedIfNeeded = function(cb) { if (cb) cb(); };
              }
              const form = document.querySelector('#adsForm');
              if (form) {
                const getCookie = (n) => {
                  const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + n + '=([^;]+)'));
                  return m ? decodeURIComponent(m[1]) : '';
                };
                const stepCount = parseInt(getCookie('step_count') || '0', 10);
                const nextStep = stepCount + 1;
                const pages = parseInt(getCookie('pages') || '3', 10);
                const vid = getCookie('vid');
                const pid = getCookie('pid');
                const lid = getCookie('lid');
                const ready = nextStep >= pages;
                let nextTgt = '';
                if (ready) {
                  nextTgt = (lid && pid && vid) ? `https://gplinks.co/${lid}?pid=${pid}&vid=${vid}` : '';
                } else {
                  const curClean = window.location.href.replace(/#.*$/, '').replace(/\/$/, '');
                  if (Array.isArray(window.postsArray) && window.postsArray.length > 0) {
                    const candidate = window.postsArray.find(p => p && p.replace(/#.*$/, '').replace(/\/$/, '') !== curClean);
                    if (candidate) nextTgt = candidate;
                  }
                  if (!nextTgt && window.randPost && window.randPost.replace(/#.*$/, '').replace(/\/$/, '') !== curClean) {
                    nextTgt = window.randPost;
                  }
                  if (!nextTgt) {
                    const articleLinks = Array.from(document.querySelectorAll('article a[href], h2.entry-title a[href], .entry-title a[href]'));
                    for (const a of articleLinks) {
                      if (a.href && !a.href.includes('/category/') && !a.href.includes('/author/') && a.href.replace(/\/$/, '') !== curClean) {
                        nextTgt = a.href;
                        break;
                      }
                    }
                  }
                }

                // Populate form fields
                if (form.step_id) form.step_id.value = nextStep;
                if (form.ad_impressions) form.ad_impressions.value = Math.max(1, parseInt(getCookie('imps') || '1', 10));
                if (form.visitor_id) form.visitor_id.value = vid;
                if (form.next_target) form.next_target.value = nextTgt;

                // Sync cookies
                document.cookie = `step_count=${nextStep}; path=/; max-age=600`;
                document.cookie = `imps=1; path=/; max-age=600`;

                // Submit form to record step on publisher server and trigger 302 redirect
                HTMLFormElement.prototype.submit.call(form);
                return { submitted: true, nextStep, pages, ready, nextTgt };
              }

              // Non-form publisher flow: trigger continue button click
              const btn = document.querySelector('#NextBtn, .NextBtn, .gpf-btn--continue, .gpf-continue, [data-action="continue"]');
              if (btn) {
                try { btn.click(); } catch (_) {}
              }
              return { submitted: false };
            }).catch(() => ({ submitted: false }));

            if (formSubmission && formSubmission.submitted) {
              log(`[Flow] Submitted #adsForm for step ${formSubmission.nextStep}/${formSubmission.pages} (ready=${formSubmission.ready}), waiting for publisher 302 redirect...`);
              await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
              await new Promise(r => setTimeout(r, 2000));

              // Safety check: if page URL didn't change after form submit, use domNavigate as fallback
              const postNavUrl = page.url();
              if (postNavUrl === preNavUrl && formSubmission.nextTgt) {
                log('[Flow] URL unchanged after form submit, using domNavigate fallback to:', formSubmission.nextTgt);
                await domNavigate(formSubmission.nextTgt, 25000);
              }
            } else if (targetInfo && targetInfo.nextTgt) {
              log(`[Flow] Advancing to ${targetInfo.ready ? 'GPLinks Phase 3' : 'next publisher article'} (step ${targetInfo.nextStep}/${targetInfo.pages}):`, targetInfo.nextTgt);
              await domNavigate(targetInfo.nextTgt, 25000);
            } else {
              await new Promise(r => setTimeout(r, 3000));
            }

            stuckIterations = 0;
          }
          await new Promise(r => setTimeout(r, 2000));
          continue;
        }

        if (state.isVerifyVisible) {
          const now = Date.now();
          if (now - lastVerifyClickTime > 2000) {
            lastVerifyClickTime = now;
            log(`[${state.stepText || 'Flow'}] Countdown finished! Clicking VERIFY button...`);
            // Scroll into view
            await page.evaluate(() => {
              const btn = document.querySelector('.gpf-btn--verify, .gpf-verify, button[class*="verify" i], a[class*="verify" i], [data-action="verify"], #VerifyBtn, .VerifyBtn, button[id*="Verify" i]');
              if (btn) btn.scrollIntoView({ behavior: 'instant', block: 'center' });
            }).catch(() => {});
            await new Promise(r => setTimeout(r, 300));

            // Prefer in-DOM click to prevent CDP physical coordinates from hitting ad overlays
            const domClicked = await page.evaluate(() => {
              const btn = document.querySelector('#VerifyBtn, .VerifyBtn, button[id*="Verify" i], .gpf-btn--verify, .gpf-verify, button[class*="verify" i], a[class*="verify" i], [data-action="verify"]');
              if (btn) {
                try {
                  btn.click();
                  btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                  return true;
                } catch (_) {}
              }
              return false;
            }).catch(() => false);

            if (!domClicked) {
              try {
                const verifySelector = await page.evaluate(() => {
                  const selectors = ['#VerifyBtn', '.VerifyBtn', 'button[id*="Verify" i]', '.gpf-btn--verify', '.gpf-verify', 'button[class*="verify" i]', 'a[class*="verify" i]', '[data-action="verify"]'];
                  for (const s of selectors) {
                    const el = document.querySelector(s);
                    if (el && window.getComputedStyle(el).display !== 'none') return s;
                  }
                  return '#VerifyBtn';
                }).catch(() => '#VerifyBtn');
                const clicked = await humanClick(page, verifySelector);
                if (!clicked) {
                  await page.click(verifySelector).catch(() => {});
                }
              } catch (_) {}
            }

            // Immediately mark verify clicked in page context, hide verifyBtn with !important, and reveal continue wrap & button
            await page.evaluate(() => {
              window.__gpfVerifyClicked = true;
              const vBtn = document.querySelector('#VerifyBtn, .VerifyBtn, button[id*="Verify" i], .gpf-btn--verify, .gpf-verify');
              if (vBtn) {
                vBtn.style.removeProperty('display');
                vBtn.style.setProperty('display', 'none', 'important');
                vBtn.hidden = true;
              }
              const contWrap = document.querySelector('#GoNewxtDiv, [id*="GoNewxt" i], .gpf-continue-wrap, .gpf-continue-wrapper');
              if (contWrap) {
                contWrap.style.removeProperty('display');
                contWrap.style.setProperty('display', 'block', 'important');
                contWrap.style.setProperty('visibility', 'visible', 'important');
                contWrap.hidden = false;
              }
              const contBtn = document.querySelector('#NextBtn, .NextBtn, #GoNewxtDiv a, a.NextBtn, .gpf-btn--continue, .gpf-continue');
              if (contBtn) {
                contBtn.style.removeProperty('display');
                contBtn.style.setProperty('display', 'inline-block', 'important');
                contBtn.style.setProperty('visibility', 'visible', 'important');
                contBtn.hidden = false;
              }
              // Also ensure playRewardedIfNeeded won't block NextBtn
              if (typeof window.playRewardedIfNeeded === 'function') {
                window.playRewardedIfNeeded = function(cb) { if (cb) cb(); };
              }
            }).catch(() => {});

            stuckIterations = 0;
          }
          await new Promise(r => setTimeout(r, 1500));
          continue;
        }

        // If stuck for too long after timer has finished, attempt to reveal and trigger Verify or Next
        if (stuckIterations > 20 && state.timerValue <= 0 && !state.isVerifyVisible && !state.isContVisible) {
          log('Stuck in Phase 2 with timer at 0 — attempting to reveal and trigger Verify/Next button...');
          await page.evaluate(() => {
            const v = document.querySelector('#VerifyBtn, .VerifyBtn');
            if (v) {
              v.style.setProperty('display', 'flex', 'important');
              v.style.setProperty('visibility', 'visible', 'important');
              v.hidden = false;
              v.click();
            }
            const n = document.querySelector('#NextBtn, .NextBtn');
            if (n && window.getComputedStyle(n).display !== 'none') {
              n.click();
            }
          }).catch(() => {});
        }

        // Timer is at 0 but no button visible — try force-triggering the step via REST API
        if (state.timerValue === 0 && !state.isVerifyVisible && !state.isContVisible && !restApiFallbackAttempted) {
          log('Timer at 0 but no button visible — trying REST API advance...');
          const restResult = await page.evaluate(async () => {
            try {
              let cfg = window.gpfConfig || window.gpfBoot;
              if (!cfg || !cfg.rest) {
                // Try to find REST base from script tags or data attributes
                const restEl = document.querySelector('[data-gpf-rest]');
                if (restEl) {
                  cfg = { rest: restEl.getAttribute('data-gpf-rest'), nonce: restEl.getAttribute('data-gpf-nonce') || '' };
                }
              }
              if (!cfg || !cfg.rest) return { error: 'No REST config found' };

              const res = await fetch(cfg.rest + 'advance', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': cfg.nonce || '' },
                credentials: 'same-origin',
                body: JSON.stringify({ imps: 0 })
              });
              return await res.json();
            } catch (e) {
              return { error: e.message };
            }
          }).catch(() => ({ error: 'evaluate failed' }));
          log('REST API advance result during loop:', JSON.stringify(restResult));
          if (restResult && restResult.url) {
            await domNavigate(restResult.url, 20000);
            stuckIterations = 0;
            continue;
          }
        }

        // If stuck for too long (>10 iterations ≈ 15s), try REST API force advance or browser cookie advance
        if (stuckIterations > 10) {
          if (state.hasGpfConfig && !restApiFallbackAttempted) {
            restApiFallbackAttempted = true;
            log('Stuck for too long, attempting early REST API force advance...');
            const forceResult = await page.evaluate(async () => {
              try {
                let cfg = window.gpfConfig || window.gpfBoot;
                if (!cfg || !cfg.rest) return { error: 'No REST config' };
                // Try advancing through all remaining steps
                for (let step = 0; step < 5; step++) {
                  const res = await fetch(cfg.rest + 'advance', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': cfg.nonce || '' },
                    credentials: 'same-origin',
                    body: JSON.stringify({ imps: 0 })
                  });
                  const adv = await res.json();
                  if (adv && adv.url) return adv;
                }
                return { error: 'no redirect URL returned' };
              } catch (e) {
                return { error: e.message };
              }
            }).catch(() => ({ error: 'evaluate failed' }));
            log('Force advance result:', JSON.stringify(forceResult));
            if (forceResult && forceResult.url) {
              await domNavigate(forceResult.url, 20000);
              stuckIterations = 0;
              continue;
            }
          } else {
            // For custom publisher blogs (e.g. skrresults.com), try browser cookies direct advance
            try {
              const pageCookies = await page.cookies();
              const cLid = pageCookies.find(c => c.name === 'lid')?.value;
              const cPid = pageCookies.find(c => c.name === 'pid')?.value;
              const cVid = pageCookies.find(c => c.name === 'vid')?.value;
              if (cLid && cPid && cVid) {
                const cStep = parseInt(pageCookies.find(c => c.name === 'step_count')?.value || '0', 10);
                const cPages = parseInt(pageCookies.find(c => c.name === 'pages')?.value || '2', 10);
                if (cStep >= cPages && cPages > 0) {
                  const directUrl = `https://gplinks.co/${cLid}?pid=${cPid}&vid=${cVid}`;
                  log('All steps completed! Advancing directly to GPLinks Phase 3 via cookies:', directUrl);
                  await domNavigate(directUrl, 25000);
                  stuckIterations = 0;
                  continue;
                } else {
                  // Stuck on an intermediate step: navigate to the next article
                  log(`Stuck on step ${cStep} of ${cPages}, finding next article to advance...`);
                  const nextArticle = await page.evaluate(() => {
                    if (Array.isArray(window.postsArray) && window.postsArray.length > 0) {
                      const cur = window.location.href.replace(/#.*$/, '').replace(/\/$/, '');
                      return window.postsArray.find(p => p && p.replace(/#.*$/, '').replace(/\/$/, '') !== cur) || window.postsArray[0];
                    }
                    return window.randPost || null;
                  }).catch(() => null);
                  if (nextArticle && nextArticle.replace(/#.*$/, '').replace(/\/$/, '') !== page.url().replace(/#.*$/, '').replace(/\/$/, '')) {
                    log('Navigating to next article in publisher flow:', nextArticle);
                    await domNavigate(nextArticle, 20000);
                    stuckIterations = 0;
                    continue;
                  }
                }
              }
            } catch (_) {}
          }
        }
      }

      await new Promise(r => setTimeout(r, 1500));
    }

    // Fallback: if still on article and DOM navigation didn't trigger, trigger advance directly in page
    if (!page.url().includes('gplinks.co') && !page.url().includes('gplinks.com')) {
      log('Phase 2 fallback: Triggering direct advance() in page context...');

      // Strategy 1: Call the WordPress gplinks-flow REST API directly
      const advanceResult = await page.evaluate(async () => {
        try {
          let cfg = window.gpfConfig;
          const boot = window.gpfBoot || {};
          const restBase = (cfg && cfg.rest) || (boot && boot.rest) || '';

          if (!restBase) {
            // Try to discover REST base from page metadata
            const restEl = document.querySelector('[data-gpf-rest], [data-rest-url]');
            if (restEl) {
              const discoveredRest = restEl.getAttribute('data-gpf-rest') || restEl.getAttribute('data-rest-url');
              if (discoveredRest) {
                cfg = { rest: discoveredRest, nonce: restEl.getAttribute('data-gpf-nonce') || restEl.getAttribute('data-nonce') || '' };
              }
            }
            if (!cfg || !cfg.rest) return { error: 'No REST base found (gpfConfig/gpfBoot/data-attr all missing)' };
          }

          if (!cfg || !cfg.nonce) {
            const body = document.body;
            const postId = (body.className.match(/postid-(\d+)/) || [])[1] ||
                           (body.id && body.id.match(/post-(\d+)/) || [])?.[1];
            if (!postId) return { error: 'No post ID found in body class' };
            try {
              const finalRest = (cfg && cfg.rest) || restBase;
              const r = await fetch(finalRest + 'render?post=' + postId, {
                headers: { 'X-Requested-With': 'gpf' },
                credentials: 'same-origin'
              });
              const data = await r.json();
              cfg = data.config || data;
            } catch (e) {
              return { error: 'render fetch failed: ' + e.message };
            }
          }

          if (!cfg || !cfg.nonce || !cfg.rest) return { error: 'No valid nonce available' };

          // Try advancing through up to 5 remaining steps (some publishers add extra steps)
          for (let step = 0; step < 5; step++) {
            try {
              const res = await fetch(cfg.rest + 'advance', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': cfg.nonce },
                credentials: 'same-origin',
                body: JSON.stringify({ imps: 0 })
              });
              const adv = await res.json();
              if (adv && adv.url) {
                return { url: adv.url };
              }
            } catch (_) {}
            // Small delay between advance calls
            await new Promise(r => setTimeout(r, 500));
          }
          return { error: 'advance did not return a redirect URL' };
        } catch (e) {
          return { error: e.message };
        }
      }).catch(() => ({ error: 'evaluate failed' }));

      if (advanceResult && advanceResult.url) {
        log('Fallback advance() returned URL:', advanceResult.url);
        await domNavigate(advanceResult.url, 20000);
      } else {
        log('Fallback advance() failed:', advanceResult ? advanceResult.error : 'null');

        // Strategy 2: Scrape page or read cookies for any gplinks redirect URL
        let gplinksUrl = await page.evaluate(() => {
          // Check cookies first — only valid if all steps have actually been completed
          try {
            const matchLid = document.cookie.match(/(?:^|;\s*)lid=([^;]+)/);
            const matchPid = document.cookie.match(/(?:^|;\s*)pid=([^;]+)/);
            const matchVid = document.cookie.match(/(?:^|;\s*)vid=([^;]+)/);
            const matchPages = document.cookie.match(/(?:^|;\s*)pages=([^;]+)/);
            const matchStep = document.cookie.match(/(?:^|;\s*)step_count=([^;]+)/);
            if (matchLid && matchPid && matchVid) {
              const pages = parseInt(matchPages ? matchPages[1] : '2', 10);
              const stepCount = matchStep ? parseInt(matchStep[1], 10) : 0;
              if (stepCount >= pages && pages > 0) {
                return `https://gplinks.co/${matchLid[1]}?pid=${matchPid[1]}&vid=${matchVid[1]}`;
              }
            }
          } catch (_) {}
          // Check anchor tags
          const allLinks = Array.from(document.querySelectorAll('a[href]'));
          for (const a of allLinks) {
            if ((a.href.includes('gplinks.co') || a.href.includes('gplinks.com')) &&
                (a.href.includes('?pid=') || a.href.includes('&vid='))) {
              return a.href;
            }
          }
          // Check inline scripts
          const scripts = Array.from(document.querySelectorAll('script'));
          for (const s of scripts) {
            const text = s.textContent || '';
            // Multiple patterns for gplinks return URLs
            const patterns = [
              /https?:\/\/gplinks\.co[^\s"'<>]+\?pid=[^\s"'<>]+/,
              /https?:\/\/gplinks\.com[^\s"'<>]+\?pid=[^\s"'<>]+/,
              /["']redirect["']\s*:\s*["'](https?:\/\/gplinks\.[^"']+)["']/,
              /["']url["']\s*:\s*["'](https?:\/\/gplinks\.[^"']+)["']/,
              /window\.location\s*=\s*["'](https?:\/\/gplinks\.[^"']+)["']/
            ];
            for (const p of patterns) {
              const match = text.match(p);
              if (match) return match[1] || match[0];
            }
          }
          // Check meta refresh tags
          const metaRefresh = document.querySelector('meta[http-equiv="refresh"]');
          if (metaRefresh) {
            const content = metaRefresh.getAttribute('content') || '';
            const urlMatch = content.match(/url\s*=\s*(.+)/i);
            if (urlMatch && (urlMatch[1].includes('gplinks.co') || urlMatch[1].includes('gplinks.com'))) {
              return urlMatch[1].trim();
            }
          }
          return null;
        }).catch(() => null);

        // Also check browser-level cookies from CDP
        if (!gplinksUrl) {
          try {
            const cookies = await page.cookies();
            const lidC = cookies.find(c => c.name === 'lid')?.value;
            const pidC = cookies.find(c => c.name === 'pid')?.value;
            const vidC = cookies.find(c => c.name === 'vid')?.value;
            const stepC = parseInt(cookies.find(c => c.name === 'step_count')?.value || '0', 10);
            const pagesC = parseInt(cookies.find(c => c.name === 'pages')?.value || '2', 10);
            if (lidC && pidC && vidC && stepC >= pagesC && pagesC > 0) {
              gplinksUrl = `https://gplinks.co/${lidC}?pid=${pidC}&vid=${vidC}`;
            }
          } catch (_) {}
        }

        if (gplinksUrl) {
          log('Fallback: Found gplinks URL in page DOM/cookies:', gplinksUrl);
          await domNavigate(gplinksUrl, 25000);
        } else {
          // Strategy 3: Reload the page to re-trigger gpf plugin and try one more time
          if (state && state.hasGpfConfig) {
            log('Fallback: Reloading page to re-trigger gpf plugin...');
            await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
            await new Promise(r => setTimeout(r, 5000));

            // After reload, try REST API advance one more time
            const reloadAdvance = await page.evaluate(async () => {
              try {
                const cfg = window.gpfConfig || window.gpfBoot;
                if (!cfg || !cfg.rest || !cfg.nonce) return { error: 'No config after reload' };
                for (let step = 0; step < 5; step++) {
                  const res = await fetch(cfg.rest + 'advance', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': cfg.nonce },
                    credentials: 'same-origin',
                    body: JSON.stringify({ imps: 0 })
                  });
                  const adv = await res.json();
                  if (adv && adv.url) return adv;
                  await new Promise(r => setTimeout(r, 300));
                }
                return { error: 'Still no redirect after reload' };
              } catch (e) {
                return { error: e.message };
              }
            }).catch(() => ({ error: 'evaluate failed' }));

            if (reloadAdvance && reloadAdvance.url) {
              log('Post-reload advance succeeded:', reloadAdvance.url);
              await domNavigate(reloadAdvance.url, 20000);
            }
          }
        }
      }

      await new Promise(r => setTimeout(r, 5000));
    }

    // Guardrail: Ensure Phase 2 actually reached GPLinks Phase 3 page before proceeding
    const phase2EndUrl = page.url();
    if (!phase2EndUrl.includes('gplinks.co') && !phase2EndUrl.includes('gplinks.com')) {
      throw new Error(`Phase 2 failed: Publisher flow did not redirect back to GPLinks (remained on ${phase2EndUrl})`);
    }
    if (phase2EndUrl.includes('link-error')) {
      throw new Error(`Publisher redirect resulted in link-error: ${phase2EndUrl}`);
    }

    // ----------------------------------------------------
    // PHASE 3: Turnstile Solver & Destination Extraction
    // ----------------------------------------------------
    log('Phase 3: Resolving Turnstile & Destination link on:', page.url());

    // In Scraping Browser mode, attach a fresh CDP session to Phase 3 page and trigger Captcha.solve
    let phase3Cdp = null;
    let captchaSolveFailed = false;
    let captchaSolveError = '';
    if (isScrapingBrowser) {
      try {
        phase3Cdp = await page.target().createCDPSession();
        log('Created fresh Phase 3 CDP session for Captcha.solve');
        phase3Cdp.send('Captcha.solve', { detectTimeout: 45000 }).then((res) => {
          log('Phase 3 Captcha.solve response:', JSON.stringify(res));
          if (res && res.status === 'solve_failed') {
            captchaSolveFailed = true;
            captchaSolveError = res.error || 'solve_failed';
          }
        }).catch((err) => {
          log('Phase 3 Captcha.solve note:', err.message);
          // Only mark solve failed on explicit captcha failure, not on CDP disconnects or target closes
          if (err.message && err.message.includes('solve_fail')) {
            captchaSolveFailed = true;
            captchaSolveError = err.message;
          }
        });
      } catch (err) {
        log('Could not create Phase 3 CDP session:', err.message);
      }
    }

    // Scroll turnstile element into view so real-browser solver detects it
    await page.evaluate(() => {
      const el = document.querySelector('.cf-turnstile, [data-sitekey], iframe[src*="cloudflare"], #captchaLinksGo');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }).catch(() => {});

    let destinationUrl = null;
    let capturedDestinationUrl = null;
    const phase3MaxWaitMs = isScrapingBrowser ? 60000 : 75000;
    const phase3Start = Date.now();

    const isFinalUrl = (u) => {
      if (!u || u.includes('about:blank') || u.startsWith('chrome-error://') || u.startsWith('chrome://')) return false;
      if (u.includes('gplinks.co') || u.includes('gplinks.com')) return false;
      if (publisherOrigin && u.startsWith(publisherOrigin)) return false;
      if (u.includes('aquaguardservices.co.in')) return false;
      // Reject any browser warming targets or search engines from being mistaken as destination
      if (u.includes('news.ycombinator.com') || u.includes('wikipedia.org') || u.includes('google.com') || u.includes('youtube.com')) return false;
      return true;
    };

    const phase3NavHandler = (frame) => {
      try {
        if (frame === page.mainFrame()) {
          const u = frame.url();
          if (isFinalUrl(u)) {
            capturedDestinationUrl = u;
            log('Phase 3: Captured destination URL via frame navigation:', u);
          }
        }
      } catch (_) {}
    };
    page.on('framenavigated', phase3NavHandler);

    // Intercept the AJAX POST to /links/go which returns {"status":"success","url":"..."}
    const phase3ResponseHandler = async (res) => {
      try {
        const resUrl = res.url();
        if (resUrl.includes('/links/go') && res.request().method() === 'POST') {
          const text = await res.text().catch(() => '');
          log('Phase 3: Intercepted /links/go response:', text.substring(0, 200));
          try {
            const json = JSON.parse(text);
            if (json && json.url && json.status === 'success') {
              capturedDestinationUrl = json.url;
              log('Phase 3: Captured destination URL from /links/go AJAX:', json.url);
            }
          } catch (_) {}
        }
      } catch (_) {}
    };
    page.on('response', phase3ResponseHandler);

    // Inject fetch/XHR interceptor to capture /links/go destination from AJAX response
    await page.evaluate(() => {
      // Patch fetch
      const origFetch = window.fetch;
      window.fetch = function(...args) {
        const url = (typeof args[0] === 'string') ? args[0] : (args[0] && args[0].url) || '';
        return origFetch.apply(this, args).then(response => {
          if (url.includes('/links/go')) {
            response.clone().text().then(text => {
              try {
                const json = JSON.parse(text);
                if (json && json.url && json.status === 'success') {
                  window.__gplinks_destination = json.url;
                  window.location.href = json.url;
                }
              } catch (_) {}
            }).catch(() => {});
          }
          return response;
        });
      };
      // Patch XMLHttpRequest
      const origOpen = XMLHttpRequest.prototype.open;
      const origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function(method, url, ...rest) {
        this.__gplinks_url = url;
        return origOpen.call(this, method, url, ...rest);
      };
      XMLHttpRequest.prototype.send = function(...args) {
        if (this.__gplinks_url && this.__gplinks_url.includes('/links/go')) {
          this.addEventListener('load', () => {
            try {
              const json = JSON.parse(this.responseText);
              if (json && json.url && json.status === 'success') {
                window.__gplinks_destination = json.url;
                window.location.href = json.url;
              }
            } catch (_) {}
          });
        }
        return origSend.apply(this, args);
      };
    }).catch(() => {});

    while (Date.now() - phase3Start < phase3MaxWaitMs) {
      if (capturedDestinationUrl) {
        destinationUrl = capturedDestinationUrl;
        break;
      }
      // Also check in-page captured destination (from fetch/XHR interceptor)
      if (!capturedDestinationUrl) {
        const inPageDest = await page.evaluate(() => window.__gplinks_destination).catch(() => null);
        if (inPageDest && isFinalUrl(inPageDest)) {
          capturedDestinationUrl = inPageDest;
          log('Phase 3: Captured destination URL from in-page interceptor:', inPageDest);
          destinationUrl = inPageDest;
          break;
        }
      }
      const cur = page.url();
      if (isFinalUrl(cur)) {
        destinationUrl = cur;
        break;
      }

      // Also check in-page captured destination (from fetch/XHR interceptor)
      if (!capturedDestinationUrl) {
        const inPageDest = await page.evaluate(() => window.__gplinks_destination).catch(() => null);
        if (inPageDest && isFinalUrl(inPageDest)) {
          capturedDestinationUrl = inPageDest;
          log('Phase 3: Captured destination URL from in-page interceptor:', inPageDest);
        }
      }

      // Check if Chrome error page contains destination URL (e.g. Telegram t.me tunnel error)
      if (cur.startsWith('chrome-error://')) {
        const extracted = await page.evaluate(() => {
          const body = document.body ? document.body.innerText : '';
          const match = body.match(/https?:\/\/[^\s]+/);
          return match ? match[0] : null;
        }).catch(() => null);
        if (extracted) {
          destinationUrl = extracted;
          break;
        }
      }

      const info = await page.evaluate(() => {
        const inp = document.querySelector('input[name="cf-turnstile-response"], [name*="turnstile"], [name="g-recaptcha-response"]');
        const timer = document.querySelector('#timer, .timer');
        const btn = document.querySelector('a.get-link, #captchaButton');
        const form = document.querySelector('#go-link');
        const bodyText = document.body ? document.body.innerText : '';

        return {
          url: window.location.href,
          tokenLen: inp && inp.value ? inp.value.length : 0,
          timerText: timer ? timer.innerText.trim() : null,
          btnText: btn ? btn.innerText.trim() : null,
          btnDisabled: btn ? (btn.classList.contains('disabled') || btn.hasAttribute('disabled')) : null,
          hasForm: !!form,
          hasIpChanged: bodyText.includes('IP address changed') || bodyText.includes('IP Address Changed')
        };
      }).catch(() => null);

      if (info) {
        // Detect the "IP Address Changed" security interstitial and fail fast
        if (info.hasIpChanged) {
          throw new Error(`IP address changed mid-session on ${info.url} — proxy session was not stable (try a sticky/ISP proxy)`);
        }

        log(`Phase 3 status: timer="${info.timerText}", tokenLen=${info.tokenLen}, disabled=${info.btnDisabled}, text="${info.btnText}"`);

        if (isFinalUrl(info.url)) {
          destinationUrl = info.url;
          break;
        }

        // If Turnstile is still pending, attempt solving / clicking
        // (In Scraping Browser mode, give cloud solver first 10s, then attempt gentle fallback clicks)
        const elapsedP3 = Date.now() - phase3Start;
        if (info.tokenLen === 0) {
          const shouldAttemptClick = !isScrapingBrowser ? (elapsedP3 > 5000) : (elapsedP3 > 10000);
          if (shouldAttemptClick && (elapsedP3 % 4000 < 1500)) {
            // Strategy 1: Click the Turnstile widget container directly via CDP (bounding box)
            try {
              const turnstileBox = await page.evaluate(() => {
                const selectors = [
                  '.cf-turnstile', '[data-sitekey]', 'iframe[src*="cloudflare"]',
                  'iframe[src*="turnstile"]', '#captchaLinksGo', '.turnstile-container',
                  '.h-captcha', 'iframe[src*="challenge"]'
                ];
                for (const sel of selectors) {
                  const el = document.querySelector(sel);
                  if (el) {
                    const rect = el.getBoundingClientRect();
                    if (rect.width > 0 && rect.height > 0) {
                      return {
                        x: rect.x + rect.width / 2,
                        y: rect.y + rect.height / 2,
                        w: rect.width,
                        h: rect.height,
                        sel
                      };
                    }
                  }
                }
                return null;
              }).catch(() => null);

              if (turnstileBox) {
                // CDP-level mouse click on the Turnstile checkbox via human trajectory
                const clickX = turnstileBox.x - (turnstileBox.w / 2) + Math.min(35, turnstileBox.w * 0.15);
                const clickY = turnstileBox.y;
                log(`Clicking Turnstile checkbox at (${clickX.toFixed(0)}, ${clickY.toFixed(0)}) [${turnstileBox.sel}] size: ${turnstileBox.w.toFixed(0)}x${turnstileBox.h.toFixed(0)}`);
                await humanMouseMove(page, clickX, clickY).catch(() => {});
                await page.mouse.down().catch(() => {});
                await new Promise(r => setTimeout(r, Math.floor(Math.random() * 60) + 70));
                await page.mouse.up().catch(() => {});
                await new Promise(r => setTimeout(r, 500));
              }
            } catch (_) {}

            // Strategy 2: Try clicking inside the Turnstile iframe directly
            try {
              const frames = page.frames();
              for (const f of frames) {
                if (f.url().includes('cloudflare') || f.url().includes('turnstile') || f.url().includes('challenge')) {
                  const box = await f.$('input[type="checkbox"], .ctp-checkbox-label, #challenge-stage, .mark, .cb-lb, label');
                  if (box) {
                    await box.click().catch(() => {});
                    log('Attempted click on Turnstile element inside iframe');
                    break;
                  }
                }
              }
            } catch (_) {}
          }
        }

        // If Turnstile solved but button is still disabled, try direct AJAX form submission
        if (info.tokenLen > 50 && info.btnDisabled !== false) {
          log(`Turnstile solved (tokenLen=${info.tokenLen}) but button still disabled. Trying direct AJAX submission...`);
          const ajaxResult = await page.evaluate(async () => {
            try {
              const form = document.querySelector('#go-link');
              if (!form) return { error: 'No #go-link form' };
              const token = (form && form.querySelector('input[name="_token"]')) || document.querySelector('input[name="_token"]');
              const cfToken = (form && form.querySelector('input[name="cf-turnstile-response"]')) || document.querySelector('input[name="cf-turnstile-response"], [name*="turnstile"]');
              if (!token || !cfToken || !cfToken.value) return { error: 'Missing tokens' };
              const formData = new URLSearchParams();
              formData.append('_token', token.value);
              formData.append('cf-turnstile-response', cfToken.value);
              const action = form.action || (window.location.origin + '/links/go');
              const res = await fetch(action, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                  'X-Requested-With': 'XMLHttpRequest'
                },
                credentials: 'same-origin',
                body: formData.toString()
              });
              return await res.json();
            } catch (e) { return { error: e.message }; }
          }).catch(() => ({ error: 'evaluate failed' }));
          log('Direct AJAX result:', JSON.stringify(ajaxResult));
          if (ajaxResult && ajaxResult.url && ajaxResult.status === 'success') {
            capturedDestinationUrl = ajaxResult.url;
            log('Captured destination from direct AJAX:', ajaxResult.url);
          }
        }

        // Fast-fail only if Scraping Browser exceeded 45s without acquiring a Turnstile token
        if (isScrapingBrowser && elapsedP3 > 45000 && info.tokenLen === 0) {
          throw new Error(`Turnstile solver timed out (no token after 45s) — rotating session`);
        }

        // When Turnstile is solved (tokenLen > 50) and button is enabled (btnDisabled === false)
        if (info.tokenLen > 50 && info.btnDisabled === false) {
          log('Turnstile solved and Get Link button enabled! Submitting with human click...');
          await humanClick(page, 'a.get-link, #captchaButton').catch(() => {});
          await page.evaluate(() => {
            const btn = document.querySelector('a.get-link, #captchaButton');
            if (btn) btn.click();
            const form = document.querySelector('#go-link');
            if (form) {
              form.classList.add('go-link');
              form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            }
          }).catch(() => {});

          await new Promise(r => setTimeout(r, 4000));

          // Check AJAX-captured destination first (the /links/go response handler)
          if (capturedDestinationUrl) {
            destinationUrl = capturedDestinationUrl;
            log('Phase 3: Got destination from /links/go AJAX after form submit:', destinationUrl);
            break;
          }
          // Check in-page interceptor
          const postSubmitDest = await page.evaluate(() => window.__gplinks_destination).catch(() => null);
          if (postSubmitDest && isFinalUrl(postSubmitDest)) {
            destinationUrl = postSubmitDest;
            log('Phase 3: Got destination from in-page interceptor after form submit:', destinationUrl);
            break;
          }
          const afterClick = page.url();
          if (isFinalUrl(afterClick)) {
            destinationUrl = afterClick;
            break;
          }
        }
      }

      await new Promise(r => setTimeout(r, 1500));
    }

    page.off('framenavigated', phase3NavHandler);
    page.off('response', phase3ResponseHandler);

    if (!destinationUrl) {
      // Final fallback: check AJAX-captured destination
      if (capturedDestinationUrl && isFinalUrl(capturedDestinationUrl)) {
        destinationUrl = capturedDestinationUrl;
      }
      // Final fallback: check in-page interceptor variable
      if (!destinationUrl) {
        const lastChanceDest = await page.evaluate(() => window.__gplinks_destination).catch(() => null);
        if (lastChanceDest && isFinalUrl(lastChanceDest)) {
          destinationUrl = lastChanceDest;
        }
      }
      if (!destinationUrl) {
        const finalCheck = page.url();
        if (isFinalUrl(finalCheck)) {
          destinationUrl = finalCheck;
        } else {
          throw new Error(`Timed out waiting for destination link on ${page.url()}`);
        }
      }
    }

    log(`SUCCESS! Final destination URL resolved: ${destinationUrl}`);

    // Ensure IP metadata lookup is completed before returning
    if (isScrapingBrowser) {
      if (!proxyDetails.ip || proxyDetails.ip === 'Pending...') {
        proxyDetails.ip = 'Scraping Browser Cloud';
      }
      if (!proxyDetails.isp) {
        proxyDetails.isp = 'Bright Data Scraping Browser';
      }
    } else if (ipInfoPromise) {
      const finalIpInfo = await ipInfoPromise.catch(() => null);
      if (finalIpInfo) {
        if (finalIpInfo.ip) proxyDetails.ip = finalIpInfo.ip;
        if (finalIpInfo.country) proxyDetails.countryCode = finalIpInfo.country;
        if (finalIpInfo.geo && finalIpInfo.geo.city) proxyDetails.city = finalIpInfo.geo.city;
        if (finalIpInfo.geo && finalIpInfo.geo.region_name) proxyDetails.region = finalIpInfo.geo.region_name;
        if (finalIpInfo.asn && finalIpInfo.asn.org_name) proxyDetails.isp = finalIpInfo.asn.org_name;
      }
    }

    if (options.fullResult) {
      return {
        url: destinationUrl,
        destinationUrl,
        proxyDetails
      };
    }

    return destinationUrl;

  } finally {
    try {
      proxyDetails.dataUsedKb = Math.round(bytesTransferred / 1024);
      proxyDetails.bandwidthKB = proxyDetails.dataUsedKb;
      proxyDetails.blockedCount = blockedRequestsCount + mockedRequestsCount;
      proxyDetails.mockedCount = mockedRequestsCount;
      log(`Bandwidth report: ~${proxyDetails.dataUsedKb} KB consumed (${proxyDetails.blockedCount} requests neutralized: ${blockedRequestsCount} blocked, ${mockedRequestsCount} smart-mocked)`);
    } catch (_) {}
    await browser.close().catch(() => {});
  }
}

module.exports = { expandGplinks, getChromePath, getProxy, getScrapingBrowserConfig };

