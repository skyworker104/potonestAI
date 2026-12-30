"""대기 화면 대시보드 — 오늘의 추천 사진, 서울 날씨, 다음 공휴일.

브라우저(frontend/dashboard.js)가 /api/dashboard 하나로 받아 그린다.
- 추천 사진: 하루 한 번 고르고(같은 날은 같은 목록) 메모리에 둔다 — 태블릿 부담 최소화
- 날씨: Open-Meteo(키 없음) 30분 캐시, 실패하면 직전 값(6시간까지) 또는 None
- 공휴일: holidays 패키지(음력·대체공휴일 포함). 없으면 None — 화면은 그 줄만 숨긴다
설계: claudedocs/standby-dashboard.md, 이슈 #2
"""
import json
import random
import re
import threading
import time
import urllib.request
from datetime import date, datetime
from typing import Optional

from fastapi import APIRouter

from . import db

router = APIRouter()

SEOUL = (37.5665, 126.9780)
WEATHER_TTL = 30 * 60
WEATHER_STALE_OK = 6 * 3600
PHOTO_LIMIT = 40
PER_DAY_CAP = 3          # 같은 날 찍은 사진은 이만큼만 — 연사·한 행사에 몰리지 않게
TEXT_HEAVY = 40          # OCR 글자 수가 이보다 많으면 문서·스크린샷으로 보고 뺀다
_SCREENSHOT_NAME = re.compile(r"screenshot|screen ?shot|스크린샷|캡처|capture", re.I)

# WMO 날씨 코드 → (설명, 아이콘)
_WMO = {
    0: ("맑음", "☀️"), 1: ("대체로 맑음", "🌤️"), 2: ("구름 조금", "⛅"), 3: ("흐림", "☁️"),
    45: ("안개", "🌫️"), 48: ("안개", "🌫️"),
    51: ("이슬비", "🌦️"), 53: ("이슬비", "🌦️"), 55: ("이슬비", "🌦️"),
    56: ("어는 이슬비", "🌧️"), 57: ("어는 이슬비", "🌧️"),
    61: ("약한 비", "🌧️"), 63: ("비", "🌧️"), 65: ("강한 비", "🌧️"),
    66: ("어는 비", "🌧️"), 67: ("어는 비", "🌧️"),
    71: ("약한 눈", "🌨️"), 73: ("눈", "🌨️"), 75: ("많은 눈", "❄️"), 77: ("싸락눈", "🌨️"),
    80: ("소나기", "🌦️"), 81: ("소나기", "🌦️"), 82: ("강한 소나기", "⛈️"),
    85: ("눈 소나기", "🌨️"), 86: ("눈 소나기", "🌨️"),
    95: ("뇌우", "⛈️"), 96: ("우박 동반 뇌우", "⛈️"), 99: ("우박 동반 뇌우", "⛈️"),
}

_weather = {"at": 0.0, "data": None}
_photos = {"date": None, "items": []}


# ---------- 날씨 ----------

def _fetch_weather():
    lat, lon = SEOUL
    url = ("https://api.open-meteo.com/v1/forecast"
           f"?latitude={lat}&longitude={lon}&current=temperature_2m,weather_code"
           "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max"
           "&timezone=Asia%2FSeoul&forecast_days=1")
    req = urllib.request.Request(url, headers={"User-Agent": "PhotoNest"})
    with urllib.request.urlopen(req, timeout=8) as r:
        return json.loads(r.read())


def parse_weather(raw):
    cur, day = raw["current"], raw["daily"]
    code = int(cur["weather_code"])
    desc, icon = _WMO.get(code, ("", "🌡️"))
    pop = (day.get("precipitation_probability_max") or [None])[0]
    return {
        "temp": round(cur["temperature_2m"]), "code": code, "desc": desc, "icon": icon,
        "max": round(day["temperature_2m_max"][0]), "min": round(day["temperature_2m_min"][0]),
        "pop": pop,
    }


def weather(now=None):
    now = now or time.time()
    if _weather["data"] and now - _weather["at"] < WEATHER_TTL:
        return _weather["data"]
    try:
        data = parse_weather(_fetch_weather())
    except Exception:
        # 인터넷이 잠깐 끊겨도 직전 값이 너무 오래되지 않았으면 그대로 보여 준다
        if _weather["data"] and now - _weather["at"] < WEATHER_STALE_OK:
            return _weather["data"]
        return None
    _weather.update(at=now, data=data)
    return data


