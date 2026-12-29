"""PhotoNest AI — 로컬 구글포토: 대화형 검색 + 타임라인/앨범/지도/휴지통 서버."""
import os
import re
import time
import threading
from collections import OrderedDict
from pathlib import Path
from typing import List, Optional

from fastapi import FastAPI, Form, WebSocket
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import (appdist, cleanup, commands, dashboard, db, immich, indexer, llm, playback,
               query_frame, remote, search, storage, takeout, upload, voice_live, wakeword, convlog,
               alarms)

BASE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BASE_DIR / "frontend"

app = FastAPI(title="PhotoNest AI")
app.include_router(upload.router)
app.include_router(storage.router)
app.include_router(appdist.router)
app.include_router(remote.router)
app.include_router(takeout.router)
app.include_router(wakeword.router)
app.include_router(voice_live.router)
app.include_router(convlog.router)
app.include_router(alarms.router)
app.include_router(dashboard.router)
# Immich 공식 앱 호환 계층 — /immich/api 아래에 따로 붙는다 (경로 충돌 방지).
# 앱은 /.well-known/immich을 보고 그 주소를 찾아간다 (backend/immich/__init__.py).
app.include_router(immich.router)
app.include_router(immich.discovery)


@app.get("/upload")
def upload_page():
    return FileResponse(FRONTEND_DIR / "upload.html")


