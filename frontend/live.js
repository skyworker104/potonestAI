/* Gemini Live 음성 대화 엔진 (이슈 #1 3단계 2번) — window.PNLive
   '헤이 포토'로 깨어난 뒤의 대화를 브라우저 음성 인식+합성 대신 Gemini Live(음성↔음성)로 한다.
   - 브라우저 ↔ Gemini Live WebSocket 직결, 서버는 1회용 토큰만 준다(/api/voice/live-token)
   - 사진·화면 요청은 execute 도구 → voice.js가 지금의 handleUtterance 경로로 실행하고 결과 문구를 돌려준다
   - 연결에 1~3초 걸려(태블릿 실측) 깨어난 순간부터 마이크 소리를 모아 두었다가 연결되면 보낸다
   - 말이 없으면 LIVE_IDLE_MS 뒤 끝내고 대기로. "그만/됐어"는 end_conversation 도구로 끝낸다
   측정 근거: live-poc.html 1·2차 실측(이슈 #1 댓글) — 기본 모델 gemini-4-live, 말 끝 1.2초, 끝 감지 둔하게 */
(function () {
  const IN_RATE = 16000, OUT_RATE = 24000, CHUNK = 1600;      // 100ms씩 보낸다
  const VOICE_RMS = 0.02;          // 사용자가 말하는 중으로 볼 크기(대화 유지·지연 계산)
  const BARGE_RMS = 0.06;          // AI가 말하는 동안엔 이보다 커야 보낸다 — 스피커 소리(에코)로 스스로 끊기지 않게
  const LIVE_FIRST_MS = 9000;      // 깨운 뒤 알아들은 말이 없으면(오탐) 조용히 끝
  const LIVE_IDLE_MS = 10000;      // 대화 뒤 알아들은 말이 없으면 끝
  // 대화 유지·종료는 '소리 크기'가 아니라 '알아들은 말'(inputTranscription)로 판단한다 — 소리 크기로 하면
  // 주변 소음·대화에 세션이 끝나지 않았다(실사용 2026-12-07: 아무도 말 안 건 세션이 65초)
  const TOKEN_FRESH_MS = 14 * 60000;   // 미리 받은 토큰을 쓰는 기한(서버는 연결 시작 20분 허용)
  const NAMES_FRESH_MS = 10 * 60000;
  const LIVE_MAX_MS = 10 * 60000;  // 한 번 깨워서 최대 10분(말하는 중이면 미룬다) — 5분은 대화 도중에 끊겼다(실사용 2026-12-06)
  const REPEAT_MS = 20000;         // 같은 요청을 이 안에 또 부르면 앞 결과를 다시 쓴다(실사용에서 같은 검색 2번)
  const BUFFER_MAX = 150;          // 연결 전 모아 둘 소리(15초)

  const VOICES = ["Aoede", "Kore", "Zephyr", "Charon", "Puck"];
  const cfgKey = "pn-voice-engine";
  let available = null;            // 서버에 Gemini 키가 있는지(처음 한 번 확인)

  function getConfig() {
    let c = {};
    try { c = JSON.parse(localStorage.getItem(cfgKey) || "{}"); } catch (_) {}
    return { engine: c.engine === "browser" ? "browser" : "live", voice: VOICES.includes(c.voice) ? c.voice : "Aoede" };
  }
  function setConfig(patch) {
    try { localStorage.setItem(cfgKey, JSON.stringify({ ...getConfig(), ...patch })); } catch (_) {}
  }

  async function checkAvailable() {
    try {
      const d = await (await fetch("/api/voice/live-config")).json();
      available = !!d.available; return d;
    } catch (_) { available = false; return null; }
  }
  checkAvailable();

  function systemText(albums, persons) {
    return `너는 가정용 사진 앱 PhotoNest의 음성 비서다. 한국어로 짧게(한두 문장) 말한다.
사진 찾기·보기·앨범·슬라이드쇼·대시보드·설정·알람/타이머("10분 뒤 알람", "알람 꺼")처럼 사진·화면·알람에 관한 요청은 반드시 execute 도구에
사용자의 말을 넘긴다. 사진 검색이면 도구를 부르기 직전에 "찾아볼게요"라고만 짧게 말한다.
화면 조작(앨범·화면 열기, 슬라이드쇼 시작·멈춤, 닫기)은 먼저 말하지 말고 바로 execute를 부른다.
- "찾아볼게요"라고 말했으면 그 턴에 반드시 execute를 부른다. 말만 하고 끝내지 않는다. 같은 요청을 두 번 부르지 않는다.
- 결과 말하기(사용자 요청): 화면에 결과가 나오므로 reply를 그대로 읽지 않는다.
  · 찾았으면(found=true) "찾았어요."라고만 한다. 사용자가 몇 장인지 물었을 때만 수를 말한다.
  · 못 찾았으면(found=false) reply에 나온 이유를 한 문장으로 말한다(예: "동영상은 아직 얼굴 인식이 안 돼서 못 찾았어요").
    조건을 바꿔 다시 찾았다는 말이 reply에 있으면 그것도 짧게 알린다.
  · 화면 조작은 "열었어요", "시작했어요"처럼 한마디로 끝낸다.
- 사진/동영상, 인물, 날짜, 장소 같은 조건 단어는 빠뜨리지 않고 그대로 넘긴다.
- "아니 작년 거", "거기서 몇 장이야?"처럼 이어 말하면 앞 요청과 합쳐 완전한 한 문장으로 넘긴다.
- 결과에 대해 다시 묻는데 직전 도구 결과(photos·videos 수)로 답할 수 없으면 추측하지 말고 execute를 다시 부른다.
- 앨범·인물 이름은 아래 목록의 표기 그대로 쓴다(영어로 바꾸지 않는다). 비슷하게 들리면 목록의 이름으로 고친다.
- reply에 없는 조건이나 숫자를 지어내지 않는다.
- 도구가 끝나면 작업은 끝난 것이다. "확인 중", "기다려 주세요"라고 하지 않는다. reply가 비어 있으면
  "그건 아직 음성으로 할 수 없어요"라고 말한다.
- 사용자가 "그만", "됐어", "고마워 끝" 처럼 대화를 끝내면 짧게 인사하고 end_conversation을 부른다.
- 너는 '헤이 포토'라고 불렸을 때만 깨어나지만, 잘못 깨어날 때가 있다. 들리는 말이 너(사진 앱)에게 하는 말이 아니라
  주변 사람끼리의 대화·통화·TV 소리·혼잣말이면 **아무 말도 하지 말고** 바로 end_conversation(reason "not_for_me")을
  부른다. 대화 도중에도 마찬가지다. "사진 앱과 관련 없는 말씀이에요" 같은 대꾸도 하지 않는다.
  짧은 인사("안녕", "고마워")나 사진·화면에 관한 말은 너에게 하는 말이다.
- 사진과 관계없는 잡담은 도구 없이 짧게 답한다.
앨범: ${albums.join(", ") || "(없음)"}
인물: ${persons.join(", ") || "(없음)"}`;
  }

  const TOOLS = [{ functionDeclarations: [
    { name: "execute",
      description: "사진 앱에 사용자의 요청을 실행한다(사진 검색, 앨범·화면 열기, 슬라이드쇼, 대시보드 등). 결과 안내 문구를 돌려준다.",
      parameters: { type: "OBJECT", properties: {
        utterance: { type: "STRING", description: "사용자 요청을 완전한 한국어 한 문장으로" } }, required: ["utterance"] } },
    { name: "end_conversation",
      description: "대화를 끝낸다. 사용자가 끝내려 할 때(reason 'user'), 또는 너에게 하는 말이 아니라 잘못 깨어났을 때(reason 'not_for_me', 이때는 말하지 않는다).",
      parameters: { type: "OBJECT", properties: { reason: { type: "STRING", description: "user | not_for_me" } } } },
  ] }];

  async function names(url, key) {
    try {
      const d = await (await fetch(url)).json();
      return (Array.isArray(d) ? d : (d[key] || [])).map((x) => x.name).filter(Boolean).slice(0, 300);
    } catch (_) { return []; }
  }

  const WORKLET = `class Cap extends AudioWorkletProcessor {
    process(inputs) { const ch = inputs[0][0]; if (ch) this.port.postMessage(ch.slice(0)); return true; } }
  registerProcessor("pn-cap", Cap);`;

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

  // ---------- 미리 받기(대기 중) — 깨운 뒤 기다림을 줄인다 ----------
  // 실사용(2026-12-07): '띵'까지 4.5~6.3초, 그중 토큰·이름 목록 받기 2.9~3.8초 → 대기 중에 받아 둔다
  const P = { token: null, names: null, namesAt: 0, timer: null, out: null };

  async function fetchToken() {
    const r = await fetch("/api/voice/live-token", { method: "POST" });
    const tok = await r.json();
    if (!r.ok) throw new Error(tok.detail || `토큰 ${r.status}`);
    return { ...tok, at: performance.now() };
  }

  async function loadNames() {
    const [albums, persons] = await Promise.all([names("/api/albums", "albums"), names("/api/persons", "persons")]);
    P.names = { albums, persons }; P.namesAt = performance.now();
    return P.names;
  }
  // 오래됐어도 있으면 바로 쓰고 뒤에서 새로 받는다 — 태블릿에서 목록 받기가 3~4초 걸려 연결을 붙잡았다(2026-12-16 기록)
  async function freshNames() {
    if (P.names) {
      if (performance.now() - P.namesAt >= NAMES_FRESH_MS) loadNames().catch(() => {});
      return P.names;
    }
    return loadNames();
  }

  // 답 음성·'띵'용 출력 — 페이지에 하나만 두고 계속 쓴다. 깨울 때마다 새로 만들면 안드로이드에서 켜지는 데
  // 0.1~0.3초가 걸려 0.2초짜리 '띵'이 통째로 묻혔다(2026-12-16 사용자: "띵 소리가 안 나와")
  function outCtx() {
    if (!P.out || P.out.state === "closed") P.out = new AudioContext({ sampleRate: OUT_RATE });
    if (P.out.state === "suspended") P.out.resume().catch(() => {});
    return P.out;
  }
  let workletUrl = null;   // 마이크 처리 모듈 — 한 번 만든 주소를 계속 쓴다(깨울 때마다 새로 만들고 버리지 않게)
  function workletModule() {
    if (!workletUrl) workletUrl = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    return workletUrl;
  }
  let wakes = 0;   // 이 페이지에서 깨운 횟수 — 페이지 수명 진단(presence.js가 기록)


  /* 대기 중에 부른다(voice.js — 대기 진입·대화 끝). 토큰은 14분마다 새로 */
  async function prepare() {
    clearTimeout(P.timer);
    P.timer = setTimeout(prepare, TOKEN_FRESH_MS - 60000);
    if (getConfig().engine !== "live") return;
    if (available === null) await checkAvailable();
    if (!available) return;
    try { outCtx(); } catch (_) {}
    freshNames().catch(() => {});
    if (!P.token || performance.now() - P.token.at > TOKEN_FRESH_MS - 60000) {
      try { P.token = await fetchToken(); } catch (_) { P.token = null; }
    }
  }

  let S = null;   // 지금 세션

  function log(name, extra) {
    if (S && S.events.length < 80) S.events.push(extra !== undefined ? [Math.round(performance.now() - S.t0), name, extra] : [Math.round(performance.now() - S.t0), name]);
  }

  function armIdle(ms) {
    if (!S) return;
    clearTimeout(S.idleTimer);
    S.idleTimer = setTimeout(() => {
      if (!S) return;
      // 말하는 중·도구 실행 중·답하는 중이면 미룬다
      if (S.toolBusy || aiSpeaking() || performance.now() - S.lastHeard < 1500) { armIdle(1500); return; }
      stop(S.heard ? "idle" : "silence");
    }, ms);
  }

  const aiSpeaking = () => S && S.out && S.playAt > S.out.currentTime + 0.05;

  function sendAudio(b64) {
    const msg = JSON.stringify({ realtimeInput: { audio: { data: b64, mimeType: `audio/pcm;rate=${IN_RATE}` } } });
    if (S.ws && S.ws.readyState === 1 && S.ready) S.ws.send(msg);
    else if (S.buffer.length < BUFFER_MAX) S.buffer.push(msg);
  }

  function onMicFrame(frame) {
    if (!S) return;
    const f = resample(frame, S.mic.sampleRate);
    const merged = new Float32Array(S.pending.length + f.length); merged.set(S.pending); merged.set(f, S.pending.length);
    S.pending = merged;
    while (S && S.pending.length >= CHUNK) {
      const chunk = S.pending.subarray(0, CHUNK); S.pending = S.pending.slice(CHUNK);
      let sum = 0; for (const v of chunk) sum += v * v;
      const rms = Math.sqrt(sum / CHUNK);
      const pass = aiSpeaking() ? rms > BARGE_RMS : true;
      if (pass && rms > VOICE_RMS) S.lastVoice = performance.now();   // 응답 지연 계산용(대화 유지에는 안 씀)
      const pcm = new Int16Array(CHUNK);
      if (pass) for (let i = 0; i < CHUNK; i++) pcm[i] = Math.max(-1, Math.min(1, chunk[i])) * 0x7fff;
      sendAudio(toB64(pcm));   // 걸러진 소리는 무음으로 — 흐름은 끊지 않는다(서버 말 끝 판단이 이어지게)
    }
  }

  function playChunk(b64) {
    const bin = atob(b64), n = bin.length >> 1, f = new Float32Array(n);
    for (let i = 0; i < n; i++) { let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8); if (v >= 0x8000) v -= 0x10000; f[i] = v / 0x8000; }
    const buf = S.out.createBuffer(1, n, OUT_RATE); buf.copyToChannel(f, 0);
    const src = S.out.createBufferSource(); src.buffer = buf; src.connect(S.out.destination);
    S.playAt = Math.max(S.playAt, S.out.currentTime + 0.03);
    src.start(S.playAt); S.playAt += buf.duration;
    S.sources.add(src);
    src.onended = () => {
      if (!S) return;
      S.sources.delete(src);
      if (!S.sources.size && !aiSpeaking()) { S.hooks.onAiDone?.(); armIdle(LIVE_IDLE_MS); }
    };
  }
  // '띵' — 지금 말하면 된다는 신호. 답 음성과 같은 출력으로 낸다(chimeCtx 알림음은 마이크를 막 연 때
  // 안드로이드가 오디오를 통화 모드로 바꾸는 중이라 묻혔다 — 실사용 2026-12-06)
  function ding() {
    try {
      const ctx = S.out, t0 = ctx.currentTime + 0.08;   // 출력이 막 깨어날 여유
      [[880, 0], [1320, 0.16]].forEach(([f, dt]) => {     // 두 음(올라감) — 알아듣기 쉽게, 약 0.4초
        const o = ctx.createOscillator(), g = ctx.createGain(), t = t0 + dt;
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.4, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
        o.connect(g).connect(ctx.destination);
        o.start(t); o.stop(t + 0.25);
      });
    } catch (_) { /* 소리 실패는 대화와 무관 */ }
  }

  function stopPlayback() {
    if (!S) return;
    for (const s of S.sources) { try { s.stop(); } catch (_) {} }
    S.sources.clear(); S.playAt = 0;
  }

  async function runTool(call) {
    if (call.name === "end_conversation") {
      S.ws?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: { ok: true } }] } }));
      if (call.args?.reason === "not_for_me") { log("not_for_me"); stopPlayback(); stop("not_for_me"); return; }
      const me = S;
      const wait = () => { if (S !== me) return; if (aiSpeaking()) setTimeout(wait, 300); else stop("dismiss"); };
      setTimeout(wait, 1200);   // 마지막 인사가 나올 시간을 준다
      return;
    }
    const utterance = call.args?.utterance || "";
    const t0 = performance.now();
    let res;
    const last = S.lastTool;
    if (last && last.utterance === utterance && t0 - last.at < REPEAT_MS) {
      res = last.res;   // 같은 요청을 또 부름 — 다시 검색하지 않는다(3~5초 아낌)
      log("tool-repeat");
    } else {
      S.toolBusy = true;
      S.hooks.onTool?.(utterance);
      try { res = await S.hooks.execute(utterance); } catch (e) { res = { reply: "실행하지 못했어요: " + e.message }; }
      if (!S) return;
      S.lastTool = { utterance, at: performance.now(), res };
    }
    S.toolBusy = false;
    const ms = Math.round(performance.now() - t0);
    S.turn.tools.push({ utterance, reply: res.reply || "", ms });
    log("tool", ms);
    S.toolSentAt = performance.now();
    S.ws?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: call.id, name: call.name,
      response: { reply: res.reply || "(빈 답 — 지원하지 않는 요청)", count: res.count ?? null,
                  found: res.intent === "search" ? (res.count || 0) > 0 : !!res.reply,
                  photos: res.photos ?? 0, videos: res.videos ?? 0, intent: res.intent || null } }] } }));
    armIdle(LIVE_IDLE_MS);
  }

  function endTurn() {
    if (!S) return;
    const t = S.turn;
    if (t.user || t.ai || t.tools.length) S.turns.push(t);
    S.turn = { user: "", ai: "", tools: [], first_audio_ms: null };
  }

  function onMessage(msg) {
    if (msg.setupComplete) {
      S.ready = true;
      log("ready");
      S.hooks.onReady?.();
      for (const m of S.buffer) S.ws.send(m);
      S.buffer = [];
      return;
    }
    if (msg.toolCall) { for (const c of msg.toolCall.functionCalls || []) runTool(c); return; }
    if (msg.goAway) { log("goAway"); return; }      // 세션은 짧게 끝내므로 재연결하지 않는다
    const sc = msg.serverContent; if (!sc) return;
    if (sc.inputTranscription?.text) {
      S.turn.user += sc.inputTranscription.text; S.heard = true; S.lastHeard = performance.now();
      S.hooks.onUser?.(S.turn.user.trim());
      armIdle(LIVE_IDLE_MS);
    }
    if (sc.outputTranscription?.text) { S.turn.ai += sc.outputTranscription.text; S.hooks.onAi?.(S.turn.ai.trim()); }
    for (const p of sc.modelTurn?.parts || []) {
      if (!p.inlineData?.data) continue;
      if (S.turn.first_audio_ms == null && S.lastVoice) {
        const ms = Math.round(performance.now() - (S.turn.tools.length ? S.toolSentAt : S.lastVoice));
        S.turn.first_audio_ms = ms >= 150 ? ms : null;
      }
      if (!aiSpeaking()) S.hooks.onAiStart?.();
      playChunk(p.inlineData.data);
    }
    if (sc.interrupted) { stopPlayback(); log("interrupted"); S.hooks.onAiDone?.(); }
    if (sc.turnComplete) endTurn();
  }

  /* 시작 — 연결이 준비되면(setupComplete) 풀린다. 실패하면 던진다(호출부가 기존 방식으로 대체) */
  async function start(hooks, opts = {}) {
    if (S) stop("restart");
    const t0 = performance.now();
    S = { hooks, t0, events: [], turns: [], turn: { user: "", ai: "", tools: [], first_audio_ms: null },
          buffer: [], pending: new Float32Array(0), sources: new Set(), playAt: 0, ready: false,
          lastVoice: 0, lastHeard: 0, heard: false, toolBusy: false, idleTimer: null, maxTimer: null };
    const me = S;
    if (opts.score != null) log("wake", Math.round(opts.score * 100) / 100);   // 감지 점수 — 오탐 기준을 데이터로 정한다
    try {
      // 깨우자마자 '띵' — 지금부터 말하면 된다(연결되는 동안의 말은 모아 두었다가 보낸다). 사용자 선택(2026-12-07):
      // '띵'까지 4.5~6.3초는 너무 느림 → 연결을 기다리지 않고 바로. 마이크를 연 뒤에 내면 안드로이드 오디오
      // 모드 전환에 묻혀(실사용) 답 음성과 같은 출력 컨텍스트로, 마이크를 열기 전에 낸다
      S.out = outCtx();
      wakes++;
      ding();
      log("ding", S.out.state);
      hooks.onListening?.();
      // '띵'(약 0.5초)이 끝난 뒤 마이크를 연다 — 여는 순간의 오디오 모드 전환이 '띵'을 자르지 않게.
      // 사람은 '띵'을 듣고 말을 시작하므로 이 사이의 말은 없다
      await new Promise((r) => setTimeout(r, 520));
      if (S !== me) throw new Error("취소됨");
      // 마이크를 연결보다 먼저 연다 — 연결되는 동안의 말도 모아서 보낸다
      const stream = await navigator.mediaDevices.getUserMedia({ audio: {
        echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      if (S !== me) { stream.getTracks().forEach((t) => t.stop()); throw new Error("취소됨"); }
      S.stream = stream;
      S.mic = new AudioContext({ sampleRate: IN_RATE });
      await S.mic.audioWorklet.addModule(workletModule());
      const node = new AudioWorkletNode(S.mic, "pn-cap");
      node.port.onmessage = (e) => onMicFrame(e.data);
      S.mic.createMediaStreamSource(stream).connect(node);
      log("mic");
      armIdle(LIVE_FIRST_MS);
      const maxCheck = () => {
        if (!S || S !== me) return;
        if (S.toolBusy || aiSpeaking() || performance.now() - S.lastVoice < 3000) { S.maxTimer = setTimeout(maxCheck, 2000); return; }
        stop("max");
      };
      S.maxTimer = setTimeout(maxCheck, LIVE_MAX_MS);

      // 대기 중에 미리 받아 둔 토큰·이름 목록을 쓴다(없거나 오래됐으면 지금 받는다)
      const fresh = P.token && performance.now() - P.token.at < TOKEN_FRESH_MS ? P.token : null;
      P.token = null;   // 토큰은 한 번만 쓸 수 있다
      const [tok, nm] = await Promise.all([fresh || fetchToken(), freshNames()]);
      const { albums, persons } = nm;
      if (S !== me) throw new Error("취소됨");
      log(fresh ? "token-cached" : "token");
      const ws = new WebSocket(`${tok.ws_url}?access_token=${encodeURIComponent(tok.token)}`);
      S.ws = ws;
      await new Promise((resolve, reject) => {
        const fail = (why) => { clearTimeout(timer); reject(new Error(why)); };
        const timer = setTimeout(() => fail("연결 시간 초과"), 8000);
        ws.onopen = () => ws.send(JSON.stringify({ setup: {
          model: `models/${tok.models[0]}`,
          generationConfig: { responseModalities: ["AUDIO"], speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: getConfig().voice } }, languageCode: "ko-KR" } },
          systemInstruction: { parts: [{ text: systemText(albums, persons) }] },
          tools: TOOLS,
          inputAudioTranscription: {}, outputAudioTranscription: {},
          realtimeInputConfig: { automaticActivityDetection: { disabled: false,
            silenceDurationMs: 1200, endOfSpeechSensitivity: "END_SENSITIVITY_LOW" } },
        } }));
        ws.onmessage = async (e) => {
          let m;
          try { m = JSON.parse(typeof e.data === "string" ? e.data : await e.data.text()); } catch (_) { return; }
          if (S !== me) return;
          onMessage(m);
          if (m.setupComplete) { clearTimeout(timer); resolve(); }
        };
        ws.onclose = (e) => {
          if (S !== me) return;
          if (!S.ready) { fail(`연결 끊김 ${e.code} ${e.reason || ""}`.trim()); return; }
          if (e.code !== 1000) log("close", `${e.code} ${e.reason || ""}`);
          stop(e.code === 1000 ? "closed" : "error");
        };
        ws.onerror = () => log("ws-error");
      });
      S.model = tok.models[0];
      setTimeout(prepare, 1500);   // 다음 깨움을 위해 새 토큰을 미리
    } catch (e) {
      if (S === me) { log("fail", String(e.message || e)); stop("fail"); }
      throw e;
    }
  }

  function stop(reason) {
    const s = S;
    if (!s) return;
    S = null;
    clearTimeout(s.idleTimer); clearTimeout(s.maxTimer);
    for (const src of s.sources) { try { src.stop(); } catch (_) {} }
    s.stream?.getTracks().forEach((t) => t.stop());
    s.mic?.close().catch(() => {});   // 출력(P.out)은 닫지 않는다 — 다음 깨움에 계속 쓴다
    if (s.ws && s.ws.readyState <= 1) { try { s.ws.close(1000); } catch (_) {} }
    if (s.turn.user || s.turn.ai || s.turn.tools.length) s.turns.push(s.turn);
    // 세션 요약 진단(태블릿 콘솔을 볼 수 없어서) — 대화 문장·지연·도구 시간
    // 대화 기록(이슈 #7) — 사용자 말·AI 말·도구 호출·지연. 검색·명령 자체는 /api/chat이 따로 기록한다
    fetch("/api/convlog/live", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: typeof SESSION_ID !== "undefined" ? SESSION_ID : null,
        model: s.model || null, voice: getConfig().voice, end: reason,
        total_ms: Math.round(performance.now() - s.t0), turns: s.turns, events: s.events }) }).catch(() => {});
    s.hooks.onEnd?.(reason, s.heard, s.lastVoice > 0);   // 셋째: 연결 전에 실패했을 때 이미 말을 했는지
  }

  window.PNLive = {
    VOICES, getConfig, setConfig, checkAvailable,
    // 이번 깨움에 Live를 쓸지 — 설정이 Live이고 서버에 키가 있을 때
    enabled: () => getConfig().engine === "live" && available === true && "AudioWorkletNode" in window,
    get active() { return !!S; },
    get wakes() { return wakes; },
    start, stop, prepare,
  };
})();
