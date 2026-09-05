/**
 * ============================================================================
 * shrtslug.biz Shortlink Expander
 * ============================================================================
 * Tech Stack: Node.js + Playwright (playwright-core) + Bright Data Scraping Browser
 * ============================================================================
 */

const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

// ----------------------------------------------------------------------------
// 0. Automatically Load .env
// ----------------------------------------------------------------------------
function loadEnv() {
  const envPath = path.join(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    try {
      const content = fs.readFileSync(envPath, 'utf8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx !== -1) {
          const key = trimmed.slice(0, eqIdx).trim();
          let val = trimmed.slice(eqIdx + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (!process.env[key]) {
            process.env[key] = val;
          }
        }
      }
    } catch {
      // Ignore .env read errors
    }
  }
}
loadEnv();

// ----------------------------------------------------------------------------
// 1. Utility Helpers
// ----------------------------------------------------------------------------

const randomDelay = (min = 1000, max = 2500) =>
  new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * (max - min + 1)) + min));

async function simulateHumanMouse(page) {
  try {
    const size = page.viewportSize() || { width: 1280, height: 800 };
    const points = 3 + Math.floor(Math.random() * 3);
    for (let i = 0; i < points; i++) {
      const x = Math.floor(Math.random() * (size.width - 120)) + 60;
      const y = Math.floor(Math.random() * (size.height - 120)) + 60;
      await page.mouse.move(x, y, { steps: 8 + Math.floor(Math.random() * 8) });
      await randomDelay(80, 200);
    }
  } catch {
    // Ignore mouse errors
  }
}

async function humanClick(page, locator) {
  try {
    const box = await locator.boundingBox();
    if (box) {
      const targetX = box.x + box.width * (0.3 + Math.random() * 0.4);
      const targetY = box.y + box.height * (0.3 + Math.random() * 0.4);
      await page.mouse.move(targetX, targetY, { steps: 10 + Math.floor(Math.random() * 6) });
      await randomDelay(200, 400);
    }
    await locator.click({ timeout: 5000 });
  } catch {
    await locator.click({ force: true, timeout: 5000 }).catch(() => {});
  }
}

