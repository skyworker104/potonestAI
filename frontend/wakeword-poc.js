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
  return { start: 0, attempts: 0, detections: [], inferMs: [], peak: 0, longTasks: 0 };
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
    // 에코 캔슬: 스피커로 나가는 배경음·TTS를 마이크 입력에서 빼 달라고 요청한다
    await listener.start({
      constraints: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    running = true;
    m = freshStats();
    m.start = performance.now();
    $("stop").disabled = false;
    $("model").disabled = $("threshold").disabled = true;
    setStatus(`듣는 중 — ${name}, 기준 ${threshold}`);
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
  $("model").disabled = $("threshold").disabled = false;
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

function onScores(scores) {
  const v = Math.max(0, ...Object.values(scores));
  if (v > m.peak) m.peak = v;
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
$("bgfile").onchange = (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const a = $("bg");
  a.src = URL.createObjectURL(f);
  a.play().catch(() => {});
};
$("thmark").style.left = "50%";
loadModels();
