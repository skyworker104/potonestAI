/* PhotoNest AI — 코어: 상태, API, 뷰 라우터, 멀티선택, 앨범 모달 */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const state = {
  view: "photos",          // photos|map|albums|albumDetail|favorites|trash|duplicates|search
  currentItems: [],        // 현재 그리드의 평면 배열 (라이트박스/슬라이드쇼/선택 기준)
  currentAlbum: null,      // albumDetail에서의 앨범 객체
  monthItems: {},          // 타임라인: ym → items (지연 로딩)
  months: [],              // [{ym, count}]
  selection: new Set(),
  searchQuery: "",
};

/* ---------------- API ---------------- */
const api = {
  get: (url) => fetch(url).then((r) => r.json()),
  post: (url, body) =>
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }).then((r) => r.json()),
  put: (url, body) =>
    fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }).then((r) => r.json()),
  del: (url) => fetch(url, { method: "DELETE" }).then((r) => r.json()),
};

/* ---------------- 상태 폴링 ---------------- */
let _pollTimer = null;
async function pollStatus() {
  clearTimeout(_pollTimer); // 중복 폴링 루프 방지 (설정 저장 후 수동 호출 대비)
  try {
    const s = await api.get("/api/status");
    const el = $("#index-status");
    if (s.error) el.textContent = "색인 오류: " + s.error;
    else if (s.indexing) el.textContent = `${s.phase || "색인"} 중… ${s.done}/${s.total}`;
    else if (s.ready) {
      const engineLabel = s.engine === "local-llm"
        ? ` · 🧠 ${s.llm_name || "로컬 LLM"}`
        : s.engine === "openrouter" ? ` · 🌐 ${s.llm_model || "OpenRouter"}`
        : s.engine === "gemini" ? ` · ✨ ${s.llm_model || "Gemini"}`
        : s.engine === "claude" ? " · ☁️ Claude" : "";
      // 임베딩 backfill 진행 (메모리 인식 스로틀 — 천천히 채워짐)
      const embedTotal = (s.embed_done || 0) + (s.embed_pending || 0);
      const embedLabel = s.ai && !s.ai_ready && embedTotal > 0
        ? ` · 🧠 AI 색인 ${s.embed_done || 0}/${embedTotal}${s.embed_paused ? " ⏸메모리 대기" : ""}`
        : "";
      el.textContent =
        `${s.count}개 미디어` +
        (s.ai ? (s.ai_ready ? " · AI 검색 켜짐" : "") : " · AI 검색 꺼짐") +
        embedLabel + engineLabel;
      if (!state._loaded) {
        state._loaded = true;
        switchView("photos");
      }
      if (!s.indexing && s.ready && (!s.ai || s.ai_ready)) return; // 폴링 종료
    } else el.textContent = "색인 준비 중…";
  } catch (_) { /* 서버 기동 대기 */ }
  _pollTimer = setTimeout(pollStatus, 1500);
}

/* ---------------- 새 버전 알림 ----------------
   화면이 예전 코드로 남아 있으면(2026-12-17: 새로고침했다는데 닷새 전 코드가 돌고 있었다) 맨 위에 안내를 띄운다.
   누르면 새로고침 — 누르는 동작이 터치라서 새로고침 뒤 '헤이 포토' 대기도 바로 켤 수 있다. */
const PN_BUILD = Number(document.querySelector('meta[name="pn-build"]')?.content) || 0;
async function checkNewVersion() {
  try {
    const { build } = await (await fetch("/api/version", { cache: "no-store" })).json();
    if (!PN_BUILD || !build || build === PN_BUILD || document.getElementById("pn-update")) return;
    const b = document.createElement("button");
    b.id = "pn-update";
    b.textContent = "🔄 새 버전이 있어요 — 눌러서 새로고침";
    b.style.cssText = "position:fixed;top:10px;left:50%;transform:translateX(-50%);z-index:100000;" +
      "padding:12px 20px;border-radius:24px;border:0;background:#4f8cff;color:#fff;font:600 16px/1.2 sans-serif;" +
      "box-shadow:0 4px 18px rgba(0,0,0,.4)";
    b.onclick = (e) => { e.stopPropagation(); location.reload(); };
    document.body.appendChild(b);
  } catch (_) { /* 서버가 잠깐 없을 때 — 다음에 다시 */ }
}
setTimeout(checkNewVersion, 30 * 1000);
setInterval(checkNewVersion, 5 * 60 * 1000);

