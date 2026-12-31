/* PhotoNest AI — AI 대화(텍스트+음성) 및 음성 UI 명령 */

const chatLog = $("#chat-log");
let voiceMode = false;
let recognizing = false;
let speaking = false;

// 대화 맥락(후속 질문용) — 최근 턴만 유지
const chatHistory = [];

// 대화 세션 — 서버가 탭마다 직전 검색(피드백·좁히기·이어 묻기 기준)을 따로 둔다.
// LAN의 http 페이지는 보안 컨텍스트가 아니라 crypto.randomUUID가 없을 수 있다.
const SESSION_ID = (() => {
  const make = () => (window.crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : Date.now().toString(36) + Math.random().toString(36).slice(2);
  try {
    let id = sessionStorage.getItem("pn-session");
    if (!id) {
      id = make();
      sessionStorage.setItem("pn-session", id);
    }
    return id;
  } catch (_) {
    return make();
  }
})();
const MAX_HISTORY_TURNS = 6;

/* ---------------- 채팅 ---------------- */
function addMsg(text, who) {
  const div = document.createElement("div");
  div.className = `msg ${who}`;
  div.textContent = text;
  chatLog.appendChild(div);
  chatLog.scrollTop = chatLog.scrollHeight;
  return div;
}

const ENGINE_BADGE = {
  "skill": "⚡ 스킬", "local-llm": "🧠 로컬 LLM", "gemini": "✨ Gemini",
  "claude": "☁️ Claude", "heuristic": "🔤 규칙", "instant": "",
};

async function sendToAI(message) {
  const thinking = addMsg("생각 중…", "ai thinking");
  try {
    const data = await api.post("/api/chat", {
      message,
      history: chatHistory.slice(-MAX_HISTORY_TURNS),
      session_id: SESSION_ID,
      channel: utterChannel,   // 대화 기록(이슈 #7) — text | voice | live | phone
      // 검색 결과에서 골라 둔 사진 — "이 사진들 앨범으로 만들어줘"가 그것만 넣는다
      selected_ids: state.view === "search" ? [...state.selection] : [],
      // 지금 화면 — 서버가 '동작 같은 말'을 검색/동작/되묻기로 가를 때 참고한다
      screen: currentScreen(),
    });
    thinking.remove();
    // 서버 AI가 화면 조작으로 판단 — 이름 붙은 동작을 실행한다(실행이 직접 답한다)
    if (data.intent === "action") {
      const m = addMsg(data.reply || "알겠어요.", "ai");
      const b = document.createElement("span");
      b.className = "engine-badge";
      b.textContent = "🧭 동작";
      m.appendChild(b);
      chatHistory.push({ role: "user", content: message });
      chatHistory.push({ role: "assistant", content: `(동작: ${data.action})` });
      runCommand(data.action, data.params || {});
      if (data.reply) speak(data.reply); // 예: 인물을 못 찾아 목록을 연 경우의 안내
      return data;
    }
    const aiMsg = addMsg(data.reply, "ai");
    // 검색을 어떻게 해석했는지 (날짜·장소·내용·뺀 말) — 화면에만, 음성으로는 안 읽는다
    if ((data.explanation || []).length) {
      const ul = document.createElement("ul");
      ul.className = "explain";
      for (const line of data.explanation) {
        const li = document.createElement("li");
        li.textContent = line;
        ul.appendChild(li);
      }
      aiMsg.appendChild(ul);
    }
    // 처리 방식 배지 (스킬 즉시 처리/LLM 등)
    const badge = ENGINE_BADGE[data.engine];
    if (badge) {
      const b = document.createElement("span");
      b.className = "engine-badge";
      b.textContent = badge;
      aiMsg.appendChild(b);
    }
    // 찾은 사진으로 앨범을 만들었으면 바로 열어 볼 수 있게
    if (data.album_id) {
      const open = document.createElement("button");
      open.className = "chip album-open";
      open.textContent = `📁 '${data.album_name}' 앨범 열기`;
      open.onclick = () => switchView("albumDetail", { albumId: data.album_id });
      aiMsg.appendChild(open);
      clearSelection();
      if (state.view === "albums") switchView("albums");
    }
    chatHistory.push({ role: "user", content: message });
    chatHistory.push({ role: "assistant", content: data.reply });
    if (chatHistory.length > MAX_HISTORY_TURNS * 2) {
      chatHistory.splice(0, chatHistory.length - MAX_HISTORY_TURNS * 2);
    }
    if (data.intent === "search") {
      switchView("search", { items: data.results, query: message });
    }
    speak(data.reply);
    return data;   // 음성 대화(Gemini Live)의 execute 도구가 결과 수·종류를 돌려준다
  } catch (e) {
    thinking.remove();
    const msg = "서버와 통신할 수 없어요. 잠시 후 다시 시도해 주세요.";
    addMsg(msg, "ai");
    speak(msg);
    return null;
  }
}

/* ---------------- 도움말 · 배운 스킬 ---------------- */
async function showHelp() {
  let data;
  try {
    data = await api.get("/api/help");
  } catch (_) {
    addMsg("도움말을 불러오지 못했어요.", "ai");
    return;
  }
  const wrap = document.createElement("div");
  wrap.className = "msg ai help-msg";

  const exHtml = data.examples.map(
    (q) => `<button class="chip ex-chip">${q}</button>`
  ).join("");

  const skillsHtml = (data.skills || []).length
    ? data.skills.map((s) =>
        `<span class="chip skill-chip" data-id="${s.id}" data-q="${s.examples[0]}">` +
        `⚡ ${s.label}${s.uses ? ` <small>${s.uses}회</small>` : ""}` +
        `<button class="chip-x" data-id="${s.id}" title="삭제">✕</button></span>`
      ).join("")
    : `<span class="muted">아직 배운 검색이 없어요. 자연어로 검색하면 자동으로 학습돼요.</span>`;

  const tipsHtml = data.tips.map((t) => `<li>${t}</li>`).join("");

  wrap.innerHTML =
    `<div class="help-title">💡 이렇게 찾아보세요 (눌러서 바로 검색)</div>` +
    `<div class="chip-row">${exHtml}</div>` +
    `<div class="help-title">⚡ 배운 검색 스킬 <small>(비슷한 질문은 즉시 처리)</small></div>` +
    `<div class="chip-row">${skillsHtml}</div>` +
    `<ul class="help-tips">${tipsHtml}</ul>`;

  chatLog.appendChild(wrap);
  chatLog.scrollTop = chatLog.scrollHeight;

  // 예시·스킬 칩 클릭 → 바로 검색
  wrap.querySelectorAll(".ex-chip").forEach((b) => {
    b.onclick = () => handleUtterance(b.textContent, "text");
  });
  wrap.querySelectorAll(".skill-chip").forEach((c) => {
    c.onclick = (e) => {
      if (e.target.classList.contains("chip-x")) return;
      handleUtterance(c.dataset.q, "text");
    };
  });
  wrap.querySelectorAll(".chip-x").forEach((x) => {
    x.onclick = async (e) => {
      e.stopPropagation();
      await api.del(`/api/skills/${x.dataset.id}`);
      x.closest(".skill-chip").remove();
    };
  });
}

$("#help-btn").onclick = showHelp;

/* ---------------- 음성 UI 명령 ---------------- */
const ORDINALS = {
  "첫": 1, "한": 1, "두": 2, "세": 3, "네": 4, "다섯": 5,
  "여섯": 6, "일곱": 7, "여덟": 8, "아홉": 9, "열": 10,
};

function tryUICommand(text) {
  const t = text.replace(/\s/g, "");

  // 알람이 울리는 중 — "알람 꺼", "그만", "됐어"는 여기서 바로 끈다(서버는 이미 '끝남'으로 알고 있다)
  if (window.PNAlarm && PNAlarm.ringing && /(알람|타이머|그만|꺼|끄|멈춰|됐어|일어났|종료|정지|스톱|stop)/i.test(t)) {
    PNAlarm.stop();
    speak("알람을 껐어요.");
    return true;
  }

  // 연결 QR이 떠 있는 중 — "닫아", "됐어", "연결했어"는 닫기
  if (window.PNPair && PNPair.open && /(닫아|닫기|그만|됐어|끝|연결했|연결됐|취소)/.test(t)) {
    PNPair.close();
    speak("연결 화면을 닫았어요.");
    return true;
  }

  // 분명한 말만 여기서 바로 처리한다(빠른 길). 확신이 없으면 false — 서버로 가서
  // AI가 검색·동작·되묻기를 고른다(backend/commands.py). 넓은 규칙은 검색을 가로챈다:
  // "북한산 앨범 열어줘"가 앨범 목록으로, "모든 바다 사진 보여줘"가 전체 사진으로 새던 것.
  // 실행은 commands.js runCommand 하나로 모았다.

  // --- 대기 화면 대시보드 ---
  if (/(대시보드|대기화면)/.test(t)) {
    if (/(닫|꺼|그만|나가|종료)/.test(t)) {
      closeDashboard();
      speak("대기 화면을 닫았어요.");
      return true;
    }
    return runCommand("open_dashboard");
  }

  // --- 도움말 ---
  if (/^(도움말|도움|help|뭐할수있|어떻게|사용법|예시)/.test(t)) return runCommand("help");

  // --- 슬라이드쇼 ---
  // 중지어에 "종료/끝/스톱"류 포함 — "슬라이드쇼 종료"가 시작으로 오인되던 버그
  const SS_STOP = /(멈춰|멈춤|중지|중단|꺼|끄|정지|그만|종료|끝내|끝|스톱|스탑|나가)/;
  if (/(슬라이드쇼|슬라이드)/.test(t)) {
    return runCommand("slideshow", { op: SS_STOP.test(t) ? "stop" : "start" });
  }
  if (!$("#slideshow").hidden && (SS_STOP.test(t) || /닫아/.test(t))) {
    return runCommand("slideshow", { op: "stop" });
  }

  // --- 라이트박스 제어 ---
  if (lbIndex >= 0) {
    if (/(닫아|닫기|취소)/.test(t)) return runCommand("photo_nav", { op: "close" });
    if (/(다음)/.test(t)) return runCommand("photo_nav", { op: "next" });
    if (/(이전|전사진|앞사진)/.test(t)) return runCommand("photo_nav", { op: "prev" });
  }

  // --- 즐겨찾기 ---
  if (/즐겨찾기/.test(t)) {
    if (/(추가|해줘|등록)/.test(t) && lbIndex >= 0) return runCommand("favorite");
    // "즐겨찾기한 강아지 사진 보여줘"는 검색 — 즐겨찾기 화면 자체를 말할 때만
    if (/^즐겨찾기(목록|화면)?(을|를|좀)?(보여|열어|띄워)/.test(t)) {
      return runCommand("open_view", { view: "favorites" });
    }
  }

  // --- 삭제/휴지통 --- 되돌리기 어려운 동작은 AI에 맡기지 않고 분명한 말만 받는다
  if (lbIndex >= 0 && /(삭제|지워|휴지통에|버려)/.test(t)) {
    trashCurrent().then((ok) => speak(ok ? "휴지통으로 옮겼어요." : "삭제하지 못했어요. 잠시 후 다시 해 주세요."));
    return true;
  }
  if (/^휴지통.*(보여|열어)/.test(t)) return runCommand("open_view", { view: "trash" });

  // --- 앨범 ---
  // "이 사진들 앨범 만들어줘"처럼 찾은 사진을 가리키면 서버가 그 사진으로 만든다
  const RESULT_REF = /(이|그|저|요|방금|찾은|검색된|나온|이런)(사진|동영상|영상|것|거|결과)|이것|그것|이거|그거|이걸|그걸|결과|전부|모두|사진들|영상들/;
  const mkAlbum = text.match(/(.+?)\s*(이라는|라는)?\s*앨범\s*(을|를)?\s*만들/);
  if (mkAlbum && !RESULT_REF.test(t)) {
    const name = mkAlbum[1].replace(/['"“”]/g, "").trim();
    if (name) return runCommand("create_album", { name });
  }
  const addAlbum = text.match(/(.+?)\s*앨범에\s*(넣어|추가|저장)/);
  if (addAlbum && lbIndex >= 0 && !/(들|전부|모두)/.test(t)) {
    const name = addAlbum[1].replace(/(이\s*사진\s*)/, "").trim();
    return runCommand("add_to_album", { name });
  }
  // 이름으로 앨범 열기 — "북한산 앨범 열어줘", "'가족'이라는 앨범 보여줘".
  // 아래의 '앨범 목록' 규칙이 이것까지 삼켜 목록만 열던 문제(2026-12-02 태블릿 사용)
  const openAlbum = text.match(/^(.+?)\s*(?:이라는|라는)?\s*앨범\s*(?:을|를|좀)?\s*(?:열어|보여|띄워|들어가)/);
  if (openAlbum) {
    const name = openAlbum[1].replace(/['"“”‘’]/g, "").trim();
    if (name && !/^(전체|모든|모두|내|우리|그|이|저|무슨|어떤)$/.test(name)) {
      return runCommand("open_album", { name });
    }
  }
  // 앨범 목록 — "앨범 열어줘", "내 앨범 보여줘", "앨범 목록". 앨범 안에서 찾는 말은 검색
  if (/^(내|우리|전체|모든)?앨범(목록|화면)?(을|를|좀)?(보여|열어|띄워|목록)/.test(t)) {
    return runCommand("open_view", { view: "albums" });
  }

  // --- 상세정보/위치/지도 ---
  if (lbIndex >= 0 && /(정보|상세)/.test(t)) return runCommand("photo_info", { show: !/(닫|꺼|숨)/.test(t) });
  // 저장소·백업 화면 — 아래 위치 규칙의 '장소'가 '저장소'에 걸려 지도로 가던 문제
  if (/^(저장소|백업)(화면|상태)?(을|를|좀)?(보여|열어|띄워)/.test(t)) {
    return runCommand("open_view", { view: "storage" });
  }
  if (/(어디서찍|위치|(?<!저)장소).*(알려|보여|찍)/.test(t) || /(지도)/.test(t)) {
    if (lbIndex >= 0) {
      const it = currentLbItem();
      setLbInfo(true);
      speak(it.lat != null
        ? "지도에 촬영 위치를 표시해 두었어요."
        : "이 사진에는 위치 정보가 없어요.");
      return true;
    }
    return runCommand("open_view", { view: "map" });
  }

  // --- 인물 --- "사람 많은 사진 보여줘"는 검색이라 '인물/얼굴'로 시작할 때만
  if (/^(인물|얼굴).*(보여|목록|분류|모아)/.test(t)) return runCommand("open_view", { view: "people" });

  // --- 폰 연결 --- "핸드폰 연결용 QR 띄워줘"·"핀 번호 보여줘"는 연결 QR을 화면 가득
  if (/(큐알|qr|핀번호|연결코드)/i.test(t)) return runCommand("phone_qr");
  if (/(폰|핸드폰|휴대폰|업로드).*(연결|올리|백업|전송)/.test(t)) return runCommand("open_view", { view: "phone" });

  // --- 중복 ---
  if (/중복.*(모두|전부|다)?.*(지워|삭제|없애|치워)/.test(t)) {
    cleanAllDuplicates();
    return true;
  }
  if (/중복.*(보여|정리|찾아)/.test(t)) return runCommand("open_view", { view: "duplicates" });
  // 전체 사진 — "모든 바다 사진 보여줘"는 검색이라 그 말뿐일 때만
  if (/^(전체|모든|모두)사진(을|를|좀)?(다)?(보여|열어|띄워)?(줘|주세요)?$/.test(t)
      || /^사진(보여줘|탭)?$/.test(t)) {
    return runCommand("open_view", { view: "photos" });
  }

  // --- "N번째 사진 보여줘" ---
  const m = t.match(/(첫|한|두|세|네|다섯|여섯|일곱|여덟|아홉|열|\d+)\s*번(째)?/);
  if (m && /(보여|열어|크게|선택)/.test(t)) {
    const n = ORDINALS[m[1]] || parseInt(m[1], 10);
    if (n >= 1 && n <= state.currentItems.length) return runCommand("open_photo", { n });
  }
  return false;
}

/* 말한 이름으로 앨범을 찾아 연다. 공백과 끝의 '에서/의'는 무시하고(음성 인식이 띄어쓰기를
   제멋대로 넣는다), 정확히 같으면 우선, 아니면 서로 포함하는 이름을 고른다. */
async function openAlbumByName(name) {
  let albums;
  try {
    ({ albums } = await api.get("/api/albums"));
  } catch (_) {
    speak("앨범 목록을 불러오지 못했어요. 잠시 후 다시 해 주세요.");
    return;
  }
  const norm = (s) => s.replace(/\s/g, "").toLowerCase();
  const strip = (s) => s.replace(/(에서의|에서|의)$/, "");
  const want = norm(name);
  const wantCore = strip(want);
  const scored = albums.map((a) => {
    const have = norm(a.name);
    let score = 0;
    if (have === want) score = 3;
    else if (strip(have) === wantCore) score = 2;
    else if (wantCore.length >= 2 && (have.includes(wantCore) || wantCore.includes(strip(have)))) score = 1;
    return { a, score };
  }).filter((x) => x.score > 0).sort((x, y) => y.score - x.score);

  if (!scored.length) {
    switchView("albums");
    speak(`'${name}' 앨범을 찾지 못했어요. 앨범 목록을 보여드릴게요.`);
    return;
  }
  const best = scored.filter((x) => x.score === scored[0].score);
  if (best.length > 1) {
    switchView("albums");
    const names = best.slice(0, 3).map((x) => `'${x.a.name}'`).join(", ");
    speak(`${names} 중 어느 앨범을 열까요? 이름을 조금 더 정확히 말씀해 주세요.`);
    return;
  }
  const album = best[0].a;
  if (lbIndex >= 0) closeLightbox();
  switchView("albumDetail", { albumId: album.id });
  speak(`'${album.name}' 앨범을 열었어요.`);
}

/* from: "phone"이면 폰 리모콘에서 온 발화 — 처리 경로는 마이크와 완전히 같고
   말풍선에 출처만 표시한다. */
let utterChannel = "text";   // 지금 처리 중인 말이 어디서 왔는지 — 대화 기록용
function handleUtterance(text, from) {
  utterChannel = from || "voice";
  // 말을 걸면 쓰는 중 — 대시보드는 닫고 그 명령의 화면으로 간다("대시보드 …"는 아래에서 처리)
  dashActivity();
  // 알람·타이머는 대시보드를 그대로 두고 왼쪽 위에 남은 시간만 띄운다(사용자 요청 2026-12-29) —
  // "10분 뒤 알람", "알람 꺼", 그리고 "몇 분 뒤로 맞출까요?"에 대한 대답("10분", "1시간 반")도
  const keepDash = /(대시보드|대기\s*화면|알람|타이머|알려\s*줘|깨워\s*줘|울려\s*줘)/.test(text)
    || /^\s*(\d+|한|두|세|네|다섯|여섯|일곱|여덟|아홉|열|반)\s*(시간|분|초)?(\s*\d*\s*(분|초))?\s*(뒤|후|있다가)?\s*(에|요|이요)?\s*[.!?]?\s*$/.test(text)
    // 폰 연결 QR은 대시보드 위에 띄우고 닫는다 — 닫으면 대시보드가 그대로 남는다(2027-01-01)
    || /(큐알|qr|핀\s*번호|연결\s*코드)/i.test(text) || !!(window.PNPair && PNPair.open);
  if (isDashboardOpen() && !keepDash) closeDashboard();
  const msg = addMsg(text, "user");
  if (from === "phone") {
    const b = document.createElement("span");
    b.className = "engine-badge";
    b.textContent = "📱 폰";
    msg.appendChild(b);
  }
  return tryUICommand(text) ? null : sendToAI(text);   // 서버로 갔으면 그 결과(Promise)
}

/* ---------------- 음성 인식 (STT) ---------------- */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const IS_MOBILE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
let recog = null;
let permissionDenied = false;
// 같은 발화가 여러 번 최종 인식되는 것을 막는 중복 가드
let lastFinalText = "";
let lastFinalAt = 0;

// 듣기 방식 — "continuous": 끄기 전까지 계속 듣기 / "once": 한 번 말하면 실행하고 멈춤
//            "wake": 「헤이 포토」로 불러서 깨우기 (웨이크워드 모드 — 아래 별도 절)
const LISTEN_MODES = ["continuous", "once", "wake"];
let listenMode = "continuous";
try {
  const saved = localStorage.getItem("pn-listen-mode");
  if (LISTEN_MODES.includes(saved)) listenMode = saved;
} catch (_) {}
let introShown = false;

/* 마이크 아이콘과 상태 문구를 현재 상태에서 함께 계산한다.
   예전엔 문구를 onstart에서만 "듣고 있어요"로 쓰고 onend에선 아이콘만 되돌려,
   태블릿처럼 세션이 자주 끊기는 환경에서 파란 아이콘 + "듣고 있어요"가 남았다. */
function renderVoiceUI(message) {
  const orb = $("#voice-orb");
  const wake = listenMode === "wake";
  orb.classList.toggle("listening", wake ? wakeState === "listening" : recognizing);
  orb.classList.toggle("speaking", wake ? wakeState === "speaking" : speaking);
  orb.classList.toggle("armed", wake ? wakeState === "standby" : voiceMode && !recognizing && !speaking);
  let text = message;
  if (text === undefined && wake) text = permissionDenied
    ? "마이크 권한이 거부되었습니다. 브라우저 설정에서 허용해 주세요."
    : wakeStatusText();
  if (text === undefined) {
    if (permissionDenied) text = "마이크 권한이 거부되었습니다. 브라우저 설정에서 허용해 주세요.";
    else if (speaking) text = "답변 중…";
    else if (recognizing) text = "듣고 있어요… 말씀하세요";
    else if (voiceMode) text = "다시 듣기를 준비하고 있어요…";
    else text = listenMode === "once"
      ? "마이크를 누르고 한 번 말씀하세요"
      : "마이크를 누르면 계속 들어요";
  }
  $("#voice-state").textContent = text;
  $$("#listen-mode button").forEach((b) =>
    b.setAttribute("aria-checked", String(b.dataset.mode === listenMode)));
}

function initRecognition() {
  if (!SR) return null;
  const r = new SR();
  r.lang = "ko-KR";
  r.interimResults = true;

  r.onstart = () => {
    recognizing = true;
    wakeRecogEvent("start");
    renderVoiceUI();
  };
  // '헤이 포토' 듣기에서 말하는 중인지 알기 위해(이슈 #3) — 다른 듣기 방식에는 영향 없음
  r.onspeechstart = () => wakeRecogEvent("speechstart");
  // 마이크가 실제로 소리를 받기 시작한 때 — onstart는 그보다 이를 수 있다(태블릿 기록: 앞말이 잘렸다)
  r.onaudiostart = () => wakeRecogEvent("audiostart");
  r.onspeechend = () => wakeRecogEvent("speechend");
  r.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      if (res.isFinal) {
        const text = res[0].transcript.trim();
        if (!text) continue;
        // 동일 발화가 2.5초 안에 다시 최종 인식되면 무시(모바일 중복 버그 방지)
        const now = Date.now();
        if (text === lastFinalText && now - lastFinalAt < 2500) continue;
        lastFinalText = text;
        lastFinalAt = now;
        if (wakeState !== "off") { onWakeUtterance(text); continue; }
        if (listenMode === "once") endVoiceSession();  // 한 번 듣기: 인식했으면 멈춘다
        handleUtterance(text);
      } else if (wakeState === "listening") {
        if (!wakeInterimAt) wakeRecogEvent("interim");
        if (wakeWin) wakeWin.lastInterim = res[0].transcript.trim();
        wakeInterimAt = Date.now();
        setWakeState("listening", res[0].transcript);
      } else if (recognizing) {
        renderVoiceUI(res[0].transcript);
      }
    }
  };
  r.onerror = (e) => {
    wakeRecogEvent("error", e.error);
    if (e.error === "not-allowed" || e.error === "service-not-allowed") {
      permissionDenied = true;
      if (wakeState !== "off") backToStandby();
      else endVoiceSession();
    }
    // no-speech · network · aborted 등은 무시 — onend가 이어서 재시작한다.
  };
  r.onend = () => {
    recognizing = false;
    wakeRecogEvent("end");
    // 최종 결과 없이 끝났는데 중간 결과가 있으면 그것을 명령으로 쓴다 — 다시 듣기를 시작하면 앞말을 잃는다
    // (태블릿 기록: 말 시작·중간 결과·말 끝 뒤 최종 결과 없이 종료 → 재시작한 듣기가 뒷부분만 잡았다)
    if (wakeState === "listening" && wakeWin && wakeWin.lastInterim) {
      onWakeUtterance(wakeWin.lastInterim, "interim");
      renderVoiceUI();
      return;
    }
    if (wakeState !== "off") {
      // 깨어 있는 시간 안에 침묵으로 끊겼으면 다시 듣는다(시간이 다 되면 wakeTimeout이 정리)
      if (wakeState === "listening" && !permissionDenied) setTimeout(startWakeRecognition, 250);
      renderVoiceUI();
      return;
    }
    if (voiceMode && listenMode === "once") {
      // 한 번 듣기인데 인식 결과 없이 끝남(침묵) — 멈추고 안내
      endVoiceSession("말씀이 들리지 않아 멈췄어요. 마이크를 다시 눌러 주세요.");
      return;
    }
    // 모바일/태블릿 크롬은 continuous를 무시해 매 발화·침묵 후 세션이 끊긴다.
    // 계속 듣기면 즉시 다시 듣기 시작(연속 대화 유지).
    if (voiceMode && !speaking) setTimeout(startListening, 250);
    renderVoiceUI();
  };
  return r;
}

function startListening() {
  if (!voiceMode || recognizing || speaking) return;
  // 모바일/태블릿 크롬은 continuous=true에서 같은 발화를 3~4번 재인식하는 버그가 있다.
  // 모바일과 한 번 듣기는 세션당 1발화, 계속 듣기는 onend→재시작이 대화를 잇는다.
  recog.continuous = listenMode === "continuous" && !IS_MOBILE;
  try {
    recog.start();
  } catch (_) {
    setTimeout(startListening, 400); // 이전 세션 정리 중이면 재시도
  }
}

function beginVoiceSession() {
  permissionDenied = false;
  if (!recog) recog = initRecognition();
  voiceMode = true;
  if (!introShown) {
    introShown = true;
    addMsg("음성 대화를 시작해요. 예: \"바닷가 사진 찾아줘\", \"슬라이드쇼 시작\", \"가족 앨범 만들어줘\", \"즐겨찾기에 추가해줘\"", "ai");
  }
  startListening();
  if (listenMode === "continuous") startKeepAlive(); // 태블릿에서 마이크가 계속 켜져 있도록 유지
  renderVoiceUI();
}

// 듣기를 끝낸다 — 진행 중인 답변 음성은 그대로 둔다(한 번 듣기에서 답을 들어야 하므로)
function endVoiceSession(message) {
  voiceMode = false;
  stopKeepAlive();
  if (recognizing) { try { recog.stop(); } catch (_) {} }
  renderVoiceUI(message);
}

/* ---------------- 듣기 유지 watchdog ----------------
   모바일/태블릿에서 onend/onerror를 놓치거나 재시작이 조용히 실패해도
   주기적으로 듣기 상태를 복구한다(마이크 계속 켜짐 보장). */
let keepAliveTimer = null;
function startKeepAlive() {
  stopKeepAlive();
  keepAliveTimer = setInterval(() => {
    if (voiceMode && !recognizing && !speaking) startListening();
  }, 2500);
}
function stopKeepAlive() {
  if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
}

// 탭 복귀 시 듣기 재개 (백그라운드 전환 중 세션이 끊긴 경우 복구)
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && voiceMode && !recognizing && !speaking) startListening();
});

