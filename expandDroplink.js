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
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { HttpsProxyAgent } = require('https-proxy-agent');

const PROXIES_FILE = path.join(__dirname, 'proxies.txt');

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

/**
 * Load proxy from .env (Bright Data) first, then fall back to proxies.txt
 */
function getProxy(targetCountry = null) {
  const bdHost = process.env.BRIGHT_DATA_PROXY_HOST;
  const bdPort = process.env.BRIGHT_DATA_PROXY_PORT;
  const bdUser = process.env.BRIGHT_DATA_PROXY_USERNAME;
  const bdPass = process.env.BRIGHT_DATA_PROXY_PASSWORD;

  if (bdHost && bdPort && bdUser && bdPass) {
    const sessionId = `drop${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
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

    tracker.bytes += 500; // approximate headers byte size

    const req = lib.request(reqOptions, (res) => {
      const chunks = [];
      res.on('data', c => {
        chunks.push(c);
        tracker.bytes += c.length;
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: body
        });
      });
    });

    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Request to ${targetUrl} timed out after ${options.timeout || 20000}ms`));
    });

    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

/**
 * Extract blog destination URL from script redirects (Google, Bing, or direct)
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
async function expandDroplink(shortlinkUrl, options = {}) {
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

  // Proxy Configuration
  const proxyConfig = options.proxy || getProxy(options.country || null);
  let proxyAgent = null;
  if (proxyConfig && proxyConfig.proxy) {
    const p = proxyConfig.proxy;
    const proxyUrl = `http://${p.username}:${p.password}@${p.host}:${p.port}`;
    proxyAgent = new HttpsProxyAgent(proxyUrl);
  }

  // Track network bandwidth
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
  // Set anti-adblock cookie early
  cookieJar.set('ab', '2');

  // Step 1: Initial GET to shortlink (Droplink)
  log(`[Step 1] Navigating to initial shortlink: ${shortlinkUrl}`);
  const res1 = await makeRequest(shortlinkUrl, {
    method: 'GET',
    headers: { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
  }, proxyAgent, tracker);

  cookieJar.setFromHeaders(res1.headers);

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
    log(`[Hop #${hopCount}] Requesting safe2: ${currentSafe2Url}`);

    const safe2Res = await makeRequest(currentSafe2Url, {
      method: 'GET',
      headers: {
        'Referer': lastBlogUrl || shortlinkUrl,
        'Cookie': cookieJar.getCookieString()
      }
    }, proxyAgent, tracker);

    cookieJar.setFromHeaders(safe2Res.headers);

    // Extract blog URL from redirect script
    const blogUrl = extractRedirectUrl(safe2Res.body);
    if (!blogUrl) {
      log(`[Hop #${hopCount}] No script redirect found in safe2 response. Breaking hop loop.`);
      break;
    }

    lastBlogUrl = blogUrl;
    log(`[Hop #${hopCount}] Navigating to publisher article: ${blogUrl}`);

    // GET blog article
    const blogRes = await makeRequest(blogUrl, {
      method: 'GET',
      headers: {
        'Referer': 'https://www.google.com/',
        'Cookie': cookieJar.getCookieString()
      }
    }, proxyAgent, tracker);

    cookieJar.setFromHeaders(blogRes.headers);

    // POST tp2 form submission on blog article
    log(`[Hop #${hopCount}] Submitting tp2=${token} form on blog...`);
    const postBody = `tp2=${encodeURIComponent(token)}`;
    const postRes = await makeRequest(blogUrl, {
      method: 'POST',
      body: postBody,
      headers: {
        'Referer': blogUrl,
        'Cookie': cookieJar.getCookieString(),
        'Content-Type': 'application/x-www-form-urlencoded'
      }
    }, proxyAgent, tracker);

    cookieJar.setFromHeaders(postRes.headers);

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
  log(`[Final Step] Returning to Droplink: ${droplinkTargetUrl} (Referer: ${lastBlogUrl || 'direct'})`);

  cookieJar.set('ab', '2'); // Ensure Adblock flag is set to 2 (Clean / Earning mode)

  const droplinkPageRes = await makeRequest(droplinkTargetUrl, {
    method: 'GET',
    headers: {
      'Referer': lastBlogUrl || 'https://google.com/',
      'Cookie': cookieJar.getCookieString()
    }
  }, proxyAgent, tracker);

  cookieJar.setFromHeaders(droplinkPageRes.headers);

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

  // Extract timer / wait time (default 3-4s in AdLinkFly)
  const counterMatch = droplinkPageRes.body.match(/"counter_value"\s*:\s*"(\d+)"/);
  const waitSeconds = counterMatch ? parseInt(counterMatch[1], 10) : 3;
  const waitMs = Math.max(3000, (waitSeconds + 0.5) * 1000);

  log(`⏳ Waiting ${waitMs / 1000}s (AdLinkFly timer counter)...`);
  await new Promise(resolve => setTimeout(resolve, waitMs));

  // Step 7: POST to /links/go
  log(`[Final Step] POSTing form to /links/go...`);
  const goPayload = postParams.toString();
  const goRes = await makeRequest('https://droplink.co/links/go', {
    method: 'POST',
    body: goPayload,
    headers: {
      'Referer': droplinkTargetUrl,
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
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
      provider: 'droplink'
    };
  }

  return destinationUrl;
}

module.exports = {
  expandDroplink,
  isDroplink,
  extractToken
};
