/* 웨이크워드 PoC 측정 — wakeword-poc.html 전용.
   LiveKit WakeWord(브라우저, onnxruntime-web WASM)로 마이크를 80ms 단위로 감시하고
   감지율·시간당 감지(오탐)·추론 시간·Web Speech 공존 여부를 잰다. */
import { WakeWordListener, WakeWordModel, env } from "./vendor/livekit-wakeword/web.js";

const ORT_VERSION = "1.31.1"; // wakeword-poc.html의 import map과 같아야 한다
env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
env.wasm.numThreads = 1; // 멀티스레드는 COOP/COEP 헤더가 필요 — 한 스레드로 충분

const STEP_MS = 80;
const $ = (id) => document.getElementById(id);

let listener = null;
let wakeLock = null;
let running = false;
let m = freshStats();

function freshStats() {
  return { start: 0, attempts: 0, detections: [], inferMs: [], peak: 0, longTasks: 0, micPeak: 0 };
}

/* ---------- 모델 목록 ---------- */
async function loadModels() {
  const sel = $("model");
  try {
    const r = await fetch("/api/wakeword/models");
    const { models } = await r.json();
    sel.innerHTML = "";
    if (!models.length) {
      sel.innerHTML = '<option value="">모델 없음 — scripts/fetch-wakeword-model.sh 실행</option>';
      $("start").disabled = true;
      return;
    }
    for (const mo of models) {
      const o = document.createElement("option");
      o.value = mo.name;
      o.textContent = `${mo.name} (${(mo.bytes / 1e6).toFixed(1)}MB)`;
      sel.appendChild(o);
    }
    // 학습한 "헤이 포토"가 있으면 그것부터
    const own = models.find((x) => x.name.includes("포토") || x.name.includes("photo"));
    if (own) sel.value = own.name;
  } catch (e) {
    sel.innerHTML = '<option value="">목록을 못 불러옴</option>';
    setStatus(`모델 목록 오류: ${e.message}`);
  }
}

/* ---------- 시작 / 멈춤 ---------- */
async function start() {
  const name = $("model").value;
  if (!name) return;
  $("start").disabled = true;
  setStatus("모델 불러오는 중… (처음엔 런타임 4MB + 모델 7MB 내려받기)");
  try {
    const model = await WakeWordModel.create([`/api/wakeword/models/${encodeURIComponent(name)}`]);
    timeInference(model);
    const threshold = clamp(parseFloat($("threshold").value) || 0.5, 0.05, 0.99);
    $("thmark").style.left = `${threshold * 100}%`;
    listener = new WakeWordListener(model, { threshold, debounce: 2, onScores });
    tapAudio(listener);
    // 소리 처리: 스피커로 나가는 배경음·TTS를 빼고(에코 제거) 소음을 줄인다.
    // 안드로이드에서는 이 처리가 음성을 뭉개 감지 점수를 떨어뜨릴 수 있어 끄고도 비교한다.
    const proc = $("proc").checked;
    await listener.start({
      constraints: { echoCancellation: proc, noiseSuppression: proc, autoGainControl: proc },
    });
    running = true;
    m = freshStats();
    m.start = performance.now();
    $("stop").disabled = false;
    $("model").disabled = $("threshold").disabled = $("proc").disabled = true;
    showMicInfo();
    setStatus(`듣는 중 — ${name}, 기준 ${threshold}, 소리 처리 ${proc ? "켬" : "끔"}`);
    await requestWakeLock();
    detectLoop();
  } catch (e) {
    setStatus(`시작 실패: ${e.message}`);
    $("start").disabled = false;
  }
}

async function stop() {
  running = false;
  m.end = performance.now();
  if (listener) await listener.stop().catch(() => {});
  listener = null;
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  $("start").disabled = false;
  $("stop").disabled = true;
  $("model").disabled = $("threshold").disabled = $("proc").disabled = false;
  setStatus("멈춤");
}

async function detectLoop() {
  try {
    for await (const d of listener.detections()) {
      const t = (performance.now() - m.start) / 1000;
      m.detections.push({ t: +t.toFixed(1), confidence: +d.confidence.toFixed(3) });
      addLog(`${fmtTime(t)}  감지 — 점수 ${d.confidence.toFixed(2)}`);
      flashEdge();
      beep();
      renderStats();
    }
  } catch (e) {
    if (running) setStatus(`감지 중 오류: ${e.message}`);
  }
}

/* 추론 한 번(80ms 오디오)에 걸린 시간 — 메인 스레드 점유의 대부분이 여기다 */
function timeInference(model) {
  const orig = model.predict16k.bind(model);
  model.predict16k = (audio) => {
    const t0 = performance.now();
    return orig(audio).then((s) => {
      m.inferMs.push(performance.now() - t0);
      if (m.inferMs.length > 20000) m.inferMs.splice(0, 10000);
      return s;
    });
  };
}

