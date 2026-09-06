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
 * Load proxy from .env (Bright Data) first, then fall back to proxies.txt
 */
function getProxy() {
  // Priority 1: Bright Data credentials from .env
  const bdHost = process.env.BRIGHT_DATA_PROXY_HOST;
  const bdPort = process.env.BRIGHT_DATA_PROXY_PORT;
  const bdUser = process.env.BRIGHT_DATA_PROXY_USERNAME;
  const bdPass = process.env.BRIGHT_DATA_PROXY_PASSWORD;

  if (bdHost && bdPort && bdUser && bdPass) {
    // Generate a unique session ID per click to get a fresh IP, but keep it
    // stable within the click so the IP stays pinned throughout the entire
    // multi-phase gplinks flow (Phase 1 → Phase 2 → Phase 3).
    // Bright Data ISP/residential proxies bind a session to a single IP as
    // long as the same session-ID is used, preventing "IP Address Changed"
    // errors on gplinks.
    const sessionId = `s${Date.now()}${Math.random().toString(36).slice(2, 8)}`;

    // Pick a random country from BRIGHT_DATA_COUNTRIES (e.g. "in,bd,id,us")
    const countriesRaw = process.env.BRIGHT_DATA_COUNTRIES || '';
    const countries = countriesRaw.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
    let countryTag = '';
    let pickedCountry = '';
    if (countries.length > 0) {
      pickedCountry = countries[Math.floor(Math.random() * countries.length)];
      countryTag = `-country-${pickedCountry}`;
      console.log(`[Proxy] 🌍 Selected country: ${pickedCountry.toUpperCase()} (from ${countries.join(', ')})`);
    }

    // Build username: base + country + session
    let usernameWithSession = bdUser;
    if (countryTag && !bdUser.includes('-country-')) {
      usernameWithSession += countryTag;
    }
    if (!usernameWithSession.includes('-session-')) {
      usernameWithSession += `-session-${sessionId}`;
    }

    return {
      proxy: { host: bdHost, port: parseInt(bdPort, 10), username: usernameWithSession, password: bdPass },
      source: `.env (Bright Data${countryTag ? ' ' + countryTag.replace('-country-', '').toUpperCase() : ''} session ${sessionId})`,
      country: pickedCountry ? pickedCountry.toUpperCase() : 'ANY',
      sessionId: sessionId
    };
  }

  // Priority 2: proxies.txt file
  try {
    if (!fs.existsSync(PROXIES_FILE)) return { proxy: null, source: 'direct', country: 'DIRECT', sessionId: 'none' };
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
      return { proxy: picked, source: 'proxies.txt', country: 'PROXY_FILE', sessionId: 'manual' };
    }
  } catch (_) {}

  return { proxy: null, source: 'direct', country: 'DIRECT', sessionId: 'none' };
}


/**
 * Load Bright Data Scraping Browser (Browser API) WebSocket configuration
 */