/* ---------------- 뷰 라우터 ---------------- */
const VIEW_TITLES = {
  photos: "사진", map: "지도", albums: "앨범", favorites: "즐겨찾기",
  trash: "휴지통", duplicates: "중복 · 정리 추천", search: "검색 결과", albumDetail: "앨범",
  people: "인물", personDetail: "인물", phone: "폰 연결", storage: "저장소·백업",
};

function switchView(view, opts = {}) {
  state.view = view;
  clearSelection();
  $$(".nav-btn[data-view]").forEach((b) =>
    b.classList.toggle("active", b.dataset.view === view ||
      (view === "albumDetail" && b.dataset.view === "albums") ||
      (view === "personDetail" && b.dataset.view === "people") ||
      (view === "search" && b.dataset.view === "photos"))
  );
  $("#view-title").textContent = opts.title || VIEW_TITLES[view] || view;
  $("#view-count").textContent = "";
  $("#topbar-actions").innerHTML = "";
  const c = $("#content");
  c.innerHTML = "";
  c.className = view === "map" ? "map-mode" : "";
  views[view] && views[view](opts);
}

$$(".nav-btn[data-view]").forEach((b) => {
  b.onclick = () => switchView(b.dataset.view);
});

$("#chat-toggle").onclick = () => {
  document.body.classList.toggle("chat-hidden");
};

/* ---------------- 전체화면 (태블릿 시스템바 숨기기) ---------------- */
function isFullscreen() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement);
}
async function toggleFullscreen() {
  try {
    if (isFullscreen()) {
      await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    } else {
      const el = document.documentElement;
      await (el.requestFullscreen || el.webkitRequestFullscreen).call(el);
    }
  } catch (_) { /* 사용자 제스처 필요/미지원 브라우저는 무시 */ }
}
function syncFullscreenUI() {
  const on = isFullscreen();
  document.body.classList.toggle("is-fullscreen", on);
  const btn = $("#fullscreen-btn");
  if (btn) btn.querySelector("label").textContent = on ? "나가기" : "전체화면";
}
$("#fullscreen-btn").onclick = toggleFullscreen;
document.addEventListener("fullscreenchange", syncFullscreenUI);
document.addEventListener("webkitfullscreenchange", syncFullscreenUI);

/* ---------------- 그리드 타일 ---------------- */
function makeTile(it, index) {
  const div = document.createElement("div");
  div.className = "tile";
  div.dataset.id = it.id;
  const ar = it.width && it.height ? it.width / it.height : 1.33;
  div.style.setProperty("--ar", ar.toFixed(3));
  const badges =
    (it.type === "video" ? `<span class="badge">▶ 동영상</span>` : "") +
    (it.live_video ? `<span class="badge live-badge">◉ LIVE</span>` : "") +
    (it.favorite ? `<span class="fav-badge">⭐</span>` : "") +
    (it.score != null ? `<span class="score">${Math.round(it.score * 100)}%</span>` : "");
  div.innerHTML =
    `<img src="/thumbs/${it.id}.jpg" loading="lazy" alt="">` +
    badges +
    `<span class="sel-check" title="선택">✓</span>`;
  div.querySelector(".sel-check").onclick = (e) => {
    e.stopPropagation();
    toggleSelect(it.id, div);
  };
  div.onclick = () => {
    if (state.selection.size > 0) toggleSelect(it.id, div);
    else openLightbox(index);
  };
  return div;
}

function renderFlatGrid(items, container) {
  const row = document.createElement("div");
  row.className = "group-grid";
  items.forEach((it, i) => row.appendChild(makeTile(it, i)));
  (container || $("#content")).appendChild(row);
}

/* ---------------- 멀티선택 ---------------- */
function toggleSelect(id, tileEl) {
  if (state.selection.has(id)) state.selection.delete(id);
  else state.selection.add(id);
  if (tileEl) tileEl.classList.toggle("selected", state.selection.has(id));
  // 타임라인이면 해당 타일이 속한 월 헤더 체크 상태 갱신
  if (tileEl && typeof updateMonthCheck === "function") {
    const sec = tileEl.closest(".date-group");
    if (sec) updateMonthCheck(sec.dataset.ym);
  }
  updateSelectionBar();
}

