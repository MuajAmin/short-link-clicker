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
const { connect } = require('puppeteer-real-browser');
const providerManager = require('./providerManager');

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
  'ay267.com', 'bblaa.com', 'luugy.com', 'alwingulla.com',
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

const OUO_SYSTEM_ROUTES = new Set([
  'shorten', 'payout-rates', 'login', 'signup', 'auth', 'cookie-policy',
  'privacy-policy', 'terms', 'contact', 'links', 'faq', 'about', 'blog',
  'xreallcygo', 'go', 'st'
]);

/**
 * Extract ouo token from URL
 */
function extractToken(url) {
  try {
    const match = url.match(/ouo\.(?:io|press)\/(?:go\/)?([a-zA-Z0-9_-]+)/i);
    if (!match) return '';
    const candidate = match[1].toLowerCase();
    if (OUO_SYSTEM_ROUTES.has(candidate)) return '';
    return match[1];
  } catch (_) {
    return '';
  }
}

/**
 * Check if a URL or page state represents an ouo error or not-found page
 */
function isOuoErrorUrl(url, title = '') {
  if (!url || typeof url !== 'string') return false;
  const lowerUrl = url.toLowerCase();
  const lowerTitle = (title || '').toLowerCase();
  return lowerUrl.includes('/shorten') ||
         lowerTitle.includes('link not found') ||
         (lowerUrl.includes('ouo.') && lowerTitle.includes('error'));
}

/**
 * Check if a URL or page state represents the ouo homepage
 */
