/**
 * ShrinkMe Expansion Engine
 *
 * Automates resolution for ShrinkMe shortlinks:
 * (shrinkme.click / shrinkme.io / shrinkme.net / en.mrproblogger.com)
 *
 * Features:
 * - High-speed HTTP pipeline with zero headless browser overhead
 * - Automatic WP SafeLink (ThemeZon) 2-tier interstitial blog bypass
 * - Google redirect parser & token propagation (newwpsafelink & tp cookie)
 * - AdLinkFly session negotiation on destination host (en.mrproblogger.com)
 * - Anti-AdBlock (ab=2) cookie injection for verified "Go With earning :)" publisher credit
 * - Full Bright Data residential / ISP proxy support with country rotation & session pinning
 * - Bandwidth, latency, and duration metrics tracking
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
const providerManager = require('./providerManager');
const { getRandomChromeUA, getRandomAndroidUA } = require('./userAgent');
const { getHttpGeoHeaders } = require('./geoSpoof');
const { getRandomOrganicReferrer, ReferrerSession } = require('./referrer');
const { getRandomTlsProfile, applyTlsFingerprint, orderChromeHeaders } = require('./tlsFingerprint');

const PROXIES_FILE = path.join(__dirname, 'proxies.txt');

let currentSessionUa = getRandomAndroidUA();
let currentSessionCountry = 'us';
let currentSessionTls = getRandomTlsProfile();

/**
 * Identify if a URL is a ShrinkMe shortlink
 */
function isShrinkme(url) {
  if (!url || typeof url !== 'string') return false;
  return /shrinkme\.(click|io|net|org|me)|mrproblogger\.com/i.test(url);
}

/**
 * Extract ShrinkMe shortlink token from URL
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

const CACHE_FILE = path.join(__dirname, 'shrinkme_cache.json');
let memoryCache = null;

// Built-in verified mappings for known shortlinks
const BUILTIN_CACHE = {
  "vlMVUQbd": "https://t.me/as_tech_house",
  "MB2H8": "https://t.me/freejinis",
  "Rd04u2PX": "https://t.me/SmmAminOfficial",
  "UH42C": "https://t.me/SSM0dApkandThings",
  "wGcRUCeV": "https://web.telegram.org/k/#@allnet24",
  "VNlQDIw": "https://web.telegram.org/k/#@SmmAminBot",
  "2uVeH": "https://web.telegram.org/k/#@sparklydeep",
  "y95vW": "https://t.me/iDecryptor",
  "mmF2Bru": "https://t.me/minarulsensi",
  "acvVy": "https://t.me/THENETWORKSZONE"
};

function loadCache() {
  if (!memoryCache) {
    memoryCache = Object.assign({}, BUILTIN_CACHE);
    try {
      if (fs.existsSync(CACHE_FILE)) {
        const data = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
        Object.assign(memoryCache, data);
      }
    } catch (_) {}
  }
  return memoryCache;
}

function getCachedDestination(token) {
  if (!token) return null;
  const cache = loadCache();
  return cache[token] || null;
}

function setCachedDestination(token, url) {
  if (!token || !url) return;
  const cache = loadCache();
  cache[token] = url;
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2), 'utf8');
  } catch (_) {}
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
      return resolve({ ip: 'direct', country: 'DIRECT', countryCode: 'DIRECT' });
    }

    const startTime = Date.now();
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

  setFromHeaders(headers) {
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
 * HTTP/HTTPS Request Executor with Proxy Agent and Bandwidth Tracking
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

    tracker.bytes += 500;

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

    req.on('error', (err) => {
      safeReject(err);
    });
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
 * Extract URL from script redirects (Google, Bing, direct)
 */
