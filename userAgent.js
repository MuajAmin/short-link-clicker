/**
 * UserAgent and Browser Stealth Utility Module
 *
 * Generates modern, consistent browser fingerprints:
 * - Realistically weighted OS platforms (Windows, macOS, Linux)
 * - Modern Chrome versions (128-133)
 * - Client Hints (Sec-Ch-Ua, Sec-Ch-Ua-Platform, Sec-Ch-Ua-Mobile)
 * - Platform-aligned WebGL Vendor & Renderer spoofing (NVIDIA/Apple/Intel)
 * - Prototype-compliant PluginArray & MimeTypeArray emulation (namedItem, item)
 * - Clean navigator.webdriver removal (no own-property telltales)
 * - window.chrome runtime, csi, loadTimes emulation
 * - Native Function toString cloaking (makeNative)
 * - Safe WebRTC IP leak filtering without destroying constructors
 * - In-page response header shield (anti-brd proxy inspection)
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

const WEBGL_PROFILES = {
  Win32: [
    {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)'
    },
    {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)'
    },
    {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)'
    }
  ],
  MacIntel: [
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, Apple M1 Pro, OpenGL 4.1)'
    },
    {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, Apple M2, OpenGL 4.1)'
    }
  ],
  'Linux x86_64': [
    {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)'
    }
  ]
};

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

  const webglList = WEBGL_PROFILES[p.platform] || WEBGL_PROFILES.Win32;
  const webgl = webglList[Math.floor(Math.random() * webglList.length)];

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
    viewport,
    webgl,
    canvasNoiseSeed: Math.floor(Math.random() * 1000000) + 1,
    audioNoiseSeed: Math.floor(Math.random() * 1000000) + 1
  };
}

const ANDROID_DEVICES = [
  {
    model: 'SM-S928B',
    marketingName: 'Samsung Galaxy S24 Ultra',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 12,
    screen: { width: 412, height: 915, availWidth: 412, availHeight: 915, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 3.5 },
    webgl: {
      vendor: 'Google Inc. (Qualcomm)',
      renderer: 'ANGLE (Qualcomm, Adreno (TM) 750, OpenGL ES 3.2)'
    }
  },
  {
    model: 'SM-S918B',
    marketingName: 'Samsung Galaxy S23 Ultra',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 384, height: 854, availWidth: 384, availHeight: 854, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 384, height: 854, deviceScaleFactor: 2.8125 },
    webgl: {
      vendor: 'Google Inc. (Qualcomm)',
      renderer: 'ANGLE (Qualcomm, Adreno (TM) 740, OpenGL ES 3.2)'
    }
  },
  {
    model: 'Pixel 8 Pro',
    marketingName: 'Google Pixel 8 Pro',
    androidVersion: 14,
    hardwareConcurrency: 9,
    deviceMemory: 12,
    screen: { width: 412, height: 915, availWidth: 412, availHeight: 915, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 3.5 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G715 Immortalis MC11, OpenGL ES 3.2)'
    }
  },
  {
    model: 'Pixel 8',
    marketingName: 'Google Pixel 8',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 412, height: 915, availWidth: 412, availHeight: 915, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G715, OpenGL ES 3.2)'
    }
  },
  {
    model: 'SM-A546B',
    marketingName: 'Samsung Galaxy A54 5G',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 412, height: 915, availWidth: 412, availHeight: 915, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G68 MP5, OpenGL ES 3.2)'
    }
  },
  {
    model: 'SM-S901B',
    marketingName: 'Samsung Galaxy S22',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 360, height: 780, availWidth: 360, availHeight: 780, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 360, height: 780, deviceScaleFactor: 3.0 },
    webgl: {
      vendor: 'Google Inc. (Qualcomm)',
      renderer: 'ANGLE (Qualcomm, Adreno (TM) 730, OpenGL ES 3.2)'
    }
  },
  {
    model: '2210132G',
    marketingName: 'Xiaomi 13 Pro',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 12,
    screen: { width: 393, height: 873, availWidth: 393, availHeight: 873, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 393, height: 873, deviceScaleFactor: 3.0 },
    webgl: {
      vendor: 'Google Inc. (Qualcomm)',
      renderer: 'ANGLE (Qualcomm, Adreno (TM) 740, OpenGL ES 3.2)'
    }
  },
  {
    model: 'CPH2449',
    marketingName: 'OnePlus 11',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 16,
    screen: { width: 412, height: 915, availWidth: 412, availHeight: 915, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 3.5 },
    webgl: {
      vendor: 'Google Inc. (Qualcomm)',
      renderer: 'ANGLE (Qualcomm, Adreno (TM) 740, OpenGL ES 3.2)'
    }
  },
  {
    model: 'SM-A155F',
    marketingName: 'Samsung Galaxy A15',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 6,
    screen: { width: 360, height: 780, availWidth: 360, availHeight: 780, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 360, height: 780, deviceScaleFactor: 3.0 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G57 MC2, OpenGL ES 3.2)'
    }
  },
  {
    model: 'SM-A146B',
    marketingName: 'Samsung Galaxy A14 5G',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 4,
    screen: { width: 360, height: 800, availWidth: 360, availHeight: 800, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 360, height: 800, deviceScaleFactor: 3.0 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G68 MP2, OpenGL ES 3.2)'
    }
  },
  {
    model: 'SM-A346B',
    marketingName: 'Samsung Galaxy A34 5G',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 412, height: 892, availWidth: 412, availHeight: 892, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 892, deviceScaleFactor: 2.625 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G68 MC4, OpenGL ES 3.2)'
    }
  },
  {
    model: 'SM-A245F',
    marketingName: 'Samsung Galaxy A24',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 6,
    screen: { width: 360, height: 780, availWidth: 360, availHeight: 780, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 360, height: 780, deviceScaleFactor: 3.0 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G57 MC2, OpenGL ES 3.2)'
    }
  },
  {
    model: 'SM-A536B',
    marketingName: 'Samsung Galaxy A53 5G',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 412, height: 915, availWidth: 412, availHeight: 915, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G68, OpenGL ES 3.2)'
    }
  },
  {
    model: 'SM-A256B',
    marketingName: 'Samsung Galaxy A25 5G',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 360, height: 780, availWidth: 360, availHeight: 780, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 360, height: 780, deviceScaleFactor: 3.0 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G68, OpenGL ES 3.2)'
    }
  },
  {
    model: '23021RAAEG',
    marketingName: 'Xiaomi Redmi Note 12',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 6,
    screen: { width: 393, height: 873, availWidth: 393, availHeight: 873, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 393, height: 873, deviceScaleFactor: 2.75 },
    webgl: {
      vendor: 'Google Inc. (Qualcomm)',
      renderer: 'ANGLE (Qualcomm, Adreno (TM) 610, OpenGL ES 3.2)'
    }
  },
  {
    model: '23129RAA4G',
    marketingName: 'Xiaomi Redmi Note 13',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 393, height: 873, availWidth: 393, availHeight: 873, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 393, height: 873, deviceScaleFactor: 2.75 },
    webgl: {
      vendor: 'Google Inc. (Qualcomm)',
      renderer: 'ANGLE (Qualcomm, Adreno (TM) 610, OpenGL ES 3.2)'
    }
  },
  {
    model: '2312DRA50G',
    marketingName: 'Xiaomi Redmi Note 13 Pro',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 412, height: 915, availWidth: 412, availHeight: 915, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 3.0 },
    webgl: {
      vendor: 'Google Inc. (Qualcomm)',
      renderer: 'ANGLE (Qualcomm, Adreno (TM) 710, OpenGL ES 3.2)'
    }
  },
  {
    model: '22101320G',
    marketingName: 'POCO X5 Pro 5G',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 393, height: 873, availWidth: 393, availHeight: 873, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 393, height: 873, deviceScaleFactor: 2.75 },
    webgl: {
      vendor: 'Google Inc. (Qualcomm)',
      renderer: 'ANGLE (Qualcomm, Adreno (TM) 642L, OpenGL ES 3.2)'
    }
  },
  {
    model: '2312FPCA6G',
    marketingName: 'POCO M6 Pro',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 393, height: 873, availWidth: 393, availHeight: 873, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 393, height: 873, deviceScaleFactor: 2.75 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G57 MC2, OpenGL ES 3.2)'
    }
  },
  {
    model: 'Pixel 7a',
    marketingName: 'Google Pixel 7a',
    androidVersion: 14,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 412, height: 915, availWidth: 412, availHeight: 915, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G710, OpenGL ES 3.2)'
    }
  },
  {
    model: 'Pixel 6a',
    marketingName: 'Google Pixel 6a',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 6,
    screen: { width: 412, height: 915, availWidth: 412, availHeight: 915, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G78, OpenGL ES 3.2)'
    }
  },
  {
    model: 'CPH2493',
    marketingName: 'OnePlus Nord CE 3 Lite',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 393, height: 873, availWidth: 393, availHeight: 873, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 393, height: 873, deviceScaleFactor: 2.75 },
    webgl: {
      vendor: 'Google Inc. (Qualcomm)',
      renderer: 'ANGLE (Qualcomm, Adreno (TM) 619, OpenGL ES 3.2)'
    }
  },
  {
    model: 'RMX3771',
    marketingName: 'Realme 11 Pro',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 360, height: 804, availWidth: 360, availHeight: 804, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 360, height: 804, deviceScaleFactor: 3.0 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G68 MC4, OpenGL ES 3.2)'
    }
  },
  {
    model: 'RMX3710',
    marketingName: 'Realme C55',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 6,
    screen: { width: 360, height: 800, availWidth: 360, availHeight: 800, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 360, height: 800, deviceScaleFactor: 3.0 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G52 MC2, OpenGL ES 3.2)'
    }
  },
  {
    model: 'moto g54 5G',
    marketingName: 'Motorola Moto G54',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 412, height: 915, availWidth: 412, availHeight: 915, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625 },
    webgl: {
      vendor: 'Google Inc. (Imagination Technologies)',
      renderer: 'ANGLE (Imagination Technologies, PowerVR B-Series BXM-8-256, OpenGL ES 3.2)'
    }
  },
  {
    model: 'moto g84 5G',
    marketingName: 'Motorola Moto G84',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 12,
    screen: { width: 412, height: 915, availWidth: 412, availHeight: 915, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 412, height: 915, deviceScaleFactor: 2.625 },
    webgl: {
      vendor: 'Google Inc. (Qualcomm)',
      renderer: 'ANGLE (Qualcomm, Adreno (TM) 619, OpenGL ES 3.2)'
    }
  },
  {
    model: 'V2249',
    marketingName: 'Vivo Y27',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 6,
    screen: { width: 360, height: 796, availWidth: 360, availHeight: 796, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 360, height: 796, deviceScaleFactor: 3.0 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G52 MC2, OpenGL ES 3.2)'
    }
  },
  {
    model: 'CPH2531',
    marketingName: 'OPPO Reno 10',
    androidVersion: 13,
    hardwareConcurrency: 8,
    deviceMemory: 8,
    screen: { width: 360, height: 804, availWidth: 360, availHeight: 804, colorDepth: 24, pixelDepth: 24 },
    viewport: { width: 360, height: 804, deviceScaleFactor: 3.0 },
    webgl: {
      vendor: 'Google Inc. (ARM)',
      renderer: 'ANGLE (ARM, Mali-G68 MC4, OpenGL ES 3.2)'
    }
  }
];

/**
 * Generate a randomized authentic Android Chrome Mobile User-Agent and viewport configuration
 * @returns {object}
 */
