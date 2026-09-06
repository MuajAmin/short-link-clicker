/**
 * Test 2: Full Shortlink Expansion via Bright Data Scraping Browser (Browser API)
 *
 * This runs the 3-phase GPLinks shortlink resolution flow using Bright Data's
 * remote Scraping Browser cloud.
 *
 * Usage:
 *   node test/test_expand.js [shortlink_url]
 *
 * Example:
 *   node test/test_expand.js https://gplinks.co/B1C15
 */

'use strict';

const path = require('path');
const fs = require('fs');

// Load environment from test/.env.test (preferred) or parent .env
const testEnvPath = path.join(__dirname, '.env.test');
if (fs.existsSync(testEnvPath)) {
  require('dotenv').config({ path: testEnvPath });
} else {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
}

const puppeteer = require('rebrowser-puppeteer-core');

function getWsEndpoint() {
  if (process.env.BRD_BROWSER_WS) {
    return process.env.BRD_BROWSER_WS;
  }

  const host = process.env.BRD_BROWSER_HOST || 'brd.superproxy.io';
  const port = process.env.BRD_BROWSER_PORT || 9222;
  const user = process.env.BRD_BROWSER_USERNAME || process.env.BRIGHT_DATA_PROXY_USERNAME;
  const pass = process.env.BRD_BROWSER_PASSWORD || process.env.BRIGHT_DATA_PROXY_PASSWORD;
  const country = process.env.BRD_BROWSER_COUNTRY || '';

  if (!user || !pass) {
    console.error('\n❌ ERROR: Bright Data Scraping Browser credentials missing!');
    console.error('Please create test/.env.test with your Scraping Browser zone credentials.');
    console.error('See test/.env.test.example for instructions.\n');
    process.exit(1);
  }

  let usernameWithCountry = user;
  if (country && !usernameWithCountry.includes('-country-')) {
    usernameWithCountry += `-country-${country.toLowerCase()}`;
  }

  const encodedUser = encodeURIComponent(usernameWithCountry);
  const encodedPass = encodeURIComponent(pass);

  return `wss://${encodedUser}:${encodedPass}@${host}:${port}`;
}

const targetUrl = process.argv[2] || process.env.TEST_SHORTLINK || 'https://gplinks.co/B1C15';

