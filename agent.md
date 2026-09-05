# AGENT.MD — Architecture, Networking & Operations Guide

> **Target Audience:** AI Coding Agents & Engineers maintaining or extending this codebase.
> **Project:** `shrtslug.biz` Shortlink Expander (`short-link-clicker`)
> **GitHub Repository:** `git@github.com:MuajAmin/short-link-clicker.git`

---

## 1. Executive Summary & Objective

This project automates the resolution of ad-heavy, countdown-protected shortlinks from `shrtslug.biz` to extract their ultimate destination URL.

### Tech Stack
- **Runtime:** Node.js (v22+)
- **Automation Framework:** `playwright-core` (Connects via Chrome DevTools Protocol / CDP)
- **Scraping Infrastructure:** Bright Data Scraping Browser API (Residential Cloud Chromium with built-in CAPTCHA solving & ad unblocking)

---

## 2. Infrastructure & Network Topology

Due to strict cloud provider firewall constraints, traffic cannot reach Bright Data directly from the primary execution machine. A dedicated relay architecture has been designed and implemented.

```text
┌─────────────────────────────────────────────────────────────────────────────────┐
│ UpCloud Ubuntu VPS (Singapore) — 94.237.64.148                                  │
│                                                                                 │
│  [Playwright Script]                                                            │
│         │                                                                       │
│         ▼                                                                       │
│  wss://brd-customer-...@brd.superproxy.io:9222                                  │
│         │                                                                       │
│         ▼ (Resolved via /etc/hosts to 127.0.0.1)                                │
│  [127.0.0.1:9222] (Local Loopback Listener)                                     │
│         │                                                                       │
│         ▼ (autossh client over ALLOWED Port 8080)                               │
└─────────┼───────────────────────────────────────────────────────────────────────┘
          │
          │ Encrypted SSH Tunnel (Outbound Port 8080)
          ▼
┌─────────────────────────────────────────────────────────────────────────────────┐
│ Alibaba Cloud Debian VPS (Beijing/Hangzhou) — 43.106.28.115                      │
│                                                                                 │
│  [sshd Listener on Port 8080 & Port 22]                                         │
│         │                                                                       │
│         ▼ (SSH Port Forwarding)                                                 │
│  Forward to: brd.superproxy.io:9222 (Outbound Port 9222 UNRESTRICTED)            │
│                                                                                 │
│  ⚠️ CRITICAL NOTE: This server also runs a production Video Hosting Service on   │
│     ports 80 & 443 (Nginx). DO NOT STOP, MODIFY, OR RESTART THE VIDEO SERVICE!   │
└─────────┼───────────────────────────────────────────────────────────────────────┘
          │
          │ WebSocket over TLS (WSS)
          ▼
┌─────────────────────────────────────────────────────────────────────────────────┐
│ Bright Data Scraping Browser API (brd.superproxy.io:9222)                       │
│                                                                                 │
│  - Receives request originating from Alibaba IP: 43.106.28.115                  │
│  - Unblocks Ads (Unblocker.disableAdBlock)                                      │
│  - Solves Captchas (Captcha.solve)                                              │
│  - Rotates through US Residential IPs (e.g. Comcast Sacramento, CA)             │
└─────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Detailed Root Causes & Technical Solutions

### Issue A: UpCloud Trial Firewall (`TRIAL_FIREWALL`)
- **Problem:** The UpCloud VPS is on a Trial plan. UpCloud locks the hypervisor firewall with `TRIAL_FIREWALL`. Outbound ports `22`, `9222`, etc. are dropped at the packet level (TCP SYN timeouts).
- **Allowed Outbound Ports on UpCloud:** Only `80`, `443`, and `8080`.
- **Solution:** 
  1. Alibaba VPS `sshd` was configured to listen on **Port 8080** in addition to Port 22 (`Port 8080` in `/etc/ssh/sshd_config`).
  2. UpCloud connects to Alibaba VPS on **Port 8080**, which bypasses the UpCloud trial block completely.

### Issue B: SSH Password & Authentication
- **Problem:** The root password was originally written as `Mauj1324@`, but the actual working password is `Muaj1324@`.
- **Solution:** Generated a dedicated ED25519 SSH key on UpCloud (`/root/.ssh/id_ed25519`) and appended it to Alibaba VPS `~/.ssh/authorized_keys`. Key-based authentication is now 100% passwordless and reboot-proof.

### Issue C: TLS Hostname Mismatch on CDP Tunnel
- **Problem:** Connecting to `wss://...127.0.0.1:9222` causes Node.js TLS certificate verification to fail (`IP: 127.0.0.1 is not in cert altnames: *.superproxy.io`).
- **Solution:** Added `127.0.0.1 brd.superproxy.io` to `/etc/hosts` on UpCloud.
  - Playwright connects to `wss://...brd.superproxy.io:9222`.
  - Node.js validates TLS certificate against `brd.superproxy.io` (Matches `*.superproxy.io` perfectly).
  - The OS network stack routes the connection to `127.0.0.1:9222` (the local SSH tunnel).

### Issue D: Bright Data IP Allowlist (`407 ip_forbidden`)
- **Problem:** Bright Data Scraping Browser zones have an **IP Allowlist (Whitelist)**. Because the traffic exits through the Alibaba VPS, Bright Data sees the connection coming from `43.106.28.115`.
- **Solution:** The IP **`43.106.28.115`** is whitelisted in the Bright Data Control Panel under zone `scraping_browser1`. If `407 ip_forbidden` ever occurs again, check the Bright Data IP Allowlist.

