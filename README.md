# Short Link Expander & Auto Clicker

A robust, multi-step URL shortener resolver designed to bypass multi-hop ad walls, timer countdowns, cloaking pages, and Cloudflare Turnstile challenges to extract the true final destination URL.

## Features

- **Multi-Step Traversals**: Follows the complete redirect and POST form submission chain across 4-6+ intermediate pages (e.g. `shrtslug.biz` -> `technons.com` -> `tournguide.com` -> `dailyjobposting.xyz` -> `financefernly.com` -> destination).
- **Cloudflare Turnstile Resolution**: Integrates undetected real browser automation with virtual display (`xvfb`) and anti-CDP patch (`rebrowser`) to reliably pass Turnstile challenges.
- **Server Timer Synchronization**: Accurately tracks countdowns and satisfies anti-bot server time verification requirements (`time_spent`).
- **Clean CLI Output**: In standard mode, outputs strictly the final destination URL to `stdout` for easy piping into other scripts and tools.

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
node script.js https://shrtslug.biz/94SDz
```
Output:
```text
https://t.me/freejinis
```

### Verbose / Debug Mode

```bash
node script.js https://shrtslug.biz/94SDz --debug
```

### Programmatic Usage

```javascript
const { expandShrtslug } = require('./expandShrtslug');

(async () => {
  const finalUrl = await expandShrtslug('https://shrtslug.biz/94SDz', { debug: false });
  console.log('Final URL:', finalUrl);
})();
```

## License

MIT
