// Copyright 2026 LiveKit, Inc.
// SPDX-License-Identifier: Apache-2.0
import { MODEL_RATE, Resampler } from './resample.js';
export const FRAME_SAMPLES = 1280; // 80 ms at 16 kHz
const WARMUP_FRAMES = 25; // 2 s of silence: the state every stream starts from
/** One model's state: inputs `chunk` (1, 1280) + state tensors, outputs `score` + `<state>_out`. */
class Stream {
    session;
    ort;
    stateNames;
    state = {};
    warm = {};
    pending = new Float32Array(FRAME_SAMPLES);
    filled = 0;
    constructor(session, ort, stateNames) {
        this.session = session;
        this.ort = ort;
        this.stateNames = stateNames;
    }
    static async open(ort, session) {
        const state = {};
        for (const input of session.inputMetadata) {
            if (input.name === 'chunk')
                continue;
            const shape = input.isTensor ? input.shape : [];
            if (!input.isTensor || !shape.every((d) => typeof d === 'number' && d > 0)) {
                throw new Error(`state input '${input.name}' needs a fixed shape`);
            }
            const dims = shape;
            const size = dims.reduce((a, b) => a * b, 1);
            state[input.name] =
                input.type === 'int64'
                    ? new ort.Tensor('int64', new BigInt64Array(size), dims)
                    : new ort.Tensor('float32', new Float32Array(size), dims);
        }
        const names = session.outputNames.filter((n) => n !== 'score');
        const s = new Stream(session, ort, names);
        s.state = state;
        const silence = new Float32Array(FRAME_SAMPLES);
        for (let i = 0; i < WARMUP_FRAMES; i++)
            await s.step(silence);
        s.warm = s.state;
        return s;
    }
    async step(chunk) {
        const out = await this.session.run({
            chunk: new this.ort.Tensor('float32', chunk, [1, FRAME_SAMPLES]),
            ...this.state,
        });
        const next = {};
        for (const name of this.stateNames)
            next[name.replace(/_out$/, '')] = out[name];
        this.state = next;
        return Number(out.score.data[0]);
    }
    reset() {
        this.state = this.warm;
        this.filled = 0;
    }
    /** The highest score among the 80 ms steps `audio` completes (0 if none). */
    async feed(audio) {
        let best = 0;
        let pos = 0;
        while (pos < audio.length) {
            const n = Math.min(FRAME_SAMPLES - this.filled, audio.length - pos);
            this.pending.set(audio.subarray(pos, pos + n), this.filled);
            this.filled += n;
            pos += n;
            if (this.filled === FRAME_SAMPLES) {
                const chunk = this.pending;
                this.pending = new Float32Array(FRAME_SAMPLES);
                this.filled = 0;
                best = Math.max(best, await this.step(chunk));
            }
        }
        return best;
    }
}
/**
 * Wake word models (`.onnx` from `livekit-wakeword train`), streamed over mono audio. This is the
 * runtime-agnostic core: `@livekit/wakeword` binds it to onnxruntime-web in browsers and
 * onnxruntime-node in Node; `@livekit/wakeword/core` takes any ONNX Runtime JS package.
 *
 * Calls run in order: `predict()`, `reset()`, `loadModel()` and `unloadModel()` are queued, so
 * overlapping calls never interleave.
 */
