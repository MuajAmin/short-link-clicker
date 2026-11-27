/**
 * Shortlink Provider & Proxy Routing Manager
 *
 * Provides real-time control over:
 * 1. Which shortlink sites are enabled / disabled (Droplink, ShrinkMe, GPLinks, ouo.io)
 * 2. Which proxy / engine routing each site uses:
 *    - 'rainproxy': Dedicated RainProxy US Residential sticky proxy
 *    - 'bright_isp': Bright Data ISP / Residential proxy pool with pre-flight check
 *    - 'scraping_browser': Bright Data Scraping Browser API (Cloud Puppeteer)
 *    - 'local': Local proxies.txt proxy pool
 *    - 'direct': Direct connection
 */

'use strict';

const fs = require('fs');
const path = require('path');
const EventEmitter = require('events');

const CONFIG_FILE = path.join(__dirname, 'provider_config.json');

const ENGINES = {
  rainproxy: {
    id: 'rainproxy',
    name: 'RainProxy US Residential',
    icon: '🌈',
    shortLabel: 'RainProxy US',
    description: 'Dedicated SOCKS5 US residential proxy with sticky session'
  },
  rainproxy_worldwide: {
    id: 'rainproxy_worldwide',
    name: 'RainProxy Worldwide (High Quality)',
    icon: '🌍',
    shortLabel: 'Rain Worldwide',
    description: 'Dedicated SOCKS5 Worldwide high quality residential proxy with sticky session'
  },
  bright_isp: {
    id: 'bright_isp',
    name: 'Bright Data ISP Proxy',
    icon: '⚡',
    shortLabel: 'Bright ISP',
    description: 'High-speed residential / ISP proxy pool with pre-flight health validation'
  },
  scraping_browser: {
    id: 'scraping_browser',
    name: 'Scraping Browser API',
    icon: '☁️',
    shortLabel: 'Browser API',
    description: 'Bright Data Cloud Browser with automated Turnstile & anti-bot bypass'
  },
  local: {
    id: 'local',
    name: 'Local Proxy (proxies.txt)',
    icon: '🖥️',
    shortLabel: 'Local Proxy',
    description: 'Local proxies from proxies.txt list'
  },
  direct: {
    id: 'direct',
    name: 'Direct Connection',
    icon: '🌐',
    shortLabel: 'Direct',
    description: 'Direct outbound connection without proxy'
  }
};

const DEFAULT_PROVIDERS = {
  droplink: {
    id: 'droplink',
    name: 'Droplink',
    enabled: true,
    engine: 'rainproxy',
    domains: ['droplink.co', 'droplink.net', 'droplink.org', 'droplink.me']
  },
  shrinkme: {
    id: 'shrinkme',
    name: 'ShrinkMe',
    enabled: false, // Default DISABLED per user request
    engine: 'bright_isp',
    domains: ['shrinkme.click', 'shrinkme.io', 'shrinkme.net', 'shrinkme.org', 'shrinkme.me', 'mrproblogger.com']
  },
  gplinks: {
    id: 'gplinks',
    name: 'GPLinks',
    enabled: true,
    engine: 'scraping_browser',
    domains: ['gplinks.co', 'gplinks.com', 'gplink.co']
  },
  ouo: {
    id: 'ouo',
    name: 'ouo.io',
    enabled: true,
    engine: 'scraping_browser',
    domains: ['ouo.io', 'ouo.press']
  },
  cpmlink: {
    id: 'cpmlink',
    name: 'CPMLink',
    enabled: true,
    engine: 'scraping_browser',
    domains: ['cpmlink.co', 'cpmlink.pro', 'cpmlink.net', 'cpm.link']
  },
  shrtfly: {
    id: 'shrtfly',
    name: 'ShrtFly',
    enabled: true,
    engine: 'scraping_browser',
    domains: ['shrtslug.biz', 'shrtfly.com', 'shrtfly.net']
  }
};

class ProviderManager extends EventEmitter {
  constructor() {
    super();
    this.config = null;
    this.loadConfig();
  }

  loadConfig() {
    try {
      if (fs.existsSync(CONFIG_FILE)) {
        const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        // Merge defaults in case new fields were added
        this.config = Object.assign({}, DEFAULT_PROVIDERS);
        for (const [k, v] of Object.entries(parsed)) {
          this.config[k] = Object.assign({}, DEFAULT_PROVIDERS[k] || {}, v);
        }
        return this.config;
      }
    } catch (e) {
      console.error('[ProviderManager] Error loading config:', e.message);
    }
    this.config = JSON.parse(JSON.stringify(DEFAULT_PROVIDERS));
    this.saveConfig();
    return this.config;
  }