# ---------- 공휴일 ----------

def next_holiday(today):
    """오늘 이후(오늘 포함) 가장 가까운 공휴일 {date, name, days}. 패키지가 없으면 None."""
    try:
        import holidays
    except ImportError:
        return None
    kr = holidays.KR(years=[today.year, today.year + 1], language="ko")
    upcoming = sorted((d, n) for d, n in kr.items() if d >= today)
    if not upcoming:
        return None
    d, name = upcoming[0]
    return {"date": d.isoformat(), "name": name, "days": (d - today).days}


# ---------- 오늘의 추천 사진 ----------

def _anniversary(taken, today):
    """찍은 날이 지난해들의 '오늘' 근처면 (몇 년 전, 며칠 차이). 아니면 None.

    해가 바뀌는 때를 위해 그해와 다음 해의 '오늘'을 모두 견준다
    (1월 1일에 3년 전 12월 30일도 '이맘때'다). 2월 29일은 28일로 본다.
    """
    best = None
    for y in (taken.year, taken.year + 1):
        if y >= today.year:
            continue
        try:
            target = today.replace(year=y)
        except ValueError:
            target = today.replace(year=y, day=28)
        diff = abs((taken - target).days)
        if best is None or diff < best[1]:
            best = (today.year - y, diff)
    return best


def _short_place(place_name):
    """지명 사전 원문("Hamdŏng-ni 조천읍 제주시 제주 제주도 …")을 화면용으로 — 한글 낱말 앞의 두 개.

    사진 상세 화면(frontend/lightbox.js)의 위치 표시와 같은 규칙이다.
    """
    words = [w for w in (place_name or "").split() if re.search(r"[가-힣]", w)]
    return " ".join(words[:2])


def _reason(years, diff, place):
    if diff == 0:
        text = f"{years}년 전 오늘"
    elif diff <= 7:
        text = f"{years}년 전 이맘때"
    else:
        text = f"{years}년 전 이달"
    return f"{text} · {place}" if place else text


def _candidates():
    with db.conn() as c:
        return c.execute(
            """SELECT id, path, taken_at, place_name, favorite, width, height,
                      length(trim(coalesce(ocr_text, ''))) AS ocr_len
               FROM media
               WHERE trashed_at IS NULL AND live_of IS NULL AND type = 'image'
                 AND taken_at IS NOT NULL"""
        ).fetchall()


def _ok(r):
    if (r["ocr_len"] or 0) > TEXT_HEAVY:
        return False
    return not _SCREENSHOT_NAME.search(r["path"] or "")


def _taken_date(r):
    try:
        return datetime.fromisoformat(r["taken_at"][:19]).date()
    except (TypeError, ValueError):
        return None


# ---- 2단계: 기념일·날씨 맞춤, 비슷한 사진 거르기 ----

HOLIDAY_WINDOW = 7      # 오늘부터 이 날짜 안의 공휴일이면 지난해들의 그날 사진을 넣는다
HOLIDAY_CAP = 10
WEATHER_CAP = 8
DUP_SIM = 0.92          # 이미 고른 사진과 임베딩 유사도가 이 이상이면 같은 장면으로 보고 건너뛴다
# 날씨에 어울리는 사진을 찾는 질의 — (한국어, 영어). 영어 전용 모델(clip-onnx)은 영어를 쓴다
WEATHER_QUERIES = {
    "rain": ("비 오는 날 우산 쓴 거리", "a rainy street with umbrellas"),
    "snow": ("눈 덮인 겨울 풍경", "a snowy winter landscape"),
}
WEATHER_LABEL = {"rain": "비 오는 날", "snow": "눈 오는 날"}


def weather_kind(code):
    """WMO 코드 → 'rain' | 'snow' | None(맞춤 사진 없음)."""
    if code is None:
        return None
    if 71 <= code <= 77 or code in (85, 86):
        return "snow"
    if 51 <= code <= 67 or 80 <= code <= 82 or code >= 95:
        return "rain"
    return None


