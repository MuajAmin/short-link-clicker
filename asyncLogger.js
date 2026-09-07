/**
 * Asynchronous Buffered Logger
 *
 * Replaces synchronous `fs.appendFileSync` calls with a non-blocking in-memory
 * buffer queue flushed periodically or upon reaching a threshold.
 * Prevents event-loop thread blocking, reducing I/O jitter on network requests.
 */

'use strict';

const fs = require('fs');

class AsyncBufferedLogger {
  /**
   * @param {string} filePath - Path to destination log file
   * @param {object} [options]
   * @param {number} [options.flushIntervalMs=2500] - Flush interval in ms
   * @param {number} [options.maxBufferSize=20] - Flush when buffer reaches this count
   */
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.flushIntervalMs = options.flushIntervalMs || 2500;
    this.maxBufferSize = options.maxBufferSize || 20;
    this.buffer = [];
    this.isFlushing = false;

    // Periodic flush timer (unref so process can exit cleanly)
    this.timer = setInterval(() => this.flush(), this.flushIntervalMs);
    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  /**
   * Enqueue a log entry (object or string)
   * @param {object|string} entry
   */
  log(entry) {
    const line = (typeof entry === 'string' ? entry : JSON.stringify(entry)) + '\n';
    this.buffer.push(line);
    if (this.buffer.length >= this.maxBufferSize) {
      this.flush();
    }
  }

  /**
   * Flush in-memory buffer asynchronously to disk
   */
  flush() {
    if (this.buffer.length === 0 || this.isFlushing) return;
    this.isFlushing = true;

    const chunk = this.buffer.join('');
    this.buffer = [];

    fs.appendFile(this.filePath, chunk, 'utf8', (err) => {
      this.isFlushing = false;
      if (err) {
        console.error(`[AsyncLogger] Error writing to ${this.filePath}:`, err.message);
      }
      // If new entries were enqueued while writing, flush again
      if (this.buffer.length >= this.maxBufferSize) {
        this.flush();
      }
    });
  }

  /**
   * Synchronous flush for process termination
   */
  flushSync() {
    if (this.timer) {
      clearInterval(this.timer);
    }
    if (this.buffer.length > 0) {
      try {
        fs.appendFileSync(this.filePath, this.buffer.join(''), 'utf8');
        this.buffer = [];
      } catch (err) {
        console.error(`[AsyncLogger] Sync flush error:`, err.message);
      }
    }
  }
}

module.exports = AsyncBufferedLogger;
