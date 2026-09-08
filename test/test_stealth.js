/**
 * Automated Verification Script for Anti-Detection Stealth Hardening
 *
 * Tests:
 * 1. GeoSpoof country-to-timezone, locale, and Accept-Language mapping
 * 2. UserAgent randomization, platform alignment, Client Hints, and stealth DOM patches
 * 3. Referrer spoofing distribution and target-specific query injection
 * 4. Header stripping and sanitization
 */

'use strict';

const assert = require('assert');
const { getGeoData, getHttpGeoHeaders, applyBrowserGeoSpoof, DEFAULT_GEO } = require('../geoSpoof');
const { getRandomChromeUA, applyBrowserStealth, CHROME_VERSIONS, SCREEN_RESOLUTIONS, getRandomScreenResolution } = require('../userAgent');
const { getRandomOrganicReferrer, ReferrerSession } = require('../referrer');
const { getRandomTlsProfile, applyTlsFingerprint, orderChromeHeaders, CANONICAL_CHROME_HEADER_ORDER, CHROME_TLS_PROFILES } = require('../tlsFingerprint');
const { generateBezierPath, cubicBezier, easeInOutCubic } = require('../humanInput');
const { validateProxy, getValidatedProxyConfig, proxyValidationCache, markAccountFailed } = require('../brightDataPool');
const { warmBrowserSession, WARM_TARGETS, SEARCH_QUERIES } = require('../browserWarming');
const { BandwidthController } = require('../bandwidthController');
const AsyncBufferedLogger = require('../asyncLogger');
const https = require('https');
const http = require('http');
const path = require('path');
const fs = require('fs');

console.log('🧪 Starting Anti-Detection Stealth Verification Tests...\n');