function getRandomAndroidUA() {
  const version = CHROME_VERSIONS[Math.floor(Math.random() * CHROME_VERSIONS.length)];
  const dev = ANDROID_DEVICES[Math.floor(Math.random() * ANDROID_DEVICES.length)];

  const userAgent = `Mozilla/5.0 (Linux; Android ${dev.androidVersion}; ${dev.model}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version.full} Mobile Safari/537.36`;
  const secChUa = `"Google Chrome";v="${version.major}", "Chromium";v="${version.major}", "Not_A Brand";v="24"`;

  return {
    userAgent,
    majorVersion: version.major,
    fullVersion: version.full,
    os: `Android ${dev.androidVersion}`,
    platform: 'Linux armv8l',
    secChUa,
    secChUaPlatform: '"Android"',
    secChUaMobile: '?1',
    secChUaPlatformVersion: `"${dev.androidVersion}.0.0"`,
    secChUaModel: `"${dev.model}"`,
    isMobile: true,
    hasTouch: true,
    maxTouchPoints: 5,
    deviceType: 'android',
    deviceModel: dev.model,
    deviceLabel: `Android (${dev.marketingName})`,
    androidVersion: dev.androidVersion,
    hardwareConcurrency: dev.hardwareConcurrency,
    deviceMemory: dev.deviceMemory,
    screen: dev.screen,
    viewport: dev.viewport,
    screenOrientation: { angle: 0, type: 'portraitPrimary' },
    webgl: dev.webgl,
    canvasNoiseSeed: Math.floor(Math.random() * 1000000) + 1,
    audioNoiseSeed: Math.floor(Math.random() * 1000000) + 1
  };
}

