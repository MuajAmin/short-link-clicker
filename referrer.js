/**
 * Organic Referrer Spoofing Utility Module
 *
 * Simulates organic user referral paths:
 * - Search engine referrers (Google, Bing)
 * - Social and messaging platforms (Telegram, WhatsApp, Twitter/X, Reddit, Facebook, YouTube)
 * - Direct navigation (null referrer)
 */

'use strict';

const SEARCH_KEYWORDS = [
  'download link',
  'direct file',
  'media link',
  'how to get link',
  'free files',
  'cloud drive',
  'shared folder',
  'unlock content',
  'shortlink bypass',
  'get link fast'
];

const ORGANIC_REFERRER_SOURCES = [
  // Google Search (~35%)
  { type: 'search_google', weight: 35 },
  // Telegram (~25%)
  { type: 'telegram', weight: 25 },
  // YouTube redirect (~10%)
  { type: 'youtube', weight: 10 },
  // Reddit (~10%)
  { type: 'reddit', weight: 10 },
  // Twitter / X (~5%)
  { type: 'twitter', weight: 5 },
  // WhatsApp (~5%)
  { type: 'whatsapp', weight: 5 },
  // Direct (no referrer) (~10%)
  { type: 'direct', weight: 10 }
];

/**
 * Generate an authentic organic referrer string
 * @param {string} [targetUrl] - Target shortlink URL
 * @returns {string|null} The Referer URL, or null for direct traffic
 */
function getRandomOrganicReferrer(targetUrl = '') {
  const totalWeight = ORGANIC_REFERRER_SOURCES.reduce((sum, s) => sum + s.weight, 0);
  let rand = Math.random() * totalWeight;
  let selected = ORGANIC_REFERRER_SOURCES[0];

  for (const s of ORGANIC_REFERRER_SOURCES) {
    if (rand < s.weight) {
      selected = s;
      break;
    }
    rand -= s.weight;
  }

  const randomKeyword = SEARCH_KEYWORDS[Math.floor(Math.random() * SEARCH_KEYWORDS.length)];

  switch (selected.type) {
    case 'search_google': {
      const googleDomains = [
        'https://www.google.com/',
        'https://www.google.co.in/',
        'https://www.google.co.uk/',
        'https://www.google.de/',
        'https://www.google.com.br/'
      ];
      const base = googleDomains[Math.floor(Math.random() * googleDomains.length)];
      if (Math.random() > 0.5) {
        return `${base}search?q=${encodeURIComponent(randomKeyword)}`;
      }
      return base;
    }

    case 'telegram': {
      const tgSources = [
        'https://t.me/',
        'https://web.telegram.org/k/',
        'https://web.telegram.org/a/',
        'https://telegram.me/'
      ];
      return tgSources[Math.floor(Math.random() * tgSources.length)];
    }

    case 'youtube': {
      if (targetUrl) {
        return `https://www.youtube.com/redirect?q=${encodeURIComponent(targetUrl)}`;
      }
      return 'https://www.youtube.com/';
    }

    case 'reddit': {
      const subreddits = ['links', 'freemedia', 'sharing', 'tech', 'software'];
      const sub = subreddits[Math.floor(Math.random() * subreddits.length)];
      return `https://www.reddit.com/r/${sub}/`;
    }

    case 'twitter': {
      return 'https://t.co/';
    }

    case 'whatsapp': {
      return 'https://web.whatsapp.com/';
    }

    case 'direct':
    default:
      return null;
  }
}

/**
 * Maintains and tracks realistic Referer header state across multi-hop HTTP flows.
 *
 * Real user behavior:
 * - Hop 1 (Landing on shortlink): Organic entry (Google Search, YouTube redirect, Telegram, Reddit, or Direct null).
 * - Intermediate Hops: Carries forward the exact URL of the preceding page that contained the link/form.
 * - Final Step (Returning to shortlink domain): Carries forward the last publisher blog URL as Referer, NOT Google again!
 */
class ReferrerSession {
  /**
   * @param {string} [initialTargetUrl=''] - Target shortlink URL
   * @param {object} [options={}]
   * @param {string|null} [options.forcedReferrer] - Optional explicit referrer to start with
   */
  constructor(initialTargetUrl = '', options = {}) {
    this.initialTargetUrl = initialTargetUrl;
    this.currentReferrer = options.forcedReferrer !== undefined
      ? options.forcedReferrer
      : getRandomOrganicReferrer(initialTargetUrl);
    this.history = [];
    if (this.currentReferrer) {
      this.history.push({ action: 'initial_organic', url: this.currentReferrer });
    }
  }

  /**
   * Get the current Referer header value for the next outgoing request.
   * @returns {string|null}
   */
  getReferrer() {
    return this.currentReferrer;
  }

  /**
   * Returns a headers object merged with the current 'Referer' (if present).
   * @param {object} [headers={}] - Base headers
   * @returns {object}
   */
  applyToHeaders(headers = {}) {
    const res = Object.assign({}, headers);
    if (this.currentReferrer) {
      res['Referer'] = this.currentReferrer;
    } else {
      delete res['Referer'];
    }
    return res;
  }

  /**
   * Record a completed navigation hop. Updates currentReferrer to the URL
   * of the page that was just loaded, so subsequent requests inherit it naturally.
   * @param {string} url - The URL that was just loaded or visited
   * @param {string} [label] - Optional descriptive label for tracing
   */
  navigate(url, label = '') {
    if (!url || typeof url !== 'string') return;
    this.currentReferrer = url;
    this.history.push({ action: label || 'navigate', url });
  }

  /**
   * Explicitly set the referrer for intermediate jumps (e.g. search engine redirect scripts)
   * @param {string|null} referrerUrl
   * @param {string} [label]
   */
  setReferrer(referrerUrl, label = '') {
    this.currentReferrer = referrerUrl;
    if (referrerUrl) {
      this.history.push({ action: label || 'set_referrer', url: referrerUrl });
    }
  }

  /**
   * Return entire hop history
   */
  getHistory() {
    return [...this.history];
  }
}

module.exports = {
  ORGANIC_REFERRER_SOURCES,
  getRandomOrganicReferrer,
  ReferrerSession
};

