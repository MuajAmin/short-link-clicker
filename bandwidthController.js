/**
 * Bandwidth Controller & Traffic Shaper Module
 *
 * Tracks network bandwidth utilization across all worker slots using a sliding
 * window moving average. Dynamically throttles slot launches and navigations
 * if network throughput exceeds a configurable ceiling, smoothing out traffic spikes.
 */

'use strict';

class BandwidthController {
  /**
   * @param {object} [options]
   * @param {number} [options.maxBytesPerMinute] - Maximum allowed throughput before backoff (default: 8 MB/min)
   * @param {number} [options.windowMs=60000] - Sliding window duration in ms
   */
  constructor(options = {}) {
    // Default 8MB per minute ceiling (configurable via MAX_BYTES_PER_MIN env)
    this.maxBytesPerMinute = options.maxBytesPerMinute || 8 * 1024 * 1024;
    this.windowMs = options.windowMs || 60000;
    this.transfers = []; // Array of { timestamp: number, bytes: number }
  }

  /**
   * Record a chunk of network data transferred
   * @param {number} bytes - Number of bytes transferred
   */
  recordTransfer(bytes) {
    if (!bytes || bytes <= 0) return;
    const now = Date.now();
    this.transfers.push({ timestamp: now, bytes });
    this._prune(now);
  }

  /**
   * Remove expired data points outside the sliding window
   * @private
   */
  _prune(now = Date.now()) {
    const cutoff = now - this.windowMs;
    while (this.transfers.length > 0 && this.transfers[0].timestamp < cutoff) {
      this.transfers.shift();
    }
  }

  /**
   * Calculate total bytes transferred in the current sliding window
   * @returns {number}
   */
  getCurrentRateBytesPerMin() {
    this._prune();
    return this.transfers.reduce((sum, item) => sum + item.bytes, 0);
  }

  /**
   * Calculate moving average throughput in KB/s
   * @returns {number}
   */
  getThroughputKBps() {
    const bytesInWindow = this.getCurrentRateBytesPerMin();
    return parseFloat((bytesInWindow / 1024 / (this.windowMs / 1000)).toFixed(1));
  }

  /**
   * Checks if bandwidth ceiling is exceeded and applies adaptive exponential backoff with jitter
   * @param {function} [log=console.log]
   * @returns {Promise<number>} Returns milliseconds delayed (0 if no throttling)
   */
  async throttleIfNeeded(log = console.log) {
    this._prune();
    const currentUsage = this.getCurrentRateBytesPerMin();
    if (currentUsage > this.maxBytesPerMinute) {
      const excessRatio = (currentUsage - this.maxBytesPerMinute) / this.maxBytesPerMinute;
      // Exponential scale up to max 15 seconds
      const baseBackoff = Math.min(15000, Math.floor(excessRatio * 10000) + 2000);
      // ±20% stochastic jitter
      const jitteredBackoff = Math.floor(baseBackoff * (0.8 + Math.random() * 0.4));
      
      const usageMB = (currentUsage / (1024 * 1024)).toFixed(2);
      const limitMB = (this.maxBytesPerMinute / (1024 * 1024)).toFixed(2);
      log(`[TrafficShaper] ⚠️ Bandwidth ceiling exceeded (${usageMB} MB/min > ${limitMB} MB/min). Throttling execution for ${(jitteredBackoff / 1000).toFixed(1)}s...`);
      
      await new Promise(resolve => setTimeout(resolve, jitteredBackoff));
      return jitteredBackoff;
    }
    return 0;
  }
}

const bandwidthController = new BandwidthController({
  maxBytesPerMinute: parseInt(process.env.MAX_BYTES_PER_MIN || String(8 * 1024 * 1024), 10)
});

module.exports = {
  BandwidthController,
  bandwidthController
};