/* ---------------- 음성 합성 (TTS) ---------------- */
// 지금 말하는 발화 — 전역으로 붙잡아 둔다. 크롬(특히 안드로이드)은 발화 객체의
// 참조가 사라지면 onend를 부르지 않는 일이 있어, '답변 중' 상태로 멈춰 있었다.
let currentUtterance = null;
let speakWatch = null;

function speak(text) {
  // Gemini Live 대화 중엔 Gemini가 말한다 — 브라우저 음성은 내지 않고 문구만 모아 도구 결과로 돌려준다
  if (window.PNLive && PNLive.active) { if (liveCapture) liveCapture.push(text); return; }
  if (!("speechSynthesis" in window)) return;
  wakeOnSpeakStart(text);
  speaking = true; // onstart보다 먼저 설정해 인식 자동 재시작과의 경쟁 방지
  // 말하는 게 있을 때만 끊는다 — 안드로이드 크롬은 빈 상태의 cancel() 직후 speak()를 버리기도 한다
  if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
  if (recognizing) { try { recog.stop(); } catch (_) {} }
  const u = new SpeechSynthesisUtterance(text);
  currentUtterance = u;
  u.lang = "ko-KR";
  const ko = speechSynthesis.getVoices().find((v) => v.lang.startsWith("ko"));
  if (ko) u.voice = ko;
  u.rate = 1.05;
  // 웨이크워드 모드에선 발화마다 시작·끝·오류를 서버에 남긴다(태블릿 콘솔을 볼 수 없어서)
  const diag = listenMode === "wake" ? {
    kind: "tts", text, state: wakeState, voice: ko ? ko.name : null,
    voices: speechSynthesis.getVoices().length,
    activated: navigator.userActivation ? navigator.userActivation.hasBeenActive : null,
  } : null;
  let began = false;
  u.onstart = () => {
    began = true;
    if (diag) diag.start_ms = Date.now() - started;
    renderVoiceUI();
  };
  let finished = false;
  const done = (how) => {
    // 취소된 이전 발화의 늦은 onend가 지금 발화의 상태를 끄지 않게
    if (finished || currentUtterance !== u) return;
    finished = true;
    if (diag) {
      diag.end_ms = Date.now() - started;
      diag.ended_by = how;
      fetch("/api/wakeword/poc-result", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ result: diag }),
      }).catch(() => {});
    }
    clearInterval(speakWatch);
    speakWatch = null;
    currentUtterance = null;
    speaking = false;
    if (voiceMode) setTimeout(startListening, 300); // 계속 듣기만 (한 번 듣기는 이미 끝남)
    setTimeout(wakeOnSpeakEnd, 300); // 답변 끝소리가 인식에 섞이지 않게 잠깐 쉰다
    renderVoiceUI();
  };
  u.onend = () => done("end");
  u.onerror = (e) => { if (diag) diag.error = e.error; done("error"); };
  // 감시: onend가 끝내 안 와도 엔진이 말하기를 마쳤으면(말하는 중도, 대기도 아님)
  // 끝난 것으로 본다. 엔진이 멈춰 버린 경우를 위해 문장 길이에 비례한 상한도 둔다.
  // 아직 말을 시작하지 않았으면 5초까지 기다린다 — 안드로이드는 첫 발화 준비가 느린데,
  // 그새 끝난 것으로 보고 음성 인식을 켜면 막 나오려던 음성이 끊긴다.
  const started = Date.now();
  const maxMs = 5000 + text.length * 180;
  clearInterval(speakWatch);
  speakWatch = setInterval(() => {
    const elapsed = Date.now() - started;
    const idle = !speechSynthesis.speaking && !speechSynthesis.pending;
    if (idle && elapsed > (began ? 1500 : 5000)) done("watch-idle");
    else if (elapsed > maxMs) done("watch-max");
  }, 500);
  renderVoiceUI();
  speechSynthesis.speak(u);
}
if ("speechSynthesis" in window) speechSynthesis.getVoices();