def _holiday_dates(today):
    """오늘~7일 안 공휴일과 같은 이름의 지난해들 날짜 → {date: (이름, 몇 년 전)}.

    설·추석은 음력이라 해마다 날짜가 달라 'N년 전 오늘'로는 못 잡는다.
    """
    try:
        import holidays
    except ImportError:
        return {}
    soon = holidays.KR(years=[today.year, today.year + 1], language="ko")
    names = {n for d, n in soon.items() if 0 <= (d - today).days <= HOLIDAY_WINDOW}
    if not names:
        return {}
    past = holidays.KR(years=range(today.year - 30, today.year), language="ko")
    return {d: (n, today.year - d.year) for d, n in past.items() if n in names}


def _embeddings():
    """(id → 행 번호, 정규화한 임베딩 행렬). 이미지 검색을 못 쓰면 None — 맞춤·거르기만 빠진다."""
    try:
        import numpy as np
        from . import embedder, indexer
        if not indexer.ai_available():
            return None
        ids, emb = db.load_embeddings(embedder.model_id(), embedder.dim())
        if not len(ids):
            return None
        norms = np.linalg.norm(emb, axis=1, keepdims=True)
        norms[norms == 0] = 1
        return {mid: i for i, mid in enumerate(ids)}, emb / norms
    except Exception:
        return None


def _weather_scores(kind, embs):
    """오늘 날씨에 어울리는 사진 점수 {id: 점수} — 모델별 기준점 이상만."""
    try:
        import numpy as np
        from . import embedder
        ko, en = WEATHER_QUERIES[kind]
        qv = np.asarray(embedder.encode_text([en if embedder.needs_english() else ko])[0])
        qv = qv / (np.linalg.norm(qv) or 1)
        pos, emb = embs
        scores = emb @ qv
        th = embedder.params()["score_threshold"]
        return {mid: float(scores[i]) for mid, i in pos.items() if scores[i] >= th}
    except Exception:
        return {}


def _junk_ids(embs):
    """스크린샷·문서를 찍은 사진으로 보이는 id 집합 — 정리 추천(cleanup)과 같은 분류를 쓴다.

    분류만으로는 셀카·풍경도 걸리므로(정리 추천에서 태블릿 1.6만 장을 보며 확인) 글자가 조금이라도
    있거나(OCR 15자 이상) 카메라 정보(EXIF)가 없을 때만 뺀다. 지우는 게 아니라 대기 화면에 안 보이는 것이라
    정리 추천(문서는 OCR 40자 이상)보다 조금 적극적이다. 분류할 수 없으면 빈 집합.
    """
    try:
        from . import cleanup
        labels, prompts = cleanup._prompt_matrix()
        pos, mat = embs
        best = labels[(mat @ prompts.T).argmax(1)]
        ids = list(pos)
        return {mid for mid in ids if best[pos[mid]] in ("screenshot", "document")}
    except Exception:
        return set()


def _looks_junk(r, junk):
    if r["id"] not in junk:
        return False
    if (r["ocr_len"] or 0) >= JUNK_MIN_OCR:
        return True
    try:
        from . import cleanup
        return not cleanup._has_camera(r["id"], r["path"])
    except Exception:
        return False


JUNK_MIN_OCR = 15


