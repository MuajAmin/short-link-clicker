/**
 * UserAgent and Browser Stealth Utility Module
 *
 * Generates modern, consistent browser fingerprints:
 * - Realistically weighted OS platforms (Windows, macOS, Linux)
 * - Modern Chrome versions (128-133)
 * - Client Hints (Sec-Ch-Ua, Sec-Ch-Ua-Platform, Sec-Ch-Ua-Mobile)
 * - Anti-leak DOM patches (WebRTC nullification, navigator.webdriver, navigator.platform)
 */

'use strict';

const CHROME_VERSIONS = [
  { major: 128, full: '128.0.6613.137' },
  { major: 129, full: '129.0.6668.100' },
  { major: 130, full: '130.0.6723.116' },
  { major: 131, full: '131.0.6778.205' },
  { major: 132, full: '132.0.6834.160' },
  { major: 133, full: '133.0.6943.127' }
];

const PLATFORMS = [
  // 80% Windows
  { os: 'Windows NT 10.0; Win64; x64', platform: 'Win32', secChUaPlatform: '"Windows"', weight: 80 },
  // 15% macOS
  { os: 'Macintosh; Intel Mac OS X 10_15_7', platform: 'MacIntel', secChUaPlatform: '"macOS"', weight: 15 },
  // 5% Linux
  { os: 'X11; Linux x86_64', platform: 'Linux x86_64', secChUaPlatform: '"Linux"', weight: 5 }
];

const HARDWARE_CONCURRENCY_OPTIONS = [4, 8, 12, 16];
// Realistically weighted: 25% 4GB, 50% 8GB, 25% 16GB
const DEVICE_MEMORY_OPTIONS = [4, 8, 8, 16];

// Top Authentic Desktop Screen Resolutions & Viewports (StatCounter Desktop 2025/2026)
const SCREEN_RESOLUTIONS = [
  // 1920x1080 Full HD (Most common desktop standard ~35%)
  {
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 1920, height: 950 },
    deviceScaleFactor: 1,
    weight: 35
  },
  // 1366x768 Standard Laptop (~25%)
  {
    screen: { width: 1366, height: 768, availWidth: 1366, availHeight: 728, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 1366, height: 657 },
    deviceScaleFactor: 1,
    weight: 25
  },
  // 1536x864 Modern Mid-range Laptop (~15%)
  {
    screen: { width: 1536, height: 864, availWidth: 1536, availHeight: 824, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 1536, height: 745 },
    deviceScaleFactor: 1.25,
    weight: 15
  },
  // 1440x900 MacBook Air / Standard Widescreen (~10%)
  {
    screen: { width: 1440, height: 900, availWidth: 1440, availHeight: 860, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 1440, height: 785 },
    deviceScaleFactor: 1,
    weight: 10
  },
  // 1600x900 HD+ (~8%)
  {
    screen: { width: 1600, height: 900, availWidth: 1600, availHeight: 860, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 1600, height: 785 },
    deviceScaleFactor: 1,
    weight: 8
  },
  // 1280x720 Compact HD (~7%)
  {
    screen: { width: 1280, height: 720, availWidth: 1280, availHeight: 680, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 1280, height: 615 },
    deviceScaleFactor: 1,
    weight: 7
  }
];

/**
 * Select a random platform based on authentic desktop market share weights
 */
function pickWeightedPlatform() {
  const totalWeight = PLATFORMS.reduce((acc, p) => acc + p.weight, 0);
  let random = Math.random() * totalWeight;
  for (const p of PLATFORMS) {
    if (random < p.weight) return p;
    random -= p.weight;
  }
  return PLATFORMS[0];
}

/**
 * Select a random screen and viewport preset based on authentic desktop market share
 */
function getRandomScreenResolution() {
  const totalWeight = SCREEN_RESOLUTIONS.reduce((acc, r) => acc + r.weight, 0);
  let random = Math.random() * totalWeight;
  for (const r of SCREEN_RESOLUTIONS) {
    if (random < r.weight) return r;
    random -= r.weight;
  }
  return SCREEN_RESOLUTIONS[0];
}

/**
 * Generate a randomized modern Chrome User-Agent and viewport configuration
 * @returns {object}
 */