/* ---------------- UI 이벤트 ---------------- */
$("#voice-orb").onclick = () => {
  if (!SR) {
    renderVoiceUI("이 브라우저는 음성 인식을 지원하지 않아요. Chrome을 사용해 주세요.");
    return;
  }
  if (listenMode === "wake") {
    if (wakeState === "off") armWake();
    else if (wakeState === "standby") wakeUp();           // 부르지 않고 바로 말하기
    else if (wakeState !== "arming" && wakeState !== "gesture") {
      speechSynthesis.cancel();                            // 대화 중에 누르면 대화만 끝내고 대기로
      speaking = false;
      backToStandby();
    }
    return;
  }
  if (voiceMode) {
    // 듣는 중에 누르면 멈춤 — 답변 음성도 끊는다
    speechSynthesis.cancel();
    speaking = false;
    endVoiceSession();
  } else {
    beginVoiceSession();
  }
};

$$("#listen-mode button").forEach((b) => {
  b.onclick = () => {
    if (b.dataset.mode === listenMode) return;
    const wasWake = listenMode === "wake";
    listenMode = b.dataset.mode;
    try { localStorage.setItem("pn-listen-mode", listenMode); } catch (_) {}
    if (wasWake) disarmWake();
    if (voiceMode) endVoiceSession(); // 방식을 바꾸면 새로 눌러 시작
    else renderVoiceUI();
    if (listenMode === "wake") armWake(); // 이 누름이 사용자 터치라 마이크·소리를 바로 켤 수 있다
  };
});

