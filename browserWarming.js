/**
 * Browser Warming & Pre-Run Human Simulation Module
 *
 * Populates browser profile (cookies, history, DNS cache, localStorage)
 * with authentic navigation history before visiting target shortlinks.
 */

'use strict';

const SEARCH_QUERIES = [
  'how to speed up internet connection',
  'best free media player windows',
  'top movies 2025 review',
  'weather forecast today',
  'latest technology trends',
  'how to convert pdf to docx free',
  'wikipedia history of computing',
  'cloud storage comparison 2026'
];

const WARM_TARGETS = [
  {
    name: 'Google Search',
    getUrl: () => {
      const q = SEARCH_QUERIES[Math.floor(Math.random() * SEARCH_QUERIES.length)];
      return `https://www.google.com/search?q=${encodeURIComponent(q)}`;
    }
  },
  {
    name: 'YouTube Search',
    getUrl: () => {
      const q = SEARCH_QUERIES[Math.floor(Math.random() * SEARCH_QUERIES.length)];
      return `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`;
    }
  },
  {
    name: 'Wikipedia Article',
    getUrl: () => {
      const topics = ['Computer_network', 'World_Wide_Web', 'Internet_Protocol', 'Cloudflare', 'Web_browser', 'Hypertext_Transfer_Protocol', 'Artificial_intelligence', 'Software_engineering'];
      const topic = topics[Math.floor(Math.random() * topics.length)];
      return `https://en.wikipedia.org/wiki/${topic}`;
    }
  },
  {
    name: 'DuckDuckGo Search',
    getUrl: () => {
      const q = SEARCH_QUERIES[Math.floor(Math.random() * SEARCH_QUERIES.length)];
      return `https://duckduckgo.com/?q=${encodeURIComponent(q)}`;
    }
  },
  {
    name: 'Hacker News',
    getUrl: () => 'https://news.ycombinator.com/'
  },
  {
    name: 'Reddit Tech',
    getUrl: () => 'https://www.reddit.com/r/technology/'
  }
];

/**
 * Random sleep helper
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Warm up a browser page by navigating to 2-3 organic websites with realistic human scroll & dwell times
 * @param {object} page - Puppeteer Page instance
 * @param {object} [options]
 * @param {number} [options.count=2] - Number of organic sites to visit (default: 2, range 1-3)
 * @param {number} [options.minDwell=2000] - Min dwell time (ms)
 * @param {number} [options.maxDwell=5000] - Max dwell time (ms)
 * @param {function} [options.log=console.log] - Logger
 */
async function warmBrowserSession(page, options = {}) {
  if (!page || typeof page.goto !== 'function') return;

  const count = Math.min(3, Math.max(1, options.count || 1));
  const minDwell = options.minDwell || 1000;
  const maxDwell = options.maxDwell || 2500;
  const log = options.log || console.log;

  // Prioritize ultra-lightweight text targets to minimize proxy bandwidth
  const lowBandwidth = options.lowBandwidth ?? (process.env.LOW_BANDWIDTH_WARMING !== 'false');
  let candidateTargets = WARM_TARGETS;
  if (lowBandwidth) {
    candidateTargets = WARM_TARGETS.filter(t => t.name !== 'YouTube Search' && t.name !== 'Reddit Tech');
    if (candidateTargets.length === 0) candidateTargets = WARM_TARGETS;
  }

  // Shuffle targets and pick `count`
  const shuffled = [...candidateTargets].sort(() => Math.random() - 0.5);
  const selectedTargets = shuffled.slice(0, count);

  log(`🔥 [Warming] Starting lightweight human simulation (${count} sites, lowBandwidth=${lowBandwidth})...`);

  for (let i = 0; i < selectedTargets.length; i++) {
    const target = selectedTargets[i];
    const url = target.getUrl();

    try {
      log(`🔥 [Warming ${i + 1}/${count}] Visiting ${target.name}: ${url}`);

      // Fast navigation with 12s timeout
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 12000
      }).catch(err => {
        log(`🔥 [Warming] Non-fatal navigation notice on ${target.name}: ${err.message}`);
      });

      // Human-like mouse movement
      if (page.mouse && typeof page.mouse.move === 'function') {
        const randX = Math.floor(Math.random() * 500 + 100);
        const randY = Math.floor(Math.random() * 400 + 100);
        await page.mouse.move(randX, randY, { steps: 5 }).catch(() => {});
      }

      // Human-like smooth scrolling
      await page.evaluate(() => {
        try {
          const scrollDistance = Math.floor(Math.random() * 400 + 200);
          window.scrollBy({ top: scrollDistance, behavior: 'smooth' });
        } catch (_) {}
      }).catch(() => {});

      // Random dwell time (2-5s)
      const dwell = Math.floor(Math.random() * (maxDwell - minDwell) + minDwell);
      await sleep(dwell);

      // Scroll back slightly
      await page.evaluate(() => {
        try {
          const backDistance = Math.floor(Math.random() * 150 + 50);
          window.scrollBy({ top: -backDistance, behavior: 'smooth' });
        } catch (_) {}
      }).catch(() => {});

    } catch (err) {
      log(`🔥 [Warming] Skipped ${target.name}: ${err.message}`);
    }
  }

  const cookies = (typeof page.cookies === 'function') ? await page.cookies().catch(() => []) : [];
  log(`🔥 [Warming] Pre-run warming complete. Browser profile seeded with ${cookies.length} cookies, cache & history.`);

  // Stop any lingering in-flight requests from warming targets before target shortlink navigation begins
  await page.evaluate(() => {
    try { window.stop(); } catch (_) {}
  }).catch(() => {});
  await sleep(500);
}

module.exports = {
  SEARCH_QUERIES,
  WARM_TARGETS,
  warmBrowserSession
};
