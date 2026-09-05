const { connect } = require('puppeteer-real-browser');
const fs = require('fs');

/**
 * Detect available Chromium / Chrome binary on the system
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
 * Expands multi-step shortened links to their true final destination.
 *
 * @param {string} startUrl - Initial shortlink URL (e.g. https://shrtslug.biz/94SDz)
 * @param {object} [options]
 * @param {boolean} [options.debug=false] - Whether to print verbose debug logs
 * @param {number} [options.maxHops=10] - Maximum number of intermediate hops
 * @param {number} [options.timeout=45000] - Navigation timeout in ms
 * @returns {Promise<string>} - The resolved final destination URL
 */
async function expandShrtslug(startUrl, options = {}) {
  const debug = Boolean(options.debug);
  const maxHops = options.maxHops || 10;
  const timeout = options.timeout || 35000;

  const log = (...args) => {
    if (debug) {
      console.error('[expandShrtslug]', ...args);
    }
  };

  log(`Starting resolution for: ${startUrl}`);
  const chromePath = getChromePath();
  log(`Using Chrome binary: ${chromePath || 'default'}`);

  let browser;
  let page;

  try {
    const conn = await connect({
      headless: false,
      turnstile: true,
      customConfig: chromePath ? { chromePath } : {}
    });
    browser = conn.browser;
    page = conn.page;

    log('Navigating to initial shortlink...');
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout });
    await new Promise(r => setTimeout(r, 2000));

    // Handle initial shortener landing page (e.g. shrtslug.biz)
    if (page.url().includes('shrtslug') || (await page.$('.sfb-cta-free'))) {
      log('Detected shortener landing page. Submitting free CTA...');
      const btn = await page.$('.sfb-cta-free, button[type="submit"]');
      if (btn) {
        await Promise.all([
          page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout }),
          btn.click()
        ]);
      }
      await new Promise(r => setTimeout(r, 2000));
    }

    // Traverse intermediate hops
    for (let hop = 1; hop <= maxHops; hop++) {
      const hopStartTime = Date.now();
      const currentUrl = page.url();
      log(`\n--- Hop ${hop}/${maxHops}: ${currentUrl} ---`);

      // Check if current URL is already an external target
      if (currentUrl.includes('t.me/') || currentUrl.includes('telegram.me/')) {
        log(`Destination reached via URL redirect: ${currentUrl}`);
        return currentUrl;
      }

      // Step 1: Click "Click here to start" button if present
      const startBtn = await page.$('button[id$="_start"]');
      if (startBtn) {
        log('Clicking start button...');
        await startBtn.click().catch(() => {});
        // Wait for start countdown (typically 2-3s)
        await new Promise(r => setTimeout(r, 3000));
      }

      // Step 2: Check for Cloudflare Turnstile and wait for token
      const hasTurnstile = await page.$('.cf-turnstile, iframe[src*="challenges.cloudflare.com"]');
      if (hasTurnstile) {
        log('Waiting for Cloudflare Turnstile token...');
        let gotToken = false;
        for (let s = 1; s <= 20; s++) {
          await new Promise(r => setTimeout(r, 1000));
          const tokenVal = await page.evaluate(() => {
            const inp = document.querySelector('input[name="cf-turnstile-response"]');
            return inp ? inp.value : '';
          });
          if (tokenVal) {
            log(`Turnstile solved successfully in ${s}s (${tokenVal.length} chars)`);
            gotToken = true;
            break;
          }
        }
        if (!gotToken) {
          log('Turnstile wait timed out, continuing to verify form attempt...');
        }
      }

      // Step 3: Check for Progress bar / timer completion
      log('Waiting for timer / progress bar to finish...');
      await page.evaluate(() => {
        return new Promise(resolve => {
          let waited = 0;
          const interval = setInterval(() => {
            waited += 500;
            const progressEle = document.querySelector('.progress-done');
            const isDone = !progressEle || progressEle.innerText === '100%' || waited >= 15000;
            if (isDone) {
              clearInterval(interval);
              resolve();
            }
          }, 500);
        });
      });

      // Ensure minimum 12 seconds have elapsed on page for anti-bot time check
      const elapsedMs = Date.now() - hopStartTime;
      if (elapsedMs < 12000) {
        const waitMore = 12000 - elapsedMs;
        log(`Waiting additional ${Math.round(waitMore / 1000)}s for server time requirement...`);
        await new Promise(r => setTimeout(r, waitMore));
      }

      // Step 4: Submit verify endpoint
      log('Submitting verify form...');
      const verifyRes = await page.evaluate(() => {
        return new Promise(resolve => {
          const form = document.querySelector('form[action*="/verify"]');
          if (!form) return resolve({ status: 'no_form' });

          const timeInput = form.querySelector('input[name="time_spent"]');
          if (timeInput) {
            const pageLoadVar = Object.keys(window).find(k => k.startsWith('_page_load_time_'));
            const pageLoadTime = pageLoadVar ? window[pageLoadVar] : (Date.now() - 15000);
            timeInput.value = String(Math.max(15, Math.round((Date.now() - pageLoadTime) / 1000)));
          }

          if (window.jQuery) {
            window.jQuery.ajax({
              method: 'POST',
              url: form.getAttribute('action'),
              data: window.jQuery(form).serialize(),
              success: res => resolve(res),
              error: (xhr, status, error) => resolve({ status: 'error', data: error, text: xhr.responseText })
            });
          } else {
            resolve({ status: 'no_jquery' });
          }
        });
      });

      log('Verify API response:', JSON.stringify(verifyRes));

      if (verifyRes && verifyRes.status === 'success') {
        const { final, next_page, speed_token } = verifyRes.data || {};

        if (final && typeof final === 'string' && final.length > 0) {
          log(`Final destination unlocked: ${final}`);
          return final;
        }

        if (next_page && speed_token) {
          log(`Navigating to next step: ${next_page}`);
          await Promise.all([
            page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout }),
            page.evaluate(({ next_page, speed_token }) => {
              const form = document.createElement('form');
              form.method = 'POST';
              form.action = next_page;
              const input = document.createElement('input');
              input.type = 'hidden';
              input.name = 'speed_token';
              input.value = speed_token;
              form.appendChild(input);
              document.body.appendChild(form);
              form.submit();
            }, { next_page, speed_token })
          ]);
          await new Promise(r => setTimeout(r, 2000));
          continue;
        }
      }

      // Fallback: check if page unlocked a direct link element
      const specialLink = await page.evaluate(() => {
        const sl = document.getElementById('special_link');
        if (sl && sl.value && sl.value.toLowerCase().startsWith('http')) return sl.value;
        const trySl = document.getElementById('try_special_link');
        if (trySl) {
          const href = trySl.getAttribute('href');
          if (href && href !== '#' && !href.startsWith('javascript:') && href.toLowerCase().startsWith('http')) {
            return href;
          }
        }
        return null;
      });

      if (specialLink) {
        log(`Special link found on page: ${specialLink}`);
        return specialLink;
      }

      await new Promise(r => setTimeout(r, 2000));
    }

    throw new Error(`Failed to resolve destination after ${maxHops} hops.`);
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch (err) {
        // Ignore closing error
      }
    }
  }
}

module.exports = { expandShrtslug };
