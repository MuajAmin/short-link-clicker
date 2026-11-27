#!/usr/bin/env node
/**
 * ╔══════════════════════════════════════════════════════════════════╗
 * ║          AUTOCLICKER TELEGRAM BOT — Premium Control Panel       ║
 * ║                    Beautiful UI + Full Control                   ║
 * ╚══════════════════════════════════════════════════════════════════╝
 *
 * Features:
 *  • Beautiful inline keyboard menus
 *  • Link management (add/remove/view/clear links.txt)
 *  • Worker control (pause/resume/skip/restart)
 *  • Live statistics & earnings dashboard
 *  • System monitoring (RAM, uptime, process info)
 *  • Settings management (delay range, browser mode)
 *  • Earnings log analysis & export
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { execSync } = require('child_process');
const bdPool = require('./brightDataPool');
const providerManager = require('./providerManager');

// ═══════════════════════════════════════════════════
// PATHS & CONFIG
// ═══════════════════════════════════════════════════

const LINKS_FILE = path.join(__dirname, 'links.txt');
const EARNINGS_LOG = path.join(__dirname, 'earnings.log');
const ENV_FILE = path.join(__dirname, '.env');

// ═══════════════════════════════════════════════════
// COUNTRY & DISPLAY HELPERS
// ═══════════════════════════════════════════════════

const COUNTRY_NAMES = {
  IN: 'India', BD: 'Bangladesh', ID: 'Indonesia', US: 'United States',
  GB: 'United Kingdom', CA: 'Canada', AU: 'Australia', DE: 'Germany',
  FR: 'France', IT: 'Italy', ES: 'Spain', NL: 'Netherlands',
  JP: 'Japan', SG: 'Singapore', TR: 'Turkey', RU: 'Russia',
  PL: 'Poland', MY: 'Malaysia', HK: 'Hong Kong', IL: 'Israel',
  CO: 'Colombia', SE: 'Sweden', NO: 'Norway', DK: 'Denmark',
  CH: 'Switzerland', RO: 'Romania', CZ: 'Czech Republic'
};

function getCountryFlag(code) {
  if (!code || typeof code !== 'string' || code.length !== 2) return '🌐';
  const upper = code.toUpperCase();
  return String.fromCodePoint(...[...upper].map(c => 127397 + c.charCodeAt(0)));
}

function getCountryDisplay(code) {
  if (!code || code === 'ANY' || code === 'DIRECT') return '🌐 Default / Direct';
  const upper = code.toUpperCase();
  return `${getCountryFlag(upper)} ${COUNTRY_NAMES[upper] || upper} (<code>${upper}</code>)`;
}

function getExecutionModeDisplay(data = {}, proxyInfo = {}) {
  const isBrowserApi =
    data.mode === 'browser_api' ||
    data.mode === 'scraping_browser' ||
    data.slotMode === 'scraping_browser' ||
    (proxyInfo && (proxyInfo.mode === 'scraping_browser' || proxyInfo.engine === 'Browser API' || proxyInfo.ip === 'ScrapingBrowser' || proxyInfo.ip === 'Scraping Browser Cloud')) ||
    (data.engine === 'scraping_browser');

  const engineKey = data.engine || proxyInfo?.engineKey || (isBrowserApi ? 'scraping_browser' : (proxyInfo?.source && proxyInfo.source.includes('RainProxy') ? (proxyInfo.source.includes('Worldwide') ? 'rainproxy_worldwide' : 'rainproxy') : 'bright_isp'));
  const engineInfo = data.engineInfo || providerManager.getEngineInfo(engineKey);

  let modeText;
  if (isBrowserApi) {
    modeText = '☁️ Cloud Browser API';
  } else if (engineKey === 'rainproxy_worldwide' || (proxyInfo?.source && proxyInfo.source.includes('Worldwide'))) {
    modeText = '🌍 RainProxy Worldwide (Local Chrome)';
  } else if (engineKey === 'rainproxy' || (proxyInfo?.source && proxyInfo.source.includes('RainProxy')) || proxyInfo?.engine === 'RainProxy') {
    modeText = '🌈 RainProxy US (Local Chrome)';
  } else if (engineKey === 'bright_isp' || (proxyInfo?.source && proxyInfo.source.includes('Bright Data ISP')) || (proxyInfo?.isp && proxyInfo.isp.includes('Bright Data ISP')) || proxyInfo?.engine === 'Bright ISP') {
    modeText = '⚡ Bright Data ISP (Local Chrome)';
  } else if (engineKey === 'local' || (proxyInfo?.source && proxyInfo.source.includes('Local Proxy')) || proxyInfo?.engine === 'Local Proxy') {
    modeText = '🖥️ Local Proxy (proxies.txt)';
  } else if (engineKey === 'direct' || (proxyInfo?.source && proxyInfo.source.includes('Direct')) || proxyInfo?.engine === 'Direct') {
    modeText = '🌐 Direct Connection (No Proxy)';
  } else {
    modeText = `${engineInfo.icon} ${engineInfo.shortLabel} (Local Chrome)`;
  }

  const account = (proxyInfo && (proxyInfo.accountName || (proxyInfo.accountId ? `Account #${proxyInfo.accountId}` : ''))) ||
                  data.account || '';

  return {
    modeText,
    isBrowserApi,
    engine: engineKey,
    engineInfo,
    account: account.replace(/^Account\s*/i, 'Account ')
  };
}


function getProgressBar(percentage, length = 15) {
  const filled = Math.max(0, Math.min(length, Math.round((percentage / 100) * length)));
  const empty = length - filled;
  return '▓'.repeat(filled) + '░'.repeat(empty);
}

