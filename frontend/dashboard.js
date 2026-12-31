/* PhotoNest AI — 대기 화면 대시보드 (이슈 #2, 설계: claudedocs/standby-dashboard.md)
   아무도 안 쓰면 오늘의 추천 사진을 전체 화면으로 롤링하고 시계·날짜·서울 날씨·다음 공휴일을 겹쳐 보인다.
   - 들어가기: 5분 미사용 자동 / 메뉴 버튼 / 음성("대시보드 보여줘")
   - 밝기: 들어온 지 10분이 지나면 어둡게(낮엔 사진을 어둡게, 밤 23~7시엔 시계만).
     터치·음성·'헤이 포토'가 오면 다시 밝게. 화면은 끄지 않는다(끄면 크롬이 마이크를 끊는다)
   - 나가기: 밝을 때 터치 → 원래 화면, 어두울 때 첫 터치는 밝히기만. 음성 명령을 하면 닫고 그 화면으로
   - 카메라 사람 감지는 2단계 */

// 시간 설정 — 설정 창 '대기 화면'에서 바꾸고 이 기기(localStorage)에만 저장한다
const DASH_DEFAULTS = { idle: 5, dim: 10, roll: 30 };          // 안 쓰면 N분 뒤 열기, 열린 뒤 N분 지나면 어둡게, N초마다 사진
const DASH_LIMITS = { idle: [1, 120], dim: [1, 240], roll: [5, 600] };
function dashClampConfig(c) {
  const out = {};
  for (const k of Object.keys(DASH_DEFAULTS)) {
    const v = Math.round(Number(c && c[k]));
    const [lo, hi] = DASH_LIMITS[k];
    out[k] = Number.isFinite(v) && v > 0 ? Math.min(hi, Math.max(lo, v)) : DASH_DEFAULTS[k];
  }
  // 사진 출처 — 기본은 오늘의 추천. 'album'이면 고른 앨범의 사진(앨범이 비면 서버가 추천으로 돌아간다)
  const album = parseInt(c && c.album, 10);
  out.album = Number.isFinite(album) && album > 0 ? album : null;
  out.source = c && c.source === "album" && out.album ? "album" : "recommend";
  // 카메라 사람 감지·주변 밝기(실험, presence.js) — 기본은 끔(카메라는 켜는 사람이 고른다)
  out.camera = !!(c && (c.camera === true || c.camera === "true"));
  out.autoLight = !!(c && (c.autoLight === true || c.autoLight === "true"));
  return out;
}
function dashGetConfig() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem("pn-dash") || "{}"); } catch (_) {}
  return dashClampConfig(saved);
}
// 서버 설정과 맞춘다(2026-12-29) — 설정이 브라우저마다 따로라 액자 앱으로 옮기자 카메라가 꺼진 채 돌았다.
// 서버에 있으면 그걸 쓰고, 없으면(처음) 이 기기 설정을 서버로 올린다
async function dashSyncConfig() {
  try {
    const server = await (await fetch("/api/dashboard/config", { cache: "no-store" })).json();
    let local = null;
    try { local = localStorage.getItem("pn-dash"); } catch (_) {}
    if (server && Object.keys(server).length) {
      if (JSON.stringify(dashClampConfig(server)) !== JSON.stringify(dashGetConfig())) dashSetConfig(server, false);
    } else if (local) {
      fetch("/api/dashboard/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: local }).catch(() => {});
    }
  } catch (_) { /* 서버가 잠깐 없을 때 — 이 기기 설정으로 */ }
}
document.addEventListener("DOMContentLoaded", dashSyncConfig);

function dashSetConfig(c, toServer = true) {
  const cfg = dashClampConfig(c);
  try { localStorage.setItem("pn-dash", JSON.stringify(cfg)); } catch (_) {}
  if (toServer) {
    fetch("/api/dashboard/config", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cfg) }).catch(() => {});
  }
  dashFetchedAt = 0; // 출처가 바뀌었을 수 있다 — 다음에 다시 받는다
  if (dashOpen) {   // 열려 있으면 사진 간격·출처·카메라를 바로 바꾼다
    clearInterval(dashTimers.roll);
    dashTimers.roll = setInterval(dashNextPhoto, cfg.roll * 1000);
    dashLoad();
    presenceStop();
    dashSetShade(0);
    if (cfg.camera || cfg.autoLight) presenceStart(cfg);
  }
  return cfg;
}
const DASH_REFRESH_MS = 30 * 60 * 1000;  // 날씨·추천 다시 받기
const DASH_FINAL_RETRY_MS = 30 * 1000;   // 서버가 더 나은 추천 목록을 계산 중이면 이만큼 뒤 다시
const DASH_SHIFT_MS = 3 * 60 * 1000;     // 잔상 방지 — 정보 위치를 조금씩 옮긴다
const DASH_NIGHT_FROM = 23, DASH_NIGHT_TO = 7;

