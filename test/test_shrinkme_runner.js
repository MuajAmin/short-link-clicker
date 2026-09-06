/**
 * ShrinkMe Expansion Engine Test Runner
 *
 * Usage:
 *   node test/test_shrinkme_runner.js [url]
 */

'use strict';

require('dotenv').config();
const { expandShrinkme, isShrinkme, extractToken } = require('../expandShrinkme');

async function main() {
  const targetUrl = process.argv[2] || 'https://shrinkme.click/MB2H8';

  console.log('='.repeat(60));
  console.log('🧪 SHRINKME EXPANSION ENGINE TEST');
  console.log('='.repeat(60));
  console.log(`Target URL: ${targetUrl}`);
  console.log(`isShrinkme: ${isShrinkme(targetUrl)}`);
  console.log(`Token:      ${extractToken(targetUrl)}`);

  const startTime = Date.now();
  try {
    const result = await expandShrinkme(targetUrl, {
      debug: true,
      fullResult: true
    });

    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log('\n' + '='.repeat(60));
    console.log('✅ TEST PASSED');
    console.log('='.repeat(60));
    console.log(`Destination: ${result.destinationUrl}`);
    console.log(`Earning Status: ${result.message}`);
    console.log(`Duration:    ${elapsedSec}s`);
    if (result.proxyDetails) {
      console.log(`Proxy IP:    ${result.proxyDetails.ip} (${result.proxyDetails.country})`);
      console.log(`Bandwidth:   ${result.proxyDetails.bandwidthKB} KB`);
    }
  } catch (err) {
    console.error('\n❌ TEST FAILED:', err.message);
    process.exit(1);
  }
}

main();