function getRandomChromeUA() {
  const version = CHROME_VERSIONS[Math.floor(Math.random() * CHROME_VERSIONS.length)];
  const p = pickWeightedPlatform();
  const hardwareConcurrency = HARDWARE_CONCURRENCY_OPTIONS[Math.floor(Math.random() * HARDWARE_CONCURRENCY_OPTIONS.length)];
  const deviceMemory = DEVICE_MEMORY_OPTIONS[Math.floor(Math.random() * DEVICE_MEMORY_OPTIONS.length)];
  const res = getRandomScreenResolution();

  // Natural viewport height jitter (±10px) to simulate varied browser toolbars/bookmarks
  const heightJitter = Math.floor(Math.random() * 21) - 10;
  const viewport = {
    width: res.viewport.width,
    height: Math.max(500, res.viewport.height + heightJitter),
    deviceScaleFactor: res.deviceScaleFactor
  };

  const userAgent = `Mozilla/5.0 (${p.os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version.full} Safari/537.36`;
  const secChUa = `"Google Chrome";v="${version.major}", "Chromium";v="${version.major}", "Not_A Brand";v="24"`;

  return {
    userAgent,
    majorVersion: version.major,
    fullVersion: version.full,
    os: p.os,
    platform: p.platform,
    secChUa,
    secChUaPlatform: p.secChUaPlatform,
    secChUaMobile: '?0',
    hardwareConcurrency,
    deviceMemory,
    screen: res.screen,
    viewport
  };
}

/**
 * Apply stealth patches (WebRTC nullification, UA, platform, screen/viewport, webdriver override) to a Puppeteer page
 * @param {object} page - Puppeteer Page instance
 * @param {object} [uaConfig] - Optional UA configuration (generated if omitted)
 * @param {object} [cdpSession] - Optional CDP session for device metric emulation
 * @returns {Promise<object>} The active UA configuration
 */