let dashOpen = false;
let dashDim = false;
let dashData = null;
let dashFetchedAt = 0;
let dashIdx = -1;
let dashLayer = 0;
let dashBrightAt = 0;
let dashLock = null;
// 화면 켜짐 유지 상태 — 센서 기록에 함께 남겨 화면이 꺼진 원인을 가른다(2026-12-12: 대시보드가 하루를 못 버팀)
let dashLockState = "none";   // held | released | denied:<이름> | unsupported | none
let dashLockReleases = 0;     // 대시보드가 열린 동안 시스템이 풀어 버린 횟수
let dashShown = 0;            // 이 페이지에서 보여 준 사진 수 — 크롬이 꺼지는 게 장수에 따른 것인지 가른다(2026-12-27)
function dashLockInfo() { return { wakelock: dashLockState, lock_releases: dashLockReleases, photos_shown: dashShown }; }
let dashLastActivity = Date.now();
const dashTimers = {};

const dashEl = (() => {
  const el = document.createElement("div");
  el.id = "dashboard";
  el.hidden = true;
  el.innerHTML = `
    <img class="dash-photo" alt=""><img class="dash-photo" alt="">
    <div class="dash-info">
      <div class="dash-left">
        <div class="dash-time"></div>
        <div class="dash-date"></div>
        <div class="dash-reason"></div>
      </div>
      <div class="dash-right">
        <div class="dash-weather"></div>
        <div class="dash-weather2"></div>
        <div class="dash-holiday"></div>
      </div>
    </div>
    <div class="dash-night-clock"></div>
    <div class="dash-shade"></div>`;
  document.body.appendChild(el);
  return el;
})();
const dashQ = (sel) => dashEl.querySelector(sel);

function isDashboardOpen() { return dashOpen; }

// 주변이 어두우면 대시보드 위에 검은 막을 덮는다(0~1) — 웹에서는 화면 밝기 자체를 바꿀 수 없다
function dashSetShade(v) {
  dashQ(".dash-shade").style.opacity = String(Math.max(0, Math.min(0.8, v || 0)));
}

function dashIsNight(d = new Date()) {
  const h = d.getHours();
  return h >= DASH_NIGHT_FROM || h < DASH_NIGHT_TO;
}

// 시계만 보이는 밤 모드를 쓸지 — '주변 밝기에 맞추기'가 켜져 있고 카메라 값이 있으면 실제로 방이 어두운지로,
// 아니면 시간(23~7시)으로. 실측에서 23~01시에도 불을 켜 두는 날이 있었다(시간만으로는 그때도 시계만 나왔다)
function dashIsDark() {
  if (typeof presState !== "undefined" && presState === "on" && typeof presLuma === "number"
      && dashGetConfig().autoLight) {
    return presLuma < PRES_DARK_LUMA;
  }
  return dashIsNight();
}

function dashApplyMode() {
  const night = dashIsDark();
  dashEl.classList.toggle("dim", dashDim && !night);
  dashEl.classList.toggle("night", dashDim && night);
}

// 사람이 쓰고 있다는 신호(터치·음성·웨이크워드) — 대시보드가 어두우면 다시 밝힌다
function dashActivity() {
  dashLastActivity = Date.now();
  if (dashOpen && dashDim) {
    dashDim = false;
    dashBrightAt = Date.now();
    dashApplyMode();
  }
}

function dashTick() {
  const now = new Date();
  const time = now.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
  dashQ(".dash-time").textContent = time;
  dashQ(".dash-night-clock").textContent = time;
  dashQ(".dash-date").textContent =
    now.toLocaleDateString("ko-KR", { month: "long", day: "numeric", weekday: "long" });
  if (!dashDim && Date.now() - dashBrightAt >= dashGetConfig().dim * 60 * 1000) dashDim = true;
  dashApplyMode();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  if (Date.now() - dashFetchedAt > DASH_REFRESH_MS || (dashData && dashData.date !== today)) dashLoad();
}

