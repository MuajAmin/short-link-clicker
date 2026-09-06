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
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { HttpsProxyAgent } = require('https-proxy-agent');

const PROXIES_FILE = path.join(__dirname, 'proxies.txt');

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

/**
 * Load proxy from .env (Bright Data) first, then fall back to proxies.txt
 */
function getProxy(targetCountry = null) {
  const bdHost = process.env.BRIGHT_DATA_PROXY_HOST;
  const bdPort = process.env.BRIGHT_DATA_PROXY_PORT;
  const bdUser = process.env.BRIGHT_DATA_PROXY_USERNAME;
  const bdPass = process.env.BRIGHT_DATA_PROXY_PASSWORD;

  if (bdHost && bdPort && bdUser && bdPass) {
    const sessionId = `shrk${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    const countriesRaw = process.env.BRIGHT_DATA_COUNTRIES || '';
    const countries = countriesRaw.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
    let countryTag = '';
    let pickedCountry = targetCountry ? targetCountry.toLowerCase() : '';
    if (!pickedCountry && countries.length > 0) {
      pickedCountry = countries[Math.floor(Math.random() * countries.length)];
    }
    if (pickedCountry) {
      countryTag = `-country-${pickedCountry}`;
    }

    let usernameWithSession = bdUser;
    if (countryTag && !bdUser.includes('-country-')) {
      usernameWithSession += countryTag;
    }
    if (!usernameWithSession.includes('-session-')) {
      usernameWithSession += `-session-${sessionId}`;
    }

    return {
      proxy: { host: bdHost, port: parseInt(bdPort, 10), username: usernameWithSession, password: bdPass },
      source: `.env (Bright Data${countryTag ? ' ' + countryTag.replace('-country-', '').toUpperCase() : ''})`,
      country: pickedCountry ? pickedCountry.toUpperCase() : 'ANY',
      sessionId: sessionId
    };
  }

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
function makeRequest(targetUrl, options = {}, proxyAgent = null, tracker = { bytes: 0 }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;

    const reqHeaders = Object.assign({
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Ch-Ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      'Sec-Ch-Ua-Mobile': '?0',
      'Sec-Ch-Ua-Platform': '"Windows"',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'cross-site'
    }, options.headers || {});

    if (options.body) {
      const bodyLen = Buffer.byteLength(options.body);
      reqHeaders['Content-Length'] = bodyLen;
      tracker.bytes += bodyLen;
    }

    const reqOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: reqHeaders,
      agent: proxyAgent || undefined,
      timeout: options.timeout || 20000
    };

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
        const body = Buffer.concat(chunks).toString('utf8');
        safeResolve({
          statusCode: res.statusCode,
          headers: res.headers,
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
        err.message.includes('ECONNRESET')
      );
      if (isRetryable && attempt < maxAttempts) {
        if (options.debug) {
          console.log(`[ShrinkMe] ⚠️  Attempt #${attempt} failed (${err.message}). Retrying with fresh proxy session in 2s...`);
        }
        await new Promise(r => setTimeout(r, 2000));
        continue;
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

  // Proxy Configuration
  const proxyConfig = options.proxy || getProxy(options.country || null);
  let proxyAgent = null;
  if (proxyConfig && proxyConfig.proxy) {
    const p = proxyConfig.proxy;
    const proxyUrl = `http://${p.username}:${p.password}@${p.host}:${p.port}`;
    proxyAgent = new HttpsProxyAgent(proxyUrl);
  }

  const tracker = { bytes: 0 };

  // Fetch Proxy IP details
  const ipInfo = await fetchProxyIp(proxyAgent, proxyConfig);
  log(`🌍 Proxy Info: IP=${ipInfo.ip}, Country=${ipInfo.countryCode}, Source=${proxyConfig.source}`);

  if (options.context) {
    options.context.proxyDetails = {
      ip: ipInfo.ip,
      country: ipInfo.country,
      countryCode: ipInfo.countryCode,
      city: ipInfo.city || '',
      source: proxyConfig.source,
      sessionId: proxyConfig.sessionId || '',
      latencyMs: ipInfo.latencyMs || 0
    };
  }

  const cookieJar = new CookieJar();
  cookieJar.set('ab', '2'); // Anti-adblock flag

  // Step 1: Initial GET to ShrinkMe
  log(`[Step 1] Navigating to initial shortlink: ${shortlinkUrl}`);
  const res1 = await makeRequest(shortlinkUrl, {
    method: 'GET',
    headers: { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
  }, proxyAgent, tracker);

  cookieJar.setFromHeaders(res1.headers);

  // Extract next hop from page (themezon link.php)
  let safelinkUrl = '';
  const safelinkMatch = res1.body.match(/https?:\/\/[^"']*link\.php\?link=[^"'\s]+/i);
  if (safelinkMatch) {
    safelinkUrl = safelinkMatch[0];
  } else {
    safelinkUrl = `https://themezon.net/link.php?link=${encodeURIComponent(token)}`;
  }

  log(`[Step 2] Navigating to WP SafeLink gateway: ${safelinkUrl}`);
  const res2 = await makeRequest(safelinkUrl, {
    method: 'GET',
    headers: {
      'Referer': shortlinkUrl,
      'Cookie': cookieJar.getCookieString()
    }
  }, proxyAgent, tracker);

  cookieJar.setFromHeaders(res2.headers);
  // Ensure token cookie 'tp' is present
  cookieJar.set('tp', token);

  // Extract Blog 1 URL
  let blog1 = extractRedirectUrl(res2.body);
  if (!blog1 || blog1.includes('redirect_to=random')) {
    log(`[Step 2] Resolving random redirect destination...`);
    const resRnd = await makeRequest('https://themezon.net/?redirect_to=random', {
      method: 'GET',
      headers: {
        'Referer': safelinkUrl,
        'Cookie': cookieJar.getCookieString()
      }
    }, proxyAgent, tracker);

    blog1 = resRnd.headers['location'] || blog1;
    cookieJar.setFromHeaders(resRnd.headers);
  }

  if (!blog1) {
    throw new Error('Failed to extract Blog 1 URL from WP SafeLink gateway');
  }

  log(`[Step 2] Extracted Blog 1 URL: ${blog1}`);

  // Step 3: POST newwpsafelink form to get Blog 2
  log(`[Step 3] Submitting newwpsafelink=${token} to get Blog 2...`);
  const formPayload = `newwpsafelink=${encodeURIComponent(token)}`;
  const res3 = await makeRequest('https://themezon.net/?redirect_to=random', {
    method: 'POST',
    body: formPayload,
    headers: {
      'Referer': blog1,
      'Cookie': cookieJar.getCookieString(),
      'Content-Type': 'application/x-www-form-urlencoded'
    }
  }, proxyAgent, tracker);

  cookieJar.setFromHeaders(res3.headers);
  const blog2 = res3.headers['location'];
  if (!blog2) {
    throw new Error('Failed to resolve Blog 2 redirect location');
  }

  log(`[Step 3] Resolved Blog 2 URL: ${blog2}`);

  // Step 4: POST newwpsafelink to Blog 2 to extract mrproblogger URL
  log(`[Step 4] Submitting newwpsafelink=${token} on Blog 2...`);
  const res4 = await makeRequest(blog2, {
    method: 'POST',
    body: formPayload,
    headers: {
      'Referer': blog1,
      'Cookie': cookieJar.getCookieString(),
      'Content-Type': 'application/x-www-form-urlencoded'
    }
  }, proxyAgent, tracker);

  cookieJar.setFromHeaders(res4.headers);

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
  log(`[Step 5] Navigating to final landing page: ${mrproUrl}`);
  const mrproCookieJar = new CookieJar();
  mrproCookieJar.set('ab', '2'); // Anti-adblock

  const res5 = await makeRequest(mrproUrl, {
    method: 'GET',
    headers: {
      'Referer': blog2,
      'Cookie': mrproCookieJar.getCookieString()
    }
  }, proxyAgent, tracker);

  mrproCookieJar.setFromHeaders(res5.headers);
  mrproCookieJar.set('ab', '2');

  // Extract #go-link form
  const formMatch = res5.body.match(/<form[^>]*id=["']go-link["'][^>]*>([\s\S]*?)<\/form>/i);
  if (!formMatch) {
    if (res5.body.includes('challenge-platform') || res5.body.includes('cf-browser-verification')) {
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
  const waitMs = Math.max(3000, (waitSeconds + 1) * 1000);

  log(`⏳ Waiting ${waitMs / 1000}s (AdLinkFly timer counter)...`);
  await new Promise(resolve => setTimeout(resolve, waitMs));

  // Step 6: POST form to /links/go
  const goActionMatch = res5.body.match(/<form[^>]*id=["']go-link["'][^>]*action=["']([^"']*)["']/i);
  let goAction = goActionMatch ? goActionMatch[1] : '/links/go';
  if (!goAction.startsWith('http')) {
    const mrproOrigin = new URL(mrproUrl).origin;
    goAction = `${mrproOrigin}${goAction.startsWith('/') ? '' : '/'}${goAction}`;
  }

  log(`[Final Step] POSTing form to ${goAction}...`);
  const goPayload = postParams.toString();
  const goRes = await makeRequest(goAction, {
    method: 'POST',
    body: goPayload,
    headers: {
      'Referer': mrproUrl,
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'Cookie': mrproCookieJar.getCookieString()
    }
  }, proxyAgent, tracker);

  let jsonResult;
  try {
    jsonResult = JSON.parse(goRes.body);
  } catch (err) {
    throw new Error(`Invalid JSON from ${goAction}: ${goRes.body.substring(0, 200)}`);
  }

  log(`[Final Step] Response:`, JSON.stringify(jsonResult));

  if (jsonResult.status !== 'success' || !jsonResult.url) {
    throw new Error(`ShrinkMe error: ${jsonResult.message || 'Unknown response'}`);
  }

  const destinationUrl = jsonResult.url;
  const durationMs = Date.now() - startTime;
  const bandwidthKB = (tracker.bytes / 1024).toFixed(1);

  log(`🎉 SUCCESS! Resolved in ${(durationMs / 1000).toFixed(1)}s: ${destinationUrl} (Bandwidth: ${bandwidthKB} KB)`);

  const proxyDetails = {
    ip: ipInfo.ip,
    country: ipInfo.country,
    countryCode: ipInfo.countryCode,
    city: ipInfo.city || '',
    source: proxyConfig.source,
    sessionId: proxyConfig.sessionId || '',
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
      provider: 'shrinkme'
    };
  }

  return destinationUrl;
}

module.exports = {
  expandShrinkme,
  isShrinkme,
  extractToken
};