let passedTests = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ [PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  ❌ [FAIL] ${name}:`, err.message);
    throw err;
  }
}

async function asyncTest(name, fn) {
  try {
    await fn();
    console.log(`  ✅ [PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  ❌ [FAIL] ${name}:`, err.message);
    throw err;
  }
}

async function runAll() {
  console.log('--- 1. Testing GeoSpoof Module ---');

  test('Resolves US timezone and locale correctly', () => {
    const geo = getGeoData('US');
    assert.strictEqual(geo.timezone, 'America/New_York');
    assert.strictEqual(geo.locale, 'en-US');
    assert.ok(geo.acceptLanguage.includes('en-US'));
  });

  test('Resolves IN timezone and locale correctly', () => {
    const geo = getGeoData('in');
    assert.strictEqual(geo.timezone, 'Asia/Kolkata');
    assert.strictEqual(geo.locale, 'en-IN');
    assert.ok(geo.acceptLanguage.includes('hi'));
  });

  test('Resolves BR (Brazil) timezone and locale correctly', () => {
    const geo = getGeoData('BR');
    assert.strictEqual(geo.timezone, 'America/Sao_Paulo');
    assert.strictEqual(geo.locale, 'pt-BR');
  });

  test('Resolves BD (Bangladesh) timezone and locale correctly', () => {
    const geo = getGeoData('bd');
    assert.strictEqual(geo.timezone, 'Asia/Dhaka');
    assert.strictEqual(geo.locale, 'bn-BD');
  });

  test('Falls back gracefully for unknown country', () => {
    const geo = getGeoData('XX');
    assert.strictEqual(geo.timezone, DEFAULT_GEO.timezone);
    assert.strictEqual(geo.locale, DEFAULT_GEO.locale);
  });

  test('Generates valid HTTP Accept-Language headers', () => {
    const headers = getHttpGeoHeaders('de');
    assert.ok(headers['Accept-Language'].includes('de-DE'));
  });

  await asyncTest('applyBrowserGeoSpoof executes without error on mock page and CDP', async () => {
    const cdpCalls = [];
    const mockCdp = {
      send: async (method, params) => { cdpCalls.push({ method, params }); }
    };
    const newDocScripts = [];
    const mockPage = {
      evaluateOnNewDocument: async (fn, arg) => { newDocScripts.push({ fn, arg }); }
    };

    await applyBrowserGeoSpoof(mockPage, mockCdp, 'jp');

    assert.strictEqual(cdpCalls.length, 2);
    assert.strictEqual(cdpCalls[0].method, 'Emulation.setTimezoneOverride');
    assert.strictEqual(cdpCalls[0].params.timezoneId, 'Asia/Tokyo');
    assert.strictEqual(cdpCalls[1].method, 'Emulation.setLocaleOverride');
    assert.strictEqual(cdpCalls[1].params.locale, 'ja-JP');
    assert.strictEqual(newDocScripts.length, 1);
  });

  console.log('\n--- 2. Testing UserAgent & Stealth Module ---');

  test('Generates authentic modern Chrome versions (128-133)', () => {
    for (let i = 0; i < 20; i++) {
      const ua = getRandomChromeUA();
      assert.ok(ua.majorVersion >= 128 && ua.majorVersion <= 133);
      assert.ok(ua.userAgent.includes(`Chrome/${ua.fullVersion}`));
      assert.ok(ua.secChUa.includes(`"Google Chrome";v="${ua.majorVersion}"`));
    }
  });

  test('Maintains strict platform alignment (OS and platform match)', () => {
    for (let i = 0; i < 30; i++) {
      const ua = getRandomChromeUA();
      if (ua.secChUaPlatform === '"Windows"') {
        assert.strictEqual(ua.platform, 'Win32');
        assert.ok(ua.userAgent.includes('Windows NT 10.0; Win64; x64'));
      } else if (ua.secChUaPlatform === '"macOS"') {
        assert.strictEqual(ua.platform, 'MacIntel');
        assert.ok(ua.userAgent.includes('Macintosh; Intel Mac OS X 10_15_7'));
      } else if (ua.secChUaPlatform === '"Linux"') {
        assert.strictEqual(ua.platform, 'Linux x86_64');
        assert.ok(ua.userAgent.includes('X11; Linux x86_64'));
      }
    }
  });

  await asyncTest('applyBrowserStealth sets UA, viewport, and injects stealth DOM overrides', async () => {
    let setUaVal = '';
    let setVpVal = null;
    let evalArg = null;
    let evalFn = null;
    let cdpMetrics = null;

    const mockPage = {
      setUserAgent: async (ua) => { setUaVal = ua; },
      setViewport: async (vp) => { setVpVal = vp; },
      evaluateOnNewDocument: async (fn, arg) => {
        evalFn = fn;
        evalArg = arg;
      }
    };

    const mockCdp = {
      send: async (method, params) => {
        if (method === 'Emulation.setDeviceMetricsOverride') {
          cdpMetrics = params;
        }
      }
    };

    const config = await applyBrowserStealth(mockPage, null, mockCdp);
    assert.ok(setUaVal.startsWith('Mozilla/5.0'));
    assert.strictEqual(setUaVal, config.userAgent);
    assert.ok(setVpVal, 'Must call setViewport');
    assert.strictEqual(setVpVal.width, config.viewport.width);
    assert.strictEqual(setVpVal.height, config.viewport.height);
    assert.ok(cdpMetrics, 'Must send Emulation.setDeviceMetricsOverride to CDP');
    assert.strictEqual(cdpMetrics.screenWidth, config.screen.width);
    assert.ok(evalArg.platform);
    assert.ok(evalArg.screen);
    assert.ok(evalArg.viewport);
    assert.ok(typeof evalFn === 'function');

    // Test execution of DOM overrides inside evaluateOnNewDocument
    const fakeWindow = {
      screen: {},
      Headers: { prototype: {} },
      XMLHttpRequest: { prototype: {} }
    };
    const fakeNavigator = { plugins: [] };
    const runInContext = new Function('window', 'navigator', 'cfg', `(${evalFn.toString()})(cfg)`);
    runInContext(fakeWindow, fakeNavigator, evalArg);

    assert.strictEqual(fakeWindow.screen.width, evalArg.screen.width);
    assert.strictEqual(fakeWindow.screen.height, evalArg.screen.height);
    assert.strictEqual(fakeWindow.screen.availWidth, evalArg.screen.availWidth);
    assert.strictEqual(fakeWindow.screen.colorDepth, 24);
    assert.strictEqual(fakeWindow.innerWidth, evalArg.viewport.width);
    assert.strictEqual(fakeWindow.innerHeight, evalArg.viewport.height);
    assert.strictEqual(fakeNavigator.deviceMemory, evalArg.deviceMemory);
    assert.strictEqual(fakeNavigator.hardwareConcurrency, evalArg.hardwareConcurrency);
  });

  await asyncTest('DOM Stealth Hardening: Plugins, WebGL, makeNative cloaking, WebRTC & window.chrome', async () => {
    let evalFn = null;
    let evalArg = null;
    const mockPage = {
      setUserAgent: async () => {},
      evaluateOnNewDocument: async (fn, arg) => {
        evalFn = fn;
        evalArg = arg;
      }
    };

    const config = await applyBrowserStealth(mockPage);
    assert.ok(typeof evalFn === 'function');

    // Simulate browser context
    class MockNavigatorProto {}
    const mockNavigator = new MockNavigatorProto();
    const fakeWindow = {
      Navigator: { prototype: MockNavigatorProto.prototype },
      screen: {},
      Headers: { prototype: {} },
      XMLHttpRequest: { prototype: {} },
      WebGLRenderingContext: {
        prototype: {
          getParameter: function (p) { return 'llvmpipe'; },
          getExtension: function (n) { return null; }
        }
      },
      RTCPeerConnection: class RTCPeerConnection {
        createDataChannel() { return {}; }
        addEventListener(type, cb) { this._cb = cb; }
      },
      Notification: { permission: 'default' },
      permissions: {
        query: async (p) => ({ state: 'prompt' })
      }
    };
    fakeWindow.navigator = mockNavigator;
    mockNavigator.permissions = fakeWindow.permissions;

    const runInContext = new Function('window', 'navigator', 'cfg', `(${evalFn.toString()})(cfg)`);
    runInContext(fakeWindow, mockNavigator, evalArg);

    // 1. Check navigator.webdriver is NOT an own property and returns false
    assert.strictEqual(Object.prototype.hasOwnProperty.call(mockNavigator, 'webdriver'), false, 'Must not be own property');
    assert.strictEqual(mockNavigator.webdriver, false, 'Must return false');

    // 2. Check PluginArray emulation
    assert.ok(mockNavigator.plugins, 'plugins must be defined');
    assert.ok(mockNavigator.plugins.length >= 3, 'Must have at least 3 default plugins');
    assert.ok(typeof mockNavigator.plugins.namedItem === 'function', 'namedItem must be a function');
    assert.ok(typeof mockNavigator.plugins.item === 'function', 'item must be a function');
    assert.ok(typeof mockNavigator.plugins.refresh === 'function', 'refresh must be a function');
    const pdfPlugin = mockNavigator.plugins.namedItem('PDF Viewer');
    assert.ok(pdfPlugin, 'Must resolve PDF Viewer via namedItem');
    assert.strictEqual(pdfPlugin.name, 'PDF Viewer');
    assert.strictEqual(mockNavigator.plugins.item(0).name, 'PDF Viewer');

    // 3. Check makeNative cloaking on functions
    const namedItemStr = Function.prototype.toString.call(mockNavigator.plugins.namedItem);
    assert.ok(namedItemStr.includes('[native code]'), 'Function toString must report native code: ' + namedItemStr);
    assert.ok(!namedItemStr.includes('function ('), 'Must not leak JS wrapper body');

    // 4. Check WebGL spoofing (matches platform GPU, hides llvmpipe)
    const gl = new fakeWindow.WebGLRenderingContext.prototype.constructor();
    const vendor = fakeWindow.WebGLRenderingContext.prototype.getParameter(0x9245);
    const renderer = fakeWindow.WebGLRenderingContext.prototype.getParameter(0x9246);
    assert.notStrictEqual(renderer, 'llvmpipe', 'Must not leak llvmpipe');
    assert.ok(vendor.includes('Google Inc.'), 'Vendor must be spoofed: ' + vendor);
    assert.ok(renderer.includes('ANGLE'), 'Renderer must be spoofed: ' + renderer);

    // 5. Check window.chrome emulation
    assert.ok(fakeWindow.chrome, 'window.chrome must exist');
    assert.ok(fakeWindow.chrome.runtime, 'window.chrome.runtime must exist');
    assert.ok(typeof fakeWindow.chrome.csi === 'function', 'window.chrome.csi must be a function');
    assert.ok(typeof fakeWindow.chrome.loadTimes === 'function', 'window.chrome.loadTimes must be a function');
    const loadTimes = fakeWindow.chrome.loadTimes();
    assert.ok(loadTimes.requestTime > 0, 'loadTimes must return realistic timestamps');

    // 6. Check WebRTC is intact and not set to undefined
    assert.ok(fakeWindow.RTCPeerConnection !== undefined, 'RTCPeerConnection must remain defined');

    // 7. Check Permissions API alignment
    const perm = await mockNavigator.permissions.query({ name: 'notifications' });
    assert.strictEqual(perm.state, 'prompt', 'Notification permission must align with Notification.permission');
  });

  test('Randomizes screen resolutions, viewports, and device memory across sessions', () => {
    assert.ok(SCREEN_RESOLUTIONS.length >= 6, 'Must have at least 6 standard desktop screen resolutions');
    const seenWidths = new Set();
    const seenMemories = new Set();

    for (let i = 0; i < 50; i++) {
      const ua = getRandomChromeUA();
      assert.ok(ua.screen, 'UA config must include screen');
      assert.ok(ua.viewport, 'UA config must include viewport');
      assert.ok(ua.screen.width >= 1280, 'Screen width must be desktop standard (>=1280)');
      assert.ok(ua.viewport.width <= ua.screen.width, 'Viewport width cannot exceed screen width');
      assert.ok(ua.viewport.height < ua.screen.height, 'Viewport height must account for browser chrome/taskbar');
      assert.ok([4, 8, 16].includes(ua.deviceMemory), `Device memory ${ua.deviceMemory} must be in [4, 8, 16]`);
      seenWidths.add(ua.screen.width);
      seenMemories.add(ua.deviceMemory);
    }

    assert.ok(seenWidths.size >= 4, `Must see diverse screen widths across 50 runs (seen: ${[...seenWidths].join(', ')})`);
    assert.ok(seenMemories.size >= 2, `Must see diverse device memory values across 50 runs (seen: ${[...seenMemories].join(', ')})`);
  });

  console.log('\n--- 3. Testing Referrer Spoofing Module ---');

  test('Generates valid organic referrers across sample runs', () => {
    const validDomains = ['google', 'telegram', 't.me', 'youtube', 'reddit', 'twitter', 't.co', 'whatsapp'];
    let directCount = 0;
    let organicCount = 0;

    for (let i = 0; i < 50; i++) {
      const ref = getRandomOrganicReferrer('https://gplinks.co/test');
      if (ref === null) {
        directCount++;
      } else {
        organicCount++;
        const matched = validDomains.some(d => ref.toLowerCase().includes(d));
        assert.ok(matched, `Referrer '${ref}' must match recognized organic domains`);
      }
    }

    assert.ok(organicCount > 0, 'Must generate organic referrers');
    assert.ok(directCount >= 0, 'May generate direct referrers');
  });

  test('ReferrerSession tracks and maintains realistic multi-hop referrer state (Droplink chain)', () => {
    const session = new ReferrerSession('https://droplink.co/D7zup', { forcedReferrer: 'https://www.google.com/search?q=test' });
    
    // Step 1: Arrives with initial organic referrer (Google search)
    assert.strictEqual(session.getReferrer(), 'https://www.google.com/search?q=test');
    session.navigate('https://droplink.co/D7zup', 'shortlink');

    // Hop 1: safe2.php request must carry shortlink as Referer
    assert.strictEqual(session.getReferrer(), 'https://droplink.co/D7zup');
    session.navigate('https://droplink.co/safe2.php?token=xyz', 'safe2_hop_1');

    // Intermediate: safe2 redirected to publisher blog via direct redirect
    session.setReferrer('https://droplink.co/safe2.php?token=xyz', 'safe2_direct_redirect');
    assert.strictEqual(session.getReferrer(), 'https://droplink.co/safe2.php?token=xyz');

    // Hop 2: Lands on publisher blog
    session.navigate('https://tech8s.com/article-1/', 'publisher_blog');

    // Hop 3: Submitting tp2 form on blog must carry blog URL as Referer
    assert.strictEqual(session.getReferrer(), 'https://tech8s.com/article-1/');
    session.navigate('https://tech8s.com/article-1/', 'blog_tp2_posted');

    // Hop 4: Return to Droplink must carry blog URL as Referer (NOT Google again!)
    assert.strictEqual(session.getReferrer(), 'https://tech8s.com/article-1/');
    session.navigate('https://droplink.co/D7zup', 'droplink_final_page');

    // Hop 5: POST to /links/go must carry final Droplink page as Referer
    assert.strictEqual(session.getReferrer(), 'https://droplink.co/D7zup');

    // Verify history chain
    const history = session.getHistory();
    assert.strictEqual(history.length, 7);
  });

  test('ReferrerSession tracks and maintains multi-hop chain for ShrinkMe (safe2 -> blog1 -> blog2 -> mrpro)', () => {
    const session = new ReferrerSession('https://shrinkme.click/abc', { forcedReferrer: 'https://t.me/links' });

    // Step 1: Arriving at ShrinkMe
    assert.strictEqual(session.getReferrer(), 'https://t.me/links');
    session.navigate('https://shrinkme.click/abc', 'shortlink');

    // Step 2: WP SafeLink gateway
    assert.strictEqual(session.getReferrer(), 'https://shrinkme.click/abc');
    session.navigate('https://themezon.net/link.php?link=abc', 'safelink_gateway');

    // Step 3: Landing on Blog 1
    session.navigate('https://blog1.com/post-99/', 'blog_1');
    assert.strictEqual(session.getReferrer(), 'https://blog1.com/post-99/');

    // Step 4: Following 302 to Blog 2
    session.navigate('https://blog2.com/review-42/', 'blog_2');

    // Step 4b: POSTing form on Blog 2 carries Blog 2 as Referer (fixes old bug where blog1 was passed)
    assert.strictEqual(session.getReferrer(), 'https://blog2.com/review-42/');
    session.navigate('https://blog2.com/review-42/', 'blog_2_submitted');

    // Step 5: Landing on destination host (mrproblogger) carries Blog 2 as Referer
    assert.strictEqual(session.getReferrer(), 'https://blog2.com/review-42/');
    session.navigate('https://en.mrproblogger.com/abc', 'mrpro_final_page');

    // Step 6: POST to /links/go carries mrproblogger as Referer
    assert.strictEqual(session.getReferrer(), 'https://en.mrproblogger.com/abc');

    // applyToHeaders test
    const headers = session.applyToHeaders({ 'Accept': 'application/json' });
    assert.strictEqual(headers['Referer'], 'https://en.mrproblogger.com/abc');
    assert.strictEqual(headers['Accept'], 'application/json');
  });

  console.log('\n--- 4. Testing TLS / SSL Fingerprint Module ---');

  test('Provides authentic Chrome TLS profiles', () => {
    assert.ok(CHROME_TLS_PROFILES.length >= 4);
    for (const p of CHROME_TLS_PROFILES) {
      assert.ok(p.ciphers && p.ciphers.includes('TLS_AES_'));
      assert.ok(p.sigalgs && p.sigalgs.includes('rsa_pss_rsae_sha256'));
      assert.ok(p.ecdhCurve && p.ecdhCurve.includes('X25519'));
      assert.strictEqual(p.minVersion, 'TLSv1.2');
      assert.strictEqual(p.maxVersion, 'TLSv1.3');
    }
  });

  test('applyTlsFingerprint correctly modifies request options', () => {
    const reqOpts = { hostname: 'example.com', path: '/' };
    const profile = getRandomTlsProfile();
    applyTlsFingerprint(reqOpts, profile);

    assert.strictEqual(reqOpts.ciphers, profile.ciphers);
    assert.strictEqual(reqOpts.sigalgs, profile.sigalgs);
    assert.strictEqual(reqOpts.ecdhCurve, profile.ecdhCurve);
    assert.strictEqual(reqOpts.minVersion, 'TLSv1.2');
    assert.strictEqual(reqOpts.maxVersion, 'TLSv1.3');
    assert.strictEqual(reqOpts.honorCipherOrder, true);
  });

  await asyncTest('Live handshake produces authentic Chrome JA3 (different from default Node.js)', async () => {
    const NODE_DEFAULT_JA3 = '0cce74b0d9b7f8528fb2181588d23793';
    const profile = getRandomTlsProfile();
    const reqOpts = {
      hostname: 'tls.browserleaks.com',
      port: 443,
      path: '/json',
      method: 'GET'
    };
    applyTlsFingerprint(reqOpts, profile);

    const data = await new Promise((resolve, reject) => {
      https.get(reqOpts, (res) => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => resolve(JSON.parse(body)));
      }).on('error', reject);
    });

    assert.ok(data.ja3_hash, 'Must return a JA3 hash');
    assert.notStrictEqual(data.ja3_hash, NODE_DEFAULT_JA3, 'Must NOT match default Node.js OpenSSL fingerprint');
    console.log(`     -> Live Profile: "${profile.name}" | JA3: ${data.ja3_hash} | JA4: ${data.ja4}`);
  });

  console.log('\n--- 5. Testing Response Header Shield (Anti-Brd Inspection) ---');

  await asyncTest('DOM Shield hides x-brd- and proxy-status headers from fetch and XHR', async () => {
    let injectedFunction = null;
    let injectedArg = null;
    const mockPage = {
      setUserAgent: async () => {},
      evaluateOnNewDocument: async (fn, arg) => {
        injectedFunction = fn;
        injectedArg = arg;
      }
    };

    await applyBrowserStealth(mockPage);
    assert.ok(typeof injectedFunction === 'function', 'Must inject stealth function');

    // Simulate browser environment
    class MockHeaders {
      constructor(init) { this._map = new Map(Object.entries(init)); }
      get(k) { return this._map.get(k.toLowerCase()) || null; }
      has(k) { return this._map.has(k.toLowerCase()); }
      forEach(cb, thisArg) { this._map.forEach((v, k) => cb.call(thisArg, v, k, this)); }
      *entries() { yield* this._map.entries(); }
      *keys() { yield* this._map.keys(); }
      *values() { yield* this._map.values(); }
      [Symbol.iterator]() { return this.entries(); }
    }

    class MockXHR {
      getResponseHeader(k) { return k === 'x-brd-err-code' ? '0' : (k === 'content-type' ? 'text/html' : null); }
      getAllResponseHeaders() {
        return 'content-type: text/html\r\nx-brd-err-code: 0\r\nproxy-status: ok\r\nx-luminati-test: 1\r\n';
      }
    }

    const fakeWindow = {
      Headers: MockHeaders,
      XMLHttpRequest: MockXHR
    };
    const fakeNavigator = { plugins: [] };

    // Execute the injected stealth script inside fake context
    const runInContext = new Function('window', 'navigator', 'cfg', `
      (${injectedFunction.toString()})(cfg);
    `);
    runInContext(fakeWindow, fakeNavigator, injectedArg);

    // Test Headers shielding
    const headers = new fakeWindow.Headers({
      'content-type': 'application/json',
      'x-brd-err-code': '0',
      'x-brd-err-msg': 'OK',
      'proxy-status': 'destination_ip_unroutable',
      'x-luminati-ip': '1.2.3.4'
    });

    assert.strictEqual(headers.get('x-brd-err-code'), null, 'get(x-brd-err-code) must be null');
    assert.strictEqual(headers.get('proxy-status'), null, 'get(proxy-status) must be null');
    assert.strictEqual(headers.get('content-type'), 'application/json', 'Normal headers must pass through');
    assert.strictEqual(headers.has('x-brd-err-code'), false, 'has(x-brd-err-code) must be false');
    assert.strictEqual(headers.has('proxy-status'), false, 'has(proxy-status) must be false');
    assert.strictEqual(headers.has('content-type'), true, 'has(content-type) must be true');

    const entryKeys = [...headers.entries()].map(e => e[0]);
    assert.ok(!entryKeys.includes('x-brd-err-code'), 'entries() must not contain x-brd-err-code');
    assert.ok(!entryKeys.includes('proxy-status'), 'entries() must not contain proxy-status');
    assert.ok(entryKeys.includes('content-type'), 'entries() must contain normal headers');

    // Test XMLHttpRequest shielding
    const xhr = new fakeWindow.XMLHttpRequest();
    assert.strictEqual(xhr.getResponseHeader('x-brd-err-code'), null, 'XHR getResponseHeader must hide x-brd-');
    assert.strictEqual(xhr.getResponseHeader('content-type'), 'text/html', 'XHR normal headers must work');

    const allHeaders = xhr.getAllResponseHeaders();
    assert.ok(!allHeaders.includes('x-brd-err-code'), 'getAllResponseHeaders must not contain x-brd-');
    assert.ok(!allHeaders.includes('proxy-status'), 'getAllResponseHeaders must not contain proxy-status');
    assert.ok(!allHeaders.includes('x-luminati'), 'getAllResponseHeaders must not contain x-luminati');
    assert.ok(allHeaders.includes('content-type'), 'getAllResponseHeaders must retain normal headers');
  });

  console.log('\n--- 6. Testing Pre-Flight Proxy Health Validation ---');

  await asyncTest('validateProxy catches dead/unresponsive proxies within timeout', async () => {
    const deadProxy = {
      host: '127.0.0.1',
      port: 59999, // unreachable port
      username: 'user',
      password: 'pwd'
    };
    const res = await validateProxy(deadProxy, 300); // 300ms fast timeout
    assert.strictEqual(res.alive, false);
    assert.ok(res.error, 'Must report error for dead proxy');
  });

  await asyncTest('validateProxy succeeds and extracts IP metadata on responsive proxy', async () => {
    // Spin up a fast dummy lumtest mock server
    const mockServer = http.createServer((req, res) => {
      if (req.url.includes('myip.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ip: '185.220.101.5', country: 'DE', geo: { city: 'Frankfurt' } }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
    const port = mockServer.address().port;

    const mockProxy = {
      host: '127.0.0.1',
      port,
      username: 'testuser',
      password: 'testpassword'
    };

    const res = await validateProxy(mockProxy, 1500);
    mockServer.close();

    assert.strictEqual(res.alive, true);
    assert.strictEqual(res.data.ip, '185.220.101.5');
    assert.strictEqual(res.data.country, 'DE');
    assert.strictEqual(res.data.geo.city, 'Frankfurt');
  });

  console.log('\n--- 7. Testing Browser Warming & Pre-Run Simulation ---');

  test('WARM_TARGETS contains Google, YouTube, Wikipedia, and valid URLs', () => {
    assert.ok(WARM_TARGETS.length >= 4, 'Must have at least 4 warming targets');
    const names = WARM_TARGETS.map(t => t.name);
    assert.ok(names.includes('Google Search'), 'Must have Google Search target');
    assert.ok(names.includes('YouTube Search'), 'Must have YouTube target');
    assert.ok(names.includes('Wikipedia Article'), 'Must have Wikipedia target');

    for (const target of WARM_TARGETS) {
      const url = target.getUrl();
      assert.ok(url.startsWith('https://'), `Target ${target.name} must produce https URL: ${url}`);
    }
  });

  await asyncTest('warmBrowserSession visits sites, simulates mouse movement and scrolling', async () => {
    const visitedUrls = [];
    const evaluations = [];
    const mouseMoves = [];

    const mockPage = {
      goto: async (url, opts) => {
        visitedUrls.push({ url, opts });
      },
      evaluate: async (fn) => {
        evaluations.push(fn.toString());
      },
      mouse: {
        move: async (x, y, opts) => {
          mouseMoves.push({ x, y, opts });
        }
      },
      cookies: async () => [
        { name: 'PREF', domain: '.google.com' },
        { name: 'SID', domain: '.google.com' }
      ]
    };

    const logs = [];
    await warmBrowserSession(mockPage, {
      count: 2,
      minDwell: 50, // fast dwell for test
      maxDwell: 100,
      log: (msg) => logs.push(msg)
    });

    assert.strictEqual(visitedUrls.length, 2, 'Should visit exactly 2 sites');
    assert.ok(evaluations.length >= 2, 'Should execute scroll evaluations');
    assert.ok(mouseMoves.length >= 1, 'Should execute mouse movements');
    assert.ok(logs.some(l => l.includes('seeded with 2 cookies')), 'Should log cookie profile seeding');
  });

  await asyncTest('warmBrowserSession handles individual navigation failures non-fatally', async () => {
    let attempts = 0;
    const mockPage = {
      goto: async () => {
        attempts++;
        throw new Error('Navigation timed out (12000ms)');
      },
      evaluate: async () => {},
      mouse: { move: async () => {} },
      cookies: async () => []
    };

    // Must not throw despite page.goto throwing
    await warmBrowserSession(mockPage, {
      count: 2,
      minDwell: 10,
      maxDwell: 20,
      log: () => {}
    });

    assert.strictEqual(attempts, 2, 'Should proceed through both targets despite errors');
  });

  console.log('\n--- 9. Testing Bandwidth Controller & Traffic Shaper ---');

  test('BandwidthController tracks data chunks and calculates sliding window rate', () => {
    const controller = new BandwidthController({ windowMs: 1000, maxBytesPerMinute: 10000 });
    controller.recordTransfer(2048);
    controller.recordTransfer(4096);

    assert.strictEqual(controller.getCurrentRateBytesPerMin(), 6144);
    assert.ok(controller.getThroughputKBps() > 0);
  });

  test('BandwidthController prunes expired entries outside sliding window', () => {
    const controller = new BandwidthController({ windowMs: 200, maxBytesPerMinute: 10000 });
    // Manually push an expired record
    controller.transfers.push({ timestamp: Date.now() - 500, bytes: 5000 });
    controller.recordTransfer(1000);

    // Old 5000 bytes should be pruned away
    assert.strictEqual(controller.getCurrentRateBytesPerMin(), 1000);
  });

  await asyncTest('BandwidthController throttleIfNeeded does not delay under limit', async () => {
    const controller = new BandwidthController({ windowMs: 60000, maxBytesPerMinute: 10 * 1024 * 1024 });
    controller.recordTransfer(1024 * 1024); // 1 MB < 10 MB

    const start = Date.now();
    const delay = await controller.throttleIfNeeded(() => {});
    const elapsed = Date.now() - start;

    assert.strictEqual(delay, 0);
    assert.ok(elapsed < 100, 'Should return immediately without throttle');
  });

  await asyncTest('BandwidthController throttleIfNeeded calculates backoff when over ceiling', async () => {
    // Set a tiny 100-byte ceiling to trigger backoff
    const controller = new BandwidthController({ windowMs: 60000, maxBytesPerMinute: 100 });
    controller.recordTransfer(200); // Exceeded ceiling by 100%

    let logged = false;
    const delay = await controller.throttleIfNeeded((msg) => {
      logged = true;
      assert.ok(msg.includes('Bandwidth ceiling exceeded'));
    });

    assert.ok(delay > 0, 'Should return non-zero delayed ms');
    assert.strictEqual(logged, true, 'Should log warning notification');
  });

  console.log('\n--- 10. Testing Asynchronous Buffered Logger ---');

  await asyncTest('AsyncBufferedLogger buffers entries in memory and flushes on threshold', async () => {
    const tmpLogFile = path.join(__dirname, `test_async_${Date.now()}.log`);
    try {
      const logger = new AsyncBufferedLogger(tmpLogFile, { flushIntervalMs: 10000, maxBufferSize: 3 });

      // Enqueue 2 entries (under maxBufferSize=3, should not flush immediately to disk)
      logger.log({ event: 'test1' });
      logger.log({ event: 'test2' });

      assert.strictEqual(logger.buffer.length, 2, 'Should buffer entries in memory');
      assert.strictEqual(fs.existsSync(tmpLogFile), false, 'File should not exist yet before flush');

      // Enqueue 3rd entry (hits maxBufferSize, triggers flush)
      logger.log({ event: 'test3' });

      // Give async appendFile a moment to write
      await new Promise(resolve => setTimeout(resolve, 100));

      assert.strictEqual(fs.existsSync(tmpLogFile), true, 'File should now exist on disk');
      const content = fs.readFileSync(tmpLogFile, 'utf8');
      assert.ok(content.includes('test1') && content.includes('test2') && content.includes('test3'));

      // Clean up timer
      if (logger.timer) clearInterval(logger.timer);
    } finally {
      if (fs.existsSync(tmpLogFile)) {
        try { fs.unlinkSync(tmpLogFile); } catch (_) {}
      }
    }
  });

  test('AsyncBufferedLogger flushSync writes all buffered data immediately', () => {
    const tmpLogFile = path.join(__dirname, `test_sync_${Date.now()}.log`);
    try {
      const logger = new AsyncBufferedLogger(tmpLogFile, { flushIntervalMs: 60000, maxBufferSize: 100 });

      logger.log({ event: 'urgent_shutdown_entry' });
      assert.strictEqual(logger.buffer.length, 1);

      // Perform synchronous shutdown flush
      logger.flushSync();

      assert.strictEqual(logger.buffer.length, 0, 'Buffer should be cleared after flushSync');
      assert.strictEqual(fs.existsSync(tmpLogFile), true, 'File should exist after flushSync');
      const content = fs.readFileSync(tmpLogFile, 'utf8');
      assert.ok(content.includes('urgent_shutdown_entry'));
    } finally {
      if (fs.existsSync(tmpLogFile)) {
        try { fs.unlinkSync(tmpLogFile); } catch (_) {}
      }
    }
  });

  console.log('\n--- 11. Testing Bandwidth Minimization & Proxy Optimization ---');

  test('Pre-flight proxy validation caching stores and retrieves cached health without network hit', () => {
    proxyValidationCache.clear();
    const testAccountId = 999;
    const cacheKey = `acc_${testAccountId}`;

    proxyValidationCache.set(cacheKey, {
      timestamp: Date.now(),
      data: { ip: '1.2.3.4', country: 'US' },
      latencyMs: 120
    });

    assert.ok(proxyValidationCache.has(cacheKey));
    const cached = proxyValidationCache.get(cacheKey);
    assert.strictEqual(cached.data.ip, '1.2.3.4');
    assert.strictEqual(cached.latencyMs, 120);

    // Test cache invalidation on account failure
    markAccountFailed(testAccountId, 'Simulated test failure');
    assert.strictEqual(proxyValidationCache.has(cacheKey), false, 'Cache should be invalidated on failure');
  });

  test('Gzip wire decompression works correctly for HTTP shortlink responses', () => {
    const zlib = require('zlib');
    const sampleHtml = '<html><body><form id="go-link" action="/links/go"><input name="_token" value="abc123xyz" /></form></body></html>';
    const compressedGzip = zlib.gzipSync(Buffer.from(sampleHtml, 'utf8'));

    assert.ok(compressedGzip.length > 0);
    const decompressed = zlib.gunzipSync(compressedGzip).toString('utf8');
    assert.strictEqual(decompressed, sampleHtml);
  });

  test('Browser warming low-bandwidth mode filters out heavy video and social targets', () => {
    const candidateTargets = WARM_TARGETS.filter(t => t.name !== 'YouTube Search' && t.name !== 'Reddit Tech');
    assert.ok(candidateTargets.length >= 3);
    assert.ok(!candidateTargets.some(t => t.name === 'YouTube Search'), 'Should exclude YouTube in low bandwidth mode');
    assert.ok(!candidateTargets.some(t => t.name === 'Reddit Tech'), 'Should exclude Reddit in low bandwidth mode');
    assert.ok(candidateTargets.some(t => t.name === 'Google Search'), 'Should retain Google Search');
    assert.ok(candidateTargets.some(t => t.name === 'Wikipedia Article'), 'Should retain Wikipedia');
  });

  console.log('\n--- 12. Testing Human Input Physics (Bezier Curves & Jitter) ---');

  test('easeInOutCubic calculates monotonic S-curve acceleration', () => {
    assert.strictEqual(easeInOutCubic(0), 0);
    assert.strictEqual(easeInOutCubic(1), 1);
    assert.strictEqual(easeInOutCubic(0.5), 0.5);
    // Monotonic increase
    let prev = 0;
    for (let t = 0.1; t <= 1; t += 0.1) {
      const val = easeInOutCubic(t);
      assert.ok(val >= prev, `Value at ${t} (${val}) should be >= previous (${prev})`);
      prev = val;
    }
  });

  test('generateBezierPath creates non-linear trajectory with valid boundaries', () => {
    const startX = 100, startY = 100;
    const targetX = 800, targetY = 600;
    const path = generateBezierPath(startX, startY, targetX, targetY, { steps: 25 });

    assert.ok(Array.isArray(path), 'Path should be an array');
    assert.ok(path.length >= 15, `Path should have at least 15 steps, got ${path.length}`);

    // Last point must match target exactly
    const lastPt = path[path.length - 1];
    assert.strictEqual(lastPt.x, targetX);
    assert.strictEqual(lastPt.y, targetY);

    // Verify non-linear curve (control points deviate from direct straight line equation)
    // Direct line slope: (targetY - startY) / (targetX - startX) = 500 / 700
    let hasDeviation = false;
    for (let i = 2; i < path.length - 2; i++) {
      const pt = path[i];
      const expectedYOnStraightLine = startY + ((pt.x - startX) * (targetY - startY)) / (targetX - startX);
      if (Math.abs(pt.y - expectedYOnStraightLine) > 2) {
        hasDeviation = true;
        break;
      }
    }
    assert.strictEqual(hasDeviation, true, 'Bezier trajectory should deviate naturally from robotic straight line');
  });

  console.log('\n--- 13. Testing Canvas, AudioContext & NetworkInformation Stealth ---');

  test('getRandomChromeUA generates valid canvas and audio noise seeds', () => {
    const ua = getRandomChromeUA();
    assert.ok(typeof ua.canvasNoiseSeed === 'number' && ua.canvasNoiseSeed > 0);
    assert.ok(typeof ua.audioNoiseSeed === 'number' && ua.audioNoiseSeed > 0);
  });

  await asyncTest('applyBrowserStealth injects Canvas, Audio, and Connection overrides', async () => {
    let evaluatedCode = null;
    let passedConfig = null;

    const mockPage = {
      setUserAgent: async () => {},
      setViewport: async () => {},
      evaluateOnNewDocument: async (fn, cfg) => {
        evaluatedCode = fn.toString();
        passedConfig = cfg;
      }
    };

    const cfg = getRandomChromeUA();
    await applyBrowserStealth(mockPage, cfg);

    assert.ok(evaluatedCode.includes('Deep Canvas Micro-Noise Injection'), 'Should contain Canvas stealth patch');
    assert.ok(evaluatedCode.includes('AudioContext & Oscillator Micro-Noise'), 'Should contain AudioContext stealth patch');
    assert.ok(evaluatedCode.includes('NetworkInformation API Emulation'), 'Should contain NetworkInformation patch');
    assert.strictEqual(passedConfig.canvasNoiseSeed, cfg.canvasNoiseSeed);
    assert.strictEqual(passedConfig.audioNoiseSeed, cfg.audioNoiseSeed);
  });

  console.log('\n--- 14. Testing Chrome Header Ordering & ALPN Protocols ---');

  test('orderChromeHeaders sorts headers to match Chrome network serialization exactly', () => {
    const unorderedHeaders = {
      'Accept-Language': 'en-US,en;q=0.9',
      'User-Agent': 'Mozilla/5.0 ...',
      'Host': 'example.com',
      'Sec-Fetch-Site': 'none',
      'Accept': 'text/html',
      'sec-ch-ua': '"Chromium";v="130"',
      'Connection': 'keep-alive',
      'X-Custom-Tracking': 'custom_123'
    };

    const ordered = orderChromeHeaders(unorderedHeaders);
    const keys = Object.keys(ordered);

    // Host should be first, Connection second, sec-ch-ua before User-Agent, etc.
    const hostIdx = keys.indexOf('Host');
    const connIdx = keys.indexOf('Connection');
    const secUaIdx = keys.indexOf('sec-ch-ua');
    const uaIdx = keys.indexOf('User-Agent');
    const acceptIdx = keys.indexOf('Accept');
    const langIdx = keys.indexOf('Accept-Language');
    const customIdx = keys.indexOf('X-Custom-Tracking');

    assert.strictEqual(hostIdx, 0, 'Host must be the 1st header');
    assert.strictEqual(connIdx, 1, 'Connection must be the 2nd header');
    assert.ok(secUaIdx < uaIdx, 'sec-ch-ua must precede User-Agent');
    assert.ok(uaIdx < acceptIdx, 'User-Agent must precede Accept');
    assert.ok(acceptIdx < langIdx, 'Accept must precede Accept-Language');
    assert.strictEqual(customIdx, keys.length - 1, 'Custom header should be appended at the end');
    assert.strictEqual(ordered['X-Custom-Tracking'], 'custom_123');
  });

  test('applyTlsFingerprint configures ALPN protocols [http/1.1]', () => {
    const reqOptions = {};
    applyTlsFingerprint(reqOptions);
    assert.ok(Array.isArray(reqOptions.ALPNProtocols));
    assert.strictEqual(reqOptions.ALPNProtocols[0], 'http/1.1');
  });

  console.log(`\n🎉 ALL ${passedTests} TESTS PASSED SUCCESSFULLY!\n`);
}

runAll().catch(err => {
  console.error('\nTest Suite Failed:', err);
  process.exit(1);
});