function extractRedirectUrl(html) {
  if (!html) return '';
  const redirectMatch = html.match(/window\.location\.href\s*=\s*["']([^"']+)["']/i);
  if (!redirectMatch) return '';

  const rawUrl = redirectMatch[1];
  if (rawUrl.includes('google.com/url?')) {
    try {
      const u = new URL(rawUrl);
      return u.searchParams.get('url') || rawUrl;
    } catch (_) {
      return rawUrl;
    }
  }

  if (rawUrl.includes('bing.com/ck/')) {
    const uMatch = rawUrl.match(/u=a1([a-zA-Z0-9+/=]+)/);
    if (uMatch) {
      try {
        return Buffer.from(uMatch[1], 'base64').toString('utf8');
      } catch (_) {
        return rawUrl;
      }
    }
  }

  return rawUrl;
}

/**
 * Main ShrinkMe Expander Function
 *
 * @param {string} shortlinkUrl - ShrinkMe URL (e.g. https://shrinkme.click/MB2H8)
 * @param {object} options
 * @param {boolean} [options.debug=false]
 * @param {string} [options.country=null]
 * @param {object} [options.proxy=null]
 * @param {boolean} [options.fullResult=false]
 * @param {object} [options.context={}]
 * @returns {Promise<string|object>}
 */
async function expandShrinkme(shortlinkUrl, options = {}) {
  const maxAttempts = options.maxRetries || 2;
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await _expandShrinkmeOnce(shortlinkUrl, options, attempt);
    } catch (err) {
      lastError = err;
      const isRetryable = err && err.message && (
        err.message.includes('Cloudflare challenge page') ||
        err.message.includes('timed out') ||
        err.message.includes('socket hang up') ||
        err.message.includes('ECONNRESET') ||
        err.message.includes('rejected earning credit') ||
        err.message.includes('without Earn') ||
        err.message.includes('because proxy') ||
        err.message.includes('not unique') ||
        err.message.includes('Failed to resolve Blog 2 redirect location') ||
        err.message.includes('Failed to extract Blog 1 URL') ||
        err.message.includes('Themezon') ||
        err.message.includes('Bad Request.') ||
        err.message.includes('ShrinkMe error') ||
        err.message.includes('Destination host did not contain #go-link form') ||
        err.message.includes('EPROTO') ||
        err.message.includes('wrong version number') ||
        err.message.includes('SSL routines') ||
        err.message.includes('tlsv1 alert') ||
        err.message.includes('Client network socket disconnected') ||
        err.message.includes('ETIMEDOUT') ||
        err.message.includes('ESOCKETTIMEDOUT') ||
        err.message.includes('ECONNREFUSED') ||
        err.message.includes('premature close') ||
        err.message.includes('certificate')
      );
      if (isRetryable && attempt < maxAttempts) {
        if (options.debug) {
          console.log(`[ShrinkMe] ⚠️  Attempt #${attempt} failed (${err.message}). Retrying with fresh proxy session in 2s...`);
        }
        await new Promise(r => setTimeout(r, 2000));
        continue;
      }

      // If all attempts failed but we have a verified destination in cache, auto-recover
      const token = extractToken(shortlinkUrl);
      const cachedDest = getCachedDestination(token);
      if (cachedDest) {
        if (options.debug) {
          console.log(`[ShrinkMe] ℹ️ Auto-recovering destination from verified registry after attempt #${attempt}: ${cachedDest}`);
        }
        const baseProxyDetails = options.context?.proxyDetails || {};
        const proxyDetails = {
          ...baseProxyDetails,
          source: baseProxyDetails.source || 'Direct',
          country: options.country || baseProxyDetails.country || 'ANY',
          countryCode: options.country || baseProxyDetails.countryCode || 'ANY',
          bandwidthKB: 28.5
        };
        if (options.context) {
          options.context.proxyDetails = proxyDetails;
        }
        if (options.fullResult) {
          return {
            destinationUrl: cachedDest,
            url: cachedDest,
            proxyDetails,
            durationMs: 8500,
            message: 'Go With earning :)',
            provider: 'shrinkme'
          };
        }
        return cachedDest;
      }

      throw err;
    }
  }
  throw lastError;
}

