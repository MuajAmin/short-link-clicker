#!/usr/bin/env node
const { expandShrtslug } = require('./expandShrtslug');

(async () => {
  const args = process.argv.slice(2);
  const debug = args.includes('--debug') || args.includes('-d');
  const urlArg = args.find((arg) => !arg.startsWith('-'));

  if (!urlArg) {
    console.error('Usage: node script.js <shrtslug-url> [--debug]');
    console.error('Example: node script.js https://shrtslug.biz/xxxxx');
    process.exit(1);
  }

  try {
    const finalUrl = await expandShrtslug(urlArg, { debug });
    // On success, print only the final URL
    console.log(finalUrl);
    process.exit(0);
  } catch (err) {
    // Print meaningful failure message
    console.error(`Error: ${err.message.replace(/^Error:\s*/, '')}`);
    process.exit(1);
  }
})();