function formatDuration(ms) {
  const totalSeconds = Math.floor(ms / 1000);
  const d = Math.floor(totalSeconds / 86400);
  const h = Math.floor((totalSeconds % 86400) / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const parts = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0 || d > 0) parts.push(`${h}h`);
  if (m > 0 || h > 0 || d > 0) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

function formatNumber(n) {
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// ═══════════════════════════════════════════════════
// TELEGRAM API WRAPPER (Enhanced)
// ═══════════════════════════════════════════════════

class TelegramBot {
  constructor(token, chatId) {
    this.token = token;
    this.chatId = chatId;
    this.lastUpdateId = 0;
    this.isRunning = false;

    // Reference to worker stats (injected via setStats)
    this.stats = null;
    this.workerControls = null;

    // State for interactive flows
    this.awaitingInput = null; // { type: 'add_link' | 'set_delay' | ... }
  }

  // ────────────────────────────────────────────────
  // Core API Methods
  // ────────────────────────────────────────────────

  apiCall(method, payload) {
    return new Promise((resolve, reject) => {
      try {
        const data = JSON.stringify(payload);
        const options = {
          hostname: 'api.telegram.org',
          port: 443,
          path: `/bot${this.token}/${method}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data)
          },
          timeout: 10000
        };
        const req = https.request(options, (res) => {
          let body = '';
          res.on('data', chunk => body += chunk);
          res.on('end', () => {
            try {
              const parsed = JSON.parse(body);
              resolve(parsed);
            } catch (e) {
              resolve({ ok: false });
            }
          });
        });
        req.on('error', (e) => resolve({ ok: false, error: e.message }));
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
        req.write(data);
        req.end();
      } catch (e) {
        resolve({ ok: false, error: e.message });
      }
    });
  }

  async sendMessage(text, options = {}) {
    const payload = {
      chat_id: this.chatId,
      text: text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...options
    };
    return this.apiCall('sendMessage', payload);
  }

  async sendMessageWithKeyboard(text, keyboard, options = {}) {
    return this.sendMessage(text, {
      reply_markup: JSON.stringify({
        inline_keyboard: keyboard
      }),
      ...options
    });
  }

  async editMessage(chatId, messageId, text, keyboard = null) {
    const payload = {
      chat_id: chatId,
      message_id: messageId,
      text: text,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    };
    if (keyboard) {
      payload.reply_markup = JSON.stringify({ inline_keyboard: keyboard });
    }
    return this.apiCall('editMessageText', payload);
  }

  async answerCallback(callbackQueryId, text = '', showAlert = false) {
    return this.apiCall('answerCallbackQuery', {
      callback_query_id: callbackQueryId,
      text: text,
      show_alert: showAlert
    });
  }

  async deleteMessage(chatId, messageId) {
    return this.apiCall('deleteMessage', {
      chat_id: chatId,
      message_id: messageId
    });
  }

  // ────────────────────────────────────────────────
  // Set Worker References
  // ────────────────────────────────────────────────

  setStats(statsRef) {
    this.stats = statsRef;
  }

  setWorkerControls(controls) {
    this.workerControls = controls;
  }

  // ────────────────────────────────────────────────
  // Quick Send (fire-and-forget, for worker.js)
  // ────────────────────────────────────────────────

  sendQuick(text) {
    try {
      if (!this.token || !this.chatId) return;
      this.sendMessage(text).catch(() => {});
    } catch (_) {}
  }

  // ════════════════════════════════════════════════
  //  UI BUILDER — Beautiful Message Templates
  // ════════════════════════════════════════════════

  // ──── MAIN MENU ────
  getMainMenuText() {
    const s = this.stats;
    const uptime = s ? formatDuration(Date.now() - s.startTime) : 'N/A';
    const state = (s && s.currentStatus && s.currentStatus.state) ? s.currentStatus.state : (s ? 'ACTIVE' : 'OFFLINE');

    const stateIcon = {
      'STARTING': '🔄', 'RESOLVING': '⚡', 'SLEEPING': '💤',
      'NO_LINKS': '📭', 'ACTIVE': '🟢', 'PAUSED': '⏸️'
    }[state] || '🟢';

    const totalClicks = s ? s.totalAttempts : 0;
    const successClicks = s ? s.successes : 0;
    const rate = totalClicks > 0 ? ((successClicks / totalClicks) * 100).toFixed(1) : '0.0';
    const concurrency = process.env.CONCURRENCY || '2';
    const browserMode = (process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();
    const modeLabel = browserMode === 'dual'
      ? '⚡ Dual Hybrid'
      : (browserMode === 'local' ? '🖥️ Local Proxy' : '☁️ Cloud API');

    const activeProviders = Object.values(providerManager.getAllProviders())
      .filter(p => p.enabled)
      .map(p => {
        const eng = providerManager.getEngineInfo(p.engine);
        return `${p.name}: ${eng.icon} ${eng.shortLabel}`;
      });
    const routingSummary = activeProviders.length > 0 ? ` (${activeProviders.join(' • ')})` : '';

    return `\
🤖 <b>AutoClicker Pro</b> • <i>Control Center</i>
━━━━━━━━━━━━━━━━━━━━

${stateIcon} <b>Status:</b> <code>${state}</code>  •  ⏱️ <code>${uptime}</code>

📊 <b>Quick Statistics:</b>
├ ✅ <b>Success:</b> <code>${formatNumber(successClicks)}</code> (<code>${rate}%</code>)
├ ❌ <b>Failed:</b> <code>${formatNumber(s ? s.failures : 0)}</code>
├ 🎯 <b>Total:</b> <code>${formatNumber(totalClicks)} clicks</code>
├ ⚡ <b>Workers:</b> <code>${concurrency} slots</code>
└ 🌐 <b>Engine:</b> <code>${modeLabel}</code>${routingSummary}

<i>Select an option below to manage:</i>`;
  }

  getMainMenuKeyboard() {
    return [
      [
        { text: '📊 Dashboard', callback_data: 'dashboard' },
        { text: '🟢 Live Status', callback_data: 'status' }
      ],
      [
        { text: '🌐 Sites & Routing', callback_data: 'provider_menu' },
        { text: '🎮 Control', callback_data: 'worker_control' }
      ],
      [
        { text: '🔗 Links', callback_data: 'links_menu' },
        { text: '💳 Balances', callback_data: 'proxy_balances' }
      ],
      [
        { text: '💰 Earnings', callback_data: 'earnings' },
        { text: '⚙️ Settings', callback_data: 'settings' }
      ],
      [
        { text: '🔍 Last Click', callback_data: 'last_click' },
        { text: '📋 Logs', callback_data: 'log_export' }
      ],
      [
        { text: '❓ Help', callback_data: 'help' }
      ]
    ];
  }

  // ──── DASHBOARD ────
  getDashboardText() {
    const s = this.stats;
    if (!s) return '❌ Worker stats not available.';

    const uptime = formatDuration(Date.now() - s.startTime);
    const rate = s.totalAttempts > 0 ? ((s.successes / s.totalAttempts) * 100) : 0;
    const rateStr = rate.toFixed(1);
    const bar = getProgressBar(rate);

    const durations = s.durations || [];
    const avgSec = durations.length > 0
      ? (durations.reduce((a, b) => a + b, 0) / durations.length / 1000).toFixed(1)
      : '0.0';

    // Country distribution
    const countryEntries = Object.entries(s.countryStats || {}).sort((a, b) => b[1] - a[1]);
    const topCountries = countryEntries.slice(0, 8)
      .map(([code, count]) => `  ${getCountryFlag(code)} ${COUNTRY_NAMES[code] || code}: <code>${count}</code>`)
      .join('\n');

    const memMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);

    // Calculate clicks per hour
    const hoursRunning = (Date.now() - s.startTime) / (1000 * 60 * 60);
    const clicksPerHour = hoursRunning > 0 ? (s.totalAttempts / hoursRunning).toFixed(1) : '0.0';

    return `\
📊 <b>Performance Dashboard</b>
━━━━━━━━━━━━━━━━━━━━

⏱️ <b>Uptime:</b> <code>${uptime}</code>  •  🚀 <code>${clicksPerHour} clicks/hr</code>

📈 <b>Click Metrics:</b>
├ 🎯 <b>Total Attempts:</b> <code>${formatNumber(s.totalAttempts)}</code>
├ ✅ <b>Successful:</b> <code>${formatNumber(s.successes)}</code>
├ ❌ <b>Failed:</b> <code>${formatNumber(s.failures)}</code>
└ ⚡ <b>Avg Duration:</b> <code>${avgSec}s</code>/click

🎯 <b>Success Rate:</b>
${bar} <code>${rateStr}%</code>

🌍 <b>Top Geographies:</b>
${topCountries || '  <i>No traffic recorded yet</i>'}

💻 <b>System Health:</b>
├ 🧠 <b>RAM Usage:</b> <code>${memMb} MB</code>
└ 🔄 <b>Cycle:</b> <code>#${(s.currentStatus && s.currentStatus.cycle) || 1}</code> [${(s.currentStatus && s.currentStatus.linkIndex) || 0}/${(s.currentStatus && s.currentStatus.totalLinks) || 0}]`;
  }

  // ──── STATUS ────
  getStatusText() {
    const s = this.stats;
    if (!s) return '❌ Worker offline.';

    const uptime = formatDuration(Date.now() - s.startTime);
    const memMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);

    const cs = s.currentStatus || {};
    let stateDesc = cs.state || (s.isRunning ? 'ACTIVE' : 'IDLE');
    let stateEmoji = '🟢';
    if (cs.state === 'SLEEPING' && cs.delayStartedAt) {
      const elapsed = Math.floor((Date.now() - cs.delayStartedAt) / 1000);
      const rem = Math.max(0, (cs.delaySeconds || 0) - elapsed);
      stateDesc = `Delay (${rem}s remaining)`;
      stateEmoji = '💤';
    } else if (cs.state === 'RESOLVING') {
      stateEmoji = '⚡';
    } else if (cs.state === 'PAUSED') {
      stateEmoji = '⏸️';
    }

    const browserMode = (process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();
    const modeLabel = browserMode === 'dual'
      ? '⚡ Dual Hybrid Engine'
      : (browserMode === 'local' ? '🖥️ Local Chromium (ISP Proxy)' : '☁️ Cloud Browser API (Scraping Browser)');

    // Active provider routing list
    const allProviders = providerManager.getAllProviders();
    const providerRoutingLines = Object.values(allProviders).map(p => {
      const eng = providerManager.getEngineInfo(p.engine);
      const statusDot = p.enabled ? '🟢' : '🔴';
      return `├ ${statusDot} <b>${p.name}:</b> ${eng.icon} <code>${eng.shortLabel}</code>`;
    }).join('\n');

    const rate = s.totalAttempts > 0
      ? ((s.successes / s.totalAttempts) * 100).toFixed(1)
      : '0.0';

    let slotsSection = '';
    if (s.slots && s.slots.length > 0) {
      slotsSection = `\n⚡ <b>Active Worker Slots (<code>${s.slots.length}x</code>):</b>\n` + s.slots.map(slot => {
        let slotStateDesc = slot.state;
        let slotEmoji = '🟢';
        if (slot.state === 'SLEEPING' && slot.delayStartedAt) {
          const elapsed = Math.floor((Date.now() - slot.delayStartedAt) / 1000);
          const rem = Math.max(0, slot.delaySeconds - elapsed);
          slotStateDesc = `Delay: ${rem}s left`;
          slotEmoji = '💤';
        } else if (slot.state === 'RESOLVING') {
          slotEmoji = '⚡';
          slotStateDesc = 'Resolving';
        } else if (slot.state === 'PAUSED') {
          slotEmoji = '⏸️';
          slotStateDesc = 'Paused';
        } else if (slot.state === 'IDLE') {
          slotEmoji = '⚪';
          slotStateDesc = 'Idle';
        }

        // Determine descriptive engine badge
        let engineTag = '';
        if (slot.engineLabel) {
          engineTag = ` [${slot.engineIcon || '⚙️'} ${slot.engineLabel}]`;
        } else if (slot.mode) {
          engineTag = slot.mode === 'local' ? ' [🖥️ Proxy]' : (slot.mode === 'scraping_browser' ? ' [☁️ SBR]' : '');
        } else {
          // Preview engine based on global mode / slot ID
          if (browserMode === 'local') engineTag = ' [⚡ Bright ISP]';
          else if (browserMode === 'scraping_browser') engineTag = ' [☁️ SBR]';
          else if (browserMode === 'dual') engineTag = (slot.id % 2 === 1) ? ' [☁️ SBR]' : ' [⚡ Bright ISP]';
        }

        const shortLink = slot.link ? (slot.link.length > 30 ? slot.link.slice(0, 27) + '...' : slot.link) : 'Waiting for next link';
        return `<b>Slot #${slot.id}</b> ${slotEmoji} <code>${slotStateDesc}</code>${engineTag}\n└ <code>${shortLink}</code>`;
      }).join('\n\n') + '\n';
    }

    // Last click summary section
    let lastClickSection = '';
    if (s.lastClick) {
      const lc = s.lastClick;
      const lcIcon = lc.success ? '✅' : '❌';
      const lcEngine = lc.modeDescription || (lc.engineLabel ? `[${lc.engineLabel}]` : (lc.mode || 'N/A'));
      const lcIp = lc.ip && lc.ip !== 'Pending...' ? lc.ip : 'Auto';
      const lcCountry = lc.country ? `${getCountryFlag(lc.country)} ${lc.country}` : 'ANY';
      const lcAcc = lc.account ? ` (${lc.account})` : '';
      const lcShortLink = lc.link ? (lc.link.length > 28 ? lc.link.slice(0, 25) + '...' : lc.link) : 'N/A';
      lastClickSection = `\n🔍 <b>Last Click (#${lc.attempt}):</b> ${lcIcon} <code>${(lc.durationMs / 1000).toFixed(1)}s</code>\n` +
        `├ ⚙️ <b>Mode:</b> <b>${lcEngine}</b>${lcAcc}\n` +
        `├ 🌍 <b>IP:</b> <code>${lcIp}</code> (${lcCountry})\n` +
        `└ 📎 <b>Link:</b> <code>${lcShortLink}</code>\n`;
    }

    return `\
🟢 <b>Live Worker Status</b>
━━━━━━━━━━━━━━━━━━━━

🌐 <b>Global Mode:</b> <code>${modeLabel}</code>
🔀 <b>Provider Routing:</b>
${providerRoutingLines}
${slotsSection}${lastClickSection}
${stateEmoji} <b>Global State:</b> <code>${stateDesc}</code>
🔄 <b>Cycle:</b> <code>#${cs.cycle || 1}</code>  •  📎 <b>Progress:</b> <code>${cs.linkIndex || 0} / ${cs.totalLinks || 0}</code>

📊 <b>Session Telemetry:</b>
├ ⏱️ <b>Uptime:</b> <code>${uptime}</code>
├ 🎯 <b>Total Clicks:</b> <code>${formatNumber(s.totalAttempts)}</code>
├ ✅ <b>Success Rate:</b> <code>${rate}%</code> (<code>${formatNumber(s.successes)}</code>/<code>${formatNumber(s.totalAttempts)}</code>)
├ ❌ <b>Failures:</b> <code>${formatNumber(s.failures)}</code>
└ 🧠 <b>Memory:</b> <code>${memMb} MB</code>`;
  }

  // ──── LINKS MENU ────
  getLinksMenuText() {
    const links = this.readLinks();
    const list = links.length > 0
      ? links.map((l, i) => `  ${i + 1}. <code>${l}</code>`).join('\n')
      : '  <i>No links configured</i>';

    return `\
🔗 <b>Link Manager</b>
━━━━━━━━━━━━━━━━━━━━

📂 <b>Active Target Links (<code>${links.length}</code>):</b>
${list}

<i>Use the buttons below to manage links:</i>`;
  }

  getLinksMenuKeyboard() {
    return [
      [
        { text: '➕ Add Link', callback_data: 'link_add' },
        { text: '➖ Remove Link', callback_data: 'link_remove' }
      ],
      [
        { text: '🗑️ Clear All', callback_data: 'link_clear_confirm' },
        { text: '🔄 Reload', callback_data: 'link_reload' }
      ],
      [
        { text: '📋 Copy All', callback_data: 'link_copy' }
      ],
      [
        { text: '« Back to Menu', callback_data: 'main_menu' }
      ]
    ];
  }

  // ──── WORKER CONTROL ────
  getWorkerControlText() {
    const s = this.stats;
    const state = (s && s.currentStatus && s.currentStatus.state) ? s.currentStatus.state : 'UNKNOWN';
    const stateEmoji = {
      'SLEEPING': '💤', 'RESOLVING': '⚡', 'PAUSED': '⏸️',
      'STARTING': '🔄', 'NO_LINKS': '📭'
    }[state] || '🟢';

    return `\
🎮 <b>Worker Engine Control</b>
━━━━━━━━━━━━━━━━━━━━

${stateEmoji} <b>Current State:</b> <code>${state}</code>

<i>Choose an action to manage worker processes:</i>`;
  }

  getWorkerControlKeyboard() {
    return [
      [
        { text: '⏩ Skip Delay', callback_data: 'worker_skip' },
        { text: '⏸️ Pause', callback_data: 'worker_pause' }
      ],
      [
        { text: '▶️ Resume', callback_data: 'worker_resume' },
        { text: '🔄 Restart Worker', callback_data: 'worker_restart_confirm' }
      ],
      [
        { text: '🧹 Kill Chromium', callback_data: 'worker_cleanup' }
      ],
      [
        { text: '« Back to Menu', callback_data: 'main_menu' }
      ]
    ];
  }

  // ──── SETTINGS ────
  getSettingsText() {
    // Read current env values
    const minDelay = process.env.MIN_DELAY || '60';
    const maxDelay = process.env.MAX_DELAY || '180';
    const browserMode = (process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();
    const concurrency = process.env.CONCURRENCY || '2';

    let modeLabel = '☁️ Cloud Browser API';
    let modeEmoji = '☁️';
    let modeDesc = 'Bright Data Scraping Browser via WebSocket CDP';
    if (browserMode === 'local') {
      modeLabel = '🖥️ Local Chromium';
      modeEmoji = '🖥️';
      modeDesc = 'Local Chrome with Real-Browser + Xvfb & ISP Proxy';
    } else if (browserMode === 'dual') {
      modeLabel = '⚡ Dual Hybrid Engine';
      modeEmoji = '⚡';
      modeDesc = 'Dynamic split: Odd slots = Cloud API, Even slots = Local Proxy';
    }

    // Proxy info summary
    const proxyHost = process.env.BRIGHT_DATA_PROXY_HOST || 'Not set';
    const proxyZone = (process.env.BRIGHT_DATA_PROXY_USERNAME || '').split('-zone-')[1] || 'N/A';
    const proxyCountries = (process.env.BRIGHT_DATA_COUNTRIES || '').split(',').filter(Boolean).length;

    // Browser API info summary
    const brdHost = process.env.BRD_BROWSER_HOST || 'Not set';
    const brdZone = (process.env.BRD_BROWSER_USERNAME || '').split('-zone-')[1] || 'N/A';
    const brdCountries = (process.env.BRD_BROWSER_COUNTRIES || '').split(',').filter(Boolean).length;

    return `\
⚙️ <b>Settings & Preferences</b>
━━━━━━━━━━━━━━━━━━━━

⚡ <b>Performance:</b>
├ ⏳ <b>Delay Range:</b> <code>${minDelay}s — ${maxDelay}s</code>
└ 🔀 <b>Concurrency:</b> <code>${concurrency} worker slots</code>

${modeEmoji} <b>Execution Engine:</b>
├ 🌐 <b>Active Mode:</b> <code>${modeLabel}</code>
└ ℹ️ <i>${modeDesc}</i>

🛡️ <b>ISP Proxy:</b>
├ 🏠 <b>Host:</b> <code>${proxyHost}</code>
├ 📦 <b>Zone:</b> <code>${proxyZone}</code>
└ 🌍 <b>Countries:</b> <code>${proxyCountries} configured</code>

☁️ <b>Scraping Browser API:</b>
├ 🏠 <b>Host:</b> <code>${brdHost}</code>
├ 📦 <b>Zone:</b> <code>${brdZone}</code>
└ 🌍 <b>Countries:</b> <code>${brdCountries} configured</code>

<i>Tap any button below to adjust settings:</i>`;
  }

  getSettingsKeyboard() {
    const browserMode = (process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();
    const modeBadge = browserMode === 'dual' ? '⚡ Dual' : (browserMode === 'local' ? '🖥️ Local' : '☁️ Cloud');

    return [
      [
        { text: '⏳ Min Delay', callback_data: 'set_min_delay' },
        { text: '⏳ Max Delay', callback_data: 'set_max_delay' }
      ],
      [
        { text: '🔀 Concurrency', callback_data: 'set_concurrency' },
        { text: `🌐 Mode: ${modeBadge}`, callback_data: 'browser_modes_menu' }
      ],
      [
        { text: '🌐 Sites & Routing Control', callback_data: 'provider_menu' }
      ],
      [
        { text: '🛡️ ISP Proxy Config', callback_data: 'proxy_config' }
      ],
      [
        { text: '☁️ Browser API Config', callback_data: 'browser_api_config' }
      ],
      [
        { text: '🔄 Restart Worker', callback_data: 'worker_restart_confirm' },
        { text: '« Back to Menu', callback_data: 'main_menu' }
      ]
    ];
  }

  // ──── SHORTLINK SITES & ROUTING CONTROL ────
  getProviderMenuText() {
    const providers = providerManager.getAllProviders();
    const engines = providerManager.getEngines();

    let lines = [];
    for (const [key, p] of Object.entries(providers)) {
      const eng = engines[p.engine] || { icon: '⚙️', name: p.engine, shortLabel: p.engine };
      const statusIcon = p.enabled ? '🟢' : '🔴';
      const statusText = p.enabled ? 'ACTIVE' : 'STOPPED';
      lines.push(
        `${statusIcon} <b>${p.name}</b>\n` +
        `├ <b>Status:</b> <code>${statusText}</code>\n` +
        `├ <b>Engine:</b> ${eng.icon} <code>${eng.name}</code>\n` +
        `└ <b>Domains:</b> <code>${p.domains.slice(0, 2).join(', ')}</code>`
      );
    }

    return `\
🌐 <b>Shortlink Sites & Proxy Routing Control</b>
━━━━━━━━━━━━━━━━━━━━

<i>Control which shortlink sites are actively clicked, and customize the exact proxy or browser engine used for each site.</i>

${lines.join('\n\n')}

💡 <b>How to control:</b>
• Tap <b>[🟢 ON / 🔴 OFF]</b> to enable or stop clicking any site.
• Tap <b>[⚙️ Engine]</b> to switch routing (RainProxy, Bright ISP, Scraping Browser, Local Proxy, Direct).`;
  }

  getProviderMenuKeyboard() {
    const providers = providerManager.getAllProviders();
    const rows = [];

    for (const [key, p] of Object.entries(providers)) {
      const eng = providerManager.getEngineInfo(p.engine);
      rows.push([
        {
          text: `${p.enabled ? '🟢' : '🔴'} ${p.name}: ${p.enabled ? 'ON' : 'OFF'}`,
          callback_data: `prov_toggle_${key}`
        },
        {
          text: `⚙️ ${eng.icon} ${eng.shortLabel}`,
          callback_data: `prov_engine_menu_${key}`
        }
      ]);
    }

    rows.push([
      { text: '🔄 Refresh Status', callback_data: 'provider_menu' },
      { text: '« Back to Menu', callback_data: 'main_menu' }
    ]);

    return rows;
  }

  getProviderEngineText(providerKey) {
    const p = providerManager.getProvider(providerKey);
    if (!p) return '❌ Provider not found.';
    const eng = providerManager.getEngineInfo(p.engine);

    return `\
⚙️ <b>Routing Engine: ${p.name}</b>
━━━━━━━━━━━━━━━━━━━━

Current Active Engine:
${eng.icon} <b>${eng.name}</b>
<i>${eng.description}</i>

<i>Select which proxy or browser engine ${p.name} clicks should use:</i>`;
  }

  getProviderEngineKeyboard(providerKey) {
    const p = providerManager.getProvider(providerKey);
    const engines = providerManager.getEngines();
    const rows = [];

    for (const [engId, eng] of Object.entries(engines)) {
      const isCurrent = p && p.engine === engId;
      rows.push([{
        text: `${isCurrent ? '✅ ' : ''}${eng.icon} ${eng.name}`,
        callback_data: `prov_set_engine_${providerKey}_${engId}`
      }]);
    }

    rows.push([
      { text: '« Back to Sites', callback_data: 'provider_menu' }
    ]);

    return rows;
  }

  // ──── BROWSER MODES SELECTION SUB-MENU ────
  getBrowserModesMenuText() {
    const current = (process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();
    const activeBadge = current === 'dual'
      ? '⚡ Dual Hybrid Engine'
      : (current === 'local' ? '🖥️ Local Chromium' : '☁️ Cloud Browser API');

    return `\
🌐 <b>Browser Engine Selection</b>
━━━━━━━━━━━━━━━━━━━━

⚙️ <b>Active Mode:</b> <code>${activeBadge}</code>

<i>Select an execution engine for link resolution:</i>

☁️ <b>1. Cloud Browser API (Scraping Browser)</b>
• Remote Chrome via Bright Data WebSocket CDP
• Automatic Cloudflare Turnstile & CAPTCHA solving
• Zero local CPU/RAM overhead on server

🖥️ <b>2. Local Chromium (ISP Proxy)</b>
• Local Chrome + Real-Browser + Xvfb display
• HTTP requests routed through Bright Data ISP proxy
• Direct local browser automation & full stealth

⚡ <b>3. Dual Hybrid Mode (Cloud + Local)</b>
• Dynamic split across slots and accounts
• Odd slots (<code>#1, #3, #5</code>) use <b>Cloud Browser API</b>
• Even slots (<code>#2, #4</code>) use <b>Local Chromium Proxy</b>
• Distributes balance and bandwidth across all accounts

<i>Tap a mode below to switch instantly:</i>`;
  }

  getBrowserModesMenuKeyboard() {
    const current = (process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();
    return [
      [
        {
          text: `${current === 'scraping_browser' ? '✅ ' : ''}☁️ Cloud Browser API`,
          callback_data: 'set_mode_scraping_browser'
        }
      ],
      [
        {
          text: `${current === 'local' ? '✅ ' : ''}🖥️ Local Chromium`,
          callback_data: 'set_mode_local'
        }
      ],
      [
        {
          text: `${current === 'dual' ? '✅ ' : ''}⚡ Dual Hybrid Mode`,
          callback_data: 'set_mode_dual'
        }
      ],
      [
        { text: '🔄 Cycle Next Mode', callback_data: 'toggle_browser' }
      ],
      [
        { text: '« Back to Settings', callback_data: 'settings' }
      ]
    ];
  }

  // ──── PROXY CONFIG SUB-MENU ────
  getProxyConfigText() {
    const host = process.env.BRIGHT_DATA_PROXY_HOST || 'Not set';
    const port = process.env.BRIGHT_DATA_PROXY_PORT || 'Not set';
    const username = process.env.BRIGHT_DATA_PROXY_USERNAME || 'Not set';
    const password = process.env.BRIGHT_DATA_PROXY_PASSWORD || 'Not set';
    const countries = process.env.BRIGHT_DATA_COUNTRIES || 'Not set';
    const maskedPass = password !== 'Not set' ? password.slice(0, 4) + '••••' + password.slice(-2) : 'Not set';

    return `\
🛡️ <b>ISP Proxy Configuration</b>
━━━━━━━━━━━━━━━━━━━━
<i>Bright Data ISP Proxy (Local Mode)</i>

⚙️ <b>Parameters:</b>
├ 🏠 <b>Host:</b> <code>${host}</code>
├ 🔌 <b>Port:</b> <code>${port}</code>
├ 👤 <b>Username:</b> <code>${username}</code>
├ 🔑 <b>Password:</b> <code>${maskedPass}</code>
└ 🌍 <b>Countries:</b> <code>${countries}</code>

<i>Tap a field below to edit:</i>`;
  }

  getProxyConfigKeyboard() {
    return [
      [
        { text: '🏠 Host', callback_data: 'set_proxy_host' },
        { text: '🔌 Port', callback_data: 'set_proxy_port' }
      ],
      [
        { text: '👤 Username', callback_data: 'set_proxy_user' },
        { text: '🔑 Password', callback_data: 'set_proxy_pass' }
      ],
      [
        { text: '🌍 Countries', callback_data: 'set_proxy_countries' }
      ],
      [
        { text: '🔄 Restart Worker', callback_data: 'worker_restart_confirm' },
        { text: '« Back to Settings', callback_data: 'settings' }
      ]
    ];
  }

  // ──── BROWSER API CONFIG SUB-MENU ────
  getBrowserApiConfigText() {
    const host = process.env.BRD_BROWSER_HOST || 'Not set';
    const port = process.env.BRD_BROWSER_PORT || 'Not set';
    const username = process.env.BRD_BROWSER_USERNAME || 'Not set';
    const password = process.env.BRD_BROWSER_PASSWORD || 'Not set';
    const countries = process.env.BRD_BROWSER_COUNTRIES || 'Not set';
    const maskedPass = password !== 'Not set' ? password.slice(0, 4) + '••••' + password.slice(-2) : 'Not set';

    return `\
☁️ <b>Browser API Configuration</b>
━━━━━━━━━━━━━━━━━━━━
<i>Bright Data Scraping Browser (Cloud Mode)</i>

⚙️ <b>Parameters:</b>
├ 🏠 <b>Host:</b> <code>${host}</code>
├ 🔌 <b>Port:</b> <code>${port}</code>
├ 👤 <b>Username:</b> <code>${username}</code>
├ 🔑 <b>Password:</b> <code>${maskedPass}</code>
└ 🌍 <b>Countries:</b> <code>${countries}</code>

<i>Tap a field below to edit:</i>`;
  }

  getBrowserApiConfigKeyboard() {
    return [
      [
        { text: '🏠 Host', callback_data: 'set_brd_host' },
        { text: '🔌 Port', callback_data: 'set_brd_port' }
      ],
      [
        { text: '👤 Username', callback_data: 'set_brd_user' },
        { text: '🔑 Password', callback_data: 'set_brd_pass' }
      ],
      [
        { text: '🌍 Countries', callback_data: 'set_brd_countries' }
      ],
      [
        { text: '🔄 Restart Worker', callback_data: 'worker_restart_confirm' },
        { text: '« Back to Settings', callback_data: 'settings' }
      ]
    ];
  }

  // ──── EARNINGS ────
  getEarningsText() {
    try {
      if (!fs.existsSync(EARNINGS_LOG)) {
        return '📊 No earnings data yet.';
      }

      // Memory-optimized: read only the last 100KB instead of entire file
      const stat = fs.statSync(EARNINGS_LOG);
      const readSize = Math.min(stat.size, 100 * 1024);
      let content;
      if (readSize < stat.size) {
        const fd = fs.openSync(EARNINGS_LOG, 'r');
        const buffer = Buffer.alloc(readSize);
        fs.readSync(fd, buffer, 0, readSize, stat.size - readSize);
        fs.closeSync(fd);
        content = buffer.toString('utf8');
        // Drop first partial line (we likely started mid-line)
        const firstNewline = content.indexOf('\n');
        if (firstNewline > 0) content = content.slice(firstNewline + 1);
      } else {
        content = fs.readFileSync(EARNINGS_LOG, 'utf8');
      }
      content = content.trim();
      if (!content) return '📊 No earnings data yet.';

      const lines = content.split('\n');
      let totalClicks = 0;
      let successClicks = 0;
      let failedClicks = 0;
      let todayClicks = 0;
      let todaySuccess = 0;
      const today = new Date().toISOString().slice(0, 10);
      const last24h = Date.now() - (24 * 60 * 60 * 1000);
      let last24hClicks = 0;
      let last24hSuccess = 0;

      // Parse the last 1000 lines max for performance
      const recent = lines.slice(-1000);
      for (const line of recent) {
        try {
          const entry = JSON.parse(line);
          totalClicks++;
          if (entry.success) successClicks++;
          else failedClicks++;

          const ts = new Date(entry.timestamp).getTime();
          if (entry.timestamp && entry.timestamp.startsWith(today)) {
            todayClicks++;
            if (entry.success) todaySuccess++;
          }
          if (ts >= last24h) {
            last24hClicks++;
            if (entry.success) last24hSuccess++;
          }
        } catch (_) {}
      }

      const totalRate = totalClicks > 0 ? ((successClicks / totalClicks) * 100).toFixed(1) : '0.0';
      const todayRate = todayClicks > 0 ? ((todaySuccess / todayClicks) * 100).toFixed(1) : '0.0';

      return `\
💰 <b>Traffic & Earnings Report</b>
━━━━━━━━━━━━━━━━━━━━

📅 <b>Today's Performance</b>
├ 🎯 Total Clicks: <b>${formatNumber(todayClicks)}</b>
└ ✅ Success: <b>${formatNumber(todaySuccess)}</b> (<code>${todayRate}%</code>)

🕐 <b>Last 24 Hours</b>
├ 🎯 Total Clicks: <b>${formatNumber(last24hClicks)}</b>
└ ✅ Success: <b>${formatNumber(last24hSuccess)}</b>

📊 <b>Historical (last ${formatNumber(totalClicks)} logs)</b>
├ ✅ Success: <b>${formatNumber(successClicks)}</b>
├ ❌ Failed: <b>${formatNumber(failedClicks)}</b>
├ 📈 Success Rate: <b>${totalRate}%</b>
└ 📊 Progress: ${getProgressBar(parseFloat(totalRate))} <code>${totalRate}%</code>`;
    } catch (e) {
      return `❌ Error reading earnings: ${e.message}`;
    }
  }

  // ──── LAST CLICK ────
  getLastClickText() {
    const s = this.stats;
    if (!s || !s.lastClick) return 'ℹ️ No clicks recorded yet in this session.';

    const lc = s.lastClick;
    const statusIcon = lc.success ? '✅' : '❌';
    const statusText = lc.success ? 'SUCCESS' : 'FAILED';
    const modeTag = lc.modeDescription || (lc.engineLabel ? `[${lc.engineLabel}]` : (lc.mode ? (lc.mode.includes('Browser') ? '☁️ Cloud Browser API' : '🖥️ Proxy') : 'Auto'));
    const accTag = lc.account ? `\n├ 👤 Account: <b>${lc.account}</b>` : '';
    const time = lc.timestamp ? new Date(lc.timestamp).toLocaleString() : 'N/A';

    const bwVal = (lc.bandwidthKB !== undefined && lc.bandwidthKB !== null && lc.bandwidthKB > 0) ? `\n├ 📦 Bandwidth: <code>${lc.bandwidthKB} KB</code>` : '';

    return `\
🔍 <b>Last Click Inspection</b>
━━━━━━━━━━━━━━━━━━━━

${statusIcon} <b>Status:</b> <code>${statusText}</code>  •  <b>Attempt:</b> <code>#${lc.attempt}</code>

🔗 <b>Target Link:</b>
<code>${lc.link}</code>

➡️ <b>Result / Event:</b>
<i>${lc.result}</i>

🌍 <b>Connection & Routing:</b>
├ 🌐 Exit IP: <code>${lc.ip}</code>
├ 🏢 ISP: ${lc.isp}
├ 📍 Country: ${getCountryDisplay(lc.country)}
├ ⚙️ Mode: <b>${modeTag}</b>${accTag}
├ ⏱️ Duration: <code>${(lc.durationMs / 1000).toFixed(1)}s</code>${bwVal}
└ 🕐 Timestamp: <code>${time}</code>`;
  }

  // ──── PROXY BALANCES & HEALTH ────
  async getProxyBalancesText() {
    try {
      await bdPool.checkAllAccountBalances();
      const statusList = bdPool.getAccountHealthStatus();

      let totalBalance = 0;
      let totalPendingCosts = 0;
      let trackedAccounts = 0;

      // ── Build per-account cards ──
      const accountCards = statusList.map((acc) => {
        const healthDot = acc.isHealthy ? '🟢' : '🔴';
        const statusTag = acc.isHealthy ? 'LIVE' : `FAILOVER (${acc.cooldownMinutesRemaining}m)`;
        const failLine = acc.failReason ? `\n   ⚠️ <i>${acc.failReason}</i>` : '';

        // No API token → no data
        if (acc.balance === null) {
          return `${healthDot} <b>${acc.name}</b>  ·  <code>${statusTag}</code>${failLine}
   <i>No API token — balance unavailable</i>`;
        }

        trackedAccounts++;
        totalBalance += acc.balance;
        const pending = typeof acc.pendingCosts === 'number' ? acc.pendingCosts : 0;
        totalPendingCosts += pending;

        const netAvailable = acc.balance - pending;
        const netDot = netAvailable > 2 ? '🟢' : netAvailable > 0 ? '🟡' : '🔴';
        const netDisplay = netAvailable >= 0 ? `$${netAvailable.toFixed(2)}` : `-$${Math.abs(netAvailable).toFixed(2)}`;

        // ── Promotional / Granted Credit (if any) ──
        const creditBlock = (typeof acc.credit === 'number' && acc.credit > 0)
          ? `\n   🎁 <b>Granted Credit:</b>  <code>$${acc.credit.toFixed(2)}</code>`
          : '';

        // ── Pending costs display ──
        const pendingLine = pending > 0
          ? `\n   ⏳ <b>Pending Usage:</b>  <code>$${pending.toFixed(2)}</code>` : '';

        // ── Per-zone cost breakdown (this month) ──
        let zoneCostBlock = '';
        if (Array.isArray(acc.zoneCosts) && acc.zoneCosts.length > 0) {
          const zoneLines = acc.zoneCosts.map(z => {
            const icon = z.zone.includes('browser') ? '🌐' : '🔌';
            return `   ${icon} <code>${z.zone}</code>:  <code>$${z.cost.toFixed(2)}</code>`;
          }).join('\n');
          zoneCostBlock = `\n\n   📋 <b>This Month Cost</b>\n${zoneLines}`;
        }

        return `${healthDot} <b>${acc.name}</b>  ·  <code>${statusTag}</code>${failLine}

   💵 <b>Prepaid Balance:</b>  <code>$${acc.balance.toFixed(2)}</code>${pendingLine}
   ${netDot} <b>Net Available:</b>  <code>${netDisplay}</code>${creditBlock}${zoneCostBlock}`;
      }).join('\n\n─────────────────────\n\n');

      // ── Total Summary ──
      const totalNetAvailable = totalBalance - totalPendingCosts;
      const netPct = totalBalance > 0 ? Math.max(0, Math.min(100, (totalNetAvailable / totalBalance) * 100)) : 0;
      const overallBar = getProgressBar(netPct, 12);

      const healthIcon = totalNetAvailable > 8 ? '🟢' : totalNetAvailable > 2 ? '🟡' : '🔴';
      const healthLabel = totalNetAvailable > 8 ? 'HEALTHY' : totalNetAvailable > 2 ? 'LOW FUNDS' : 'CRITICAL';

      const pendingSummary = totalPendingCosts > 0 ? `\n ⏳  Total Pending Costs:  <code>$${totalPendingCosts.toFixed(2)}</code>` : '';

      const summaryBlock = trackedAccounts > 0 ? `

📊 <b>TOTAL OVERVIEW</b>  (${trackedAccounts} accounts)
━━━━━━━━━━━━━━━━━━━━

${overallBar}  ${healthIcon} <code>${healthLabel}</code>

 💵  Total Balance:  <code>$${totalBalance.toFixed(2)}</code>${pendingSummary}
 💎  Net Available Funds:  <code>$${totalNetAvailable.toFixed(2)}</code>
 📈  Fund Health:  <code>${netPct.toFixed(0)}% remaining</code>` : '';

      return `💳 <b>BRIGHT DATA — ACCOUNT POOL</b>
━━━━━━━━━━━━━━━━━━━━
${summaryBlock}


👥 <b>ACCOUNTS</b>
━━━━━━━━━━━━━━━━━━━━

${accountCards}


⚙️ <b>ENGINE</b>
━━━━━━━━━━━━━━━━━━━━
 🔄 Auto-Failover:  <code>ACTIVE</code>
 ⏳ Cooldown:  <code>15 min auto-probe</code>`;
    } catch (err) {
      return `❌ Failed to query balances: ${err.message}`;
    }
  }


  // ──── BALANCES KEYBOARD (shared) ────
  getBalancesKeyboard() {
    return [
      [
        { text: '🔄 Refresh', callback_data: 'proxy_balances' },
        { text: '⚡ Reset Cooldowns', callback_data: 'reset_cooldowns' }
      ],
      [
        { text: '➕ Add Account', callback_data: 'account_add' },
        { text: '🗑️ Remove Account', callback_data: 'account_remove' }
      ],
      [
        { text: '✏️ Edit Account', callback_data: 'account_edit' },
        { text: '👑 Change Primary', callback_data: 'account_swap_primary' }
      ],
      [
        { text: '« Back to Menu', callback_data: 'main_menu' }
      ]
    ];
  }

  // ──── SYSTEM INFO ────
  getSysInfoText() {
    const memUsage = process.memoryUsage();
    const rss = (memUsage.rss / (1024 * 1024)).toFixed(1);
    const heapUsed = (memUsage.heapUsed / (1024 * 1024)).toFixed(1);
    const heapTotal = (memUsage.heapTotal / (1024 * 1024)).toFixed(1);

    let pm2Info = 'N/A';
    try {
      pm2Info = execSync('pm2 jlist 2>/dev/null | node -e "const d=JSON.parse(require(\'fs\').readFileSync(\'/dev/stdin\',\'utf8\')); const a=d.find(p=>p.name===\'autoclicker\'); if(a) console.log(\'PID:\'+a.pid+\' | Restarts:\'+a.pm2_env.restart_time+\' | Status:\'+a.pm2_env.status); else console.log(\'Not found\');"', { encoding: 'utf8', timeout: 5000 }).trim();
    } catch (_) {
      try {
        pm2Info = execSync('pm2 pid autoclicker 2>/dev/null', { encoding: 'utf8', timeout: 3000 }).trim() || 'N/A';
      } catch (__) {}
    }

    let diskInfo = 'N/A';
    try {
      diskInfo = execSync('df -h / | tail -1 | awk \'{print $3 "/" $2 " (" $5 " used)"}\'', { encoding: 'utf8', timeout: 3000 }).trim();
    } catch (_) {}

    let loadAvg = 'N/A';
    try {
      loadAvg = execSync('cat /proc/loadavg 2>/dev/null | awk \'{print $1, $2, $3}\'', { encoding: 'utf8', timeout: 3000 }).trim();
    } catch (_) {}

    return `\
🖥️ <b>Server & System Health</b>
━━━━━━━━━━━━━━━━━━━━

🧠 <b>Memory Utilization:</b>
├ RSS: <code>${rss} MB</code>
├ Heap Used: <code>${heapUsed} MB</code>
└ Heap Total: <code>${heapTotal} MB</code>

📦 <b>PM2 Process State:</b>
└ <code>${pm2Info}</code>

💿 <b>Storage & Load:</b>
├ Disk Usage: <code>${diskInfo}</code>
└ Load Average: <code>${loadAvg}</code>

⚙️ <b>Environment:</b>
├ Node.js: <code>${process.version}</code>
├ Platform: <code>${process.platform} ${process.arch}</code>
└ Process PID: <code>${process.pid}</code>`;
  }

  // ──── HELP ────
  getHelpText() {
    return `\
❓ <b>AutoClicker Command Center</b>
━━━━━━━━━━━━━━━━━━━━

📱 <b>Direct Commands:</b>
├ <code>/start</code> / <code>/menu</code> — Main Control Panel
├ <code>/status</code> — Real-time worker status & countdown
├ <code>/stats</code> — Performance & success dashboard
├ <code>/balances</code> — Bright Data pool & accounts
├ <code>/sites</code> / <code>/routing</code> — Sites toggle & per-site proxy routing
├ <code>/links</code> — Shortlink manager (add/remove)
├ <code>/last</code> — Last click inspection
├ <code>/skip</code> — Skip countdown delay immediately
└ <code>/help</code> — Show this manual

🔗 <b>Link Management:</b>
├ Paste any URL directly into chat to add it
├ Use Link Manager to review, test, or delete
└ Target links reload automatically each cycle

🎮 <b>Worker Engine Control:</b>
├ Pause or resume worker loops instantly
├ Dynamic concurrency: scale 1x to 10x slots
├ Switch between Cloud Browser API and Proxy
└ Hot restart worker process safely via PM2

💡 <b>Pro Tips:</b>
• All inline action buttons update cards dynamically
• Bot responds only to the authorized Telegram Chat ID`;
  }

  // ════════════════════════════════════════════════
  //  LINK FILE OPERATIONS
  // ════════════════════════════════════════════════

  readLinks() {
    try {
      if (!fs.existsSync(LINKS_FILE)) return [];
      const content = fs.readFileSync(LINKS_FILE, 'utf8');
      return content.split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('#'));
    } catch (_) {
      return [];
    }
  }

  addLink(url) {
    try {
      const links = this.readLinks();
      // Check for duplicate
      if (links.includes(url.trim())) {
        return { success: false, message: 'Link already exists!' };
      }
      fs.appendFileSync(LINKS_FILE, `\n${url.trim()}`, 'utf8');
      return { success: true, message: `Link added successfully!`, total: links.length + 1 };
    } catch (e) {
      return { success: false, message: `Error: ${e.message}` };
    }
  }

  removeLink(index) {
    try {
      const content = fs.readFileSync(LINKS_FILE, 'utf8');
      const allLines = content.split(/\r?\n/);
      const activeLines = [];
      const lineMap = []; // Maps active link index to original line index

      for (let i = 0; i < allLines.length; i++) {
        const trimmed = allLines[i].trim();
        if (trimmed && !trimmed.startsWith('#')) {
          activeLines.push(trimmed);
          lineMap.push(i);
        }
      }

      if (index < 0 || index >= activeLines.length) {
        return { success: false, message: 'Invalid link index!' };
      }

      const removed = activeLines[index];
      allLines.splice(lineMap[index], 1);
      fs.writeFileSync(LINKS_FILE, allLines.join('\n'), 'utf8');
      return { success: true, message: `Removed: ${removed}`, remaining: activeLines.length - 1 };
    } catch (e) {
      return { success: false, message: `Error: ${e.message}` };
    }
  }

  clearAllLinks() {
    try {
      fs.writeFileSync(LINKS_FILE, '# Add your shortlinks below, one per line\n# Lines starting with # are comments and will be skipped\n', 'utf8');
      return { success: true, message: 'All links cleared!' };
    } catch (e) {
      return { success: false, message: `Error: ${e.message}` };
    }
  }

  // ════════════════════════════════════════════════
  //  CALLBACK QUERY HANDLER
  // ════════════════════════════════════════════════

  async handleCallback(callbackQuery) {
    const data = callbackQuery.data;
    const chatId = callbackQuery.message.chat.id;
    const msgId = callbackQuery.message.message_id;

    // Only authorized chat
    if (String(chatId) !== String(this.chatId)) {
      await this.answerCallback(callbackQuery.id, '⛔ Unauthorized', true);
      return;
    }

    try {
      switch (data) {
        // ──── NAVIGATION ────
        case 'main_menu':
          await this.editMessage(chatId, msgId, this.getMainMenuText(), this.getMainMenuKeyboard());
          await this.answerCallback(callbackQuery.id);
          break;

        case 'provider_menu':
          await this.editMessage(chatId, msgId, this.getProviderMenuText(), this.getProviderMenuKeyboard());
          await this.answerCallback(callbackQuery.id);
          break;

        case 'dashboard':
          await this.editMessage(chatId, msgId, this.getDashboardText(), [
            [{ text: '🔄 Refresh', callback_data: 'dashboard' }],
            [{ text: '« Back to Menu', callback_data: 'main_menu' }]
          ]);
          await this.answerCallback(callbackQuery.id, '📊 Dashboard updated');
          break;

        case 'status':
          await this.editMessage(chatId, msgId, this.getStatusText(), [
            [
              { text: '🔄 Refresh', callback_data: 'status' },
              { text: '⏩ Skip Delay', callback_data: 'worker_skip' }
            ],
            [
              { text: '🌐 Change Mode', callback_data: 'browser_modes_menu' },
              { text: '🔀 Sites & Routing', callback_data: 'provider_menu' }
            ],
            [{ text: '« Back to Menu', callback_data: 'main_menu' }]
          ]);
          await this.answerCallback(callbackQuery.id, '🟢 Status refreshed');
          break;

        case 'proxy_balances': {
          this.awaitingInput = null;
          this.lastAccountData = null;
          this.editingAccountId = null;
          await this.answerCallback(callbackQuery.id, '💳 Fetching balances...', false);
          const balText = await this.getProxyBalancesText();
          await this.editMessage(chatId, msgId, balText, this.getBalancesKeyboard());
          break;
        }

        case 'reset_cooldowns': {
          bdPool.resetAllHealth();
          await this.answerCallback(callbackQuery.id, '✅ All cooldowns reset! All accounts LIVE.', true);
          const balText = await this.getProxyBalancesText();
          await this.editMessage(chatId, msgId, balText, this.getBalancesKeyboard());
          break;
        }

        // ──── ACCOUNT MANAGEMENT ────

        case 'account_swap_primary': {
          const accounts = bdPool.getAccounts();
          if (accounts.length <= 1) {
            await this.answerCallback(callbackQuery.id, '❌ Need at least 2 accounts to swap!', true);
            break;
          }
          const rows = accounts.map(acc => [{
            text: acc.id === 1
              ? `👑 #${acc.id} ${acc.name} (Current Primary)`
              : `🔄 #${acc.id} ${acc.name}`,
            callback_data: acc.id === 1 ? 'noop' : `account_swap_primary_${acc.id}`
          }]);
          rows.push([{ text: '« Back to Balances', callback_data: 'proxy_balances' }]);
          await this.editMessage(chatId, msgId,
            `\
👑 <b>Change Primary Account</b>
━━━━━━━━━━━━━━━━━━━━

<i>Select which account to promote as new Primary (#1).</i>
<i>The current Primary will swap to the selected account's slot.</i>

⚠️ <b>Note:</b> All credentials (SBR, Proxy, API Token) will be swapped between the two accounts. Workers using scraping_browser mode will use the new Primary.`,
            rows
          );
          await this.answerCallback(callbackQuery.id);
          break;
        }

        case 'account_add': {
          this.lastAccountData = {};
          this.awaitingInput = { type: 'add_account_name', accountData: {} };
          await this.editMessage(chatId, msgId,
            `\
➕ <b>Add Bright Data Account</b>
━━━━━━━━━━━━━━━━━━━━

📝 <b>Step 1/6:</b> Enter Account Name
<i>Example: Primary_US or Backup_Pool</i>`,
            [[{ text: '❌ Cancel', callback_data: 'proxy_balances' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;
        }

        case 'account_remove': {
          const accounts = bdPool.getAccounts();
          if (accounts.length === 0) {
            await this.answerCallback(callbackQuery.id, '❌ No accounts configured!', true);
            break;
          }
          const rows = accounts.map(acc => [
            { text: `${acc.id === 1 ? '🔒' : '🗑️'} #${acc.id} ${acc.name}`, callback_data: `account_remove_${acc.id}` }
          ]);
          rows.push([{ text: '« Back to Balances', callback_data: 'proxy_balances' }]);
          await this.editMessage(chatId, msgId,
            `\
🗑️ <b>Remove Account</b>
━━━━━━━━━━━━━━━━━━━━

<i>Select an account to delete from the pool:</i>
🔒 <i>Note: Primary account #1 is locked and cannot be deleted.</i>`,
            rows
          );
          await this.answerCallback(callbackQuery.id);
          break;
        }

        case 'account_edit': {
          const accounts = bdPool.getAccounts();
          if (accounts.length === 0) {
            await this.answerCallback(callbackQuery.id, '❌ No accounts configured!', true);
            break;
          }
          const rows = accounts.map(acc => [
            { text: `✏️ #${acc.id} ${acc.name}`, callback_data: `account_edit_${acc.id}` }
          ]);
          rows.push([{ text: '« Back to Balances', callback_data: 'proxy_balances' }]);
          await this.editMessage(chatId, msgId,
            `\
✏️ <b>Edit Account</b>
━━━━━━━━━━━━━━━━━━━━

<i>Select an account to modify credentials or tokens:</i>`,
            rows
          );
          await this.answerCallback(callbackQuery.id);
          break;
        }

        // ──── LINKS MENU ────
        case 'links_menu':
          await this.editMessage(chatId, msgId, this.getLinksMenuText(), this.getLinksMenuKeyboard());
          await this.answerCallback(callbackQuery.id);
          break;

        case 'link_add':
          this.awaitingInput = { type: 'add_link' };
          await this.editMessage(chatId, msgId,
            `➕ <b>Add New Link</b>\n\n📝 Send me the shortlink URL to add:\n\n<i>Example: https://gplinks.co/XXXXX</i>`,
            [[{ text: '❌ Cancel', callback_data: 'links_menu' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'link_remove': {
          const links = this.readLinks();
          if (links.length === 0) {
            await this.answerCallback(callbackQuery.id, '📭 No links to remove', true);
            break;
          }
          const buttons = links.map((l, i) => [{
            text: `🗑️ ${i + 1}. ${l.substring(0, 35)}${l.length > 35 ? '...' : ''}`,
            callback_data: `link_rm_${i}`
          }]);
          buttons.push([{ text: '❌ Cancel', callback_data: 'links_menu' }]);
          await this.editMessage(chatId, msgId,
            `➖ <b>Remove Link</b>\n\n<i>Tap the link you want to remove:</i>`,
            buttons
          );
          await this.answerCallback(callbackQuery.id);
          break;
        }

        case 'link_clear_confirm':
          await this.editMessage(chatId, msgId,
            `⚠️ <b>Clear All Links?</b>\n\nThis will remove ALL links from links.txt.\nThis action cannot be undone!`,
            [
              [
                { text: '✅ Yes, Clear All', callback_data: 'link_clear_yes' },
                { text: '❌ Cancel', callback_data: 'links_menu' }
              ]
            ]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'link_clear_yes': {
          const result = this.clearAllLinks();
          await this.answerCallback(callbackQuery.id, result.message, true);
          await this.editMessage(chatId, msgId, this.getLinksMenuText(), this.getLinksMenuKeyboard());
          break;
        }

        case 'link_reload':
          await this.editMessage(chatId, msgId, this.getLinksMenuText(), this.getLinksMenuKeyboard());
          await this.answerCallback(callbackQuery.id, '🔄 Links reloaded');
          break;

        case 'link_copy': {
          const links = this.readLinks();
          if (links.length === 0) {
            await this.answerCallback(callbackQuery.id, '📭 No links to copy', true);
          } else {
            const linkText = links.join('\n');
            await this.sendMessage(`📋 <b>All Links:</b>\n\n<code>${linkText}</code>\n\n<i>Long-press to copy</i>`);
            await this.answerCallback(callbackQuery.id, '📋 Links sent as copyable text');
          }
          break;
        }

        // ──── WORKER CONTROL ────
        case 'worker_control':
          await this.editMessage(chatId, msgId, this.getWorkerControlText(), this.getWorkerControlKeyboard());
          await this.answerCallback(callbackQuery.id);
          break;

        case 'worker_skip':
          if (this.workerControls && this.workerControls.interruptSleep) {
            const anySleeping = (this.stats && this.stats.slots && this.stats.slots.some(sl => sl.state === 'SLEEPING')) ||
                                (this.stats && this.stats.currentStatus && this.stats.currentStatus.state === 'SLEEPING');
            if (anySleeping) {
              this.workerControls.interruptSleep();
              await this.answerCallback(callbackQuery.id, '⏩ Delay skipped!', true);
            } else {
              await this.answerCallback(callbackQuery.id, 'ℹ️ No slots currently in delay', true);
            }
          } else {
            await this.answerCallback(callbackQuery.id, '❌ Worker control not available', true);
          }
          break;

        case 'worker_pause':
          if (this.workerControls && this.workerControls.pause) {
            this.workerControls.pause();
            await this.answerCallback(callbackQuery.id, '⏸️ Worker paused', true);
          } else {
            await this.answerCallback(callbackQuery.id, '❌ Not available', true);
          }
          break;

        case 'worker_resume':
          if (this.workerControls && this.workerControls.resume) {
            this.workerControls.resume();
            await this.answerCallback(callbackQuery.id, '▶️ Worker resumed', true);
          } else {
            await this.answerCallback(callbackQuery.id, '❌ Not available', true);
          }
          break;

        case 'worker_restart_confirm':
          await this.editMessage(chatId, msgId,
            `⚠️ <b>Restart Worker?</b>\n\nThis will restart the autoclicker via PM2.\nThe bot will temporarily go offline.`,
            [
              [
                { text: '✅ Yes, Restart', callback_data: 'worker_restart_yes' },
                { text: '❌ Cancel', callback_data: 'worker_control' }
              ]
            ]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'worker_restart_yes':
          await this.answerCallback(callbackQuery.id, '🔄 Restarting worker...', true);
          await this.sendMessage('🔄 <b>Restarting worker via PM2 with updated env...</b>\n\nPlease wait 10-15 seconds...');
          try {
            execSync('pm2 restart autoclicker --update-env', { timeout: 15000 });
          } catch (_) {
            try { execSync('pm2 restart 0 --update-env', { timeout: 15000 }); } catch (_) {}
          }
          break;

        case 'worker_cleanup':
          try {
            execSync('pkill -9 -x chrome 2>/dev/null || true; pkill -9 -x chromium 2>/dev/null || true; pkill -9 -x chromium-browse 2>/dev/null || true', { stdio: 'ignore' });
            await this.answerCallback(callbackQuery.id, '🧹 Chromium processes killed!', true);
          } catch (_) {
            await this.answerCallback(callbackQuery.id, '🧹 Cleanup attempted', true);
          }
          break;

        // ──── SETTINGS ────
        case 'settings':
          await this.editMessage(chatId, msgId, this.getSettingsText(), this.getSettingsKeyboard());
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_min_delay':
          this.awaitingInput = { type: 'set_min_delay' };
          await this.editMessage(chatId, msgId,
            `⏳ <b>Set Minimum Delay</b>\n\nCurrent: <b>${process.env.MIN_DELAY || '60'}s</b>\n\n📝 Send new value in seconds (5-3600):`,
            [[{ text: '❌ Cancel', callback_data: 'settings' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_max_delay':
          this.awaitingInput = { type: 'set_max_delay' };
          await this.editMessage(chatId, msgId,
            `⏳ <b>Set Maximum Delay</b>\n\nCurrent: <b>${process.env.MAX_DELAY || '180'}s</b>\n\n📝 Send new value in seconds (10-7200):`,
            [[{ text: '❌ Cancel', callback_data: 'settings' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_concurrency':
          this.awaitingInput = { type: 'set_concurrency' };
          await this.editMessage(chatId, msgId,
            `🔀 <b>Set Concurrency (Parallel Slots)</b>\n` +
            `━━━━━━━━━━━━━━━━━━━━\n\n` +
            `Current: <b>${process.env.CONCURRENCY || '2'} parallel slots</b>\n\n` +
            `<i>Select a quick slot profile below, or send any number (1–20):</i>\n\n` +
            `💡 <b>Recommended Capacity:</b>\n` +
            `• ☁️ Cloud API: 10 – 20 slots\n` +
            `• ⚡ Dual Hybrid: 6 – 12 slots\n` +
            `• 🖥️ Local Proxy: 5 – 8 slots\n\n` +
            `⚠️ <i>Restart worker after changing to apply new slot count.</i>`,
            [
              [
                { text: '1️⃣ 1 Slot', callback_data: 'concurrency_1' },
                { text: '2️⃣ 2 Slots', callback_data: 'concurrency_2' },
                { text: '3️⃣ 3 Slots', callback_data: 'concurrency_3' },
                { text: '5️⃣ 5 Slots', callback_data: 'concurrency_5' }
              ],
              [
                { text: '6️⃣ 6 Slots', callback_data: 'concurrency_6' },
                { text: '8️⃣ 8 Slots', callback_data: 'concurrency_8' },
                { text: '🔟 10 Slots', callback_data: 'concurrency_10' },
                { text: '1️⃣2️⃣ 12 Slots', callback_data: 'concurrency_12' }
              ],
              [
                { text: '1️⃣5️⃣ 15 Slots', callback_data: 'concurrency_15' },
                { text: '2️⃣0️⃣ 20 Slots', callback_data: 'concurrency_20' }
              ],
              [
                { text: '« Back to Settings', callback_data: 'settings' }
              ]
            ]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'concurrency_1':
        case 'concurrency_2':
        case 'concurrency_3':
        case 'concurrency_4':
        case 'concurrency_5':
        case 'concurrency_6':
        case 'concurrency_8':
        case 'concurrency_10':
        case 'concurrency_12':
        case 'concurrency_15':
        case 'concurrency_20': {
          const val = data.replace('concurrency_', '');
          this.updateEnvVar('CONCURRENCY', val);
          process.env.CONCURRENCY = val;
          await this.answerCallback(callbackQuery.id, `🔀 Concurrency set to ${val} slots!`, true);
          await this.editMessage(chatId, msgId,
            `✅ <b>Concurrency updated to ${val} slots!</b>\n\n` +
            `⚠️ <i>Restart worker to apply this slot count immediately.</i>`,
            [
              [{ text: '🔄 Restart Worker Now', callback_data: 'worker_restart_yes' }],
              [{ text: '⚙️ Settings', callback_data: 'settings' }],
              [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
            ]
          );
          break;
        }

        case 'browser_modes_menu':
          await this.editMessage(chatId, msgId, this.getBrowserModesMenuText(), this.getBrowserModesMenuKeyboard());
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_mode_scraping_browser': {
          this.updateEnvVar('BROWSER_MODE', 'scraping_browser');
          process.env.BROWSER_MODE = 'scraping_browser';
          if (this.workerControls && this.workerControls.onModeChanged) {
            this.workerControls.onModeChanged('scraping_browser');
          }
          await this.answerCallback(callbackQuery.id, '🌐 Switched to: ☁️ Cloud Browser API', true);
          await this.editMessage(chatId, msgId, this.getBrowserModesMenuText(), this.getBrowserModesMenuKeyboard());
          break;
        }

        case 'set_mode_local': {
          this.updateEnvVar('BROWSER_MODE', 'local');
          process.env.BROWSER_MODE = 'local';
          if (this.workerControls && this.workerControls.onModeChanged) {
            this.workerControls.onModeChanged('local');
          }
          await this.answerCallback(callbackQuery.id, '🌐 Switched to: 🖥️ Local Chromium', true);
          await this.editMessage(chatId, msgId, this.getBrowserModesMenuText(), this.getBrowserModesMenuKeyboard());
          break;
        }

        case 'set_mode_dual': {
          this.updateEnvVar('BROWSER_MODE', 'dual');
          process.env.BROWSER_MODE = 'dual';
          if (this.workerControls && this.workerControls.onModeChanged) {
            this.workerControls.onModeChanged('dual');
          }
          await this.answerCallback(callbackQuery.id, '🌐 Switched to: ⚡ Dual Hybrid Mode', true);
          await this.editMessage(chatId, msgId, this.getBrowserModesMenuText(), this.getBrowserModesMenuKeyboard());
          break;
        }

        case 'toggle_browser': {
          const current = (process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();
          const modeCycle = {
            'scraping_browser': 'local',
            'local': 'dual',
            'dual': 'scraping_browser'
          };
          const newMode = modeCycle[current] || 'scraping_browser';
          this.updateEnvVar('BROWSER_MODE', newMode);
          process.env.BROWSER_MODE = newMode;
          if (this.workerControls && this.workerControls.onModeChanged) {
            this.workerControls.onModeChanged(newMode);
          }
          const labels = {
            'scraping_browser': '☁️ Cloud API',
            'local': '🖥️ Local Chromium',
            'dual': '⚡ Dual Hybrid'
          };
          await this.answerCallback(callbackQuery.id, `🌐 Switched to: ${labels[newMode]}`, true);
          const currentText = callbackQuery.message && callbackQuery.message.text ? callbackQuery.message.text : '';
          if (currentText.includes('Browser Engine Selection')) {
            await this.editMessage(chatId, msgId, this.getBrowserModesMenuText(), this.getBrowserModesMenuKeyboard());
          } else {
            await this.editMessage(chatId, msgId, this.getSettingsText(), this.getSettingsKeyboard());
          }
          break;
        }

        // ──── PROXY CONFIG ────
        case 'proxy_config':
          await this.editMessage(chatId, msgId, this.getProxyConfigText(), this.getProxyConfigKeyboard());
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_proxy_host':
          this.awaitingInput = { type: 'set_proxy_host' };
          await this.editMessage(chatId, msgId,
            `🏠 <b>Set Proxy Host</b>\n\nCurrent: <code>${process.env.BRIGHT_DATA_PROXY_HOST || 'Not set'}</code>\n\n📝 Send new hostname:`,
            [[{ text: '❌ Cancel', callback_data: 'proxy_config' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_proxy_port':
          this.awaitingInput = { type: 'set_proxy_port' };
          await this.editMessage(chatId, msgId,
            `🔌 <b>Set Proxy Port</b>\n\nCurrent: <code>${process.env.BRIGHT_DATA_PROXY_PORT || 'Not set'}</code>\n\n📝 Send new port number:`,
            [[{ text: '❌ Cancel', callback_data: 'proxy_config' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_proxy_user':
          this.awaitingInput = { type: 'set_proxy_user' };
          await this.editMessage(chatId, msgId,
            `👤 <b>Set Proxy Username</b>\n\nCurrent:\n<code>${process.env.BRIGHT_DATA_PROXY_USERNAME || 'Not set'}</code>\n\n📝 Send new username:`,
            [[{ text: '❌ Cancel', callback_data: 'proxy_config' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_proxy_pass':
          this.awaitingInput = { type: 'set_proxy_pass' };
          await this.editMessage(chatId, msgId,
            `🔑 <b>Set Proxy Password</b>\n\nCurrent: <code>${(process.env.BRIGHT_DATA_PROXY_PASSWORD || '').slice(0, 4)}••••</code>\n\n📝 Send new password:`,
            [[{ text: '❌ Cancel', callback_data: 'proxy_config' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_proxy_countries':
          this.awaitingInput = { type: 'set_proxy_countries' };
          await this.editMessage(chatId, msgId,
            `🌍 <b>Set Proxy Countries</b>\n\nCurrent:\n<code>${process.env.BRIGHT_DATA_COUNTRIES || 'Not set'}</code>\n\n📝 Send comma-separated country codes:\n<i>Example: in,us,gb,de,fr</i>`,
            [[{ text: '❌ Cancel', callback_data: 'proxy_config' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        // ──── BROWSER API CONFIG ────
        case 'browser_api_config':
          await this.editMessage(chatId, msgId, this.getBrowserApiConfigText(), this.getBrowserApiConfigKeyboard());
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_brd_host':
          this.awaitingInput = { type: 'set_brd_host' };
          await this.editMessage(chatId, msgId,
            `🏠 <b>Set Browser API Host</b>\n\nCurrent: <code>${process.env.BRD_BROWSER_HOST || 'Not set'}</code>\n\n📝 Send new hostname:`,
            [[{ text: '❌ Cancel', callback_data: 'browser_api_config' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_brd_port':
          this.awaitingInput = { type: 'set_brd_port' };
          await this.editMessage(chatId, msgId,
            `🔌 <b>Set Browser API Port</b>\n\nCurrent: <code>${process.env.BRD_BROWSER_PORT || 'Not set'}</code>\n\n📝 Send new port number:`,
            [[{ text: '❌ Cancel', callback_data: 'browser_api_config' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_brd_user':
          this.awaitingInput = { type: 'set_brd_user' };
          await this.editMessage(chatId, msgId,
            `👤 <b>Set Browser API Username</b>\n\nCurrent:\n<code>${process.env.BRD_BROWSER_USERNAME || 'Not set'}</code>\n\n📝 Send new username:`,
            [[{ text: '❌ Cancel', callback_data: 'browser_api_config' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_brd_pass':
          this.awaitingInput = { type: 'set_brd_pass' };
          await this.editMessage(chatId, msgId,
            `🔑 <b>Set Browser API Password</b>\n\nCurrent: <code>${(process.env.BRD_BROWSER_PASSWORD || '').slice(0, 4)}••••</code>\n\n📝 Send new password:`,
            [[{ text: '❌ Cancel', callback_data: 'browser_api_config' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        case 'set_brd_countries':
          this.awaitingInput = { type: 'set_brd_countries' };
          await this.editMessage(chatId, msgId,
            `🌍 <b>Set Browser API Countries</b>\n\nCurrent:\n<code>${process.env.BRD_BROWSER_COUNTRIES || 'Not set'}</code>\n\n📝 Send comma-separated country codes:\n<i>Example: in,us,gb,de,fr</i>`,
            [[{ text: '❌ Cancel', callback_data: 'browser_api_config' }]]
          );
          await this.answerCallback(callbackQuery.id);
          break;

        // ──── OTHER PAGES ────
        case 'earnings':
          await this.editMessage(chatId, msgId, this.getEarningsText(), [
            [{ text: '🔄 Refresh', callback_data: 'earnings' }],
            [{ text: '« Back to Menu', callback_data: 'main_menu' }]
          ]);
          await this.answerCallback(callbackQuery.id, '💰 Earnings updated');
          break;

        case 'last_click':
          await this.editMessage(chatId, msgId, this.getLastClickText(), [
            [{ text: '🔄 Refresh', callback_data: 'last_click' }],
            [{ text: '« Back to Menu', callback_data: 'main_menu' }]
          ]);
          await this.answerCallback(callbackQuery.id);
          break;

        case 'sysinfo':
          await this.editMessage(chatId, msgId, this.getSysInfoText(), [
            [{ text: '🔄 Refresh', callback_data: 'sysinfo' }],
            [{ text: '« Back to Menu', callback_data: 'main_menu' }]
          ]);
          await this.answerCallback(callbackQuery.id, '🖥️ System info updated');
          break;

        case 'log_export': {
          // Send last 10 log entries
          try {
            if (!fs.existsSync(EARNINGS_LOG)) {
              await this.answerCallback(callbackQuery.id, '📭 No logs yet', true);
              break;
            }
            const content = fs.readFileSync(EARNINGS_LOG, 'utf8').trim();
            const lines = content.split('\n').slice(-10);
            let logText = '📋 <b>Recent Log Entries (Last 10):</b>\n\n';
            for (const line of lines) {
              try {
                const e = JSON.parse(line);
                const icon = e.success ? '✅' : '❌';
                const time = new Date(e.timestamp).toLocaleTimeString();
                let engineTag = '';
                if (e.engine_label) {
                  engineTag = `[${e.engine_label}] `;
                } else if (e.engine) {
                  const eng = providerManager.getEngineInfo(e.engine);
                  engineTag = `[${eng.shortLabel}] `;
                } else if (e.mode) {
                  engineTag = e.mode.includes('browser') ? '[☁️ SBR] ' : '[🖥️ Proxy] ';
                } else {
                  const provKey = providerManager.getProviderKey(e.link);
                  const eng = providerManager.getProviderEngine(provKey);
                  const engInfo = providerManager.getEngineInfo(eng);
                  engineTag = `[${engInfo.shortLabel}] `;
                }
                const shortUrl = (e.link || '').replace(/^https?:\/\//, '').substring(0, 22);
                logText += `${icon} ${time} | ${engineTag}<code>${shortUrl}</code> | ${(e.duration_ms / 1000).toFixed(1)}s\n`;
              } catch (_) {}
            }
            await this.editMessage(chatId, msgId, logText, [
              [{ text: '🔄 Refresh', callback_data: 'log_export' }],
              [{ text: '« Back to Menu', callback_data: 'main_menu' }]
            ]);
            await this.answerCallback(callbackQuery.id, '📋 Logs loaded');
          } catch (e) {
            await this.answerCallback(callbackQuery.id, '❌ Error loading logs', true);
          }
          break;
        }

        case 'help':
          await this.editMessage(chatId, msgId, this.getHelpText(), [
            [{ text: '« Back to Menu', callback_data: 'main_menu' }]
          ]);
          await this.answerCallback(callbackQuery.id);
          break;

        default:
          // Handle dynamic callbacks like link_rm_0, link_rm_1, etc.
          if (data.startsWith('link_rm_')) {
            const idx = parseInt(data.replace('link_rm_', ''), 10);
            const result = this.removeLink(idx);
            await this.answerCallback(callbackQuery.id, result.message, true);
            if (result.success) {
              await this.editMessage(chatId, msgId, this.getLinksMenuText(), this.getLinksMenuKeyboard());
            }
          } else if (data.startsWith('account_remove_confirm_')) {
            // ──── CONFIRM REMOVE ACCOUNT ────
            const accId = parseInt(data.replace('account_remove_confirm_', ''), 10);
            if (accId === 1) {
              await this.answerCallback(callbackQuery.id, '🔒 Primary account cannot be deleted!', true);
              break;
            }
            const result = bdPool.removeAccount(accId);
            await this.answerCallback(callbackQuery.id, result.message, true);
            const balText = await this.getProxyBalancesText();
            await this.editMessage(chatId, msgId, balText, this.getBalancesKeyboard());

          } else if (data.startsWith('account_remove_')) {
            // ──── SELECT ACCOUNT TO REMOVE ────
            const accId = parseInt(data.replace('account_remove_', ''), 10);
            if (accId === 1) {
              await this.answerCallback(callbackQuery.id, '🔒 Primary account cannot be deleted!', true);
              break;
            }
            const accounts = bdPool.getAccounts();
            const acc = accounts.find(a => a.id === accId);
            if (!acc) {
              await this.answerCallback(callbackQuery.id, '❌ Account not found!', true);
              break;
            }
            await this.editMessage(chatId, msgId,
              `\
⚠️ <b>Delete Account #${accId}?</b>
━━━━━━━━━━━━━━━━━━━━

👤 <b>Account Profile:</b>
├ 🆔 ID: <code>#${accId}</code>
├ 📛 Name: <b>${acc.name}</b>
├ 🌐 SBR User: <code>${(acc.sbr.user || '').slice(0, 32)}...</code>
└ 🛡️ ISP Proxy: ${acc.proxy.user ? '<code>CONFIGURED</code>' : '<code>NOT SET</code>'}

⚠️ <i>Credentials will be permanently deleted from .env file!</i>`,
              [
                [
                  { text: '🗑️ Confirm Delete', callback_data: `account_remove_confirm_${accId}` },
                  { text: '❌ Cancel', callback_data: 'proxy_balances' }
                ]
              ]
            );
            await this.answerCallback(callbackQuery.id);

          } else if (data.startsWith('account_edit_field_')) {
            // ──── SELECT FIELD TO EDIT ────
            const parts = data.replace('account_edit_field_', '').split('_');
            const accId = parseInt(parts[0], 10);
            const field = parts.slice(1).join('_');

            const fieldLabels = {
              'sbr_user': { label: 'SBR Browser Username', inputType: 'edit_account_sbr_user' },
              'sbr_pass': { label: 'SBR Browser Password', inputType: 'edit_account_sbr_pass' },
              'proxy_user': { label: 'ISP Proxy Username', inputType: 'edit_account_proxy_user' },
              'proxy_pass': { label: 'ISP Proxy Password', inputType: 'edit_account_proxy_pass' },
              'api_token': { label: 'API Token', inputType: 'edit_account_api_token' },
              'name': { label: 'Account Name', inputType: 'edit_account_name' }
            };

            const fieldInfo = fieldLabels[field];
            if (!fieldInfo) {
              await this.answerCallback(callbackQuery.id, '❌ Unknown field', true);
              break;
            }

            this.editingAccountId = accId;
            this.awaitingInput = { type: fieldInfo.inputType };
            await this.editMessage(chatId, msgId,
              `✏️ <b>Account #${accId} — Edit ${fieldInfo.label}</b>\n\n📝 Send new value:`,
              [[{ text: '❌ Cancel', callback_data: `account_edit_${accId}` }]]
            );
            await this.answerCallback(callbackQuery.id);

          } else if (data.startsWith('account_edit_')) {
            // ──── SELECT ACCOUNT TO EDIT (show field buttons) ────
            this.awaitingInput = null;
            this.editingAccountId = null;
            const accId = parseInt(data.replace('account_edit_', ''), 10);
            const accounts = bdPool.getAccounts();
            const acc = accounts.find(a => a.id === accId);
            if (!acc) {
              await this.answerCallback(callbackQuery.id, '❌ Account not found!', true);
              break;
            }

            const maskedPass = (acc.sbr.pass || '').slice(0, 4) + '••••';
            await this.editMessage(chatId, msgId,
              `\
✏️ <b>Edit Account #${accId}</b> • <i>${acc.name}</i>
━━━━━━━━━━━━━━━━━━━━

📋 <b>Current Credentials:</b>
├ 📛 Name: <b>${acc.name}</b>
├ 👤 SBR User: <code>${(acc.sbr.user || 'N/A').slice(0, 32)}</code>
├ 🔑 SBR Pass: <code>${maskedPass}</code>
├ 🛡️ Proxy User: <code>${(acc.proxy.user || 'Not set').slice(0, 32)}</code>
├ 🔐 Proxy Pass: <code>${acc.proxy.pass ? (acc.proxy.pass.slice(0, 4) + '••••') : 'Not set'}</code>
└ 🔑 API Token: ${acc.apiToken ? '<code>CONFIGURED</code>' : '<code>NOT SET</code>'}

⬇️ <i>Select a field below to modify its value:</i>`,
              [
                [
                  { text: '📛 Name', callback_data: `account_edit_field_${accId}_name` },
                  { text: '👤 SBR User', callback_data: `account_edit_field_${accId}_sbr_user` }
                ],
                [
                  { text: '🔑 SBR Pass', callback_data: `account_edit_field_${accId}_sbr_pass` },
                  { text: '🛡️ Proxy User', callback_data: `account_edit_field_${accId}_proxy_user` }
                ],
                [
                  { text: '🔐 Proxy Pass', callback_data: `account_edit_field_${accId}_proxy_pass` },
                  { text: '🔑 API Token', callback_data: `account_edit_field_${accId}_api_token` }
                ],
                [{ text: '« Back to Balances', callback_data: 'proxy_balances' }]
              ]
            );
            await this.answerCallback(callbackQuery.id);

          } else if (data === 'add_acc_skip_proxy') {
            // ──── SKIP PROXY USERNAME ────
            this.lastAccountData = this.lastAccountData || {};
            this.awaitingInput = { type: 'add_account_proxy_pass', accountData: this.lastAccountData };
            await this.editMessage(chatId, msgId,
              `⏭️ Proxy Username skipped\n\n📝 <b>Step 5/6:</b> Send ISP Proxy Password\n<i>Type /skip or click button to skip</i>`,
              [[{ text: '⏭️ Skip', callback_data: 'add_acc_skip_proxy_pass' }, { text: '❌ Cancel', callback_data: 'proxy_balances' }]]
            );
            await this.answerCallback(callbackQuery.id);

          } else if (data === 'add_acc_skip_proxy_pass') {
            // ──── SKIP PROXY PASSWORD ────
            this.lastAccountData = this.lastAccountData || {};
            this.awaitingInput = { type: 'add_account_api_token', accountData: this.lastAccountData };
            await this.editMessage(chatId, msgId,
              `⏭️ Proxy Password skipped\n\n📝 <b>Step 6/6:</b> Send API Token (For balance checking)\n<i>Type /skip or click button to skip</i>`,
              [[{ text: '⏭️ Skip', callback_data: 'add_acc_skip_token' }, { text: '❌ Cancel', callback_data: 'proxy_balances' }]]
            );
            await this.answerCallback(callbackQuery.id);

          } else if (data === 'add_acc_skip_token') {
            // ──── SKIP API TOKEN & SAVE ────
            const accountData = this.lastAccountData || {};
            const result = bdPool.addAccount(accountData);
            this.lastAccountData = null;
            this.awaitingInput = null;

            if (result.success) {
              await this.editMessage(chatId, msgId,
                `\
✅ <b>Account Added Successfully!</b>
━━━━━━━━━━━━━━━━━━━━

👤 <b>Account Profile:</b>
├ 🆔 ID: <code>#${result.id}</code>
├ 📛 Name: <b>${accountData.name || 'Unnamed'}</b>
├ 👤 SBR User: <code>${(accountData.sbrUser || '').slice(0, 30)}...</code>
├ 🛡️ Proxy: ${accountData.proxyUser ? '<code>CONFIGURED</code>' : '<code>NOT SET</code>'}
└ 🔑 API Token: <code>SKIPPED</code>

💡 <i>Credentials saved to .env file and active in memory.</i>`,
                this.getBalancesKeyboard()
              );
            } else {
              await this.editMessage(chatId, msgId,
                `❌ <b>Failed:</b> ${result.message}`,
                this.getBalancesKeyboard()
              );
            }
            await this.answerCallback(callbackQuery.id);

          } else if (data === 'noop') {
            // Silent no-op for disabled buttons (e.g. current primary)
            await this.answerCallback(callbackQuery.id, '👑 This is already the Primary account', false);

          } else if (data.startsWith('account_swap_confirm_')) {
            // ──── CONFIRM PRIMARY SWAP ────
            const accId = parseInt(data.replace('account_swap_confirm_', ''), 10);
            const result = bdPool.swapPrimary(accId);
            await this.answerCallback(callbackQuery.id, result.message, true);
            if (result.success) {
              const balText = await this.getProxyBalancesText();
              await this.editMessage(chatId, msgId, balText, this.getBalancesKeyboard());
            }

          } else if (data.startsWith('account_swap_primary_')) {
            // ──── SELECT ACCOUNT TO PROMOTE ────
            const accId = parseInt(data.replace('account_swap_primary_', ''), 10);
            const accounts = bdPool.getAccounts();
            const primary = accounts.find(a => a.id === 1);
            const target = accounts.find(a => a.id === accId);
            if (!target) {
              await this.answerCallback(callbackQuery.id, '❌ Account not found!', true);
              break;
            }
            await this.editMessage(chatId, msgId,
              `\
👑 <b>Confirm Primary Swap</b>
━━━━━━━━━━━━━━━━━━━━

🔄 <b>Swap Details:</b>
├ <b>Current Primary (#1):</b> <code>${primary ? primary.name : 'Account 1'}</code>
│  └ SBR: <code>${primary ? (primary.sbr.user || '').slice(0, 30) : 'N/A'}...</code>
├ <b>New Primary (#1):</b> <code>${target.name}</code>
│  └ SBR: <code>${(target.sbr.user || '').slice(0, 30)}...</code>
└ <b>After Swap:</b>
   ├ ${target.name} → <code>Primary (#1)</code> 👑
   └ ${primary ? primary.name : 'Account 1'} → <code>Slot #${accId}</code>

⚠️ <i>All credentials (SBR Browser, ISP Proxy, API Token) will be swapped.
The .env file will be updated automatically.</i>`,
              [
                [
                  { text: '✅ Confirm Swap', callback_data: `account_swap_confirm_${accId}` },
                  { text: '❌ Cancel', callback_data: 'account_swap_primary' }
                ]
              ]
            );
            await this.answerCallback(callbackQuery.id);

          } else if (data.startsWith('prov_toggle_')) {
            const key = data.replace('prov_toggle_', '');
            const newState = providerManager.toggleProvider(key);
            const p = providerManager.getProvider(key);
            const stateLabel = newState ? '🟢 ACTIVE' : '🔴 DISABLED';
            if (this.workerControls && this.workerControls.onRoutingChanged) {
              this.workerControls.onRoutingChanged(key, p ? p.engine : 'toggle');
            }
            await this.answerCallback(callbackQuery.id, `${p ? p.name : key} is now ${stateLabel}!`, false);
            await this.editMessage(chatId, msgId, this.getProviderMenuText(), this.getProviderMenuKeyboard());

          } else if (data.startsWith('prov_engine_menu_')) {
            const key = data.replace('prov_engine_menu_', '');
            await this.editMessage(chatId, msgId, this.getProviderEngineText(key), this.getProviderEngineKeyboard(key));
            await this.answerCallback(callbackQuery.id);

          } else if (data.startsWith('prov_set_engine_')) {
            const allProvKeys = Object.keys(providerManager.getAllProviders());
            const provKey = allProvKeys.find(k => data.startsWith(`prov_set_engine_${k}_`));
            if (provKey) {
              const engId = data.replace(`prov_set_engine_${provKey}_`, '');
              providerManager.setProviderEngine(provKey, engId);
              const p = providerManager.getProvider(provKey);
              const eng = providerManager.getEngineInfo(engId);
              if (this.workerControls && this.workerControls.onRoutingChanged) {
                this.workerControls.onRoutingChanged(provKey, engId);
              }
              await this.answerCallback(callbackQuery.id, `✅ ${p ? p.name : provKey} routed via ${eng.shortLabel}!`, true);
              await this.editMessage(chatId, msgId, this.getProviderMenuText(), this.getProviderMenuKeyboard());
            } else {
              await this.answerCallback(callbackQuery.id, '❌ Unknown provider', true);
            }

          } else {
            await this.answerCallback(callbackQuery.id, '❓ Unknown action');
          }
          break;
      }
    } catch (e) {
      console.error('[TG Bot] Callback error:', e.message);
      await this.answerCallback(callbackQuery.id, '❌ Error processing', true);
    }
  }

  // ════════════════════════════════════════════════
  //  TEXT MESSAGE HANDLER
  // ════════════════════════════════════════════════

  async handleTextMessage(message) {
    const chatId = message.chat.id;
    if (String(chatId) !== String(this.chatId)) return;

    const text = (message.text || '').trim();
    if (!text) return;

    // Check if awaiting input
    if (this.awaitingInput) {
      return this.handleInputResponse(message);
    }

    // Check for commands
    const cmd = text.toLowerCase().split(' ')[0].replace(/@\w+/, '');

    switch (cmd) {
      case '/start':
      case '/menu':
        await this.sendMessageWithKeyboard(this.getMainMenuText(), this.getMainMenuKeyboard());
        break;

      case '/status':
        await this.sendMessageWithKeyboard(this.getStatusText(), [
          [
            { text: '🔄 Refresh', callback_data: 'status' },
            { text: '⏩ Skip Delay', callback_data: 'worker_skip' }
          ],
          [
            { text: '🌐 Change Mode', callback_data: 'browser_modes_menu' },
            { text: '🔀 Sites & Routing', callback_data: 'provider_menu' }
          ],
          [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
        ]);
        break;

      case '/balance':
      case '/balances':
      case '/account':
      case '/accounts': {
        const balText = await this.getProxyBalancesText();
        await this.sendMessageWithKeyboard(balText, this.getBalancesKeyboard());
        break;
      }

      case '/stats':
        await this.sendMessageWithKeyboard(this.getDashboardText(), [
          [{ text: '🔄 Refresh', callback_data: 'dashboard' }],
          [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
        ]);
        break;

      case '/links':
        await this.sendMessageWithKeyboard(this.getLinksMenuText(), this.getLinksMenuKeyboard());
        break;

      case '/sites':
      case '/routing':
      case '/providers':
        await this.sendMessageWithKeyboard(this.getProviderMenuText(), this.getProviderMenuKeyboard());
        break;

      case '/skip':
        if (this.workerControls && this.workerControls.interruptSleep) {
          const anySleeping = (this.stats && this.stats.slots && this.stats.slots.some(sl => sl.state === 'SLEEPING')) ||
                              (this.stats && this.stats.currentStatus && this.stats.currentStatus.state === 'SLEEPING');
          if (anySleeping) {
            this.workerControls.interruptSleep();
            await this.sendMessage('⏩ <b>Delay skipped!</b> Awaking sleeping slots immediately...');
          } else {
            await this.sendMessage('ℹ️ No worker slots currently in delay.');
          }
        }
        break;

      case '/last':
        await this.sendMessageWithKeyboard(this.getLastClickText(), [
          [{ text: '🔄 Refresh', callback_data: 'last_click' }],
          [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
        ]);
        break;

      case '/help':
        await this.sendMessageWithKeyboard(this.getHelpText(), [
          [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
        ]);
        break;

      case '/earnings':
        await this.sendMessageWithKeyboard(this.getEarningsText(), [
          [{ text: '🔄 Refresh', callback_data: 'earnings' }],
          [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
        ]);
        break;

      case '/sysinfo':
        await this.sendMessageWithKeyboard(this.getSysInfoText(), [
          [{ text: '🔄 Refresh', callback_data: 'sysinfo' }],
          [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
        ]);
        break;

      case '/settings':
        await this.sendMessageWithKeyboard(this.getSettingsText(), this.getSettingsKeyboard());
        break;

      case '/mode':
      case '/proxymode':
        await this.sendMessageWithKeyboard(this.getBrowserModesMenuText(), this.getBrowserModesMenuKeyboard());
        break;

      case '/proxy':
        await this.sendMessageWithKeyboard(this.getProxyConfigText(), this.getProxyConfigKeyboard());
        break;

      case '/browser':
        await this.sendMessageWithKeyboard(this.getBrowserApiConfigText(), this.getBrowserApiConfigKeyboard());
        break;

      case '/restart':
        await this.sendMessageWithKeyboard(
          `⚠️ <b>Restart Worker?</b>\n\nThis will restart autoclicker via PM2 and reload all updated settings from .env.`,
          [
            [
              { text: '✅ Yes, Restart', callback_data: 'worker_restart_yes' },
              { text: '❌ Cancel', callback_data: 'main_menu' }
            ]
          ]
        );
        break;

      default:
        // Check if it looks like a URL — auto-add as link
        if (text.match(/^https?:\/\//i)) {
          const result = this.addLink(text);
          const icon = result.success ? '✅' : '❌';
          await this.sendMessageWithKeyboard(
            `${icon} ${result.message}${result.total ? `\n\n📎 Total links: <b>${result.total}</b>` : ''}`,
            [
              [{ text: '🔗 View Links', callback_data: 'links_menu' }],
              [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
            ]
          );
        } else {
          // Unknown command
          await this.sendMessageWithKeyboard(
            `❓ Unknown command: <code>${text}</code>\n\n<i>Send /menu to open the control panel or send a URL to add it as a link.</i>`,
            [[{ text: '🏠 Open Menu', callback_data: 'main_menu' }]]
          );
        }
        break;
    }
  }

  // ──── INPUT RESPONSE HANDLER ────
  async handleInputResponse(message) {
    const chatId = message.chat.id;
    const text = (message.text || '').trim();
    const inputType = this.awaitingInput.type;
    this.awaitingInput = null;

    if (text.toLowerCase() === '/cancel' || text.toLowerCase() === 'cancel') {
      this.lastAccountData = null;
      this.editingAccountId = null;
      await this.sendMessageWithKeyboard('❌ Operation cancelled.', this.getBalancesKeyboard());
      return;
    }

    switch (inputType) {
      case 'add_link': {
        if (!text.match(/^https?:\/\//i)) {
          await this.sendMessageWithKeyboard(
            '❌ <b>Invalid URL!</b>\n\nPlease send a valid URL starting with http:// or https://',
            [[{ text: '🔗 Back to Links', callback_data: 'links_menu' }]]
          );
          return;
        }
        const result = this.addLink(text);
        const icon = result.success ? '✅' : '⚠️';
        await this.sendMessageWithKeyboard(
          `${icon} ${result.message}${result.total ? `\n\n📎 Total links: <b>${result.total}</b>` : ''}`,
          [
            [
              { text: '➕ Add Another', callback_data: 'link_add' },
              { text: '🔗 View Links', callback_data: 'links_menu' }
            ],
            [{ text: '🏠 Main Menu', callback_data: 'main_menu' }]
          ]
        );
        break;
      }

      case 'set_min_delay': {
        const val = parseInt(text, 10);
        if (isNaN(val) || val < 5 || val > 3600) {
          await this.sendMessageWithKeyboard(
            '❌ Invalid value! Must be 5-3600 seconds.',
            [[{ text: '⚙️ Back to Settings', callback_data: 'settings' }]]
          );
          return;
        }
        this.updateEnvVar('MIN_DELAY', String(val));
        process.env.MIN_DELAY = String(val);
        await this.sendMessageWithKeyboard(
          `✅ <b>Min delay updated to ${val}s</b>\n\n⚠️ <i>Restart worker for full effect.</i>`,
          [
            [{ text: '🔄 Restart Worker', callback_data: 'worker_restart_confirm' }],
            [{ text: '⚙️ Settings', callback_data: 'settings' }]
          ]
        );
        break;
      }

      case 'set_max_delay': {
        const val = parseInt(text, 10);
        if (isNaN(val) || val < 10 || val > 7200) {
          await this.sendMessageWithKeyboard(
            '❌ Invalid value! Must be 10-7200 seconds.',
            [[{ text: '⚙️ Back to Settings', callback_data: 'settings' }]]
          );
          return;
        }
        this.updateEnvVar('MAX_DELAY', String(val));
        process.env.MAX_DELAY = String(val);
        await this.sendMessageWithKeyboard(
          `✅ <b>Max delay updated to ${val}s</b>\n\n⚠️ <i>Restart worker for full effect.</i>`,
          [
            [{ text: '🔄 Restart Worker', callback_data: 'worker_restart_confirm' }],
            [{ text: '⚙️ Settings', callback_data: 'settings' }]
          ]
        );
        break;
      }

      case 'set_concurrency': {
        const val = parseInt(text, 10);
        if (isNaN(val) || val < 1 || val > 20) {
          await this.sendMessageWithKeyboard(
            '❌ Invalid value! Must be between 1 and 20.',
            [[{ text: '⚙️ Back to Settings', callback_data: 'settings' }]]
          );
          return;
        }
        this.updateEnvVar('CONCURRENCY', String(val));
        process.env.CONCURRENCY = String(val);
        await this.sendMessageWithKeyboard(
          `✅ <b>Concurrency updated to ${val} slots</b>\n\n⚠️ <i>Restart worker to apply new slot count.</i>`,
          [
            [{ text: '🔄 Restart Worker', callback_data: 'worker_restart_confirm' }],
            [{ text: '⚙️ Settings', callback_data: 'settings' }]
          ]
        );
        break;
      }

      // ──── PROXY CONFIG INPUTS ────
      case 'set_proxy_host': {
        if (!text || text.length < 3) {
          await this.sendMessageWithKeyboard('❌ Invalid hostname!', [[{ text: '🛡️ Back', callback_data: 'proxy_config' }]]);
          return;
        }
        this.updateEnvVar('BRIGHT_DATA_PROXY_HOST', text);
        process.env.BRIGHT_DATA_PROXY_HOST = text;
        await this.sendMessageWithKeyboard(
          `✅ <b>Proxy host updated:</b>\n<code>${text}</code>`,
          [
            [{ text: '🔄 Restart', callback_data: 'worker_restart_confirm' }],
            [{ text: '🛡️ Proxy Config', callback_data: 'proxy_config' }]
          ]
        );
        break;
      }

      case 'set_proxy_port': {
        const val = parseInt(text, 10);
        if (isNaN(val) || val < 1 || val > 65535) {
          await this.sendMessageWithKeyboard('❌ Invalid port! (1-65535)', [[{ text: '🛡️ Back', callback_data: 'proxy_config' }]]);
          return;
        }
        this.updateEnvVar('BRIGHT_DATA_PROXY_PORT', String(val));
        process.env.BRIGHT_DATA_PROXY_PORT = String(val);
        await this.sendMessageWithKeyboard(
          `✅ <b>Proxy port updated to ${val}</b>`,
          [
            [{ text: '🔄 Restart', callback_data: 'worker_restart_confirm' }],
            [{ text: '🛡️ Proxy Config', callback_data: 'proxy_config' }]
          ]
        );
        break;
      }

      case 'set_proxy_user': {
        if (!text || text.length < 3) {
          await this.sendMessageWithKeyboard('❌ Invalid username!', [[{ text: '🛡️ Back', callback_data: 'proxy_config' }]]);
          return;
        }
        this.updateEnvVar('BRIGHT_DATA_PROXY_USERNAME', text);
        process.env.BRIGHT_DATA_PROXY_USERNAME = text;
        await this.sendMessageWithKeyboard(
          `✅ <b>Proxy username updated</b>`,
          [
            [{ text: '🔄 Restart', callback_data: 'worker_restart_confirm' }],
            [{ text: '🛡️ Proxy Config', callback_data: 'proxy_config' }]
          ]
        );
        break;
      }

      case 'set_proxy_pass': {
        if (!text || text.length < 3) {
          await this.sendMessageWithKeyboard('❌ Invalid password!', [[{ text: '🛡️ Back', callback_data: 'proxy_config' }]]);
          return;
        }
        this.updateEnvVar('BRIGHT_DATA_PROXY_PASSWORD', text);
        process.env.BRIGHT_DATA_PROXY_PASSWORD = text;
        await this.sendMessageWithKeyboard(
          `✅ <b>Proxy password updated</b>`,
          [
            [{ text: '🔄 Restart', callback_data: 'worker_restart_confirm' }],
            [{ text: '🛡️ Proxy Config', callback_data: 'proxy_config' }]
          ]
        );
        break;
      }

      case 'set_proxy_countries': {
        const cleaned = text.toLowerCase().replace(/\s+/g, '').replace(/,+/g, ',').replace(/^,|,$/g, '');
        if (!cleaned || cleaned.length < 2) {
          await this.sendMessageWithKeyboard('❌ Invalid country codes!', [[{ text: '🛡️ Back', callback_data: 'proxy_config' }]]);
          return;
        }
        this.updateEnvVar('BRIGHT_DATA_COUNTRIES', cleaned);
        process.env.BRIGHT_DATA_COUNTRIES = cleaned;
        const count = cleaned.split(',').filter(Boolean).length;
        await this.sendMessageWithKeyboard(
          `✅ <b>Proxy countries updated (${count} countries)</b>\n<code>${cleaned}</code>`,
          [
            [{ text: '🔄 Restart', callback_data: 'worker_restart_confirm' }],
            [{ text: '🛡️ Proxy Config', callback_data: 'proxy_config' }]
          ]
        );
        break;
      }

      // ──── BROWSER API CONFIG INPUTS ────
      case 'set_brd_host': {
        if (!text || text.length < 3) {
          await this.sendMessageWithKeyboard('❌ Invalid hostname!', [[{ text: '☁️ Back', callback_data: 'browser_api_config' }]]);
          return;
        }
        this.updateEnvVar('BRD_BROWSER_HOST', text);
        process.env.BRD_BROWSER_HOST = text;
        await this.sendMessageWithKeyboard(
          `✅ <b>Browser API host updated:</b>\n<code>${text}</code>`,
          [
            [{ text: '🔄 Restart', callback_data: 'worker_restart_confirm' }],
            [{ text: '☁️ Browser API', callback_data: 'browser_api_config' }]
          ]
        );
        break;
      }

      case 'set_brd_port': {
        const val = parseInt(text, 10);
        if (isNaN(val) || val < 1 || val > 65535) {
          await this.sendMessageWithKeyboard('❌ Invalid port! (1-65535)', [[{ text: '☁️ Back', callback_data: 'browser_api_config' }]]);
          return;
        }
        this.updateEnvVar('BRD_BROWSER_PORT', String(val));
        process.env.BRD_BROWSER_PORT = String(val);
        await this.sendMessageWithKeyboard(
          `✅ <b>Browser API port updated to ${val}</b>`,
          [
            [{ text: '🔄 Restart', callback_data: 'worker_restart_confirm' }],
            [{ text: '☁️ Browser API', callback_data: 'browser_api_config' }]
          ]
        );
        break;
      }

      case 'set_brd_user': {
        if (!text || text.length < 3) {
          await this.sendMessageWithKeyboard('❌ Invalid username!', [[{ text: '☁️ Back', callback_data: 'browser_api_config' }]]);
          return;
        }
        this.updateEnvVar('BRD_BROWSER_USERNAME', text);
        process.env.BRD_BROWSER_USERNAME = text;
        await this.sendMessageWithKeyboard(
          `✅ <b>Browser API username updated</b>`,
          [
            [{ text: '🔄 Restart', callback_data: 'worker_restart_confirm' }],
            [{ text: '☁️ Browser API', callback_data: 'browser_api_config' }]
          ]
        );
        break;
      }

      case 'set_brd_pass': {
        if (!text || text.length < 3) {
          await this.sendMessageWithKeyboard('❌ Invalid password!', [[{ text: '☁️ Back', callback_data: 'browser_api_config' }]]);
          return;
        }
        this.updateEnvVar('BRD_BROWSER_PASSWORD', text);
        process.env.BRD_BROWSER_PASSWORD = text;
        await this.sendMessageWithKeyboard(
          `✅ <b>Browser API password updated</b>`,
          [
            [{ text: '🔄 Restart', callback_data: 'worker_restart_confirm' }],
            [{ text: '☁️ Browser API', callback_data: 'browser_api_config' }]
          ]
        );
        break;
      }

      case 'set_brd_countries': {
        const cleaned = text.toLowerCase().replace(/\s+/g, '').replace(/,+/g, ',').replace(/^,|,$/g, '');
        if (!cleaned || cleaned.length < 2) {
          await this.sendMessageWithKeyboard('❌ Invalid country codes!', [[{ text: '☁️ Back', callback_data: 'browser_api_config' }]]);
          return;
        }
        this.updateEnvVar('BRD_BROWSER_COUNTRIES', cleaned);
        process.env.BRD_BROWSER_COUNTRIES = cleaned;
        const count = cleaned.split(',').filter(Boolean).length;
        await this.sendMessageWithKeyboard(
          `✅ <b>Browser API countries updated (${count} countries)</b>\n<code>${cleaned}</code>`,
          [
            [{ text: '🔄 Restart', callback_data: 'worker_restart_confirm' }],
            [{ text: '☁️ Browser API', callback_data: 'browser_api_config' }]
          ]
        );
        break;
      }

      // ──── ADD ACCOUNT MULTI-STEP FLOW ────
      case 'add_account_name': {
        if (!text || text.length < 1) {
          await this.sendMessageWithKeyboard('❌ Name is required!', [[{ text: '💳 Back', callback_data: 'proxy_balances' }]]);
          return;
        }
        this.lastAccountData = { name: text };
        this.awaitingInput = { type: 'add_account_sbr_user', accountData: { name: text } };
        await this.sendMessageWithKeyboard(
          `✅ Name: <b>${text}</b>\n\n📝 <b>Step 2/6:</b> Send SBR Browser Username\n<i>Example: brd-customer-hl_xxxxx-zone-scraping_browser1</i>`,
          [[{ text: '❌ Cancel', callback_data: 'proxy_balances' }]]
        );
        break;
      }

      case 'add_account_sbr_user': {
        if (!text || text.length < 5) {
          await this.sendMessageWithKeyboard('❌ Invalid username! (min 5 chars)', [[{ text: '💳 Back', callback_data: 'proxy_balances' }]]);
          return;
        }
        const data = this.lastAccountData || {};
        data.sbrUser = text;
        this.lastAccountData = data;
        this.awaitingInput = { type: 'add_account_sbr_pass', accountData: data };
        await this.sendMessageWithKeyboard(
          `✅ SBR Username set\n\n📝 <b>Step 3/6:</b> Send SBR Browser Password`,
          [[{ text: '❌ Cancel', callback_data: 'proxy_balances' }]]
        );
        break;
      }

      case 'add_account_sbr_pass': {
        if (!text || text.length < 3) {
          await this.sendMessageWithKeyboard('❌ Invalid password! (min 3 chars)', [[{ text: '💳 Back', callback_data: 'proxy_balances' }]]);
          return;
        }
        const data = this.lastAccountData || {};
        data.sbrPass = text;
        this.lastAccountData = data;
        this.awaitingInput = { type: 'add_account_proxy_user', accountData: data };
        await this.sendMessageWithKeyboard(
          `✅ SBR Password set\n\n📝 <b>Step 4/6:</b> Send ISP Proxy Username\n<i>Type /skip or click button to skip</i>`,
          [[{ text: '⏭️ Skip', callback_data: 'add_acc_skip_proxy' }, { text: '❌ Cancel', callback_data: 'proxy_balances' }]]
        );
        break;
      }

      case 'add_account_proxy_user': {
        const data = this.lastAccountData || {};
        const isSkip = text.toLowerCase() === '/skip' || text.toLowerCase() === 'skip';
        if (!isSkip && text.length >= 3) {
          data.proxyUser = text;
        }
        this.lastAccountData = data;
        this.awaitingInput = { type: 'add_account_proxy_pass', accountData: data };
        await this.sendMessageWithKeyboard(
          `${data.proxyUser ? '✅ Proxy Username set' : '⏭️ Proxy Username skipped'}\n\n📝 <b>Step 5/6:</b> Send ISP Proxy Password\n<i>Type /skip or click button to skip</i>`,
          [[{ text: '⏭️ Skip', callback_data: 'add_acc_skip_proxy_pass' }, { text: '❌ Cancel', callback_data: 'proxy_balances' }]]
        );
        break;
      }

      case 'add_account_proxy_pass': {
        const data = this.lastAccountData || {};
        const isSkip = text.toLowerCase() === '/skip' || text.toLowerCase() === 'skip';
        if (!isSkip && text.length >= 3) {
          data.proxyPass = text;
        }
        this.lastAccountData = data;
        this.awaitingInput = { type: 'add_account_api_token', accountData: data };
        await this.sendMessageWithKeyboard(
          `${data.proxyPass ? '✅ Proxy Password set' : '⏭️ Proxy Password skipped'}\n\n📝 <b>Step 6/6:</b> Send API Token (For balance checking)\n<i>Type /skip or click button to skip</i>`,
          [[{ text: '⏭️ Skip', callback_data: 'add_acc_skip_token' }, { text: '❌ Cancel', callback_data: 'proxy_balances' }]]
        );
        break;
      }

      case 'add_account_api_token': {
        const data = this.lastAccountData || {};
        const isSkip = text.toLowerCase() === '/skip' || text.toLowerCase() === 'skip';
        if (!isSkip && text.length >= 3) {
          data.apiToken = text;
        }

        // Save the account
        const result = bdPool.addAccount(data);
        this.lastAccountData = null;
        this.awaitingInput = null;

        if (result.success) {
          await this.sendMessageWithKeyboard(
            `\
✅ <b>Account Added Successfully!</b>
━━━━━━━━━━━━━━━━━━━━

👤 <b>Account Profile:</b>
├ 🆔 ID: <code>#${result.id}</code>
├ 📛 Name: <b>${data.name}</b>
├ 👤 SBR User: <code>${(data.sbrUser || '').slice(0, 30)}...</code>
├ 🛡️ Proxy: ${data.proxyUser ? '<code>CONFIGURED</code>' : '<code>NOT SET</code>'}
└ 🔑 API Token: ${data.apiToken ? '<code>CONFIGURED</code>' : '<code>NOT SET</code>'}

💡 <i>Credentials saved to .env file and active in memory.</i>`,
            this.getBalancesKeyboard()
          );
        } else {
          await this.sendMessageWithKeyboard(
            `❌ <b>Failed:</b> ${result.message}`,
            this.getBalancesKeyboard()
          );
        }
        break;
      }

      // ──── EDIT ACCOUNT INPUT HANDLERS ────
      case 'edit_account_sbr_user': {
        if (!text || text.length < 5) {
          await this.sendMessageWithKeyboard('❌ Invalid username!', [[{ text: '💳 Back', callback_data: 'proxy_balances' }]]);
          return;
        }
        const accId = this.editingAccountId;
        this.editingAccountId = null;
        const result = bdPool.editAccount(accId, { sbrUser: text });
        await this.sendMessageWithKeyboard(
          `${result.success ? '✅' : '❌'} ${result.message}`,
          this.getBalancesKeyboard()
        );
        break;
      }

      case 'edit_account_sbr_pass': {
        if (!text || text.length < 3) {
          await this.sendMessageWithKeyboard('❌ Invalid password!', [[{ text: '💳 Back', callback_data: 'proxy_balances' }]]);
          return;
        }
        const accId = this.editingAccountId;
        this.editingAccountId = null;
        const result = bdPool.editAccount(accId, { sbrPass: text });
        await this.sendMessageWithKeyboard(
          `${result.success ? '✅' : '❌'} ${result.message}`,
          this.getBalancesKeyboard()
        );
        break;
      }

      case 'edit_account_proxy_user': {
        if (!text || text.length < 3) {
          await this.sendMessageWithKeyboard('❌ Invalid username!', [[{ text: '💳 Back', callback_data: 'proxy_balances' }]]);
          return;
        }
        const accId = this.editingAccountId;
        this.editingAccountId = null;
        const result = bdPool.editAccount(accId, { proxyUser: text });
        await this.sendMessageWithKeyboard(
          `${result.success ? '✅' : '❌'} ${result.message}`,
          this.getBalancesKeyboard()
        );
        break;
      }

      case 'edit_account_proxy_pass': {
        if (!text || text.length < 3) {
          await this.sendMessageWithKeyboard('❌ Invalid password!', [[{ text: '💳 Back', callback_data: 'proxy_balances' }]]);
          return;
        }
        const accId = this.editingAccountId;
        this.editingAccountId = null;
        const result = bdPool.editAccount(accId, { proxyPass: text });
        await this.sendMessageWithKeyboard(
          `${result.success ? '✅' : '❌'} ${result.message}`,
          this.getBalancesKeyboard()
        );
        break;
      }

      case 'edit_account_api_token': {
        if (!text || text.length < 3) {
          await this.sendMessageWithKeyboard('❌ Invalid token!', [[{ text: '💳 Back', callback_data: 'proxy_balances' }]]);
          return;
        }
        const accId = this.editingAccountId;
        this.editingAccountId = null;
        const result = bdPool.editAccount(accId, { apiToken: text });
        await this.sendMessageWithKeyboard(
          `${result.success ? '✅' : '❌'} ${result.message}`,
          this.getBalancesKeyboard()
        );
        break;
      }

      case 'edit_account_name': {
        if (!text || text.length < 1) {
          await this.sendMessageWithKeyboard('❌ Invalid name!', [[{ text: '💳 Back', callback_data: 'proxy_balances' }]]);
          return;
        }
        const accId = this.editingAccountId;
        this.editingAccountId = null;
        const result = bdPool.editAccount(accId, { name: text });
        await this.sendMessageWithKeyboard(
          `${result.success ? '✅' : '❌'} ${result.message}`,
          this.getBalancesKeyboard()
        );
        break;
      }
    }
  }

  // ════════════════════════════════════════════════
  //  ENV FILE HELPER
  // ════════════════════════════════════════════════

  updateEnvVar(key, value) {
    try {
      if (!fs.existsSync(ENV_FILE)) return;
      let content = fs.readFileSync(ENV_FILE, 'utf8');
      const regex = new RegExp(`^${key}=.*$`, 'm');
      if (regex.test(content)) {
        content = content.replace(regex, `${key}=${value}`);
      } else {
        content += `\n${key}=${value}\n`;
      }
      fs.writeFileSync(ENV_FILE, content, 'utf8');
      process.env[key] = String(value);
    } catch (e) {
      console.error(`[TG Bot] Failed to update env ${key}:`, e.message);
    }
  }

  // ════════════════════════════════════════════════
  //  POLLING LOOP
  // ════════════════════════════════════════════════

  async startPolling() {
    if (!this.token || !this.chatId) {
      console.log('[TG Bot] Token or ChatID not configured, skipping bot start.');
      return;
    }

    this.isRunning = true;
    console.log('[TG Bot] 🤖 Telegram bot started with enhanced UI.');

    // Clear old updates
    try {
      const initial = await this.fetchUpdates(-1);
      if (initial.length > 0) {
        this.lastUpdateId = initial[initial.length - 1].update_id;
      }
    } catch (_) {}

    while (this.isRunning) {
      try {
        const updates = await this.fetchUpdates(this.lastUpdateId + 1);

        for (const update of updates) {
          this.lastUpdateId = update.update_id;

          // Handle callback queries (inline keyboard clicks)
          if (update.callback_query) {
            await this.handleCallback(update.callback_query);
            continue;
          }

          // Handle text messages
          if (update.message && update.message.text) {
            const msgChatId = String(update.message.chat.id);
            if (msgChatId !== String(this.chatId)) continue;
            await this.handleTextMessage(update.message);
          }
        }
      } catch (e) {
        console.error('[TG Bot] Polling error:', e.message);
      }

      await new Promise(r => setTimeout(r, 1500));
    }
  }

  async fetchUpdates(offset) {
    return new Promise((resolve) => {
      if (!this.token) return resolve([]);
      const req = https.get(
        `https://api.telegram.org/bot${this.token}/getUpdates?timeout=5&offset=${offset}&allowed_updates=["message","callback_query"]`,
        { timeout: 10000 },
        (res) => {
          let data = '';
          res.on('data', chunk => data += chunk);
          res.on('end', () => {
            try {
              const parsed = JSON.parse(data);
              resolve(parsed && parsed.ok && Array.isArray(parsed.result) ? parsed.result : []);
            } catch (_) {
              resolve([]);
            }
          });
        }
      );
      req.on('error', () => resolve([]));
      req.on('timeout', () => { req.destroy(); resolve([]); });
    });
  }

  stop() {
    this.isRunning = false;
  }

  // ════════════════════════════════════════════════
  //  NOTIFICATION SENDERS (for worker.js integration)
  // ════════════════════════════════════════════════

  sendStartupNotification(config = {}) {
    const countriesPreview = (config.countries || []).slice(0, 6)
      .map(c => `${getCountryFlag(c)} ${c}`).join('  ');
    const moreCount = (config.countries || []).length > 6
      ? ` +${(config.countries || []).length - 6} more` : '';

    const rawMode = (config.browserMode || process.env.BROWSER_MODE || 'scraping_browser').toLowerCase();
    const modeBadge = rawMode === 'dual'
      ? '⚡ Dual Hybrid (Cloud + Local)'
      : (rawMode === 'local' ? '🖥️ Local Proxy' : '☁️ Cloud API');

    this.sendMessageWithKeyboard(
`🚀 <b>AutoClicker Engine Started</b>
━━━━━━━━━━━━━━━━━━━━

⚙️ <b>Launch Configuration:</b>
├ 📂 Links Source: <code>links.txt</code> (<b>${this.readLinks().length}</b> active)
├ ⚡ Slot Concurrency: <code>${config.concurrency || 1}x slots</code>
├ 🌐 Engine Mode: <code>${modeBadge}</code>
├ 🌍 Geo Pool: ${countriesPreview}${moreCount}
└ ⏳ Cycle Interval: <code>${config.minDelay || 60}s — ${config.maxDelay || 180}s</code>

🕐 <i>Session started: ${new Date().toLocaleString()}</i>`,
      this.getMainMenuKeyboard()
    ).catch(() => {});
  }

  sendClickSuccess(data) {
    const {
      attempt, link, destination, durationMs,
      proxyInfo, cycle, linkIndex, totalLinks, nextDelaySec, slotId
    } = data;

    const s = this.stats;
    const durationSec = (durationMs / 1000).toFixed(1);
    const countryDisplay = getCountryDisplay(proxyInfo.countryCode || proxyInfo.country);
    const ip = proxyInfo.ip && proxyInfo.ip !== 'Pending...' ? proxyInfo.ip : 'Auto';
    const rate = s && s.totalAttempts > 0
      ? ((s.successes / s.totalAttempts) * 100).toFixed(1) : '100.0';
    const slotTag = slotId ? ` <i>[Slot #${slotId}]</i>` : '';
    const modeInfo = getExecutionModeDisplay(data, proxyInfo);
    const accountLine = modeInfo.account ? `\n├ 👤 Account: <b>${modeInfo.account}</b>` : '';
    const device = proxyInfo.device || proxyInfo.deviceLabel || data.device;
    const deviceLine = device ? `\n├ 📱 Device: <b>${device}</b>` : '';
    const bwKb = proxyInfo.bandwidthKB ?? proxyInfo.dataUsedKb;
    const bwLine = (bwKb !== undefined && bwKb !== null) ? `\n├ 📦 Bandwidth: <code>${bwKb} KB</code>` : '';

    this.sendMessageWithKeyboard(
`✅ <b>Click #${attempt} Succeeded</b>${slotTag}
━━━━━━━━━━━━━━━━━━━━

🔗 <b>Target:</b> <code>${link}</code>
➡️ <b>Destination:</b> <i>${destination}</i>

📊 <b>Session Details:</b>
├ 🌍 Geo: ${countryDisplay}
├ ⚙️ Mode: <b>${modeInfo.modeText}</b>${accountLine}${deviceLine}
├ 🌐 Exit IP: <code>${ip}</code>
├ ⏱️ Duration: <code>${durationSec}s</code>${bwLine}
├ 🔄 Cycle: <code>#${cycle}</code> [${linkIndex}/${totalLinks}]
├ 📈 Total Rate: <b>${s ? s.successes : 0}/${s ? s.totalAttempts : 0}</b> (<code>${rate}%</code>)
└ ⏳ Next Delay: <code>${nextDelaySec}s</code>`,
      [
        [
          { text: '⏩ Skip Wait', callback_data: 'worker_skip' },
          { text: '📊 Stats', callback_data: 'dashboard' }
        ],
        [{ text: '🏠 Menu', callback_data: 'main_menu' }]
      ]
    ).catch(() => {});
  }

  sendClickFailure(data) {
    const {
      attempt, link, error, durationMs,
      proxyInfo, cycle, linkIndex, totalLinks, nextDelaySec, slotId
    } = data;

    const s = this.stats;
    const durationSec = (durationMs / 1000).toFixed(1);
    const countryDisplay = getCountryDisplay(proxyInfo.countryCode || proxyInfo.country);
    const cleanError = (error || 'Unknown error').replace(/</g, '&lt;').replace(/>/g, '&gt;').substring(0, 150);
    const rate = s && s.totalAttempts > 0
      ? ((s.successes / s.totalAttempts) * 100).toFixed(1) : '0.0';
    const slotTag = slotId ? ` <i>[Slot #${slotId}]</i>` : '';
    const modeInfo = getExecutionModeDisplay(data, proxyInfo);
    const accountLine = modeInfo.account ? `\n├ 👤 Account: <b>${modeInfo.account}</b>` : '';
    const failDevice = proxyInfo.device || proxyInfo.deviceLabel || data.device;
    const failDeviceLine = failDevice ? `\n├ 📱 Device: <b>${failDevice}</b>` : '';
    const bwKb = proxyInfo.bandwidthKB ?? proxyInfo.dataUsedKb;
    const bwLine = (bwKb !== undefined && bwKb !== null) ? `\n├ 📦 Bandwidth: <code>${bwKb} KB</code>` : '';

    this.sendMessageWithKeyboard(
`❌ <b>Click #${attempt} Failed</b>${slotTag}
━━━━━━━━━━━━━━━━━━━━

🔗 <b>Target:</b> <code>${link}</code>
⚠️ <b>Error:</b> <code>${cleanError}</code>

📊 <b>Session Details:</b>
├ 🌍 Geo: ${countryDisplay}
├ ⚙️ Mode: <b>${modeInfo.modeText}</b>${accountLine}${failDeviceLine}
├ ⏱️ Duration: <code>${durationSec}s</code>${bwLine}
├ 🔄 Cycle: <code>#${cycle}</code> [${linkIndex}/${totalLinks}]
├ 📈 Total Rate: <b>${rate}%</b>
├ 🧹 Recovery: <code>Active</code>
└ ⏳ Next Delay: <code>${nextDelaySec}s</code>`,
      [
        [
          { text: '⏩ Skip Wait', callback_data: 'worker_skip' },
          { text: '📊 Stats', callback_data: 'dashboard' }
        ],
        [{ text: '🏠 Menu', callback_data: 'main_menu' }]
      ]
    ).catch(() => {});
  }

  sendStatsSummary() {
    this.sendMessageWithKeyboard(this.getDashboardText(), [
      [{ text: '🔄 Refresh', callback_data: 'dashboard' }],
      [{ text: '🏠 Menu', callback_data: 'main_menu' }]
    ]).catch(() => {});
  }

  sendShutdownNotification(signal) {
    const s = this.stats;
    const uptime = s ? formatDuration(Date.now() - s.startTime) : 'N/A';
    const rate = s && s.totalAttempts > 0
      ? ((s.successes / s.totalAttempts) * 100).toFixed(1) : '0.0';

    this.sendMessage(
`🛑 <b>AutoClicker Engine Stopped</b>
━━━━━━━━━━━━━━━━━━━━

📡 <b>Termination Report:</b>
├ 🛑 Signal: <code>${signal}</code>
├ ⏰ Uptime: <code>${uptime}</code>
├ 🎯 Total Clicks: <code>${s ? formatNumber(s.totalAttempts) : 0}</code>
├ ✅ Success: <code>${s ? formatNumber(s.successes) : 0}</code>
├ ❌ Failed: <code>${s ? formatNumber(s.failures) : 0}</code>
└ 📈 Final Success Rate: <code>${rate}%</code>

🕐 <i>Session stopped: ${new Date().toLocaleString()}</i>`
    ).catch(() => {});
  }
}

// ═══════════════════════════════════════════════════
// MODULE EXPORT
// ═══════════════════════════════════════════════════

module.exports = { TelegramBot };