function getScrapingBrowserConfig() {
  const host = process.env.BRD_BROWSER_HOST || 'brd.superproxy.io';
  const port = process.env.BRD_BROWSER_PORT || 9222;
  const user = process.env.BRD_BROWSER_USERNAME;
  const pass = process.env.BRD_BROWSER_PASSWORD;

  if (!user || !pass) return null;

  const sessionId = `s${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
  const countriesRaw = process.env.BRD_BROWSER_COUNTRIES || process.env.BRIGHT_DATA_COUNTRIES || '';
  const countries = countriesRaw.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
  let countryTag = '';
  let pickedCountry = '';

  if (countries.length > 0) {
    pickedCountry = countries[Math.floor(Math.random() * countries.length)];
    countryTag = `-country-${pickedCountry}`;
    console.log(`[BrowserAPI] 🌍 Selected country: ${pickedCountry.toUpperCase()} (from ${countries.join(', ')})`);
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
  const log = (...args) => {
    if (debug) console.log('[GPLinks]', ...args);
  };

  const engineMode = (options.mode || process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();
  const sbrConfig = engineMode === 'scraping_browser' ? getScrapingBrowserConfig() : null;
  const isScrapingBrowser = engineMode === 'scraping_browser' && !!sbrConfig;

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
    source: isScrapingBrowser ? sbrConfig.source : 'Direct'
  };

  if (isScrapingBrowser) {
    proxyDetails.country = sbrConfig.country;
    proxyDetails.countryCode = sbrConfig.country;
    proxyDetails.sessionId = sbrConfig.sessionId;
    log(`[Engine] Using Bright Data Scraping Browser API (WebSocket CDP)`);
  } else {
    log(`[Engine] Using Local Chromium + Real-Browser + ISP Proxy`);
    proxyResult = options.proxy
      ? { proxy: options.proxy, source: 'custom', country: 'CUSTOM', sessionId: 'custom' }
      : getProxy();
    proxy = proxyResult.proxy;
    proxyDetails.country = proxyResult.country || 'ANY';
    proxyDetails.countryCode = proxyResult.country || 'ANY';
    proxyDetails.sessionId = proxyResult.sessionId || '';
    proxyDetails.source = proxyResult.source || 'Direct';

    // Background fetch external IP metadata from Bright Data superproxy
    ipInfoPromise = proxy ? fetchProxyIpInfo(proxy) : Promise.resolve(null);
    ipInfoPromise.then((info) => {
      if (info) {
        if (info.error) {
          proxyDetails.error = info.error;
          proxyDetails.isSuspended = info.isSuspended || false;
          proxyDetails.ip = info.isSuspended ? 'Account Suspended' : (info.statusCode === 407 ? 'Auth Failed' : 'Proxy Error');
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

  if (options.context) {
    options.context.proxyDetails = proxyDetails;
  }

  let browser;
  let page;
  let cdpClient = null;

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
        await page.setViewport({ width: 1280, height: 800 });
        proxyDetails.ip = 'Scraping Browser Cloud';
        proxyDetails.isp = 'Bright Data Scraping Browser';
        break;
      } catch (err) {
        log(`Scraping Browser connect attempt ${attempt} failed: ${err.message}`);
        if (attempt === 2) throw err;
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
      // ── Additional bandwidth optimizations ──
      '--window-size=800,600',            // Smaller viewport = smaller responsive images
      '--disable-features=Prerender2,SpeculationRulesPrefetchProxy,MediaRouter,OptimizationHints', // No speculative loading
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

  try {
    if (!isScrapingBrowser) {
      // ── ANTI AD-BLOCKER DETECTION + BANDWIDTH OPTIMIZATION (Local Browser) ──
      // Strategy: Smart Mocking for ad scripts/XHR/pixels (0 proxy bandwidth + 0 detection)
      // and block heavy media/images locally (huge megabyte savings)
      // while faking DOM checks (offsetHeight etc.) for ad elements.
      // ───────────────────────────────────────────────────────────────

      // Layer 1: Inject anti-detection BEFORE any page script runs.
      // This fakes ad-related DOM checks so GPLinks thinks ads loaded.
      await page.evaluateOnNewDocument(() => {
        // 1a. Fake window.adsbygoogle so push() callbacks don't error
      Object.defineProperty(window, 'adsbygoogle', {
        value: { loaded: true, push() { return this; }, length: 1 },
        writable: true,
        configurable: true
      });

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

    let bytesTransferred = 0;
    let blockedRequestsCount = 0;
    let allowedRequestsCount = 0;

    page.on('response', (res) => {
      try {
        const headers = res.headers();
        const len = parseInt(headers['content-length'] || '0', 10);
        if (len > 0) {
          bytesTransferred += len;
        } else {
          bytesTransferred += 350; // minimal estimation for chunked responses
        }
      } catch (_) {}
    });

    page.on('request', (req) => {
      const type = req.resourceType();
      const url = req.url().toLowerCase();

      // 1. NEVER block: Cloudflare Turnstile & verification challenges
      if (url.includes('challenges.cloudflare.com') || url.includes('cloudflare.com/cdn-cgi/challenge-platform')) {
        allowedRequestsCount++;
        req.continue();
        return;
      }

      // 2. NEVER block: GPLinks core pages & essential scripts
      if (url.includes('gplinks.co') || url.includes('gplinks.com')) {
        if (type === 'media' || type === 'font') {
          blockedRequestsCount++;
          req.abort('blockedbyclient');
          return;
        }
        allowedRequestsCount++;
        req.continue();
        return;
      }

      // 3. Block ALL video/audio media and web fonts everywhere (huge data savings!)
      if (type === 'media' || type === 'font') {
        blockedRequestsCount++;
        req.abort('blockedbyclient');
        return;
      }

      // 4. Check if URL matches ad/tracker domains or patterns
      const isAdDomain = BLOCKED_DOMAINS.some(domain => url.includes(domain));
      const isAdPattern = BLOCKED_URL_PATTERNS.some(p => p.test(url));

      // 5. Always permit WordPress shortlink flow plugin scripts and endpoints
      if (url.includes('gpf') || url.includes('gplinks') || url.includes('jquery')) {
        allowedRequestsCount++;
        req.continue();
        return;
      }

      // 6. SMART MOCKING: For ad/tracker scripts, respond with HTTP 200 dummy script
      // This prevents anti-adblocker onerror triggers while consuming 0 bytes of proxy bandwidth!
      if (type === 'script') {
        if (isAdDomain || isAdPattern) {
          mockedRequestsCount++;
          req.respond({
            status: 200,
            contentType: 'application/javascript',
            body: SMART_AD_SCRIPT_STUB
          });
          return;
        }
      }

      // 7. SMART MOCKING: For ad/tracker XHR or fetch, return 200 OK JSON
      if (type === 'xhr' || type === 'fetch') {
        if (isAdDomain || isAdPattern) {
          mockedRequestsCount++;
          req.respond({
            status: 200,
            contentType: 'application/json',
            body: '{"status":"ok","success":true,"ads":[]}'
          });
          return;
        }
      }

      // 8. SMART MOCKING: For ad tracking images/pixels, return 1x1 transparent GIF
      if (type === 'image') {
        if (url.includes('cloudflare') || url.includes('turnstile')) {
          allowedRequestsCount++;
          req.continue();
          return;
        }
        if (isAdDomain || isAdPattern || url.includes('pixel') || url.includes('beacon')) {
          mockedRequestsCount++;
          req.respond({
            status: 200,
            contentType: 'image/gif',
            body: TRANSPARENT_1PX_GIF
          });
          return;
        }
        // Block heavy article images directly (safe from anti-adblockers)
        blockedRequestsCount++;
        req.abort('blockedbyclient');
        return;
      }

      // 9. Block third-party ad iframes (sub_frame) with an empty document
      if (type === 'sub_frame') {
        if (!url.includes('challenges.cloudflare.com') && !url.includes('gplinks.co') && !url.includes('gplinks.com')) {
          mockedRequestsCount++;
          req.respond({
            status: 200,
            contentType: 'text/html',
            body: '<!DOCTYPE html><html><head></head><body></body></html>'
          });
          return;
        }
      }

      // 10. Stylesheets: mock ad stylesheets with empty CSS
      if (type === 'stylesheet') {
        if (isAdDomain || url.includes('fonts.googleapis.com')) {
          mockedRequestsCount++;
          req.respond({
            status: 200,
            contentType: 'text/css',
            body: ''
          });
          return;
        }
      }

        allowedRequestsCount++;
        req.continue();
      });
    }

    // Track navigation frames for early destination URL capture
    let capturedDestinationUrl = null;
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        const u = frame.url();
        if (u && !u.includes('about:blank') && !u.includes('gplinks.co') && !u.includes('gplinks.com') && !u.includes('aquaguardservices.co.in') && !u.startsWith('chrome-error://')) {
          capturedDestinationUrl = u;
          log('Captured destination URL via frame navigation:', u);
        }
      }
    });

    // Intercept rogue ad popups and close them gracefully
    browser.on('targetcreated', async (target) => {
      try {
        if (target.type() === 'page') {
          const p = await target.page();
          if (p && p !== page) {
            log('Closing rogue ad popup:', p.url());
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

    log(`Phase 1: Navigating to gate bypass URL: ${gateBypassUrl}`);
    try {
      await page.goto(gateBypassUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } catch (navErr) {
      log('Phase 1 goto notice:', navErr.message);
      const latestIpInfo = await ipInfoPromise.catch(() => null);
      if (latestIpInfo && latestIpInfo.error) {
        throw new Error(`Proxy error: ${latestIpInfo.error}`);
      }
      const cur = page.url();
      if (!cur.includes('about:blank') && !cur.startsWith('chrome-error://') && cur !== gateBypassUrl) {
        log('Page already in redirect chain despite goto event error:', cur);
      } else {
        throw navErr;
      }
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

        // Check if we've arrived on the article post or gpfConfig is present
        const hasSessionOrArticle = await page.evaluate(() => {
          return (typeof window.gpfConfig !== 'undefined' && !!window.gpfConfig) ||
                 document.querySelector('.gpf-flow') !== null ||
                 document.querySelector('.gpf-flow-mount') !== null;
        }).catch(() => false);

        // If URL has an article slug or flow is mounted, redirect has settled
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

    // Wait for WordPress gplinks-flow plugin to initialize
    await page.waitForFunction(() => {
      return (typeof window.gpfConfig !== 'undefined' && !!window.gpfConfig) ||
             document.querySelector('.gpf-flow') !== null;
    }, { timeout: 35000 });

    log('gplinks-flow initialized. Advancing through steps via DOM...');

    // Wait for the steps to complete and navigate to GPLinks Phase 3
    const phase2Start = Date.now();
    const phase2MaxWaitMs = 105000; // 105s max for 3 steps (15-20s each plus transitions)
    let lastContinueClickTime = 0;

    while (Date.now() - phase2Start < phase2MaxWaitMs) {
      const u = page.url();
      if ((u.includes('gplinks.co') || u.includes('gplinks.com')) && (u.includes('?pid=') || u.includes('&vid='))) {
        log('Phase 2 complete! Arrived on GPLinks Phase 3 URL:', u);
        break;
      }
      if (u.includes('link-error')) {
        throw new Error(`Publisher redirect resulted in link-error: ${u}`);
      }

      // Check current DOM step elements
      const state = await page.evaluate(() => {
        const timer = document.querySelector('.gpf-timer-text');
        const verifyBtn = document.querySelector('.gpf-btn--verify');
        const contBtn = document.querySelector('.gpf-btn--continue');
        const contWrap = document.querySelector('.gpf-continue-wrap');
        const info = document.querySelector('.gpf-step-info');

        const isVerifyVisible = verifyBtn ? !verifyBtn.hidden && verifyBtn.offsetParent !== null : false;
        const isContVisible = contBtn ? !contBtn.hidden && !contBtn.disabled && (contWrap ? !contWrap.hidden : true) && contBtn.offsetParent !== null : false;

        return {
          stepText: info ? info.innerText.trim() : null,
          timerText: timer ? timer.innerText.trim() : null,
          isVerifyVisible,
          isContVisible,
          url: window.location.href
        };
      }).catch(() => null);

      if (state) {
        if ((state.url.includes('gplinks.co') || state.url.includes('gplinks.com')) && (state.url.includes('?pid=') || state.url.includes('&vid='))) {
          log('Phase 2 complete! Arrived on GPLinks Phase 3 URL:', state.url);
          break;
        }

        if (state.isVerifyVisible) {
          log(`[${state.stepText || 'Flow'}] Countdown finished! Clicking VERIFY button...`);
          await page.evaluate(() => {
            const btn = document.querySelector('.gpf-btn--verify');
            if (btn) {
              btn.scrollIntoView({ behavior: 'instant', block: 'center' });
              btn.click();
              btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            }
          }).catch(() => {});
          await new Promise(r => setTimeout(r, 1000));
          continue;
        }

        if (state.isContVisible) {
          const now = Date.now();
          if (now - lastContinueClickTime > 2000) {
            lastContinueClickTime = now;
            log(`[${state.stepText || 'Flow'}] Verification complete! Clicking CONTINUE button...`);
            await page.evaluate(() => {
              const btn = document.querySelector('.gpf-btn--continue');
              if (btn) {
                btn.scrollIntoView({ behavior: 'instant', block: 'center' });
                btn.click();
                btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                const a = btn.closest('a') || document.querySelector('.gpf-continue-wrap a');
                if (a) a.click();
              }
            }).catch(() => {});
          }
          await new Promise(r => setTimeout(r, 2000));
          continue;
        }
      }

      await new Promise(r => setTimeout(r, 1500));
    }

    // Fallback: if still on article and DOM navigation didn't trigger, trigger advance directly in page
    if (!page.url().includes('gplinks.co') && !page.url().includes('gplinks.com')) {
      log('Phase 2 fallback: Triggering direct advance() in page context...');
      await page.evaluate(async () => {
        let cfg = window.gpfConfig;
        const boot = window.gpfBoot;
        if (!cfg || !cfg.nonce) {
          const body = document.body;
          const postId = (body.className.match(/postid-(\d+)/) || [])[1] || '196';
          const r = await fetch(boot.rest + 'render?post=' + postId, {
            headers: { 'X-Requested-With': 'gpf' },
            credentials: 'same-origin'
          });
          cfg = (await r.json()).config;
        }
        const res = await fetch(cfg.rest + 'advance', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-WP-Nonce': cfg.nonce },
          credentials: 'same-origin',
          body: JSON.stringify({ imps: 0 })
        });
        const adv = await res.json();
        if (adv && adv.url) {
          window.location.href = adv.url;
        }
      }).catch(() => {});
      await new Promise(r => setTimeout(r, 5000));
    }

    // Guardrail: Ensure Phase 2 actually reached GPLinks Phase 3 page before proceeding
    const phase2EndUrl = page.url();
    if (!phase2EndUrl.includes('gplinks.co') && !phase2EndUrl.includes('gplinks.com')) {
      throw new Error(`Phase 2 failed: Publisher flow did not redirect back to GPLinks (remained on ${phase2EndUrl})`);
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
        phase3Cdp.send('Captcha.solve', { detectTimeout: 25000 }).then((res) => {
          log('Phase 3 Captcha.solve response:', JSON.stringify(res));
          if (res && res.status === 'solve_failed') {
            captchaSolveFailed = true;
            captchaSolveError = res.error || 'solve_failed';
          }
        }).catch((err) => {
          log('Phase 3 Captcha.solve error:', err.message);
          captchaSolveFailed = true;
          captchaSolveError = err.message;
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
    const phase3MaxWaitMs = isScrapingBrowser ? 55000 : 60000;
    const phase3Start = Date.now();

    const isFinalUrl = (u) => {
      if (!u || u.includes('about:blank') || u.startsWith('chrome-error://')) return false;
      if (u.includes('gplinks.co') || u.includes('gplinks.com')) return false;
      if (publisherOrigin && u.startsWith(publisherOrigin)) return false;
      if (u.includes('aquaguardservices.co.in')) return false;
      return true;
    };

    while (Date.now() - phase3Start < phase3MaxWaitMs) {
      if (capturedDestinationUrl) {
        destinationUrl = capturedDestinationUrl;
        break;
      }
      const cur = page.url();
      if (isFinalUrl(cur)) {
        destinationUrl = cur;
        break;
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
        const inp = document.querySelector('input[name="cf-turnstile-response"]');
        const timer = document.querySelector('#timer, .timer');
        const btn = document.querySelector('a.get-link, #captchaButton');
        const form = document.querySelector('#go-link');
        const bodyText = document.body ? document.body.innerText : '';

        return {
          url: window.location.href,
          tokenLen: inp ? inp.value.length : 0,
          timerText: timer ? timer.innerText.trim() : null,
          btnText: btn ? btn.innerText.trim() : null,
          btnDisabled: btn ? btn.classList.contains('disabled') : null,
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

        // If Turnstile is still pending after 10s, retry Captcha.solve and attempt iframe box click
        const elapsedP3 = Date.now() - phase3Start;
        if (elapsedP3 > 10000 && info.tokenLen === 0) {
          if (phase3Cdp && elapsedP3 % 12000 < 1500) {
            phase3Cdp.send('Captcha.solve', { detectTimeout: 15000 }).catch(() => {});
          }
          try {
            const frames = page.frames();
            for (const f of frames) {
              if (f.url().includes('cloudflare') || f.url().includes('turnstile') || f.url().includes('challenge')) {
                const box = await f.$('input[type="checkbox"], .ctp-checkbox-label, #challenge-stage, .mark, .cb-lb');
                if (box) {
                  await box.click().catch(() => {});
                  log('Attempted click on Turnstile challenge box in iframe');
                  break;
                }
              }
            }
          } catch (_) {}
        }

        // Fast-fail if Bright Data cloud captcha solver reported solve_failed and token is still empty after 25s
        if (isScrapingBrowser && captchaSolveFailed && elapsedP3 > 25000 && info.tokenLen === 0) {
          throw new Error(`Turnstile solver failed on this IP session (${captchaSolveError || 'resolve_fail'}) — rotating session`);
        }

        // When Turnstile is solved (tokenLen > 50) and button is enabled (btnDisabled === false)
        if (info.tokenLen > 50 && info.btnDisabled === false) {
          log('Turnstile solved and Get Link button enabled! Submitting...');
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
          const afterClick = page.url();
          if (isFinalUrl(afterClick)) {
            destinationUrl = afterClick;
            break;
          }
        }
      }

      await new Promise(r => setTimeout(r, 1500));
    }

    if (!destinationUrl) {
      const finalCheck = page.url();
      if (isFinalUrl(finalCheck)) {
        destinationUrl = finalCheck;
      } else {
        throw new Error(`Timed out waiting for destination link on ${page.url()}`);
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
      proxyDetails.blockedCount = blockedRequestsCount + mockedRequestsCount;
      proxyDetails.mockedCount = mockedRequestsCount;
      log(`Bandwidth report: ~${proxyDetails.dataUsedKb} KB consumed (${proxyDetails.blockedCount} requests neutralized: ${blockedRequestsCount} blocked, ${mockedRequestsCount} smart-mocked)`);
    } catch (_) {}
    await browser.close().catch(() => {});
  }
}

module.exports = { expandGplinks, getChromePath, getProxy, getScrapingBrowserConfig };

