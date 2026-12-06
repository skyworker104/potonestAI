// Gemini Live 측정 (이슈 #1 3단계 1번).
// 브라우저 ↔ Gemini Live WebSocket 직결. 서버는 단기 토큰만 준다(/api/voice/live-token).
// 규격: 입력 16kHz 16bit PCM(base64, realtimeInput.audio), 출력 24kHz 16bit PCM
//       (serverContent.modelTurn.parts[].inlineData), 도구 toolCall ↔ toolResponse.
// 도구 execute는 지금의 /api/chat을 그대로 부른다 — 검색·명령 해석(고유명사 보정·스킬)은 기존 로직.

const $ = (id) => document.getElementById(id);
const IN_RATE = 16000, OUT_RATE = 24000, CHUNK = 1600;   // 100ms씩 보낸다
const VOICE_RMS = 0.02;                                   // 이보다 크면 '말하는 중'(말 끝 시각 계산용)

const SYSTEM = `너는 가정용 사진 앱 PhotoNest의 음성 비서다. 한국어로 짧게(한두 문장) 말한다.
사진 찾기·보기·앨범·슬라이드쇼·대시보드·설정처럼 사진이나 화면에 관한 요청은 반드시 execute 도구에
사용자의 말을 그대로(앞뒤 대화로 보충해 완전한 한 문장으로) 넘기고, 돌아온 reply를 바탕으로 답한다.
"아니 작년 거"처럼 이어 말하면 앞 요청과 합쳐 "작년 바다 사진 찾아줘"처럼 완전한 문장으로 넘긴다.
도구 결과에 없는 사진 정보는 지어내지 않는다. 사진과 관계없는 잡담은 도구 없이 짧게 답한다.`;

const TOOLS = [{ functionDeclarations: [{
  name: "execute",
  description: "사진 앱에 사용자의 요청을 실행한다(사진 검색, 앨범·화면 열기, 슬라이드쇼 등). 결과 안내 문구를 돌려준다.",
  parameters: { type: "OBJECT", properties: {
    utterance: { type: "STRING", description: "사용자 요청을 완전한 한국어 한 문장으로" } },
    required: ["utterance"] },
}] }];

let ws = null, micCtx = null, micStream = null, outCtx = null;
let sources = new Set(), playAt = 0;
let pending = new Float32Array(0);
let lastVoiceAt = 0, turn = null, toolSentAt = 0;
const session = { turns: [], errors: [] };

function status(text, cls = "") { const s = $("status"); s.textContent = text; s.className = cls; }
const now = () => performance.now();
const aiSpeaking = () => outCtx && playAt > outCtx.currentTime + 0.05;

// ---------- 화면 ----------
function render() {
  const lats = session.turns.map((t) => t.first_audio_ms).filter((v) => v != null).sort((a, b) => a - b);
  $("s-turns").textContent = session.turns.length;
  $("s-lat").textContent = lats.length ? `${lats[Math.floor(lats.length / 2)]} ms (최소 ${lats[0]}, 최대 ${lats[lats.length - 1]})` : "—";
  const tools = session.turns.flatMap((t) => t.tools);
  $("s-tool").textContent = tools.length ? `${tools.length}회, 평균 ${Math.round(tools.reduce((a, t) => a + t.ms, 0) / tools.length)} ms` : "—";
  $("save").disabled = !session.turns.length;
}