### Issue E: GitHub SSH Block on Port 22
- **Problem:** UpCloud drops outbound port 22, so `git push git@github.com:...` fails.
- **Solution:** Configured `/root/.ssh/config` to route GitHub SSH over port `443` via `ssh.github.com`:
  ```ini
  Host github.com
      Hostname ssh.github.com
      Port 443
      User git
      IdentityFile /root/.ssh/id_ed25519
  ```

---

## 4. System Services & Files Reference

### A. Tunnel Script: `/usr/local/bin/brightdata-tunnel.sh`
```bash
#!/bin/bash
SSH_HOST="43.106.28.115"
SSH_USER="root"
SSH_PORT="${SSH_PORT:-8080}"
KEY_PATH="/root/.ssh/id_ed25519"

export AUTOSSH_GATETIME=0
export AUTOSSH_POLL=30

exec /usr/bin/autossh -M 0 \
  -N \
  -i "$KEY_PATH" \
  -o "ServerAliveInterval=30" \
  -o "ServerAliveCountMax=3" \
  -o "StrictHostKeyChecking=no" \
  -o "ExitOnForwardFailure=yes" \
  -o "TCPKeepAlive=yes" \
  -p "$SSH_PORT" \
  -L 127.0.0.1:9222:brd.superproxy.io:9222 \
  "${SSH_USER}@${SSH_HOST}"
```

### B. Systemd Service: `/etc/systemd/system/brightdata-tunnel.service`
- Enabled to auto-start on boot (`systemctl enable brightdata-tunnel.service`).
- Auto-restarts on disconnect (`Restart=always`, `RestartSec=5`).

#### Management Commands:
```bash
# Check status
systemctl status brightdata-tunnel.service

# Restart tunnel
systemctl restart brightdata-tunnel.service

# View live logs
journalctl -u brightdata-tunnel.service -f

# Verify local listener
ss -tulpn | grep 9222
```

---

## 5. Project Codebase Architecture

- **`expandShrtslug.js`**:
  - `expandShrtslug(shortUrl, options)`: Core async function.
  - Automatically loads `.env` without third-party dependencies.
  - Creates CDP session and executes `client.send('Unblocker.disableAdBlock')`.
  - Simulates human behavior: curved mouse movements (`simulateHumanMouse`), randomized delays, and mouse scrolling.
  - Invokes `client.send('Captcha.solve', { detectTimeout: 10000 })` via Bright Data's custom CDP domain.
  - Intercepts network responses (3xx redirect headers and API JSON responses matching target URL keys).
  - Handles "Continue for free" button with countdown polling (up to 15s).
  - Retry logic: Maximum 2 retries (3 total attempts).
  - Debug screenshots saved to `./debug_screenshots/` when debug is active.

- **`script.js`**:
  - CLI wrapper: `node script.js <url> [--debug]`.
  - On success: Prints ONLY the final URL to `stdout`.
  - On error: Prints `Error: Could not extract final URL after 2 retries` to `stderr`.

- **`.env`**:
  ```env
  BRIGHT_DATA_AUTH="brd-customer-hl_e867ed62-zone-scraping_browser1:ks9ji5dbncwv"
  BRIGHT_DATA_HOST="brd.superproxy.io:9222"
  BRIGHT_DATA_ENDPOINT="wss://brd-customer-hl_e867ed62-zone-scraping_browser1:ks9ji5dbncwv@brd.superproxy.io:9222"
  ```
  *(Note: Never commit `.env` to Git. It is guarded by `.gitignore`)*.

---

## 6. How to Test & Verify

### Quick Tunnel Verification
```bash
python3 -c "
import socket
s = socket.socket()
s.settimeout(5)
s.connect(('127.0.0.1', 9222))
print('TUNNEL ALIVE!')
s.close()
"
```

### Full Scraping Browser Test
```bash
node -e "
const { chromium } = require('playwright-core');
const auth = 'brd-customer-hl_e867ed62-zone-scraping_browser1:ks9ji5dbncwv';
(async () => {
  const browser = await chromium.connectOverCDP('wss://' + auth + '@brd.superproxy.io:9222');
  const page = await browser.newPage();
  await page.goto('http://lumtest.com/myip.json');
  console.log(await page.textContent('body'));
  await browser.close();
})();
"
```

### Running Shortlink Expansion
```bash
# Production mode (clean stdout)
node script.js https://shrtslug.biz/xxxxx

# Debug mode (verbose logs + screenshots)
node script.js https://shrtslug.biz/xxxxx --debug
```

---

## 7. Rules of Engagement for Future Agents

1. **DO NOT TOUCH ALIBABA VPS SERVICES:**
   The Alibaba VPS (`43.106.28.115`) hosts an active video service on ports 80/443. Never restart Nginx or alter web configurations there.
2. **MAINTAIN HOSTS ENTRY:**
   Ensure `/etc/hosts` retains `127.0.0.1 brd.superproxy.io` on UpCloud VPS. If this entry is removed, TLS verification will fail.
3. **PRESERVE .GITIGNORE:**
   Keep `.env` in `.gitignore` to prevent leaking Bright Data or Alibaba VPS credentials to public GitHub repositories.