/* ---------------- 웨이크워드 모드 ("헤이 포토") ----------------
   대기(standby) → 깨어남·듣는 중(listening) → 처리 중(thinking) → 말하는 중(speaking)
   → 후속 발화 대기(listening, WAKE_LISTEN_MS) → 대기.
   대기 중엔 기기 안의 웨이크워드 모델(wakeword.js)만 마이크를 듣고, 깨어난 뒤에만
   Web Speech가 마이크를 넘겨받는다(두 스트림 동시 사용은 하지 않음).
   오탐(피아노 음악 중 약 5회/시간, 2026-12-02 실측)은 "말이 없으면 소리 없이 대기 복귀"로 흡수한다.
   설계: claudedocs/wake-word-voice-assistant-review.md §3·§6 */
const WAKE_LISTEN_MS = 6000;   // 깨어난 뒤·답한 뒤 말을 기다리는 시간
const WAKE_THINK_MS = 15000;   // 처리 중 상한 — 답 음성이 없는 명령도 대기로 돌아오게
const WAKE_DISMISS = /^(그만|됐어|됐다|괜찮아|아니야|취소|없어)(해|요|해요|할게|할게요)?$/;
let wakeState = "off";   // off | arming | gesture | standby | listening | thinking | speaking
let wakeCaption = "";    // 테두리 아래 자막 — 들은 말·답변
let wakeHeard = false;   // 이번에 깨어나 실제로 말을 들었는지 — 종료음은 그때만(오탐은 조용히)
let wakeReturnTo = "listen"; // 말이 끝나면: listen(후속 듣기) | standby(대기 중 폰 리모콘 답변) | thinking(확인 음성 뒤 결과 대기)
let wakeNextReturn = null;   // 다음 speak()의 wakeReturnTo를 미리 정한다 — 인사·확인 음성용
let wakeLastText = "";       // 처리 중인 사용자 발화 — 확인 음성 뒤 자막을 되돌릴 때
let wakeGreetToken = 0;      // 인사 대기 중에 대기 복귀·끄기가 일어나면 인사를 건너뛴다
const WAKE_GREET_DELAY_MS = 600; // 마이크를 놓은 뒤 인사까지 — 안드로이드 오디오 모드 전환 시간
let wakeInterimAt = 0;
let wakeTimer = null;
let wakeScreenLock = null;
let chimeCtx = null;

