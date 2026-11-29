// Copyright 2026 LiveKit, Inc.
// SPDX-License-Identifier: Apache-2.0
import * as ort from 'onnxruntime-web/wasm';
import { WakeWordModel as Core } from './model.js';
export { DetectionGate } from './gate.js';
export { WakeWordListener } from './listener.js';
export { MODEL_RATE, Resampler } from './resample.js';
/**
 * onnxruntime-web's settings, such as `env.wasm.wasmPaths` (where its `.wasm` files are served
 * from) and `env.wasm.numThreads`.
 */
export const env = ort.env;
/**
 * Wake word models on onnxruntime-web (WebAssembly):
 *
 *     const model = await WakeWordModel.create(['/models/hey_livekit.onnx']);
 *     const scores = await model.predict(frame); // { hey_livekit: 0.97 }
 */
export class WakeWordModel extends Core {
    constructor(options = {}) {
        super(ort, {
            ...options,
            sessionOptions: { executionProviders: ['wasm'], ...options.sessionOptions },
        });
    }
    /** A model with `models` (URLs or bytes) loaded. */
    static async create(models = [], options = {}) {
        const model = new WakeWordModel(options);
        for (const source of models)
            await model.loadModel(source);
        return model;
    }
}
