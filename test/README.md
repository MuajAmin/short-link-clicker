# Bright Data Scraping Browser (Browser API) Testing Suite

This folder is completely isolated. No changes have been made to any files in the main production script or PM2 bot.

---

## 1. What is Bright Data Scraping Browser and How Does It Work?

Bright Data **Scraping Browser** (or Browser API) is a headless Chromium browser running in their cloud.
- No local Chromium process needs to run on the local server.
- The browser runs in the cloud, and our local Node.js application connects via **WebSocket (CDP)** on port `wss://...:9222` to run automation.
- Cloudflare Turnstile, fingerprint spoofing, and bot detection bypasses are handled directly by Bright Data in the cloud.

---

## 2. Setup & Configuration

1. First, copy `test/.env.test.example` to create `test/.env.test`:
```bash
cp test/.env.test.example test/.env.test
```

2. Open `test/.env.test` and enter your Bright Data Scraping Browser zone credentials:
```env
BRD_BROWSER_HOST=brd.superproxy.io
BRD_BROWSER_PORT=9222
BRD_BROWSER_USERNAME=brd-customer-XXXXX-zone-scraping_browser1
BRD_BROWSER_PASSWORD=your_zone_password
BRD_BROWSER_COUNTRY=us
```
> **Important Note:** You must create a **"Scraping Browser"** zone in the Bright Data dashboard (this is distinct from standard Residential or ISP proxies; Scraping Browser requires port 9222 and WebSocket support).

---

## 3. Running Tests

### Test 1: Quick Sanity & IP Check (Remote Browser Connection Test)
To verify that the remote browser connects properly and inspect remote IP/country in 5-10 seconds:
```bash
node test/test_ip.js
```
This will print the remote browser IP and save a test screenshot as `test/ip_test.png`.

---

### Test 2: Full Shortlink Resolution (Full Link Expand Test)
To test complete 3-step GPLinks shortlink resolution using Scraping Browser:
```bash
node test/test_expand.js https://gplinks.co/B1C15
```
Step-by-step flow:
1. Performs Phase 1 (Gate Bypass) on the remote browser.
2. Handles publisher countdown and clicks the button in Phase 2.
3. Solves Turnstile and extracts the final link in Phase 3.
4. Saves screenshots in the `test/` folder (`phase1_landed.png`, `phase3_final.png`).

---

## 4. Current Production Setup vs Scraping Browser

| Feature | Current Production Setup (Main Bot) | Bright Data Scraping Browser |
| :--- | :--- | :--- |
| **Where Browser Runs** | Local Server (Xvfb Virtual Screen) | Bright Data Cloud (Remote Server) |
| **Connection Method** | HTTP Proxy (`brd.superproxy.io:22225`) | WebSocket CDP (`wss://...:9222`) |
| **Bandwidth Control** | Smart Mocking (0 bytes ad bandwidth) | Cloud Data Bandwidth |
| **Cost / Expense** | Much lower (Proxy data only) | Higher (Browser hours + data charges) |
| **Turnstile Solving** | Local `puppeteer-real-browser` (2-4 seconds) | Bright Data Remote Captcha Solver |
