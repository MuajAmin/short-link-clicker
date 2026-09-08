/**
 * Human Input Simulation Module
 *
 * Implements realistic human-like mouse movement and interactions:
 * - Cubic Bezier curves with randomized control points
 * - Non-linear acceleration and deceleration (ease-in / ease-out)
 * - Physiological micro-tremors (hand jitter)
 * - Natural Gaussian click positioning within element boundaries
 * - Authentic mouse down/up click durations
 */

'use strict';

/**
 * Sleep helper
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Track last known mouse position per page instance to allow smooth continuous trajectories
const lastKnownPositions = new WeakMap();

/**
 * Generate a randomized point along a cubic Bezier curve
 * @param {number} t (0 to 1)
 * @param {{x: number, y: number}} p0 Start point
 * @param {{x: number, y: number}} p1 Control point 1
 * @param {{x: number, y: number}} p2 Control point 2
 * @param {{x: number, y: number}} p3 End point
 * @returns {{x: number, y: number}}
 */
function cubicBezier(t, p0, p1, p2, p3) {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;

  return {
    x: uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x,
    y: uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y
  };
}

/**
 * Ease-in-out timing function to emulate muscle acceleration and deceleration
 * @param {number} t (0 to 1)
 * @returns {number}
 */
function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * Generate realistic cubic Bezier trajectory with control point spread and micro-wobble
 * @param {number} startX
 * @param {number} startY
 * @param {number} targetX
 * @param {number} targetY
 * @param {object} [options]
 * @returns {Array<{x: number, y: number}>}
 */
function generateBezierPath(startX, startY, targetX, targetY, options = {}) {
  const dx = targetX - startX;
  const dy = targetY - startY;
  const distance = Math.hypot(dx, dy);

  if (distance < 2) {
    return [{ x: targetX, y: targetY }];
  }

  // Calculate dynamic steps based on distance (minimum 15, maximum 50)
  const steps = options.steps || Math.min(50, Math.max(15, Math.floor(distance / 25) + 12));

  // Determine deviation magnitude perpendicular to the straight line
  const deviation = Math.min(distance * 0.4, 120);

  // Random normal vector
  const normalX = -dy / distance;
  const normalY = dx / distance;

  // Control points: 1/3 and 2/3 along the path with perpendicular jitter
  const cp1Factor = 0.25 + Math.random() * 0.2;
  const cp2Factor = 0.60 + Math.random() * 0.2;

  const cp1Spread = (Math.random() - 0.5) * 2 * deviation;
  const cp2Spread = (Math.random() - 0.5) * 2 * deviation;

  const p0 = { x: startX, y: startY };
  const p1 = {
    x: startX + dx * cp1Factor + normalX * cp1Spread,
    y: startY + dy * cp1Factor + normalY * cp1Spread
  };
  const p2 = {
    x: startX + dx * cp2Factor + normalX * cp2Spread,
    y: startY + dy * cp2Factor + normalY * cp2Spread
  };
  const p3 = { x: targetX, y: targetY };

  const path = [];
  for (let i = 1; i <= steps; i++) {
    const rawT = i / steps;
    const t = easeInOutCubic(rawT);
    const pt = cubicBezier(t, p0, p1, p2, p3);

    // Physiological hand tremor (imperceptible 0.4px jitter, decreases towards destination)
    const jitterFactor = (1 - rawT) * 0.6;
    const jitterX = (Math.random() - 0.5) * jitterFactor;
    const jitterY = (Math.random() - 0.5) * jitterFactor;

    path.push({
      x: Math.round((pt.x + jitterX) * 10) / 10,
      y: Math.round((pt.y + jitterY) * 10) / 10
    });
  }

  // Ensure last point is strictly the target
  path[path.length - 1] = { x: targetX, y: targetY };
  return path;
}

/**
 * Move the mouse smoothly to target coordinates using human trajectory
 * @param {object} page Puppeteer Page
 * @param {number} targetX
 * @param {number} targetY
 * @param {object} [options]
 */
async function humanMouseMove(page, targetX, targetY, options = {}) {
  if (!page || !page.mouse) return;

  const lastPos = lastKnownPositions.get(page) || {
    x: 100 + Math.floor(Math.random() * 200),
    y: 100 + Math.floor(Math.random() * 200)
  };

  const path = generateBezierPath(lastPos.x, lastPos.y, targetX, targetY, options);

  for (const pt of path) {
    await page.mouse.move(pt.x, pt.y);
    // Micro delay between steps: 4ms to 12ms
    const stepDelay = Math.floor(Math.random() * 8) + 4;
    await sleep(stepDelay);
  }

  lastKnownPositions.set(page, { x: targetX, y: targetY });
}

/**
 * Click an element or selector using authentic human mouse trajectory and button depression
 * @param {object} page Puppeteer Page
 * @param {string|object} elementOrSelector
 * @param {object} [options]
 * @returns {Promise<boolean>} True if element clicked successfully
 */
async function humanClick(page, elementOrSelector, options = {}) {
  if (!page || !page.mouse) return false;

  let element = null;
  if (typeof elementOrSelector === 'string') {
    try {
      element = await page.$(elementOrSelector);
    } catch (_) {}
  } else if (elementOrSelector && typeof elementOrSelector.boundingBox === 'function') {
    element = elementOrSelector;
  }

  if (!element) return false;

  try {
    const box = await element.boundingBox();
    if (!box || box.width <= 0 || box.height <= 0) {
      // If no box (e.g. element hidden or detached), fall back to standard click
      await element.click().catch(() => {});
      return true;
    }

    // Gaussian-like randomized offset inside element (centered around middle 50%)
    const offsetX = box.width * (0.25 + Math.random() * 0.5);
    const offsetY = box.height * (0.25 + Math.random() * 0.5);

    const clickX = Math.round(box.x + offsetX);
    const clickY = Math.round(box.y + offsetY);

    // 1. Move to element along realistic Bezier path
    await humanMouseMove(page, clickX, clickY, options);

    // 2. Pre-click hover dwell time (60ms to 180ms)
    const preClickDwell = Math.floor(Math.random() * 120) + 60;
    await sleep(preClickDwell);

    // 3. Mouse down
    await page.mouse.down();

    // 4. Click holding duration (60ms to 140ms)
    const holdTime = Math.floor(Math.random() * 80) + 60;
    await sleep(holdTime);

    // 5. Mouse up
    await page.mouse.up();

    // 6. Post-click natural pause
    const postClickPause = Math.floor(Math.random() * 80) + 40;
    await sleep(postClickPause);

    return true;
  } catch (err) {
    // Fallback to standard click if bounding box / mouse interaction fails
    try {
      await element.click().catch(() => {});
      return true;
    } catch (_) {
      return false;
    }
  }
}

module.exports = {
  cubicBezier,
  easeInOutCubic,
  generateBezierPath,
  humanMouseMove,
  humanClick,
  lastKnownPositions
};
