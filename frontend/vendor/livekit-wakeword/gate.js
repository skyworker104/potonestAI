// Copyright 2026 LiveKit, Inc.
// SPDX-License-Identifier: Apache-2.0
/**
 * Turns scores into detections: a model fires when its score reaches `threshold`, at most once
 * per `debounce` seconds. The same rule as the Python and Swift listeners.
 */
export class DetectionGate {
    threshold;
    debounce;
    last = new Map();
    constructor(threshold = 0.5, debounce = 2.0) {
        this.threshold = threshold;
        this.debounce = debounce;
    }
    /** The first model in `scores` that fires at time `now` (ms), if any. */
    check(scores, now) {
        for (const [name, score] of Object.entries(scores)) {
            const last = this.last.get(name);
            if (score >= this.threshold && (last === undefined || now - last >= this.debounce * 1000)) {
                this.last.set(name, now);
                return { name, confidence: score, timestamp: now };
            }
        }
        return null;
    }
    reset() {
        this.last.clear();
    }
}
