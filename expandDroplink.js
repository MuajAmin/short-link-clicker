/**
 * Droplink Expansion Engine
 *
 * Automates resolution for Droplink shortlinks (droplink.co / droplink.net / droplink.org).
 * Features:
 * - Ultra-fast HTTP session flow with zero browser overhead
 * - Handles multi-hop publisher blogs (tech8s, game5s, etc.)
 * - Automatic decoding of Google & Bing intermediate redirects
 * - Dynamic token tracking & cookie jar management
 * - Anti-AdBlock evasion (ab=2) for valid "Go With earning :)" publisher credit
 * - Bright Data residential/ISP proxy support with country rotation & IP pinning
 * - Bandwidth & latency tracking
 */

'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { URL } = require('url');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const { getRandomChromeUA, getRandomAndroidUA } = require('./userAgent');
const { getHttpGeoHeaders } = require('./geoSpoof');
const { getRandomOrganicReferrer, ReferrerSession } = require('./referrer');
const { getRandomTlsProfile, applyTlsFingerprint, orderChromeHeaders } = require('./tlsFingerprint');
const providerManager = require('./providerManager');

const PROXIES_FILE = path.join(__dirname, 'proxies.txt');

let currentSessionUa = getRandomAndroidUA();
let currentSessionCountry = 'us';
let currentSessionTls = getRandomTlsProfile();

/**
 * Identify if a URL is a Droplink URL
 */
function isDroplink(url) {
  if (!url || typeof url !== 'string') return false;
  return /droplink\.(co|net|org|me)/i.test(url);
}

/**
 * Extract Droplink shortlink token from URL
 */
function extractToken(url) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    return parts[parts.length - 1] || '';
  } catch (_) {
    return '';
  }
}

const bdPool = require('./brightDataPool');

/**
 * Load proxy from Bright Data pool first, then fall back to proxies.txt
 */
function getProxy(targetCountry = null, slotId = null, excludeAccountIds = []) {
  const poolProxy = bdPool.getProxyConfig(targetCountry, slotId, excludeAccountIds);
  if (poolProxy) return poolProxy;

  // Fallback to proxies.txt
  try {
    if (fs.existsSync(PROXIES_FILE)) {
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
    }
  } catch (_) {}

  return { proxy: null, source: 'direct', country: 'DIRECT', sessionId: 'none' };
}

/**
 * Check proxy IP & geo info
 */
function fetchProxyIp(proxyAgent, proxyConfig) {
  return new Promise((resolve) => {
    if (!proxyConfig || !proxyConfig.proxy) {
      return resolve({ ip: 'direct', country: 'DIRECT', countryCode: 'DIRECT', latencyMs: 0 });
    }

    const startTime = Date.now();
    const p = proxyConfig.proxy;
    const isSocks = p.protocol && p.protocol.startsWith('socks');

    if (isSocks && proxyAgent) {
      const req = http.request('http://ip-api.com/json', { agent: proxyAgent, timeout: 8000 }, (res) => {
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => {
          try {
            const json = JSON.parse(data);
            resolve({
              ip: json.query || 'unknown',
              country: json.countryCode || json.country || proxyConfig.country || 'US',
              countryCode: (json.countryCode || proxyConfig.country || 'US').toUpperCase(),
              city: json.city || '',
              latencyMs: Date.now() - startTime
            });
          } catch (_) {
            resolve({ ip: 'unknown', country: proxyConfig.country || 'US', countryCode: proxyConfig.country || 'US', latencyMs: Date.now() - startTime });
          }
        });
      });
      req.on('error', () => resolve({ ip: 'error', country: proxyConfig.country || 'US', countryCode: proxyConfig.country || 'US', latencyMs: 0 }));
      req.on('timeout', () => { req.destroy(); resolve({ ip: 'timeout', country: proxyConfig.country || 'US', countryCode: proxyConfig.country || 'US', latencyMs: 0 }); });
      req.end();
      return;
    }

    const req = http.request({
      host: proxyConfig.proxy.host,
      port: proxyConfig.proxy.port,
      path: 'http://lumtest.com/myip.json',
      headers: {
        'Host': 'lumtest.com',
        'Proxy-Authorization': 'Basic ' + Buffer.from(`${proxyConfig.proxy.username}:${proxyConfig.proxy.password}`).toString('base64')
      },
      timeout: 5000
    }, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve({
            ip: json.ip || 'unknown',
            country: json.country || proxyConfig.country || 'UNKNOWN',
            countryCode: (json.country || proxyConfig.country || 'UNKNOWN').toUpperCase(),
            city: json.geo ? json.geo.city : '',
            latencyMs: Date.now() - startTime
          });
        } catch (_) {
          resolve({ ip: 'unknown', country: proxyConfig.country, countryCode: proxyConfig.country, latencyMs: Date.now() - startTime });
        }
      });
    });

    req.on('error', () => resolve({ ip: 'error', country: proxyConfig.country, countryCode: proxyConfig.country, latencyMs: 0 }));
    req.on('timeout', () => { req.destroy(); resolve({ ip: 'timeout', country: proxyConfig.country, countryCode: proxyConfig.country, latencyMs: 0 }); });
    req.end();
  });
}