function wakeStatusText() {
  switch (wakeState) {
    case "arming": return "「헤이 포토」 준비 중… (처음엔 모델 내려받기)";
    case "gesture": return "화면을 한 번 누르면 「헤이 포토」 대기를 시작해요";
    case "standby": return "「헤이 포토」라고 부르거나 마이크를 누르세요";
    case "listening": return wakeCaption || "네, 말씀하세요";
    case "thinking": return wakeCaption ? `“${wakeCaption}” 알아보는 중…` : "알아보는 중…";
    case "speaking": return wakeCaption;
    default: return "마이크를 누르면 「헤이 포토」 대기를 시작해요";
  }
}

function setWakeState(s, caption) {
  wakeState = s;
  if (caption !== undefined) wakeCaption = caption;
  $("#wake-edge").dataset.state = s;
  const badge = $("#wake-badge");
  badge.hidden = s === "off";
  badge.dataset.state = s;
  badge.querySelector(".wb-text").textContent = wakeStatusText();
  renderVoiceUI();
}

async function armWake() {
  if (wakeState !== "off" && wakeState !== "gesture") return;
  permissionDenied = false;
  if (!chimeCtx) { try { chimeCtx = new AudioContext(); } catch (_) {} }
  if (chimeCtx && chimeCtx.state === "suspended") chimeCtx.resume().catch(() => {});
  setWakeState("arming", "");
  if (!window.PNWake) {
    // 모듈(wakeword.js)이 아직 안 불렸다 — 불리면 이어서, 끝내 안 불리면 알린다
    window.addEventListener("pnwake-ready", () => {
      if (listenMode !== "wake" || wakeState !== "arming") return;
      wakeState = "off";
      armWake();
    }, { once: true });
    setTimeout(() => {
      if (!window.PNWake && wakeState === "arming") {
        setWakeState("off");
        renderVoiceUI("웨이크워드 엔진을 불러오지 못했어요. 인터넷 연결을 확인하고 새로고침해 주세요.");
      }
    }, 20000);
    return;
  }
  try {
    await PNWake.arm({ onDetect: onWakeDetected, onError: onWakeError });
    if (listenMode !== "wake" || wakeState !== "arming") { PNWake.disarm(); return; } // 그새 바뀜
    acquireWakeScreenLock();
    setWakeState("standby", "");
    if (window.PNLive) PNLive.prepare();
  } catch (e) {
    if (e.message === "NEED_GESTURE") {
      // 새로고침 직후엔 터치 전까지 브라우저가 소리·마이크 처리를 막는다
      setWakeState("gesture");
      document.addEventListener("pointerdown", armWake, { once: true, capture: true });
      return;
    }
    setWakeState("off");
    if (e.name === "NotAllowedError") permissionDenied = true;
    renderVoiceUI(permissionDenied ? undefined : `웨이크워드를 켜지 못했어요: ${e.message}`);
  }
}