function isOuoHomepage(url, title = '') {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host.includes('ouo.io') || host.includes('ouo.press')) {
      const p = parsed.pathname.replace(/\/+$/, '');
      if (p === '' || p === '/' || p === '/shorten') return true;
    }
  } catch (_) {
    if (url.endsWith('ouo.io/') || url.endsWith('ouo.io') || url.endsWith('ouo.press/') || url.endsWith('ouo.press')) return true;
  }
  const lowerTitle = (title || '').toLowerCase();
  if (lowerTitle.includes('shorten urls and earn money')) return true;
  return false;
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
  'excavatenearbywand.com', 'cuplikenominee.com',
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
  // Cloudflare challenge platform and infrastructure URLs must never be treated as valid destination
  if (trimmed.includes('cloudflare.com') ||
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
 * Load proxy from Bright Data pool first, then fall back to proxies.txt
 */
function getProxy(targetCountry = null, slotId = null, excludeAccountIds = []) {
  const poolProxy = bdPool.getProxyConfig(targetCountry, slotId, excludeAccountIds);
  if (poolProxy) return poolProxy;

  try {
    if (!fs.existsSync(PROXIES_FILE)) return { proxy: null, source: 'direct', country: 'DIRECT', sessionId: 'none', accountId: null };
    const lines = fs.readFileSync(PROXIES_FILE, 'utf-8').split('\n');
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const atMatch = line.replace(/^https?:\/\//, '').match(/^(.+?):(.+?)@(.+?):(\d+)$/);
      if (atMatch) {
        return { proxy: { username: atMatch[1], password: atMatch[2], host: atMatch[3], port: parseInt(atMatch[4], 10) }, source: 'proxies.txt', country: 'PROXY', sessionId: 'file', accountId: null };
      }
    }
  } catch (_) {}
  return { proxy: null, source: 'direct', country: 'DIRECT', sessionId: 'none', accountId: null };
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
  const proxyEngine = (options.proxyEngine || '').toLowerCase();
  let engineMode = (options.mode || process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();

  // If specific proxy engine was explicitly requested
  if (proxyEngine === 'bright_isp' || proxyEngine === 'local' || proxyEngine === 'rainproxy' || proxyEngine === 'rainproxy_worldwide' || proxyEngine === 'direct') {
    engineMode = 'local';
  } else if (proxyEngine === 'scraping_browser') {
    engineMode = 'scraping_browser';
  } else if (engineMode === 'dual') {
    // In dual mode without explicit provider engine lock, alternate slots
    engineMode = (slotId && slotId % 2 === 1) ? 'scraping_browser' : 'local';
  }

  let sbrConfig = engineMode === 'scraping_browser' ? getScrapingBrowserConfig(targetCountry, slotId, excludeAccountIds) : null;
  let isScrapingBrowser = engineMode === 'scraping_browser' && !!sbrConfig;

  // Fallback to Local Chromium if Scraping Browser credentials/accounts unavailable
  if (engineMode === 'scraping_browser' && !sbrConfig) {
    log('[Engine] Scraping Browser unavailable, falling back to Local Chromium + ISP Proxy');
    isScrapingBrowser = false;
  }

  let proxyResult = null;
  let proxy = null;
  if (!isScrapingBrowser) {
    if (options.proxy) {
      proxyResult = { proxy: options.proxy, source: 'custom', country: 'CUSTOM', sessionId: 'custom', accountId: null };
    } else if (proxyEngine === 'rainproxy' || proxyEngine === 'rainproxy_worldwide') {
      const rp = providerManager.getRainProxyConfig ? providerManager.getRainProxyConfig(targetCountry, proxyEngine) : null;
      if (rp && rp.proxy) {
        proxyResult = { proxy: rp.proxy, source: rp.source, country: rp.country || 'ANY', sessionId: rp.sessionId || 'rainproxy', accountId: null };
      } else {
        log(`[Engine] ⚠️ ${proxyEngine} config unavailable, falling back to Bright Data ISP`);
        proxyResult = await bdPool.getValidatedProxyConfig(targetCountry, slotId, excludeAccountIds, 3, 7500);
      }
    } else if (proxyEngine === 'direct') {
      proxyResult = null;
    } else {
      proxyResult = await bdPool.getValidatedProxyConfig(targetCountry, slotId, excludeAccountIds, 3, 7500);
      if (!proxyResult) {
        log(`[Engine] ⚠️ Pre-flight check failed for all candidate accounts; falling back to standard selection.`);
        proxyResult = getProxy(targetCountry, slotId, excludeAccountIds);
      } else {
        log(`[Engine] ⚡ Pre-flight proxy check PASSED in ${proxyResult.preflight?.latencyMs || 0}ms [${proxyResult.accountName}] (IP: ${proxyResult.preflight?.data?.ip || 'Verified'})`);
      }
    }
    proxy = proxyResult ? proxyResult.proxy : null;
  }

  log(`🚀 Starting expansion for token: ${token} (${shortlinkUrl}) [Engine: ${isScrapingBrowser ? (sbrConfig?.accountName || 'Scraping Browser') : (proxyEngine || 'bright_isp')}]`);
  if (isScrapingBrowser) {
    log(`🌍 Proxy Country: ${sbrConfig.country}, Session: ${sbrConfig.sessionId}`);
  } else {
    log(`🌍 Proxy: ${proxy ? `${proxy.host}:${proxy.port}` : 'Direct'}, Country: ${proxyResult?.country || 'ANY'}`);
  }

  const sessionUa = options.uaConfig || getRandomAndroidUA();
  log(`[Fingerprint] Device: ${sessionUa.deviceLabel || 'Android Mobile'} (${sessionUa.deviceModel || 'Android'}) | Screen: ${sessionUa.screen?.width}x${sessionUa.screen?.height} | Viewport: ${sessionUa.viewport?.width}x${sessionUa.viewport?.height} (Scale: ${sessionUa.viewport?.deviceScaleFactor}) | Mem: ${sessionUa.deviceMemory}GB | Cores: ${sessionUa.hardwareConcurrency}`);

  const proxyDetails = {
    country: isScrapingBrowser ? sbrConfig.country : (proxyResult?.country || 'ANY'),
    countryCode: isScrapingBrowser ? sbrConfig.country : (proxyResult?.country || 'ANY'),
    ip: isScrapingBrowser ? 'ScrapingBrowser' : (proxyResult?.preflight?.data?.ip || (proxy ? `${proxy.host}:${proxy.port}` : 'Direct')),
    city: proxyResult?.preflight?.data?.geo?.city || '',
    source: isScrapingBrowser ? sbrConfig.source : (proxyResult?.source || (proxy ? 'Proxy' : 'Direct')),
    sessionId: isScrapingBrowser ? sbrConfig.sessionId : (proxyResult?.sessionId || ''),
    accountId: isScrapingBrowser ? sbrConfig.accountId : (proxyResult?.accountId || null),
    accountName: isScrapingBrowser ? sbrConfig.accountName : (proxyResult?.accountName || (proxy ? (proxyEngine.startsWith('rainproxy') ? proxyResult?.source || 'RainProxy' : 'Bright Data') : 'Direct')),
    bandwidthKB: 0,
    mode: isScrapingBrowser ? 'scraping_browser' : 'local',
    engine: isScrapingBrowser ? 'Browser API' : (proxyEngine === 'rainproxy_worldwide' ? 'RainProxy Worldwide' : (proxyEngine === 'rainproxy' ? 'RainProxy US' : (proxyEngine === 'bright_isp' ? 'Bright ISP' : (proxyEngine === 'direct' ? 'Direct' : 'Proxy')))),
    engineKey: isScrapingBrowser ? 'scraping_browser' : (proxyEngine || 'bright_isp'),
    device: sessionUa.deviceLabel || 'Android (Mobile)',
    deviceType: 'Android'
  };

  if (options.context) {
    options.context.proxyDetails = proxyDetails;
  }

  let browser;
  let page;
  let trackerBytes = 0;
  let bytesTransferred = 0;

  try {
    if (isScrapingBrowser) {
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
    } else {
      const chromePath = getChromePath();
      log(`[Engine] Starting Local Chromium + Real-Browser [Chrome: ${chromePath || 'default'}]`);
      const chromeArgs = [
        '--disable-gpu', '--disable-software-rasterizer',
        '--disable-remote-fonts',
        '--autoplay-policy=document-user-activation-required',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-default-apps',
        '--disable-sync',
        '--mute-audio',
        '--disable-domain-reliability',
        '--force-webrtc-ip-handling-policy=default_public_interface_only',
        '--webrtc-ip-handling-policy=default_public_interface_only',
        '--enforce-webrtc-ip-permission-check',
        `--window-size=${sessionUa.screen?.width || 1366},${sessionUa.screen?.height || 768}`,
        '--disable-features=Prerender2,SpeculationRulesPrefetchProxy,MediaRouter,OptimizationHints,SubresourceFilter',
        '--safebrowsing-disable-download-protection',
        '--disable-extensions',
        '--disable-client-side-phishing-detection'
      ];
      if (process.getuid && process.getuid() === 0) {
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

    // Track network response transfer sizes across all browser modes (Scraping Browser & Local Chrome)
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

    if (sessionUa.viewport && isScrapingBrowser) {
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

    // Auto-close any background ad popup tabs & track popup network usage
    browser.on('targetcreated', async (target) => {
      try {
        if (target.type() === 'page') {
          const newPage = await target.page();
          if (newPage && page && newPage !== page) {
            newPage.on('response', (res) => {
              try {
                const len = parseInt(res.headers()['content-length'] || '0', 10);
                bytesTransferred += len > 0 ? len : 500;
              } catch (_) {}
            });
            log(`[Popup] Suppressed ad popup window: ${target.url()}`);
            await newPage.close().catch(() => {});
          }
        }
      } catch (_) {}
    });

    // Setup CDP Fetch interception to block ads, trackers, and images to save bandwidth
    const cdpSession = await page.createCDPSession();

    if (!isScrapingBrowser) {
      try {
        const sessionCountry = proxyDetails.countryCode || targetCountry || 'us';
        await applyBrowserGeoSpoof(page, cdpSession, sessionCountry);
      } catch (_) {}
    }

    // Anti-Detection: Apply browser stealth profile
    await applyBrowserStealth(page, sessionUa, cdpSession);

    if (isScrapingBrowser) {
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
          const reqUrl = (request?.url || '').toLowerCase();
          const isVerification = reqUrl.includes('challenges.cloudflare.com') ||
            reqUrl.includes('challenge-platform') ||
            reqUrl.includes('cdn-cgi') ||
            reqUrl.includes('adsco.re') ||
            reqUrl.includes('recaptcha') ||
            reqUrl.includes('google.com/recaptcha') ||
            reqUrl.includes('gstatic.com/recaptcha') ||
            reqUrl.includes('hcaptcha.com');
          if (isVerification) {
            await cdpSession.send('Fetch.continueResponse', { requestId }).catch(() => {});
            return;
          }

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
          reqUrl.includes('challenge-platform') ||
          reqUrl.includes('cdn-cgi') ||
          reqUrl.includes('adsco.re') ||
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
    } else {
      if (proxy && proxy.username && proxy.password) {
        try {
          await page.authenticate({ username: proxy.username, password: proxy.password });
        } catch (_) {}
      }
    }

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
    let initialUrl = shortlinkUrl.includes('ouo.press') ? `https://ouo.press/${token}` : `https://ouo.io/${token}`;
    log(`[Step 1] Navigating to ${initialUrl}...`);
    const organicReferer = getRandomOrganicReferrer(initialUrl);
    if (organicReferer) {
      log(`[Step 1] Organic referrer selected: ${organicReferer}`);
    }
    await page.goto(initialUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

    // Detect and solve Cloudflare challenge before looking for #form-captcha
    log(`[Step 1] Page loaded ("${await page.title().catch(() => '')}"). Checking for Cloudflare challenge...`);

    let cfSolveTriggered = false;

    // Wait for #form-captcha to appear — with Cloudflare challenge handling
    let formFound = false;
    const formWaitStart = Date.now();
    const formWaitMaxMs = 45000; // 45s total (CF challenge can take 15-30s)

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
        const isNotFound = !!(
          document.title.toLowerCase().includes('link not found') ||
          window.location.href.includes('/shorten')
        );
        return {
          hasForm: !!form,
          isCfChallenge,
          isNotFound,
          title: document.title,
          url: window.location.href
        };
      }).catch(() => ({ hasForm: false, isCfChallenge: false, isNotFound: false, title: '', url: '' }));

      if (pageState.isNotFound) {
        log(`[Step 1] Page landed on error/not found: "${pageState.title}" (${pageState.url})`);
        const altDomain = initialUrl.includes('ouo.io') ? 'ouo.press' : 'ouo.io';
        const altUrl = `https://${altDomain}/${token}`;
        if (!options._triedAltDomain) {
          log(`[Step 1] Attempting fallback to mirror domain: ${altUrl}...`);
          options._triedAltDomain = true;
          initialUrl = altUrl;
          await page.goto(altUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          continue;
        }
        throw new Error(`ouo shortlink not found or expired: ${shortlinkUrl} (title="${pageState.title}", url=${pageState.url})`);
      }

      if (pageState.hasForm) {
        formFound = true;
        log(`[Step 1] #form-captcha found! (${((Date.now() - formWaitStart) / 1000).toFixed(1)}s)`);
        break;
      }

      if (pageState.isCfChallenge) {
        log(`[Step 1] Cloudflare challenge detected ("${pageState.title}"), waiting for auto-solve...`);
        if (!cfSolveTriggered) {
          cfSolveTriggered = true;
          cdpSession.send('Captcha.solve', { detectTimeout: 35000 }).then(res => {
            log(`[Step 1] Cloudflare challenge Captcha.solve response: ${JSON.stringify(res)}`);
          }).catch(err => {
            log(`[Step 1] Cloudflare challenge Captcha.solve note: ${err.message}`);
          });
        }
      }

      // Check if page navigated away from challenge to actual ouo page
      if (isOuoDomain(pageState.url) && !pageState.isCfChallenge && !pageState.hasForm) {
        log(`[Step 1] On ouo page but form not yet rendered, waiting...`);
      }

      await new Promise(r => setTimeout(r, 1500));
    }

    if (!formFound) {
      // Check if landed on error page
      const curTitle = await page.title().catch(() => '');
      const curUrl = page.url();
      if (isOuoErrorUrl(curUrl, curTitle)) {
        throw new Error(`ouo shortlink not found or expired: ${shortlinkUrl} (title="${curTitle}", url=${curUrl})`);
      }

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

    // Step 1 Turnstile Solving on the actual form page:
    // Trigger Captcha.solve specifically on the form's Turnstile widget using primary cdpSession
    let formCdpSolveFinished = false;
    try {
      cdpSession.send('Captcha.solve', { detectTimeout: 35000 }).then(res => {
        formCdpSolveFinished = true;
        log(`[Step 1] Form Turnstile Captcha.solve response: ${JSON.stringify(res)}`);
      }).catch(err => {
        log(`[Step 1] Form Turnstile Captcha.solve note: ${err.message}`);
      });
    } catch (_) {}

    // Wait for Turnstile token or button ready inside the form with active fallback clicking
    let turnstileSolved = false;
    const turnstileWaitStart = Date.now();
    const turnstileTimeoutMs = 35000;

    for (let i = 0; Date.now() - turnstileWaitStart < turnstileTimeoutMs; i++) {
      const turnstileInfo = await page.evaluate(() => {
        let inp = document.querySelector('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"], [name*="turnstile"], [id*="_response"]');
        let tokenVal = inp ? (inp.value || '') : '';
        if (!tokenVal || tokenVal.length < 10) {
          const allInputs = document.querySelectorAll('#form-captcha input, #form-captcha textarea, form input');
          for (const el of allInputs) {
            if ((el.name && el.name.includes('turnstile')) || (el.id && el.id.includes('response'))) {
              if (el.value && el.value.length > 10) {
                tokenVal = el.value;
                inp = el;
                break;
              }
            }
          }
        }
        if ((!tokenVal || tokenVal.length < 10) && typeof window.turnstile !== 'undefined') {
          try {
            if (typeof window.turnstile.getResponse === 'function') {
              const apiToken = window.turnstile.getResponse();
              if (apiToken && apiToken.length > 10) {
                if (inp) inp.value = apiToken;
                tokenVal = apiToken;
              }
            }
            if ((!tokenVal || tokenVal.length < 10) && typeof window.turnstile.execute === 'function' && !window.__turnstileExecTriggered) {
              window.__turnstileExecTriggered = true;
              try { window.turnstile.execute(); } catch (_) {}
            }
          } catch (_) {}
        }
        const vt = document.getElementById('v-token');
        const vTokenVal = vt ? (vt.value || '') : '';
        const hasVToken = !vt || (vTokenVal.length > 10 && vTokenVal !== 'vm');
        const widget = document.querySelector('.cf-turnstile, [data-sitekey]');
        const isInvisible = !!(widget && widget.getAttribute('data-size') === 'invisible');
        const btn = document.querySelector('#btn-main, #form-captcha button, button[type=submit]');
        const btnEnabled = btn ? (!btn.disabled && !btn.classList.contains('disabled')) : false;
        return {
          hasWidget: !!widget,
          isInvisible,
          hasToken: tokenVal.length > 10,
          tokenLen: tokenVal.length,
          tokenPreview: tokenVal.substring(0, 15),
          hasVToken,
          vTokenLen: vTokenVal.length,
          hasBtn: !!btn,
          btnEnabled
        };
      }).catch(() => ({ hasWidget: false, isInvisible: false, hasToken: false, tokenLen: 0, tokenPreview: '', hasVToken: true, vTokenLen: 0, hasBtn: false, btnEnabled: false }));

      if (turnstileInfo.hasToken) {
        turnstileSolved = true;
        log(`[Step 1] Turnstile token generated! (${turnstileInfo.tokenPreview}..., len=${turnstileInfo.tokenLen})`);
        break;
      }

      // Advance if invisible Turnstile verified and button is enabled, OR if no widget present
      if ((!turnstileInfo.hasWidget || (turnstileInfo.isInvisible && turnstileInfo.btnEnabled)) && turnstileInfo.btnEnabled && i >= 3) {
        turnstileSolved = true;
        log(`[Step 1] Form is ready (invisible=${turnstileInfo.isInvisible}, hasWidget=${turnstileInfo.hasWidget}, ${i}s)`);
        break;
      }

      // After 4s, if visible widget is present but token still empty, click Turnstile checkbox
      if (turnstileInfo.hasWidget && !turnstileInfo.isInvisible && i >= 4 && (i % 3 === 0)) {
        try {
          const turnstileBox = await page.evaluate(() => {
            const el = document.querySelector('.cf-turnstile, [data-sitekey], iframe[src*="cloudflare"], iframe[src*="turnstile"]');
            if (el) {
              const rect = el.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) {
                return { x: rect.x + Math.min(35, rect.width * 0.15), y: rect.y + rect.height / 2 };
              }
            }
            return null;
          }).catch(() => null);

          if (turnstileBox) {
            log(`[Step 1] Clicking Turnstile checkbox at (${turnstileBox.x.toFixed(0)}, ${turnstileBox.y.toFixed(0)})...`);
            await page.mouse.click(turnstileBox.x, turnstileBox.y).catch(() => {});
          }
        } catch (_) {}
      }

      if (i % 3 === 0) {
        log(`[Step 1] Waiting for Turnstile... (widget=${turnstileInfo.hasWidget}, invisible=${turnstileInfo.isInvisible}, btnEnabled=${turnstileInfo.btnEnabled}, tokenLen=${turnstileInfo.tokenLen}, ${i}s)`);
      }

      await new Promise(r => setTimeout(r, 1000));
    }

    if (!turnstileSolved) {
      throw new Error(`Turnstile solver failed on ouo.io Step 1 (token not generated after ${(turnstileTimeoutMs / 1000).toFixed(0)}s)`);
    }

    // Settle token with Cloudflare edge before form submission
    await new Promise(r => setTimeout(r, 1200));

    // Submit Step 1 form ("I'M A HUMAN")
    log(`[Step 1] Submitting "I'M A HUMAN" form to advance to Step 2...`);
    const navStep2 = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 35000 }).catch(e => {
      log(`[Step 1] Navigation note: ${e.message}`);
    });

    // Remove disabled state from button in DOM
    await page.evaluate(() => {
      const btn = document.querySelector('#btn-main, button[type=submit], input[type=submit]');
      if (btn) {
        btn.classList.remove('disabled');
        btn.removeAttribute('disabled');
      }
    }).catch(() => {});

    // First attempt: Genuine Puppeteer mouse click on the button (triggers trusted user gesture & Turnstile edge verification)
    let btnClicked = false;
    try {
      const btnHandle = await page.$('#btn-main, #form-captcha button[type=submit], #form-captcha button, button[type=submit]');
      if (btnHandle) {
        const box = await btnHandle.boundingBox().catch(() => null);
        if (box && box.width > 0 && box.height > 0) {
          const cx = box.x + box.width / 2;
          const cy = box.y + box.height / 2;
          await page.mouse.move(cx, cy, { steps: 3 }).catch(() => {});
          await page.mouse.down().catch(() => {});
          await new Promise(r => setTimeout(r, 80));
          await page.mouse.up().catch(() => {});
          btnClicked = true;
          log(`[Step 1] Clicked "I'M A HUMAN" button via mouse click at (${cx.toFixed(0)}, ${cy.toFixed(0)})`);
        } else {
          await btnHandle.click().catch(() => {});
          btnClicked = true;
          log(`[Step 1] Clicked "I'M A HUMAN" button via element click`);
        }
      }
    } catch (_) {}

    // Fallback: If click didn't trigger navigation within 1.5s, execute prototype submit
    await new Promise(r => setTimeout(r, 1500));
    const isNavStarted = await page.evaluate(() => document.readyState !== 'complete' || window.__ouoNavStarted).catch(() => false);
    if (!isNavStarted) {
      await page.evaluate(() => {
        window.__ouoNavStarted = true;
        const form = document.querySelector('#form-captcha') || document.querySelector('form');
        if (form) {
          HTMLFormElement.prototype.submit.call(form);
        }
      }).catch(() => {});
    }

    await navStep2;

    // Step 2: ouo.io/go/<token> Countdown
    log(`[Step 2] Arrived at: ${page.url()}`);
    log(`[Step 2] Waiting for countdown and "GET LINK" button...`);

    // Check if Step 2 immediately redirected to error page or homepage
    const step2CurrentUrl = page.url();
    const step2CurrentTitle = await page.title().catch(() => '');
    if (isOuoErrorUrl(step2CurrentUrl, step2CurrentTitle) || isOuoHomepage(step2CurrentUrl, step2CurrentTitle)) {
      throw new Error(`ouo server rejected Step 1 submission and redirected to homepage or error page (${step2CurrentUrl})`);
    }

    // Trigger Captcha.solve on primary cdpSession if Cloudflare challenge is triggered on Step 2
    try {
      cdpSession.send('Captcha.solve', { detectTimeout: 45000 }).then(res => {
        log(`[Step 2] Captcha.solve response: ${JSON.stringify(res)}`);
      }).catch(err => {
        log(`[Step 2] Captcha.solve note: ${err.message}`);
      });
    } catch (e) {
      log(`[Step 2] Note: ${e.message}`);
    }

    let getLinkReady = false;
    for (let i = 0; i < 35; i++) {
      const pageStatus = await page.evaluate(() => {
        const isCf = !!(
          document.querySelector('#challenge-running') ||
          document.querySelector('#challenge-stage') ||
          document.querySelector('.challenge-platform') ||
          document.querySelector('#cf-challenge-running') ||
          document.querySelector('iframe[src*="cloudflare"]') ||
          document.querySelector('iframe[src*="challenge"]') ||
          window.location.href.includes('__cf_chl_') ||
          document.title.toLowerCase().includes('moment') ||
          document.title.toLowerCase().includes('attention required') ||
          document.title.toLowerCase().includes('cloudflare')
        );
        const isErr = !!(
          document.title.toLowerCase().includes('link not found') ||
          window.location.href.includes('/shorten')
        );
        const btn = document.querySelector('#btn-main, #form-go button, #form-captcha button, button[type=submit], #form-go input[type=submit]');
        const timerEl = document.getElementById('timer');
        const timerText = timerEl ? (timerEl.innerText || timerEl.textContent || '').trim() : '';
        const btnText = btn ? (btn.innerText || btn.textContent || btn.value || '').trim() : '';
        const isHomepage = !!(
          btnText.toUpperCase() === 'SHORTEN' ||
          (window.location.pathname === '/' && !timerEl)
        );
        const btnDisabled = btn ? (btn.disabled || btn.classList.contains('disabled')) : true;
        const isOuoStep2Btn = !!(btn && (btn.id === 'btn-main' || (btn.closest && btn.closest('#form-go'))));
        return { isCf, isErr, isHomepage, btnText, btnDisabled, timerText, hasBtn: !!btn, isOuoStep2Btn };
      }).catch(() => ({ isCf: false, isErr: false, isHomepage: false, btnText: '', btnDisabled: true, timerText: '', hasBtn: false, isOuoStep2Btn: false }));

      if (pageStatus.isCf) {
        log(`[Step 2] Cloudflare challenge active on /go/ page, resolving... (${i}s)`);

        // Active click on Cloudflare Turnstile checkbox / challenge stage if present
        try {
          const cfBox = await page.evaluate(() => {
            const selectors = [
              '.cf-turnstile', '[data-sitekey]', 'iframe[src*="cloudflare"]',
              'iframe[src*="challenge"]', '#challenge-stage', '.challenge-platform',
              '#cf-challenge-running', '.ctp-checkbox-label', '#challenge-form',
              'input[type="checkbox"]'
            ];
            for (const sel of selectors) {
              const el = document.querySelector(sel);
              if (el) {
                const rect = el.getBoundingClientRect();
                if (rect.width > 0 && rect.height > 0) {
                  return {
                    x: rect.x + Math.min(35, rect.width * 0.15),
                    y: rect.y + rect.height / 2,
                    sel
                  };
                }
              }
            }
            // Turnstile container heuristic (300x65px box)
            const allDivs = document.querySelectorAll('div');
            for (const item of allDivs) {
              try {
                const rect = item.getBoundingClientRect();
                if (rect.width >= 280 && rect.width <= 320 && rect.height >= 40 && rect.height <= 95) {
                  return {
                    x: rect.x + 30,
                    y: rect.y + rect.height / 2,
                    sel: 'turnstile-container'
                  };
                }
              } catch (_) {}
            }
            return null;
          }).catch(() => null);

          if (cfBox) {
            log(`[Step 2] Clicking Cloudflare checkbox at (${cfBox.x.toFixed(0)}, ${cfBox.y.toFixed(0)}) [${cfBox.sel}]`);
            await page.mouse.click(cfBox.x, cfBox.y).catch(() => {});
          }

          // Check inside child frames for Turnstile checkbox
          const frames = page.frames();
          for (const f of frames) {
            if (f.url().includes('cloudflare') || f.url().includes('turnstile') || f.url().includes('challenge')) {
              const box = await f.$('input[type="checkbox"], .ctp-checkbox-label, #challenge-stage, .mark, .cb-lb, label').catch(() => null);
              if (box) {
                await box.click().catch(() => {});
                log('[Step 2] Clicked challenge element inside Cloudflare frame');
                break;
              }
            }
          }
        } catch (_) {}

        await new Promise(r => setTimeout(r, 1500));
        continue;
      }

      if (pageStatus.isErr || pageStatus.isHomepage) {
        throw new Error(`ouo Step 2 redirected to homepage or error page: ${page.url()}`);
      }

      // Check if button is ready: countdown reached 0, or button is not disabled with GET/LINK, or Step 2 form button ready
      const isGetLinkText = pageStatus.btnText.toUpperCase().includes('GET') || pageStatus.btnText.toUpperCase().includes('LINK');
      if (pageStatus.hasBtn && (pageStatus.timerText === '0' || (!pageStatus.btnDisabled && isGetLinkText) || (pageStatus.isOuoStep2Btn && i >= 4 && !pageStatus.btnDisabled))) {
        getLinkReady = true;
        log(`[Step 2] "GET LINK" button is ready! (Text: "${pageStatus.btnText}", timer: "${pageStatus.timerText}")`);
        break;
      }

      // If countdown timer reached 0 or button still has disabled class after 3s, remove it
      if ((pageStatus.timerText === '0' || pageStatus.timerText === '') && i >= 3) {
        await page.evaluate(() => {
          const btn = document.querySelector('#btn-main');
          if (btn) btn.classList.remove('disabled');
        }).catch(() => {});
      }

      if (i % 3 === 0) {
        log(`[Step 2] Waiting for countdown... (text="${pageStatus.btnText}", timer="${pageStatus.timerText}", btnDisabled=${pageStatus.btnDisabled}, ${i}s)`);
      }
      await new Promise(r => setTimeout(r, 1000));
    }

    if (!getLinkReady) {
      throw new Error(`ouo.io Step 2 "GET LINK" button was not ready after countdown timeout`);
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
          if (isValidExternalUrl(u) && !isOuoErrorUrl(u)) {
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
            if (isOuoErrorUrl(trimmedLoc)) {
              log(`[Step 3] ouo server redirect returned error page: ${trimmedLoc}`);
            } else if (isValidExternalUrl(trimmedLoc)) {
              capturedDestUrl = trimmedLoc;
              isServerRedirectConfirmed = true;
              log(`[Step 3] Captured genuine destination URL via ouo server redirect (HTTP ${status}): ${trimmedLoc}`);
            } else if (isOuoDomain(trimmedLoc)) {
              const nestedToken = extractToken(trimmedLoc);
              if (nestedToken && nestedToken !== token) {
                nestedOuoUrl = trimmedLoc;
                isServerRedirectConfirmed = true;
                log(`[Step 3] Captured nested ouo destination via server redirect (HTTP ${status}): ${trimmedLoc}`);
              }
            }
          }
        }

        // 2. Capture main frame 200 navigation response only if server redirect not yet confirmed and URL is valid external
        if (status === 200 && !isServerRedirectConfirmed) {
          const u = response.url();
          const req = response.request();
          const isNav = req && (typeof req.isNavigationRequest === 'function' ? req.isNavigationRequest() : false);
          if (isNav && isValidExternalUrl(u) && !isOuoErrorUrl(u)) {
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
        if (btn) {
          btn.classList.remove('disabled');
          btn.removeAttribute('disabled');
          btn.click();
        }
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
      if (isValidExternalUrl(destinationUrl) && !isOuoErrorUrl(destinationUrl)) {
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
          const links = Array.from(document.querySelectorAll('a[href^="http"]'));
          for (const a of links) {
            const h = (a.href || '').toLowerCase();
            if (!h.includes('ouo.io') && !h.includes('ouo.press') && !h.includes('cloudflare') && !h.includes('google') && !h.includes('privacy') && !h.includes('terms')) {
              return a.href;
            }
          }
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

    // Check for error page or homepage
    const finalPageTitle = await page.title().catch(() => '');
    if (isOuoErrorUrl(destinationUrl, finalPageTitle) || isOuoHomepage(destinationUrl, finalPageTitle)) {
      throw new Error(`ouo server rejected submission and redirected to homepage or error page (${destinationUrl}, title="${finalPageTitle}")`);
    }

    // Check for nested ouo link (e.g. ouo.io/HY9WcB -> ouo.io/brscUuf -> https://t.me/...)
    let candidateNestedOuo = null;
    if (nestedOuoUrl) {
      const nestedToken = extractToken(nestedOuoUrl);
      if (nestedToken && nestedToken !== token && !isOuoErrorUrl(nestedOuoUrl) && !isOuoHomepage(nestedOuoUrl)) {
        candidateNestedOuo = nestedOuoUrl;
      }
    } else if (isOuoDomain(destinationUrl) && !isOuoErrorUrl(destinationUrl, finalPageTitle) && !isOuoHomepage(destinationUrl, finalPageTitle)) {
      const nestedToken = extractToken(destinationUrl);
      if (nestedToken && nestedToken !== token) {
        candidateNestedOuo = destinationUrl;
      }
    }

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
    const finalBytes = bytesTransferred > 0 ? bytesTransferred : trackerBytes;
    const bandwidthKB = Math.max(1, Math.round(finalBytes / 1024));
    proxyDetails.bandwidthKB = bandwidthKB;
    proxyDetails.dataUsedKb = bandwidthKB;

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
    try {
      const finalBytes = bytesTransferred > 0 ? bytesTransferred : trackerBytes;
      const bwKb = Math.round(finalBytes / 1024);
      proxyDetails.dataUsedKb = bwKb;
      proxyDetails.bandwidthKB = bwKb;
      log(`[ouo.io] Bandwidth report: ~${bwKb} KB consumed`);
    } catch (_) {}
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

module.exports = {
  expandOuo,
  isOuo,
  extractToken,
  getChromePath,
  getProxy,
  getScrapingBrowserConfig
};
