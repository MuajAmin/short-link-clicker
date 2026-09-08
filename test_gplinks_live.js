#!/usr/bin/env node
/**
 * Live GPLinks test — runs expandGplinks on a real link and reports result
 */
'use strict';

const { expandGplinks } = require('./expandGplinks');

const TEST_URL = process.argv[2] || 'https://gplinks.co/QyPXupd0';

(async () => {
  console.log(`\n🧪 Testing GPLinks expansion: ${TEST_URL}\n`);
  const startTime = Date.now();

  try {
    const result = await expandGplinks(TEST_URL, {
      debug: true,
      fullResult: true,
      mode: process.argv[3] || process.env.BROWSER_MODE || 'scraping_browser',
      slotId: 99,              // Test slot
      context: {}
    });

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`\n✅ SUCCESS in ${elapsed}s`);
    console.log(`   Destination: ${result.destinationUrl || result.url}`);
    if (result.proxyDetails) {
      console.log(`   Proxy: ${result.proxyDetails.ip} (${result.proxyDetails.countryCode})`);
      console.log(`   Bandwidth: ${result.proxyDetails.dataUsedKb || '?'} KB`);
    }
    process.exit(0);
  } catch (err) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error(`\n❌ FAILED in ${elapsed}s`);
    console.error(`   Error: ${err.message}`);
    console.error(`   Stack: ${err.stack?.split('\n').slice(0, 3).join('\n')}`);
    process.exit(1);
  }
})();