def pick_photos(today, weather_code=None, limit=PHOTO_LIMIT, embs=None):
    """오늘과 어울리는 사진.

    오늘의 특별한 묶음 — N년 전 오늘(±3일) · 다가오는 기념일 · 오늘 날씨 — 을 번갈아 앞에 두고,
    그다음 이맘때(±7일) → 지난해들의 같은 달 → 즐겨찾기로 채운다.
    같은 날 찍은 사진은 PER_DAY_CAP장까지, 이미 고른 사진과 너무 비슷한 사진은 건너뛴다.
    같은 날짜·날씨면 늘 같은 순서다(롤링이 새로고침에도 이어지게).
    embs: None이면 이미지 검색에서 읽는다(태블릿에서 수 초), False면 쓰지 않는다(빠른 목록 —
    날씨 맞춤·비슷한 사진 거르기 없이), 테스트는 (pos, 정규화 행렬)을 직접 넘긴다.
    반환: [{id, path, width, height, reason, taken_at}]
    """
    groups = {k: [] for k in ("today", "holiday", "weather", "week", "month", "fav")}
    hol = _holiday_dates(today)
    kind = weather_kind(weather_code)
    if embs is False:
        embs = None
    elif embs is None:
        embs = _embeddings()
    wscores = _weather_scores(kind, embs) if kind and embs else {}
    junk = _junk_ids(embs) if embs else set()

    for r in _candidates():
        if not _ok(r) or _looks_junk(r, junk):
            continue
        taken = _taken_date(r)
        if taken is None or taken >= today:
            continue
        place = _short_place(r["place_name"])
        tail = f" · {place}" if place else ""
        item = {"id": r["id"], "path": r["path"], "width": r["width"], "height": r["height"],
                "taken_at": r["taken_at"], "_day": taken.isoformat()}
        if taken in hol:
            name, years = hol[taken]
            groups["holiday"].append(dict(item, reason=f"{years}년 전 {name}{tail}"))
            continue
        ann = _anniversary(taken, today)
        if ann:
            years, diff = ann
            g = "today" if diff <= 3 else "week" if diff <= 7 else \
                "month" if taken.month == today.month else None
            if g:
                groups[g].append(dict(item, reason=_reason(years, diff, place)))
                continue
        if r["id"] in wscores:
            groups["weather"].append(dict(item, reason=f"{WEATHER_LABEL[kind]} · {taken.year}년{tail}",
                                          _score=wscores[r["id"]]))
            continue
        if r["favorite"]:
            groups["fav"].append(dict(item, reason="즐겨찾기" + tail))

    rng = random.Random(f"{today.isoformat()}:{kind}")
    for k in ("today", "holiday", "week", "month", "fav"):
        rng.shuffle(groups[k])
    groups["weather"].sort(key=lambda it: -it["_score"])   # 날씨는 가장 어울리는 것부터

    caps = {"holiday": HOLIDAY_CAP, "weather": WEATHER_CAP}
    count = {k: 0 for k in groups}
    picked, per_day, vecs = [], {}, []

    def accept(k, it):
        if count[k] >= caps.get(k, limit) or per_day.get(it["_day"], 0) >= PER_DAY_CAP:
            return False
        if embs is not None and it["id"] in embs[0]:
            v = embs[1][embs[0][it["id"]]]
            if any(float(v @ u) >= DUP_SIM for u in vecs):
                return False
            vecs.append(v)
        per_day[it["_day"]] = per_day.get(it["_day"], 0) + 1
        count[k] += 1
        picked.append(it)
        return True

    # 특별한 묶음은 한 장씩 번갈아 — 한 종류만 계속 나오지 않게
    featured = ["today", "holiday", "weather"]
    cursor = {k: 0 for k in featured}
    while len(picked) < limit and any(cursor[k] < len(groups[k]) for k in featured):
        for k in featured:
            while cursor[k] < len(groups[k]) and len(picked) < limit:
                it = groups[k][cursor[k]]
                cursor[k] += 1
                if accept(k, it):
                    break
    for k in ("week", "month", "fav"):
        for it in groups[k]:
            if len(picked) >= limit:
                break
            accept(k, it)
    for it in picked:
        it.pop("_day", None)
        it.pop("_score", None)
    return picked


_fast = {"date": None, "items": []}
_bg = {"key": None, "running": False}
_bg_lock = threading.Lock()


def _compute_full(today, weather_code, key):
    try:
        _photos.update(date=key, items=pick_photos(today, weather_code))
    except Exception:
        pass
    finally:
        _bg["running"] = False


def todays_photos(today, weather_code=None):
    """(사진 목록, 최종 여부). 날짜·날씨 종류마다 하루 한 번 고른다.

    전체 목록(날씨 맞춤·비슷한 사진 거르기)은 임베딩을 읽느라 태블릿에서 10초 남짓 걸려,
    처음엔 빠른 목록을 바로 돌려주고 전체 목록은 뒤에서 계산한다 — 다음 요청부터 그것을 쓴다.
    서버 시작 때 미리 하지 않는다(재시작 직후 메모리가 빠듯해 검색 첫 응답이 늦어진 일이 있다).
    """
    key = (today, weather_kind(weather_code))
    if _photos["date"] == key:
        return _photos["items"], True
    with _bg_lock:
        if _fast["date"] != key:
            _fast.update(date=key, items=pick_photos(today, weather_code, embs=False))
        if not (_bg["running"] and _bg["key"] == key):
            _bg.update(key=key, running=True)
            threading.Thread(target=_compute_full, args=(today, weather_code, key),
                             daemon=True).start()
    return _fast["items"], False


