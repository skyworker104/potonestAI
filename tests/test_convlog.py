"""이슈 #7 — 대화 기록: 자동 기록·개선 후보 표시·요약·표시(👍👎📌)·Live 세션·끄기·보고서."""
import importlib.util
import json
import pathlib
import time

import pytest

from backend import convlog, main, settings


def _req(message, channel="text", session="S"):
    return main.ChatRequest(message=message, history=[], session_id=session, channel=channel)


@pytest.mark.parametrize("out, ms, want", [
    ({"intent": "search", "reply": "찾아봤지만 없어요.", "results": []}, 900, ["zero"]),
    ({"intent": "search", "reply": "조건 그대로는 없어서 앨범 이름으로 다시 찾았어요. 모두 11,438장이에요.",
      "results": [{}] * 1000, "total": 11438}, 7200, ["relaxed", "slow", "many"]),
    ({"intent": "search", "reply": "모두 2장이에요. 다만 '청바지'와 확실히 일치하는 사진은 없어서",
      "results": [{}, {}]}, 100, ["low_conf"]),
    ({"intent": "chat", "reply": "", "results": []}, 100, ["unsupported"]),
    ({"intent": "action", "reply": "", "action": "open_dashboard"}, 50, []),
])
def test_flags(out, ms, want):
    assert convlog.compute_flags(out, ms) == want


def test_rephrase():
    poor = {"epoch": time.time(), "intent": "search", "flags": ["zero"]}
    ok = {"intent": "search", "reply": "모두 3장이에요.", "results": [{}] * 3}
    assert "rephrase" in convlog.compute_flags(ok, 100, poor, "우산 사진 찾아줘")
    assert "rephrase" in convlog.compute_flags(ok, 100, {"epoch": 0, "intent": "chat", "flags": []}, "아니 작년 거")
    assert "rephrase" not in convlog.compute_flags(ok, 100, {"epoch": 0, "intent": "chat", "flags": []}, "바다 사진")


def test_chat_is_logged_with_channel(monkeypatch):
    monkeypatch.setattr(main, "_chat", lambda req: {"intent": "search", "engine": "t", "reply": "찾아봤지만 없어요.",
                                                    "results": [], "explanation": ["🔎 사진 내용: '우산'"]})
    out = main.chat(_req("우산 사진 찾아줘", channel="live"))
    assert out["reply"] == "찾아봤지만 없어요."      # 기록해도 답은 그대로
    turns = convlog.list_turns()["turns"]
    assert len(turns) == 1
    t = turns[0]
    assert (t["message"], t["channel"], t["intent"], t["flags"]) == ("우산 사진 찾아줘", "live", "search", ["zero"])
    assert t["explanation"] == ["🔎 사진 내용: '우산'"]
    s = convlog.summary(days=1)
    assert s["turns"] == 1 and s["flags"]["zero"] == 1 and s["by_channel"] == {"live": 1}
    assert s["top"]["zero"] == [{"message": "우산 사진 찾아줘", "count": 1}]


def test_marks_cases_and_export(monkeypatch):
    monkeypatch.setattr(main, "_chat", lambda req: {"intent": "chat", "reply": "", "results": []})
    main.chat(_req("밑으로 스크롤해줘"))
    tid = convlog.list_turns()["turns"][0]["id"]
    convlog.mark(convlog.Mark(turn_id=tid, label="case", note="스크롤 명령이 있어야 함"))
    assert convlog.list_turns(marked="case")["turns"][0]["mark_note"] == "스크롤 명령이 있어야 함"
    assert convlog.cases()["cases"][0]["message"] == "밑으로 스크롤해줘"
    convlog.mark(convlog.Mark(turn_id=tid, label=None))
    assert convlog.cases()["cases"] == []
    with pytest.raises(Exception):
        convlog.mark(convlog.Mark(turn_id=tid, label="weird"))
    assert '"kind": "turn"' in convlog.export(days=1).body.decode()


def test_live_session_saved():
    convlog.save_live(convlog.LiveSession(
        session="S", model="gemini-4-live", voice="Aoede", end="idle", total_ms=30000,
        turns=[{"user": "바다 사진", "ai": "찾았어요.", "first_audio_ms": 800,
                "tools": [{"utterance": "바다 사진 찾아줘", "ms": 3000}]}]))
    assert convlog.summary(days=1)["live"] == {"sessions": 1, "ends": {"idle": 1}, "turns": 1, "tools": 1,
                                               "first_audio_median": 800}


def test_disabled(monkeypatch):
    real = settings.load
    monkeypatch.setattr(settings, "load", lambda: dict(real(), convlog_enabled=False))
    monkeypatch.setattr(main, "_chat", lambda req: {"intent": "chat", "reply": "안녕하세요", "results": []})
    main.chat(_req("안녕"))
    assert convlog.list_turns()["turns"] == []


def test_report_script(monkeypatch):
    monkeypatch.setattr(main, "_chat", lambda req: {"intent": "search", "reply": "찾아봤지만 없어요.", "results": []})
    main.chat(_req("우산 사진 찾아줘"))
    spec = importlib.util.spec_from_file_location(
        "convlog_report", pathlib.Path(__file__).resolve().parents[1] / "scripts" / "convlog-report.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    rows = [json.loads(line) for line in convlog.export(days=1).body.decode().splitlines()]
    md = mod.report([r for r in rows if r["kind"] == "turn"], [], 7)
    assert "대화 **1**건" in md and "| 못 찾음 | 1 | \"우산 사진 찾아줘\" |" in md