function clearSelection() {
  state.selection.clear();
  $$(".tile.selected").forEach((t) => t.classList.remove("selected"));
  $$(".month-check").forEach((b) => { b.textContent = "◻"; b.classList.remove("on"); });
  updateSelectionBar();
}

/* 이 화면에서 선택할 수 있는 전체 개수 — 타임라인은 달별 지연 로딩이라 합계로 센다 */
function selectableCount() {
  if (state.view === "photos") return state.months.reduce((n, m) => n + m.count, 0);
  return state.currentItems.length;
}

/* 이 화면의 사진 전체 선택 — 이미 전부 선택돼 있으면 전체 해제 */
async function toggleSelectAll() {
  let items = state.currentItems;
  if (state.view === "photos") {
    // 아직 안 불러온 달까지 불러와야 '전체'가 된다
    for (const m of state.months) {
      if (!state.monthItems[m.ym]) {
        state.monthItems[m.ym] = (await api.get(`/api/photos?month=${m.ym}`)).items;
      }
    }
    items = state.months.flatMap((m) => state.monthItems[m.ym]);
  }
  const allSelected = items.length > 0 && items.every((it) => state.selection.has(it.id));
  if (allSelected) return clearSelection();
  items.forEach((it) => state.selection.add(it.id));
  $$("#content .tile").forEach((t) => t.classList.add("selected"));
  if (state.view === "photos") state.months.forEach((m) => updateMonthCheck(m.ym));
  updateSelectionBar();
}

function updateSelectionBar() {
  const n = state.selection.size;
  $("#selection-bar").hidden = n === 0;
  $("#sel-count").textContent = `${n}개 선택됨`;
  const total = selectableCount();
  $("#sel-all").hidden = total === 0;
  $("#sel-all").textContent = n >= total ? "전체 해제" : `전체 선택 (${total})`;
  const inTrash = state.view === "trash";
  const inAlbum = state.view === "albumDetail";
  $("#sel-album").hidden = inTrash;
  $("#sel-fav").hidden = inTrash;
  $("#sel-trash").hidden = inTrash;
  $("#sel-album-remove").hidden = !inAlbum;
  $("#sel-restore").hidden = !inTrash;
  $("#sel-delete").hidden = !inTrash;
}

$("#sel-cancel").onclick = clearSelection;

$("#sel-fav").onclick = async () => {
  const ids = [...state.selection];
  for (const id of ids) await api.post(`/api/media/${id}/favorite`, { value: true });
  // 재렌더 없이 배지만 갱신 — 스크롤 위치 유지
  const idSet = new Set(ids);
  $$("#content .tile").forEach((t) => {
    if (idSet.has(t.dataset.id) && !t.querySelector(".fav-badge")) {
      const b = document.createElement("span");
      b.className = "fav-badge";
      b.textContent = "⭐";
      t.appendChild(b);
    }
  });
  [...Object.values(state.monthItems).flat(), ...state.currentItems]
    .forEach((it) => { if (idSet.has(it.id)) it.favorite = 1; });
  speak(`${ids.length}장을 즐겨찾기에 추가했어요.`);
  clearSelection();
};

$("#sel-trash").onclick = async () => {
  const ids = [...state.selection];
  const done = [];
  for (const id of ids) {
    const r = await api.post(`/api/media/${id}/trash`).catch(() => null);
    if (r?.ok) done.push(id);
  }
  const failed = ids.length - done.length;
  speak(failed ? `${done.length}장을 휴지통으로 옮겼고, ${failed}장은 삭제하지 못했어요.`
               : `${ids.length}장을 휴지통으로 옮겼어요.`);
  removeMediaFromView(done);
};

$("#sel-album").onclick = () => openAlbumModal([...state.selection]);

/* 선택한 사진 원본 내려받기 — 한 장은 원본, 여러 장은 ZIP(서버가 만들며 바로 전송).
   폼 POST로 보내야 선택이 수천 장이어도 URL 길이 제한에 안 걸리고, 브라우저가
   파일 다운로드로 직접 받아 페이지 메모리를 쓰지 않는다. */
$("#sel-download").onclick = () => {
  const ids = [...state.selection];
  if (!ids.length) return;
  const form = document.createElement("form");
  form.method = "POST";
  form.action = "/api/download";
  form.style.display = "none";
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "ids";
  input.value = ids.join(",");
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
  form.remove();
  speak(ids.length === 1 ? "사진을 내려받을게요." : `${ids.length}장을 압축 파일로 내려받을게요.`);
};
$("#sel-all").onclick = () => toggleSelectAll().catch(() => {});

