/* PhotoNest AI — 화면 조작 명령 실행.
   이름 → 실행 하나로 모았다. 두 곳에서 부른다:
   - voice.js tryUICommand: 분명한 말을 정규식으로 잡은 빠른 길
   - voice.js sendToAI: 서버의 AI 분류(backend/commands.py)가 고른 동작 (intent: "action")
   명령 이름과 params는 backend/commands.py ACTIONS와 맞아야 한다(tests/test_commands.py가 확인).
   설계: claudedocs/wake-word-voice-assistant-review.md §11 */

const VIEW_LABELS = {
  photos: "전체 사진이에요.", map: "전체 사진을 지도에서 보여드릴게요.",
  people: "인물별로 모아 보여드릴게요. 이름을 붙이면 음성으로도 찾을 수 있어요.",
  albums: "앨범 목록이에요.", favorites: "즐겨찾기를 보여드릴게요.",
  duplicates: "중복 사진을 확인해 볼게요.", trash: "휴지통이에요.",
  phone: "폰 연결 화면이에요. 전용 앱, 다른 백업 앱, 구글 포토, PC 사진 올리기를 탭으로 골라 보세요.",
  storage: "저장소 화면이에요.",
};

// 크게 보는 사진이 있어야 하는 명령 — 없으면 안내하고 끝낸다
function needLightbox() {
  if (lbIndex >= 0) return true;
  speak("먼저 사진을 하나 크게 열어 주세요.");
  return false;
}

function runCommand(name, p = {}) {
  switch (name) {
    case "phone_qr":   // 폰 앱 연결 QR·핀 — 화면 가득(views.js PNPair)
      if (!$("#slideshow").hidden) stopSlideshow();
      PNPair.show().then((ok) => speak(ok
        ? "폰 앱 연결 QR이에요. 앱의 설정에서 QR 스캔으로 찍거나, 핀 번호로 연결에 화면의 번호를 넣으세요."
        : "연결 QR을 만들지 못했어요. 잠시 후 다시 해 주세요."));
      return true;
    case "open_view": {
      if (!VIEW_LABELS[p.view]) return false;
      if (!$("#slideshow").hidden) stopSlideshow();
      if (lbIndex >= 0) closeLightbox();
      switchView(p.view);
      speak(VIEW_LABELS[p.view]);
      return true;
    }
    case "open_album":
      if (!$("#slideshow").hidden) stopSlideshow();
      openAlbumByName(p.name);
      return true;
    case "create_album":
      api.post("/api/albums", { name: p.name }).then(() => {
        speak(`'${p.name}' 앨범을 만들었어요.`);
        if (state.view === "albums") switchView("albums");
      }).catch(() => speak("앨범을 만들지 못했어요. 잠시 후 다시 해 주세요."));
      return true;
    case "add_to_album": {
      if (!needLightbox()) return true;
      const it = currentLbItem();
      api.get("/api/albums").then(({ albums }) => {
        const found = albums.find((a) => a.name.includes(p.name))
          || albums.find((a) => p.name.includes(a.name));
        if (found && it) {
          api.post(`/api/albums/${found.id}/items`, { media_ids: [it.id] })
            .then(() => speak(`'${found.name}' 앨범에 추가했어요.`));
        } else {
          speak(`'${p.name}' 앨범을 찾지 못했어요. 먼저 앨범을 만들어 주세요.`);
        }
      });
      return true;
    }
    case "open_person":
      if (!$("#slideshow").hidden) stopSlideshow();
      if (lbIndex >= 0) closeLightbox();
      switchView("personDetail", { personId: p.person_id });
      speak(`${p.name}님 사진이에요.`);
      return true;
    case "slideshow":
      if (p.op === "stop") { stopSlideshow(); speak("슬라이드쇼를 멈췄어요."); }
      else { startSlideshow(Math.max(lbIndex, 0)); speak("슬라이드쇼를 시작할게요."); }
      return true;
    case "photo_nav":
      if (!needLightbox()) return true;
      if (p.op === "close") { closeLightbox(); speak("닫았어요."); }
      else if (p.op === "prev") { prevPhoto(); speak("이전 사진이에요."); }
      else { nextPhoto(); speak("다음 사진이에요."); }
      return true;
    case "open_photo":
      if (p.n >= 1 && p.n <= state.currentItems.length) {
        openLightbox(p.n - 1);
        speak(`${p.n}번째 사진이에요.`);
      } else {
        speak(`지금 화면에는 ${state.currentItems.length}장이 있어요. 그 번호의 사진은 없어요.`);
      }
      return true;
    case "favorite":
      if (!needLightbox()) return true;
      toggleFavoriteCurrent().then((on) =>
        speak(on ? "즐겨찾기에 추가했어요." : "즐겨찾기에서 해제했어요."));
      return true;
    case "photo_info":
      if (!needLightbox()) return true;
      setLbInfo(p.show !== false);
      speak(lbInfoVisible ? "상세 정보를 보여드릴게요." : "정보를 닫았어요.");
      return true;
    case "help":
      showHelp();
      speak("이렇게 찾을 수 있어요. 예시를 보여드릴게요.");
      return true;
    case "open_dashboard":
      openDashboard();
      speak("대기 화면이에요.");
      return true;
    // 알람 — 서버(backend/alarms.py)가 맞추거나 끈 뒤 화면을 갱신한다. 답은 서버 문구를 sendToAI가 말한다
    case "alarm_set":
      if (window.PNAlarm) PNAlarm.refresh();
      return true;
    case "alarm_cancel":
      if (window.PNAlarm) { PNAlarm.stop(); PNAlarm.refresh(); }
      return true;
    default:
      return false;
  }
}

// 서버가 명령을 고를 때 참고하는 지금 화면
function currentScreen() {
  return {
    view: state.view,
    album: state.view === "albumDetail" ? (state.currentAlbum?.name || null) : null,
    lightbox: lbIndex >= 0,
    slideshow: !$("#slideshow").hidden,
    count: state.currentItems.length,
  };
}