function drawTurn(t) {
  if (!t.el) { t.el = document.createElement("div"); t.el.className = "turn"; $("log").prepend(t.el); }
  const esc = (s) => (s || "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  t.el.innerHTML =
    `<div class="u">🧑 ${esc(t.user) || "…"}</div>` +
    t.tools.map((x) => `<div class="t">🔧 execute("${esc(x.utterance)}") → ${esc(x.reply)} · ${x.ms} ms</div>`).join("") +
    `<div class="a">🤖 ${esc(t.ai) || "…"}</div>` +
    `<div class="m">응답 지연 ${t.first_audio_ms ?? "—"} ms${t.tool_to_audio_ms != null ? ` · 도구 뒤 첫 소리 ${t.tool_to_audio_ms} ms` : ""}${t.interrupted ? " · 끼어들기" : ""}</div>`;
}

function curTurn() {
  if (!turn) { turn = { user: "", ai: "", tools: [], first_audio_ms: null, tool_to_audio_ms: null, interrupted: false }; }
  return turn;
}

function endTurn() {
  if (!turn) return;
  if (turn.user || turn.ai || turn.tools.length) { session.turns.push(turn); drawTurn(turn); }
  turn = null; render();
}

// ---------- 오디오 ----------
const WORKLET = `class Cap extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0][0]; if (ch) this.port.postMessage(ch.slice(0)); return true; } }
registerProcessor("cap", Cap);`;

function resample(buf, from) {
  if (from === IN_RATE) return buf;
  const ratio = from / IN_RATE, out = new Float32Array(Math.floor(buf.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const x = i * ratio, j = Math.floor(x), f = x - j;
    out[i] = buf[j] * (1 - f) + (buf[j + 1] ?? buf[j]) * f;
  }
  return out;
}

function toB64(int16) {
  const bytes = new Uint8Array(int16.buffer); let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function onMicFrame(frame) {
  const f = resample(frame, micCtx.sampleRate);
  const merged = new Float32Array(pending.length + f.length); merged.set(pending); merged.set(f, pending.length);
  pending = merged;
  while (pending.length >= CHUNK) {
    const chunk = pending.subarray(0, CHUNK); pending = pending.slice(CHUNK);
    let sum = 0; for (const v of chunk) sum += v * v;
    const rms = Math.sqrt(sum / CHUNK);
    $("mic").style.width = Math.min(100, rms * 400) + "%";
    const muted = $("duck").checked && aiSpeaking();
    if (!muted && rms > VOICE_RMS) lastVoiceAt = now();
    if (!ws || ws.readyState !== 1 || !ws.ready || muted) continue;
    const pcm = new Int16Array(CHUNK);
    for (let i = 0; i < CHUNK; i++) pcm[i] = Math.max(-1, Math.min(1, chunk[i])) * 0x7fff;
    ws.send(JSON.stringify({ realtimeInput: { audio: { data: toB64(pcm), mimeType: `audio/pcm;rate=${IN_RATE}` } } }));
  }
}

function playChunk(b64) {
  const bin = atob(b64), n = bin.length >> 1, f = new Float32Array(n);
  for (let i = 0; i < n; i++) { let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8); if (v >= 0x8000) v -= 0x10000; f[i] = v / 0x8000; }
  const buf = outCtx.createBuffer(1, n, OUT_RATE); buf.copyToChannel(f, 0);
  const src = outCtx.createBufferSource(); src.buffer = buf; src.connect(outCtx.destination);
  playAt = Math.max(playAt, outCtx.currentTime + 0.03);
  src.start(playAt); playAt += buf.duration;
  sources.add(src); src.onended = () => sources.delete(src);
}

function stopPlayback() { for (const s of sources) { try { s.stop(); } catch { /* 이미 끝남 */ } } sources.clear(); playAt = 0; }

// ---------- 도구 ----------
async function runTool(call) {
  const t0 = now(), utterance = call.args?.utterance || "";
  let reply = "", count = null;
  try {
    const r = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: utterance, history: [], session_id: "live-poc" }) });
    const d = await r.json();
    reply = d.reply || ""; count = (d.results || []).length;
  } catch (e) { reply = "실행하지 못했어요: " + e.message; }
  const ms = Math.round(now() - t0);
  curTurn().tools.push({ utterance, reply, count, ms }); drawTurn(curTurn());
  toolSentAt = now();
  ws?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: { reply, count } }] } }));
}

// ---------- 서버 메시지 ----------
function onMessage(msg) {
  if (msg.setupComplete) {
    ws.ready = true;
    $("s-setup").textContent = `${Math.round(now() - ws.openStart)} ms`;
    status("연결됨 — 말해 보세요", "ok");
    return;
  }
  if (msg.toolCall) { for (const c of msg.toolCall.functionCalls || []) runTool(c); return; }
  if (msg.goAway) { status(`곧 연결이 끊겨요(${msg.goAway.timeLeft}) — 다시 연결하세요`, "warn"); return; }
  const sc = msg.serverContent; if (!sc) return;
  if (sc.inputTranscription?.text) { curTurn().user += sc.inputTranscription.text; drawTurn(curTurn()); }
  if (sc.outputTranscription?.text) { curTurn().ai += sc.outputTranscription.text; drawTurn(curTurn()); }
  for (const p of sc.modelTurn?.parts || []) {
    if (!p.inlineData?.data) continue;
    const t = curTurn();
    if (t.first_audio_ms == null && lastVoiceAt) t.first_audio_ms = Math.round(now() - lastVoiceAt);
    if (toolSentAt && t.tool_to_audio_ms == null && t.tools.length) t.tool_to_audio_ms = Math.round(now() - toolSentAt);
    playChunk(p.inlineData.data);
  }
  if (sc.interrupted) { stopPlayback(); curTurn().interrupted = true; }
  if (sc.turnComplete) { toolSentAt = 0; endTurn(); }
}