$("#sel-album-remove").onclick = async () => {
  if (!state.currentAlbum) return;
  const ids = [...state.selection];
  await api.post(`/api/albums/${state.currentAlbum.id}/items/remove`, {
    media_ids: ids,
  });
  speak("앨범에서 제거했어요.");
  removeMediaFromView(ids);
};

$("#sel-restore").onclick = async () => {
  const ids = [...state.selection];
  for (const id of ids) await api.post(`/api/media/${id}/restore`);
  speak("복원했어요.");
  removeMediaFromView(ids);
};

$("#sel-delete").onclick = async () => {
  if (!confirm(`${state.selection.size}개 항목을 영구 삭제할까요? 되돌릴 수 없습니다.`)) return;
  const ids = [...state.selection];
  for (const id of ids) await api.del(`/api/media/${id}`);
  speak("영구 삭제했어요.");
  removeMediaFromView(ids);
};

/* 선택 항목을 재렌더 없이 화면에서만 제거 — 스크롤 위치가 유지된다.
   (기존에는 switchView로 전체를 다시 그려 스크롤이 맨 위로 튀었음) */
function removeMediaFromView(ids) {
  // 정리 추천은 묶음(남길 사진·개수)이 바뀌므로 다시 계산해 그린다
  if (state.view === "duplicates") { clearSelection(); return refreshView(); }
  const idSet = new Set(ids);
  $$("#content .tile").forEach((t) => { if (idSet.has(t.dataset.id)) t.remove(); });

  if (state.view === "photos") {
    let removed = 0;
    for (const m of state.months) {
      const items = state.monthItems[m.ym];
      if (!items) continue; // 미로딩 월은 선택될 수 없어 영향 없음
      const kept = items.filter((it) => !idSet.has(it.id));
      const n = items.length - kept.length;
      if (!n) continue;
      removed += n;
      state.monthItems[m.ym] = kept;
      m.count -= n;
      const sec = document.querySelector(`.date-group[data-ym="${m.ym}"]`);
      if (sec) {
        if (m.count <= 0) sec.remove(); // 달이 비면 헤더째 제거
        else {
          const small = sec.querySelector("h4 small");
          if (small) small.textContent = `${m.count}장`;
        }
      }
    }
    state.months = state.months.filter((m) => m.count > 0);
    if (!state.months.length) { clearSelection(); return refreshView(); }
    rebuildCurrentItems(); // 라이트박스 인덱스 재바인딩
    adjustViewCount(-removed);
  } else {
    state.currentItems = state.currentItems.filter((it) => !idSet.has(it.id));
    if (!state.currentItems.length) { clearSelection(); return refreshView(); }
    // 제거로 밀린 라이트박스 인덱스 재바인딩
    $$("#content .tile").forEach((t) => {
      const idx = state.currentItems.findIndex((it) => it.id === t.dataset.id);
      t.onclick = () => {
        if (state.selection.size > 0) toggleSelect(t.dataset.id, t);
        else openLightbox(idx);
      };
    });
    adjustViewCount(-ids.length);
  }
  clearSelection();
}

/* 상단 개수 표시("N장" 등)의 숫자만 증감 */
function adjustViewCount(delta) {
  const el = $("#view-count");
  const m = (el.textContent || "").match(/\d+/);
  if (!m) return;
  el.textContent = el.textContent.replace(/\d+/, Math.max(0, parseInt(m[0], 10) + delta));
}

function refreshView() {
  const v = state.view;
  if (v === "albumDetail") switchView(v, { albumId: state.currentAlbum?.id });
  else if (v === "search") { /* 검색 결과는 재검색 없이 유지 */ clearSelection(); }
  else switchView(v);
}

/* ---------------- 앨범 모달 ---------------- */
let albumModalIds = [];

