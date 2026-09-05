# Short Link Expander & Auto Clicker (GPLinks Engine)

A robust, multi-step URL shortener resolver designed to bypass multi-hop ad walls, timer countdowns, publisher blog flows, and Cloudflare Turnstile challenges to extract the true final destination URL.

## Features

- **Multi-Step Traversals**: Follows the complete redirect, gate bypass, publisher blog countdowns, and final link retrieval flow across intermediate ad pages (`gplinks.co` -> publisher blog -> `gplinks.co` -> destination).
- **Cloudflare Turnstile Resolution**: Integrates undetected real browser automation with virtual display (`xvfb`) and anti-CDP patch (`rebrowser`) to reliably pass Turnstile challenges.
- **Publisher Flow Synchronization**: Accurately tracks WordPress publisher countdowns (`Step 1 of 3` to `Step 3 of 3`) and satisfies anti-bot server verification.
- **Clean CLI Output**: In standard mode, outputs strictly the final destination URL to `stdout` for easy piping into other scripts and tools.
- **24/7 Worker Loop**: Automated continuous processing daemon with delay intervals, IP protection, and Telegram notifications.

## Prerequisites

- **Linux (Debian/Ubuntu)**:
  ```bash
  sudo apt-get update && sudo apt-get install -y xvfb chromium-browser
  ```
- **Node.js**: v18 or higher

## Installation

```bash
git clone git@github.com:MuajAmin/short-link-clicker.git
cd short-link-clicker
npm install
```

## Usage

### Basic Usage (Clean Output)

```bash
node script.js https://gplinks.co/GKfz3ncd
```
Output:
```text
https://videohost-edge.muajamin2021.workers.dev/
```

### Verbose / Debug Mode

```bash
node script.js https://gplinks.co/GKfz3ncd --debug
```

### Programmatic Usage

```javascript
const { expandGplinks } = require('./expandGplinks');

(async () => {
  const finalUrl = await expandGplinks('https://gplinks.co/GKfz3ncd', { debug: false });
  console.log('Final URL:', finalUrl);
})();
```

### 24/7 Background Worker

```bash
node worker.js
```

## License

MIT