async function run() {
  const wsEndpoint = getWsEndpoint();
  const maskedEndpoint = wsEndpoint.replace(/:([^:@]+)@/, ':****@');

  console.log('═══════════════════════════════════════════════════════════════');
  console.log('       BRIGHT DATA SCRAPING BROWSER SHORTLINK TEST             ');
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(`Target URL   : ${targetUrl}`);
  console.log(`WS Endpoint  : ${maskedEndpoint}`);
  console.log('═══════════════════════════════════════════════════════════════\n');

  let browser;
  const startTime = Date.now();

  try {
    console.log('[1/4] Connecting to Bright Data remote Scraping Browser...');
    browser = await puppeteer.connect({
      browserWSEndpoint: wsEndpoint
    });
    console.log('✓ Remote browser connected successfully!\n');

    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });

    let destinationUrl = null;

    // Track navigation URLs
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        const u = frame.url();
        if (u && !u.includes('about:blank') && !u.includes('gplinks.co') && !u.includes('gplinks.com') && !u.includes('aquaguardservices.co.in') && !u.startsWith('chrome-error://')) {
          destinationUrl = u;
        }
      }
    });

    // Enable Bright Data Captcha solving via CDP session if supported
    let client;
    try {
      client = await page.target().createCDPSession();
      console.log('✓ CDP Session established with remote browser');
    } catch (_) {}

    // Phase 1: Navigate to Gate Bypass URL
    const gateBypassUrl = targetUrl.includes('?') ? `${targetUrl}&skip_sub=1` : `${targetUrl}?skip_sub=1`;
    console.log(`[2/4] Phase 1: Navigating to ${gateBypassUrl}...`);

    await page.goto(gateBypassUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });

    // Wait for redirect to publisher article
    console.log('Waiting for redirect to settle on publisher article...');
    const navStart = Date.now();
    let publisherOrigin = '';

    while (Date.now() - navStart < 30000) {
      const u = page.url();
      if (!u.includes('gplinks.co') && !u.includes('gplinks.com') && !u.includes('about:blank')) {
        try { publisherOrigin = new URL(u).origin; } catch (_) {}
        if (u.includes('-') || u.includes('/')) {
          break;
        }
      }
      await new Promise(r => setTimeout(r, 1000));
    }

    console.log(`✓ Phase 1 complete! Landed on: ${page.url()}\n`);
    await page.screenshot({ path: path.join(__dirname, 'phase1_landed.png') });

    // Phase 2: Publisher Blog Countdown Flow (Steps 1..3)
    console.log('[3/4] Phase 2: Advancing through Publisher Blog steps...');
    const phase2Start = Date.now();
    const phase2TimeoutMs = 120000; // 2 minutes

    while (Date.now() - phase2Start < phase2TimeoutMs) {
      const u = page.url();
      if ((u.includes('gplinks.co') || u.includes('gplinks.com')) && (u.includes('?pid=') || u.includes('&vid='))) {
        console.log(`✓ Phase 2 complete! Arrived at GPLinks Phase 3 URL: ${u}\n`);
        break;
      }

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
        if (state.isVerifyVisible) {
          console.log(`  [${state.stepText || 'Flow'}] Countdown finished. Clicking VERIFY...`);
          await page.evaluate(() => {
            const b = document.querySelector('.gpf-btn--verify');
            if (b) b.click();
          }).catch(() => {});
          await new Promise(r => setTimeout(r, 1000));
          continue;
        }

        if (state.isContVisible) {
          console.log(`  [${state.stepText || 'Flow'}] Verification finished. Clicking CONTINUE...`);
          await page.evaluate(() => {
            const b = document.querySelector('.gpf-btn--continue');
            if (b) b.click();
          }).catch(() => {});
          await new Promise(r => setTimeout(r, 3000));
          continue;
        }
      }

      await new Promise(r => setTimeout(r, 1500));
    }

    // Phase 3: Cloudflare Turnstile & Get Link Extraction
    console.log(`[4/4] Phase 3: Resolving Turnstile & Destination on: ${page.url()}...`);

    // Optionally trigger Bright Data Captcha Solve with a fresh CDP session
    try {
      const phase3Cdp = await page.target().createCDPSession();
      console.log('Sending Captcha.solve command to Bright Data Scraping Browser...');
      phase3Cdp.send('Captcha.solve', { detectTimeout: 15000 })
        .then(res => console.log('Captcha.solve response:', res))
        .catch(e => console.log('Captcha.solve note:', e.message));
    } catch (e) {
      console.log('CDP createSession note:', e.message);
    }

    const phase3Start = Date.now();

    const isFinalUrl = (u) => {
      if (!u || u.includes('about:blank') || u.startsWith('chrome-error://')) return false;
      if (u.includes('gplinks.co') || u.includes('gplinks.com')) return false;
      if (publisherOrigin && u.startsWith(publisherOrigin)) return false;
      return true;
    };

    while (Date.now() - phase3Start < 60000) {
      const cur = page.url();
      if (isFinalUrl(cur)) {
        destinationUrl = cur;
        break;
      }

      // Check if Chrome error page contains destination URL (e.g. Telegram tunnel error)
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
        return {
          url: window.location.href,
          tokenLen: inp ? inp.value.length : 0,
          timerText: timer ? timer.innerText.trim() : null,
          btnText: btn ? btn.innerText.trim() : null,
          btnDisabled: btn ? btn.classList.contains('disabled') : null
        };
      }).catch(() => null);

      if (info) {
        if (info.tokenLen > 50 && info.btnDisabled === false) {
          console.log('Turnstile solved! Submitting Get Link form...');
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
        }
      }

      await new Promise(r => setTimeout(r, 1500));
    }

    if (!destinationUrl && isFinalUrl(page.url())) {
      destinationUrl = page.url();
    }

    const totalSeconds = ((Date.now() - startTime) / 1000).toFixed(1);

    console.log('\n═══════════════════════════════════════════════════════════════');
    if (destinationUrl) {
      console.log('  🎉 SUCCESS! LINK RESOLVED VIA BRIGHT DATA SCRAPING BROWSER');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log(`  Destination URL : ${destinationUrl}`);
      console.log(`  Duration        : ${totalSeconds}s`);
    } else {
      console.log('  ⚠️ RESOLUTION TIMED OUT OR INCOMPLETE');
      console.log('═══════════════════════════════════════════════════════════════');
      console.log(`  Last URL : ${page.url()}`);
    }
    console.log('═══════════════════════════════════════════════════════════════\n');

    await page.screenshot({ path: path.join(__dirname, 'phase3_final.png') });
    console.log(`✓ Final screenshot saved to: ${path.join(__dirname, 'phase3_final.png')}`);

  } catch (err) {
    console.error('\n❌ Test execution failed:', err.message);
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
      console.log('Remote browser disconnected cleanly.');
    }
  }
}

run();
