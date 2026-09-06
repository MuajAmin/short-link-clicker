/**
 * Test 1: Quick Sanity & IP Check via Bright Data Scraping Browser (Browser API)
 *
 * This connects to Bright Data's remote cloud browser via WebSocket (CDP),
 * navigates to lumtest.com/myip.json, and prints the remote browser's IP and country.
 *
 * Usage:
 *   node test/test_ip.js
 */

'use strict';

const path = require('path');
const fs = require('fs');

// Load environment from test/.env.test (preferred) or parent .env
const testEnvPath = path.join(__dirname, '.env.test');
if (fs.existsSync(testEnvPath)) {
  require('dotenv').config({ path: testEnvPath });
} else {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
}

const puppeteer = require('rebrowser-puppeteer-core');

function getWsEndpoint() {
  if (process.env.BRD_BROWSER_WS) {
    return process.env.BRD_BROWSER_WS;
  }

  const host = process.env.BRD_BROWSER_HOST || 'brd.superproxy.io';
  const port = process.env.BRD_BROWSER_PORT || 9222;
  const user = process.env.BRD_BROWSER_USERNAME || process.env.BRIGHT_DATA_PROXY_USERNAME;
  const pass = process.env.BRD_BROWSER_PASSWORD || process.env.BRIGHT_DATA_PROXY_PASSWORD;
  const country = process.env.BRD_BROWSER_COUNTRY || '';

  if (!user || !pass) {
    console.error('\n❌ ERROR: Bright Data Scraping Browser credentials missing!');
    console.error('Please create test/.env.test with your Scraping Browser zone credentials.');
    console.error('See test/.env.test.example for instructions.\n');
    process.exit(1);
  }

  let usernameWithCountry = user;
  if (country && !usernameWithCountry.includes('-country-')) {
    usernameWithCountry += `-country-${country.toLowerCase()}`;
  }

  const encodedUser = encodeURIComponent(usernameWithCountry);
  const encodedPass = encodeURIComponent(pass);

  return `wss://${encodedUser}:${encodedPass}@${host}:${port}`;
}

async function run() {
  const wsEndpoint = getWsEndpoint();
  const maskedEndpoint = wsEndpoint.replace(/:([^:@]+)@/, ':****@');
  console.log(`\nConnecting to Bright Data Scraping Browser: ${maskedEndpoint}...`);

  let browser;
  try {
    const startTime = Date.now();
    browser = await puppeteer.connect({
      browserWSEndpoint: wsEndpoint
    });
    console.log(`✓ Connected to remote browser in ${Date.now() - startTime}ms`);

    const page = await browser.newPage();
    console.log('Navigating to https://lumtest.com/myip.json to inspect remote IP...');

    await page.goto('https://lumtest.com/myip.json', { waitUntil: 'networkidle2', timeout: 30000 });
    const content = await page.evaluate(() => document.body.innerText);

    try {
      const ipData = JSON.parse(content);
      console.log('\n═══════════════════════════════════════════');
      console.log('  BRIGHT DATA REMOTE BROWSER IP DETAILS    ');
      console.log('═══════════════════════════════════════════');
      console.log(`  IP Address : ${ipData.ip}`);
      console.log(`  Country    : ${ipData.country}`);
      if (ipData.geo) {
        console.log(`  City       : ${ipData.geo.city || 'N/A'}`);
        console.log(`  Region     : ${ipData.geo.region_name || 'N/A'}`);
      }
      if (ipData.asn) {
        console.log(`  ISP / ASN  : ${ipData.asn.org_name || 'N/A'}`);
      }
      console.log('═══════════════════════════════════════════\n');
    } catch (_) {
      console.log('Response content:', content);
    }

    const screenshotPath = path.join(__dirname, 'ip_test.png');
    await page.screenshot({ path: screenshotPath });
    console.log(`✓ Screenshot saved to: ${screenshotPath}`);

  } catch (err) {
    console.error('\n❌ Connection or execution failed:', err.message);
    if (err.message.includes('407') || err.message.includes('authentication')) {
      console.error('Note: Make sure your Bright Data zone is of type "Scraping Browser" (not standard residential proxy).');
      console.error('Standard residential proxy uses port 22225 (HTTP), whereas Scraping Browser uses port 9222 (WebSocket).');
    }
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
      console.log('Browser closed cleanly.');
    }
  }
}

run();
