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
const { connect } = require('puppeteer-real-browser');

const PROXIES_FILE = path.join(__dirname, 'proxies.txt');

/**
 * Locate Chrome / Chromium executable
 */
function getChromePath() {
  const candidates = [
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome'
  ];
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return undefined;
}

/**
 * Load proxies if available
 */
function getProxy() {
  try {
    if (!fs.existsSync(PROXIES_FILE)) return { proxy: null, source: 'direct' };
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
      return { proxy: picked, source: 'proxies.txt' };
    }
  } catch (_) {}

  return { proxy: null, source: 'direct' };
}

/**
 * Expands a GPLinks URL to its final destination URL
 * @param {string} shortlinkUrl
 * @param {object} options
 * @param {boolean} [options.debug=false] - Enable verbose logging
 * @param {object} [options.proxy] - Optional custom proxy configuration
 * @returns {Promise<string>} final destination URL
 */
async function expandGplinks(shortlinkUrl, options = {}) {
  const debug = options.debug ?? false;
  const log = (...args) => {
    if (debug) console.log('[GPLinks]', ...args);
  };

  const chromePath = getChromePath();
  const { proxy } = options.proxy ? { proxy: options.proxy } : getProxy();

  log(`Starting expansion for: ${shortlinkUrl}`);
  log(`Chrome binary: ${chromePath || 'default'}`);

  const connectOptions = {
    headless: false,
    turnstile: true,
    disableXvfb: Boolean(process.env.DISPLAY),
    args: [
      '--ignore-certificate-errors',
      '--ignore-ssl-errors',
      '--no-sandbox',
      '--disable-setuid-sandbox'
    ],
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

    // Wait up to 15s for redirect to settle on publisher site
    const navStart = Date.now();
    while (Date.now() - navStart < 15000) {
      const u = page.url();
      if (!u.includes('gplinks.co') && !u.includes('about:blank')) break;
      await new Promise(r => setTimeout(r, 1000));
    }

    log('Landed on URL after Phase 1:', page.url());

    // If landed on publisher root/archive instead of single article, click first article post
    let curUrl = page.url();
    if (curUrl.endsWith('.co.in/') || curUrl.endsWith('.co.in') || curUrl.endsWith('.com/') || !curUrl.includes('-')) {
      log('On publisher root, looking for single article link...');
      const postLink = await page.$('article h2 a, .entry-title a, h2.entry-title a, a[href*="oppo-find"]');
      if (postLink) {
        log('Navigating to publisher article...');
        await Promise.all([
          page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null),
          postLink.click()
        ]);
        await new Promise(r => setTimeout(r, 3000));
      }
    }

    // ----------------------------------------------------
    // PHASE 2: Publisher Blog Countdown Flow (Steps 1..3)
    // ----------------------------------------------------
    log('Phase 2: Handling Publisher Blog steps on:', page.url());

    // Wait for WordPress gplinks-flow plugin to initialize
    await page.waitForFunction(() => {
      return typeof window.gpfBoot !== 'undefined' || typeof window.gpfConfig !== 'undefined';
    }, { timeout: 35000 });

    log('gplinks-flow initialized. Advancing through steps via DOM...');

    // Wait for the steps to complete and navigate to GPLinks Phase 3
    const phase2Start = Date.now();
    const phase2MaxWaitMs = 120000; // 2 minutes max for 3 steps (15s each)

    while (Date.now() - phase2Start < phase2MaxWaitMs) {
      const u = page.url();
      if (u.includes('gplinks.co') && u.includes('?pid=')) {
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
        const info = document.querySelector('.gpf-step-info');

        const isVerifyVisible = verifyBtn ? !verifyBtn.hidden && verifyBtn.offsetParent !== null : false;
        const isContVisible = contBtn ? !contBtn.hidden && contBtn.offsetParent !== null && !contBtn.disabled : false;

        return {
          stepText: info ? info.innerText.trim() : null,
          timerText: timer ? timer.innerText.trim() : null,
          isVerifyVisible,
          isContVisible,
          url: window.location.href
        };
      }).catch(() => null);

      if (state) {
        if (state.url.includes('gplinks.co') && state.url.includes('?pid=')) {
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
    if (!page.url().includes('gplinks.co') || !page.url().includes('?pid=')) {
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
      await new Promise(r => setTimeout(r, 4000));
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

    while (Date.now() - phase3Start < phase3MaxWaitMs) {
      const cur = page.url();
      if (!cur.includes('gplinks.co') && !cur.includes('gplinks.com') && !cur.includes('about:blank')) {
        destinationUrl = cur;
        break;
      }

      const info = await page.evaluate(() => {
        const inp = document.querySelector('input[name="cf-turnstile-response"]');
        const timer = document.querySelector('#timer, .timer');
        const btn = document.querySelector('a.get-link, #captchaButton');
        const form = document.querySelector('#go-link');

        return {
          url: window.location.href,
          tokenLen: inp ? inp.value.length : 0,
          timerText: timer ? timer.innerText.trim() : null,
          btnText: btn ? btn.innerText.trim() : null,
          btnDisabled: btn ? btn.classList.contains('disabled') : null,
          hasForm: !!form
        };
      }).catch(() => null);

      if (info) {
        log(`Phase 3 status: timer="${info.timerText}", tokenLen=${info.tokenLen}, disabled=${info.btnDisabled}, text="${info.btnText}"`);

        if (!info.url.includes('gplinks.co') && !info.url.includes('gplinks.com') && !info.url.includes('about:blank')) {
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
          if (!afterClick.includes('gplinks.co') && !afterClick.includes('gplinks.com')) {
            destinationUrl = afterClick;
            break;
          }
        }
      }

      await new Promise(r => setTimeout(r, 1500));
    }

    if (!destinationUrl) {
      const finalCheck = page.url();
      if (!finalCheck.includes('gplinks.co') && !finalCheck.includes('gplinks.com')) {
        destinationUrl = finalCheck;
      } else {
        throw new Error(`Timed out waiting for destination link on ${page.url()}`);
      }
    }

    log(`SUCCESS! Final destination URL resolved: ${destinationUrl}`);
    return destinationUrl;

  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { expandGplinks, getChromePath, getProxy };
