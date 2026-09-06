/**
 * ouo.io Expansion Engine Test Runner
 *
 * Usage:
 *   node test/test_ouo_runner.js [url]
 */

'use strict';

require('dotenv').config();
const { expandOuo, isOuo, extractToken } = require('../expandOuo');

async function main() {
  const targetUrl = process.argv[2] || 'https://ouo.io/A0eb4O';

  console.log('='.repeat(60));
  console.log('🧪 OUO.IO EXPANSION ENGINE TEST');
  console.log('='.repeat(60));
  console.log(`Target URL: ${targetUrl}`);
  console.log(`isOuo:      ${isOuo(targetUrl)}`);
  console.log(`Token:      ${extractToken(targetUrl)}`);

  const startTime = Date.now();
  try {
    const result = await expandOuo(targetUrl, {
      debug: true,
      fullResult: true
    });

    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log('\n' + '='.repeat(60));
    console.log('✅ TEST PASSED');
    console.log('='.repeat(60));
    console.log(`Destination: ${result.destinationUrl}`);
    console.log(`Duration:    ${elapsedSec}s`);
    if (result.proxyDetails) {
      console.log(`Proxy:       ${result.proxyDetails.source} (${result.proxyDetails.country})`);
      console.log(`Bandwidth:   ~${result.proxyDetails.bandwidthKB} KB`);
    }
  } catch (err) {
    console.error('\n❌ TEST FAILED:', err.message);
    process.exit(1);
  }
}

main();
