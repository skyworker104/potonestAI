"""알람·타이머(2026-12-29) — 말에서 시간 읽기, 되묻기, 끄기, 대화 경로."""
import datetime as dt

import pytest

from backend import alarms, db, main

NOW = dt.datetime(2026, 12, 29, 14, 10)


@pytest.mark.parametrize("text, secs", [
    ("10분 뒤 알람", 600),
    ("타이머 3분 30초", 210),
    ("1시간 반 뒤에 알려줘", 5400),
    ("반 시간 뒤 알려줘", 1800),
    ("다섯 시간 뒤", 5 * 3600),
    ("30초 타이머", 30),
    ("7시 30분에 알람", 5 * 3600 + 20 * 60),     # 14:10 → 가까운 19:30
    ("3시 반에 알람", 3600 + 20 * 60),           # → 15:30
    ("오후 3시에 깨워줘", 50 * 60),
    ("오전 7시 알람", 16 * 3600 + 50 * 60),      # 내일 07:00
    ("알람 설정해줘", None),
])
def test_parse_seconds(text, secs):
    assert alarms.parse_seconds(text, NOW) == secs


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    return tmp_path


def test_set_ask_and_cancel(store):
    s = {}
    assert alarms.handle("바다 사진 찾아줘", s) is None               # 알람과 관계없는 말
    out = alarms.handle("10분 뒤 알람", s)
    assert out["intent"] == "action" and out["action"] == "alarm_set" and out["params"]["due"] > 0
    assert len(alarms.active()) == 1

    ask = alarms.handle("알람 설정해줘", s)                            # 시간이 없으면 되묻는다
    assert ask["intent"] == "chat" and "몇 분" in ask["reply"] and s["alarm_pending"] is True
    follow = alarms.handle("5분", s)                                   # 다음 말로 맞춘다
    assert follow["action"] == "alarm_set" and not s["alarm_pending"] and len(alarms.active()) == 2

    off = alarms.handle("알람 꺼", s)
    assert off["action"] == "alarm_cancel" and off["reply"] == "알람을 껐어요." and alarms.active() == []
    assert alarms.handle("알람 취소해줘", s)["reply"] == "켜진 알람이 없어요."


def test_pending_dropped_on_other_talk(store):
    s = {}
    alarms.handle("알람 맞춰줘", s)
    assert alarms.handle("바다 사진 찾아줘", s) is None and not s["alarm_pending"]


def test_api(store):
    a = alarms.create_alarm(alarms.AlarmIn(seconds=90))
    assert a["label"] == "1분 30초 알람"
    listed = alarms.list_alarms()
    assert [x["id"] for x in listed["alarms"]] == [a["id"]] and listed["now"] > 0
    alarms.done_alarm(a["id"])
    assert alarms.list_alarms()["alarms"] == []
    with pytest.raises(Exception):
        alarms.create_alarm(alarms.AlarmIn(seconds=0))


def test_chat_route(store):
    main._sessions.clear()
    out = main.chat(main.ChatRequest(message="10분 뒤에 알람 맞춰줘", history=[], session_id="A"))
    assert out["intent"] == "action" and out["action"] == "alarm_set" and "알려 드릴게요" in out["reply"]