ALBUM_LIMIT = 300


# ---------- 대시보드 설정(서버 저장) ----------
# 2026-12-29: 설정이 브라우저마다 따로(localStorage)라, 크롬에서 켠 '카메라로 사람이 오면 밝게'가 액자 앱으로 옮기자
# 꺼진 채(기본값) 돌아 어두워진 화면이 다시 밝아지지 않았다. 서버에도 두어 크롬·앱·다른 기기가 같은 설정을 쓴다.
#   data/dashboard/config.json = {"idle": 5, "dim": 10, "roll": 30, "source": "recommend", "album": null,
#                                 "camera": true, "autoLight": true}
_CONFIG_KEYS = ("idle", "dim", "roll", "source", "album", "camera", "autoLight")


def _config_file():
    return db.DATA_DIR / "dashboard" / "config.json"


@router.get("/api/dashboard/config")
def get_config():
    try:
        return json.loads(_config_file().read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError, OSError):
        return {}


@router.post("/api/dashboard/config")
def save_config(body: dict):
    cfg = {k: body[k] for k in _CONFIG_KEYS if k in body and isinstance(body[k], (int, float, bool, str, type(None)))}
    f = _config_file()
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
    return cfg


# ---------- 대시보드용 화면 크기 사진 ----------
# 2026-12-27: 대시보드를 켜 두면 크롬이 '정확히' 페이지 745분(12시간 25분)째에 꺼져 홈 화면으로 돌아갔다(12/18~27
# 15번 모두). JS 메모리(10~33MB)·깨운 횟수와 무관하고 시간에 정확히 비례 → 30초마다 원본 사진(수천만 화소, 풀면
# 한 장 수십 MB — JS 메모리에 잡히지 않음)을 불러 그리는 것이 쌓인 것으로 본다(약 1,490장째). 화면 크기로 줄여 준다.
DISPLAY_MAX = 1920   # 태블릿 화면 긴 변


def _display_dir():
    return db.DATA_DIR / "dashboard" / "display"


