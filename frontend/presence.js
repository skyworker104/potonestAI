/* PhotoNest AI — 대시보드 카메라 사람 감지·주변 밝기 (이슈 #2 3단계, 설계: claudedocs/standby-dashboard.md)
   대시보드가 열려 있는 동안만 앞 카메라를 켠다. 영상은 이 브라우저 안에서 64×48 흑백으로만 보고
   저장·전송하지 않는다 — 서버에는 기준을 맞추려고 5분마다 수치(밝기·움직임)만 보낸다.
   - 사람 감지: 0.5초마다 이전 화면과 비교, 바뀐 칸이 3%를 넘는 일이 최근 4번 중 2번 이상이면 '사람이 왔다' →
     대시보드를 밝힌다(5초에 한 번까지).
     사진이 바뀔 때 화면 빛으로 방 전체가 밝아지는 건 움직임이 아니다 — 화면 전체 평균을 빼고 비교한다.
   - 주변 밝기(실험): 화면 밝기를 웹에서 바꿀 수는 없다. 카메라 영상의 평균 밝기로 방이 어두운지 짐작해
     대시보드 위 검은 막(.dash-shade)의 진하기를 바꾼다. 카메라가 노출을 스스로 맞춰 대략값이라 실측으로 기준을 맞춘다. */

const PRES_W = 64, PRES_H = 48;
const PRES_TICK_MS = 500;
const PRES_PIXEL_DIFF = 25;        // 한 칸이 이만큼 바뀌면 '바뀐 칸'
// 바뀐 칸이 이 비율을 넘으면 움직임. 태블릿 실측(2026-12-05~06, 5분 기록 185개): 아무도 없을 땐 대부분 0.025 이하,
// 사람이 있을 땐 대개 0.1 이상. 0.03일 때 밝은 오전에 0.035~0.046으로 아슬아슬하게 감지된 구간이 있어 0.05로 올렸다
const PRES_MOTION_FRAC = 0.05;
// 최근 PRES_WINDOW번 중 PRES_HITS번 이상 움직이면 사람으로 본다. '연속 2번'은 너무 엄격했다 —
// 천천히 움직이면 0.5초 간격 비교에서 움직임·정지가 번갈아 나온다(가짜 카메라 시험에서 확인). 한 번 튀는 잡음은 무시.
const PRES_WINDOW = 4;
const PRES_HITS = 2;
const PRES_COOLDOWN_MS = 5000;     // 한 번 알리면 이만큼은 다시 알리지 않는다
const PRES_REPORT_MS = 5 * 60 * 1000;
// 주변 밝기 → 검은 막 진하기 (영상 평균 밝기 0~255). 태블릿 실측: 불 켠 방 약 78~168, 불 끈 새벽 약 10~25
// (카메라가 노출을 최대로 올려도 이 정도라 어두운 방은 분명히 갈린다). 노출값은 빛과 상관없이 바뀌어 쓰지 않는다
const PRES_LIGHT_STEPS = [[40, 0.5], [75, 0.25], [Infinity, 0]];
const PRES_DARK_LUMA = 40;          // 이보다 어두우면 '불 끈 방' — 어둡게 될 때 시계만(밤 모드)

let presStream = null;
let presVideo = null;
let presCtx = null;
let presPrev = null;
let presTimer = null;
let presReportTimer = null;
let presHits = 0;
let presLuma = null;               // 평균 밝기(지수 평균)
let presLastFrac = 0;              // 직전 비교에서 바뀐 칸 비율 — 진단용
let presRecent = [];               // 최근 비교들의 움직임 여부
let presLastSeen = 0;
let presStats = { motionMax: 0, presence: 0 };
let presState = "off";             // off | starting | on | denied | error

async function presenceStart(opts) {
  if (presStream || presState === "starting") return;
  if (!navigator.mediaDevices?.getUserMedia) { presState = "error"; return; }
  presState = "starting";
  try {
    presStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 5, max: 10 } },
      audio: false,
    });
  } catch (e) {
    presState = e && e.name === "NotAllowedError" ? "denied" : "error";
    presStream = null;
    return;
  }
  if (!isDashboardOpen()) { presenceStop(); return; }   // 권한을 묻는 사이 닫혔으면 바로 끈다
  presVideo = document.createElement("video");
  presVideo.muted = true;
  presVideo.playsInline = true;
  presVideo.srcObject = presStream;
  try { await presVideo.play(); } catch (_) {}
  const canvas = document.createElement("canvas");
  canvas.width = PRES_W;
  canvas.height = PRES_H;
  presCtx = canvas.getContext("2d", { willReadFrequently: true });
  presPrev = null;
  presHits = 0;
  presRecent = [];
  presStats = { motionMax: 0, presence: 0 };
  presState = "on";
  presTimer = setInterval(() => presTick(opts), PRES_TICK_MS);
  presReportTimer = setInterval(() => presReport(opts), PRES_REPORT_MS);
}

function presenceStop() {
  clearInterval(presTimer);
  clearInterval(presReportTimer);
  presTimer = presReportTimer = null;
  if (presStream) presStream.getTracks().forEach((t) => t.stop());
  presStream = null;
  if (presVideo) presVideo.srcObject = null;
  presVideo = null;
  presPrev = null;
  if (presState !== "denied") presState = "off";
}