  saveConfig() {
    try {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(this.config, null, 2), 'utf8');
      this.emit('change', this.config);
      return true;
    } catch (e) {
      console.error('[ProviderManager] Error saving config:', e.message);
      return false;
    }
  }

  getProviderKey(url) {
    if (!url || typeof url !== 'string') return 'unknown';
    const lower = url.toLowerCase();
    if (lower.includes('droplink.')) return 'droplink';
    if (lower.includes('shrinkme.') || lower.includes('mrproblogger.')) return 'shrinkme';
    if (lower.includes('gplinks.') || lower.includes('gplink.')) return 'gplinks';
    if (lower.includes('ouo.io') || lower.includes('ouo.press')) return 'ouo';
    if (lower.includes('cpmlink.') || lower.includes('cpm.link')) return 'cpmlink';
    if (lower.includes('shrtslug.') || lower.includes('shrtfly.')) return 'shrtfly';
    return 'unknown';
  }

  isProviderEnabled(providerKey) {
    if (!this.config) this.loadConfig();
    const prov = this.config[providerKey];
    if (!prov) return true; // If unknown provider, default to enabled
    return prov.enabled === true;
  }

  detectProvider(url) {
    const key = this.getProviderKey(url);
    return this.getProvider(key);
  }

  getLinkEngine(url) {
    const key = this.getProviderKey(url);
    return this.getProviderEngine(key);
  }

  isLinkActive(url) {
    const key = this.getProviderKey(url);
    if (key === 'unknown') return true;
    return this.isProviderEnabled(key);
  }

  getProviderEngine(providerKey) {
    if (!this.config) this.loadConfig();
    const prov = this.config[providerKey];
    if (!prov || !prov.engine) {
      return DEFAULT_PROVIDERS[providerKey]?.engine || 'bright_isp';
    }
    return prov.engine;
  }

  setProviderEnabled(providerKey, enabled) {
    if (!this.config) this.loadConfig();
    if (!this.config[providerKey]) return false;
    this.config[providerKey].enabled = Boolean(enabled);
    return this.saveConfig();
  }

  toggleProvider(providerKey) {
    if (!this.config) this.loadConfig();
    if (!this.config[providerKey]) return false;
    this.config[providerKey].enabled = !this.config[providerKey].enabled;
    this.saveConfig();
    return this.config[providerKey].enabled;
  }

  setProviderEngine(providerKey, engine) {
    if (!this.config) this.loadConfig();
    if (!this.config[providerKey]) return false;
    if (!ENGINES[engine]) return false;
    this.config[providerKey].engine = engine;
    return this.saveConfig();
  }

  getAllProviders() {
    if (!this.config) this.loadConfig();
    return this.config;
  }

  getProvider(providerKey) {
    if (!this.config) this.loadConfig();
    return this.config[providerKey] || null;
  }

  getEngines() {
    return ENGINES;
  }

  getEngineInfo(engineId) {
    return ENGINES[engineId] || {
      id: engineId,
      name: engineId,
      icon: '⚙️',
      shortLabel: engineId,
      description: ''
    };
  }

  getConfigFingerprint() {
    if (!this.config) this.loadConfig();
    return Object.entries(this.config)
      .map(([k, v]) => `${k}:${v.enabled ? 1 : 0}:${v.engine}`)
      .join('|');
  }

  /**
   * Helper to construct a RainProxy configuration object with sticky session
   * @param {string} [targetCountry] - Target country code (e.g. 'US', 'DE', 'GB') or null/'ANY' for random worldwide
   * @param {string} [proxyType] - 'rainproxy_worldwide' or 'rainproxy'
   */
  getRainProxyConfig(targetCountry = null, proxyType = null) {
    const isWorldwide = proxyType === 'rainproxy_worldwide' ||
      (proxyType !== 'rainproxy' && targetCountry && targetCountry !== 'US' && targetCountry !== 'ANY');

    let proxyUrlStr = '';
    if (isWorldwide || proxyType === 'rainproxy_worldwide') {
      proxyUrlStr = process.env.RAINPROXY_WORLDWIDE_URL ||
        'socks5h://uppbgtmc1ku-quality-high:b6nemj67z5tj@resi-bridge-us.rainproxy.io:3333';
    } else {
      proxyUrlStr = process.env.RAINPROXY_US_URL || process.env.RAINPROXY_URL || process.env.DROPLINK_PROXY ||
        'socks5h://uppbgtmc1ku-country-US:b6nemj67z5tj@resi-bridge-us.rainproxy.io:2222';
    }

    if (!proxyUrlStr) {
      return null;
    }

    try {
      const parsed = new URL(proxyUrlStr);
      const sessionId = `s${Date.now().toString(36)}${Math.random().toString(36).substring(2, 6)}`;
      let username = decodeURIComponent(parsed.username || '');
      const isWw = isWorldwide || parsed.port === '3333' || username.includes('quality-high') || proxyType === 'rainproxy_worldwide';

      if (isWw) {
        // RainProxy Worldwide format: uppbgtmc1ku-quality-high[-country-XX][-session-XXXX]
        if (targetCountry && targetCountry !== 'ANY' && !username.includes('-country-')) {
          username = `${username}-country-${targetCountry.toUpperCase()}`;
        }
        if (username && !username.includes('-session-')) {
          username = `${username}-session-${sessionId}`;
        }
      } else {
        // RainProxy US format: uppbgtmc1ku-country-US-session-XXXX-ttl-5m
        if (username && !username.includes('-session-')) {
          username = `${username}-session-${sessionId}-ttl-5m`;
        }
      }

      const effectiveCountry = (isWw && targetCountry && targetCountry !== 'ANY')
        ? targetCountry.toUpperCase()
        : (isWw ? 'WORLDWIDE' : 'US');

      return {
        proxy: {
          host: parsed.hostname,
          port: parseInt(parsed.port, 10),
          username: username,
          password: decodeURIComponent(parsed.password || ''),
          protocol: parsed.protocol.replace(':', '')
        },
        source: isWw ? 'RainProxy Worldwide' : 'RainProxy Residential (US)',
        country: effectiveCountry,
        sessionId: sessionId,
        engineKey: isWw ? 'rainproxy_worldwide' : 'rainproxy'
      };
    } catch (err) {
      console.error('[ProviderManager] Invalid RainProxy URL:', err.message);
      return null;
    }
  }
}

const providerManager = new ProviderManager();

module.exports = providerManager;
