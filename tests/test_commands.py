"""음성 명령 분류(backend/commands.py) — 사진 찾기와 화면 조작을 가른다.

AI 자체는 부르지 않는다(conftest가 막고, 여기서는 가짜 답을 넣는다). 시험하는 것:
- 어떤 말을 AI에 물을지(looks_like_action) — 검색 지연을 늘리지 않게 좁게, 동작은 놓치지 않게
- AI 답 검증(normalize) — 목록에 없는 동작·잘못된 값은 버리고 검색으로
- route 흐름, 인물 이름 → id, 브라우저 실행부(frontend/commands.js)와 명령 목록 일치
"""
import re
from pathlib import Path

import pytest

from backend import commands, db, main

FRONT = Path(__file__).resolve().parents[1] / "frontend"


@pytest.mark.parametrize("msg", [
    "북한산에서라는 앨범 열어줘", "북한산 앨범 띄워줘", "가족 앨범으로 가줘", "앨범 화면으로 이동",
    "슬라이드쇼 틀어줘", "슬라이드 그만", "즐겨찾기 화면 열어줘", "휴지통 열어줘",
    "인물 목록 보여줘", "민준 얼굴 모아줘", "지도 화면", "폰 연결 화면 열어줘",
    "중복 사진 정리 화면", "저장소 보여줘", "백업 화면 열어줘", "상세 정보 보여줘",
    "다음 사진", "이전 거", "닫아줘", "세 번째 사진 열어줘", "처음으로 돌아가",
    "도움말", "사용법 알려줘", "이 사진 가족 앨범에 넣어줘",
])
def test_action_like_goes_to_ai(msg):
    assert commands.looks_like_action(msg)


@pytest.mark.parametrize("msg", [
    "작년 여름 바닷가 사진 보여줘", "북한산에서 찍은 사진", "강아지 사진 찾아줘",
    "민준이랑 찍은 사진", "제주도 동영상", "밤에 찍은 것만", "그럼 작년 거는?",
    "고양이", "노을 사진 검색해줘", "2019년 사진 보여줘", "아니 지리산 사진",
    "사람 많은 사진 찾아줘", "맛있는 음식 사진", "벚꽃 핀 공원",
])
def test_plain_search_skips_ai(msg):
    assert not commands.looks_like_action(msg)


@pytest.mark.parametrize("raw, want", [
    ({"kind": "action", "action": "open_album", "params": {"name": " '북한산에서' "}},
     {"kind": "action", "action": "open_album", "params": {"name": "북한산에서"}}),
    ({"kind": "action", "action": "open_view", "params": {"view": "map"}},
     {"kind": "action", "action": "open_view", "params": {"view": "map"}}),
    ({"kind": "action", "action": "open_view", "params": {"view": "settings"}}, {"kind": None}),
    ({"kind": "action", "action": "delete_everything", "params": {}}, {"kind": None}),
    ({"kind": "action", "action": "slideshow", "params": {"op": "start"}},
     {"kind": "action", "action": "slideshow", "params": {"op": "start"}}),
    ({"kind": "action", "action": "slideshow", "params": {"op": "pause"}}, {"kind": None}),
    ({"kind": "action", "action": "open_photo", "params": {"n": "3"}},
     {"kind": "action", "action": "open_photo", "params": {"n": 3}}),
    ({"kind": "action", "action": "open_photo", "params": {"n": 0}}, {"kind": None}),
    ({"kind": "action", "action": "open_album", "params": {}}, {"kind": None}),
    ({"kind": "action", "action": "photo_info", "params": {"show": "false"}},
     {"kind": "action", "action": "photo_info", "params": {"show": False}}),
    ({"kind": "action", "action": "help"}, {"kind": "action", "action": "help", "params": {}}),
    ({"kind": "search"}, {"kind": "search"}),
    ({"kind": "ask", "reply": "앨범을 열까요, 사진을 찾을까요?"},
     {"kind": "ask", "reply": "앨범을 열까요, 사진을 찾을까요?"}),
    ({"kind": "ask", "reply": ""}, {"kind": None}),
    ("not a dict", {"kind": None}),
])
def test_normalize(raw, want):
    assert commands.normalize(raw) == want


def test_destructive_actions_not_offered_to_ai():
    # 휴지통 비우기·중복 일괄 삭제 같은 건 정규식의 분명한 말로만 — AI 목록에 없어야 한다
    for name in commands.ACTIONS:
        assert not re.search(r"trash|delete|clean|remove", name)