class ChatTurn(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    message: str
    history: Optional[List[ChatTurn]] = None
    session_id: Optional[str] = None  # 대화 세션(브라우저 탭) — 직전 검색 상태를 나눈다
    selected_ids: Optional[List[str]] = None  # 검색 결과에서 골라 둔 사진 — "이 사진들"이 가리킨다
    # 지금 화면 — 음성 명령 분류(commands.route)가 참고한다
    # {view, album(열린 앨범 이름), lightbox, slideshow, count}
    screen: Optional[dict] = None
    # 어디서 온 말인지 — 대화 기록(이슈 #7)용: text | voice | live | phone
    channel: Optional[str] = None


class AlbumCreate(BaseModel):
    name: str


class AlbumRename(BaseModel):
    name: str


class MediaIds(BaseModel):
    media_ids: List[str]


class FavoriteSet(BaseModel):
    value: bool


class LocationSet(BaseModel):
    lat: Optional[float] = None
    lon: Optional[float] = None


class PersonRename(BaseModel):
    name: str


class CommentSet(BaseModel):
    comment: str


class SettingsUpdate(BaseModel):
    engine_mode: Optional[str] = None
    openrouter_api_key: Optional[str] = None
    openrouter_model: Optional[str] = None
    gemini_api_key: Optional[str] = None
    gemini_model: Optional[str] = None
    takeout_keep_zip: Optional[bool] = None
    convlog_enabled: Optional[bool] = None
    convlog_days: Optional[int] = None


class EngineTest(BaseModel):
    openrouter_api_key: Optional[str] = None
    openrouter_model: Optional[str] = None
    gemini_api_key: Optional[str] = None
    gemini_model: Optional[str] = None
    engine: Optional[str] = None  # "openrouter"(기본) | "gemini"


class TakeoutAlbumApply(BaseModel):
    names: Optional[List[str]] = None  # None이면 감지된 전체


@app.on_event("startup")
def startup():
    db.init()
    immich.init()  # 호환 테이블 + SHA-1 체크섬 backfill 시작
    threading.Thread(target=indexer.build_index, daemon=True).start()
    # 로컬 LLM이 떠 있으면 백그라운드로 미리 깨워(콜드 로딩) 첫 응답 지연 방지
    threading.Thread(target=_warmup_llm, daemon=True).start()
    threading.Thread(target=_warmup_search, daemon=True).start()


def _warmup_search():
    """검색 모델·사전을 미리 올려 둔다 — 재시작 직후 첫 검색이 메모리 빠듯한
    패드(RAM 3GB, 스왑 사용 중)에서 120초를 넘긴 일이 있다. 이후 검색은 2~6초."""
    try:
        from . import landmarks
        landmarks._index()
        if indexer.ai_available():
            from . import embedder
            embedder.encode_text(["photo"])
    except Exception:
        pass


def _warmup_llm():
    try:
        from . import local_llm
        if local_llm.available():
            local_llm.parse("안녕", today="2026-01-01")
    except Exception:
        pass


# ---------- 상태 / 색인 ----------

@app.get("/api/status")
def status():
    s = indexer.get_state()
    from . import local_llm, openrouter, settings, takeout
    base, model, name = local_llm.discover()
    mode = settings.load()["engine_mode"]

    from . import gemini

    # 설정된 모드 + 가용성으로 실제 사용될 엔진을 표기
    def _resolve_engine():
        if mode == "openrouter":
            return "openrouter" if openrouter.available() else "heuristic"
        if mode == "gemini":
            return "gemini" if gemini.available() else "heuristic"
        if mode == "local":
            return "local-llm" if base else "heuristic"
        if mode == "claude":
            return "claude" if os.environ.get("ANTHROPIC_API_KEY") else "heuristic"
        # auto
        if openrouter.available():
            return "openrouter"
        if gemini.available():
            return "gemini"
        if base:
            return "local-llm"
        if os.environ.get("ANTHROPIC_API_KEY"):
            return "claude"
        return "heuristic"

    engine = _resolve_engine()
    from . import embedder
    cloud_model = openrouter.config()[1] if engine == "openrouter" \
        else gemini.config()[1] if engine == "gemini" else None
    llm_info = {
        "engine": engine,
        "engine_mode": mode,
        "llm_name": cloud_model or name,
        "llm_model": cloud_model or model,
        "embed_backend": embedder.name(),
    }
    ts = takeout.get_state()
    return dict(
        s, count=db.timeline_months()["total"],
        takeout_running=ts["running"], takeout_phase=ts["phase"],
        takeout_added=ts["added"], **llm_info,
    )


# ---------- 설정 (LLM 엔진 / OpenRouter) ----------

@app.get("/api/settings")
def get_settings():
    from . import gemini, openrouter, settings
    data = settings.public()
    data["openrouter_presets"] = openrouter.PRESET_MODELS
    data["default_model"] = settings.DEFAULT_OPENROUTER_MODEL
    data["gemini_presets"] = gemini.PRESET_MODELS
    data["default_gemini_model"] = settings.DEFAULT_GEMINI_MODEL
    return data


@app.post("/api/settings")
def update_settings(patch: SettingsUpdate):
    from . import settings
    try:
        settings.save(patch.model_dump(exclude_none=True))
    except ValueError as e:
        return JSONResponse({"error": str(e)}, status_code=400)
    return settings.public()


@app.post("/api/settings/test")
def test_settings(body: EngineTest):
    from . import gemini, openrouter, settings
    if body.engine == "gemini":
        key = body.gemini_api_key
        if not key or "…" in key or "*" in key:  # 마스킹/공백 → 저장된 키로 검증
            key = settings.load().get("gemini_api_key", "")
        ok, message = gemini.test_key(key, body.gemini_model)
    else:
        key = body.openrouter_api_key
        if not key or "…" in key or "*" in key:
            key = settings.load().get("openrouter_api_key", "")
        ok, message = openrouter.test_key(key, body.openrouter_model)
    return {"ok": ok, "message": message}


@app.get("/api/takeout/pending")
def takeout_pending():
    from . import takeout
    zips = takeout.find_zips()
    state = takeout._load_state()
    items = []
    for z in zips:
        rec = state.get(z.name, {})
        items.append({
            "name": z.name,
            "size_mb": round(z.stat().st_size / 1024 / 1024, 1),
            "processed": rec.get("sig") == takeout._sig(z),
            "added": rec.get("added"),
        })
    return {"zips": items}


@app.get("/api/takeout/albums")
def takeout_albums():
    """구글포토 앨범 폴더 감지 결과 — 앨범으로 가져올지 사용자에게 묻는 용도."""
    from . import takeout
    detected, _ = takeout.detect_albums()
    return {"albums": detected}


@app.post("/api/takeout/albums/apply")
def takeout_albums_apply(body: TakeoutAlbumApply):
    from . import takeout
    return takeout.apply_albums(body.names)


@app.post("/api/reindex")
def reindex():
    threading.Thread(
        target=indexer.build_index, kwargs={"force": True}, daemon=True
    ).start()
    return {"ok": True}


# ---------- 전용 모바일 앱 배포 ----------

APK_PATH = appdist.APK_PATH          # 일반 배포용(preview)
APK_DEV_PATH = appdist.APK_DEV_PATH  # 개발용(dev client)


@app.get("/api/app-info")
def app_info():
    """전용 업로드 앱 다운로드 정보. APK가 준비돼 있으면 QR로 안내."""
    from . import upload
    # git pull로는 APK(80MB)가 따라오지 않는다 — 저장소 링크가 가리키는 빌드와
    # 로컬 파일이 어긋나면 여기서 받아온다. 받는 동안에도 응답은 바로 돌아간다.
    appdist.refresh()
    si = upload.server_info()
    base = f"http://{si['ip']}:{si['port']}"
    return {
        **si,
        "apk_available": APK_PATH.is_file(),
        "apk_url": f"{base}/download/app" if APK_PATH.is_file() else None,
        "apk_dev_available": APK_DEV_PATH.is_file(),
        "apk_dev_url": f"{base}/download/app-dev" if APK_DEV_PATH.is_file() else None,
        **appdist.status(),
    }


@app.get("/download/app")
def download_app():
    if not APK_PATH.is_file():
        return JSONResponse(
            {"error": "전용 앱이 아직 빌드되지 않았습니다. mobile/README.md 참고."},
            status_code=404,
        )
    return FileResponse(
        APK_PATH, media_type="application/vnd.android.package-archive",
        filename="photonest-uploader.apk",
    )


@app.get("/download/app-dev")
def download_app_dev():
    """개발용(dev client) 앱 — 개발자 본인 설치용. Metro 연결이 있어야 실행됨."""
    if not APK_DEV_PATH.is_file():
        return JSONResponse({"error": "개발용 앱이 없습니다."}, status_code=404)
    return FileResponse(
        APK_DEV_PATH, media_type="application/vnd.android.package-archive",
        filename="photonest-uploader-dev.apk",
    )


# ---------- 조회 ----------

@app.get("/api/timeline")
def timeline():
    return db.timeline_months()


@app.get("/api/photos")
def photos(month: Optional[str] = None, album: Optional[int] = None,
           favorites: bool = False, limit: int = 2000, offset: int = 0):
    return {
        "items": db.list_photos(
            month=month, album_id=album, favorites=favorites,
            limit=limit, offset=offset,
        )
    }


@app.get("/api/geo")
def geo():
    return {"items": db.geo_items()}


@app.get("/api/media/{media_id}/details")
def media_details(media_id: str):
    """카메라 장비·촬영 설정 등 상세 EXIF (상세정보 패널용, 즉석 추출)."""
    m = db.get_media(media_id)
    if not m:
        return JSONResponse({"error": "not found"}, status_code=404)
    if m.get("trashed_at") and m.get("trash_path"):
        path = (db.DATA_DIR / m["trash_path"]).resolve()
    else:
        path = (indexer.PHOTOS_DIR / m["path"]).resolve()
    if not path.is_file():
        return {"details": {}}
    return {"details": indexer.extract_details(path)}


@app.get("/api/duplicates")
def duplicates():
    return {"groups": db.duplicate_groups()}


@app.get("/api/cleanup")
def cleanup_suggestions():
    """정리 추천 — 똑같은 사진·비슷한 연속 사진·스크린샷·문서 사진 (cleanup.py)."""
    return cleanup.suggestions()


@app.post("/api/duplicates/clean")
def clean_duplicates():
    """모든 중복 그룹에서 첫 장만 남기고 나머지를 휴지통으로 이동."""
    trashed = 0
    groups = 0
    for g in db.duplicate_groups():
        groups += 1
        for it in g[1:]:
            if indexer.move_to_trash(it["id"]):
                trashed += 1
    return {"ok": True, "groups": groups, "trashed": trashed}


# ---------- 대화 / 검색 ----------

# 사진 내용으로 쓰이는 말 — 같은 이름의 지형이 GeoNames에 있어도 지명으로 보지 않는다
_CONTENT_WORDS = frozenset(ko for ko, _ in llm.KO_EN)

# 대화 세션별 직전 검색 — 피드백·좁히기·이어 묻기의 기준. 예전엔 서버 전체에
# 하나라 기기·탭이 여럿이면 남의 검색에 피드백이 붙었다.
_sessions = OrderedDict()
_MAX_SESSIONS = 32
_LLM_ENGINES = ("local-llm", "claude", "openrouter", "gemini")


def _session(session_id):
    """세션의 직전 검색 상태 dict (없으면 새로). 오래된 세션부터 버린다."""
    sid = session_id or "default"
    state = _sessions.pop(sid, None)
    if state is None:
        state = {}
    _sessions[sid] = state
    while len(_sessions) > _MAX_SESSIONS:
        _sessions.popitem(last=False)
    return state


# 완화 라벨 → 답변 문구 조각 (search_retry가 적용한 완화를 사용자에게 설명)
RELAX_PHRASES = {
    "date_widened": "기간을 조금 넓혀서",
    "date_removed": "날짜 조건 없이",
    "place_to_meta": "위치정보 대신 앨범·폴더 이름 기준으로",
    "content_removed": "사진 내용 조건은 빼고 그 장소에서 찍은 사진 전체로",
    "place_removed": "장소 조건을 빼고",
    "nearest_time": "요청한 시기와 가장 가까운 시기의 사진으로",
    "english_retry": "표현을 바꿔서",
}


def _topic(word):
    """주제 조사 — '장소는', '기간은' (받침 기준, 한글 아니면 병기)."""
    last = word[-1] if word else ""
    if "가" <= last <= "힣":
        return word + ("은" if (ord(last) - 0xAC00) % 28 else "는")
    return word + "은(는)"


def _quoted_obj(word):
    """'지리산'을 / '바다'를 — 따옴표로 감싸고 받침에 맞는 목적격 조사를 붙인다."""
    last = word[-1] if word else ""
    if "가" <= last <= "힣":
        josa = "을" if (ord(last) - 0xAC00) % 28 else "를"
    else:
        josa = "을(를)"
    return f"'{word}'{josa}"


_VIDEO_WORDS = [
    (re.compile(r"(\d[\d,]*)장이에요"), r"\1개예요"),
    (re.compile(r"(\d[\d,]*)장이 넘어요"), r"\1개가 넘어요"),
    (re.compile(r"(\d[\d,]*)장을"), r"\1개를"),
    (re.compile(r"(\d[\d,]*)장"), r"\1개"),
    (re.compile(r"사진 내용으로"), "내용으로"),
    (re.compile(r"(맞는|찾은|나온) 사진"), r"\1 동영상"),
    (re.compile(r"사진(은|이) 없어요"), r"동영상\1 없어요"),
]


def _video_wording(reply):
    """동영상만 찾았을 때 답을 '동영상 N개'로 — "사진 내용으로… 26장이에요"라고 하면 듣는 사람(과
    Gemini Live)이 사진으로 알아듣고 "동영상은 못 찾았어요"라고 지어냈다(실측 2026-12-06)."""
    for pat, rep in _VIDEO_WORDS:
        reply = pat.sub(rep, reply)
    return reply if "동영상" in reply else "동영상 중에서 " + reply


def _interpretation(place, place_text, search_text):
    """검색을 어떻게 해석했는지 — "'지리산'을 장소(GPS 반경 약 12km)로 보고".

    사용자가 해석이 틀렸는지 바로 알고 교정할 수 있게 답변 앞에 붙인다.
    해석할 조건이 없으면(날짜·인물만 등) 빈 문자열.
    """
    parts = []
    if place and place.get("radius_km"):          # 명소 사전(landmarks)
        parts.append(f"{_quoted_obj(place['name'])} 장소(GPS 반경 약 {place['radius_km']:g}km)로")
    elif place:                                     # 지역 사전(places)
        parts.append(f"{_quoted_obj(place['name'])} 지역(GPS 위치)으로")
    elif place_text:
        parts.append(f"{_quoted_obj(place_text)} 장소 이름(앨범·폴더·지명)으로")
    if search_text:
        parts.append(f"{_quoted_obj(search_text)} 사진 내용으로")
    return (", ".join(parts) + " 보고") if parts else ""


def _day(iso):
    return iso[:10].replace("-", ".") if iso else None


def _frame_phrase(fx, date_label, media_type=None):
    """내용·장소 없이 조건만으로 찾았을 때 답변 앞말 — "최근 올린 사진을"."""
    noun = "동영상" if media_type == "video" else "사진"
    obj = f"{noun}을"  # 사진을 / 동영상을 (둘 다 받침)
    if fx.get("added_span"):
        return f"'{fx['added_span']}' 올린 {obj}"
    if fx.get("upload"):
        return f"최근 올린 {obj}"
    if fx.get("favorites"):
        return f"즐겨찾기한 {obj}"
    if fx.get("kind") == "screenshot":
        return "스크린샷을"
    if fx.get("kind") == "live":
        return "라이브 포토를"
    if fx.get("order") == "taken_asc":
        return f"오래된 {noun}부터"
    if fx.get("season"):
        when = f"{date_label} {fx['season']}" if date_label else fx["season"]
        return f"'{when}'에 찍은 {obj}"
    if date_label:
        return f"'{date_label}' 찍은 {obj}"
    return ""


def _explain(*, place, place_text, search_text, date_from, date_to, date_label,
             hour_from, hour_to, person, media_type, dropped, relaxed,
             low_conf, refined, frame=None):
    """검색을 어떻게 해석했는지 한 줄씩 — 화면에 답변과 함께 표시(음성으로는 안 읽음).

    정상으로 찾은 경우에도 무엇을 조건으로 썼고 무엇을 뺐는지 보여 줘야
    사용자가 해석이 맞는지 판단하고 고쳐 말할 수 있다.
    """
    lines = []
    if refined:
        lines.append("🧺 범위: 직전 검색 결과 안에서")
    if date_from or date_to:
        rng = f"{_day(date_from) or '처음'} ~ {_day(date_to) or '지금'}"
        lines.append(f"📅 기간: '{date_label}' → {rng}" if date_label else f"📅 기간: {rng}")
    fx = frame or {}
    if fx.get("added_from") or fx.get("added_to"):
        rng = f"{_day(fx.get('added_from')) or '처음'} ~ {_day(fx.get('added_to')) or '지금'}"
        lines.append(f"⬆️ 올린 시기: '{fx.get('added_span')}' → {rng} (촬영일이 아니라 올린 날)")
    elif fx.get("upload"):
        lines.append("⬆️ 올린 시각 기준 (촬영일이 아니라 라이브러리에 들어온 순서)")
    if fx.get("season"):
        ms = fx["months"]
        lines.append(f"🍂 계절: '{fx['season']}' → {ms[0]}~{ms[-1]}월에 찍은 사진")
    if hour_from is not None:
        lines.append(f"🕐 시간대: {hour_from}시 ~ {hour_to}시")
    if place and place.get("radius_km"):
        lines.append(f"📍 장소: '{place['name']}' → {place['kind']}, "
                     f"GPS 반경 약 {place['radius_km']:g}km 안에서 찍은 사진")
    elif place:
        lines.append(f"📍 장소: '{place['name']}' → GPS 위치가 그 지역 안인 사진")
    elif place_text:
        lines.append(f"📍 장소: '{place_text}' → 앨범·폴더·지명에 이 이름이 있는 사진")
    if person:
        lines.append(f"👤 인물: {person['name']}님이 나온 사진")
    if media_type == "video":
        lines.append("🎬 종류: 동영상만")
    elif media_type == "image":
        lines.append("🖼 종류: 사진만 (동영상 제외)")
    if fx.get("kind") == "screenshot":
        lines.append("📱 종류: 스크린샷만")
    elif fx.get("kind") == "live":
        lines.append("◉ 종류: 라이브 포토만 (길게 누르면 움직여요)")
    if fx.get("favorites"):
        lines.append("⭐ 즐겨찾기한 사진만")
    order_label = {"taken_asc": "오래된 순(촬영일)", "added_desc": "최근 올린 순",
                   "taken_desc": "최근 찍은 순"}.get(fx.get("order"))
    # 올린 시각 기준 질의는 위 '⬆️' 줄이 이미 순서를 말한다
    if order_label and not fx.get("upload"):
        lines.append(f"↕️ 정렬: {order_label}")
    if fx.get("limit"):
        lines.append(f"🔢 개수: {fx['limit']}장까지")
    if search_text:
        lines.append(f"🔎 사진 내용: '{search_text}' → 이미지 의미 검색"
                     + (" (확실히 일치하는 사진은 없어 비슷한 사진)" if low_conf else ""))
    for w in dropped:
        lines.append(f"➖ '{w}' → 촬영 상황을 말하는 표현이라 검색 조건에서 뺐어요")
    if relaxed:
        lines.append("🔄 조건 완화: " + ", ".join(RELAX_PHRASES.get(l, l) for l in relaxed))
    return lines


def _promote_landmark(search_text, place_text):
    """LLM·스킬이 '사진 내용'으로 분류한 명소 이름을 장소로 옮긴다.

    실사례: "아니 지리산에서 찍은 사진 보여 줘" → LLM이 search_text="지리산"
    (같은 문장이 장소로 분류될 때도 있다 — 해석이 매번 다르다). 이미지 모델은
    고유명사를 모르므로 지명이 내용어로 남으면 무관한 사진만 나온다.
    반환: (search_text, place_text)
    """
    from . import landmarks, skills
    if not search_text or place_text:
        return search_text, place_text
    hit = landmarks.detect(search_text, exclude=_CONTENT_WORDS)
    if not hit:
        return search_text, place_text
    return skills._strip_terms(hit["residual"]) or None, hit["name"]


def _combine_ids(base_ids, person_ids):
    """정제 대상(직전 결과)과 인물 필터의 교집합 — 순서는 base_ids 기준 유지."""
    if base_ids is None:
        return person_ids
    if person_ids is None:
        return base_ids
    pset = set(person_ids)
    return [i for i in base_ids if i in pset]


def _run_search(message, *, search_text, bbox, place, date_from, date_to,
                media_type, person, engine, skill_used=None, exclude_ids=None,
                hour_from=None, hour_to=None, place_text=None, base_ids=None,
                skill_id=None, date_label=None, dropped=(), state=None,
                notes=(), pending_skill=None, album=None, frame=None):
    from . import search_retry
    if state is None:
        state = _session(None)
    fx = frame or {}

    person_ids = db.person_media_ids(person["id"]) if person else None
    only_ids = _combine_ids(base_ids, person_ids)
    # 내용 검색(CLIP)은 관련도순 상위만, 위치/인물/날짜 필터만일 땐 그 그룹 전체.
    # "10장만"처럼 개수를 말했으면 그만큼.
    top_k = fx.get("limit") or (60 if search_text else 1000)
    plan = dict(
        search_text=search_text, date_from=date_from, date_to=date_to,
        media_type=media_type, raw_query=message, only_ids=only_ids,
        bbox=bbox, exclude_ids=exclude_ids, hour_from=hour_from,
        hour_to=hour_to, place_text=place_text, top_k=top_k,
        added_from=fx.get("added_from"), added_to=fx.get("added_to"),
        favorites=bool(fx.get("favorites")), kind=fx.get("kind"),
        months=fx.get("months"), order=fx.get("order"),
    )
    # 저품질 판정 기준·영어 재시도 함수 주입 (AI 스택이 있을 때만)
    quality_bar = english_fn = None
    if search_text and indexer.ai_available():
        try:
            from . import embedder
            P = embedder.params()
            quality_bar = search.quality_bar(P)
            if not embedder.needs_english():  # CLIP-ONNX는 find가 이미 영어 변환
                english_fn = llm._ko_to_en
        except Exception:
            pass
    results, relaxed = search_retry.run_with_retry(
        plan, search.find,
        place_name=place["name"] if place else None,
        quality_bar=quality_bar, english_fn=english_fn,
    )

    n = len(results)
    refined = base_ids is not None and album is None  # 앨범 안 검색은 '좁히기'가 아니다
    # 내용어 없는 필터 검색은 최근 top_k장까지만 보낸다. 상한에 닿았으면 실제 전체
    # 수를 세서 밝힌다 — "모두 1000장"이라 하면 거짓이 된다(작년 사진이 더 많을 때).
    total = None
    if not search_text and not relaxed and n >= top_k:
        total = len(search.find(**dict(plan, top_k=10 ** 9)))
        if total <= n:
            total = None
    which = {"taken_asc": "가장 오래된", "added_desc": "최근 올린"}.get(fx.get("order"), "최근")
    if fx.get("limit"):
        shown = (f"{which} {n:,}장을 보여드려요. (조건에 맞는 사진은 모두 {total:,}장)" if total
                 else f"모두 {n}장이에요.")
    else:
        shown = (f"모두 {total:,}장이에요. 그중 {which} {n:,}장을 보여드려요." if total
                 else f"모두 {n}장이에요.")
    how = _interpretation(place, place_text, search_text)
    # 이미지 근거만 있고 최고점이 기준선 근처 → 결과는 보여주되 솔직히 밝힌다
    scores = [r["score"] for r in results if r.get("score") is not None]
    low_conf = bool(search_text and quality_bar is not None and scores
                    and max(scores) < quality_bar)
    if album is not None:
        aname = f"'{album['name']}' 앨범"
        if n == 0:
            reply = (f"{aname}에는 그 조건에 맞는 사진이 없어요." if how
                     else f"{aname}에 사진이 없어요.")
        elif relaxed:
            phrase = ", ".join(RELAX_PHRASES.get(l, l) for l in relaxed)
            reply = f"{aname}에서 조건 그대로는 없어서 {phrase} 다시 찾았어요. {shown}"
        elif how:
            reply = f"{aname}에서 {how} 찾았어요. {shown}"
        else:
            reply = f"{aname}의 사진이에요. {shown}"
    elif n == 0:
        if refined:
            reply = "직전 결과 안에는 그 조건에 맞는 사진이 없어요."
        elif how:
            reply = f"{how} 찾아봤지만 맞는 사진이 없어요. 다른 말로 다시 말씀해 주시겠어요?"
        else:
            # 어떤 조건으로 찾았는지 밝힌다(이슈 #4) — "어제 올린 사진 보여줘"에 그냥 '찾지 못했어요'라
            # 하면 조건을 잘못 읽은 건지, 정말 없는 건지 알 수 없었다
            phrase = _frame_phrase(fx, date_label, media_type)
            reply = (f"{phrase} 찾아봤지만 없어요." if phrase
                     else "조건에 맞는 사진을 찾지 못했어요. 다른 말로 다시 말씀해 주시겠어요?")
    elif relaxed == ["nearest_time"]:
        reply = f"요청하신 시기의 사진이 없어서, 가장 가까운 시기의 사진 {n}장을 보여드릴게요."
    elif relaxed:
        how = ", ".join(RELAX_PHRASES.get(l, l) for l in relaxed)
        reply = f"조건 그대로는 없어서 {how} 다시 찾았어요. {shown}"
    elif refined:
        reply = f"그 중에서 {n}장으로 좁혔어요."
    elif person and not search_text and not place:
        reply = f"'{person['name']}'님이 나온 사진을 찾았어요. {shown}"
    elif how:
        reply = f"{how} 찾았어요. {shown}"
    else:
        phrase = _frame_phrase(fx, date_label, media_type)
        reply = f"{phrase} 찾았어요. {shown}" if phrase else f"찾았어요. {shown}"
    # "몇 장이야?" / "있어?" — 수·있음으로 답한다(이슈 #4). 결과 화면은 그대로 보여 준다
    ask = fx.get("ask")
    if ask and not refined:
        count = total or n
        capped = bool(search_text) and n >= top_k and not total
        many = f"{count:,}장이 넘어요" if capped else f"{count:,}장이에요"
        if how:
            topic = f"{how} 찾은 사진은"
        else:
            phrase = _frame_phrase(fx, date_label, media_type)
            topic = (phrase[:-1] + ("은" if phrase.endswith("을") else "는")
                     if phrase.endswith(("을", "를")) else "조건에 맞는 사진은")
        if album is not None:
            topic = f"'{album['name']}' 앨범에서 {topic}"
        if not count:
            reply = f"{topic} 없어요."
        elif relaxed:
            reply = f"{topic} 정확히 맞는 건 없어요. " + reply
        elif ask == "count":
            reply = f"{topic} 모두 {many}."
        else:
            reply = f"네, 있어요. {topic} 모두 {many}."
    if low_conf and n:
        reply += (f" 다만 '{search_text}'와 확실히 일치하는 사진은 없어서,"
                  " 비슷해 보이는 사진이라 정확하지 않을 수 있어요.")
    if media_type == "video":
        reply = _video_wording(reply)
        # 동영상은 얼굴 인식을 하지 않는다(태블릿 동영상 3,440개 중 얼굴 0) — 인물+동영상은 늘 0개.
        # 이유를 말하지 않으면 "없다"로 들린다(Gemini Live 실측 2026-12-06 "윤예소가 피아노 치는 동영상")
        if n == 0 and person:
            reply = (f"동영상은 아직 얼굴 인식을 하지 않아서 '{person['name']}'님이 나온 동영상은 찾을 수 없어요."
                     + (f" '{search_text} 동영상'처럼 인물 없이 말씀해 주세요." if search_text else ""))

    # 세션 상태에는 사용자가 요청한 원 조건을 저장 (피드백 교정은 원 의도 기준)
    state.update(
        query=message, place=place, bbox=bbox, search_text=search_text,
        date_from=date_from, date_to=date_to, media_type=media_type,
        person=person, hour_from=hour_from, hour_to=hour_to,
        place_text=place_text, result_ids=[r["id"] for r in results],
        total=total or n,       # 화면에 보인 것보다 조건에 맞는 사진이 많으면 앨범 만들 때 밝힌다
        skill_id=skill_id,      # 피드백을 귀속시킬 스킬
        view_credited=False,    # 열람 신호는 검색당 1회만 반영
        refined=refined,        # 정제 검색이면 긍정 피드백 때 스킬로 저장하지 않음
        album=album,            # 이어 묻기("그럼 작년 거는?")가 같은 앨범 안에서 찾도록
        date_label=date_label,  # 이어 묻기에서 기간을 물려줄 때 설명용
        # LLM 해석은 바로 스킬로 저장하지 않는다 — 사용자가 맞다고 하거나 결과를
        # 열어 봤을 때만(틀린 해석이 학습되던 문제: '지리산'을 사진 내용으로 저장)
        pending_skill=pending_skill if results and not low_conf else None,
    )
    explanation = list(notes) + (
        [f"📁 앨범: '{album['name']}' 안의 사진만"] if album is not None else []) + _explain(
        place=place, place_text=place_text, search_text=search_text,
        date_from=date_from, date_to=date_to, date_label=date_label,
        hour_from=hour_from, hour_to=hour_to, person=person,
        media_type=media_type, dropped=dropped, relaxed=relaxed,
        low_conf=low_conf, refined=refined, frame=fx)
    if total:
        explanation.append(f"📦 표시: 전체 {total:,}장 중 {which} {n:,}장")
    return {"reply": reply, "intent": "search", "engine": engine,
            "skill": skill_used, "place": place["name"] if place else None,
            "relaxed": relaxed, "results": results, "explanation": explanation,
            "total": total or n,
            "album": album["name"] if album is not None else None,
            "interpretation": {
                "place": place["name"] if place else place_text,
                "place_kind": (place.get("kind") or "region") if place
                else ("name" if place_text else None),
                "content": search_text, "low_confidence": low_conf}}


@app.post("/api/chat")
def chat(req: ChatRequest):
    # 모든 대화를 기록한다(이슈 #7) — 기능 개선 데이터. 기록 실패는 답에 영향 없음
    t0 = time.monotonic()
    out = _chat(req)
    convlog.log_turn(req, out, (time.monotonic() - t0) * 1000)
    return out


def _chat(req: ChatRequest):
    from . import landmarks, skills, places

    history = [{"role": t.role, "content": t.content} for t in (req.history or [])]
    message = req.message
    ls = _session(req.session_id)
    notes = []

    # 찾은 사진으로 앨범 만들기 — "이 사진들을 앨범으로 만들어줘"
    album_req = llm.detect_album_request(message)
    if album_req:
        return _album_from_results(req, album_req, ls)

    # 파일 이름으로 있는지 — "1517318306661 파일 있어?", "IMG_1234.jpg 백업됐어?" (이슈 #4).
    # 검색에 넘기면 사진 내용으로 보고 엉뚱한 60장을 보였다(태블릿 실측)
    token = _filename_token(message)
    if token:
        return _filename_lookup(token, ls)

    # 알람·타이머 — "10분 뒤 알람", "알람 설정해줘"(시간을 되묻고 다음 말로), "알람 꺼" (2026-12-29)
    alarm = alarms.handle(message, ls)
    if alarm:
        return alarm

    # 화면 조작 명령 — 브라우저 규칙이 못 잡은 '동작 같은 말'은 AI가 검색·동작·되묻기를 고른다.
    # 검색이면 None이 돌아와 아래 검색 흐름을 그대로 탄다.
    routed = commands.route(message, screen=req.screen, history=history)
    if routed:
        return routed

    # -2) "아니 ~ / 그거 말고 ~" — 직전 결과를 부정하며 새로 요청. 부정어만 떼고
    #     새 검색으로 처리하고, 직전 검색에 쓴 스킬은 틀린 것으로 기록한다.
    #     (예전엔 "아니야 ~"가 '틀렸어' 피드백으로 새어 위치 재검색이 됐다)
    corrected = llm.detect_correction(message)
    if corrected is not None:
        message = corrected
        if ls.get("query"):
            if ls.get("skill_id"):
                skills.penalize(ls["skill_id"], 1.0)
            notes.append("↩️ 직전 결과를 고쳐 달라는 말로 보고 새로 찾았어요")

    # -1) "그 중에서 ~" — 직전 검색 결과 안에서 좁히기 (연쇄 정제 가능).
    #     피드백 감지보다 먼저: "~것만 보여줘"가 피드백 'only'로 새는 것 방지.
    base_ids = None
    remainder = llm.detect_refine(message)
    if remainder is not None and ls.get("result_ids"):
        if not remainder:
            return {"reply": "직전 결과에서 무엇으로 좁힐까요? 예: \"밤에 찍은 것만\", \"강아지 나온 것만\"",
                    "intent": "chat", "engine": "instant", "results": []}
        base_ids = ls["result_ids"]
        message = remainder  # 이후 해석은 정제 조건만으로

    # 0) 교정 피드백이면 직전 검색을 위치 기준으로 다시
    if base_ids is None and corrected is None:
        fb = llm.detect_feedback(message)
        if fb and ls.get("query"):
            return _handle_feedback(message, fb, ls)

    # 0.5) 이어 묻기 — "그럼 작년 거는?", "제주도는?" — 바꾼 조건만 해석하고
    #      나머지는 직전 검색에서 물려받는다(아래 inherit).
    follow = None
    if base_ids is None and corrected is None and ls.get("query"):
        follow = llm.detect_followup(message)
        if follow is not None:
            message = follow

    # 0.7) 앨범 이름 — "쿤 앨범", "쿤 앨범에서 작년 바다 사진". 그 앨범 안에서 찾는다.
    album = None
    if base_ids is None:
        hit = _detect_album(message)
        if hit:
            album, message = hit
            base_ids = _album_ids(album)

    # 조건(촬영·올린 시기, 정렬, 개수, 즐겨찾기, 종류, 계절, 시간대)은 규칙으로 확정하고
    # 조건 말을 지운 나머지만 내용 해석에 쓴다 — 사양: claudedocs/search-query-cases.md
    fr = query_frame.parse(message)
    if fr["greeting"]:
        return {"reply": "안녕하세요! 찾고 싶은 사진을 말씀해 주세요.",
                "intent": "chat", "engine": "instant", "results": []}

    date_from, date_to, media_type = fr["date_from"], fr["date_to"], fr["media_type"]
    hour_from, hour_to = fr["hour_from"], fr["hour_to"]
    has_frame = query_frame.has_filter(fr)
    person = db.match_person_name(message)

    # 지명 감지 → 위치(GPS) 검색. 지명 뺀 나머지(residual)로 내용 의도 분석.
    # 지역 사전에 없으면 명소(산·공원·사찰 등) 사전 — LLM의 들쭉날쭉한 분류에
    # 맡기지 않고 여기서 먼저 잡는다.
    text = fr["residual"]
    place = places.detect(text) or landmarks.detect(text, exclude=_CONTENT_WORDS)
    bbox = place["bbox"] if place else None
    core = place["residual"] if place else text
    # 상황 말(여행·놀러·휴가…)은 사진에 보이는 내용이 아니다. 다른 조건이 있으면
    # 뺀다 — 장소·기간과 AND로 묶이면 그 사진 대부분이 빠진다(일본 236장 → 2장).
    # 상황 말뿐이면 남긴다(빼면 아무 조건도 없이 전체가 나온다).
    cleaned, dropped = llm.strip_occasion(core)
    if dropped and (has_frame or _has_other_condition(
            place, None, date_from, date_to, hour_from, person, media_type,
            skills._strip_terms(cleaned))):
        core = cleaned
    else:
        dropped = []
    has_content = bool(skills._strip_terms(core))

    search_text = None
    place_text = None
    engine = "location" if place else None
    skill_used = None
    skill_id = None

    learn_from = None  # 스킬 후보로 삼을 LLM 해석의 원문 (확인 뒤에만 저장)
    # 장소만 남았거나 이어 묻기에서 바꾼 조건이 날짜 등뿐이면 LLM이 필요 없다
    # 내용어가 없고 다른 조건이 있으면 LLM이 필요 없다 — "최근 업로드된 사진 보여줘"를
    # LLM에 넘기면 남은 "사진 보여줘"를 잡담으로 보거나 엉뚱한 내용어를 만든다
    if has_content or (follow is None and not album and not has_frame
                       and not _has_other_condition(place, None, date_from, date_to,
                                                    hour_from, person, media_type, None)):
        target = core
        skill, sim = skills.match(target)
        if skill:
            search_text, place_text = _promote_landmark(
                skill.get("search_text"),
                skill.get("place_text"))           # 지명은 재사용 시에도 메타 필터로
            media_type = media_type or skill.get("media_type")
            if skill.get("place") and not place:   # 스킬이 학습한 위치 선호
                place = skill["place"]; bbox = place["bbox"]
            engine = "skill"
            skill_used = skill["label"]
            skill_id = skill["id"]
            skills.record_use(skill["id"])
        else:
            parsed = llm.parse(target, history=history)
            # 정제 모드에서는 잡담 판정이어도 중단하지 않는다 —
            # "동영상만" 같은 순수 필터 발화는 quick_meta 필터만으로 좁힌다
            if parsed.get("intent") == "chat" and not place and base_ids is None:
                return {"reply": parsed.get("reply") or "무엇을 도와드릴까요?",
                        "intent": "chat", "engine": parsed.get("engine"), "results": []}
            search_text, place_text = _promote_landmark(
                parsed.get("search_text"), parsed.get("place_text"))
            media_type = media_type or parsed.get("media_type")
            date_from = parsed.get("date_from") or date_from
            date_to = parsed.get("date_to") or date_to
            if not person and parsed.get("person"):
                person = db.match_person_name(parsed["person"])
            engine = parsed.get("engine")
            # LLM 해석은 스킬 '후보'로만 둔다(_run_search가 세션에 보관). 사용자가
            # 맞다고 하거나 결과를 열어 보면 그때 저장 — 틀린 해석이 학습되지 않게.
            # 정제 조각("~것만")·이어 묻기 조각("작년 거는?")은 재사용 가치가 없다.
            if base_ids is None and follow is None and engine in _LLM_ENGINES:
                learn_from = target

    # LLM·스킬이 상황 말을 내용어로 남겼으면 같은 기준으로 뺀다 (LLM 해석은 흔들린다)
    if search_text:
        rest, more = llm.strip_occasion(search_text)
        rest = skills._strip_terms(rest)
        if more and (has_frame or _has_other_condition(
                place, place_text, date_from, date_to, hour_from, person, media_type, rest)):
            search_text = rest or None
            dropped += [w for w in more if w not in dropped]

    # LLM이 사진 내용으로 분류한 한 낱말이 실제 사진 지명이면 장소로 본다
    # (실사례: "나가노 사진" → 내용 '나가노' → 이미지 검색 1장. 지명은 'Nagano')
    if search_text and not place and not place_text:
        term = search_text.strip()
        if " " not in term and term not in _CONTENT_WORDS and search.place_alias(term):
            place_text, search_text = term, None

    # 스킬 후보는 장소 해석 전의 지명 문자열로 저장한다 (재사용 때 다시 푼다)
    skill_place_text = place_text

    # LLM이 분리한 지명이 등록 지역(places 사전)이면 정밀 GPS 검색으로 승격
    if place_text and not place:
        known = places.detect(place_text)
        if not known:
            lm = landmarks.resolve(place_text)
            known = dict(lm, residual="") if lm else None
        if known:
            place, bbox, place_text = known, known["bbox"], None

    date_label = fr["date_span"]
    if follow is not None:
        inherited = []
        if not place and not place_text:
            if ls.get("place"):
                place, bbox = ls["place"], ls["place"]["bbox"]
                inherited.append("장소")
            elif ls.get("place_text"):
                place_text = ls["place_text"]
                inherited.append("장소")
        if not (date_from or date_to) and (ls.get("date_from") or ls.get("date_to")):
            date_from, date_to = ls.get("date_from"), ls.get("date_to")
            date_label = ls.get("date_label")
            inherited.append("기간")
        if album is None and base_ids is None and ls.get("album"):
            album = ls["album"]
            base_ids = _album_ids(album)
            inherited.append("앨범")
        if hour_from is None and ls.get("hour_from") is not None:
            hour_from, hour_to = ls["hour_from"], ls["hour_to"]
            inherited.append("시간대")
        if not search_text and ls.get("search_text"):
            search_text = ls["search_text"]
            inherited.append("사진 내용")
        if not person and ls.get("person"):
            person = ls["person"]
            inherited.append("인물")
        if not media_type and ls.get("media_type"):
            media_type = ls["media_type"]
            inherited.append("종류")
        if inherited:
            notes.append(f"🔗 직전 검색에 이어서: {_topic('·'.join(inherited))} 그대로 썼어요")

    # 상황 말뿐인 요청("가족여행 사진")에서 LLM이 내용을 비우면 조건이 하나도
    # 없어 라이브러리 전체가 나온다 — 그럴 땐 상황 말이라도 내용으로 쓴다.
    if base_ids is None and not has_frame and not _has_other_condition(
            place, place_text, date_from, date_to, hour_from, person, media_type,
            search_text):
        occasion = llm.strip_occasion(message)[1]
        if occasion:
            search_text = occasion[0]

    pending_skill = None
    if learn_from and (search_text or skill_place_text):
        pending_skill = dict(question=learn_from, search_text=search_text,
                             media_type=media_type, place_text=skill_place_text)

    return _run_search(
        # "쿤 앨범"처럼 앨범 말을 떼면 빈 문장이 남는다 — 세션의 직전 검색어가
        # 비면 이어 묻기가 '직전 검색 없음'으로 보므로 원래 말을 쓴다
        message or req.message, search_text=search_text, bbox=bbox, place=place,
        date_from=date_from, date_to=date_to, media_type=media_type,
        person=person, engine=engine, skill_used=skill_used,
        hour_from=hour_from, hour_to=hour_to, place_text=place_text,
        base_ids=base_ids, skill_id=skill_id,
        date_label=date_label, dropped=dropped, state=ls, notes=notes,
        pending_skill=pending_skill, album=album, frame=fr,
    )


# ---------- 파일 이름으로 찾기 (이슈 #4) ----------
# 폰·카메라가 붙이는 이름(IMG_·DSC·PXL_·KakaoTalk_·Screenshot_), 날짜_시각(20230505_120000),
# 확장자가 있는 이름, '파일'이라는 말과 함께 쓴 긴 숫자(1517318306661)
_FILE_TOKEN = re.compile(
    r"(?<![\w.])("
    r"(?:IMG|DSC|DSCN|DSCF|PXL|MVIMG|VID|KakaoTalk|Screenshot|Screen_Recording)[_\-]?[\w\-]{3,}(?:\.[A-Za-z0-9]{2,4})?"
    r"|\d{8}[_\-]\d{4,6}\w*(?:\.[A-Za-z0-9]{2,4})?"
    r"|[\w\-]{3,}\.(?:jpe?g|png|heic|heif|gif|webp|dng|mp4|mov|m4v|3gp)"
    r"|\d{8,})(?![\w])", re.I)
_FILE_WORD = re.compile(r"파일|파일명|이름")


def _filename_token(message):
    m = _FILE_TOKEN.search(message or "")
    if not m:
        return None
    token = m.group(1)
    # 숫자만 있는 긴 토큰은 '파일'이라는 말이 있을 때만 — 전화번호·날짜 오인 방지
    if token.isdigit() and not _FILE_WORD.search(message):
        return None
    return token


def _filename_lookup(token, ls):
    """파일 이름에 token이 들어간 사진이 있는지 — 휴지통에 있는 것도 알려 준다."""
    like = f"%{token.lower()}%"
    with db.conn() as c:
        rows = c.execute(
            "SELECT id, trashed_at FROM media WHERE lower(path) LIKE ? AND live_of IS NULL",
            (like,)).fetchall()
    live = [r["id"] for r in rows if not r["trashed_at"]]
    trashed = len(rows) - len(live)
    items = db.list_photos(ids=live, limit=len(live) or 1) if live else []
    explanation = [f"📁 파일 이름에 '{token}'이 들어간 사진" + (f" (휴지통 {trashed}개 별도)" if trashed else "")]
    if not items:
        reply = (f"'{token}' 파일은 휴지통에 있어요({trashed}개). 휴지통에서 복원할 수 있어요." if trashed
                 else f"'{token}' 이름의 파일은 없어요. 아직 백업되지 않았거나 이름이 다를 수 있어요.")
        return {"reply": reply, "intent": "chat", "engine": "filename", "results": [],
                "explanation": explanation}
    if len(items) == 1:
        it = items[0]
        name = (it["path"] or "").rsplit("/", 1)[-1]
        t = it.get("taken_at") or ""
        # 음성으로 읽히므로 "2018.01.30"이 아니라 "2018년 1월 30일"
        when = (f" {int(t[:4])}년 {int(t[5:7])}월 {int(t[8:10])}일 찍은 사진이에요."
                if len(t) >= 10 and t[:4].isdigit() else "")
        reply = f"네, 있어요. '{name}'{when}"
    else:
        reply = f"네, '{token}'이 들어간 파일이 {len(items):,}개 있어요."
    if trashed:
        reply += f" 휴지통에도 {trashed}개 있어요."
    ls.update(query=token, result_ids=[it["id"] for it in items])
    return {"reply": reply, "intent": "search", "engine": "filename",
            "results": [dict(it, score=None) for it in items], "explanation": explanation,
            "total": len(items)}


_ALBUM_JOSA = r"(?:에서|안에서|속|의|에|은|는|이|가|을|를|도)?"


def _detect_album(message):
    """말에서 사용자 앨범을 찾는다 → (앨범, 앨범 말을 뺀 나머지) 또는 None.

    - '앨범'과 함께 말하면("쿤 앨범", "쿤앨범에서", "앨범 쿤") 이름 길이와 무관하게.
      이름 검색(search._name_words)은 한 글자 낱말을 버리므로 '쿤' 같은 이름은
      이 경로가 아니면 이미지 검색어로 새어 엉뚱한 사진이 나왔다.
    - '앨범' 없이 핵심어가 앨범 이름과 똑같으면 — 두 글자 이상만(오인 방지).
    이름이 겹치면 더 긴 이름을 고른다.
    """
    from . import skills
    albums = [a for a in db.list_albums() if (a.get("name") or "").strip()]
    best = None
    for a in albums:
        n = re.escape(a["name"].strip())
        pat = re.compile(
            rf"(?<![가-힣A-Za-z0-9]){n}\s*앨범{_ALBUM_JOSA}"
            rf"|앨범\s*{n}{_ALBUM_JOSA}(?![가-힣A-Za-z0-9])", re.I)
        m = pat.search(message)
        if m and (best is None or len(a["name"]) > len(best[0]["name"])):
            best = (a, m)
    if best:
        a, m = best
        rest = message[:m.start()] + " " + message[m.end():]
        return a, re.sub(r"\s+", " ", rest).strip()
    core = re.sub(r"\s+", "", skills._strip_terms(message)).lower()
    for a in albums:
        name = re.sub(r"\s+", "", a["name"]).lower()
        if len(name) >= 2 and name == core:
            return a, ""
    return None


def _album_name_for(ls, ids):
    """직전 검색으로 앨범 이름 짓기 — "제주도 바다 2025.07" (장소·내용·인물 + 촬영 기간)."""
    from . import skills
    place = ls.get("place")
    parts = [place["name"] if place else ls.get("place_text"), ls.get("search_text"),
             ls["person"]["name"] if ls.get("person") else None]
    name = " ".join(dict.fromkeys(p for p in parts if p))
    if not name:
        name = skills._strip_terms(ls.get("query") or "") or "찾은 사진"
    lo, hi = db.taken_range(ids)
    if lo:
        a, b = lo[:7].replace("-", "."), hi[:7].replace("-", ".")
        name += f" {a}" if a == b else f" {a}~{b}"
    taken = {(x["name"] or "").strip() for x in db.list_albums()}
    base, n = name, 2
    while name in taken:        # 지은 이름이 겹치면 남의 앨범에 섞지 않는다
        name, n = f"{base} ({n})", n + 1
    return name


def _album_from_results(req, ar, ls):
    """직전 검색 결과(또는 골라 둔 사진)를 앨범으로 — 있는 이름이면 그 앨범에 넣는다."""
    if llm.detect_refine(req.message) is not None:
        return {"reply": "먼저 \"그 중에서 ~만\"으로 좁힌 다음, \"이 사진들 앨범으로 만들어줘\"라고 말씀해 주세요.",
                "intent": "chat", "engine": "instant", "results": []}
    searched = None
    if ar["search"]:            # "제주도 바다 사진 찾아서 앨범으로 만들어줘" — 먼저 찾는다
        searched = chat(ChatRequest(message=ar["search"], history=req.history,
                                    session_id=req.session_id))
        if searched.get("intent") != "search" or not searched["results"]:
            return searched
    picked = [] if searched else [i for i in (req.selected_ids or []) if db.get_media(i)]
    ids = picked or list(ls.get("result_ids") or [])
    if not ids:
        return {"reply": "앨범에 넣을 사진이 없어요. 먼저 사진을 찾은 다음 "
                         "\"이 사진들 앨범으로 만들어줘\"라고 말씀해 주세요.",
                "intent": "chat", "engine": "instant", "results": []}

    want = (ar["name"] or "").strip()
    album = next((a for a in db.list_albums()
                  if want and (a["name"] or "").strip().lower() == want.lower()), None)
    created = album is None
    if created:
        name = want or _album_name_for(ls, ids)
        album = {"id": db.create_album(name), "name": name}
    before = set(_album_ids(album)) if not created else set()
    db.add_to_album(album["id"], ids)
    added = sum(1 for i in ids if i not in before)

    what = "고른" if picked else "찾은"
    if created:
        reply = f"'{album['name']}' 앨범을 만들고 {what} {added:,}개를 넣었어요."
    elif added:
        reply = f"'{album['name']}' 앨범에 {what} {added:,}개를 넣었어요."
    else:
        reply = f"{what} 사진은 이미 모두 '{album['name']}' 앨범에 있어요."
    if not created and added < len(ids) and added:
        reply += f" ({len(ids) - added:,}개는 이미 들어 있었어요)"
    total = ls.get("total") or 0
    if not picked and total > len(ids):
        reply += f" 조건에 맞는 사진은 모두 {total:,}장인데, 화면에 보인 {len(ids):,}장만 넣었어요."
    out = {"reply": reply, "intent": "album", "engine": "instant", "results": [],
           "album_id": album["id"], "album_name": album["name"], "created": created}
    if searched:                # 찾은 결과도 화면에 보여 준다
        out.update(intent="search", results=searched["results"],
                   explanation=searched.get("explanation"),
                   reply=searched["reply"] + " " + reply)
    return out


def _album_ids(album):
    return [it["id"] for it in db.list_photos(album_id=album["id"], limit=1000000)]


def _has_other_condition(place, place_text, date_from, date_to, hour_from,
                         person, media_type, content):
    """상황 말을 빼도 검색 조건이 남는가."""
    return bool(place or place_text or date_from or date_to or hour_from is not None
                or person or media_type or content)


def _handle_feedback(message, fb, ls):
    """직전 검색에 대한 피드백 처리 — 긍정은 학습 강화, 부정은 교정+약화."""
    from . import skills, places

    # 긍정 — 사용한 스킬을 강화하고, 스킬 없이 찾은 검색은 지금 스킬로 확정 저장
    if fb["type"] == "positive":
        sid = ls.get("skill_id")
        if sid:
            skills.reinforce(sid, 1.0)
        elif ls.get("pending_skill"):   # LLM 해석 후보 — 사용자가 맞다고 했다
            sk = skills.add(**ls["pending_skill"])
            if sk:
                skills.reinforce(sk["id"], 1.0)
                ls["skill_id"] = sk["id"]
            ls["pending_skill"] = None
        elif not ls.get("refined") and (
                ls.get("search_text") or ls.get("place") or ls.get("place_text")):
            sk = skills.add(ls["query"], ls.get("search_text"), ls.get("media_type"),
                            place=ls.get("place"), place_text=ls.get("place_text"))
            if sk:
                skills.reinforce(sk["id"], 1.0)
                ls["skill_id"] = sk["id"]
        return {"reply": "다행이에요! 이 검색 방법은 기억해 뒀다가 다음엔 더 빨리 찾아드릴게요.",
                "intent": "chat", "engine": "feedback", "results": []}

    # 부정 — 사용한 스킬의 신뢰도 하락 (완전히 틀림은 강하게, 부분 교정은 절반)
    sid = ls.get("skill_id")
    if sid:
        skills.penalize(sid, 1.0 if fb["type"] == "wrong" else 0.5)

    place = places.detect(message) or ls.get("place")

    if not place:
        # 스킬 경유 검색이 틀렸다면 스킬을 우회해 LLM 재해석으로 1회 재시도
        if fb["type"] == "wrong" and sid:
            parsed = llm.parse(ls["query"])
            if parsed.get("intent") == "search":
                result = _run_search(
                    ls["query"], search_text=parsed.get("search_text"),
                    bbox=None, place=None,
                    date_from=parsed.get("date_from") or ls.get("date_from"),
                    date_to=parsed.get("date_to") or ls.get("date_to"),
                    media_type=parsed.get("media_type") or ls.get("media_type"),
                    person=ls.get("person"), hour_from=ls.get("hour_from"),
                    hour_to=ls.get("hour_to"),
                    place_text=parsed.get("place_text"), engine="reparse",
                    state=ls,
                )
                result["reply"] = "다시 해석해서 찾아봤어요. " + result["reply"]
                return result
        return {"reply": "어느 지역 사진인지 알려주시면 위치 정보로 정확히 찾아드릴게요. 예: \"제주도 사진\"",
                "intent": "chat", "engine": "instant", "results": []}

    result = _run_search(
        ls["query"], search_text=ls.get("search_text"), bbox=place["bbox"],
        place=place, date_from=ls.get("date_from"), date_to=ls.get("date_to"),
        media_type=ls.get("media_type"), person=ls.get("person"),
        hour_from=ls.get("hour_from"), hour_to=ls.get("hour_to"), engine="location",
        state=ls,
    )
    # 피드백을 스킬로 학습 → 다음에 같은 류 질의는 위치로 처리
    sk = skills.add(ls["query"], ls.get("search_text"), ls.get("media_type"), place=place)
    if sk:
        ls["skill_id"] = sk["id"]  # 이어지는 피드백을 이 스킬에 귀속
    n = len(result["results"])
    result["reply"] = (f"네, {place['name']} 위치 정보를 기준으로 다시 찾았어요. "
                       f"이제 {n}장이에요. 앞으로 비슷한 검색도 위치로 정확히 찾을게요.")
    result["engine"] = "feedback"
    return result


class ViewFeedback(BaseModel):
    media_id: str
    session_id: Optional[str] = None


@app.post("/api/feedback/view")
def feedback_view(req: ViewFeedback):
    """암묵적 긍정 신호 — 검색 결과에서 사진을 크게 열어봤다는 것은
    검색이 의도에 맞았을 가능성이 높다는 뜻. 저가중(+0.3)으로 스킬 강화.

    검색당 1회만 반영 — 슬라이드쇼·연속 열람으로 과대 학습되는 것 방지.
    """
    from . import skills
    ls = _session(req.session_id)
    if req.media_id not in (ls.get("result_ids") or []) or ls.get("view_credited"):
        return {"ok": True, "credited": False}
    if not ls.get("skill_id") and ls.get("pending_skill"):
        # LLM 해석 후보를 이제 저장 — 결과를 열어 봤다는 건 해석이 맞았을 가능성이
        # 높다. (낮은 신뢰도 검색은 애초에 후보로 남기지 않는다 — _run_search)
        sk = skills.add(**ls["pending_skill"])
        ls["pending_skill"] = None
        if sk:
            ls["skill_id"] = sk["id"]
    if ls.get("skill_id"):
        ls["view_credited"] = True
        skills.reinforce(ls["skill_id"], 0.3)
        return {"ok": True, "credited": True}
    return {"ok": True, "credited": False}


# ---------- 검색 스킬 / 도움말 ----------

@app.get("/api/skills")
def list_skills():
    from . import skills
    return {"skills": skills.list_skills()}


@app.delete("/api/skills/{skill_id}")
def delete_skill(skill_id: str):
    from . import skills
    return {"ok": skills.delete(skill_id)}


@app.get("/api/help")
def help_info():
    from . import skills
    return {
        "examples": [
            "제주도 사진 보여줘",        # 지역명 → 위치(GPS)로 정확히
            "부산에서 찍은 바다 사진",
            "작년 여름 사진",
            "3년 전 가을 단풍 사진",
            "밤에 찍은 도시 야경",
            "강아지 사진 찾아줘",
            "엄마가 나온 사진",          # 인물 이름 → 인물 검색
            "불꽃놀이 영상",
        ],
        "tips": [
            "지역명(제주도·부산·서울 등)을 말하면 사진의 위치 정보로 정확히 찾아요.",
            "결과에 다른 지역이 섞이면 ‘제주도 것만 보여줘’처럼 말하면 위치로 바로잡고 학습해요.",
            "‘작년/3년 전/지난달’ 같은 날짜를 함께 말하면 그 기간으로 좁혀줘요.",
            "‘영상/동영상’이라고 하면 동영상만, 인물 이름을 말하면 그 사람 사진을 찾아요.",
            "한 번 찾은 검색은 스킬로 저장돼, 비슷한 질문은 즉시 처리돼요.",
        ],
        "skills": skills.list_skills(),
    }


# ---------- 즐겨찾기 ----------

@app.post("/api/media/{media_id}/favorite")
def favorite(media_id: str, req: FavoriteSet):
    db.set_favorite(media_id, req.value)
    return {"ok": True, "favorite": req.value}


@app.post("/api/media/{media_id}/location")
def set_location(media_id: str, req: LocationSet):
    """지도에서 수동 지정한 촬영 위치 저장 (GPS 없는 사진 보완)."""
    if not db.get_media(media_id):
        return JSONResponse({"error": "not found"}, status_code=404)
    lat = req.lat if req.lat is not None and req.lon is not None else None
    lon = req.lon if lat is not None else None
    db.set_location(media_id, lat, lon)
    return {"ok": True, "lat": lat, "lon": lon}


# ---------- 코멘트 ----------

@app.post("/api/media/{media_id}/comment")
def set_comment(media_id: str, req: CommentSet):
    if not db.get_media(media_id):
        return JSONResponse({"error": "not found"}, status_code=404)
    text = req.comment.strip()
    emb = search.embed_comment(text) if text else None
    db.set_comment(media_id, text, emb)
    return {"ok": True, "comment": text}


# ---------- 휴지통 ----------

@app.get("/api/trash")
def trash_list():
    return {"items": db.list_trash()}


@app.post("/api/media/{media_id}/playback")
def media_playback(media_id: str):
    """화면이 안 나오는 동영상 — 변환 상태를 알려 주고, 아직이면 다음 차례로 당긴다."""
    return {"status": playback.request(media_id)}


@app.get("/api/media/{media_id}/live")
def media_live(media_id: str):
    """라이브 포토의 움직이는 부분 — 브라우저용 변환본이 있으면 그것, 없으면 원본."""
    m = db.get_media(media_id)
    v = db.get_media(m["live_video"]) if m and m.get("live_video") else None
    p = _media_file(v) if v else None
    if not p:
        return JSONResponse({"error": "not found"}, status_code=404)
    conv = playback.ready_file(v["id"], p)
    return FileResponse(conv, media_type="video/mp4") if conv else FileResponse(p)


@app.post("/api/media/{media_id}/trash")
def trash_media(media_id: str):
    return {"ok": indexer.move_to_trash(media_id)}


@app.post("/api/media/{media_id}/restore")
def restore_media(media_id: str):
    return {"ok": indexer.restore_from_trash(media_id)}


@app.delete("/api/media/{media_id}")
def delete_media(media_id: str):
    return {"ok": indexer.delete_permanently(media_id)}


@app.post("/api/trash/empty")
def empty_trash():
    n = 0
    for it in db.list_trash():
        if indexer.delete_permanently(it["id"]):
            n += 1
    return {"ok": True, "deleted": n}


# ---------- 앨범 ----------

@app.get("/api/albums")
def albums():
    return {"albums": db.list_albums()}


@app.post("/api/albums")
def create_album(req: AlbumCreate):
    aid = db.create_album(req.name.strip() or "이름 없는 앨범")
    return {"ok": True, "id": aid}


@app.put("/api/albums/{album_id}")
def rename_album(album_id: int, req: AlbumRename):
    db.rename_album(album_id, req.name.strip())
    return {"ok": True}


@app.delete("/api/albums/{album_id}")
def delete_album(album_id: int):
    db.delete_album(album_id)
    return {"ok": True}


@app.get("/api/albums/{album_id}")
def album_detail(album_id: int):
    a = db.get_album(album_id)
    if not a:
        return JSONResponse({"error": "not found"}, status_code=404)
    return {"album": a, "items": db.list_photos(album_id=album_id)}


@app.post("/api/albums/{album_id}/items")
def add_album_items(album_id: int, req: MediaIds):
    db.add_to_album(album_id, req.media_ids)
    return {"ok": True}


@app.post("/api/albums/{album_id}/items/remove")
def remove_album_items(album_id: int, req: MediaIds):
    db.remove_from_album(album_id, req.media_ids)
    return {"ok": True}


# ---------- 인물 ----------

@app.get("/api/persons")
def persons():
    return {"persons": db.list_persons()}


@app.get("/api/persons/{person_id}")
def person_detail(person_id: int):
    p = db.get_person(person_id)
    if not p:
        return JSONResponse({"error": "not found"}, status_code=404)
    ids = db.person_media_ids(person_id)
    return {"person": p, "items": db.list_photos(ids=ids)}


@app.put("/api/persons/{person_id}")
def rename_person(person_id: int, req: PersonRename):
    final_id = db.rename_person(person_id, req.name.strip())
    merged = final_id != person_id
    return {"ok": True, "id": final_id, "merged": merged}


@app.get("/faces/{face_id}.jpg")
def face_thumb(face_id: int):
    from .faces import FACES_DIR
    p = FACES_DIR / f"{face_id}.jpg"
    if not p.is_file():
        return JSONResponse({"error": "not found"}, status_code=404)
    return FileResponse(p)


# ---------- 미디어 파일 ----------

_HEIC_CACHE = BASE_DIR / "data" / "preview"


@app.get("/media/{rel_path:path}")
def media(rel_path: str):
    p = (indexer.PHOTOS_DIR / rel_path).resolve()
    if not str(p).startswith(str(indexer.PHOTOS_DIR.resolve())) or not p.is_file():
        return JSONResponse({"error": "not found"}, status_code=404)
    # HEIC/HEIF는 브라우저가 표시 못 하므로 JPEG로 변환해 제공(디스크 캐시)
    if p.suffix.lower() in (".heic", ".heif"):
        try:
            import hashlib
            st = p.stat()
            digest = hashlib.md5(f"{p}-{int(st.st_mtime)}-{st.st_size}".encode()).hexdigest()
            cached = _HEIC_CACHE / f"{digest}.jpg"
            if not cached.is_file():
                from PIL import Image
                _HEIC_CACHE.mkdir(parents=True, exist_ok=True)
                img = Image.open(p)
                img = indexer.ImageOps.exif_transpose(img).convert("RGB")
                img.save(cached, "JPEG", quality=88)
            return FileResponse(cached, media_type="image/jpeg")
        except Exception:
            return FileResponse(p)  # 변환 실패 시 원본
    # 브라우저가 못 띄우는 동영상(아이폰 HEVC 등)은 H.264 변환본이 있으면 그걸 준다
    if p.suffix.lower() in indexer.VIDEO_EXTS:
        conv = playback.ready_file(indexer.media_id_for(rel_path), p)
        if conv:
            return FileResponse(conv, media_type="video/mp4")
    return FileResponse(p)


def _media_file(m):
    """미디어 행 → 실제 원본 파일 경로 (휴지통이면 휴지통 사본). 없으면 None."""
    if m.get("trashed_at") and m.get("trash_path"):
        root = db.DATA_DIR.resolve()
        p = (db.DATA_DIR / m["trash_path"]).resolve()
    else:
        root = indexer.PHOTOS_DIR.resolve()
        p = (indexer.PHOTOS_DIR / m["path"]).resolve()
    return p if str(p).startswith(str(root)) and p.is_file() else None


class _ChunkSink:
    """zipfile이 쓰는 바이트를 모아 두는 비탐색(non-seekable) 출력 —
    StreamingResponse 제너레이터가 조금씩 꺼내 보낸다."""

    def __init__(self):
        self.buf = bytearray()
        self.pos = 0

    def write(self, b):
        self.buf += b
        self.pos += len(b)
        return len(b)

    def tell(self):
        return self.pos

    def flush(self):
        pass

    def take(self):
        out, self.buf = bytes(self.buf), bytearray()
        return out


def _zip_stream(files):
    """[(zip 안 이름, 경로)] → ZIP 바이트 조각. 사진·영상은 이미 압축돼 있어
    저장(STORED)만 하고, 1MB씩 읽어 보내 메모리에 통째로 올리지 않는다."""
    import zipfile
    from datetime import datetime as _dt
    sink = _ChunkSink()
    with zipfile.ZipFile(sink, "w", compression=zipfile.ZIP_STORED) as zf:
        for name, path in files:
            info = zipfile.ZipInfo(name, date_time=_dt.fromtimestamp(
                path.stat().st_mtime).timetuple()[:6])
            with zf.open(info, "w", force_zip64=True) as dst, open(path, "rb") as src:
                while True:
                    chunk = src.read(1024 * 1024)
                    if not chunk:
                        break
                    dst.write(chunk)
                    yield sink.take()
            yield sink.take()
    yield sink.take()  # 중앙 디렉터리


@app.post("/api/download")
def download(ids: str = Form(...)):
    """선택한 사진 원본 내려받기 — 한 장이면 원본 그대로, 여러 장이면 ZIP.

    브라우저 폼 POST로 받는다(선택이 수천 장이면 URL에 다 못 싣고, 폼 제출은
    브라우저가 파일 다운로드로 직접 처리해 페이지 메모리를 쓰지 않는다).
    """
    from datetime import datetime as _dt
    from urllib.parse import quote
    files, used = [], set()
    for mid in dict.fromkeys(i for i in ids.split(",") if i):
        m = db.get_media(mid)
        p = _media_file(m) if m else None
        if not p:
            continue
        name, n = p.name, 1
        while name.lower() in used:  # 폴더가 달라도 파일명이 같을 수 있다
            name = f"{p.stem}_{n}{p.suffix}"
            n += 1
        used.add(name.lower())
        files.append((name, p))
    if not files:
        return JSONResponse({"error": "내려받을 파일이 없습니다"}, status_code=404)
    if len(files) == 1:
        return FileResponse(files[0][1], filename=files[0][0])
    zname = f"photonest-{_dt.now():%Y%m%d-%H%M}-{len(files)}장.zip"
    return StreamingResponse(
        _zip_stream(files), media_type="application/zip",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(zname)}"})


@app.get("/thumbs/{item_id}.jpg")
def thumb(item_id: str):
    p = indexer.THUMBS_DIR / f"{item_id}.jpg"
    if not p.is_file():
        return JSONResponse({"error": "not found"}, status_code=404)
    return FileResponse(p)


# ---------- 프론트엔드 ----------

_ASSET_V = re.compile(r"([\w.\-/]+\.(?:js|css))\?v=[^\"']*")


def _frontend_build():
    """화면 파일들의 가장 최근 수정 시각 — 화면이 예전 코드로 남아 있는지 가리는 버전 번호.

    2026-12-17: 태블릿에서 '새로고침했다'는데 대화 기록상 화면은 닷새 전 코드로 돌고 있었다(새 기록 항목이 없고
    감지 기준·'띵'이 그대로). 화면이 자기 버전과 서버 버전을 비교해 다르면 새로고침 안내를 띄운다.
    """
    newest = 0
    for p in FRONTEND_DIR.glob("*"):
        if p.suffix in (".js", ".css", ".html"):
            try:
                newest = max(newest, int(p.stat().st_mtime))
            except OSError:
                pass
    return newest


@app.get("/api/version")
def version():
    return {"build": _frontend_build()}


def _stamped_index(page="index.html"):
    """index.html의 ?v= 를 파일의 실제 수정시각으로 바꿔 내보낸다.

    번호를 손으로 올리는 방식은 잊기 쉽다 — 실제로 views.js를 고치고 ?v=를
    안 올려서, 태블릿 브라우저가 몇 커밋 전 스크립트를 계속 캐시에서 썼다.
    파일이 바뀌면 주소가 자동으로 달라지도록 서버가 채워 넣는다.
    (CDN 주소는 ?v= 가 없어 건드리지 않는다.)
    """
    html = (FRONTEND_DIR / page).read_text(encoding="utf-8")

    def stamp(m):
        name = m.group(1)
        try:
            return f"{name}?v={int((FRONTEND_DIR / name).stat().st_mtime)}"
        except OSError:
            return m.group(0)  # 없는 파일은 그대로 둔다

    return _ASSET_V.sub(stamp, html).replace("__PN_BUILD__", str(_frontend_build()))


@app.get("/", response_class=HTMLResponse)
@app.get("/index.html", response_class=HTMLResponse)
def index():
    # 캐시 방지 — 여기서 스크립트 주소가 정해지므로 이 문서만은 매번 새로 받아야 한다
    return HTMLResponse(_stamped_index(), headers={"Cache-Control": "no-cache"})


@app.get("/wakeword-poc.html", response_class=HTMLResponse)
def wakeword_poc():
    # 측정 페이지도 같은 방식 — 태블릿이 예전 측정 스크립트를 캐시에서 써서 새 항목이 빠졌다
    return HTMLResponse(_stamped_index("wakeword-poc.html"), headers={"Cache-Control": "no-cache"})


@app.get("/live-poc.html", response_class=HTMLResponse)
def live_poc():
    # 음성 대화(Gemini Live) 측정 페이지 — 이슈 #1 3단계
    return HTMLResponse(_stamped_index("live-poc.html"), headers={"Cache-Control": "no-cache"})


@app.get("/convlog.html", response_class=HTMLResponse)
def convlog_page():
    # 대화 기록 검토 페이지 — 이슈 #7
    return HTMLResponse(_stamped_index("convlog.html"), headers={"Cache-Control": "no-cache"})


@app.websocket("/{path:path}")
async def no_websocket(ws: WebSocket, path: str):
    """처리하는 곳이 없는 웹소켓은 여기서 닫는다.

    아래 정적 파일 마운트는 HTTP만 받아서, 웹소켓이 거기까지 떨어지면
    AssertionError로 500이 난다 (scope["type"] == "http").
    """
    await ws.close(code=1008)


app.mount("/", StaticFiles(directory=FRONTEND_DIR, html=True), name="frontend")