async function dashLoad() {
  dashFetchedAt = Date.now(); // 실패해도 매초 다시 부르지 않게
  let data;
  try {
    const cfg = dashGetConfig();
    data = await api.get(cfg.source === "album" ? `/api/dashboard?album=${cfg.album}` : "/api/dashboard");
  } catch (_) {
    return; // 직전 데이터로 계속
  }
  // 목록이 바뀌었는지는 사진 id로 본다 — 빠른 목록과 최종 목록은 장수가 같을 수 있다
  const sig = (d) => (d.photos || []).map((p) => p.id).join(",");
  const changed = !dashData || dashData.date !== data.date || sig(dashData) !== sig(data);
  dashData = data;
  dashRenderInfo();
  if (changed) {
    dashIdx = -1;
    // 보이는 사진이 있으면 그대로 두고 다음 차례부터 새 목록으로(갑자기 바뀌지 않게)
    if (!dashEl.querySelector(".dash-photo.show")) dashNextPhoto();
  }
  // 서버가 날씨 맞춤·비슷한 사진 거르기를 계산 중이면 잠시 뒤 최종 목록을 받는다
  clearTimeout(dashTimers.retry);
  if (data.photos_final === false && dashOpen) dashTimers.retry = setTimeout(dashLoad, DASH_FINAL_RETRY_MS);
}

function dashRenderInfo() {
  const w = dashData && dashData.weather;
  dashQ(".dash-weather").textContent = w ? `${w.icon} 서울 ${w.temp}°` : "";
  dashQ(".dash-weather2").textContent = w
    ? `${w.desc} · 최고 ${w.max}° 최저 ${w.min}°` + (w.pop != null ? ` · 강수 ${w.pop}%` : "")
    : "";
  const h = dashData && dashData.holiday;
  let ht = "";
  if (h) {
    const [, m, d] = h.date.split("-").map(Number);
    ht = h.days === 0 ? `오늘은 ${h.name}` : `다음 공휴일 ${m}월 ${d}일 ${h.name} · ${h.days}일 뒤`;
  }
  dashQ(".dash-holiday").textContent = ht;
}

function dashNextPhoto() {
  const photos = (dashData && dashData.photos) || [];
  const imgs = dashEl.querySelectorAll(".dash-photo");
  if (!photos.length) {
    imgs.forEach((im) => im.classList.remove("show"));
    dashQ(".dash-reason").textContent = "";
    return;
  }
  dashIdx = (dashIdx + 1) % photos.length;
  const p = photos[dashIdx];
  const next = imgs[1 - dashLayer];
  next.onload = () => {
    if (!dashOpen) return;
    // 가로로 넓은 사진은 화면을 꽉 채우고, 세로·정사각 사진은 잘리지 않게 전체를 보인다
    next.style.objectFit = p.width && p.height && p.width / p.height >= 1.2 ? "cover" : "contain";
    next.classList.add("show");
    dashShown++;
    imgs[dashLayer].classList.remove("show");
    dashLayer = 1 - dashLayer;
    dashQ(".dash-reason").textContent = p.reason || "";
  };
  next.onerror = () => { if (dashOpen && photos.length > 1) setTimeout(dashNextPhoto, 500); };
  // 화면 크기로 줄인 사진 — 원본을 30초마다 그리면 크롬이 약 12시간 25분째에 꺼졌다(2026-12-27, backend/dashboard.py)
  next.src = `/api/dashboard/photo/${encodeURIComponent(p.id)}.jpg`;
}

function dashShift() {
  const dx = Math.round(Math.random() * 20 - 10);
  const dy = Math.round(Math.random() * 16 - 8);
  dashQ(".dash-info").style.transform = `translate(${dx}px, ${dy}px)`;
  dashQ(".dash-night-clock").style.transform = `translate(calc(-50% + ${dx * 3}px), calc(-50% + ${dy * 3}px))`;
}

async function dashAcquireLock() {
  if (!navigator.wakeLock) { dashLockState = "unsupported"; return; }
  if (dashLock && !dashLock.released) return;
  try {
    const lock = await navigator.wakeLock.request("screen");
    dashLock = lock;
    dashLockState = "held";
    // 시스템이 중간에 풀면(절전 모드·배터리 부족 등) 다시 요청한다 — 예전엔 탭을 다녀올 때만 다시 받아서,
    // 한 번 풀리면 화면 자동 꺼짐이 그대로 동작했다
    lock.addEventListener("release", () => {
      if (dashLock !== lock) return;   // 우리가 닫으며 푼 것
      dashLockState = "released";
      dashLockReleases++;
      if (dashOpen && !document.hidden) setTimeout(dashAcquireLock, 1000);
    });
  } catch (e) {
    dashLock = null;
    dashLockState = "denied:" + (e && e.name ? e.name : "error");   // 예: NotAllowedError(절전 모드)
  }
}
// 1분마다 확인 — 풀렸거나 거절됐던 것을 다시 시도한다
setInterval(() => { if (dashOpen && !document.hidden && (!dashLock || dashLock.released)) dashAcquireLock(); }, 60 * 1000);

