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
import time
import urllib.request
from datetime import date, datetime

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


def pick_photos(today, limit=PHOTO_LIMIT):
    """오늘과 어울리는 사진 — N년 전 오늘(±3일) → 이맘때(±7일) → 지난해들의 같은 달 → 즐겨찾기.

    같은 날 찍은 사진은 PER_DAY_CAP장까지. 같은 날짜(today)면 늘 같은 순서다(롤링이
    새로고침에도 이어지게). 반환: [{id, path, width, height, reason, taken_at}]
    """
    tiers = {0: [], 1: [], 2: []}     # 0: ±3일, 1: ±7일, 2: 같은 달
    favorites = []
    for r in _candidates():
        if not _ok(r):
            continue
        taken = _taken_date(r)
        if taken is None:
            continue
        ann = _anniversary(taken, today)
        item = {"id": r["id"], "path": r["path"], "width": r["width"], "height": r["height"],
                "taken_at": r["taken_at"], "_day": taken.isoformat()}
        if ann:
            years, diff = ann
            tier = 0 if diff <= 3 else 1 if diff <= 7 else 2 if taken.month == today.month else None
            if tier is not None:
                item["reason"] = _reason(years, diff, _short_place(r["place_name"]))
                tiers[tier].append(item)
                continue
        if r["favorite"]:
            place = _short_place(r["place_name"])
            item["reason"] = "즐겨찾기" + (f" · {place}" if place else "")
            favorites.append(item)

    rng = random.Random(today.isoformat())
    picked, per_day = [], {}
    for group in (tiers[0], tiers[1], tiers[2], favorites):
        rng.shuffle(group)
        for it in group:
            if len(picked) >= limit:
                break
            if per_day.get(it["_day"], 0) >= PER_DAY_CAP:
                continue
            per_day[it["_day"]] = per_day.get(it["_day"], 0) + 1
            picked.append(it)
    for it in picked:
        it.pop("_day", None)
    return picked


def todays_photos(today):
    if _photos["date"] != today:
        _photos.update(date=today, items=pick_photos(today))
    return _photos["items"]


@router.get("/api/dashboard")
def dashboard():
    today = date.today()
    return {
        "date": today.isoformat(),
        "weather": weather(),
        "holiday": next_holiday(today),
        "photos": todays_photos(today),
    }


def reset_cache():
    """테스트용 — 다음 요청에서 사진·날씨를 다시 고른다."""
    _photos.update(date=None, items=[])
    _weather.update(at=0.0, data=None)