@router.get("/api/dashboard/photo/{media_id}.jpg")
def display_photo(media_id: str):
    from fastapi.responses import FileResponse, JSONResponse
    if not re.fullmatch(r"[\w\-]+", media_id or ""):
        return JSONResponse({"error": "bad id"}, status_code=400)
    out = _display_dir() / f"{media_id}.jpg"
    if out.is_file():
        return FileResponse(out, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"})
    with db.conn() as c:
        row = c.execute("SELECT path FROM media WHERE id = ?", (media_id,)).fetchone()
    if not row:
        return JSONResponse({"error": "not found"}, status_code=404)
    from . import indexer
    src = (indexer.PHOTOS_DIR / row["path"]).resolve()
    if not str(src).startswith(str(indexer.PHOTOS_DIR.resolve())) or not src.is_file():
        return JSONResponse({"error": "not found"}, status_code=404)
    try:
        from PIL import Image
        img = indexer.ImageOps.exif_transpose(Image.open(src)).convert("RGB")
        img.thumbnail((DISPLAY_MAX, DISPLAY_MAX))
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp = out.with_suffix(".tmp")
        img.save(tmp, "JPEG", quality=85)
        tmp.replace(out)   # 만들다 끊겨도 반쪽 파일이 남지 않게
    except Exception:
        return FileResponse(src)   # 줄이지 못하면 원본(예전과 같다)
    return FileResponse(out, media_type="image/jpeg", headers={"Cache-Control": "max-age=86400"})


def album_photos(album_id, today):
    """사용자가 고른 대시보드 앨범의 사진 — 날마다 순서를 섞는다. 앨범이 없거나 비면 None.

    설정 창 '대기 화면 → 사진 출처: 앨범'(frontend가 ?album=으로 넘긴다). 동영상은 뺀다.
    """
    album = db.get_album(album_id)
    if not album:
        return None
    items = [it for it in db.list_photos(album_id=album_id, limit=5000) if it["type"] == "image"]
    if not items:
        return None
    random.Random(f"{today.isoformat()}:album:{album_id}").shuffle(items)
    out = []
    for it in items[:ALBUM_LIMIT]:
        taken = _taken_date(it) if it.get("taken_at") else None
        when = f"{taken.year}년 {taken.month}월" if taken else ""
        reason = " · ".join(x for x in (when, _short_place(it.get("place_name"))) if x)
        out.append({"id": it["id"], "path": it["path"], "width": it["width"],
                    "height": it["height"], "taken_at": it["taken_at"], "reason": reason})
    return out


@router.get("/api/dashboard")
def dashboard(album: Optional[int] = None):
    """album을 주면 그 앨범 사진, 없으면(기본) 오늘의 추천. 앨범이 비거나 없으면 추천으로 돌아간다."""
    today = date.today()
    w = weather()
    out = {"date": today.isoformat(), "weather": w, "holiday": next_holiday(today)}
    if album is not None:
        photos = album_photos(album, today)
        if photos:
            return dict(out, photos=photos, photos_final=True, source="album",
                        album_name=db.get_album(album)["name"])
        out["album_missing"] = True   # 화면이 '앨범이 비어 추천으로 보여요'를 알릴 수 있게
    photos, final = todays_photos(today, w["code"] if w else None)
    return dict(out, photos=photos, source="recommend",
                photos_final=final)   # False면 더 나은 목록을 계산 중 — 화면이 잠시 뒤 다시 받는다


# ---------- 3단계: 카메라 사람 감지·주변 밝기 기록 ----------
# 영상은 브라우저(frontend/presence.js) 안에서만 판단한다. 여기엔 기준을 맞추려고 수치만 남긴다.

SENSOR_LOG_MAX = 2000


def _sensor_file():
    return db.DATA_DIR / "dashboard" / "sensor-log.jsonl"


@router.post("/api/dashboard/sensor")
def sensor_log(body: dict):
    keep = ("luma", "motion_max", "presence", "exposure", "iso", "shade", "camera", "auto_light",
            # 화면이 꺼지는 원인 진단(2026-12-12) — 배터리·충전·화면 켜짐 유지 상태
            "battery", "charging", "visible", "lock_releases",
            # 페이지 수명(2026-12-16) — 메모리·켜진 시간·다시 불린 횟수·깨운 횟수
            "heap_mb", "page_min", "page_loads", "wakes",
            "photos_shown",   # 2026-12-27 — 크롬이 꺼지는 게 보여 준 사진 수에 따른 것인지
            "wait_ms", "crashed")   # 2026-12-30 — 액자 앱이 본 화면 멈춤(hang)·죽음(render_gone)
    row = {"saved_at": time.strftime("%Y-%m-%d %H:%M:%S")}
    row.update({k: body[k] for k in keep if k in body and isinstance(body[k], (int, float, bool, type(None)))})
    if isinstance(body.get("wakelock"), str):
        row["wakelock"] = body["wakelock"][:40]
    # 페이지가 끝나는 신호(pagehide·freeze·hidden, 2026-12-29) — 크롬이 닫는지 안드로이드가 죽이는지
    if isinstance(body.get("event"), str):
        row["event"] = body["event"][:20]
        if isinstance(body.get("persisted"), bool):
            row["persisted"] = body["persisted"]
    f = _sensor_file()
    f.parent.mkdir(parents=True, exist_ok=True)
    lines = f.read_text(encoding="utf-8").splitlines() if f.exists() else []
    lines = (lines + [json.dumps(row, ensure_ascii=False)])[-SENSOR_LOG_MAX:]
    f.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return {"ok": True}


def reset_cache():
    """테스트용 — 다음 요청에서 사진·날씨를 다시 고른다."""
    _photos.update(date=None, items=[])
    _fast.update(date=None, items=[])
    _bg.update(key=None, running=False)
    _weather.update(at=0.0, data=None)