async function disarmWake() {
  clearTimeout(wakeTimer);
  document.removeEventListener("pointerdown", armWake, { capture: true });
  setWakeState("off", "");
  if (recognizing) { try { recog.abort(); } catch (_) {} }
  if (window.PNLive && PNLive.active) { liveStopping = true; PNLive.stop("off"); liveStopping = false; }
  duckSlideshow(false);
  releaseWakeScreenLock();
  if (window.PNWake) await PNWake.disarm();
  renderVoiceUI();
}

// 마이크를 눌러 부르지 않고 바로 깨운다
async function wakeUp() {
  await PNWake.pause();
  onWakeDetected();
}

let wakeCooldownUntil = 0;   // 대화가 막 끝난 뒤 잠깐은 깨지 않는다 — 종료 직후 16초 만에 또 깬 일(실사용 2026-12-07)
let wakeScore = null;        // 마지막 감지 점수(대화 기록에 남겨 기준 조정에 쓴다)
function onWakeDetected(det) {
  if (wakeState !== "standby") return;
  if (Date.now() < wakeCooldownUntil) { PNWake.resume().catch(onWakeError); return; }
  wakeScore = det && typeof det.confidence === "number" ? det.confidence : null;
  dashActivity(); // 대기 화면이 어두우면 다시 밝힌다
  wakeHeard = false;
  duckSlideshow(true);
  if (window.PNLive && PNLive.enabled()) { startLive(); return; }   // 3단계: Gemini Live 대화 — '띵'은 live.js가 바로 낸다
  chime("wake");
  wakeGreet();
}

// 브라우저 방식의 인사 — Live를 안 쓰거나 Live 연결에 실패했을 때
function wakeGreet() {
  if (!("speechSynthesis" in window)) { wakeListen(); return; }
  // 목소리로 대답한 뒤 듣기 시작 — 인사가 인식에 섞이지 않게 말이 끝난 다음에 마이크를 연다.
  // 안드로이드는 마이크를 쓰는 동안 오디오를 통화 모드로 돌린다. 웨이크워드 마이크를 막 놓은
  // 직후에 말하면 전환 중이라 소리가 안 날 수 있어, 알림음이 나는 동안 잠깐 기다렸다 말한다.
  setWakeState("speaking", "네, 말씀하세요.");
  const token = ++wakeGreetToken;
  setTimeout(() => {
    if (token !== wakeGreetToken || wakeState !== "speaking" || speaking) return; // 그새 취소됨
    wakeNextReturn = "listen";
    speak("네, 말씀하세요.");
  }, WAKE_GREET_DELAY_MS);
}

/* ---------------- 음성 대화 엔진: Gemini Live (이슈 #1 3단계 2번) ----------------
   깨어난 뒤 대화를 live.js(PNLive)에 맡긴다. 사진·화면 요청은 Gemini가 execute 도구로 넘기고, 여기서
   지금의 handleUtterance 경로(명령 목록·검색)로 실행한다. 그동안 speak()는 소리 대신 문구를 모은다.
   연결에 실패하면 이번 깨움은 브라우저 방식(인사 → 음성 인식)으로 이어 간다. */
let liveCapture = null;    // execute 실행 중 speak()로 나온 문구
let liveStopping = false;  // backToStandby가 직접 끝내는 중 — onEnd에서 또 대기 복귀하지 않게