/**
 * Cookie Jar for maintaining session cookies across hops
 */
class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  setFromHeaders(headers, domain = '') {
    if (!headers) return;
    const raw = headers['set-cookie'] || [];
    const list = Array.isArray(raw) ? raw : [raw];
    for (const c of list) {
      if (!c) continue;
      const parts = c.split(';')[0].trim();
      const eqIdx = parts.indexOf('=');
      if (eqIdx > 0) {
        const key = parts.substring(0, eqIdx).trim();
        const val = parts.substring(eqIdx + 1).trim();
        this.cookies.set(key, val);
      }
    }
  }

  set(name, value) {
    this.cookies.set(name, value);
  }

  getCookieString() {
    const list = [];
    for (const [k, v] of this.cookies.entries()) {
      list.push(`${k}=${v}`);
    }
    return list.join('; ');
  }
}

/**
 * Helper to execute HTTP/HTTPS requests with proxy agent and bandwidth tracking
 */
function makeSingleRequest(targetUrl, options = {}, proxyAgent = null, tracker = { bytes: 0 }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;

    const ua = options.uaConfig || currentSessionUa;
    const geoHeaders = getHttpGeoHeaders(options.country || currentSessionCountry);

    const isAjax = options.isAjax || (options.headers && options.headers['X-Requested-With'] === 'XMLHttpRequest');
    const defaultDest = isAjax ? 'empty' : 'document';
    const defaultMode = isAjax ? 'cors' : 'navigate';
    const defaultSite = isAjax ? 'same-origin' : 'cross-site';
    const defaultAccept = isAjax
      ? 'application/json, text/javascript, */*; q=0.01'
      : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8';

    const reqHeaders = Object.assign({
      'User-Agent': ua.userAgent,
      'Accept': defaultAccept,
      'Accept-Language': geoHeaders['Accept-Language'],
      'Accept-Encoding': 'gzip, deflate, br',
      'Sec-Ch-Ua': ua.secChUa,
      'Sec-Ch-Ua-Mobile': ua.secChUaMobile || (ua.isMobile ? '?1' : '?0'),
      'Sec-Ch-Ua-Platform': ua.secChUaPlatform || (ua.isMobile ? '"Android"' : '"Windows"'),
      'Sec-Fetch-Dest': defaultDest,
      'Sec-Fetch-Mode': defaultMode,
      'Sec-Fetch-Site': defaultSite
    }, options.headers || {});

    // Strip internal proxy headers before transmitting to target
    for (const k of Object.keys(reqHeaders)) {
      const lower = k.toLowerCase();
      if (lower.startsWith('x-brd-') || lower.startsWith('x-luminati-') || lower === 'proxy-status' || lower === 'proxy-authorization') {
        delete reqHeaders[k];
      }
    }

    if (options.body) {
      const bodyLen = Buffer.byteLength(options.body);
      reqHeaders['Content-Length'] = bodyLen;
      tracker.bytes += bodyLen;
    }

    const orderedHeaders = orderChromeHeaders(reqHeaders);

    const reqOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: orderedHeaders,
      agent: proxyAgent || undefined,
      rejectUnauthorized: false,
      timeout: options.timeout || 20000
    };

    // Apply randomized Chrome TLS/SSL fingerprint (JA3 / JA4 stealth)
    if (isHttps) {
      applyTlsFingerprint(reqOptions, options.tlsProfile || currentSessionTls);
    }

    tracker.bytes += 500; // approximate headers byte size

    let settled = false;
    const safeReject = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    const safeResolve = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };

    const req = lib.request(reqOptions, (res) => {
      const chunks = [];
      res.on('data', c => {
        chunks.push(c);
        tracker.bytes += c.length;
      });
      res.on('end', () => {
        const rawBuffer = Buffer.concat(chunks);
        let body = '';
        const encoding = (res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (encoding === 'gzip') {
            body = zlib.gunzipSync(rawBuffer).toString('utf8');
          } else if (encoding === 'deflate') {
            body = zlib.inflateSync(rawBuffer).toString('utf8');
          } else if (encoding === 'br') {
            body = zlib.brotliDecompressSync(rawBuffer).toString('utf8');
          } else {
            body = rawBuffer.toString('utf8');
          }
        } catch (_) {
          body = rawBuffer.toString('utf8');
        }

        const brdErrCode = res.headers['x-brd-err-code'] || '';
        const brdErrMsg = res.headers['x-brd-err-msg'] || res.headers['x-brd-error'] || '';
        const proxyStatus = res.headers['proxy-status'] || '';

        // Strip internal proxy headers from response
        const sanitizedHeaders = Object.assign({}, res.headers);
        delete sanitizedHeaders['x-brd-err-code'];
        delete sanitizedHeaders['x-brd-err-msg'];
        delete sanitizedHeaders['x-brd-error'];
        delete sanitizedHeaders['proxy-status'];

        if (brdErrCode || proxyStatus.includes('destination_ip_unroutable') || proxyStatus.includes('client_10062')) {
          const detail = brdErrMsg || proxyStatus || 'destination_ip_unroutable';
          safeReject(new Error(`Bright Data proxy error [${brdErrCode || 'client_10062'}]: ${detail}`));
          return;
        }

        safeResolve({
          statusCode: res.statusCode,
          headers: sanitizedHeaders,
          body: body
        });
      });
    });

    req.on('error', safeReject);
    req.on('timeout', () => {
      req.destroy();
      safeReject(new Error(`Request to ${targetUrl} timed out after ${options.timeout || 20000}ms`));
    });

    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

