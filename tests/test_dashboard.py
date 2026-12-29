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
    # 기본은 이미지 검색 없음(실제 임베딩 모델을 부르지 않게) — 맞춤 시험은 embs를 직접 넘긴다
    monkeypatch.setattr(dashboard, "_embeddings", lambda: None)
    # 스크린샷·문서 분류도 기본은 없음 — 실제 분류는 문구를 임베딩하느라 모델을 불러 느리다
    monkeypatch.setattr(dashboard, "_junk_ids", lambda embs: set())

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


@pytest.mark.parametrize("code, kind", [(0, None), (3, None), (45, None), (51, "rain"),
                                        (63, "rain"), (65, "rain"), (81, "rain"), (95, "rain"),
                                        (71, "snow"), (75, "snow"), (86, "snow"), (None, None)])
def test_weather_kind(code, kind):
    assert dashboard.weather_kind(code) == kind


def test_lunar_holiday_photos(media):
    # 2026 추석은 9/25 — 9/20에는 7일 안. 2024 추석(9/17)은 '이맘때'(±7일)로는 못 잡는 날짜다
    pytest.importorskip("holidays")
    media("chuseok24", "2024-09-17T12:00:00", place="Gangneung 강릉시 강원도")
    media("chuseok25", "2025-10-06T12:00:00")
    media("plain", "2024-06-01T12:00:00")
    picked = {p["id"]: p["reason"] for p in dashboard.pick_photos(date(2026, 9, 20))}
    assert picked["chuseok24"] == "2년 전 추석 · 강릉시 강원도"
    assert picked["chuseok25"] == "1년 전 추석"
    assert "plain" not in picked


def fake_embs(vectors):
    import numpy as np
    ids = list(vectors)
    mat = np.array([vectors[i] for i in ids], dtype=np.float32)
    mat /= np.linalg.norm(mat, axis=1, keepdims=True)
    return {mid: i for i, mid in enumerate(ids)}, mat


def test_weather_photos_only_on_rainy_days(media, monkeypatch):
    media("rainy", "2019-07-10T12:00:00", place="Seoul 종로구 서울")
    media("sunny", "2019-05-10T12:00:00")
    embs = fake_embs({"rainy": [1, 0, 0], "sunny": [0, 1, 0]})
    monkeypatch.setattr(dashboard, "_weather_scores", lambda kind, e: {"rainy": 0.31})
    rainy = {p["id"]: p["reason"] for p in dashboard.pick_photos(TODAY, weather_code=63, embs=embs)}
    assert rainy == {"rainy": "비 오는 날 · 2019년 · 종로구 서울"}
    assert dashboard.pick_photos(TODAY, weather_code=0, embs=embs) == []     # 맑은 날엔 없음


def test_featured_groups_alternate(media, monkeypatch):
    for i in range(3):
        media(f"today{i}", f"{2020 + i}-12-05T10:00:00")
        media(f"rain{i}", f"201{i}-07-0{i + 1}T10:00:00")
    # 서로 다른 장면 — 직교 벡터(비슷한 사진 거르기에 걸리지 않게)
    names = [f"today{i}" for i in range(3)] + [f"rain{i}" for i in range(3)]
    embs = fake_embs({n: [1 if j == k else 0 for j in range(6)] for k, n in enumerate(names)})
    monkeypatch.setattr(dashboard, "_weather_scores",
                        lambda kind, e: {f"rain{i}": 0.3 - i * 0.01 for i in range(3)})
    order = [p["id"][:4] for p in dashboard.pick_photos(TODAY, weather_code=61, embs=embs)]
    assert order[:4] == ["toda", "rain", "toda", "rain"]


def test_near_duplicates_skipped(media):
    media("a", "2023-12-05T10:00:00")
    media("a_again", "2022-12-05T10:00:00")      # 다른 날이지만 같은 장면(임베딩 거의 같음)
    media("b", "2021-12-05T10:00:00")
    embs = fake_embs({"a": [1, 0.01, 0], "a_again": [1, 0, 0.01], "b": [0, 1, 0]})
    ids_ = set(ids(dashboard.pick_photos(TODAY, embs=embs)))
    assert "b" in ids_ and len(ids_ & {"a", "a_again"}) == 1


def test_screenshots_and_documents_excluded(media, monkeypatch):
    from backend import cleanup
    media("chat", "2023-12-05T10:00:00", ocr="가나다라마바사아자차카타")    # 분류: 스크린샷, 글자 있음
    media("paper", "2022-12-05T10:00:00")                               # 분류: 문서, 글자 없음·카메라 없음
    media("selfie", "2021-12-05T10:00:00")                              # 분류: 문서(오분류), 카메라 있음·글자 없음
    media("sea", "2020-12-05T10:00:00")                                 # 분류: 일반
    embs = fake_embs({"chat": [1, 0, 0, 0], "paper": [0, 1, 0, 0], "selfie": [0, 0, 1, 0], "sea": [0, 0, 0, 1]})
    monkeypatch.setattr(dashboard, "_junk_ids", lambda e: {"chat", "paper", "selfie"})
    monkeypatch.setattr(cleanup, "_has_camera", lambda mid, rel: mid == "selfie")
    assert set(ids(dashboard.pick_photos(TODAY, embs=embs))) == {"selfie", "sea"}