async function liveExecute(utterance) {
  liveCapture = [];
  let data = null, said = "";
  try {
    data = await handleUtterance(utterance, "live");
    // 화면 명령은 따로 말로 답한다(앨범 열기처럼 비동기인 것도 있다) — 잠깐 기다려 모은다
    if (!data || data.intent === "action") {
      for (let i = 0; i < 15 && !liveCapture.length; i++) await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    said = (liveCapture || []).join(" ");
    liveCapture = null;
  }
  const results = (data && data.results) || [];
  const videos = results.filter((r) => r.type === "video").length;
  return {
    reply: (data && data.reply) || said || (data && data.intent === "action" ? "화면에서 실행했어요." : ""),
    count: data ? results.length : null, photos: results.length - videos, videos,
    intent: (data && data.intent) || (said ? "action" : null),
  };
}

function startLive() {
  clearTimeout(wakeTimer);
  setWakeState("listening", "듣고 있어요 — 말씀하세요");
  let liveSpoke = false;   // 연결 전에 실패했을 때 이미 말을 했는지
  PNLive.start({
    // '띵'은 깨우자마자 live.js가 낸다 — 연결되는 동안의 말은 모아 두었다가 보낸다
    onUser: (t) => {
      wakeHeard = true; dashActivity();
      // 알람이 울리는 중 "알람 종료", "꺼", "그만"이 들리면 AI 답을 기다리지 않고 바로 끈다(2026-12-29)
      if (window.PNAlarm && PNAlarm.ringing && /(종료|꺼|끄|그만|멈춰|정지|스톱|됐어|일어났)/i.test(t)) PNAlarm.stop();
      if (wakeState !== "thinking") setWakeState("listening", t);
    },
    onTool: (u) => setWakeState("thinking", u),
    onAiStart: () => setWakeState("speaking", ""),
    onAi: (t) => { if (wakeState === "speaking") setWakeState("speaking", t); },
    onAiDone: () => { if (wakeState === "speaking") setWakeState("listening", ""); },
    execute: liveExecute,
    onEnd: (reason, heard, spoke) => {
      if (reason === "fail") liveSpoke = spoke;
      if (reason === "fail" || liveStopping) return;   // 실패는 아래 catch가 대체한다
      // 잘못 깨어났다고 Gemini가 판단 — 종료음 없이 조용히 대기로
      wakeHeard = reason === "not_for_me" ? false : (wakeHeard || heard);
      wakeCooldownUntil = Date.now() + 4000;
      backToStandby();
    },
  }, { score: wakeScore }).catch((e) => {
    console.warn("Gemini Live 연결 실패 — 브라우저 방식으로", e);
    if (!["listening", "thinking", "speaking"].includes(wakeState)) return;   // 그새 끝남
    if (liveSpoke && "speechSynthesis" in window) {
      // 이미 말했는데 연결이 안 됐다 — 그 말은 잃었으니 다시 말해 달라고 하고 브라우저 방식으로 듣는다
      setWakeState("speaking", WAKE_RETRY_TEXT);
      wakeNextReturn = "listen";
      speak(WAKE_RETRY_TEXT);
      return;
    }
    wakeGreet();
  });
}

// 명령을 받았다는 짧은 확인 — 결과 음성이 오면 끊기고 그 답으로 바뀐다
function wakeAckText(text) {
  const t = text.replace(/\s/g, "");
  if (/(만들|추가|넣어|저장|지워|삭제|빼|옮겨|바꿔|정리|켜|꺼|시작|멈춰)/.test(t)) return "네, 진행할게요.";
  if (/(찾|보여|검색|골라|모아)/.test(t)) return "네, 찾아볼게요.";
  return "네, 알아볼게요.";
}

/* 듣기 한 번(이슈 #3) — 첫 명령이 인식되지 않아 6초 뒤 조용히 대기로 돌아가고, 다시 불러 '네, 말씀하세요'가
   또 나오던 문제. 고친 점:
   - 듣기 시간은 음성 인식이 실제로 켜진 때(onstart)부터 센다. 안드로이드 음성 인식은 오래 쉬다 처음 켜면 준비에
     몇 초가 걸릴 수 있다(두 번째는 바로 된다). 켜지기를 최대 WAKE_START_WAIT_MS까지 기다린다
   - 말하는 중(speechstart~speechend)과 그 뒤 잠깐은 끊지 않는다(상한 WAKE_MAX_LISTEN_MS)
   - 말을 들었는데 결과가 없으면 '잘 못 들었어요'라고 말하고 한 번 더 듣는다. 아무 말도 없었으면(오탐) 조용히 대기
   - 듣기마다 음성 인식 이벤트를 진단 기록(kind: stt)으로 남긴다 */
const WAKE_START_WAIT_MS = 8000;
const WAKE_SPEECH_GRACE_MS = 2500;
const WAKE_MAX_LISTEN_MS = 20000;
const WAKE_RETRY_TEXT = "잘 못 들었어요. 다시 한 번 말씀해 주세요.";
let wakeWin = null;          // 지금 듣기 — {t0, startedAt, speechAt, speechEndAt, inSpeech, retried, events}
let wakeRetryNext = false;   // 다음 듣기는 '다시 말씀해 주세요' 뒤의 재시도 — 또 실패하면 대기로

function wakeListen() {
  setWakeState("listening", "");
  wakeInterimAt = 0;
  wakeWin = { t0: Date.now(), startedAt: 0, speechAt: 0, speechEndAt: 0, inSpeech: false,
              retried: wakeRetryNext, events: [] };
  wakeRetryNext = false;
  clearTimeout(wakeTimer);
  wakeTimer = setTimeout(wakeTimeout, WAKE_START_WAIT_MS);   // 켜지면 onstart에서 WAKE_LISTEN_MS로 다시 잡는다
  startWakeRecognition();
}

// 음성 인식 이벤트 — 듣는 중일 때만 기록하고 시간을 조정한다
function wakeRecogEvent(name, extra) {
  if (wakeState !== "listening" || !wakeWin) return;
  const w = wakeWin;
  const now = Date.now();
  if (w.events.length < 30) w.events.push(extra ? [now - w.t0, name, extra] : [now - w.t0, name]);
  if (name === "start" && !w.startedAt) {
    w.startedAt = now;
    clearTimeout(wakeTimer);
    wakeTimer = setTimeout(wakeTimeout, WAKE_LISTEN_MS);
  } else if (name === "audiostart" && !w.audioAt) {
    // 이제 말해도 된다는 신호 — 짧은 '띵'과 자막. 그 전에 말하면 앞말이 잘린다(태블릿 기록)
    w.audioAt = now;
    chime("listen");
    if (!wakeInterimAt) setWakeState("listening", "듣고 있어요 — 말씀하세요");
  } else if (name === "speechstart") {
    w.speechAt = w.speechAt || now;
    w.inSpeech = true;
  } else if (name === "speechend" || (name === "end" && w.inSpeech)) {
    // speechend 없이 인식이 끝나도 말은 끝난 것으로 본다(안 그러면 상한까지 '말하는 중'으로 남는다)
    w.inSpeech = false;
    w.speechEndAt = now;
  }
}

function wakeLogWindow(outcome, text) {
  const w = wakeWin;
  if (!w) return;
  const rel = (t) => (t ? t - w.t0 : null);
  fetch("/api/wakeword/poc-result", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ result: {
      kind: "stt", outcome, retried: w.retried, start_ms: rel(w.startedAt), speech_ms: rel(w.speechAt),
      speech_end_ms: rel(w.speechEndAt), audio_ms: rel(w.audioAt), last_interim: w.lastInterim || null,
      total_ms: Date.now() - w.t0, events: w.events,
      text: text || null,
    } }),
  }).catch(() => {});
}

function startWakeRecognition() {
  if (wakeState !== "listening" || recognizing) return;
  if (!recog) recog = initRecognition();
  recog.continuous = false; // 한 발화씩 — 모바일 크롬의 중복 인식 버그 회피
  try { recog.start(); } catch (_) { setTimeout(startWakeRecognition, 300); }
}

