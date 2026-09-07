/**
 * GeoSpoof Utility Module
 * 
 * Synchronizes browser and HTTP request environments with proxy exit countries:
 * - Timezone matching for CDP Emulation and Date/Intl DOM objects
 * - Locale and Language matching for CDP and navigator.languages
 * - Accept-Language HTTP headers tailored per country
 * - Native Function toString cloaking for all injected DOM overrides
 */

'use strict';

const COUNTRY_GEO_DATA = {
  us: { timezone: 'America/New_York', locale: 'en-US', acceptLanguage: 'en-US,en;q=0.9', languages: ['en-US', 'en'] },
  gb: { timezone: 'Europe/London', locale: 'en-GB', acceptLanguage: 'en-GB,en;q=0.9', languages: ['en-GB', 'en'] },
  de: { timezone: 'Europe/Berlin', locale: 'de-DE', acceptLanguage: 'de-DE,de;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['de-DE', 'de', 'en-US', 'en'] },
  in: { timezone: 'Asia/Kolkata', locale: 'en-IN', acceptLanguage: 'en-IN,en;q=0.9,hi;q=0.8', languages: ['en-IN', 'en', 'hi'] },
  id: { timezone: 'Asia/Jakarta', locale: 'id-ID', acceptLanguage: 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['id-ID', 'id', 'en-US', 'en'] },
  fr: { timezone: 'Europe/Paris', locale: 'fr-FR', acceptLanguage: 'fr-FR,fr;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['fr-FR', 'fr', 'en-US', 'en'] },
  jp: { timezone: 'Asia/Tokyo', locale: 'ja-JP', acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['ja-JP', 'ja', 'en-US', 'en'] },
  au: { timezone: 'Australia/Sydney', locale: 'en-AU', acceptLanguage: 'en-AU,en;q=0.9', languages: ['en-AU', 'en'] },
  br: { timezone: 'America/Sao_Paulo', locale: 'pt-BR', acceptLanguage: 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['pt-BR', 'pt', 'en-US', 'en'] },
  bd: { timezone: 'Asia/Dhaka', locale: 'bn-BD', acceptLanguage: 'bn-BD,bn;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['bn-BD', 'bn', 'en-US', 'en'] },
  ca: { timezone: 'America/Toronto', locale: 'en-CA', acceptLanguage: 'en-CA,en;q=0.9,fr-CA;q=0.7', languages: ['en-CA', 'en', 'fr-CA'] },
  sg: { timezone: 'Asia/Singapore', locale: 'en-SG', acceptLanguage: 'en-SG,en;q=0.9,zh-SG;q=0.8', languages: ['en-SG', 'en', 'zh-SG'] },
  it: { timezone: 'Europe/Rome', locale: 'it-IT', acceptLanguage: 'it-IT,it;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['it-IT', 'it', 'en-US', 'en'] },
  es: { timezone: 'Europe/Madrid', locale: 'es-ES', acceptLanguage: 'es-ES,es;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['es-ES', 'es', 'en-US', 'en'] },
  nl: { timezone: 'Europe/Amsterdam', locale: 'nl-NL', acceptLanguage: 'nl-NL,nl;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['nl-NL', 'nl', 'en-US', 'en'] },
  mx: { timezone: 'America/Mexico_City', locale: 'es-MX', acceptLanguage: 'es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['es-MX', 'es', 'en-US', 'en'] },
  ru: { timezone: 'Europe/Moscow', locale: 'ru-RU', acceptLanguage: 'ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['ru-RU', 'ru', 'en-US', 'en'] },
  tr: { timezone: 'Europe/Istanbul', locale: 'tr-TR', acceptLanguage: 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['tr-TR', 'tr', 'en-US', 'en'] },
  vn: { timezone: 'Asia/Ho_Chi_Minh', locale: 'vi-VN', acceptLanguage: 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['vi-VN', 'vi', 'en-US', 'en'] },
  th: { timezone: 'Asia/Bangkok', locale: 'th-TH', acceptLanguage: 'th-TH,th;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['th-TH', 'th', 'en-US', 'en'] },
  pk: { timezone: 'Asia/Karachi', locale: 'en-PK', acceptLanguage: 'en-PK,en;q=0.9,ur;q=0.8', languages: ['en-PK', 'en', 'ur'] },
  ph: { timezone: 'Asia/Manila', locale: 'en-PH', acceptLanguage: 'en-PH,en;q=0.9,fil;q=0.8', languages: ['en-PH', 'en', 'fil'] },
  my: { timezone: 'Asia/Kuala_Lumpur', locale: 'ms-MY', acceptLanguage: 'ms-MY,ms;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['ms-MY', 'ms', 'en-US', 'en'] },
  za: { timezone: 'Africa/Johannesburg', locale: 'en-ZA', acceptLanguage: 'en-ZA,en;q=0.9', languages: ['en-ZA', 'en'] },
  eg: { timezone: 'Africa/Cairo', locale: 'ar-EG', acceptLanguage: 'ar-EG,ar;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['ar-EG', 'ar', 'en-US', 'en'] },
  sa: { timezone: 'Asia/Riyadh', locale: 'ar-SA', acceptLanguage: 'ar-SA,ar;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['ar-SA', 'ar', 'en-US', 'en'] },
  ae: { timezone: 'Asia/Dubai', locale: 'en-AE', acceptLanguage: 'en-AE,en;q=0.9,ar-AE;q=0.8', languages: ['en-AE', 'en', 'ar-AE'] },
  pl: { timezone: 'Europe/Warsaw', locale: 'pl-PL', acceptLanguage: 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['pl-PL', 'pl', 'en-US', 'en'] },
  se: { timezone: 'Europe/Stockholm', locale: 'sv-SE', acceptLanguage: 'sv-SE,sv;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['sv-SE', 'sv', 'en-US', 'en'] },
  ch: { timezone: 'Europe/Zurich', locale: 'de-CH', acceptLanguage: 'de-CH,de;q=0.9,fr-CH;q=0.8,en;q=0.7', languages: ['de-CH', 'de', 'fr-CH', 'en'] },
  at: { timezone: 'Europe/Vienna', locale: 'de-AT', acceptLanguage: 'de-AT,de;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['de-AT', 'de', 'en-US', 'en'] },
  be: { timezone: 'Europe/Brussels', locale: 'nl-BE', acceptLanguage: 'nl-BE,nl;q=0.9,fr-BE;q=0.8,en;q=0.7', languages: ['nl-BE', 'nl', 'fr-BE', 'en'] },
  kr: { timezone: 'Asia/Seoul', locale: 'ko-KR', acceptLanguage: 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['ko-KR', 'ko', 'en-US', 'en'] },
  tw: { timezone: 'Asia/Taipei', locale: 'zh-TW', acceptLanguage: 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['zh-TW', 'zh', 'en-US', 'en'] },
  hk: { timezone: 'Asia/Hong_Kong', locale: 'zh-HK', acceptLanguage: 'zh-HK,zh;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['zh-HK', 'zh', 'en-US', 'en'] },
  nz: { timezone: 'Pacific/Auckland', locale: 'en-NZ', acceptLanguage: 'en-NZ,en;q=0.9', languages: ['en-NZ', 'en'] },
  ie: { timezone: 'Europe/Dublin', locale: 'en-IE', acceptLanguage: 'en-IE,en;q=0.9', languages: ['en-IE', 'en'] },
  no: { timezone: 'Europe/Oslo', locale: 'nb-NO', acceptLanguage: 'nb-NO,nb;q=0.9,no;q=0.8,en;q=0.7', languages: ['nb-NO', 'nb', 'no', 'en'] },
  dk: { timezone: 'Europe/Copenhagen', locale: 'da-DK', acceptLanguage: 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['da-DK', 'da', 'en-US', 'en'] },
  fi: { timezone: 'Europe/Helsinki', locale: 'fi-FI', acceptLanguage: 'fi-FI,fi;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['fi-FI', 'fi', 'en-US', 'en'] },
  pt: { timezone: 'Europe/Lisbon', locale: 'pt-PT', acceptLanguage: 'pt-PT,pt;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['pt-PT', 'pt', 'en-US', 'en'] },
  ar: { timezone: 'America/Argentina/Buenos_Aires', locale: 'es-AR', acceptLanguage: 'es-AR,es;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['es-AR', 'es', 'en-US', 'en'] },
  cl: { timezone: 'America/Santiago', locale: 'es-CL', acceptLanguage: 'es-CL,es;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['es-CL', 'es', 'en-US', 'en'] },
  co: { timezone: 'America/Bogota', locale: 'es-CO', acceptLanguage: 'es-CO,es;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['es-CO', 'es', 'en-US', 'en'] },
  pe: { timezone: 'America/Lima', locale: 'es-PE', acceptLanguage: 'es-PE,es;q=0.9,en-US;q=0.8,en;q=0.7', languages: ['es-PE', 'es', 'en-US', 'en'] }
};

const DEFAULT_GEO = {
  timezone: 'UTC',
  locale: 'en-US',
  acceptLanguage: 'en-US,en;q=0.9',
  languages: ['en-US', 'en']
};

/**
 * Retrieve geo spoof metadata for a country code
 * @param {string} [countryCode]
 * @returns {object}
 */
function getGeoData(countryCode) {
  if (!countryCode || typeof countryCode !== 'string') return DEFAULT_GEO;
  const cleanCode = countryCode.trim().toLowerCase();
  return COUNTRY_GEO_DATA[cleanCode] || DEFAULT_GEO;
}

/**
 * Get HTTP headers matching proxy geo
 * @param {string} [countryCode]
 * @returns {object}
 */
function getHttpGeoHeaders(countryCode) {
  const geo = getGeoData(countryCode);
  return {
    'Accept-Language': geo.acceptLanguage
  };
}

/**
 * Apply Timezone & Locale overrides to Puppeteer Page & CDP Session
 * @param {object} page - Puppeteer Page instance
 * @param {object} [cdpSession] - CDP Session instance (optional)
 * @param {string} [countryCode] - Country code
 */
async function applyBrowserGeoSpoof(page, cdpSession, countryCode) {
  const geo = getGeoData(countryCode);

  // 1. CDP-level native V8 overrides (most comprehensive & leak-free)
  if (cdpSession) {
    try {
      await cdpSession.send('Emulation.setTimezoneOverride', { timezoneId: geo.timezone });
    } catch (_) {}
    try {
      await cdpSession.send('Emulation.setLocaleOverride', { locale: geo.locale });
    } catch (_) {}
  }

  // 2. DOM-level evaluateOnNewDocument overrides (cloaked with makeNative)
  if (page && typeof page.evaluateOnNewDocument === 'function') {
    try {
      await page.evaluateOnNewDocument((geoConfig) => {
        try {
          function makeNative(fn, name) {
            const funcName = name || fn.name || '';
            const str = `function ${funcName}() { [native code] }`;
            try {
              Object.defineProperty(fn, 'name', { value: funcName, configurable: true });
            } catch (_) {}
            try {
              Object.defineProperty(fn, 'toString', {
                value: function () { return str; },
                writable: true,
                configurable: true
              });
              Object.defineProperty(fn.toString, 'toString', {
                value: function () { return 'function toString() { [native code] }'; },
                writable: true,
                configurable: true
              });
            } catch (_) {}
            return fn;
          }

          // Override navigator.language and navigator.languages
          const targetProto = (window.Navigator && window.Navigator.prototype) || navigator;
          Object.defineProperty(targetProto, 'language', {
            get: makeNative(function language() { return geoConfig.locale; }, 'get language'),
            configurable: true
          });
          Object.defineProperty(targetProto, 'languages', {
            get: makeNative(function languages() { return Object.freeze([...geoConfig.languages]); }, 'get languages'),
            configurable: true
          });

          // Ensure Intl.DateTimeFormat reports the spoofed timezone if not set by CDP
          const origDateTimeFormat = Intl.DateTimeFormat;
          const fakeDateTimeFormat = makeNative(function DateTimeFormat(locales, options) {
            const opts = Object.assign({}, options);
            if (!opts.timeZone) {
              opts.timeZone = geoConfig.timezone;
            }
            return new origDateTimeFormat(locales || geoConfig.locale, opts);
          }, 'DateTimeFormat');

          fakeDateTimeFormat.prototype = origDateTimeFormat.prototype;
          fakeDateTimeFormat.supportedLocalesOf = makeNative(function supportedLocalesOf() {
            return origDateTimeFormat.supportedLocalesOf.apply(origDateTimeFormat, arguments);
          }, 'supportedLocalesOf');

          Intl.DateTimeFormat = fakeDateTimeFormat;
        } catch (_) {}
      }, geo);
    } catch (_) {}
  }
}

module.exports = {
  COUNTRY_GEO_DATA,
  DEFAULT_GEO,
  getGeoData,
  getHttpGeoHeaders,
  applyBrowserGeoSpoof
};
