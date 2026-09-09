/**
 * TLS / SSL Fingerprint Randomization Utility Module
 *
 * Prevents JA3 / JA4 fingerprint detection on Node.js HTTP engines (Droplink, Shrinkme).
 * - Masks Node.js OpenSSL default cipher suite
 * - Emulates modern Chrome / Chromium TLS 1.3 & 1.2 Client Hello configurations
 * - Randomizes cipher suites, signature algorithms, and ECDH elliptic curves per session
 */

'use strict';

const CHROME_TLS_PROFILES = [
  // Profile 1: Chrome 128-133 Standard (AES-128-GCM priority)
  {
    name: 'Chrome Standard',
    ciphers: [
      'TLS_AES_128_GCM_SHA256',
      'TLS_AES_256_GCM_SHA384',
      'TLS_CHACHA20_POLY1305_SHA256',
      'ECDHE-ECDSA-AES128-GCM-SHA256',
      'ECDHE-RSA-AES128-GCM-SHA256',
      'ECDHE-ECDSA-AES256-GCM-SHA384',
      'ECDHE-RSA-AES256-GCM-SHA384',
      'ECDHE-ECDSA-CHACHA20-POLY1305',
      'ECDHE-RSA-CHACHA20-POLY1305',
      'ECDHE-RSA-AES128-SHA',
      'ECDHE-RSA-AES256-SHA',
      'AES128-GCM-SHA256',
      'AES256-GCM-SHA384',
      'AES128-SHA',
      'AES256-SHA'
    ].join(':'),
    sigalgs: [
      'ecdsa_secp256r1_sha256',
      'rsa_pss_rsae_sha256',
      'rsa_pkcs1_sha256',
      'ecdsa_secp384r1_sha384',
      'rsa_pss_rsae_sha384',
      'rsa_pkcs1_sha384',
      'rsa_pss_rsae_sha512',
      'rsa_pkcs1_sha512'
    ].join(':'),
    ecdhCurve: 'X25519:P-256:P-384',
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.3'
  },
  // Profile 2: Chrome ChaCha20 priority (common on ARM/mobile or varied CPU flags)
  {
    name: 'Chrome ChaCha20 Priority',
    ciphers: [
      'TLS_CHACHA20_POLY1305_SHA256',
      'TLS_AES_128_GCM_SHA256',
      'TLS_AES_256_GCM_SHA384',
      'ECDHE-ECDSA-CHACHA20-POLY1305',
      'ECDHE-RSA-CHACHA20-POLY1305',
      'ECDHE-ECDSA-AES128-GCM-SHA256',
      'ECDHE-RSA-AES128-GCM-SHA256',
      'ECDHE-ECDSA-AES256-GCM-SHA384',
      'ECDHE-RSA-AES256-GCM-SHA384',
      'ECDHE-RSA-AES128-SHA',
      'ECDHE-RSA-AES256-SHA'
    ].join(':'),
    sigalgs: [
      'ecdsa_secp256r1_sha256',
      'rsa_pss_rsae_sha256',
      'rsa_pkcs1_sha256',
      'ecdsa_secp384r1_sha384',
      'rsa_pss_rsae_sha384',
      'rsa_pkcs1_sha384'
    ].join(':'),
    ecdhCurve: 'X25519:P-256',
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.3'
  },
  // Profile 3: Chrome AES-256 heavy (high security enterprise variant)
  {
    name: 'Chrome AES-256 Heavy',
    ciphers: [
      'TLS_AES_256_GCM_SHA384',
      'TLS_AES_128_GCM_SHA256',
      'TLS_CHACHA20_POLY1305_SHA256',
      'ECDHE-ECDSA-AES256-GCM-SHA384',
      'ECDHE-RSA-AES256-GCM-SHA384',
      'ECDHE-ECDSA-AES128-GCM-SHA256',
      'ECDHE-RSA-AES128-GCM-SHA256',
      'ECDHE-ECDSA-CHACHA20-POLY1305',
      'ECDHE-RSA-CHACHA20-POLY1305',
      'ECDHE-RSA-AES256-SHA',
      'ECDHE-RSA-AES128-SHA'
    ].join(':'),
    sigalgs: [
      'ecdsa_secp256r1_sha256',
      'rsa_pss_rsae_sha256',
      'rsa_pkcs1_sha256',
      'ecdsa_secp384r1_sha384',
      'rsa_pss_rsae_sha384',
      'rsa_pkcs1_sha384',
      'rsa_pss_rsae_sha512',
      'rsa_pkcs1_sha512'
    ].join(':'),
    ecdhCurve: 'X25519:P-256:P-384',
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.3'
  },
  // Profile 4: Chromium / Edge Modern (Full curves support)
  {
    name: 'Chromium Full Curves',
    ciphers: [
      'TLS_AES_128_GCM_SHA256',
      'TLS_CHACHA20_POLY1305_SHA256',
      'TLS_AES_256_GCM_SHA384',
      'ECDHE-ECDSA-AES128-GCM-SHA256',
      'ECDHE-RSA-AES128-GCM-SHA256',
      'ECDHE-RSA-AES256-GCM-SHA384',
      'ECDHE-ECDSA-AES256-GCM-SHA384',
      'ECDHE-RSA-CHACHA20-POLY1305',
      'ECDHE-ECDSA-CHACHA20-POLY1305',
      'AES128-GCM-SHA256',
      'AES256-GCM-SHA384'
    ].join(':'),
    sigalgs: [
      'ecdsa_secp256r1_sha256',
      'rsa_pss_rsae_sha256',
      'rsa_pkcs1_sha256',
      'ecdsa_secp384r1_sha384',
      'rsa_pss_rsae_sha384',
      'rsa_pkcs1_sha384',
      'rsa_pss_rsae_sha512',
      'rsa_pkcs1_sha512'
    ].join(':'),
    ecdhCurve: 'X25519:P-256:P-384:P-521',
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.3'
  }
];