async function openAlbumModal(mediaIds, suggestedName = "") {
  albumModalIds = mediaIds;
  $("#album-modal h3").textContent = `앨범에 추가 (${mediaIds.length}장)`;
  $("#album-modal-name").value = suggestedName; // 지도 지역처럼 이름을 짐작할 수 있으면 미리 채운다
  const { albums } = await api.get("/api/albums");
  const list = $("#album-modal-list");
  list.innerHTML = "";
  if (!albums.length) list.innerHTML = `<p class="muted">아직 앨범이 없어요. 아래에서 만들어 보세요.</p>`;
  albums.forEach((a) => {
    const b = document.createElement("button");
    b.className = "album-modal-item";
    b.innerHTML =
      (a.cover_id ? `<img src="/thumbs/${a.cover_id}.jpg">` : `<span class="cover-ph">📁</span>`) +
      `<span>${a.name}</span><small>${a.count}장</small>`;
    b.onclick = () => addToAlbum(a.id, a.name);
    list.appendChild(b);
  });
  $("#album-modal").hidden = false;
}

async function addToAlbum(albumId, name) {
  await api.post(`/api/albums/${albumId}/items`, { media_ids: albumModalIds });
  $("#album-modal").hidden = true;
  speak(`${albumModalIds.length}장을 '${name}' 앨범에 추가했어요.`);
  clearSelection();
}

$("#album-modal-create").onclick = async () => {
  const name = $("#album-modal-name").value.trim();
  if (!name) return;
  const r = await api.post("/api/albums", { name });
  $("#album-modal-name").value = "";
  await addToAlbum(r.id, name);
};

$("#album-modal-close").onclick = () => ($("#album-modal").hidden = true);

/* ---------------- 설정 (AI 엔진 / OpenRouter) ---------------- */
function syncSettingsUI() {
  const mode = ($("input[name=engine_mode]:checked") || {}).value;
  // 키 입력 필드는 해당 엔진(또는 자동)일 때만 강조(항상 편집은 가능)
  $("#openrouter-fields").classList.toggle("dimmed", !(mode === "auto" || mode === "openrouter"));
  $("#gemini-fields").classList.toggle("dimmed", !(mode === "auto" || mode === "gemini"));
}

async function openSettings() {
  const s = await api.get("/api/settings");
  // 프리셋 datalist 채우기
  $("#or-model-presets").innerHTML = (s.openrouter_presets || [])
    .map((m) => `<option value="${m.id}">${m.label}</option>`).join("");
  $("#gm-model-presets").innerHTML = (s.gemini_presets || [])
    .map((m) => `<option value="${m.id}">${m.label}</option>`).join("");
  // 엔진 라디오
  const radio = $(`input[name=engine_mode][value="${s.engine_mode}"]`);
  if (radio) radio.checked = true;
  // 키: 마스킹된 표시값(placeholder처럼) — 비우면 유지, 새로 입력하면 교체
  $("#or-key").value = "";
  $("#or-key").placeholder = s.openrouter_key_set ? s.openrouter_key_masked : "sk-or-v1-...";
  $("#or-model").value = s.openrouter_model || s.default_model || "";
  $("#or-test-status").textContent = "";
  $("#gm-key").value = "";
  $("#gm-key").placeholder = s.gemini_key_set ? s.gemini_key_masked : "AIza...";
  $("#gm-model").value = s.gemini_model || s.default_gemini_model || "";
  $("#gm-test-status").textContent = "";
  // 대기 화면 시간 — 서버가 아니라 이 기기에 저장된 값(dashboard.js)
  if (typeof dashGetConfig === "function") {
    const dc = dashGetConfig();
    $("#dash-idle").value = dc.idle;
    $("#dash-dim").value = dc.dim;
    $("#dash-roll").value = dc.roll;
    const src = $(`input[name=dash-source][value="${dc.source}"]`);
    if (src) src.checked = true;
    $("#dash-camera").checked = dc.camera;
    $("#dash-autolight").checked = dc.autoLight;
    await fillDashAlbums(dc.album);
  }
  // 대화 기록(이슈 #7) — 서버 설정
  $("#convlog-enabled").checked = s.convlog_enabled !== false;
  $("#convlog-days").value = s.convlog_days || 180;
  $("#convlog-status").textContent = "";
  // 음성 대화 엔진 — 이 기기에 저장(live.js)
  if (window.PNLive) {
    const vc = PNLive.getConfig();
    const eng = $(`input[name=voice-engine][value="${vc.engine}"]`);
    if (eng) eng.checked = true;
    $("#voice-name").innerHTML = PNLive.VOICES.map((v) => `<option${v === vc.voice ? " selected" : ""}>${v}</option>`).join("");
  }
  syncSettingsUI();
  $("#settings-modal").hidden = false;
}

