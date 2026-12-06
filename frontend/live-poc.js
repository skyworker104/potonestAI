// Gemini Live 측정 (이슈 #1 3단계 1번).
// 브라우저 ↔ Gemini Live WebSocket 직결. 서버는 단기 토큰만 준다(/api/voice/live-token).
// 규격: 입력 16kHz 16bit PCM(base64, realtimeInput.audio), 출력 24kHz 16bit PCM
//       (serverContent.modelTurn.parts[].inlineData), 도구 toolCall ↔ toolResponse.
// 도구 execute는 지금의 /api/chat을 그대로 부른다 — 검색·명령 해석(고유명사 보정·스킬)은 기존 로직.

const $ = (id) => document.getElementById(id);
const IN_RATE = 16000, OUT_RATE = 24000, CHUNK = 1600;   // 100ms씩 보낸다
const VOICE_RMS = 0.02;                                   // 이보다 크면 '말하는 중'(말 끝 시각 계산용)

// 1차 측정(2026-12-06)에서 고친 점: 앨범 '쿤'을 "Kunny"로 받아 적어 조건이 빠짐 → 실제 이름 목록을
// 준다 / 도구가 빈 답을 주자 "확인 중"이라며 여러 턴 지어냄 → 도구 결과만 말하고 진행 중이라 하지 않기 /
// 검색 3~6초 동안 조용함 → 도구 부르기 전에 짧게 "찾아볼게요"
function buildSystem(albums, persons) {
  return `너는 가정용 사진 앱 PhotoNest의 음성 비서다. 한국어로 짧게(한두 문장) 말한다.
사진 찾기·보기·앨범·슬라이드쇼·대시보드·설정처럼 사진이나 화면에 관한 요청은 반드시 execute 도구에
사용자의 말을 넘기고, 돌아온 reply를 바탕으로 답한다. 도구를 부르기 직전에 "찾아볼게요", "네, 열게요"처럼
아주 짧게 먼저 말한다.
- "찾아볼게요"라고 말했으면 그 턴에 반드시 execute를 부른다. 말만 하고 끝내지 않는다.
- 사진/동영상, 인물, 날짜, 장소 같은 조건 단어는 빠뜨리지 않고 그대로 넘긴다("동영상"을 "사진과 동영상"으로 바꾸지 않는다).
- "아니 작년 거", "거기서 몇 장이야?"처럼 이어 말하면 앞 요청과 합쳐 완전한 한 문장으로 넘긴다.
- 결과에 대해 다시 묻는데("그거 동영상이야?", "못 찾았어?") 직전 도구 결과(photos·videos 수)로 답할 수 없으면
  추측하지 말고 execute를 다시 부른다.
- 앨범·인물 이름은 아래 목록의 표기 그대로 쓴다(영어로 바꾸지 않는다). 비슷하게 들리면 목록의 이름으로 고친다.
- reply에 나온 조건과 숫자만 말한다. reply에 없는 조건(예: 인물이 하나만 적용됨)을 적용됐다고 말하지 않는다.
- 도구가 끝나면 작업은 끝난 것이다. "확인 중", "기다려 주세요"라고 하지 않는다. reply가 비어 있으면
  "그건 아직 음성으로 할 수 없어요"라고 말한다.
- 사진과 관계없는 잡담은 도구 없이 짧게 답한다.
앨범: ${albums.join(", ") || "(없음)"}
인물: ${persons.join(", ") || "(없음)"}`;
}

async function names(url, key) {
  try {
    const d = await (await fetch(url)).json();
    const list = Array.isArray(d) ? d : (d[key] || []);
    return list.map((x) => x.name).filter(Boolean).slice(0, 300);
  } catch { return []; }
}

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
  let reply = "", count = null, intent = null, photos = 0, videos = 0;
  try {
    const r = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: utterance, history: [], session_id: "live-poc" }) });
    const d = await r.json();
    intent = d.intent || null; count = (d.results || []).length;
    // 사진·동영상을 따로 알려 준다 — 2차 측정에서 동영상 26개를 '26장'으로 듣고 사진이라 답했다
    for (const it of d.results || []) { if (it.type === "video") videos++; else photos++; }
    // 화면 동작(대시보드·앨범 열기 등)은 답이 비어 온다 — 측정 페이지는 화면을 바꾸지 않으므로 그렇게 알린다
    reply = d.reply || (intent === "action" ? "(측정 페이지라 화면 동작은 실행하지 않았어요)" : "");
  } catch (e) { reply = "실행하지 못했어요: " + e.message; }
  const ms = Math.round(now() - t0);
  curTurn().tools.push({ utterance, reply, count, intent, ms }); drawTurn(curTurn());
  toolSentAt = now();
  ws?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: call.id, name: call.name,
    response: { reply: reply || "(빈 답 — 지원하지 않는 요청)", count, photos, videos, intent } }] } }));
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
    // 150ms 미만은 말 끝이 아니라 에코·잔향을 '말'로 잡은 값 — 지연 통계에서 뺀다(1차 측정에 3·13ms가 섞임)
    if (t.first_audio_ms == null && lastVoiceAt) {
      const ms = Math.round(now() - lastVoiceAt);
      t.first_audio_ms = ms >= 150 ? ms : null;
    }
    if (toolSentAt && t.tool_to_audio_ms == null && t.tools.length) t.tool_to_audio_ms = Math.round(now() - toolSentAt);
    playChunk(p.inlineData.data);
  }
  if (sc.interrupted) { stopPlayback(); curTurn().interrupted = true; }
  if (sc.turnComplete) { toolSentAt = 0; endTurn(); }
}

// ---------- 연결 ----------
async function connect() {
  $("connect").disabled = true; status("토큰 받는 중…");
  // 연결마다 새 기록 — 1차 측정에선 저장할 때마다 이전 대화가 누적돼 같은 턴이 세 번 저장됐다
  session.turns = []; session.errors = []; $("log").innerHTML = ""; render();
  try {
    const [albums, persons] = await Promise.all([names("/api/albums", "albums"), names("/api/persons", "persons")]);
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
      systemInstruction: { parts: [{ text: buildSystem(albums, persons) }] },
      tools: TOOLS,
      inputAudioTranscription: {}, outputAudioTranscription: {},
      // 1차 측정: 600ms면 "작년에 그 저기…"처럼 머뭇거리는 사이에 말을 끊었다 → 기본 1200ms, 끝 감지 둔하게
      realtimeInputConfig: { automaticActivityDetection: { disabled: false,
        silenceDurationMs: Number($("silence").value), endOfSpeechSensitivity: "END_SENSITIVITY_LOW" } },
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
    kind: "live", v: 3, model: $("model").value, voice: $("voice").value, duck: $("duck").checked,
    silence_ms: Number($("silence").value),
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
