# 🌐 PORT.MD — VPS Networking, Firewall & Tunnel Architecture

> **Notice for AI Coding Agents:**
> Read this document BEFORE attempting to connect to any external proxy, API, or service on non-standard ports. 
> This VPS has strict hypervisor-level outbound firewall rules. Direct outbound connections on custom ports will **time out / fail**.
> Follow the instructions below to open/route ports via the persistent relay tunnel.

---

## 1. UpCloud Hypervisor Firewall Limitation

This VPS is hosted on an **UpCloud Trial Instance**, which enforces a hypervisor-level network filter (`TRIAL_FIREWALL`):
* **ALLOWED Outbound Ports:** Only `80` (HTTP), `443` (HTTPS), and `8080`.
* **BLOCKED Outbound Ports:** All other ports (`22`, `1111`, `2222`, `7000`, `9222`, `22225`, etc.) are dropped at the packet level (TCP SYN timeout).

---

## 2. Relay Architecture: Alibaba VPS SSH Tunnel

To bypass this restriction, all external traffic on custom ports is routed through an **Alibaba Cloud VPS** that has unrestricted outbound internet access.

```
┌────────────────────────────────────────────────────────┐
│ UpCloud VPS (AutoClicker Host)                         │
│                                                        │
│  - App connects to: 127.0.0.1:<PORT>                   │
│  - Or domain mapped to 127.0.0.1 via /etc/hosts        │
└────────────────────────┬───────────────────────────────┘
                         │
                         │ Outbound SSH via ALLOWED Port 8080
                         ▼
┌────────────────────────────────────────────────────────┐
│ Alibaba Cloud VPS (43.106.28.115:8080)                 │
│                                                        │
│  - Unrestricted internet access                        │
│  ⚠️ DO NOT STOP OR MODIFY SERVICES ON THIS SERVER      │
│     (Hosts production video services on ports 80/443)  │
└────────────────────────┬───────────────────────────────┘
                         │
                         │ Open Internet
                         ▼
┌────────────────────────────────────────────────────────┐
│ Destination Services:                                  │
│  - brd.superproxy.io:9222    (Bright Data SBR CDP)     │
│  - brd.superproxy.io:22225   (Bright Data ISP Proxy)   │
│  - resi-bridge-us.rainproxy.io:2222 (RainProxy US SOCKS5)    │
│  - resi-bridge-us.rainproxy.io:3333 (RainProxy WW SOCKS5/HTTP)│
└────────────────────────────────────────────────────────┘
```

### Tunnel Credentials & Info:
* **Host:** `43.106.28.115`
* **SSH Port:** `8080` *(Matches UpCloud's allowed port)*
* **SSH User:** `root`
* **SSH Key:** `/root/.ssh/id_ed25519` *(Passwordless ed25519 authentication)*
* **Autossh Service:** `brightdata-tunnel.service`

---

## 3. Active Port Mappings (Currently Configured)

| Local Address & Port | Target Host & Port | Target Protocol | Service / Purpose |
| :--- | :--- | :--- | :--- |
| `127.0.0.1:9222` | `brd.superproxy.io:9222` | WSS / CDP | Bright Data Scraping Browser API |
| `127.0.0.1:22225` | `brd.superproxy.io:22225` | HTTP Proxy | Bright Data Static ISP Proxy Pool |
| `127.0.0.1:2222` | `resi-bridge-us.rainproxy.io:2222` | SOCKS5 Proxy | RainProxy US Residential Proxy |
| `127.0.0.1:3333` | `resi-bridge-us.rainproxy.io:3333` | SOCKS5/HTTP Proxy | RainProxy Worldwide Residential Proxy |

---

## 4. How to Add a New Port or Proxy (Step-by-Step Guide)

When you need to connect to a new proxy server or remote port (e.g. `new-proxy.com:5555`), follow these steps:

### Step 1: Add Port Forwarding to Tunnel Script
Edit `/usr/local/bin/brightdata-tunnel.sh`:
```bash
# Add a new -L line:
-L 127.0.0.1:<LOCAL_PORT>:<REMOTE_HOST>:<REMOTE_PORT> \
```
*Example:*
```bash
  -p "$SSH_PORT" \
  -L 127.0.0.1:9222:brd.superproxy.io:9222 \
  -L 127.0.0.1:22225:brd.superproxy.io:22225 \
  -L 127.0.0.1:2222:resi-bridge-us.rainproxy.io:2222 \
  -L 127.0.0.1:3333:resi-bridge-us.rainproxy.io:3333 \
  -L 127.0.0.1:5555:new-proxy.com:5555 \
  "${SSH_USER}@${SSH_HOST}"
```

### Step 2: Update `/etc/hosts` (If Domain Needs to Match TLS/Headers)
If the client code connects using a hostname (for TLS certificate validity or host header matching), map the hostname to `127.0.0.1` in `/etc/hosts`:
```text
127.0.0.1 new-proxy.com
```

### Step 3: Restart the Tunnel Service
```bash
systemctl restart brightdata-tunnel.service
```

### Step 4: Verify the Port is Listening
```bash
ss -tlpn | grep <LOCAL_PORT>
```
You should see `ssh` listening on `127.0.0.1:<LOCAL_PORT>`.

### Step 5: Test Connectivity
```bash
# For HTTP proxy:
curl -v -x "http://user:pass@127.0.0.1:<LOCAL_PORT>" http://ip-api.com/json

# For SOCKS5 proxy:
curl -v --socks5-hostname "user:pass@127.0.0.1:<LOCAL_PORT>" http://ip-api.com/json
```

---

## 5. Quick Troubleshooting Commands

* **Check Tunnel Status:**
  ```bash
  systemctl status brightdata-tunnel.service
  ```
* **View Tunnel Logs:**
  ```bash
  journalctl -u brightdata-tunnel.service -n 50 --no-pager
  ```
* **Check Listening Ports:**
  ```bash
  ss -tlpn | grep -E "2222|9222|22225"
  ```
* **Test Alibaba VPS Reachability directly from UpCloud:**
  ```bash
  nc -zvw3 43.106.28.115 8080
  ```

---

## 6. Critical Operational Rules

1. **NEVER modify or restart web services on Alibaba VPS:**
   The relay VPS (`43.106.28.115`) runs a live video hosting service on ports 80 and 443. Never touch Nginx, Docker, or web services there.
2. **Preserve `/etc/hosts` entries:**
   Do not overwrite `/etc/hosts` without preserving `127.0.0.1 brd.superproxy.io` and `127.0.0.1 resi-bridge-us.rainproxy.io`.
3. **Keep `DROPLINK_PROXY` in `.env`:**
   Droplink uses `socks5h://...` pointing to `resi-bridge-us.rainproxy.io:2222`.