@pytest.fixture
def lists(monkeypatch):
    monkeypatch.setattr(db, "list_albums", lambda: [{"id": 1, "name": "북한산에서"},
                                                    {"id": 2, "name": "가족 여행"}])
    monkeypatch.setattr(db, "list_persons", lambda min_faces=1: [
        {"id": 7, "name": "민준", "count": 30}, {"id": 8, "name": None, "count": 5},
        {"id": 9, "name": "김서연", "count": 12}])


def fake_ai(monkeypatch, answer):
    calls = []

    def complete(msgs):
        calls.append(msgs)
        return (answer, "openrouter") if answer is not None else (None, None)
    monkeypatch.setattr(commands, "_complete", complete)
    return calls


def test_route_action(lists, monkeypatch):
    calls = fake_ai(monkeypatch, {"kind": "action", "action": "open_album",
                                  "params": {"name": "북한산에서"}, "reply": None})
    out = commands.route("북한산에서라는 앨범 열어줘", screen={"view": "albums", "count": 2})
    assert out["intent"] == "action" and out["action"] == "open_album"
    assert out["params"] == {"name": "북한산에서"}
    # AI에게 화면과 실제 앨범·인물 이름을 알려 준다(이름 없는 인물은 빼고)
    system = calls[0][0]["content"]
    assert "앨범 목록" in system and "북한산에서, 가족 여행" in system
    assert "민준, 김서연" in system and "None" not in system


def test_route_search_falls_through(lists, monkeypatch):
    fake_ai(monkeypatch, {"kind": "search", "action": None, "params": {}, "reply": None})
    assert commands.route("가족 앨범에서 바다 사진 찾아줘") is None


def test_route_ask(lists, monkeypatch):
    fake_ai(monkeypatch, {"kind": "ask", "reply": "북한산 앨범을 열까요, 북한산 사진을 찾을까요?"})
    out = commands.route("북한산 열어줘")
    assert out["intent"] == "chat" and "열까요" in out["reply"]


def test_route_without_ai_is_search(lists, monkeypatch):
    fake_ai(monkeypatch, None)  # 엔진 없음·실패
    assert commands.route("북한산 앨범 열어줘") is None


def test_plain_search_never_calls_ai(lists, monkeypatch):
    calls = fake_ai(monkeypatch, {"kind": "action", "action": "help"})
    assert commands.route("작년 여름 바닷가 사진 보여줘") is None
    assert calls == []


@pytest.mark.parametrize("said, person", [("민준", {"person_id": 7, "name": "민준"}),
                                          ("서연", {"person_id": 9, "name": "김서연"}),
                                          ("김 서연", {"person_id": 9, "name": "김서연"})])
def test_open_person_resolves_id(lists, monkeypatch, said, person):
    fake_ai(monkeypatch, {"kind": "action", "action": "open_person", "params": {"name": said}})
    out = commands.route(f"{said} 얼굴 모아줘")
    assert out["action"] == "open_person" and out["params"] == person


def test_unknown_person_opens_people_view(lists, monkeypatch):
    fake_ai(monkeypatch, {"kind": "action", "action": "open_person", "params": {"name": "철수"}})
    out = commands.route("철수 얼굴 모아줘")
    assert out["action"] == "open_view" and out["params"] == {"view": "people"}
    assert "철수" in out["reply"]


def test_chat_returns_routed_action(monkeypatch):
    seen = {}

    def route(message, screen=None, history=None):
        seen.update(message=message, screen=screen)
        return {"reply": None, "intent": "action", "action": "open_view",
                "params": {"view": "map"}, "engine": "openrouter", "results": []}
    monkeypatch.setattr(commands, "route", route)
    main._sessions.clear()
    out = main.chat(main.ChatRequest(message="지도 화면으로 가줘", history=[],
                                     session_id="T", screen={"view": "photos"}))
    assert out["intent"] == "action" and out["params"] == {"view": "map"}
    assert seen == {"message": "지도 화면으로 가줘", "screen": {"view": "photos"}}


def test_frontend_runs_every_action():
    """명령 목록과 브라우저 실행부(frontend/commands.js runCommand)가 어긋나지 않게."""
    js = (FRONT / "commands.js").read_text(encoding="utf-8")
    cases = set(re.findall(r'case "(\w+)"', js))
    assert set(commands.ACTIONS) <= cases
    assert cases <= set(commands.ACTIONS)
    block = js.split("const VIEW_LABELS")[1].split("};")[0]
    views = set(re.findall(r"(\w+): \"", block))
    assert views == set(commands.VIEWS)
