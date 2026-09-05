# AGENT.MD — Architecture, Networking & Operations Guide

> **Target Audience:** AI Coding Agents & Engineers maintaining or extending this codebase.
> **Project:** `gplinks.co` Shortlink Expander (`short-link-clicker`)
> **GitHub Repository:** `git@github.com:MuajAmin/short-link-clicker.git`

---

## 1. Executive Summary & Objective

This project automates the complete end-to-end resolution of multi-step, countdown-protected, ad-heavy shortlinks from `gplinks.co` / `gplinks.com` to reliably extract their true destination URLs (e.g. `https://videohost-edge.muajamin2021.workers.dev/`).

### Key Architecture Components
- **Runtime:** Node.js (v18+)
- **Browser Automation:** `puppeteer-real-browser` with `rebrowser-puppeteer-core` (anti-CDP detection patch).
- **Virtual Display:** `Xvfb` (X Virtual Frame Buffer, 1920x1080x24) for native headful desktop emulation.
- **Bypass Capabilities:** Subscription gate bypass (`?skip_sub=1`), publisher blog multi-step countdown handling (Steps 1..3 via DOM), and Cloudflare Turnstile automated solving.

---

## 2. Multi-Phase Redirect Flow Architecture

Shortened links from `gplinks.co` do not redirect directly via standard HTTP 301/302 headers. Instead, they require navigating through a sequence of intermediate gate pages, publisher blogs, and final verification:

```mermaid
graph TD
    A["Input URL: https://gplinks.co/GKfz3ncd"] --> B["Phase 1: Gate Bypass (?skip_sub=1)"]
    B -->|"302 Redirect Chain"| C["Publisher Article (aquaguardservices.co.in)"]
    C -->|"Step 1: 15s Timer -> VERIFY -> CONTINUE"| D["Publisher Step 2"]
    D -->|"Step 2: 15s Timer -> VERIFY -> CONTINUE"| E["Publisher Step 3"]
    E -->|"Step 3: 15s Timer -> VERIFY -> CONTINUE"| F["Phase 3: GPLinks Final Verification"]
    F -->|"Solve Turnstile + Wait 3s Timer"| G["Click 'Get Link' + Submit #go-link Form"]
    G -->|"AJAX / Navigation"| H["Final Destination URL"]
```

---

## 3. Engineering Insights & Solutions

### A. Phase 1 Gate Bypass
- Navigating directly to `${shortlinkUrl}?skip_sub=1` bypasses the user-interaction requirement and immediately triggers the 302 redirect chain to the publisher article.

### B. Natural DOM Flow vs REST Bypasses
- Simulating natural clicks on the publisher's `.gpf-btn--verify` and `.gpf-btn--continue` buttons allows the WordPress `gplinks-flow` script to handle impression beacons and navigation (`window.location.href`) legitimately.
- This preserves the genuine publisher `Referer` and session cookies, preventing anti-bot flags like `error_code=ip_changed` or `error_code=session_expired`.

### C. Cloudflare Turnstile Bypass
- Turnstile is resolved in 2–4 seconds using `puppeteer-real-browser` + `rebrowser-puppeteer-core`, which injects the token into `input[name="cf-turnstile-response"]`. Once `btnDisabled === false` and `tokenLen > 50`, the script triggers `a.get-link` and `#go-link` submit.

---

## 4. Project Files & Structure

- **`expandGplinks.js`**: Core module containing the 3-phase resolution loop, gate bypass, publisher countdown handler, and Turnstile solver.
- **`script.js`**: CLI entrypoint with clean unix-friendly output (destination URL only on `stdout`) and optional `--debug` flag.
- **`worker.js`**: 24/7 background daemon with configurable delay intervals, statistics tracking, and Telegram alerts.
- **`links.txt`**: Active shortlink target list.
- **`proxies.txt`**: Optional proxy rotation configuration.
- **`package.json`**: Dependency and script definitions.
- **`README.md`**: User-facing installation and usage documentation.

---

## 5. How to Run & Test

### Basic CLI Usage
```bash
node script.js https://gplinks.co/GKfz3ncd
```
*Output:*
```text
https://videohost-edge.muajamin2021.workers.dev/
```

### Verbose Debug Mode
```bash
node script.js https://gplinks.co/GKfz3ncd --debug
```

### Programmatic Usage
```javascript
const { expandGplinks } = require('./expandGplinks');

(async () => {
  const finalUrl = await expandGplinks('https://gplinks.co/GKfz3ncd');
  console.log('Final URL:', finalUrl);
})();
```

---

## 6. Maintenance Rules

1. **Preserve Clean Output**: `stdout` must remain reserved strictly for the destination URL in non-debug mode.
2. **Handle IP Cooldowns**: Ensure intervals between requests from the same IP are at least 60 seconds.