// ---------- 연결 ----------
async function connect() {
  $("connect").disabled = true; status("토큰 받는 중…");
  try {
    const t0 = now();
    const r = await fetch("/api/voice/live-token", { method: "POST" });
    const tok = await r.json();
    if (!r.ok) throw new Error(tok.detail || r.status);
    $("s-token").textContent = `${Math.round(now() - t0)} ms`;

    micStream = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    micCtx = new AudioContext({ sampleRate: IN_RATE });
    outCtx = new AudioContext({ sampleRate: OUT_RATE });
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    await micCtx.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(micCtx, "cap");
    node.port.onmessage = (e) => onMicFrame(e.data);
    micCtx.createMediaStreamSource(micStream).connect(node);

    status("연결 중…");
    ws = new WebSocket(`${tok.ws_url}?access_token=${encodeURIComponent(tok.token)}`);
    ws.openStart = now();
    ws.onopen = () => ws.send(JSON.stringify({ setup: {
      model: `models/${$("model").value}`,
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: $("voice").value } }, languageCode: "ko-KR" } },
      systemInstruction: { parts: [{ text: SYSTEM }] },
      tools: TOOLS,
      inputAudioTranscription: {}, outputAudioTranscription: {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: false, silenceDurationMs: 600 } },
    } }));
    ws.onmessage = async (e) => {
      const text = typeof e.data === "string" ? e.data : await e.data.text();
      try { onMessage(JSON.parse(text)); } catch (err) { session.errors.push("parse: " + err.message); }
    };
    ws.onclose = (e) => {
      if (e.code !== 1000) { session.errors.push(`close ${e.code} ${e.reason}`); status(`연결 끊김 (${e.code}) ${e.reason || ""}`, "bad"); }
      else status("끊김");
      cleanup();
    };
    ws.onerror = () => session.errors.push("websocket error");
    $("hangup").disabled = false;
  } catch (e) {
    session.errors.push(String(e.message || e)); status("실패: " + (e.message || e), "bad"); cleanup();
  }
}

function cleanup() {
  endTurn(); stopPlayback();
  micStream?.getTracks().forEach((t) => t.stop()); micStream = null;
  micCtx?.close(); micCtx = null; outCtx?.close(); outCtx = null; pending = new Float32Array(0);
  if (ws && ws.readyState <= 1) ws.close(1000);
  ws = null;
  $("connect").disabled = false; $("hangup").disabled = true; $("mic").style.width = "0";
}

async function save() {
  const lats = session.turns.map((t) => t.first_audio_ms).filter((v) => v != null);
  const result = {
    kind: "live", model: $("model").value, voice: $("voice").value, duck: $("duck").checked,
    token_ms: $("s-token").textContent, setup_ms: $("s-setup").textContent,
    turns: session.turns.map(({ el, ...t }) => t), errors: session.errors,
    latency_ms: lats.length ? { min: Math.min(...lats), max: Math.max(...lats),
      median: lats.sort((a, b) => a - b)[Math.floor(lats.length / 2)] } : null,
    ua: navigator.userAgent,
  };
  const r = await fetch("/api/wakeword/poc-result", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ result }) });
  status(r.ok ? `저장했어요 (${session.turns.length}턴)` : "저장 실패", r.ok ? "ok" : "bad");
}

async function init() {
  const cfg = await (await fetch("/api/voice/live-config")).json();
  $("model").innerHTML = cfg.models.map((m) => `<option>${m}</option>`).join("");
  if (!cfg.available) { status("Gemini API 키가 없어요 — 설정 창에서 넣어 주세요", "bad"); $("connect").disabled = true; }
  $("connect").onclick = connect;
  $("hangup").onclick = cleanup;
  $("save").onclick = save;
}
init();