// 대시보드 사진 출처의 앨범 목록 — 사진 수와 함께. '대시보드' 앨범이 없으면 만들기 버튼을 보인다
async function fillDashAlbums(selectedId) {
  let albums = [];
  try { ({ albums } = await api.get("/api/albums")); } catch (_) {}
  const sel = $("#dash-album");
  sel.innerHTML = albums.length
    ? albums.map((a) => `<option value="${a.id}">${escapeHtml(a.name)} (${a.count}장)</option>`).join("")
    : `<option value="">앨범이 없어요</option>`;
  if (selectedId && albums.some((a) => a.id === selectedId)) sel.value = String(selectedId);
  $("#dash-album-new").hidden = albums.some((a) => a.name === "대시보드");
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

$("#dash-album-new").onclick = async () => {
  const r = await api.post("/api/albums", { name: "대시보드" }).catch(() => null);
  if (!r || !r.id) return;
  await fillDashAlbums(r.id);
  $('input[name=dash-source][value="album"]').checked = true;
  $("#dash-album-hint").textContent =
    "'대시보드' 앨범을 만들었어요. 사진을 고른 뒤 '📁 앨범에 추가'로 넣으면 대기 화면에 나와요. 저장을 눌러 주세요.";
};

$("#settings-btn").onclick = openSettings;
$("#settings-close").onclick = () => ($("#settings-modal").hidden = true);
$("#engine-options").addEventListener("change", syncSettingsUI);

$("#or-test").onclick = async () => {
  const status = $("#or-test-status");
  status.className = "";
  status.textContent = "테스트 중…";
  const r = await api.post("/api/settings/test", {
    openrouter_api_key: $("#or-key").value || undefined,
    openrouter_model: $("#or-model").value || undefined,
  });
  status.className = r.ok ? "ok" : "err";
  status.textContent = r.message || (r.ok ? "성공" : "실패");
};

$("#gm-test").onclick = async () => {
  const status = $("#gm-test-status");
  status.className = "";
  status.textContent = "테스트 중…";
  const r = await api.post("/api/settings/test", {
    engine: "gemini",
    gemini_api_key: $("#gm-key").value || undefined,
    gemini_model: $("#gm-model").value || undefined,
  });
  status.className = r.ok ? "ok" : "err";
  status.textContent = r.message || (r.ok ? "성공" : "실패");
};

$("#settings-save").onclick = async () => {
  const patch = {
    engine_mode: ($("input[name=engine_mode]:checked") || {}).value,
    openrouter_model: $("#or-model").value.trim() || undefined,
    gemini_model: $("#gm-model").value.trim() || undefined,
    convlog_enabled: $("#convlog-enabled").checked,
    convlog_days: Number($("#convlog-days").value) || 180,
  };
  const key = $("#or-key").value.trim();
  if (key) patch.openrouter_api_key = key; // 비어있으면 기존 키 유지
  const gkey = $("#gm-key").value.trim();
  if (gkey) patch.gemini_api_key = gkey;
  if (typeof dashSetConfig === "function") {
    dashSetConfig({
      idle: $("#dash-idle").value, dim: $("#dash-dim").value, roll: $("#dash-roll").value,
      source: ($("input[name=dash-source]:checked") || {}).value, album: $("#dash-album").value,
      camera: $("#dash-camera").checked, autoLight: $("#dash-autolight").checked,
    });
  }
  if (window.PNLive) {
    PNLive.setConfig({ engine: ($("input[name=voice-engine]:checked") || {}).value, voice: $("#voice-name").value });
  }
  const r = await api.post("/api/settings", patch);
  if (window.PNLive) PNLive.checkAvailable();   // 방금 Gemini 키를 넣었을 수 있다
  if (r.error) { $("#or-test-status").className = "err"; $("#or-test-status").textContent = r.error; return; }
  $("#settings-modal").hidden = true;
  pollStatus(); // 상태줄 엔진 라벨 즉시 갱신
  if (typeof speak === "function") speak("설정을 저장했어요.");
};

$("#convlog-clear").onclick = async () => {
  const st = $("#convlog-status");
  st.className = ""; st.textContent = "지우는 중…";
  const r = await fetch("/api/convlog", { method: "DELETE" }).then((x) => x.json()).catch(() => ({}));
  st.className = r.ok ? "ok" : "err";
  st.textContent = r.ok ? "모두 지웠어요" : "지우지 못했어요";
};

/* ---------------- 시작 ---------------- */
window.addEventListener("DOMContentLoaded", pollStatus);