/* 모델이 받는 소리(리샘플 전, 기기 샘플레이트) 그대로를 엿본다 — 음량 측정과 진단 녹음용.
   listener는 매 80ms 조각마다 this.onAudio(buf)를 부르므로 인스턴스에서 덮어쓴다. */
let recording = null;
function tapAudio(l) {
  const orig = l.onAudio.bind(l);
  l.onAudio = (buf) => {
    let peak = 0;
    for (let i = 0; i < buf.length; i++) { const a = Math.abs(buf[i]); if (a > peak) peak = a; }
    if (peak > m.micPeak) m.micPeak = peak;
    if (recording) recording.chunks.push(buf.slice());
    orig(buf);
  };
}

function micInfo() {
  if (!listener?.stream) return null;
  const st = listener.stream.getAudioTracks()[0]?.getSettings?.() || {};
  return {
    context_rate: listener.context?.sampleRate,
    track_rate: st.sampleRate ?? null,
    echo_cancellation: st.echoCancellation ?? null,
    noise_suppression: st.noiseSuppression ?? null,
    auto_gain: st.autoGainControl ?? null,
    device: st.deviceId ? st.deviceId.slice(0, 8) : null,
  };
}
function showMicInfo() {
  const i = micInfo();
  if (!i) return;
  $("mic-info").textContent = `마이크: ${i.context_rate}Hz · 에코제거 ${i.echo_cancellation} · `
    + `소음제거 ${i.noise_suppression} · 자동음량 ${i.auto_gain}`;
}

async function recordClip() {
  const out = $("record-status");
  if (!running) { out.textContent = "먼저 '듣기 시작'을 누르세요."; return; }
  if (recording) return;
  $("record").disabled = true;
  recording = { chunks: [], peakScore: 0 };
  out.textContent = "녹음 중… 지금 웨이크워드를 말하세요 (3초)";
  await new Promise((res) => setTimeout(res, 3000));
  const rec = recording;
  recording = null;
  const rate = listener?.context?.sampleRate || 48000;
  const wav = encodeWav(rec.chunks, rate);
  const proc = $("proc").checked ? "on" : "off";
  const q = new URLSearchParams({ proc, rate, peak: rec.peakScore.toFixed(3) });
  try {
    const r = await fetch(`/api/wakeword/recording?${q}`, {
      method: "POST", headers: { "Content-Type": "audio/wav" }, body: wav,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const { name } = await r.json();
    out.textContent = `보냈어요: ${name} — 녹음 중 최고 점수 ${rec.peakScore.toFixed(2)}`;
    addLog(`진단 녹음 ${name} (소리 처리 ${proc}, 최고 ${rec.peakScore.toFixed(2)})`);
  } catch (e) {
    out.textContent = `보내기 실패: ${e.message}`;
  }
  $("record").disabled = false;
}

function encodeWav(chunks, rate) {
  const n = chunks.reduce((a, c) => a + c.length, 0);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true);
  v.setUint16(34, 16, true); str(36, "data"); v.setUint32(40, n * 2, true);
  let o = 44;
  for (const c of chunks) for (let i = 0; i < c.length; i++, o += 2) {
    v.setInt16(o, Math.max(-1, Math.min(1, c[i])) * 0x7fff, true);
  }
  return buf;
}

function onScores(scores) {
  const v = Math.max(0, ...Object.values(scores));
  if (v > m.peak) m.peak = v;
  if (recording && v > recording.peakScore) recording.peakScore = v;
  $("bar").style.width = `${Math.min(v, 1) * 100}%`;
  $("score").textContent = v.toFixed(2);
  $("peak").textContent = `최고 ${m.peak.toFixed(2)}`;
}

/* ---------- 통계 ---------- */
function summary() {
  // 멈춘 뒤에는 멈춘 시각까지만 센다
  const elapsedS = m.start ? ((running ? performance.now() : m.end || m.start) - m.start) / 1000 : 0;
  const n = m.detections.length;
  const sorted = [...m.inferMs].sort((a, b) => a - b);
  const avg = sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : null;
  const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : null;
  return {
    model: $("model").value,
    threshold: parseFloat($("threshold").value),
    note: $("note").value.trim(),
    elapsed_s: Math.round(elapsedS),
    attempts: m.attempts,
    detections: n,
    recall: m.attempts ? +(Math.min(n, m.attempts) / m.attempts).toFixed(3) : null,
    per_hour: elapsedS > 0 ? +((n / elapsedS) * 3600).toFixed(1) : null,
    infer_avg_ms: avg && +avg.toFixed(2),
    infer_p95_ms: p95 && +p95.toFixed(2),
    cpu_pct: avg && +((avg / STEP_MS) * 100).toFixed(1),
    long_tasks: m.longTasks,
    peak_score: +m.peak.toFixed(3),
    audio_processing: $("proc").checked,
    mic_peak: +m.micPeak.toFixed(3), // 입력 최대 진폭(0~1) — 0.05 미만이면 소리가 너무 작다
    mic: micInfo(),
    coexist: m.coexist || null,
    detection_log: m.detections,
    user_agent: navigator.userAgent,
    cores: navigator.hardwareConcurrency || null,
  };
}

function renderStats() {
  const s = summary();
  $("s-elapsed").textContent = fmtTime(s.elapsed_s);
  $("s-attempts").textContent = s.attempts;
  $("s-detections").textContent = s.detections;
  $("s-recall").textContent = s.recall == null ? "-" : `${Math.round(s.recall * 100)}%`;
  $("s-perhour").textContent = s.per_hour == null ? "-" : `${s.per_hour}회`;
  $("s-infer").textContent = s.infer_avg_ms == null ? "-"
    : `평균 ${s.infer_avg_ms}ms · 95% ${s.infer_p95_ms}ms`;
  $("s-cpu").textContent = s.cpu_pct == null ? "-" : `${s.cpu_pct}% (코어 1개 기준)`;
  $("s-long").textContent = s.long_tasks;
  $("s-mic").textContent = s.mic_peak ? `${s.mic_peak} ${s.mic_peak < 0.05 ? "(너무 작음)" : ""}` : "-";
}
setInterval(() => { if (running) renderStats(); }, 1000);

// 50ms 넘게 메인 스레드를 붙든 작업 — 화면이 멈칫하는지 보는 지표
try {
  new PerformanceObserver((list) => { if (running) m.longTasks += list.getEntries().length; })
    .observe({ type: "longtask", buffered: false });
} catch (_) { /* 지원 안 하는 브라우저 */ }

async function save() {
  const s = summary();
  try {
    const r = await fetch("/api/wakeword/poc-result", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ result: s }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    $("saved").textContent = `저장했어요 (${new Date().toLocaleTimeString()}) — 감지 ${s.detections}회 / ${fmtTime(s.elapsed_s)}`;
  } catch (e) {
    $("saved").textContent = `저장 실패: ${e.message}`;
  }
}

/* ---------- Web Speech 공존 테스트 ----------
   웨이크워드가 마이크를 잡은 상태에서 기존 음성 인식이 같이 되는지,
   그동안 웨이크워드 점수가 계속 들어오는지(마이크를 뺏기지 않는지) 본다. */
function coexistTest() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const out = $("coexist-status");
  if (!SR) { out.textContent = "이 브라우저는 Web Speech 인식을 지원하지 않아요."; return; }
  if (!running) { out.textContent = "먼저 '듣기 시작'을 누르세요."; return; }
  const before = m.inferMs.length;
  const r = new SR();
  r.lang = "ko-KR";
  r.interimResults = false;
  let heard = null;
  r.onresult = (e) => { heard = e.results[0][0].transcript; };
  r.onerror = (e) => { heard = heard || `(오류: ${e.error})`; };
  r.onend = () => {
    const steps = m.inferMs.length - before;
    const wwAlive = steps > 10;
    out.textContent = `Web Speech: ${heard ? `"${heard}"` : "인식 결과 없음"} · `
      + `웨이크워드: 그동안 ${steps}번 추론 → ${wwAlive ? "계속 동작" : "멈춤(마이크 경합)"}`;
    addLog(`공존 테스트 — ${out.textContent}`);
    m.coexist = { web_speech: heard, wakeword_steps: steps };
  };
  out.textContent = "인식 중… 한 마디 하세요.";
  r.start();
}