function wakeTimeout() {
  if (wakeState !== "listening" || !wakeWin) return;
  const w = wakeWin;
  const now = Date.now();
  // 말하는 도중이거나 막 끝났으면(결과를 기다리는 중) 끊지 않는다 — 상한까지
  const busy = w.inSpeech || now - wakeInterimAt < 1500
    || (w.speechEndAt && now - w.speechEndAt < WAKE_SPEECH_GRACE_MS);
  if (busy && now - w.t0 < WAKE_MAX_LISTEN_MS) { wakeTimer = setTimeout(wakeTimeout, 700); return; }
  const heard = w.speechAt > 0 || wakeInterimAt > 0;
  if (heard && !w.retried && "speechSynthesis" in window) {
    wakeLogWindow("heard-retry");
    wakeRetryNext = true;           // 다시 말씀해 주세요 → 한 번 더 듣기
    wakeNextReturn = "listen";
    speak(WAKE_RETRY_TEXT);
    return;
  }
  wakeLogWindow(heard ? "heard-giveup" : w.startedAt ? "silence" : "never-started");
  backToStandby();
}

function onWakeUtterance(text, how) {
  if (wakeState !== "listening") return;
  wakeLogWindow(how === "interim" ? "interim-used" : "result", text);
  wakeHeard = true;
  clearTimeout(wakeTimer);
  if (WAKE_DISMISS.test(text.replace(/\s/g, ""))) {
    addMsg(text, "user");
    backToStandby();
    return;
  }
  wakeLastText = text;
  setWakeState("thinking", text);
  wakeTimer = setTimeout(() => { if (wakeState === "thinking") wakeListen(); }, WAKE_THINK_MS);
  handleUtterance(text);
  // 화면 명령은 대개 바로 답한다("슬라이드쇼를 시작할게요"). 잠깐 기다려도 답이 없으면
  // (AI 검색·서버 작업) 받았다고 짧게 말해 둔다.
  setTimeout(() => {
    if (wakeState !== "thinking" || speaking || wakeLastText !== text) return;
    wakeNextReturn = "thinking";
    speak(wakeAckText(text));
  }, 350);
}

// speak()가 부른다 — 깨어 있으면 '말하는 중'으로, 대기 중(폰 리모콘 답변)이면 감지를 잠시 멈춘다
function wakeOnSpeakStart(text) {
  if (!["standby", "listening", "thinking", "speaking"].includes(wakeState)) { wakeNextReturn = null; return; }
  clearTimeout(wakeTimer);
  if (wakeNextReturn) {
    wakeReturnTo = wakeNextReturn; // 인사·확인 음성
    wakeNextReturn = null;
  } else if (wakeState === "standby") {
    wakeReturnTo = "standby";
    wakeHeard = false;
    PNWake.pause(); // 자기 답변 소리에 깨지 않게
  } else {
    wakeReturnTo = "listen"; // 명령의 결과 답변 — 끝나면 후속 말을 듣는다
  }
  if (recognizing) { try { recog.abort(); } catch (_) {} }
  setWakeState("speaking", text);
}

function wakeOnSpeakEnd() {
  if (wakeState !== "speaking" || speaking) return;
  if (wakeReturnTo === "standby") backToStandby();
  else if (wakeReturnTo === "thinking") {
    // 확인 음성은 끝났고 결과는 아직 — 처리 중으로 돌아가 기다린다(상한 뒤엔 후속 듣기)
    setWakeState("thinking", wakeLastText);
    wakeTimer = setTimeout(() => { if (wakeState === "thinking") wakeListen(); }, WAKE_THINK_MS);
  } else wakeListen();
}

async function backToStandby() {
  if (wakeState === "off") return;
  clearTimeout(wakeTimer);
  if (window.PNLive && PNLive.active) { liveStopping = true; PNLive.stop("user"); liveStopping = false; }
  if (recognizing) { try { recog.abort(); } catch (_) {} }
  const talked = wakeHeard;
  wakeHeard = false;
  wakeRetryNext = false;   // '다시 말씀해 주세요' 도중에 끝났으면 다음 부름에 넘기지 않는다
  setWakeState("standby", "");
  duckSlideshow(false);
  if (talked) chime("end");
  if (window.PNLive) PNLive.prepare();   // 다음 깨움을 위해 토큰·멘트를 미리
  try { await PNWake.resume(); } catch (e) { onWakeError(e); }
}

// 웨이크워드 마이크·모델 오류 — 권한 거부면 끄고, 그 밖엔(마이크 끊김 등) 잠시 뒤 다시 시도
function onWakeError(e) {
  if (wakeState === "off") return;
  console.warn("웨이크워드 오류", e);
  if (e && e.name === "NotAllowedError") {
    permissionDenied = true;
    disarmWake();
    return;
  }
  setTimeout(() => {
    if (wakeState === "standby" && !PNWake.listening) PNWake.resume().catch(onWakeError);
  }, 3000);
}

// 깨어 있는 동안 슬라이드쇼 동영상 소리를 줄여 말이 잘 들리게
function duckSlideshow(on) {
  const v = $("#ss-video");
  if (v) v.volume = on ? 0.15 : 1;
}

// 짧은 알림음 — 깨어남(올라감) / 대화 끝(내려감). 색만으로 구분하지 않도록 소리도 쓴다.
function chime(kind) {
  if (!chimeCtx) return;
  try {
    const t0 = chimeCtx.currentTime;
    // wake: 깨어남(올라감) / listen: 이제 말하세요(짧게 한 번) / end: 대화 끝(내려감)
    const notes = kind === "wake" ? [660, 880] : kind === "listen" ? [1046] : [880, 587];
    notes.forEach((f, i) => {
      const o = chimeCtx.createOscillator();
      const g = chimeCtx.createGain();
      const s = t0 + i * 0.11;
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, s);
      g.gain.exponentialRampToValueAtTime(0.18, s + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, s + 0.16);
      o.connect(g).connect(chimeCtx.destination);
      o.start(s);
      o.stop(s + 0.18);
    });
  } catch (_) { /* 소리 실패는 동작과 무관 */ }
}

// 대기 중엔 화면이 꺼지면 안 된다 — 안드로이드 크롬은 화면이 꺼지면 마이크가 끊긴다
async function acquireWakeScreenLock() {
  try { wakeScreenLock = await navigator.wakeLock?.request("screen"); } catch (_) { wakeScreenLock = null; }
}
function releaseWakeScreenLock() {
  wakeScreenLock?.release().catch(() => {});
  wakeScreenLock = null;
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden || wakeState === "off") return;
  acquireWakeScreenLock(); // 탭을 다녀오면 Wake Lock이 풀린다
  if (wakeState === "standby" && window.PNWake && !PNWake.listening) {
    PNWake.resume().catch(onWakeError);
  }
});

renderVoiceUI();
if (listenMode === "wake") armWake(); // 새로고침 뒤에도 대기 — 터치가 필요하면 안내한다

$("#chat-form").onsubmit = (e) => {
  e.preventDefault();
  const input = $("#chat-input");
  const text = input.value.trim();
  if (!text) return;
  input.value = "";
  handleUtterance(text, "text");
};

addMsg("안녕하세요! 사진을 자연어로 찾고, 음성으로 앨범·슬라이드쇼까지 조작할 수 있는 PhotoNest AI입니다.", "ai");