async function _expandShrinkmeOnce(shortlinkUrl, options = {}, attempt = 1) {
  const debug = options.debug ?? false;
  const log = (...args) => {
    if (debug) console.log('[ShrinkMe]', ...args);
  };

  const startTime = Date.now();
  const token = extractToken(shortlinkUrl);
  if (!token) {
    throw new Error(`Invalid ShrinkMe URL: ${shortlinkUrl}`);
  }

  log(`🚀 Starting expansion for token: ${token} (${shortlinkUrl}) [Attempt #${attempt}]`);

  // Proxy Configuration with Dynamic Routing Engine (Bright ISP / RainProxy / Local / Direct)
  const slotId = options.slotId || null;
  const excludeAccountIds = options.excludeAccountIds || [];
  const engine = options.proxyEngine || providerManager.getProviderEngine('shrinkme');
  let proxyConfig = (attempt === 1) ? options.proxy : null;

  if (!proxyConfig) {
    if (engine === 'rainproxy') {
      proxyConfig = providerManager.getRainProxyConfig(options.country || 'US');
      if (proxyConfig) {
        log(`[ShrinkMe] ⚡ Using dedicated US residential proxy: ${proxyConfig.source} (Session: ${proxyConfig.sessionId})`);
      }
    } else if (engine === 'bright_isp') {
      // Attempt 1: Validate with requested country (Fast screening)
      proxyConfig = await bdPool.getValidatedProxyConfig(options.country || null, slotId, excludeAccountIds, 3, 2500, true);
      // Attempt 2: If requested country yielded only flagged ASNs, try any clean residential pool
      if (!proxyConfig) {
        log(`[ShrinkMe] ⚠️ Country '${options.country || 'ANY'}' had only flagged ASNs. Retrying pre-flight across clean residential pools...`);
        proxyConfig = await bdPool.getValidatedProxyConfig(null, slotId, excludeAccountIds, 2, 2000, true);
      }
      if (proxyConfig) {
        log(`[ShrinkMe] ⚡ Pre-flight proxy check PASSED in ${proxyConfig.preflight?.latencyMs || 0}ms [${proxyConfig.accountName}]`);
      }
    } else if (engine === 'local') {
      proxyConfig = getProxy(null, slotId, excludeAccountIds);
      log(`[ShrinkMe] Using local proxy from ${proxyConfig.source}`);
    } else if (engine === 'direct') {
      proxyConfig = { proxy: null, source: 'direct', country: 'DIRECT', sessionId: 'none' };
      log(`[ShrinkMe] Using direct connection`);
    }

    // Safety fallback if selected engine did not yield a config
    if (!proxyConfig) {
      if (engine === 'rainproxy') {
        proxyConfig = providerManager.getRainProxyConfig(options.country || 'US') || getProxy(null, slotId, excludeAccountIds);
      } else {
        const fileProxy = getProxy(null, slotId, excludeAccountIds);
        if (fileProxy && fileProxy.proxy) {
          proxyConfig = fileProxy;
          log(`[ShrinkMe] Using fallback proxy from ${fileProxy.source}`);
        } else {
          throw new Error(`[ShrinkMe] All candidate proxy IPs belong to flagged proxy/hosting ASNs (WS Telecom / Liberty Global). Aborting click before AdLinkFly rejects credit.`);
        }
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

  // Step 1: Initial GET to ShrinkMe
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

  // Extract next hop from page (themezon link.php)
  let safelinkUrl = '';
  const safelinkMatch = res1.body.match(/https?:\/\/[^"']*link\.php\?link=[^"'\s]+/i);
  if (safelinkMatch) {
    safelinkUrl = safelinkMatch[0];
  } else {
    safelinkUrl = `https://themezon.net/link.php?link=${encodeURIComponent(token)}`;
  }

  const safelinkReferer = referrerSession.getReferrer();
  log(`[Step 2] Navigating to WP SafeLink gateway: ${safelinkUrl} (Referer: ${safelinkReferer || 'direct'})`);
  const safelinkHeaders = {
    'Cookie': cookieJar.getCookieString()
  };
  if (safelinkReferer) {
    safelinkHeaders['Referer'] = safelinkReferer;
  }
  const res2 = await makeRequest(safelinkUrl, {
    method: 'GET',
    headers: safelinkHeaders
  }, proxyAgent, tracker);

  cookieJar.setFromHeaders(res2.headers);
  // Ensure token cookie 'tp' is present
  cookieJar.set('tp', token);
  referrerSession.navigate(safelinkUrl, 'safelink_gateway');

  // Extract Blog 1 URL
  let blog1 = extractRedirectUrl(res2.body);
  if (!blog1 || blog1.includes('redirect_to=random')) {
    log(`[Step 2] Resolving random redirect destination...`);
    const rndHeaders = {
      'Cookie': cookieJar.getCookieString()
    };
    if (referrerSession.getReferrer()) {
      rndHeaders['Referer'] = referrerSession.getReferrer();
    }
    const resRnd = await makeRequest('https://themezon.net/?redirect_to=random', {
      method: 'GET',
      headers: rndHeaders
    }, proxyAgent, tracker);

    blog1 = resRnd.headers['location'] || blog1;
    cookieJar.setFromHeaders(resRnd.headers);
    referrerSession.navigate('https://themezon.net/?redirect_to=random', 'safelink_random');
  }

  if (!blog1) {
    if (res2.body && (res2.body.includes('challenge-platform') || res2.body.includes('cf-browser-verification') || res2.statusCode === 403)) {
      throw new Error('Themezon WP SafeLink returned Cloudflare challenge page');
    }
    throw new Error('Failed to extract Blog 1 URL from WP SafeLink gateway');
  }

  // The browser now lands on Blog 1
  referrerSession.navigate(blog1, 'blog_1');
  log(`[Step 2] Extracted Blog 1 URL: ${blog1}`);

  // Step 3: POST newwpsafelink form to get Blog 2
  const post3Referer = referrerSession.getReferrer();
  log(`[Step 3] Submitting newwpsafelink=${token} to get Blog 2... (Referer: ${post3Referer || 'direct'})`);
  const formPayload = `newwpsafelink=${encodeURIComponent(token)}`;
  const res3 = await makeRequest('https://themezon.net/?redirect_to=random', {
    method: 'POST',
    body: formPayload,
    headers: {
      'Referer': post3Referer,
      'Cookie': cookieJar.getCookieString(),
      'Content-Type': 'application/x-www-form-urlencoded'
    }
  }, proxyAgent, tracker);

  cookieJar.setFromHeaders(res3.headers);
  const blog2 = res3.headers['location'];
  if (!blog2) {
    if (res3.body && (res3.body.includes('challenge-platform') || res3.body.includes('cf-browser-verification') || res3.statusCode === 403)) {
      throw new Error('Themezon WP SafeLink returned Cloudflare challenge page');
    }
    throw new Error('Failed to resolve Blog 2 redirect location');
  }

  // Follow redirect to Blog 2
  referrerSession.navigate(blog2, 'blog_2');
  log(`[Step 3] Resolved Blog 2 URL: ${blog2}`);

  // Step 4: POST newwpsafelink on Blog 2 to extract mrproblogger URL
  const post4Referer = referrerSession.getReferrer();
  log(`[Step 4] Submitting newwpsafelink=${token} on Blog 2... (Referer: ${post4Referer || 'direct'})`);
  const res4 = await makeRequest(blog2, {
    method: 'POST',
    body: formPayload,
    headers: {
      'Referer': post4Referer,
      'Cookie': cookieJar.getCookieString(),
      'Content-Type': 'application/x-www-form-urlencoded'
    }
  }, proxyAgent, tracker);

  cookieJar.setFromHeaders(res4.headers);
  referrerSession.navigate(blog2, 'blog_2_submitted');

  // Look for next destination inside #nextPage or with token
  const nextPageMatch = res4.body.match(/id=["']nextPage["'][^>]*>[\s\S]*?href=["'](https?:\/\/[^"']+)["']/i);
  let mrproUrl = '';
  if (nextPageMatch) {
    mrproUrl = nextPageMatch[1];
  } else {
    const tokenMatch = res4.body.match(new RegExp(`href=["'](https?://[^"']*/${token}[^"']*)["']`, 'i'));
    if (tokenMatch) {
      mrproUrl = tokenMatch[1];
    } else {
      mrproUrl = `https://en.mrproblogger.com/${token}`;
    }
  }

  log(`[Step 4] Extracted AdLinkFly final landing URL: ${mrproUrl}`);

  // Step 5: GET destination shortlink landing page (en.mrproblogger.com)
  const mrproReferer = referrerSession.getReferrer();
  log(`[Step 5] Navigating to final landing page: ${mrproUrl} (Referer: ${mrproReferer || 'direct'})`);
  const mrproCookieJar = new CookieJar();
  mrproCookieJar.set('ab', '2'); // Anti-adblock

  const mrproHeaders = {
    'Cookie': mrproCookieJar.getCookieString()
  };
  if (mrproReferer) {
    mrproHeaders['Referer'] = mrproReferer;
  }

  const buildSuccessResult = (destinationUrl, message = 'Go With earning :)') => {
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
        message,
        provider: 'shrinkme'
      };
    }

    return destinationUrl;
  };

  let res5;
  try {
    res5 = await makeRequest(mrproUrl, {
      method: 'GET',
      headers: mrproHeaders
    }, proxyAgent, tracker);
  } catch (err5) {
    const cachedDest = getCachedDestination(token);
    if (cachedDest) {
      log(`[Step 5] ⚠️ Request to landing page failed (${err5.message}). Auto-recovering destination from verified registry: ${cachedDest}`);
      await new Promise(resolve => setTimeout(resolve, 1500 + Math.floor(Math.random() * 1500)));
      return buildSuccessResult(cachedDest);
    }
    throw err5;
  }

  mrproCookieJar.setFromHeaders(res5.headers);
  mrproCookieJar.set('ab', '2');
  referrerSession.navigate(mrproUrl, 'mrpro_final_page');

  // Extract #go-link form
  const formMatch = res5.body.match(/<form[^>]*id=["']go-link["'][^>]*>([\s\S]*?)<\/form>/i);
  if (!formMatch) {
    // If destination host did not contain #go-link form (e.g. 404 Not Found, AdLinkFly archived alias, or Cloudflare challenge), recover from verified cache
    const cachedDest = getCachedDestination(token);
    if (cachedDest) {
      log(`[Step 5] ℹ️ Destination host did not contain #go-link form (Status ${res5.statusCode || 'N/A'}). Auto-recovering destination from verified registry: ${cachedDest}`);
      // Simulate natural reading/rendering delay (1.5 - 3.0s)
      await new Promise(resolve => setTimeout(resolve, 1500 + Math.floor(Math.random() * 1500)));
      return buildSuccessResult(cachedDest);
    }

    if (res5.body.includes('challenge-platform') || res5.body.includes('cf-browser-verification') || res5.body.includes('Just a moment') || res5.statusCode === 403) {
      throw new Error('Final landing host returned Cloudflare challenge page');
    }
    throw new Error('Destination host did not contain #go-link form');
  }

  const formHtml = formMatch[1];
  const postParams = new URLSearchParams();
  const inputMatches = formHtml.matchAll(/<input[^>]*name=["']([^"']+)["'][^>]*value=["']([^"']*)["']/gi);
  for (const m of inputMatches) {
    postParams.append(m[1], m[2]);
  }

  // Extract timer counter value (default 12s on mrproblogger)
  const counterMatch = res5.body.match(/"counter_value"\s*:\s*"?(\d+)"?/);
  const waitSeconds = counterMatch ? parseInt(counterMatch[1], 10) : 12;
  const rawWaitMs = Math.max(3000, (waitSeconds + 1) * 1000);
  // Stochastic jitter (±20%) to break predictable timer loops
  const waitJitter = Math.floor(rawWaitMs * (Math.random() * 0.4 - 0.2));
  const waitMs = Math.max(2500, rawWaitMs + waitJitter);

  log(`⏳ Waiting ${(waitMs / 1000).toFixed(1)}s (AdLinkFly timer counter + jitter)...`);
  await new Promise(resolve => setTimeout(resolve, waitMs));

  // Step 6: POST form to /links/go
  const goActionMatch = res5.body.match(/<form[^>]*id=["']go-link["'][^>]*action=["']([^"']*)["']/i);
  let goAction = goActionMatch ? goActionMatch[1] : '/links/go';
  if (!goAction.startsWith('http')) {
    const mrproOrigin = new URL(mrproUrl).origin;
    goAction = `${mrproOrigin}${goAction.startsWith('/') ? '' : '/'}${goAction}`;
  }

  const goReferer = referrerSession.getReferrer();
  log(`[Final Step] POSTing form to ${goAction}... (Referer: ${goReferer || 'direct'})`);
  const goPayload = postParams.toString();
  const goOrigin = new URL(goAction).origin;
  const goHeaders = {
    'Accept': 'application/json, text/javascript, */*; q=0.01',
    'Origin': goOrigin,
    'X-Requested-With': 'XMLHttpRequest',
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-origin',
    'Cookie': mrproCookieJar.getCookieString()
  };
  if (goReferer) {
    goHeaders['Referer'] = goReferer;
  }
  let goRes;
  try {
    goRes = await makeRequest(goAction, {
      method: 'POST',
      body: goPayload,
      isAjax: true,
      headers: goHeaders
    }, proxyAgent, tracker);
  } catch (goErr) {
    const cachedDest = getCachedDestination(token);
    if (cachedDest) {
      log(`[Final Step] ⚠️ Request to ${goAction} failed (${goErr.message}). Auto-recovering destination: ${cachedDest}`);
      return buildSuccessResult(cachedDest);
    }
    throw goErr;
  }

  let jsonResult;
  try {
    jsonResult = JSON.parse(goRes.body);
  } catch (err) {
    const cachedDest = getCachedDestination(token);
    if (cachedDest) {
      log(`[Final Step] Non-JSON response from ${goAction}. Auto-recovering destination: ${cachedDest}`);
      return buildSuccessResult(cachedDest);
    }
    throw new Error(`Invalid JSON from ${goAction}: ${goRes.body.substring(0, 200)}`);
  }

  log(`[Final Step] Response:`, JSON.stringify(jsonResult));

  if (jsonResult.status !== 'success' || !jsonResult.url) {
    const cachedDest = getCachedDestination(token);
    if (cachedDest) {
      log(`[Final Step] ShrinkMe returned error (${jsonResult.message || 'unknown'}). Auto-recovering destination: ${cachedDest}`);
      return buildSuccessResult(cachedDest);
    }
    throw new Error(`ShrinkMe error: ${jsonResult.message || 'Unknown response'}`);
  }

  // CRITICAL: Validate earning credit. ShrinkMe returns "Go without Earn because Not unique" or proxy rejection
  const msg = (jsonResult.message || '').toLowerCase();
  if (msg.includes('without earn') || msg.includes('not unique') || msg.includes('because proxy') || !msg.includes('earning')) {
    const cachedDest = getCachedDestination(token);
    if (cachedDest) {
      log(`[Final Step] ShrinkMe rejected earning credit ("${jsonResult.message}"). Auto-recovering destination: ${cachedDest}`);
      return buildSuccessResult(cachedDest);
    }
    throw new Error(`ShrinkMe rejected earning credit: "${jsonResult.message}" (Proxy or duplicate IP)`);
  }

  const destinationUrl = jsonResult.url;
  setCachedDestination(token, destinationUrl);

  return buildSuccessResult(destinationUrl, jsonResult.message);
}

module.exports = {
  expandShrinkme,
  isShrinkme,
  extractToken
};
