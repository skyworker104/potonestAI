"""대기 화면 대시보드(backend/dashboard.py) — 오늘의 추천 사진·날씨·다음 공휴일. 이슈 #2."""
import sys
from datetime import date

import pytest

from backend import dashboard, db


@pytest.fixture
def media(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_FILE", tmp_path / "photonest.db")
    db.init()
    dashboard.reset_cache()

    def add(mid, taken, *, kind="image", fav=0, trashed=None, live_of=None, ocr=None,
            place=None, path=None, w=4000, h=3000):
        with db.conn() as c:
            c.execute(
                """INSERT INTO media (id, path, type, taken_at, favorite, trashed_at, live_of,
                                      ocr_text, place_name, width, height)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (mid, path or f"{mid}.jpg", kind, taken, fav, trashed, live_of, ocr, place, w, h))
    return add


TODAY = date(2026, 12, 5)


def ids(picked):
    return [p["id"] for p in picked]


def test_on_this_day_first_then_season_then_favorites(media):
    media("exact", "2023-12-05T10:00:00", place="제주도")   # 3년 전 오늘
    media("near", "2024-12-03T09:00:00")                    # ±3일
    media("week", "2025-12-12T09:00:00")                    # ±7일
    media("month", "2022-12-20T09:00:00")                   # 같은 달
    media("fav", "2021-06-01T09:00:00", fav=1, place="강릉")  # 채우기
    media("plain", "2021-06-02T09:00:00")                   # 관계없음 — 안 나온다
    media("thisyear", "2026-12-05T08:00:00")                # 올해 오늘은 추억이 아니다

    picked = dashboard.pick_photos(TODAY)
    order = ids(picked)
    assert set(order[:2]) == {"exact", "near"}
    assert order[2:] == ["week", "month", "fav"]
    reasons = {p["id"]: p["reason"] for p in picked}
    assert reasons["exact"] == "3년 전 오늘 · 제주도"
    assert reasons["near"] == "2년 전 이맘때"
    assert reasons["week"] == "1년 전 이맘때"
    assert reasons["month"] == "4년 전 이달"
    assert reasons["fav"] == "즐겨찾기 · 강릉"


def test_place_shortened_like_lightbox(media):
    # 지명 사전 원문 그대로는 너무 길다(태블릿 실제 데이터) — 한글 낱말 앞의 두 개만
    media("jeju", "2025-12-05T10:00:00",
          place="Hamdŏng-ni 조천읍 제주시 제주 제주도 Sang-dong Ha-dong")
    media("noko", "2024-12-05T10:00:00", place="Shibuya Tokyo")
    reasons = {p["id"]: p["reason"] for p in dashboard.pick_photos(TODAY)}
    assert reasons["jeju"] == "1년 전 오늘 · 조천읍 제주시"
    assert reasons["noko"] == "2년 전 오늘"


def test_excludes_trash_video_live_part_text_and_screenshots(media):
    media("ok", "2023-12-05T10:00:00")
    media("trashed", "2023-12-05T10:01:00", trashed="2026-01-01T00:00:00")
    media("video", "2023-12-05T10:02:00", kind="video")
    media("livepart", "2023-12-05T10:03:00", live_of="ok")
    media("doc", "2023-12-04T10:00:00", ocr="가" * 80)
    media("shot", "2023-12-04T11:00:00", path="Screenshots/Screenshot_2023.png")
    media("sign", "2023-12-04T12:00:00", ocr="출구 EXIT")             # 간판 글자 조금은 괜찮다
    assert set(ids(dashboard.pick_photos(TODAY))) == {"ok", "sign"}


def test_same_day_capped(media):
    for i in range(6):
        media(f"burst{i}", f"2023-12-05T10:0{i}:00")
    media("other", "2022-12-05T10:00:00")
    picked = ids(dashboard.pick_photos(TODAY))
    assert len([i for i in picked if i.startswith("burst")]) == dashboard.PER_DAY_CAP
    assert "other" in picked


def test_same_date_same_order_and_limit(media):
    for i in range(30):
        media(f"p{i}", f"{2000 + i % 20}-12-0{1 + i % 9}T10:{i:02d}:00")
    a = ids(dashboard.pick_photos(TODAY, limit=10))
    b = ids(dashboard.pick_photos(TODAY, limit=10))
    assert a == b and len(a) == 10


def test_year_boundary_and_leap_day(media):
    media("dec30", "2024-12-30T10:00:00")
    picked = dashboard.pick_photos(date(2027, 1, 1))
    assert picked[0]["id"] == "dec30" and picked[0]["reason"] == "2년 전 이맘때"

    media("feb28", "2025-02-28T10:00:00")
    picked = {p["id"]: p["reason"] for p in dashboard.pick_photos(date(2028, 2, 29))}
    assert picked["feb28"] == "3년 전 오늘"


RAW = {"current": {"temperature_2m": 5.6, "weather_code": 63},
       "daily": {"temperature_2m_max": [8.9], "temperature_2m_min": [3.2],
                 "precipitation_probability_max": [100], "weather_code": [65]}}


def test_parse_weather():
    assert dashboard.parse_weather(RAW) == {
        "temp": 6, "code": 63, "desc": "비", "icon": "🌧️", "max": 9, "min": 3, "pop": 100}


def test_weather_cached_then_stale_on_failure(monkeypatch):
    dashboard.reset_cache()
    calls = []

    def fetch():
        calls.append(1)
        if len(calls) > 1:
            raise OSError("network down")
        return RAW
    monkeypatch.setattr(dashboard, "_fetch_weather", fetch)
    first = dashboard.weather(now=1000.0)
    assert dashboard.weather(now=1000.0 + 60) == first and len(calls) == 1      # 30분 캐시
    assert dashboard.weather(now=1000.0 + 3600) == first                        # 실패 → 직전 값
    assert dashboard.weather(now=1000.0 + 7 * 3600) is None                     # 너무 오래됨


def test_next_holiday():
    pytest.importorskip("holidays")
    assert dashboard.next_holiday(date(2026, 12, 5)) == {
        "date": "2026-12-25", "name": "기독탄신일", "days": 20}
    assert dashboard.next_holiday(date(2026, 12, 25))["days"] == 0
    assert dashboard.next_holiday(date(2026, 9, 20))["date"] == "2026-09-24"   # 추석 연휴(음력)


def test_next_holiday_without_package(monkeypatch):
    monkeypatch.setitem(sys.modules, "holidays", None)   # import가 ImportError를 낸다
    assert dashboard.next_holiday(TODAY) is None


def test_endpoint_shape(media, monkeypatch):
    media("exact", f"2020-{date.today():%m-%d}T10:00:00")
    monkeypatch.setattr(dashboard, "_fetch_weather", lambda: RAW)
    out = dashboard.dashboard()
    assert out["date"] == date.today().isoformat()
    assert out["weather"]["desc"] == "비"
    assert out["photos"][0]["id"] == "exact" and "path" in out["photos"][0]
