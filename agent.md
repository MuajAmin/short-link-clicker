# AGENT.MD — Architecture, Networking & Operations Guide

> **Target Audience:** AI Coding Agents & Engineers maintaining or extending this codebase.
> **Project:** `shrtslug.biz` Shortlink Expander (`short-link-clicker`)
> **GitHub Repository:** `git@github.com:MuajAmin/short-link-clicker.git`

---

## 1. Executive Summary & Objective

This project automates the resolution of multi-step, countdown-protected, ad-heavy shortlinks (such as `shrtslug.biz`) to reliably extract their true destination URLs (e.g., Telegram channels, direct download links).

### Key Architecture Components
- **Runtime:** Node.js (v18+)
- **Browser Automation:** `puppeteer-real-browser` with `rebrowser-puppeteer-core` (anti-CDP detection patch).
- **Virtual Display:** `Xvfb` (X Virtual Frame Buffer, 1920x1080x24) for native headful desktop emulation.
- **Bypass Capabilities:** Automatic Cloudflare Turnstile resolution, 10s progress bar synchronization, and multi-hop form chain navigation.

---

## 2. Multi-Hop Redirect Flow Architecture

Shortened links from `shrtslug.biz` do not redirect directly via standard HTTP 301/302 headers. Instead, they require navigating through a sequence of 4 to 6 intermediate ad/cloaking pages (SafeLink/SFB engine):

```mermaid
graph TD
    A["Input URL: https://shrtslug.biz/94SDz"] --> B["Hop 1: shrtslug.biz Landing"]
    B -->|"Submit Free CTA (.sfb-cta-free)"| C["Hop 2: technons.com (Article 1)"]
    C -->|"Click Start + Solve Cloudflare Turnstile"| D["Submit Verify API (POST /api-endpoint/verify)"]
    D -->|"speed_token + next_page"| E["Hop 3: tournguide.com (Article 2)"]
    E -->|"Click Start + 10s Progress Bar Timer"| F["Submit Verify API (POST /api-endpoint/verify)"]
    F -->|"speed_token + next_page"| G["Hop 4: dailyjobposting.xyz (Article 3)"]
    G -->|"Click Start + Progress Bar Timer"| H["Submit Verify API (POST /api-endpoint/verify)"]
    H -->|"speed_token + next_page"| I["Hop 5: financefernly.com (Article 4)"]
    I -->|"Click Start + Progress Bar Timer"| J["Submit Verify API (POST /api-endpoint/verify)"]
    J -->|"Extract { final: 'https://t.me/freejinis' }"| K["Final Destination: https://t.me/freejinis"]
```

---

## 3. Engineering Challenges & Solutions

### A. Bright Data Scraping Browser Limitation
- **Discovery**: Bright Data's Scraping Browser explicitly blocks `technons.com` across all proxies:
  `Protocol error (Page.navigate): Access denied: technons.com is classified as Streaming Media and blocked by Bright Data as it might breach Bright Data usage policy.`
- **Resolution**: Transitioned to local Chromium execution via `Xvfb`. This allows direct, unrestricted outbound access on ports 80/443 without external proxy policy blocks.

### B. Cloudflare Turnstile Bypass
- **The Challenge**: Turnstile actively checks for CDP leaks (`Runtime.enable`, modified Error stacks, `cdc_` properties), resulting in `Verification failed` under standard headless automation.
- **Resolution**: Integrated `puppeteer-real-browser`, which utilizes `rebrowser-puppeteer-core`. This eliminates CDP leakage and presents a genuine desktop browser profile to Cloudflare, resolving Turnstile automatically in 1–4 seconds.

### C. Server-Side Timer Validation
- **The Challenge**: The server returns `{"status":"error","data":"Time Verification failed, please refresh this page and try again."}` if the verify form is submitted prematurely.
- **Resolution**:
  1. Synchronized with the inline `.progress-done` element until it reaches 100%.
  2. Enforced a minimum 12-second floor per page before posting verification data.
  3. Computed and transmitted the exact `time_spent` parameter relative to the page initialization timestamp.

---

## 4. Project Files & Structure

- **`expandShrtslug.js`**: Core module containing the multi-hop resolution loop, Turnstile solver, timer synchronizer, and verify form submission logic.
- **`script.js`**: CLI entrypoint with clean unix-friendly output (destination URL only on `stdout`) and optional `--debug` flag.
- **`package.json`**: Dependency definitions (`puppeteer-real-browser`, `playwright-core`, etc.).
- **`README.md`**: User-facing installation and usage documentation.
- **`.gitignore`**: Excludes secrets (`.env`), screenshots, logs, and `node_modules`.

---

## 5. How to Run & Test

### Basic CLI Usage
```bash
node script.js https://shrtslug.biz/94SDz
```
*Output:*
```text
https://t.me/freejinis
```

### Verbose Debug Mode
```bash
node script.js https://shrtslug.biz/94SDz --debug
```

### Programmatic Usage
```javascript
const { expandShrtslug } = require('./expandShrtslug');

(async () => {
  const finalUrl = await expandShrtslug('https://shrtslug.biz/94SDz');
  console.log('Final URL:', finalUrl);
})();
```

---

## 6. Maintenance Rules

1. **Keep Secrets Out of Version Control**: Ensure `.env` is never committed.
2. **Preserve Clean Output**: `stdout` must remain reserved strictly for the destination URL in non-debug mode.
