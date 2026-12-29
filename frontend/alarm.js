/* 알람·타이머 화면 (2026-12-29) — window.PNAlarm
   사용자 요청: "알람 설정해줘 하면 대시보드 화면 좌측 상단에 디지털시계로 알람 진행되는 것 표기해 주고, 완료되면
   완료되었다고 알람으로 알려 주는 기능". 알람은 서버(backend/alarms.py)에 있다 — 새로고침해도 이어진다.
   - 왼쪽 위 "⏰ 09:59" — 가장 가까운 알람까지 남은 시간(대시보드·일반 화면 모두, 1초마다)
   - 시간이 되면 알림음을 되풀이하고 "알람 시간이에요" + 큰 안내. 누르거나 "알람 꺼"라고 하면 멈춘다(최대 2분) */
(function () {
  const RING_MAX_MS = 2 * 60 * 1000;
  let alarms = [];        // [{id, label, due}]
  let skew = 0;           // 서버 시각 - 화면 시각(ms)
  let ringing = null;     // {id, until, timer}
  let ctx = null;

  const badge = document.createElement("div");
  badge.id = "pn-alarm";
  badge.style.cssText = "position:fixed;top:14px;left:16px;z-index:99990;display:none;padding:8px 16px;" +
    "border-radius:14px;background:rgba(15,17,23,.72);color:#fff;font:700 34px/1.1 ui-monospace,SFMono-Regular,Menlo,monospace;" +
    "letter-spacing:1px;box-shadow:0 2px 12px rgba(0,0,0,.35);pointer-events:none";
  const ring = document.createElement("button");
  ring.id = "pn-alarm-ring";
  ring.style.cssText = "position:fixed;inset:0;z-index:99995;display:none;border:0;background:rgba(15,17,23,.88);" +
    "color:#fff;font:700 44px/1.4 sans-serif;text-align:center;white-space:pre-line";
  ring.onclick = (e) => { e.stopPropagation(); stop(); };
  document.addEventListener("DOMContentLoaded", () => { document.body.append(badge, ring); });

  const now = () => Date.now() + skew;
  const two = (v) => String(v).padStart(2, "0");
  const fmt = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return h ? `${h}:${two(m)}:${two(x)}` : `${two(m)}:${two(x)}`;
  };

  async function refresh() {
    try {
      const d = await (await fetch("/api/alarms", { cache: "no-store" })).json();
      alarms = d.alarms || [];
      if (d.now) skew = d.now - Date.now();
    } catch (_) { /* 서버가 잠깐 없을 때 — 다음 확인에 */ }
    tick();
  }

  function beep() {
    try {
      ctx = ctx || new AudioContext();
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
      const t0 = ctx.currentTime + 0.05;
      [988, 1319, 988, 1319].forEach((f, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain(), t = t0 + i * 0.18;
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.45, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
        o.connect(g).connect(ctx.destination);
        o.start(t); o.stop(t + 0.18);
      });
    } catch (_) {}
  }

  function start(a) {
    if (ringing) return;
    ringing = { id: a.id, until: Date.now() + RING_MAX_MS };
    ring.textContent = `⏰ 알람 시간이에요\n${a.label || ""}\n(눌러서 끄기)`;
    ring.style.display = "block";
    if (typeof dashActivity === "function") dashActivity();   // 어두운 대시보드를 밝힌다
    beep();
    if (typeof speak === "function") speak("알람 시간이에요.");
    // '헤이 포토' 없이 바로 듣는다 — "알람 종료", "꺼", "그만"으로 끌 수 있게(사용자 요청 2026-12-29)
    try {
      if (typeof listenMode !== "undefined" && listenMode === "wake" && typeof wakeState !== "undefined"
          && wakeState === "standby" && typeof wakeUp === "function") setTimeout(() => { if (ringing) wakeUp(); }, 1200);
    } catch (_) {}
    ringing.timer = setInterval(() => {
      if (!ringing) return;
      if (Date.now() > ringing.until) { stop(); return; }
      beep();
    }, 2500);
    fetch(`/api/alarms/${encodeURIComponent(a.id)}/done`, { method: "POST" }).catch(() => {});
    alarms = alarms.filter((x) => x.id !== a.id);
  }

  function stop() {
    if (!ringing) return;
    clearInterval(ringing.timer);
    ringing = null;
    ring.style.display = "none";
  }

  function tick() {
    const next = alarms[0];
    if (!next) { badge.style.display = "none"; return; }
    const left = next.due - now();
    if (left <= 0) { badge.style.display = "none"; start(next); return; }
    badge.textContent = `⏰ ${fmt(left)}` + (alarms.length > 1 ? ` +${alarms.length - 1}` : "");
    badge.style.display = "block";
  }

  setInterval(tick, 1000);
  setInterval(refresh, 60 * 1000);   // 다른 기기(폰 리모콘 등)에서 맞춘 알람도 보이게
  document.addEventListener("DOMContentLoaded", refresh);

  window.PNAlarm = { refresh, stop, get ringing() { return !!ringing; } };
})();