/* ---------- 화면 보조 ---------- */
function flashEdge() {
  const el = $("edge");
  el.classList.add("on");
  clearTimeout(flashEdge.t);
  flashEdge.t = setTimeout(() => el.classList.remove("on"), 1500);
}

let audioCtx = null;
function beep() {
  try {
    audioCtx = audioCtx || new AudioContext();
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.15, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.18);
    o.connect(g).connect(audioCtx.destination);
    o.start();
    o.stop(audioCtx.currentTime + 0.2);
  } catch (_) { /* 소리 실패는 측정과 무관 */ }
}

async function requestWakeLock() {
  try { wakeLock = await navigator.wakeLock?.request("screen"); } catch (_) { wakeLock = null; }
}
// 탭을 다녀오면 Wake Lock이 풀린다 — 다시 잡는다
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && running) requestWakeLock();
});

function addLog(text) {
  const d = document.createElement("div");
  d.textContent = text;
  $("log").prepend(d);
}
function setStatus(t) { $("status").textContent = t; }
function fmtTime(s) { s = Math.round(s); return `${Math.floor(s / 60)}분 ${s % 60}초`; }
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

/* ---------- 이벤트 ---------- */
$("start").onclick = start;
$("stop").onclick = stop;
$("tried").onclick = () => { m.attempts += 1; renderStats(); };
$("reset").onclick = () => {
  m = freshStats();
  m.start = running ? performance.now() : 0;
  $("log").innerHTML = "";
  renderStats();
};
$("save").onclick = save;
$("coexist").onclick = coexistTest;
$("record").onclick = recordClip;
$("bgfile").onchange = (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const a = $("bg");
  a.src = URL.createObjectURL(f);
  a.play().catch(() => {});
};
$("thmark").style.left = "50%";
loadModels();