def test_sensor_log_keeps_numbers_only_and_is_capped(media, monkeypatch):
    import json
    monkeypatch.setattr(dashboard, "SENSOR_LOG_MAX", 3)
    for i in range(5):
        dashboard.sensor_log({"luma": 40 + i, "motion_max": 0.02, "presence": i, "image": "data:...",
                              "camera": True})
    rows = [json.loads(x) for x in dashboard._sensor_file().read_text().splitlines()]
    assert [r["luma"] for r in rows] == [42, 43, 44]          # 최근 3줄만
    assert "image" not in rows[0] and rows[0]["camera"] is True and "saved_at" in rows[0]


def test_display_photo_is_screen_sized_and_cached(media, tmp_path, monkeypatch):
    # 대시보드는 원본 대신 화면 크기 사진 — 원본을 30초마다 그리면 크롬이 12시간 25분째 꺼졌다(2026-12-27)
    from PIL import Image
    from backend import indexer
    photos = tmp_path / "photos"
    (photos / "2023").mkdir(parents=True)
    Image.new("RGB", (4000, 3000), (120, 80, 40)).save(photos / "2023" / "big.jpg")
    monkeypatch.setattr(indexer, "PHOTOS_DIR", photos)
    media("big", "2023-05-05T10:00:00", path="2023/big.jpg")
    r = dashboard.display_photo("big")
    out = dashboard._display_dir() / "big.jpg"
    assert str(r.path) == str(out) and max(Image.open(out).size) == dashboard.DISPLAY_MAX
    assert str(dashboard.display_photo("big").path) == str(out)       # 두 번째는 저장본 그대로
    assert dashboard.display_photo("../etc").status_code == 400
    assert dashboard.display_photo("nope").status_code == 404


def test_config_saved_on_server(media):
    # 설정이 브라우저마다 따로라 액자 앱에서 카메라가 꺼진 채 돌았다(2026-12-29) — 서버에도 둔다
    assert dashboard.get_config() == {}
    saved = dashboard.save_config({"camera": True, "autoLight": True, "idle": 5, "evil": "x", "album": None})
    assert saved == {"camera": True, "autoLight": True, "idle": 5, "album": None}
    assert dashboard.get_config() == saved


def test_sensor_log_keeps_power_and_wakelock_state(media):
    # 화면이 꺼지는 원인 진단(2026-12-12) — 배터리·충전·화면 켜짐 유지 상태를 함께 남긴다
    import json
    dashboard.sensor_log({"luma": 50, "battery": 41, "charging": False, "visible": True,
                          "wakelock": "denied:NotAllowedError" + "x" * 100, "lock_releases": 2})
    row = json.loads(dashboard._sensor_file().read_text().splitlines()[-1])
    assert (row["battery"], row["charging"], row["visible"], row["lock_releases"]) == (41, False, True, 2)
    assert row["wakelock"].startswith("denied:NotAllowedError") and len(row["wakelock"]) == 40


def test_album_source(media, monkeypatch):
    media("p1", "2021-07-03T10:00:00", place="Seoul 종로구 서울")
    media("p2", "2019-01-01T10:00:00")
    media("vid", "2020-05-05T10:00:00", kind="video")
    media("other", "2023-12-05T10:00:00")            # 앨범 밖 — 앨범 모드에선 안 나온다
    aid = db.create_album("대시보드")
    db.add_to_album(aid, ["p1", "p2", "vid"])
    monkeypatch.setattr(dashboard, "_fetch_weather", lambda: RAW)
    out = dashboard.dashboard(album=aid)
    assert out["source"] == "album" and out["album_name"] == "대시보드" and out["photos_final"] is True
    reasons = {p["id"]: p["reason"] for p in out["photos"]}
    assert reasons == {"p1": "2021년 7월 · 종로구 서울", "p2": "2019년 1월"}     # 동영상 제외
    assert [p["id"] for p in dashboard.dashboard(album=aid)["photos"]] == [p["id"] for p in out["photos"]]


def test_album_empty_or_missing_falls_back_to_recommend(media, monkeypatch):
    media("other", f"2020-{date.today():%m-%d}T10:00:00")
    empty = db.create_album("빈 앨범")
    monkeypatch.setattr(dashboard, "_fetch_weather", lambda: RAW)
    for album in (empty, 99999):
        out = dashboard.dashboard(album=album)
        assert out["source"] == "recommend" and out["album_missing"] is True
        assert [p["id"] for p in out["photos"]] == ["other"]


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
    # 처음엔 빠른 목록(최종 아님) — 전체 목록은 뒤에서 계산하고 다음 요청부터 쓴다
    assert out["photos_final"] is False
    import time
    for _ in range(100):
        if not dashboard._bg["running"]:
            break
        time.sleep(0.02)
    again = dashboard.dashboard()
    assert again["photos_final"] is True and again["photos"][0]["id"] == "exact"
