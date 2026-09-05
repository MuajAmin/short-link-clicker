#!/usr/bin/env node
require('dotenv').config();
const { expandGplinks } = require('./expandGplinks');

(async () => {
  const args = process.argv.slice(2);
  const debug = args.includes('--debug') || args.includes('-d');
  const urlArg = args.find((arg) => !arg.startsWith('-'));

  if (!urlArg) {
    console.error('Usage: node script.js <gplinks-url> [--debug]');
    console.error('Example: node script.js https://gplinks.co/GKfz3ncd');
    process.exit(1);
  }

  try {
    const finalUrl = await expandGplinks(urlArg, { debug });
    // On success, print only the final URL
    console.log(finalUrl);
    process.exit(0);
  } catch (err) {
    // Print meaningful failure message
    console.error(`Error: ${err.message.replace(/^Error:\s*/, '')}`);
    process.exit(1);
  }
})();