/**
 * Get a randomized modern Chrome TLS fingerprint profile
 * @returns {object} TLS profile with ciphers, sigalgs, ecdhCurve, etc.
 */
function getRandomTlsProfile() {
  const profile = CHROME_TLS_PROFILES[Math.floor(Math.random() * CHROME_TLS_PROFILES.length)];
  return Object.assign({}, profile);
}

/**
 * Apply TLS fingerprint options to a Node.js request options object
 * @param {object} reqOptions - Target request options for https.request
 * @param {object} [profile] - Specific TLS profile to apply (optional)
 * @returns {object} Modified request options
 */
function applyTlsFingerprint(reqOptions, profile = null) {
  const tls = profile || getRandomTlsProfile();

  reqOptions.ciphers = tls.ciphers;
  reqOptions.sigalgs = tls.sigalgs;
  reqOptions.ecdhCurve = tls.ecdhCurve;
  reqOptions.minVersion = tls.minVersion || 'TLSv1.2';
  reqOptions.maxVersion = tls.maxVersion || 'TLSv1.3';
  reqOptions.honorCipherOrder = true;
  reqOptions.ALPNProtocols = ['http/1.1'];
  if (reqOptions.rejectUnauthorized === undefined) {
    reqOptions.rejectUnauthorized = false;
  }

  return reqOptions;
}

/**
 * Ordered list of canonical Chrome HTTP headers
 * Prevents HTTP header permutation fingerprinting on WAFs
 */
const CANONICAL_CHROME_HEADER_ORDER = [
  'Host',
  'Connection',
  'Content-Length',
  'Cache-Control',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'Upgrade-Insecure-Requests',
  'User-Agent',
  'Accept',
  'Sec-Fetch-Site',
  'Sec-Fetch-Mode',
  'Sec-Fetch-User',
  'Sec-Fetch-Dest',
  'Referer',
  'Accept-Encoding',
  'Accept-Language',
  'Cookie',
  'Content-Type'
];

/**
 * Reorder HTTP request headers to strictly match real Chrome network stack serialization
 * @param {object} headers Unordered HTTP headers
 * @returns {object} Correctly ordered HTTP headers
 */
function orderChromeHeaders(headers) {
  if (!headers || typeof headers !== 'object') return {};

  const ordered = {};
  const lowerMap = {};

  // Build case-insensitive lookup
  for (const [key, val] of Object.entries(headers)) {
    lowerMap[key.toLowerCase()] = { origKey: key, value: val };
  }

  // 1. Insert known headers in canonical Chrome order
  for (const canonical of CANONICAL_CHROME_HEADER_ORDER) {
    const lower = canonical.toLowerCase();
    if (lowerMap[lower] !== undefined) {
      ordered[canonical] = lowerMap[lower].value;
      delete lowerMap[lower];
    }
  }

  // 2. Append any remaining headers in original casing
  for (const item of Object.values(lowerMap)) {
    ordered[item.origKey] = item.value;
  }

  return ordered;
}

module.exports = {
  CHROME_TLS_PROFILES,
  CANONICAL_CHROME_HEADER_ORDER,
  getRandomTlsProfile,
  applyTlsFingerprint,
  orderChromeHeaders
};