function openDashboard() {
  if (dashOpen) { dashActivity(); return; }
  if (!$("#slideshow").hidden) stopSlideshow();
  if (lbIndex >= 0) closeLightbox();
  dashOpen = true;
  dashDim = false;
  dashBrightAt = Date.now();
  dashEl.hidden = false;
  dashApplyMode();
  dashTick();
  if (dashData) { dashRenderInfo(); dashIdx = -1; dashNextPhoto(); }
  dashLoad();
  dashTimers.tick = setInterval(dashTick, 1000);
  dashTimers.roll = setInterval(dashNextPhoto, dashGetConfig().roll * 1000);
  dashTimers.shift = setInterval(dashShift, DASH_SHIFT_MS);
  dashAcquireLock();
  const cfg = dashGetConfig();
  if (cfg.camera || cfg.autoLight) presenceStart(cfg);   // 대시보드가 열려 있는 동안만 카메라
}

function closeDashboard() {
  if (!dashOpen) return;
  dashOpen = false;
  dashEl.hidden = true;
  Object.values(dashTimers).forEach(clearInterval);
  const lock = dashLock;
  dashLock = null;        // 먼저 비워 release 이벤트가 '시스템이 풀었다'로 세지 않게
  lock?.release().catch(() => {});
  dashLockState = "none";
  dashLastActivity = Date.now();
  presenceStop();
  dashSetShade(0);
}

// 어두울 때 첫 터치는 밝히기만, 밝을 때 터치는 닫기. click에서 처리해야 닫힌 뒤
// 같은 터치가 아래 화면의 버튼을 누르지 않는다.
dashEl.addEventListener("click", (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (dashDim) dashActivity();
  else closeDashboard();
});

// 화면 어디든 만지면 '쓰는 중' — 대시보드 바깥 화면에서의 활동
["pointerdown", "keydown", "wheel"].forEach((ev) =>
  document.addEventListener(ev, () => { if (!dashOpen) dashLastActivity = Date.now(); },
    { capture: true, passive: true }));

// 자동 진입 — 무언가 진행 중이면(슬라이드쇼·동영상·대화·창) 들어가지 않는다
function dashCanAutoOpen() {
  if (!$("#slideshow").hidden) return false;
  if (!$("#settings-modal").hidden || !$("#album-modal").hidden) return false;
  if ([...document.querySelectorAll("video")].some((v) => !v.paused && !v.ended)) return false;
  if ("speechSynthesis" in window && speechSynthesis.speaking) return false;
  if (typeof wakeState !== "undefined" && ["listening", "thinking", "speaking"].includes(wakeState)) return false;
  if (typeof recognizing !== "undefined" && recognizing) return false;
  return true;
}
setInterval(() => {
  if (!dashOpen && Date.now() - dashLastActivity >= dashGetConfig().idle * 60 * 1000
      && dashCanAutoOpen()) openDashboard();
}, 10 * 1000);

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && dashOpen) dashAcquireLock(); // 탭을 다녀오면 Wake Lock이 풀린다
});

// 오래 연 페이지 새로 열기(2027-01-01, 이슈 #2) — 크롬·액자 앱 모두 페이지 나이 약 745.6분에 앱째 꺼졌다
// (멈춤·화면 엔진 죽음 기록 없음). 2^31 ÷ 48,000Hz = 745.65분 — 한 번 만들고 닫지 않는 48kHz 오디오
// (웨이크워드·띵·알람)의 프레임 수가 32비트를 넘는 순간으로 본다. 새로고침하면 오디오가 모두 새로 만들어진다.
// 6시간이 지나면 조용할 때(대시보드, 10분간 손대지 않음) 새로고침. 사람이 계속 있어 조용할 때가 없으면 11시간째엔
// 대화·알람만 피해서 한다. 새로고침 뒤 대시보드를 바로 다시 연다.
const DASH_FRESHEN_MS = 6 * 60 * 60 * 1000;
const DASH_FRESHEN_FORCE_MS = 11 * 60 * 60 * 1000;
setInterval(() => {
  const age = performance.now();
  if (age < DASH_FRESHEN_MS || document.hidden) return;
  if (age < DASH_FRESHEN_FORCE_MS && (!dashOpen || Date.now() - dashLastActivity < 10 * 60 * 1000)) return;
  if (!dashCanAutoOpen() || (window.PNAlarm && PNAlarm.ringing) || (window.PNLive && PNLive.active)) return;
  try { if (dashOpen) sessionStorage.setItem("pn-reopen-dash", "1"); } catch (_) {}
  if (typeof presBeacon === "function") presBeacon("refresh");
  location.reload();
}, 60 * 1000);
document.addEventListener("DOMContentLoaded", () => {
  let reopen = false;
  try { reopen = sessionStorage.getItem("pn-reopen-dash") === "1"; sessionStorage.removeItem("pn-reopen-dash"); } catch (_) {}
  if (reopen) setTimeout(openDashboard, 1500);
});

$("#dashboard-btn").onclick = () => openDashboard();