function presTick(opts) {
  if (!presVideo || presVideo.readyState < 2) return;
  presCtx.drawImage(presVideo, 0, 0, PRES_W, PRES_H);
  const px = presCtx.getImageData(0, 0, PRES_W, PRES_H).data;
  const n = PRES_W * PRES_H;
  const gray = new Uint8Array(n);
  let sum = 0;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const g = (px[j] * 77 + px[j + 1] * 150 + px[j + 2] * 29) >> 8;
    gray[i] = g;
    sum += g;
  }
  const mean = sum / n;
  presLuma = presLuma == null ? mean : presLuma * 0.9 + mean * 0.1;

  if (presPrev) {
    // 화면 전체 평균 변화(화면 빛·자동 노출)를 빼고 칸별로 비교한다
    const shift = mean - presPrev.mean;
    let changed = 0;
    for (let i = 0; i < n; i++) {
      if (Math.abs(gray[i] - presPrev.gray[i] - shift) > PRES_PIXEL_DIFF) changed++;
    }
    const frac = changed / n;
    presLastFrac = frac;
    if (frac > presStats.motionMax) presStats.motionMax = frac;
    presRecent.push(frac > PRES_MOTION_FRAC);
    if (presRecent.length > PRES_WINDOW) presRecent.shift();
    presHits = presRecent.filter(Boolean).length;
    if (presHits >= PRES_HITS && opts.camera && Date.now() - presLastSeen > PRES_COOLDOWN_MS) {
      presLastSeen = Date.now();
      presStats.presence++;
      dashActivity();          // 사람이 왔다 — 어두우면 밝히고, 밝으면 어둡게 될 때까지의 시간을 늘린다
    }
  }
  presPrev = { gray, mean };
  if (opts.autoLight) dashSetShade(presShadeFor(presLuma));
}

function presShadeFor(luma) {
  for (const [upTo, shade] of PRES_LIGHT_STEPS) if (luma < upTo) return shade;
  return 0;
}

// 페이지 수명 진단(2026-12-16) — 대시보드 기록이 약 12시간마다 8시간씩 끊긴다. 페이지가 죽었다 다시 불리는지,
// 메모리가 쌓이는지 가르려고 함께 남긴다. 다시 불린 횟수는 탭이 살아 있는 동안 sessionStorage에 센다
const presPageStart = Date.now();
let presPageLoads = null;
try {
  presPageLoads = Number(sessionStorage.getItem("pn-page-loads") || 0) + 1;
  sessionStorage.setItem("pn-page-loads", String(presPageLoads));
} catch (_) {}

// 페이지가 끝나는 순간 — 2026-12-29: 사진을 줄인 뒤에도 정확히 745분째 꺼짐 → 메모리 아님. 크롬이 스스로 닫는지
// (pagehide·freeze가 옴) 안드로이드가 죽이는지(아무 신호 없음) 가른다
function presBeacon(event, extra) {
  try {
    navigator.sendBeacon("/api/dashboard/sensor", new Blob([JSON.stringify({
      event, page_min: Math.round((Date.now() - presPageStart) / 60000), ...extra,
    })], { type: "application/json" }));
  } catch (_) {}
}
window.addEventListener("pagehide", (e) => presBeacon("pagehide", { persisted: !!e.persisted }));
document.addEventListener("freeze", () => presBeacon("freeze"));
document.addEventListener("visibilitychange", () => { if (document.hidden) presBeacon("hidden"); });

// 배터리 — 화면이 꺼지는 원인(충전기를 꽂아도 배터리가 줄어 절전 모드로 들어감, 2026-12-12)을 가르려고 함께 남긴다
let presBattery = null;
navigator.getBattery?.().then((b) => { presBattery = b; }).catch(() => {});

// 기준을 맞추기 위한 수치만 보낸다 — 영상·사진은 보내지 않는다
function presReport(opts) {
  const s = presStream?.getVideoTracks()[0]?.getSettings?.() || {};
  const body = {
    luma: presLuma == null ? null : Math.round(presLuma * 10) / 10,
    motion_max: Math.round(presStats.motionMax * 1000) / 1000,
    presence: presStats.presence,
    exposure: typeof s.exposureTime === "number" ? s.exposureTime : null,
    iso: typeof s.iso === "number" ? s.iso : null,
    shade: opts.autoLight ? presShadeFor(presLuma ?? 255) : null,
    camera: !!opts.camera, auto_light: !!opts.autoLight,
    battery: presBattery ? Math.round(presBattery.level * 100) : null,
    charging: presBattery ? presBattery.charging : null,
    visible: !document.hidden,
    heap_mb: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
    page_min: Math.round((Date.now() - presPageStart) / 60000),
    page_loads: presPageLoads,
    wakes: window.PNLive ? PNLive.wakes : null,
    ...(typeof dashLockInfo === "function" ? dashLockInfo() : {}),
  };
  presStats = { motionMax: 0, presence: 0 };
  fetch("/api/dashboard/sensor", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }).catch(() => {});
}