/**
 * Execute HTTP/HTTPS requests with automatic retry on transient SSL/TLS and transport errors
 */
async function makeRequest(targetUrl, options = {}, proxyAgent = null, tracker = { bytes: 0 }, maxRetries = 2) {
  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await makeSingleRequest(targetUrl, options, proxyAgent, tracker);
    } catch (err) {
      lastError = err;
      const isTransientTransportError = err && err.message && (
        err.message.includes('EPROTO') ||
        err.message.includes('wrong version number') ||
        err.message.includes('SSL routines') ||
        err.message.includes('tlsv1 alert') ||
        err.message.includes('ECONNRESET') ||
        err.message.includes('socket hang up') ||
        err.message.includes('Client network socket disconnected') ||
        err.message.includes('ETIMEDOUT') ||
        err.message.includes('ESOCKETTIMEDOUT') ||
        err.message.includes('ECONNREFUSED') ||
        err.message.includes('EHOSTUNREACH') ||
        err.message.includes('ENETUNREACH') ||
        err.message.includes('premature close') ||
        err.message.includes('ERR_STREAM_PREMATURE_CLOSE') ||
        err.message.includes('certificate') ||
        err.message.includes('EPIPE')
      );

      if (isTransientTransportError && attempt < maxRetries) {
        const delayMs = (attempt + 1) * 800;
        await new Promise(r => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

/**
 * Extract blog destination URL and redirect type from script redirects (Google, Bing, or direct)
 */
function extractRedirectUrlInfo(html) {
  if (!html) return null;

  const redirectMatch = html.match(/window\.location\.href\s*=\s*["']([^"']+)["']/i);
  if (!redirectMatch) return null;

  const rawUrl = redirectMatch[1];
  if (rawUrl.includes('google.com/url?')) {
    try {
      const u = new URL(rawUrl);
      const decoded = u.searchParams.get('url') || rawUrl;
      return { url: decoded, isGoogle: true, isBing: false, rawUrl };
    } catch (_) {
      return { url: rawUrl, isGoogle: true, isBing: false, rawUrl };
    }
  }

  if (rawUrl.includes('bing.com/ck/')) {
    const uMatch = rawUrl.match(/u=a1([a-zA-Z0-9+/=]+)/);
    if (uMatch) {
      try {
        const decoded = Buffer.from(uMatch[1], 'base64').toString('utf8');
        return { url: decoded, isGoogle: false, isBing: true, rawUrl };
      } catch (_) {
        return { url: rawUrl, isGoogle: false, isBing: true, rawUrl };
      }
    }
  }

  return { url: rawUrl, isGoogle: false, isBing: false, rawUrl };
}

function extractRedirectUrl(html) {
  const info = extractRedirectUrlInfo(html);
  return info ? info.url : '';
}

/**
 * Main Droplink Expander Function
 *
 * @param {string} shortlinkUrl - Target droplink URL (e.g. https://droplink.co/D7zup)
 * @param {object} options
 * @param {boolean} [options.debug=false]
 * @param {string} [options.country=null]
 * @param {object} [options.proxy=null]
 * @param {boolean} [options.fullResult=false]
 * @param {object} [options.context={}]
 * @returns {Promise<string|object>}
 */
async function expandDroplinkSingle(shortlinkUrl, options = {}) {
  const debug = options.debug ?? false;
  const log = (...args) => {
    if (debug) console.log('[Droplink]', ...args);
  };

  const startTime = Date.now();
  const token = extractToken(shortlinkUrl);
  if (!token) {
    throw new Error(`Invalid Droplink URL: ${shortlinkUrl}`);
  }

  log(`🚀 Starting expansion for token: ${token} (${shortlinkUrl})`);

  // Proxy Configuration with Dynamic Routing Engine (RainProxy / Bright ISP / Local / Direct)
  const slotId = options.slotId || null;
  const excludeAccountIds = options.excludeAccountIds || [];
  const engine = options.proxyEngine || providerManager.getProviderEngine('droplink');
  let proxyConfig = options.proxy;

  if (!proxyConfig) {
    if (engine === 'rainproxy') {
      proxyConfig = providerManager.getRainProxyConfig(options.country || 'US');
      if (proxyConfig) {
        log(`[Droplink] ⚡ Using dedicated US residential proxy: ${proxyConfig.source} (Session: ${proxyConfig.sessionId})`);
      }
    } else if (engine === 'bright_isp') {
      // Attempt 1: Validate with requested country (Fast screening)
      proxyConfig = await bdPool.getValidatedProxyConfig(options.country || null, slotId, excludeAccountIds, 3, 2500, true);
      // Attempt 2: If requested country yielded only flagged ASNs, try any clean residential pool
      if (!proxyConfig) {
        log(`[Droplink] ⚠️ Country '${options.country || 'ANY'}' had only flagged ASNs. Retrying pre-flight across clean residential pools...`);
        proxyConfig = await bdPool.getValidatedProxyConfig(null, slotId, excludeAccountIds, 2, 2000, true);
      }
      if (proxyConfig) {
        log(`[Droplink] ⚡ Bright Data ISP proxy check PASSED in ${proxyConfig.preflight?.latencyMs || 0}ms [${proxyConfig.accountName}]`);
      }
    } else if (engine === 'local') {
      proxyConfig = getProxy(null, slotId, excludeAccountIds);
      log(`[Droplink] Using local proxy from ${proxyConfig.source}`);
    } else if (engine === 'direct') {
      proxyConfig = { proxy: null, source: 'direct', country: 'DIRECT', sessionId: 'none' };
      log(`[Droplink] Using direct connection`);
    }

    // Fallbacks if selected engine did not yield a config
    if (!proxyConfig) {
      if (engine === 'bright_isp') {
        const fileProxy = getProxy(null, slotId, excludeAccountIds);
        if (fileProxy && fileProxy.proxy) {
          proxyConfig = fileProxy;
          log(`[Droplink] Using fallback proxy from ${fileProxy.source}`);
        } else {
          throw new Error(`[Droplink] All candidate proxy IPs belong to flagged proxy/hosting ASNs (WS Telecom / Liberty Global). Aborting click before AdLinkFly rejects credit.`);
        }
      } else {
        proxyConfig = providerManager.getRainProxyConfig(options.country || 'US') || getProxy(null, slotId, excludeAccountIds);
      }
    }
  }
  let proxyAgent = null;
  if (proxyConfig && proxyConfig.proxy) {
    const p = proxyConfig.proxy;
    const isSocks = p.protocol && p.protocol.startsWith('socks');
    if (isSocks) {
      const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@` : '';
      const socksUrl = `${p.protocol}://${auth}${p.host}:${p.port}`;
      proxyAgent = new SocksProxyAgent(socksUrl);
    } else {
      const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@` : '';
      const proxyUrl = `http://${auth}${p.host}:${p.port}`;
      proxyAgent = new HttpsProxyAgent(proxyUrl);
    }
  }

  // Track network bandwidth
  const tracker = { bytes: 0 };

  // Fetch Proxy IP details (use pre-flight data if already validated)
  let ipInfo;
  if (proxyConfig?.preflight?.data) {
    const d = proxyConfig.preflight.data;
    ipInfo = {
      ip: d.ip || 'unknown',
      country: d.country || proxyConfig.country || 'UNKNOWN',
      countryCode: (d.country || proxyConfig.country || 'UNKNOWN').toUpperCase(),
      city: d.geo ? d.geo.city : '',
      latencyMs: proxyConfig.preflight.latencyMs || 0
    };
  } else {
    ipInfo = await fetchProxyIp(proxyAgent, proxyConfig);
  }
  log(`🌍 Proxy Info: IP=${ipInfo.ip}, Country=${ipInfo.countryCode}, Source=${proxyConfig ? proxyConfig.source : 'Direct'}`);

  if (options.context) {
    options.context.proxyDetails = {
      ip: ipInfo.ip,
      country: ipInfo.country,
      countryCode: ipInfo.countryCode,
      city: ipInfo.city || '',
      source: proxyConfig ? proxyConfig.source : 'Direct',
      sessionId: proxyConfig ? proxyConfig.sessionId : '',
      accountId: proxyConfig ? proxyConfig.accountId : null,
      accountName: proxyConfig ? proxyConfig.accountName : null,
      latencyMs: ipInfo.latencyMs || 0,
      mode: 'proxy',
      engine: 'Proxy',
      device: currentSessionUa.deviceLabel || 'Android (Mobile)',
      deviceType: 'Android'
    };
  }

  // Initialize Session Stealth Context (UA, Geo & TLS Fingerprint)
  currentSessionUa = options.uaConfig || getRandomAndroidUA();
  if (proxyDetails) {
    proxyDetails.device = currentSessionUa.deviceLabel || 'Android (Mobile)';
    proxyDetails.deviceType = 'Android';
  }
  log(`📱 Emulating Device: ${currentSessionUa.deviceLabel || 'Android Mobile'} (${currentSessionUa.deviceModel || 'Android'}) [UA: Chrome/${currentSessionUa.majorVersion}]`);
  currentSessionCountry = options.country || 'us';
  currentSessionTls = options.tlsProfile || getRandomTlsProfile();
  log(`🔒 TLS Fingerprint: Profile="${currentSessionTls.name}", Curves="${currentSessionTls.ecdhCurve}"`);

  // Initialize Referrer Session (Organic entry on first hop, carries forward across hops)
  const referrerSession = new ReferrerSession(shortlinkUrl);
  const cookieJar = new CookieJar();

  // Step 1: Initial GET to shortlink (Droplink)
  log(`[Step 1] Navigating to initial shortlink: ${shortlinkUrl}`);
  const initialReferer = referrerSession.getReferrer();
  const step1Headers = { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
  if (initialReferer) {
    step1Headers['Referer'] = initialReferer;
    log(`[Step 1] Setting organic referrer: ${initialReferer}`);
  }
  const res1 = await makeRequest(shortlinkUrl, {
    method: 'GET',
    headers: step1Headers
  }, proxyAgent, tracker);

  cookieJar.setFromHeaders(res1.headers);
  referrerSession.navigate(shortlinkUrl, 'shortlink');

  let currentSafe2Url = res1.headers['location'];
  if (!currentSafe2Url) {
    // Check if directly redirected or already on landing page
    const locMatch = res1.body.match(/location\.replace\(["']([^"']+)["']\)|window\.location\s*=\s*["']([^"']+)["']/i);
    if (locMatch) {
      currentSafe2Url = locMatch[1] || locMatch[2];
    }
  }

  if (!currentSafe2Url) {
    // If it didn't redirect to safe2, check if page already has #go-link
    if (res1.body.includes('id="go-link"') || res1.body.includes("id='go-link'")) {
      log(`[Step 1] Direct landing on destination droplink page without safe2 hops.`);
    } else {
      throw new Error(`Step 1 failed: Expected redirect to safe2.php but got HTTP ${res1.statusCode}`);
    }
  }

  let lastBlogUrl = '';
  let hopCount = 0;
  const MAX_HOPS = 5;

  // Process intermediate safe2 publisher blog hops
  while (currentSafe2Url && hopCount < MAX_HOPS) {
    hopCount++;
    const safe2Referer = referrerSession.getReferrer();
    log(`[Hop #${hopCount}] Requesting safe2: ${currentSafe2Url} (Referer: ${safe2Referer || 'direct'})`);

    const safe2Headers = {
      'Cookie': cookieJar.getCookieString()
    };
    if (safe2Referer) {
      safe2Headers['Referer'] = safe2Referer;
    }

    const safe2Res = await makeRequest(currentSafe2Url, {
      method: 'GET',
      headers: safe2Headers
    }, proxyAgent, tracker);

    cookieJar.setFromHeaders(safe2Res.headers);
    referrerSession.navigate(currentSafe2Url, `safe2_hop_${hopCount}`);

    // Extract blog URL from redirect script
    const redirectInfo = extractRedirectUrlInfo(safe2Res.body);
    if (!redirectInfo || !redirectInfo.url) {
      log(`[Hop #${hopCount}] No script redirect found in safe2 response. Breaking hop loop.`);
      break;
    }

    const blogUrl = redirectInfo.url;
    lastBlogUrl = blogUrl;

    // Maintain realistic referrer landing on blog:
    // If safe2 redirected via Google/Bing search wrapper, the blog receives Google/Bing as referer.
    // If safe2 redirected directly, the blog receives currentSafe2Url as referer.
    if (redirectInfo.isGoogle) {
      referrerSession.setReferrer('https://www.google.com/', 'google_search_redirect');
    } else if (redirectInfo.isBing) {
      referrerSession.setReferrer('https://www.bing.com/', 'bing_search_redirect');
    } else {
      referrerSession.setReferrer(currentSafe2Url, 'safe2_direct_redirect');
    }

    const blogReferer = referrerSession.getReferrer();
    log(`[Hop #${hopCount}] Navigating to publisher article: ${blogUrl} (Referer: ${blogReferer || 'direct'})`);

    const blogHeaders = {
      'Cookie': cookieJar.getCookieString()
    };
    if (blogReferer) {
      blogHeaders['Referer'] = blogReferer;
    }

    // GET blog article
    const blogRes = await makeRequest(blogUrl, {
      method: 'GET',
      headers: blogHeaders
    }, proxyAgent, tracker);

    cookieJar.setFromHeaders(blogRes.headers);
    referrerSession.navigate(blogUrl, 'publisher_blog');

    // POST tp2 form submission on blog article
    log(`[Hop #${hopCount}] Submitting tp2=${token} form on blog... (Referer: ${referrerSession.getReferrer()})`);
    const postBody = `tp2=${encodeURIComponent(token)}`;
    const postRes = await makeRequest(blogUrl, {
      method: 'POST',
      body: postBody,
      headers: {
        'Referer': referrerSession.getReferrer(),
        'Cookie': cookieJar.getCookieString(),
        'Content-Type': 'application/x-www-form-urlencoded'
      }
    }, proxyAgent, tracker);

    cookieJar.setFromHeaders(postRes.headers);
    referrerSession.navigate(blogUrl, 'blog_tp2_posted');

    // Inspect returned HTML for next destination link
    const nextSafe2Match = postRes.body.match(/href=["'](https?:\/\/[^"']*safe2\.php[^"']*)["']/i);
    const droplinkDirectMatch = postRes.body.match(/href=["'](https?:\/\/[^"']*droplink\.[^"']*)["']/i);

    if (nextSafe2Match) {
      currentSafe2Url = nextSafe2Match[1];
      log(`[Hop #${hopCount}] Found next safe2 hop: ${currentSafe2Url}`);
    } else if (droplinkDirectMatch) {
      log(`[Hop #${hopCount}] Found return link to Droplink: ${droplinkDirectMatch[1]}`);
      currentSafe2Url = null;
    } else {
      log(`[Hop #${hopCount}] No further safe2 hops found. Ready to return to Droplink.`);
      currentSafe2Url = null;
    }
  }

  // Step 6: Return to Droplink with Blog Referer & Session Cookies
  const droplinkTargetUrl = `https://droplink.co/${token}`;
  const droplinkReferrer = referrerSession.getReferrer() || lastBlogUrl || null;
  log(`[Final Step] Returning to Droplink: ${droplinkTargetUrl} (Referer: ${droplinkReferrer || 'direct'})`);

  cookieJar.set('ab', '2'); // Ensure Adblock flag is set to 2 (Clean / Earning mode)

  const droplinkHeaders = {
    'Cookie': cookieJar.getCookieString()
  };
  if (droplinkReferrer) {
    droplinkHeaders['Referer'] = droplinkReferrer;
  }

  const droplinkPageRes = await makeRequest(droplinkTargetUrl, {
    method: 'GET',
    headers: droplinkHeaders
  }, proxyAgent, tracker);

  cookieJar.setFromHeaders(droplinkPageRes.headers);
  referrerSession.navigate(droplinkTargetUrl, 'droplink_final_page');

  // Extract #go-link form
  const formMatch = droplinkPageRes.body.match(/<form[^>]*id=["']go-link["'][^>]*>([\s\S]*?)<\/form>/i);
  if (!formMatch) {
    if (droplinkPageRes.body.includes('cf-browser-verification') || droplinkPageRes.body.includes('challenge-platform')) {
      throw new Error('Droplink returned Cloudflare challenge page');
    }
    throw new Error('Droplink final page did not contain #go-link form');
  }

  const formHtml = formMatch[1];
  const postParams = new URLSearchParams();
  const inputMatches = formHtml.matchAll(/<input[^>]*name=["']([^"']+)["'][^>]*value=["']([^"']*)["']/gi);
  for (const m of inputMatches) {
    postParams.append(m[1], m[2]);
  }

  // Extract timer / wait time (AdLinkFly uses 5s countdown on banner-page)
  const counterMatch = droplinkPageRes.body.match(/"counter_value"\s*:\s*"(\d+)"/);
  const waitSeconds = counterMatch ? parseInt(counterMatch[1], 10) : 5;
  const baseWaitMs = Math.max(5000, (waitSeconds + 1) * 1000);
  // Human-like jitter (+500ms to 1800ms) to ensure server time_diff check passes
  const waitJitter = Math.floor(Math.random() * 1300 + 500);
  const waitMs = baseWaitMs + waitJitter;

  log(`⏳ Waiting ${(waitMs / 1000).toFixed(1)}s (AdLinkFly timer counter + jitter)...`);
  await new Promise(resolve => setTimeout(resolve, waitMs));

  // Step 7: POST to /links/go (AJAX with full Chrome headers)
  log(`[Final Step] POSTing form to /links/go...`);
  const goPayload = postParams.toString();
  const goOrigin = new URL(droplinkTargetUrl).origin;
  const goRes = await makeRequest('https://droplink.co/links/go', {
    method: 'POST',
    body: goPayload,
    isAjax: true,
    headers: {
      'Origin': goOrigin,
      'Referer': droplinkTargetUrl,
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'Sec-Fetch-Dest': 'empty',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Site': 'same-origin',
      'Cookie': cookieJar.getCookieString()
    }
  }, proxyAgent, tracker);

  let jsonResult;
  try {
    jsonResult = JSON.parse(goRes.body);
  } catch (err) {
    throw new Error(`Droplink /links/go returned invalid JSON: ${goRes.body.substring(0, 200)}`);
  }

  log(`[Final Step] Droplink response:`, JSON.stringify(jsonResult));

  if (jsonResult.status !== 'success' || !jsonResult.url) {
    throw new Error(`Droplink error: ${jsonResult.message || 'Unknown response'}`);
  }

  // CRITICAL: Validate earning credit. Droplink returns "Go without Earn because proxy" or "Go without Earn because Not unique"
  const msg = (jsonResult.message || '').toLowerCase();
  if (msg.includes('without earn') || msg.includes('because proxy') || msg.includes('not unique') || !msg.includes('earning')) {
    throw new Error(`Droplink rejected earning credit: "${jsonResult.message}" (Proxy or duplicate IP)`);
  }

  const destinationUrl = jsonResult.url;
  const durationMs = Date.now() - startTime;
  const bandwidthKB = (tracker.bytes / 1024).toFixed(1);

  log(`🎉 SUCCESS! Resolved in ${(durationMs / 1000).toFixed(1)}s: ${destinationUrl} (Bandwidth: ${bandwidthKB} KB)`);

  const baseProxyDetails = options.context?.proxyDetails || {};
  const proxyDetails = {
    ...baseProxyDetails,
    ip: ipInfo.ip,
    country: ipInfo.country,
    countryCode: ipInfo.countryCode,
    city: ipInfo.city || '',
    source: proxyConfig ? proxyConfig.source : (baseProxyDetails.source || 'Direct'),
    sessionId: proxyConfig ? proxyConfig.sessionId : (baseProxyDetails.sessionId || ''),
    latencyMs: ipInfo.latencyMs || 0,
    bandwidthKB: parseFloat(bandwidthKB)
  };

  if (options.context) {
    options.context.proxyDetails = proxyDetails;
  }

  if (options.fullResult) {
    return {
      destinationUrl,
      url: destinationUrl,
      proxyDetails,
      durationMs,
      message: jsonResult.message,
      provider: 'droplink'
    };
  }

  return destinationUrl;
}

/**
 * Droplink Expander with session-level resilience against residential ISP filtering / EPROTO
 */
async function expandDroplink(shortlinkUrl, options = {}) {
  const maxSessionAttempts = 3;
  let lastError;
  for (let attempt = 1; attempt <= maxSessionAttempts; attempt++) {
    try {
      return await expandDroplinkSingle(shortlinkUrl, options);
    } catch (err) {
      lastError = err;
      const isComcastOrFilterError = err && err.message && (
        err.message.includes('EPROTO') ||
        err.message.includes('wrong version number') ||
        err.message.includes('SSL routines') ||
        err.message.includes('safebrowse') ||
        err.message.includes('warn.html') ||
        err.message.includes('ECONNRESET') ||
        err.message.includes('socket hang up') ||
        err.message.includes('Client network socket disconnected') ||
        err.message.includes('tlsv1 alert') ||
        err.message.includes('certificate')
      );
      if (isComcastOrFilterError && attempt < maxSessionAttempts) {
        if (options.debug) {
          console.log(`[Droplink] ⚠️ Session #${attempt} hit residential ISP filter/transport error (${err.message.slice(0, 80)}...). Rotating to fresh US residential session in 1.5s...`);
        }
        await new Promise(r => setTimeout(r, 1500));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

module.exports = {
  expandDroplink,
  isDroplink,
  extractToken
};
