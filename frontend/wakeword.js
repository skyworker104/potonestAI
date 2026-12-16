/* 웨이크워드 대기 — 본 화면(index.html)용. "헤이 포토"를 기기 안에서만 듣는다.
   LiveKit WakeWord(onnxruntime-web WASM)로 마이크를 80ms 단위로 감시하고, 감지하면
   마이크를 놓은 뒤(Web Speech가 쓰도록) voice.js에 알린다. 상태 기계는 voice.js에 있다.
   설계: claudedocs/wake-word-voice-assistant-review.md §3·§6·§7 */
import { WakeWordListener, WakeWordModel, env } from "./vendor/livekit-wakeword/web.js";

const ORT_VERSION = "1.31.1"; // index.html의 import map과 같아야 한다
env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
env.wasm.numThreads = 1; // 멀티스레드는 COOP/COEP 헤더가 필요 — 한 스레드로 충분

// 태블릿 실측(2026-12-02): 0.5에서 감지율 29/29, 피아노 음악 중 오탐 약 5회/시간.
// 실사용 4일(2026-12-12~16, 대화 기록): 0.5에서 잘못 깨어남 71번(점수 중앙값 0.52) — 0.58이면 약 6번.
// 실제 부름 점수는 0.51~0.84(평균 0.67)라 가끔 한 번 더 불러야 할 수 있다. 사용자 결정으로 0.58.
const THRESHOLD = 0.58;
// 안드로이드의 소리 처리는 입력을 1.0으로 잘라 점수를 떨어뜨린다(실측) — 끈다.
const CONSTRAINTS = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

let model = null;
let listener = null;
let context = null;   // 한 번 만들어 재사용 — 매번 새로 만들면 사용자 터치 없이 못 켤 수 있다
let onDetect = null;
let onError = null;
let modelName = "";

async function pickModel() {
  const r = await fetch("/api/wakeword/models");
  if (!r.ok) throw new Error(`모델 목록 HTTP ${r.status}`);
  const { models } = await r.json();
  const own = models.find((x) => x.name.includes("포토") || x.name.includes("photo"));
  if (!own) throw new Error("「헤이 포토」 모델이 서버 data/wakeword/에 없어요");
  return own.name;
}

async function listen() {
  const mine = new WakeWordListener(model, { threshold: THRESHOLD, debounce: 2 });
  listener = mine;
  try {
    await mine.start({ audioContext: context, constraints: CONSTRAINTS });
  } catch (e) {
    if (listener === mine) listener = null;
    throw e;
  }
  (async () => {
    try {
      // 감지 1회만 받고 마이크를 놓는다 — 다음 대기는 resume()이 새로 연다
      const det = await mine.waitForDetection();   // {name, confidence} — 점수는 대화 기록으로(오탐 기준 조정)
      if (listener !== mine) return;
      await stopListener();
      onDetect?.(det);
    } catch (e) {
      // stop()으로 끝난 것은 정상. 모델·마이크 오류만 알린다
      if (listener === mine && mine.error) {
        await stopListener();
        onError?.(mine.error);
      }
    }
  })();
}

// 터치 전엔 크롬이 resume()의 Promise를 끝내지 않고 붙잡아 둔다 — 짧게만 기다리고 상태로 판단한다
async function resumeContext() {
  if (context.state !== "suspended") return;
  await Promise.race([context.resume().catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
}

async function stopListener() {
  const l = listener;
  listener = null;
  if (l) await l.stop().catch(() => {});
}

window.PNWake = {
  get modelName() { return modelName; },
  get listening() { return !!listener; },

  /** 대기 시작 — 처음엔 모델(약 7MB)과 런타임을 내려받는다. 사용자 터치 안에서 부르는 게 안전하다.
      터치 없이 불러 오디오가 막혀 있으면 Error("NEED_GESTURE")를 던진다. */
  async arm(handlers) {
    onDetect = handlers.onDetect;
    onError = handlers.onError;
    if (!context) context = new AudioContext();
    await resumeContext();
    if (context.state !== "running") throw new Error("NEED_GESTURE");
    if (!model) {
      modelName = await pickModel();
      model = await WakeWordModel.create([`/api/wakeword/models/${encodeURIComponent(modelName)}`]);
    }
    if (!listener) await listen();
  },

  /** 잠시 멈춤(마이크 해제) — 답변 음성이 스스로를 깨우지 않게, Web Speech가 마이크를 쓰게 */
  async pause() { await stopListener(); },

  /** 다시 대기 */
  async resume() {
    if (!model || listener) return;
    await resumeContext();
    await listen();
  },

  /** 완전히 끔 */
  async disarm() {
    onDetect = onError = null;
    await stopListener();
  },
};
window.dispatchEvent(new Event("pnwake-ready"));