export class WakeWordModel {
    ort;
    options;
    sampleRate;
    resampler;
    models = new Map();
    queue = Promise.resolve();
    constructor(ort, options = {}) {
        this.ort = ort;
        this.options = options;
        this.sampleRate = options.sampleRate ?? MODEL_RATE;
        this.resampler = this.sampleRate === MODEL_RATE ? null : new Resampler(this.sampleRate);
    }
    /** Runs `fn` after every call queued before it. */
    enqueue(fn) {
        const run = this.queue.then(fn);
        this.queue = run.catch(() => { });
        return run;
    }
    /** Adds a model, named after the file unless `name` is given (required for bytes). */
    loadModel(source, name) {
        return this.enqueue(async () => {
            const modelName = name ?? nameOf(source);
            const src = source instanceof URL ? source.href : source;
            const label = typeof src === 'string' ? src : `'${modelName}'`;
            if (typeof src === 'string' && /\.tflite(\?|#|$)/i.test(src)) {
                throw new Error(`${src} is a micro model (int8 TFLite for ESP32 / TensorFlow Lite Micro); load the standard .onnx model here`);
            }
            let session;
            try {
                session = await this.ort.InferenceSession.create(src instanceof ArrayBuffer ? new Uint8Array(src) : src, this.options.sessionOptions);
            }
            catch (e) {
                throw new Error(`could not load ${label} (is it an .onnx model?): ${e.message ?? e}`, {
                    cause: e,
                });
            }
            if (!session.inputNames.includes('chunk')) {
                await session.release();
                throw new Error(`${label} is not a streaming wake word model; v1 classifier models are no longer supported, retrain with \`livekit-wakeword train\``);
            }
            const stream = await Stream.open(this.ort, session);
            await this.models.get(modelName)?.session.release();
            this.models.set(modelName, stream);
        });
    }
    /** Removes a model; resolves to whether it was loaded. */
    unloadModel(name) {
        return this.enqueue(async () => {
            const stream = this.models.get(name);
            if (!stream)
                return false;
            this.models.delete(name);
            await stream.session.release();
            return true;
        });
    }
    get modelNames() {
        return [...this.models.keys()];
    }
    /** Forgets all audio heard so far (e.g. after a detection). */
    reset() {
        return this.enqueue(() => {
            this.resampler?.reset();
            for (const m of this.models.values())
                m.reset();
        });
    }
    /**
     * Feeds the next audio (mono at `sampleRate`, any length). Resolves to each model's highest
     * score among the 80 ms steps this call completed (0 if none).
     */
    predict(audio) {
        const x = asFloat(audio);
        return this.enqueue(() => this.feed(this.resampler ? this.resampler.process(x) : x));
    }
    /** Each model's highest score over a whole clip, starting fresh. */
    predictClip(audio) {
        const x = asFloat(audio);
        return this.enqueue(() => {
            this.resampler?.reset();
            for (const m of this.models.values())
                m.reset();
            return this.feed(this.resampler ? this.resampler.process(x) : x);
        });
    }
    /**
     * Feeds 16 kHz audio, bypassing `sampleRate` (for listeners that resample themselves).
     * @internal
     */
    predict16k(audio) {
        return this.enqueue(() => this.feed(audio));
    }
    async feed(audio) {
        const scores = {};
        for (const [name, m] of this.models)
            scores[name] = await m.feed(audio);
        return scores;
    }
    /** Releases every model's ONNX Runtime session. */
    release() {
        return this.enqueue(async () => {
            for (const m of this.models.values())
                await m.session.release();
            this.models.clear();
        });
    }
}
/** Mono int16 or float PCM -> float32 in [-1, 1]. */
function asFloat(audio) {
    if (audio instanceof Float32Array)
        return audio;
    if (audio instanceof Int16Array) {
        const out = new Float32Array(audio.length);
        for (let i = 0; i < audio.length; i++)
            out[i] = audio[i] / 32768;
        return out;
    }
    throw new TypeError('expected int16 or float32 PCM (Int16Array or Float32Array)');
}
/** `hey_livekit` from `models/hey_livekit.onnx` or `https://x/hey_livekit.onnx?v=2`. */
function nameOf(source) {
    if (typeof source !== 'string' && !(source instanceof URL)) {
        throw new TypeError('pass a model name when loading a model from bytes');
    }
    const path = source instanceof URL ? source.pathname : source.split(/[?#]/)[0];
    const file = path.split(/[/\\]/).pop() ?? '';
    return decodeURIComponent(file).replace(/\.onnx$/i, '') || 'model';
}
