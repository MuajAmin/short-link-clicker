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
      timeout: 3500
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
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

  const chromePath = getChromePath();
  const proxyResult = options.proxy
    ? { proxy: options.proxy, source: 'custom', country: 'CUSTOM', sessionId: 'custom' }
    : getProxy();
  const proxy = proxyResult.proxy;

  // Background fetch external IP metadata from Bright Data superproxy
  const ipInfoPromise = proxy ? fetchProxyIpInfo(proxy) : Promise.resolve(null);

  const proxyDetails = {
    country: proxyResult.country || 'ANY',
    countryCode: proxyResult.country || 'ANY',
    ip: 'Pending...',
    city: '',
    region: '',
    isp: '',
    sessionId: proxyResult.sessionId || '',
    source: proxyResult.source || 'Direct'
  };

  if (options.context) {
    options.context.proxyDetails = proxyDetails;
  }

  // Update proxyDetails asynchronously as soon as IP lookup resolves
  ipInfoPromise.then((info) => {
    if (info) {
      if (info.ip) proxyDetails.ip = info.ip;
      if (info.country) proxyDetails.countryCode = info.country;
      if (info.geo && info.geo.city) proxyDetails.city = info.geo.city;
      if (info.geo && info.geo.region_name) proxyDetails.region = info.geo.region_name;
      if (info.asn && info.asn.org_name) proxyDetails.isp = info.asn.org_name;
    }
  }).catch(() => {});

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
    // ── Additional bandwidth optimizations ──
    '--window-size=800,600',            // Smaller viewport = smaller responsive images
    '--disable-features=Prerender2,SpeculationRulesPrefetchProxy', // No speculative loading
    '--disable-extensions',             // No extension resource loading
    '--disable-client-side-phishing-detection', // No safe-browsing downloads
    '--disk-cache-size=52428800'        // 50MB disk cache for reuse across phases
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

  const { browser, page } = conn;

  try {
    // ── ANTI AD-BLOCKER DETECTION + BANDWIDTH OPTIMIZATION ─────────
    // Strategy: Let ad SCRIPTS load (so callbacks fire = no detection)
    // but block heavy ad MEDIA (images/video from ad CDNs = save bandwidth)
    // and fake DOM checks (offsetHeight etc.) for ad elements.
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

    // Layer 2: Selective request interception — maximum bandwidth savings.
    // Block ALL images, ad media, ad CSS. Let essential scripts through
    // so ad detection callbacks fire normally (= undetectable).
    await page.setRequestInterception(true);
    await page.setCacheEnabled(true); // Cache resources across Phase 1→2→3 navigations

    const AD_CDNS = [
      'doubleclick.net', 'googlesyndication.com', 'googleadservices.com',
      'adnxs.com', 'criteo.', 'taboola.com', 'outbrain.com', 'mgid.com',
      'amazon-adsystem.com', 'moatads.com', 'adsrvr.org',
      // Extended list
      'pubmatic.com', 'openx.net', 'rubiconproject.com', 'casalemedia.com',
      'indexexchange.com', 'bidswitch.net', 'sharethrough.com',
      'media.net', 'revcontent.com', 'yieldmo.com', 'triplelift.com',
      'spotxchange.com', 'smaato.net', 'inmobi.com', 'unity3d.com',
      'facebook.net', 'fbcdn.net', 'connect.facebook',
      'google-analytics.com', 'googletagmanager.com',
      'hotjar.com', 'clarity.ms', 'mixpanel.com', 'segment.io',
      'newrelic.com', 'nr-data.net', 'sentry.io'
    ];

    page.on('request', (req) => {
      const type = req.resourceType();
      const url = req.url().toLowerCase();

      // NEVER block: Cloudflare Turnstile, GPLinks core pages
      if (url.includes('challenges.cloudflare.com') || url.includes('turnstile')) {
        req.continue();
        return;
      }

      // ALWAYS allow: documents, scripts, XHR, fetch, websockets
      // (ad scripts MUST load so their callbacks fire → no detection)
      if (['document', 'script', 'xhr', 'fetch', 'websocket'].includes(type)) {
        req.continue();
        return;
      }

      // Allow CSS only from GPLinks and publisher sites (block ad CSS)
      if (type === 'stylesheet') {
        if (AD_CDNS.some(cdn => url.includes(cdn))) {
          req.abort('blockedbyclient');
          return;
        }
        req.continue();
        return;
      }

      // Block images from ad CDNs only (save bandwidth).
      // Allow GPLinks + Cloudflare images (needed for timer & Turnstile).
      if (type === 'image') {
        if (url.includes('cloudflare') || url.includes('turnstile') ||
            url.includes('challenges') || url.includes('gplinks.co') ||
            url.includes('gplinks.com')) {
          req.continue();
          return;
        }
        if (AD_CDNS.some(cdn => url.includes(cdn))) {
          req.abort('blockedbyclient');
          return;
        }
        // Block publisher site images too (article images, not needed)
        req.abort('blockedbyclient');
        return;
      }

      // Block ALL fonts and media (video/audio)
      if (type === 'font' || type === 'media') {
        req.abort('blockedbyclient');
        return;
      }

      // Block anything else from ad CDNs
      if (AD_CDNS.some(cdn => url.includes(cdn))) {
        req.abort('blockedbyclient');
        return;
      }

      req.continue();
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

    log(`Phase 1: Navigating to gate bypass URL: ${gateBypassUrl}`);
    await page.goto(gateBypassUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

    // Wait for the full redirect chain (GPLinks -> Publisher -> Article) to settle naturally
    const navStart = Date.now();
    let publisherOrigin = '';

    while (Date.now() - navStart < 30000) {
      const u = page.url();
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
    const phase2MaxWaitMs = 120000; // 2 minutes max for 3 steps (15s each)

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
            if (btn) btn.click();
          }).catch(() => {});
          await new Promise(r => setTimeout(r, 1000));
          continue;
        }

        if (state.isContVisible) {
          log(`[${state.stepText || 'Flow'}] Verification complete! Clicking CONTINUE button...`);
          await page.evaluate(() => {
            const btn = document.querySelector('.gpf-btn--continue');
            if (btn) btn.click();
          }).catch(() => {});
          await new Promise(r => setTimeout(r, 3000));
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

    // Scroll turnstile element into view so real-browser solver detects it
    await page.evaluate(() => {
      const el = document.querySelector('.cf-turnstile, [data-sitekey], iframe[src*="cloudflare"], #captchaLinksGo');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }).catch(() => {});

    let destinationUrl = null;
    const phase3MaxWaitMs = 60000;
    const phase3Start = Date.now();

    const isFinalUrl = (u) => {
      if (!u || u.includes('about:blank')) return false;
      if (u.includes('gplinks.co') || u.includes('gplinks.com')) return false;
      if (publisherOrigin && u.startsWith(publisherOrigin)) return false;
      if (u.includes('aquaguardservices.co.in')) return false;
      return true;
    };

    while (Date.now() - phase3Start < phase3MaxWaitMs) {
      const cur = page.url();
      if (isFinalUrl(cur)) {
        destinationUrl = cur;
        break;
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
    const finalIpInfo = await ipInfoPromise.catch(() => null);
    if (finalIpInfo) {
      if (finalIpInfo.ip) proxyDetails.ip = finalIpInfo.ip;
      if (finalIpInfo.country) proxyDetails.countryCode = finalIpInfo.country;
      if (finalIpInfo.geo && finalIpInfo.geo.city) proxyDetails.city = finalIpInfo.geo.city;
      if (finalIpInfo.geo && finalIpInfo.geo.region_name) proxyDetails.region = finalIpInfo.geo.region_name;
      if (finalIpInfo.asn && finalIpInfo.asn.org_name) proxyDetails.isp = finalIpInfo.asn.org_name;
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
    await browser.close().catch(() => {});
  }
}

module.exports = { expandGplinks, getChromePath, getProxy };