function isValidDestinationUrl(candidateUrl, originUrl) {
  if (!candidateUrl || typeof candidateUrl !== 'string') return false;

  const trimmed = candidateUrl.trim();
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) {
    return false;
  }

  try {
    const parsed = new URL(trimmed);
    const originHost = originUrl ? new URL(originUrl).hostname.toLowerCase() : '';
    const candHost = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();

    // Reject static asset files (fonts, images, stylesheets, scripts)
    if (/\.(woff2?|ttf|eot|otf|css|js|png|jpe?g|gif|svg|ico|webp|mp4|webm)$/i.test(pathname)) {
      return false;
    }

    // Must not be the shortener domain
    if (candHost.includes('shrtslug.biz') || candHost.includes('shrtfly.com') || (originHost && candHost === originHost)) {
      return false;
    }

    // Ignore known trackers, ads, CDNs and font services
    const ignoredDomains = [
      'google', 'doubleclick', 'googlesyndication', 'googletagmanager',
      'google-analytics', 'clarity.ms', 'facebook.com', 'adservice',
      'popads', 'monetag', 'adnxs', 'criteo', 'cloudflare.com',
      'jsdelivr.net', 'bootstrapcdn.com', 'fonts.googleapis.com', 'fonts.gstatic.com',
      'recaptcha', 'rtmark.net', 'wingsmob.com'
    ];

    if (ignoredDomains.some((d) => candHost.includes(d))) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

function extractUrlFromJson(data, originUrl) {
  if (!data || typeof data !== 'object') return null;

  // Direct priority keys
  const priorityKeys = [
    'final', 'final_url', 'destination', 'target', 'target_url',
    'url', 'redirect', 'link', 'download_url', 'result', 'next_url'
  ];

  for (const key of priorityKeys) {
    if (data[key] && typeof data[key] === 'string' && isValidDestinationUrl(data[key], originUrl)) {
      return data[key];
    }
  }

  // Nested in data object (e.g. data.data.final)
  if (data.data && typeof data.data === 'object') {
    const nested = extractUrlFromJson(data.data, originUrl);
    if (nested) return nested;
  }

  for (const [key, val] of Object.entries(data)) {
    if (typeof val === 'string' && isValidDestinationUrl(val, originUrl)) {
      if (/url|target|dest|final|link|redirect|href/i.test(key)) {
        return val;
      }
    } else if (typeof val === 'object' && val !== null) {
      const nested = extractUrlFromJson(val, originUrl);
      if (nested) return nested;
    }
  }

  return null;
}

function getBrightDataEndpoint() {
  if (process.env.BRIGHT_DATA_ENDPOINT && process.env.BRIGHT_DATA_ENDPOINT.startsWith('wss://')) {
    return process.env.BRIGHT_DATA_ENDPOINT;
  }
  if (process.env.BRIGHT_DATA_AUTH && process.env.BRIGHT_DATA_AUTH.startsWith('wss://')) {
    return process.env.BRIGHT_DATA_AUTH;
  }

  const auth = process.env.BRIGHT_DATA_AUTH;
  const username = process.env.BRIGHT_DATA_USERNAME;
  const password = process.env.BRIGHT_DATA_PASSWORD;

  const credentials = auth || (username && password ? `${username}:${password}` : null);
  if (!credentials) {
    throw new Error(
      'Missing Bright Data credentials. Please set BRIGHT_DATA_AUTH or BRIGHT_DATA_ENDPOINT in your environment or .env file.'
    );
  }

  const host = process.env.BRIGHT_DATA_HOST || 'brd.superproxy.io:9222';
  return `wss://${credentials}@${host}`;
}

async function takeDebugScreenshot(page, filename, debug) {
  if (!debug || !page) return;
  try {
    const debugDir = path.join(process.cwd(), 'debug_screenshots');
    if (!fs.existsSync(debugDir)) {
      fs.mkdirSync(debugDir, { recursive: true });
    }
    const filePath = path.join(debugDir, `${Date.now()}_${filename}.png`);
    await page.screenshot({ path: filePath, fullPage: true });
    console.error(`[DEBUG] Screenshot saved: ${filePath}`);
  } catch (err) {
    console.error(`[DEBUG] Failed to capture screenshot: ${err.message}`);
  }
}

async function solveCaptchaIfPresent(client, debug) {
  try {
    if (debug) console.error('[DEBUG] Invoking Bright Data Captcha.solve...');
    const result = await client.send('Captcha.solve', { detectTimeout: 8000 });
    if (debug) console.error('[DEBUG] Captcha.solve status:', result);
    return result;
  } catch (err) {
    if (debug) console.error(`[DEBUG] Captcha check completed: ${err.message}`);
    return null;
  }
}

// ----------------------------------------------------------------------------
// 2. Single Execution Attempt
// ----------------------------------------------------------------------------

async function runSingleAttempt(shortUrl, options = {}) {
  const debug = Boolean(options.debug);
  const endpoint = getBrightDataEndpoint();
  const connectTimeout = options.connectTimeout || 25000;

  let browser = null;
  let interceptedFinalUrl = null;

  try {
    if (debug) console.error(`[INFO] Connecting to Bright Data Browser API...`);
    browser = await chromium.connectOverCDP(endpoint, { timeout: connectTimeout });

    const context = await browser.newContext({
      viewport: { width: 1366, height: 768 },
      locale: 'en-US'
    });

    const page = await context.newPage();

    // Neutralize client-side anti-adblock detection and hook safeRedirect
    await page.addInitScript(() => {
      window.adsbygoogle = { push: function() {} };
      window.google_ad_status = 1;
      
      setInterval(() => {
        const wall = document.getElementById('afc7ec78');
        const main = document.getElementById('main_area');
        if (wall) { wall.style.display = 'none'; wall.classList.add('hidden'); }
        if (main && main.style.display === 'none') { main.style.display = ''; }
        if (window.__sfbAdWall) { window.__sfbAdWall.show = function() {}; }
      }, 50);

      // Hook safeRedirect to capture destination directly
      let originalSafeRedirect = window.safeRedirect;
      Object.defineProperty(window, 'safeRedirect', {
        configurable: true,
        get: () => originalSafeRedirect,
        set: (fn) => {
          originalSafeRedirect = function(target) {
            window.__INTERCEPTED_FINAL__ = target;
            return fn(target);
          };
        }
      });
    });

    // Monitor for popups or new tabs
    context.on('page', async (popup) => {
      try {
        await popup.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
        const popupUrl = popup.url();
        if (isValidDestinationUrl(popupUrl, shortUrl)) {
          if (debug) console.error(`[DEBUG] Detected final URL in new tab: ${popupUrl}`);
          interceptedFinalUrl = popupUrl;
        }
      } catch {}
    });

    // Monitor document navigation requests
    page.on('request', (req) => {
      if (!req.isNavigationRequest() && req.resourceType() !== 'document') return;
      const u = req.url();
      if (isValidDestinationUrl(u, shortUrl)) {
        if (debug) console.error(`[DEBUG] Intercepted navigation request: ${u}`);
        interceptedFinalUrl = u;
      }
    });

    // Monitor frame navigation
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        const u = frame.url();
        if (isValidDestinationUrl(u, shortUrl)) {
          if (debug) console.error(`[DEBUG] Main frame navigated to: ${u}`);
          interceptedFinalUrl = u;
        }
      }
    });

    // Create CDP session
    const client = await page.context().newCDPSession(page);

    // Disable AdBlock
    if (debug) console.error('[DEBUG] Disabling AdBlock (Unblocker.disableAdBlock)...');
    await client.send('Unblocker.disableAdBlock');

    // Intercept API responses
    page.on('response', async (response) => {
      try {
        const status = response.status();
        if (status >= 300 && status < 400) {
          const location = response.headers()['location'];
          if (isValidDestinationUrl(location, shortUrl)) {
            if (debug) console.error(`[DEBUG] Intercepted 3xx redirect: ${location}`);
            interceptedFinalUrl = location;
          }
        }

        const contentType = response.headers()['content-type'] || '';
        if (contentType.includes('application/json')) {
          const json = await response.json().catch(() => null);
          if (json) {
            const foundUrl = extractUrlFromJson(json, shortUrl);
            if (foundUrl) {
              if (debug) console.error(`[DEBUG] Intercepted final URL in JSON: ${foundUrl}`);
              interceptedFinalUrl = foundUrl;
            }
          }
        }
      } catch {}
    });

    if (debug) console.error(`[INFO] Navigating to: ${shortUrl}`);
    await page.goto(shortUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
    await takeDebugScreenshot(page, '1_page_loaded', debug);

    // Human behavior
    await simulateHumanMouse(page);
    await page.mouse.wheel(0, 250);
    await randomDelay(1000, 1800);

    await solveCaptchaIfPresent(client, debug);

    if (isValidDestinationUrl(page.url(), shortUrl)) return page.url();
    if (interceptedFinalUrl) return interceptedFinalUrl;

    // Locate the "Continue for free" button
    const buttonSelectors = [
      '.sfb-cta-free',
      'button.sfb-cta-free',
      'button:has-text("Continue for free")',
      'a:has-text("Continue for free")',
      'button:has-text("Continuar gratis")',
      'a:has-text("Continuar gratis")',
      'div[role="button"]:has-text("Continue for free")',
      'button:has-text("Continue")',
      'a:has-text("Continue")',
      '#btn-main',
      '.btn-continue',
      '[id*="continue" i]'
    ];

    let continueBtn = null;
    const waitStartTime = Date.now();
    const maxWaitMs = 15000;

    if (debug) console.error('[INFO] Waiting for "Continue for free" button...');

    while (Date.now() - waitStartTime < maxWaitMs) {
      for (const sel of buttonSelectors) {
        const candidate = page.locator(sel).first();
        const isVisible = await candidate.isVisible().catch(() => false);
        if (isVisible) {
          continueBtn = candidate;
          break;
        }
      }
      if (continueBtn) break;
      await page.waitForTimeout(1000);
    }

    if (continueBtn) {
      const href = await continueBtn.getAttribute('href').catch(() => null);
      if (isValidDestinationUrl(href, shortUrl)) {
        return href;
      }

      await takeDebugScreenshot(page, '2_before_click', debug);

      if (debug) console.error('[INFO] Clicking "Continue for free" button...');
      await humanClick(page, continueBtn);

      // Trigger via DOM evaluate as reliable fallback
      await page.evaluate(() => {
        const b = document.querySelector('.sfb-cta-free') || document.querySelector('button[type="submit"]');
        if (b) b.click();
      }).catch(() => {});

      await randomDelay(1000, 2000);
      await takeDebugScreenshot(page, '3_after_click', debug);

      await solveCaptchaIfPresent(client, debug);
    } else {
      // Fallback form submit
      if (debug) console.error('[INFO] Attempting form submit fallback...');
      await page.evaluate(() => {
        const form = document.querySelector('form');
        if (form && window.jQuery) window.jQuery(form).trigger('submit');
      }).catch(() => {});
    }

    // Wait for final destination URL
    const settleStart = Date.now();
    const settleTimeout = 14000;

    while (Date.now() - settleStart < settleTimeout) {
      // Check in-page hook
      const inPageHook = await page.evaluate(() => window.__INTERCEPTED_FINAL__).catch(() => null);
      if (isValidDestinationUrl(inPageHook, shortUrl)) {
        if (debug) console.error(`[DEBUG] In-page safeRedirect captured: ${inPageHook}`);
        return inPageHook;
      }

      if (interceptedFinalUrl) {
        return interceptedFinalUrl;
      }

      const currentUrl = page.url();
      if (isValidDestinationUrl(currentUrl, shortUrl)) {
        return currentUrl;
      }

      for (const ctxPage of context.pages()) {
        const ctxUrl = ctxPage.url();
        if (isValidDestinationUrl(ctxUrl, shortUrl)) {
          return ctxUrl;
        }
      }

      await page.waitForTimeout(1000);
    }

    await takeDebugScreenshot(page, '4_failed_extraction', debug);
    throw new Error('Destination URL not captured within timeout');
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

// ----------------------------------------------------------------------------
// 3. Core Function with Retry Logic
// ----------------------------------------------------------------------------

async function expandShrtslug(shortUrl, options = {}) {
  if (!shortUrl || typeof shortUrl !== 'string') {
    throw new Error('Please provide a valid URL string.');
  }

  let formattedUrl = shortUrl.trim();
  if (!/^https?:\/\//i.test(formattedUrl)) {
    formattedUrl = `https://${formattedUrl}`;
  }

  const debug = Boolean(options.debug || process.env.DEBUG === '1' || process.env.DEBUG === 'true');
  const maxRetries = options.maxRetries !== undefined ? options.maxRetries : 2;

  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (debug && attempt > 0) {
        console.error(`[INFO] Retrying (Attempt ${attempt + 1}/${maxRetries + 1})...`);
      }

      const finalUrl = await runSingleAttempt(formattedUrl, { ...options, debug });
      if (finalUrl) {
        return finalUrl;
      }
    } catch (err) {
      lastError = err;
      if (debug) {
        console.error(`[WARN] Attempt ${attempt + 1} failed: ${err.message}`);
      }

      if (attempt < maxRetries) {
        await randomDelay(2500, 3500);
      }
    }
  }

  throw new Error(`Could not extract final URL after ${maxRetries} retries`);
}

module.exports = {
  expandShrtslug
};