async function applyBrowserStealth(page, uaConfig = null, cdpSession = null) {
  const config = uaConfig || getRandomChromeUA();

  if (!page) return config;

  // Set page user agent
  if (typeof page.setUserAgent === 'function') {
    try {
      await page.setUserAgent(config.userAgent);
    } catch (_) {}
  }

  // Set page viewport dimensions
  if (typeof page.setViewport === 'function' && config.viewport) {
    try {
      await page.setViewport({
        width: config.viewport.width,
        height: config.viewport.height,
        deviceScaleFactor: config.viewport.deviceScaleFactor || 1,
        isMobile: false,
        hasTouch: false
      });
    } catch (_) {}
  }

  // Set CDP Device Metrics if CDP session is provided
  if (cdpSession && typeof cdpSession.send === 'function' && config.viewport && config.screen) {
    try {
      await cdpSession.send('Emulation.setDeviceMetricsOverride', {
        width: config.viewport.width,
        height: config.viewport.height,
        deviceScaleFactor: config.viewport.deviceScaleFactor || 1,
        mobile: false,
        screenWidth: config.screen.width,
        screenHeight: config.screen.height,
        screenOrientation: { angle: 0, type: 'landscapePrimary' }
      }).catch(() => {});
    } catch (_) {}
  }

  // Inject stealth DOM modifications
  if (typeof page.evaluateOnNewDocument === 'function') {
    try {
      await page.evaluateOnNewDocument((cfg) => {
        try {
          // 1. WebRTC Leak Nullification (STUN Real IP Protection)
          Object.defineProperty(window, 'RTCPeerConnection', { value: undefined, writable: false, configurable: true });
          Object.defineProperty(window, 'webkitRTCPeerConnection', { value: undefined, writable: false, configurable: true });
          Object.defineProperty(window, 'mozRTCPeerConnection', { value: undefined, writable: false, configurable: true });
          Object.defineProperty(window, 'RTCSessionDescription', { value: undefined, writable: false, configurable: true });
          Object.defineProperty(window, 'RTCIceCandidate', { value: undefined, writable: false, configurable: true });

          if (navigator.mediaDevices) {
            Object.defineProperty(navigator, 'mediaDevices', {
              value: {
                getUserMedia: () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError')),
                enumerateDevices: () => Promise.resolve([]),
                getDisplayMedia: () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError')),
                addEventListener: () => {},
                removeEventListener: () => {}
              },
              writable: false,
              configurable: true
            });
          }

          // 2. WebDriver Patch (Remove automation flag)
          Object.defineProperty(navigator, 'webdriver', {
            get: () => undefined,
            configurable: true
          });
          try {
            delete Object.getPrototypeOf(navigator).webdriver;
          } catch (_) {}

          // 3. Platform Alignment (Prevents Linux VPS detection when spoofing Windows/macOS)
          Object.defineProperty(navigator, 'platform', {
            get: () => cfg.platform,
            configurable: true
          });

          // 4. Hardware Concurrency & Memory
          Object.defineProperty(navigator, 'hardwareConcurrency', {
            get: () => cfg.hardwareConcurrency || 8,
            configurable: true
          });
          Object.defineProperty(navigator, 'deviceMemory', {
            get: () => cfg.deviceMemory || 8,
            configurable: true
          });

          // 4b. Screen Resolution & Viewport Metrics
          if (cfg.screen && cfg.viewport) {
            const sc = cfg.screen;
            const vp = cfg.viewport;
            try {
              Object.defineProperty(window.screen, 'width', { get: () => sc.width, configurable: true });
              Object.defineProperty(window.screen, 'height', { get: () => sc.height, configurable: true });
              Object.defineProperty(window.screen, 'availWidth', { get: () => sc.availWidth, configurable: true });
              Object.defineProperty(window.screen, 'availHeight', { get: () => sc.availHeight, configurable: true });
              Object.defineProperty(window.screen, 'colorDepth', { get: () => sc.colorDepth || 24, configurable: true });
              Object.defineProperty(window.screen, 'pixelDepth', { get: () => sc.pixelDepth || 24, configurable: true });

              Object.defineProperty(window, 'devicePixelRatio', { get: () => vp.deviceScaleFactor || 1, configurable: true });
              Object.defineProperty(window, 'innerWidth', { get: () => vp.width, configurable: true });
              Object.defineProperty(window, 'innerHeight', { get: () => vp.height, configurable: true });
              Object.defineProperty(window, 'outerWidth', { get: () => sc.width, configurable: true });
              Object.defineProperty(window, 'outerHeight', { get: () => sc.availHeight, configurable: true });
            } catch (_) {}
          }

          // 5. Plugin Array Mocking (Prevent 0-plugin headless detection)
          if (!navigator.plugins || navigator.plugins.length === 0) {
            const fakePlugins = [
              { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
              { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
              { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' }
            ];
            Object.defineProperty(navigator, 'plugins', {
              get: () => fakePlugins,
              configurable: true
            });
          }

          // 6. Response Header Shield (Strip proxy headers from in-page JavaScript fetch and XHR)
          function isBrdHeader(hName) {
            if (!hName || typeof hName !== 'string') return false;
            const lower = hName.trim().toLowerCase();
            return lower.startsWith('x-brd-') || lower.startsWith('x-luminati-') || lower === 'proxy-status';
          }

          if (window.Headers && window.Headers.prototype) {
            const origGet = window.Headers.prototype.get;
            const origHas = window.Headers.prototype.has;
            const origEntries = window.Headers.prototype.entries;
            const origForEach = window.Headers.prototype.forEach;
            const origKeys = window.Headers.prototype.keys;
            const origValues = window.Headers.prototype.values;

            window.Headers.prototype.get = function (name) {
              if (isBrdHeader(name)) return null;
              return origGet.call(this, name);
            };

            window.Headers.prototype.has = function (name) {
              if (isBrdHeader(name)) return false;
              return origHas.call(this, name);
            };

            window.Headers.prototype.forEach = function (cb, thisArg) {
              return origForEach.call(this, (val, key, parent) => {
                if (!isBrdHeader(key)) {
                  cb.call(thisArg, val, key, parent);
                }
              });
            };

            window.Headers.prototype.entries = function* () {
              for (const [k, v] of origEntries.call(this)) {
                if (!isBrdHeader(k)) yield [k, v];
              }
            };

            window.Headers.prototype.keys = function* () {
              for (const k of origKeys.call(this)) {
                if (!isBrdHeader(k)) yield k;
              }
            };

            window.Headers.prototype.values = function* () {
              for (const [k, v] of origEntries.call(this)) {
                if (!isBrdHeader(k)) yield v;
              }
            };

            window.Headers.prototype[Symbol.iterator] = window.Headers.prototype.entries;
          }

          if (window.XMLHttpRequest && window.XMLHttpRequest.prototype) {
            const origGetRespHeader = window.XMLHttpRequest.prototype.getResponseHeader;
            const origGetAllRespHeaders = window.XMLHttpRequest.prototype.getAllResponseHeaders;

            window.XMLHttpRequest.prototype.getResponseHeader = function (name) {
              if (isBrdHeader(name)) return null;
              return origGetRespHeader.call(this, name);
            };

            window.XMLHttpRequest.prototype.getAllResponseHeaders = function () {
              const raw = origGetAllRespHeaders.call(this);
              if (!raw || typeof raw !== 'string') return '';
              return raw
                .split(/\r?\n/)
                .filter(line => !isBrdHeader(line.split(':')[0]))
                .join('\r\n');
            };
          }
        } catch (_) {}
      }, config);
    } catch (_) {}
  }

  return config;
}

module.exports = {
  CHROME_VERSIONS,
  PLATFORMS,
  SCREEN_RESOLUTIONS,
  getRandomScreenResolution,
  getRandomChromeUA,
  applyBrowserStealth
};
