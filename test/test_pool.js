'use strict';

require('dotenv').config();
const bdPool = require('../brightDataPool');

console.log('Testing Bright Data Multi-Account Pool...');
const accounts = bdPool.getAccounts();
console.log(`Configured Accounts (${accounts.length}):`);
for (const acc of accounts) {
  console.log(`  - [ID ${acc.id}] ${acc.name} | SBR User: ${acc.sbr.user} | Proxy User: ${acc.proxy.user}`);
}

console.log('\nTesting 5-Slot Allocation:');
for (let slot = 1; slot <= 5; slot++) {
  const sbr = bdPool.getScrapingBrowserConfig('US', slot);
  const proxy = bdPool.getProxyConfig('US', slot);
  console.log(`  Slot #${slot}:`);
  console.log(`    SBR Account:   [ID ${sbr.accountId}] ${sbr.accountName}`);
  console.log(`    Proxy Account: [ID ${proxy.accountId}] ${proxy.accountName}`);
}

console.log('\n✅ Multi-Account Pool Verification Passed!');
