'use strict';

// src/services/imageUtils.js
// Image quality calibration and compression estimation utilities.
// Used by upload.js (backend) — mirrors the same functions in manager/client portals (frontend).
// Keep calibration math in sync if you update either side.
// UNCHANGED from original — no v2 modifications needed.

/**
 * Maps JPEG quality (0–100) to maximum output resolution (pixels on the longest side).
 *
 * Calibration anchor points:
 *   quality ≤ 82  → 1920 px  (STANDARD preset)
 *   quality = 92  → 2500 px  (HIGH preset)
 *   quality = 100 → 4000 px  (PREMIUM preset)
 *
 * Linear interpolation between upper anchor pairs.
 * Below 82 resolution stays at 1920px — lower quality = smaller file, not less resolution.
 */
function qualityToMaxResolution(quality) {
    const q = Math.max(0, Math.min(100, parseInt(quality, 10)));
    if (q >= 92) return Math.round(2500 + ((q - 92) / 8) * 1500);  // 2500 → 4000
    if (q >= 82) return Math.round(1920 + ((q - 82) / 10) * 580);  // 1920 → 2500
    return 1920;
}

/**
 * Estimates output file size in megabytes.
 * Formula: output = input × (quality/100)^0.7
 *
 * @param {number} inputSizeMb   Original file size in MB
 * @param {number} quality       JPEG quality 0–100
 * @returns {number}             Estimated output size in MB
 */
function estimateOutputSize(inputSizeMb, quality) {
    const q = Math.max(1, Math.min(100, parseInt(quality, 10)));
    return Math.max(0.1, inputSizeMb * Math.pow(q / 100, 0.7));
}

/**
 * Returns the label and description for a given quality value.
 * Used for display in manager portal upload UI.
 */
function qualityLabel(quality) {
    const q = parseInt(quality, 10);
    if (q >= 100) return { label: 'Premium', description: 'Full resolution, no compression' };
    if (q >= 90) return { label: 'High', description: 'High quality, minimal compression' };
    if (q >= 80) return { label: 'Standard', description: 'Good quality, balanced file size' };
    return { label: 'Economy', description: 'Smaller files, reduced quality' };
}

module.exports = { qualityToMaxResolution, estimateOutputSize, qualityLabel };