/**
 * Apply stealth patches (WebRTC leak protection, UA, platform, screen/viewport, webdriver override, WebGL, plugins) to a Puppeteer page
 * @param {object} page - Puppeteer Page instance
 * @param {object} [uaConfig] - Optional UA configuration (generated if omitted)
 * @param {object} [cdpSession] - Optional CDP session for device metric emulation
 * @returns {Promise<object>} The active UA configuration
 */
async function applyBrowserStealth(page, uaConfig = null, cdpSession = null) {
  const config = uaConfig || getRandomAndroidUA();

  if (!page) return config;

  // Set page user agent
  if (typeof page.setUserAgent === 'function') {
    try {
      await page.setUserAgent(config.userAgent);
    } catch (_) {}
  }

  // Set CDP Network UserAgent and Client Hints Metadata Override
  if (cdpSession && typeof cdpSession.send === 'function') {
    try {
      const uadBrands = [
        { brand: 'Google Chrome', version: String(config.majorVersion || 131) },
        { brand: 'Chromium', version: String(config.majorVersion || 131) },
        { brand: 'Not_A Brand', version: '24' }
      ];
      await cdpSession.send('Network.setUserAgentOverride', {
        userAgent: config.userAgent,
        platform: config.platform || (config.isMobile ? 'Linux armv8l' : 'Win32'),
        userAgentMetadata: {
          brands: uadBrands,
          fullVersion: config.fullVersion || `${config.majorVersion || 131}.0.0.0`,
          platform: config.isMobile ? 'Android' : (config.platform === 'MacIntel' ? 'macOS' : (config.platform && config.platform.includes('Linux') ? 'Linux' : 'Windows')),
          platformVersion: config.isMobile ? `${config.androidVersion || 14}.0.0` : '10.0.0',
          architecture: config.isMobile ? '' : 'x86',
          model: config.deviceModel || '',
          mobile: Boolean(config.isMobile),
          bitness: '64'
        }
      }).catch(() => {});
    } catch (_) {}
  }

  // Set page viewport dimensions
  if (typeof page.setViewport === 'function' && config.viewport) {
    try {
      await page.setViewport({
        width: config.viewport.width,
        height: config.viewport.height,
        deviceScaleFactor: config.viewport.deviceScaleFactor || (config.isMobile ? 3 : 1),
        isMobile: Boolean(config.isMobile),
        hasTouch: Boolean(config.hasTouch)
      });
    } catch (_) {}
  }

  // Set CDP Device Metrics if CDP session is provided
  if (cdpSession && typeof cdpSession.send === 'function' && config.viewport && config.screen) {
    try {
      await cdpSession.send('Emulation.setDeviceMetricsOverride', {
        width: config.viewport.width,
        height: config.viewport.height,
        deviceScaleFactor: config.viewport.deviceScaleFactor || (config.isMobile ? 3 : 1),
        mobile: Boolean(config.isMobile),
        screenWidth: config.screen.width,
        screenHeight: config.screen.height,
        screenOrientation: config.screenOrientation || {
          angle: 0,
          type: config.isMobile ? 'portraitPrimary' : 'landscapePrimary'
        }
      }).catch(() => {});

      if (config.hasTouch) {
        await cdpSession.send('Emulation.setTouchEmulationEnabled', {
          enabled: true,
          maxTouchPoints: config.maxTouchPoints || 5
        }).catch(() => {});
      }
    } catch (_) {}
  }

  // Inject stealth DOM modifications
  if (typeof page.evaluateOnNewDocument === 'function') {
    try {
      await page.evaluateOnNewDocument((cfg) => {
        try {
          // ── Helper: Cloak Functions to pass Function.prototype.toString inspection ──
          const origFnToString = Function.prototype.toString;
          const nativeFunctionsMap = new WeakMap();

          function makeNative(fn, name) {
            const funcName = name || fn.name || '';
            try {
              Object.defineProperty(fn, 'name', { value: funcName, configurable: true });
            } catch (_) {}
            nativeFunctionsMap.set(fn, `function ${funcName}() { [native code] }`);
            return fn;
          }

          try {
            Function.prototype.toString = function toString() {
              if (nativeFunctionsMap.has(this)) {
                return nativeFunctionsMap.get(this);
              }
              return origFnToString.call(this);
            };
            nativeFunctionsMap.set(Function.prototype.toString, 'function toString() { [native code] }');
          } catch (_) {}

          // ── 1. Clean WebDriver Patch (Prototype level, no own-property flag) ──
          try {
            if (Object.prototype.hasOwnProperty.call(navigator, 'webdriver')) {
              delete navigator.webdriver;
            }
            if (window.Navigator && window.Navigator.prototype) {
              Object.defineProperty(window.Navigator.prototype, 'webdriver', {
                get: makeNative(function webdriver() { return false; }, 'get webdriver'),
                configurable: true,
                enumerable: true
              });
            }
          } catch (_) {}

          // Remove known CDP / Automation DOM artifacts
          try {
            const cdpVars = [
              'cdc_adoQpoasnfa76pfcZLmcfl_Array',
              'cdc_adoQpoasnfa76pfcZLmcfl_Promise',
              'cdc_adoQpoasnfa76pfcZLmcfl_Symbol'
            ];
            for (const v of cdpVars) {
              delete window[v];
              delete document[v];
            }
          } catch (_) {}

          // ── 2. Platform & Mobile Alignment ──
          try {
            const platformStr = cfg.platform || (cfg.isMobile ? 'Linux armv8l' : 'Win32');
            const navProto = (window.Navigator && window.Navigator.prototype) || navigator;

            Object.defineProperty(navProto, 'platform', {
              get: makeNative(function platform() { return platformStr; }, 'get platform'),
              configurable: true
            });

            // AppVersion alignment with UserAgent
            if (cfg.userAgent) {
              const appVer = cfg.userAgent.replace(/^Mozilla\//, '');
              Object.defineProperty(navProto, 'appVersion', {
                get: makeNative(function appVersion() { return appVer; }, 'get appVersion'),
                configurable: true
              });
            }

            // Touch points & touch events (Authentic Android Mobile)
            const touchPts = cfg.maxTouchPoints !== undefined ? cfg.maxTouchPoints : (cfg.isMobile ? 5 : 0);
            Object.defineProperty(navProto, 'maxTouchPoints', {
              get: makeNative(function maxTouchPoints() { return touchPts; }, 'get maxTouchPoints'),
              configurable: true
            });

            if (cfg.hasTouch && !('ontouchstart' in window)) {
              window.ontouchstart = null;
            }

            // UserAgentData (Client Hints API mobile/platform alignment)
            if (window.navigator && window.navigator.userAgentData) {
              const isMob = Boolean(cfg.isMobile);
              const platName = isMob ? 'Android' : (cfg.platform === 'MacIntel' ? 'macOS' : (cfg.platform && cfg.platform.includes('Linux') ? 'Linux' : 'Windows'));

              Object.defineProperty(window.navigator.userAgentData, 'mobile', {
                get: makeNative(function mobile() { return isMob; }, 'get mobile'),
                configurable: true
              });

              Object.defineProperty(window.navigator.userAgentData, 'platform', {
                get: makeNative(function platform() { return platName; }, 'get platform'),
                configurable: true
              });

              const origGetValues = window.navigator.userAgentData.getHighEntropyValues;
              if (origGetValues) {
                window.navigator.userAgentData.getHighEntropyValues = makeNative(async function getHighEntropyValues(hints) {
                  const res = await origGetValues.call(this, hints);
                  if (isMob) {
                    res.mobile = true;
                    res.platform = 'Android';
                    if (hints && hints.includes('model') && cfg.deviceModel) res.model = cfg.deviceModel;
                    if (hints && hints.includes('platformVersion') && cfg.androidVersion) res.platformVersion = `${cfg.androidVersion}.0.0`;
                    if (hints && hints.includes('architecture')) res.architecture = '';
                    if (hints && hints.includes('bitness')) res.bitness = '64';
                  }
                  return res;
                }, 'getHighEntropyValues');
              }
            }
          } catch (_) {}

          // ── 3. Hardware Concurrency & Memory ──
          try {
            const hwConcurrency = cfg.hardwareConcurrency || 8;
            const devMemory = cfg.deviceMemory || 8;
            if (window.Navigator && window.Navigator.prototype) {
              Object.defineProperty(window.Navigator.prototype, 'hardwareConcurrency', {
                get: makeNative(function hardwareConcurrency() { return hwConcurrency; }, 'get hardwareConcurrency'),
                configurable: true
              });
              Object.defineProperty(window.Navigator.prototype, 'deviceMemory', {
                get: makeNative(function deviceMemory() { return devMemory; }, 'get deviceMemory'),
                configurable: true
              });
            } else {
              Object.defineProperty(navigator, 'hardwareConcurrency', {
                get: makeNative(function hardwareConcurrency() { return hwConcurrency; }, 'get hardwareConcurrency'),
                configurable: true
              });
              Object.defineProperty(navigator, 'deviceMemory', {
                get: makeNative(function deviceMemory() { return devMemory; }, 'get deviceMemory'),
                configurable: true
              });
            }
          } catch (_) {}

          // ── 4. Screen Resolution & Viewport Metrics ──
          if (cfg.screen && cfg.viewport) {
            const sc = cfg.screen;
            const vp = cfg.viewport;
            try {
              Object.defineProperty(window.screen, 'width', { get: makeNative(() => sc.width, 'get width'), configurable: true });
              Object.defineProperty(window.screen, 'height', { get: makeNative(() => sc.height, 'get height'), configurable: true });
              Object.defineProperty(window.screen, 'availWidth', { get: makeNative(() => sc.availWidth, 'get availWidth'), configurable: true });
              Object.defineProperty(window.screen, 'availHeight', { get: makeNative(() => sc.availHeight, 'get availHeight'), configurable: true });
              Object.defineProperty(window.screen, 'colorDepth', { get: makeNative(() => sc.colorDepth || 24, 'get colorDepth'), configurable: true });
              Object.defineProperty(window.screen, 'pixelDepth', { get: makeNative(() => sc.pixelDepth || 24, 'get pixelDepth'), configurable: true });

              Object.defineProperty(window, 'devicePixelRatio', { get: makeNative(() => vp.deviceScaleFactor || 1, 'get devicePixelRatio'), configurable: true });
              Object.defineProperty(window, 'innerWidth', { get: makeNative(() => vp.width, 'get innerWidth'), configurable: true });
              Object.defineProperty(window, 'innerHeight', { get: makeNative(() => vp.height, 'get innerHeight'), configurable: true });
              Object.defineProperty(window, 'outerWidth', { get: makeNative(() => sc.width, 'get outerWidth'), configurable: true });
              Object.defineProperty(window, 'outerHeight', { get: makeNative(() => sc.availHeight, 'get outerHeight'), configurable: true });
            } catch (_) {}
          }

          // ── 5. Genuine PluginArray & MimeTypeArray Emulation (with namedItem, item, refresh) ──
          try {
            const rawPlugins = [
              {
                name: 'PDF Viewer',
                filename: 'internal-pdf-viewer',
                description: 'Portable Document Format',
                mimeTypes: [{ type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' }]
              },
              {
                name: 'Chrome PDF Viewer',
                filename: 'internal-pdf-viewer',
                description: 'Portable Document Format',
                mimeTypes: [{ type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' }]
              },
              {
                name: 'Chromium PDF Viewer',
                filename: 'internal-pdf-viewer',
                description: 'Portable Document Format',
                mimeTypes: [{ type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' }]
              },
              {
                name: 'Microsoft Edge PDF Viewer',
                filename: 'internal-pdf-viewer',
                description: 'Portable Document Format',
                mimeTypes: [{ type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' }]
              },
              {
                name: 'WebKit built-in PDF',
                filename: 'internal-pdf-viewer',
                description: 'Portable Document Format',
                mimeTypes: [{ type: 'application/pdf', suffixes: 'pdf', description: 'Portable Document Format' }]
              }
            ];

            function createFakePlugins() {
              const mimeMap = {};
              const pluginInstances = [];

              function FakePlugin(data) {
                this.name = data.name;
                this.filename = data.filename;
                this.description = data.description;
                this.length = data.mimeTypes.length;
                data.mimeTypes.forEach((m, idx) => {
                  const mimeObj = {
                    type: m.type,
                    suffixes: m.suffixes,
                    description: m.description,
                    enabledPlugin: this
                  };
                  this[idx] = mimeObj;
                  this[m.type] = mimeObj;
                  mimeMap[m.type] = mimeObj;
                });
              }
              FakePlugin.prototype.item = makeNative(function (index) { return this[index] || null; }, 'item');
              FakePlugin.prototype.namedItem = makeNative(function (name) { return this[name] || null; }, 'namedItem');

              function FakePluginArray() {
                this.length = 0;
              }
              FakePluginArray.prototype.item = makeNative(function (index) { return this[index] || null; }, 'item');
              FakePluginArray.prototype.namedItem = makeNative(function (name) { return this[name] || null; }, 'namedItem');
              FakePluginArray.prototype.refresh = makeNative(function () {}, 'refresh');

              const pluginArray = new FakePluginArray();
              rawPlugins.forEach((p, idx) => {
                const inst = new FakePlugin(p);
                pluginInstances.push(inst);
                pluginArray[idx] = inst;
                pluginArray[p.name] = inst;
              });
              pluginArray.length = rawPlugins.length;

              // Symbol.toStringTag
              try {
                Object.defineProperty(pluginArray, Symbol.toStringTag, { value: 'PluginArray', configurable: true });
              } catch (_) {}

              return pluginArray;
            }

            const fakePlugins = createFakePlugins();
            if (!navigator.plugins || navigator.plugins.length === 0 || !navigator.plugins.namedItem) {
              Object.defineProperty(navigator, 'plugins', {
                get: makeNative(function plugins() { return fakePlugins; }, 'get plugins'),
                configurable: true
              });
            }
          } catch (_) {}

          // ── 6. window.chrome API Emulation (runtime, csi, loadTimes, app) ──
          try {
            if (!window.chrome) {
              window.chrome = {};
            }
            if (!window.chrome.runtime) {
              window.chrome.runtime = {
                id: undefined,
                connect: makeNative(function connect() {}, 'connect'),
                sendMessage: makeNative(function sendMessage() {}, 'sendMessage'),
                OnInstalledReason: { CHROME_UPDATE: 'chrome_update', INSTALL: 'install', SHARED_MODULE_UPDATE: 'shared_module_update', UPDATE: 'update' },
                OnRestartRequiredReason: { APP_UPDATE: 'app_update', OS_UPDATE: 'os_update', PERIODIC: 'periodic' },
                PlatformArch: { ARM: 'arm', ARM64: 'arm64', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
                PlatformNaclArch: { ARM: 'arm', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
                PlatformOs: { ANDROID: 'android', CROS: 'cros', LINUX: 'linux', MAC: 'mac', OPENBSD: 'openbsd', WIN: 'win' },
                RequestUpdateCheckStatus: { NO_UPDATE: 'no_update', THROTTLED: 'throttled', UPDATE_AVAILABLE: 'update_available' }
              };
            }
            if (!window.chrome.csi) {
              window.chrome.csi = makeNative(function csi() {
                return { startE: Date.now(), onloadT: Date.now(), pageT: 1200, tran: 15 };
              }, 'csi');
            }
            if (!window.chrome.loadTimes) {
              window.chrome.loadTimes = makeNative(function loadTimes() {
                const nowSec = Date.now() / 1000;
                return {
                  commitLoadTime: nowSec,
                  connectionInfo: 'http/1.1',
                  finishDocumentLoadTime: nowSec,
                  finishLoadTime: nowSec,
                  firstPaintAfterLoadTime: 0,
                  firstPaintTime: nowSec,
                  navigationType: 'Other',
                  npnNegotiatedProtocol: 'unknown',
                  requestTime: nowSec - 0.5,
                  startLoadTime: nowSec - 0.5,
                  wasAlternateProtocolAvailable: false,
                  wasFetchedViaSpdy: false,
                  wasNpnNegotiated: false
                };
              }, 'loadTimes');
            }
            if (!window.chrome.app) {
              window.chrome.app = {
                isInstalled: false,
                InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
                RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
                getDetails: makeNative(function getDetails() { return null; }, 'getDetails'),
                getIsInstalled: makeNative(function getIsInstalled() { return false; }, 'getIsInstalled'),
                installState: makeNative(function installState(cb) { if (cb) cb('not_installed'); }, 'installState'),
                runningState: makeNative(function runningState() { return 'cannot_run'; }, 'runningState')
              };
            }
          } catch (_) {}

          // ── 7. Platform-Matched WebGL Vendor & Renderer Spoofing (Anti-llvmpipe / Mesa Leak) ──
          try {
            const glVendor = cfg.webgl?.vendor || 'Google Inc. (NVIDIA)';
            const glRenderer = cfg.webgl?.renderer || 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)';

            function patchWebGL(targetProto) {
              if (!targetProto || !targetProto.getParameter) return;
              const origGetParam = targetProto.getParameter;
              targetProto.getParameter = makeNative(function getParameter(parameter) {
                // UNMASKED_VENDOR_WEBGL = 0x9245
                if (parameter === 0x9245) return glVendor;
                // UNMASKED_RENDERER_WEBGL = 0x9246
                if (parameter === 0x9246) return glRenderer;
                // VENDOR = 0x1F00
                if (parameter === 0x1F00) return 'WebKit';
                // RENDERER = 0x1F01
                if (parameter === 0x1F01) return 'WebKit WebGL';
                return origGetParam.call(this, parameter);
              }, 'getParameter');

              // Ensure getExtension('WEBGL_debug_renderer_info') is supported
              const origGetExtension = targetProto.getExtension;
              if (origGetExtension) {
                targetProto.getExtension = makeNative(function getExtension(name) {
                  if (name === 'WEBGL_debug_renderer_info') {
                    return {
                      UNMASKED_VENDOR_WEBGL: 0x9245,
                      UNMASKED_RENDERER_WEBGL: 0x9246
                    };
                  }
                  return origGetExtension.call(this, name);
                }, 'getExtension');
              }
            }

            if (window.WebGLRenderingContext) patchWebGL(window.WebGLRenderingContext.prototype);
            if (window.WebGL2RenderingContext) patchWebGL(window.WebGL2RenderingContext.prototype);
          } catch (_) {}

          // ── 8. Safe WebRTC Protection (Preserve API without private LAN IP leak) ──
          try {
            if (window.RTCPeerConnection && window.RTCPeerConnection.prototype) {
              const origCreateDataChannel = window.RTCPeerConnection.prototype.createDataChannel;
              if (origCreateDataChannel) {
                window.RTCPeerConnection.prototype.createDataChannel = makeNative(function createDataChannel() {
                  return origCreateDataChannel.apply(this, arguments);
                }, 'createDataChannel');
              }

              // Intercept onicecandidate to strip local LAN candidates (192.168.x.x, 10.x.x.x)
              const origAddEventListener = window.RTCPeerConnection.prototype.addEventListener;
              if (origAddEventListener) {
                window.RTCPeerConnection.prototype.addEventListener = makeNative(function (type, listener, options) {
                  if (type === 'icecandidate' && typeof listener === 'function') {
                    const wrapped = function (event) {
                      if (event && event.candidate && event.candidate.candidate) {
                        const cand = event.candidate.candidate;
                        // Filter out RFC 1918 private IPs
                        if (/192\.168\.|10\.\d+\.|172\.(1[6-9]|2\d|3[01])\./.test(cand)) {
                          return;
                        }
                      }
                      return listener.call(this, event);
                    };
                    return origAddEventListener.call(this, type, wrapped, options);
                  }
                  return origAddEventListener.call(this, type, listener, options);
                }, 'addEventListener');
              }
            }
          } catch (_) {}

          // ── 9. Permissions & Notifications Alignment ──
          try {
            if (navigator.permissions && navigator.permissions.query) {
              const origPermQuery = navigator.permissions.query;
              navigator.permissions.query = makeNative(function query(parameters) {
                if (parameters && parameters.name === 'notifications') {
                  const state = (window.Notification && window.Notification.permission === 'granted')
                    ? 'granted'
                    : (window.Notification && window.Notification.permission === 'denied' ? 'denied' : 'prompt');
                  return Promise.resolve({ state, onchange: null });
                }
                return origPermQuery.call(this, parameters);
              }, 'query');
            }
          } catch (_) {}

          // ── 10. Response Header Shield (Strip proxy headers from fetch and XHR) ──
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

            window.Headers.prototype.get = makeNative(function (name) {
              if (isBrdHeader(name)) return null;
              return origGet.call(this, name);
            }, 'get');

            window.Headers.prototype.has = makeNative(function (name) {
              if (isBrdHeader(name)) return false;
              return origHas.call(this, name);
            }, 'has');

            window.Headers.prototype.forEach = makeNative(function (cb, thisArg) {
              return origForEach.call(this, (val, key, parent) => {
                if (!isBrdHeader(key)) {
                  cb.call(thisArg, val, key, parent);
                }
              });
            }, 'forEach');

            window.Headers.prototype.entries = makeNative(function* () {
              for (const [k, v] of origEntries.call(this)) {
                if (!isBrdHeader(k)) yield [k, v];
              }
            }, 'entries');

            window.Headers.prototype.keys = makeNative(function* () {
              for (const k of origKeys.call(this)) {
                if (!isBrdHeader(k)) yield k;
              }
            }, 'keys');

            window.Headers.prototype.values = makeNative(function* () {
              for (const [k, v] of origEntries.call(this)) {
                if (!isBrdHeader(k)) yield v;
              }
            }, 'values');

            window.Headers.prototype[Symbol.iterator] = window.Headers.prototype.entries;
          }

          if (window.XMLHttpRequest && window.XMLHttpRequest.prototype) {
            const origGetRespHeader = window.XMLHttpRequest.prototype.getResponseHeader;
            const origGetAllRespHeaders = window.XMLHttpRequest.prototype.getAllResponseHeaders;

            window.XMLHttpRequest.prototype.getResponseHeader = makeNative(function (name) {
              if (isBrdHeader(name)) return null;
              return origGetRespHeader.call(this, name);
            }, 'getResponseHeader');

            window.XMLHttpRequest.prototype.getAllResponseHeaders = makeNative(function () {
              const raw = origGetAllRespHeaders.call(this);
              if (!raw || typeof raw !== 'string') return '';
              return raw
                .split(/\r?\n/)
                .filter(line => !isBrdHeader(line.split(':')[0]))
                .join('\r\n');
            }, 'getAllResponseHeaders');
          }

          // ── 11. Deep Canvas Micro-Noise Injection (Anti-Canvas Fingerprinting) ──
          try {
            const canvasSeed = cfg.canvasNoiseSeed || 12345;
            const noiseShift = (canvasSeed % 2 === 0) ? 1 : -1;

            if (window.CanvasRenderingContext2D && window.CanvasRenderingContext2D.prototype) {
              const origGetImageData = window.CanvasRenderingContext2D.prototype.getImageData;
              window.CanvasRenderingContext2D.prototype.getImageData = makeNative(function getImageData(sx, sy, sw, sh) {
                const imgData = origGetImageData.apply(this, arguments);
                if (imgData && imgData.data && imgData.data.length >= 4) {
                  // Apply subtle, non-destructive 1-bit shift to lowest order color channel
                  imgData.data[0] = Math.max(0, Math.min(255, imgData.data[0] + noiseShift));
                  if (imgData.data.length >= 8) {
                    imgData.data[4] = Math.max(0, Math.min(255, imgData.data[4] - noiseShift));
                  }
                }
                return imgData;
              }, 'getImageData');
            }

            if (window.HTMLCanvasElement && window.HTMLCanvasElement.prototype) {
              const origToDataURL = window.HTMLCanvasElement.prototype.toDataURL;
              window.HTMLCanvasElement.prototype.toDataURL = makeNative(function toDataURL() {
                try {
                  const ctx = this.getContext('2d');
                  if (ctx && this.width > 0 && this.height > 0) {
                    const sample = ctx.getImageData(0, 0, 1, 1);
                    sample.data[0] = Math.max(0, Math.min(255, sample.data[0] + noiseShift));
                    ctx.putImageData(sample, 0, 0);
                  }
                } catch (_) {}
                return origToDataURL.apply(this, arguments);
              }, 'toDataURL');

              const origToBlob = window.HTMLCanvasElement.prototype.toBlob;
              window.HTMLCanvasElement.prototype.toBlob = makeNative(function toBlob(cb) {
                try {
                  const ctx = this.getContext('2d');
                  if (ctx && this.width > 0 && this.height > 0) {
                    const sample = ctx.getImageData(0, 0, 1, 1);
                    sample.data[0] = Math.max(0, Math.min(255, sample.data[0] + noiseShift));
                    ctx.putImageData(sample, 0, 0);
                  }
                } catch (_) {}
                return origToBlob.apply(this, arguments);
              }, 'toBlob');
            }
          } catch (_) {}

          // ── 12. AudioContext & Oscillator Micro-Noise (Anti-Audio Fingerprinting) ──
          try {
            const audioSeed = cfg.audioNoiseSeed || 67890;
            const audioFloatNoise = ((audioSeed % 10) + 1) * 1e-7;

            if (window.AudioBuffer && window.AudioBuffer.prototype) {
              const origGetChannelData = window.AudioBuffer.prototype.getChannelData;
              window.AudioBuffer.prototype.getChannelData = makeNative(function getChannelData(channel) {
                const channelData = origGetChannelData.apply(this, arguments);
                if (channelData && channelData.length > 0) {
                  channelData[0] += audioFloatNoise;
                  if (channelData.length > 8) {
                    channelData[8] -= audioFloatNoise;
                  }
                }
                return channelData;
              }, 'getChannelData');
            }

            if (window.AnalyserNode && window.AnalyserNode.prototype) {
              const origGetFloatFreq = window.AnalyserNode.prototype.getFloatFrequencyData;
              window.AnalyserNode.prototype.getFloatFrequencyData = makeNative(function getFloatFrequencyData(arr) {
                origGetFloatFreq.apply(this, arguments);
                if (arr && arr.length > 0) {
                  arr[0] += ((audioSeed % 5) + 1) * 1e-4;
                }
              }, 'getFloatFrequencyData');
            }
          } catch (_) {}

          // ── 13. NetworkInformation API Emulation (navigator.connection) ──
          try {
            const navProto = (window.Navigator && window.Navigator.prototype) || navigator;
            if (!('connection' in navProto) && !('connection' in navigator)) {
              const connectionObj = {
                downlink: 10,
                effectiveType: '4g',
                rtt: 50,
                saveData: false,
                onchange: null,
                addEventListener: makeNative(function addEventListener() {}, 'addEventListener'),
                removeEventListener: makeNative(function removeEventListener() {}, 'removeEventListener'),
                dispatchEvent: makeNative(function dispatchEvent() { return true; }, 'dispatchEvent')
              };
              Object.defineProperty(navProto, 'connection', {
                get: makeNative(function connection() { return connectionObj; }, 'get connection'),
                configurable: true,
                enumerable: true
              });
            }
          } catch (_) {}
        } catch (_) {}
      }, config);
    } catch (_) {}
  }

  return config;
}

module.exports = {
  CHROME_VERSIONS,
  PLATFORMS,
  WEBGL_PROFILES,
  SCREEN_RESOLUTIONS,
  ANDROID_DEVICES,
  getRandomScreenResolution,
  getRandomChromeUA,
  getRandomAndroidUA,
  applyBrowserStealth
};
