"""음성 명령 분류 — 말이 '사진 찾기'인지 '화면 조작'인지 AI가 고른다.

화면 조작은 브라우저의 정규식(frontend/voice.js tryUICommand)이 먼저 맡는다. 거기서
확신하지 못하고 서버로 온 말 중 동작처럼 보이는 것만(looks_like_action) AI에 명령 목록과
현재 화면·앨범·인물 이름을 주고 고르게 한다. 검색 해석 프롬프트(llm.py)는 건드리지 않는다.

명령의 실행은 브라우저(frontend/commands.js runCommand)가 한다. 여기 ACTIONS의 이름과
params는 그쪽 case와 맞아야 한다(tests/test_commands.py가 확인).
설계: claudedocs/wake-word-voice-assistant-review.md §11
"""
import json
import os
import re

from . import db, local_llm, settings

VIEWS = {
    "photos": "전체 사진", "map": "지도", "people": "인물 목록", "albums": "앨범 목록",
    "favorites": "즐겨찾기", "duplicates": "중복 정리", "trash": "휴지통",
    "phone": "폰 연결", "storage": "저장소·백업",
}

# AI가 고를 수 있는 동작. 되돌리기 어려운 동작(휴지통 비우기·중복 일괄 삭제)은 넣지 않는다 —
# 그런 건 분명한 말을 정규식이 잡을 때만 한다.
ACTIONS = {
    "open_view": {"desc": "화면 이동", "params": {"view": "|".join(VIEWS)}},
    "open_album": {"desc": "이름으로 앨범 열기", "params": {"name": "앨범 이름(아래 목록의 실제 이름)"}},
    "create_album": {"desc": "빈 앨범 새로 만들기", "params": {"name": "새 앨범 이름"}},
    "add_to_album": {"desc": "지금 크게 보고 있는 사진을 앨범에 넣기",
                     "params": {"name": "앨범 이름(아래 목록의 실제 이름)"}},
    "open_person": {"desc": "인물 한 명의 사진 모아 보기", "params": {"name": "인물 이름(아래 목록)"}},
    "slideshow": {"desc": "슬라이드쇼", "params": {"op": "start|stop"}},
    "photo_nav": {"desc": "크게 보는 사진에서 이동·닫기", "params": {"op": "next|prev|close"}},
    "open_photo": {"desc": "화면의 N번째 사진 크게 보기", "params": {"n": "1부터 시작하는 숫자"}},
    "favorite": {"desc": "지금 크게 보는 사진을 즐겨찾기에 넣거나 빼기", "params": {}},
    "photo_info": {"desc": "사진 상세 정보·촬영 위치 보이기/숨기기", "params": {"show": "true|false"}},
    "help": {"desc": "사용법·예시 보여 주기", "params": {}},
    "open_dashboard": {"desc": "대기 화면 대시보드(시계·날씨·오늘의 추천 사진) 열기", "params": {}},
    "phone_qr": {"desc": "폰 앱 연결용 QR·핀 번호를 화면 가득 띄우기(서버 IP가 바뀌었을 때 폰 다시 연결)", "params": {}},
    # 알람·타이머는 main._chat이 분류 전에 alarms.handle로 먼저 처리한다(시간 읽기·되묻기) — 여기선 화면 갱신용
    "alarm_set": {"desc": "알람·타이머 맞추기(시간은 서버가 말에서 읽는다)", "params": {}},
    "alarm_cancel": {"desc": "알람·타이머 끄기", "params": {}},
}

# 동작처럼 보이는 말 — 이게 없으면 AI를 부르지 않고 바로 검색한다(검색 지연을 늘리지 않게).
# 넓게 잡아도 된다: AI가 "검색"이라고 하면 원래 검색으로 간다(대가는 AI 한 번 더).
_ACTION_HINT = re.compile(
    r"앨범|슬라이드|즐겨\s*찾기|휴지통|인물|얼굴|지도|화면|폰\s*연결|업로드|중복|저장소|백업|대시보드|큐알|QR|qr|핀\s*번호"
    r"|상세|정보|다음\s*(?:사진|거|장|꺼)|이전|닫|번째|처음으로|돌아가|도움말|사용법"
    r"|켜\s*줘|꺼\s*줘|틀어|멈춰|그만|열어|띄워|이동|넘겨|넣어|추가해")


def looks_like_action(message):
    return bool(_ACTION_HINT.search(message or ""))


_PROMPT = """\
너는 사진 앱 PhotoNest의 음성 명령 분류기다. 사용자의 한국어 발화가
(1) 사진·영상을 찾아 보여 달라는 검색인지, (2) 앱 화면을 조작하는 동작인지 판단해
JSON 객체 하나만 출력한다.

출력: {{"kind": "action"|"search"|"ask", "action": 동작 이름 또는 null, "params": {{...}}, "reply": 질문 또는 null}}

동작 목록:
{actions}

규칙:
- 사진·영상을 찾거나 조건으로 골라 보여 달라는 말은 search다. 앨범·인물·즐겨찾기 '안에서' 찾는 것도 search.
  예) "북한산에서 찍은 사진 보여줘", "가족 앨범에서 바다 사진 찾아줘", "즐겨찾기한 강아지 사진"
- 앨범·인물을 통째로 열어 달라는 말은 동작이다. 예) "북한산 앨범 열어줘" → open_album
- 앨범·인물 이름은 아래 목록의 실제 이름 그대로 쓴다(띄어쓰기·조사가 달라도 맞춰서).
  새로 만드는 앨범(create_album)만 목록에 없어도 된다.
- 둘 중 무엇인지 정말 모르겠으면 kind=ask, reply에 짧은 질문 한 문장.
  예) "북한산 앨범을 열까요, 북한산에서 찍은 사진을 찾을까요?"
- action·search일 때 reply는 null.

현재 화면: {screen}
앨범: {albums}
인물: {persons}"""

_EXAMPLES = [
    ("북한산에서라는 앨범 열어줘", {"kind": "action", "action": "open_album",
                              "params": {"name": "북한산에서"}, "reply": None}),
    ("작년 여름 바닷가 사진 보여줘", {"kind": "search", "action": None, "params": {}, "reply": None}),
    ("지도 화면으로 가줘", {"kind": "action", "action": "open_view",
                       "params": {"view": "map"}, "reply": None}),
]


def _screen_text(screen):
    s = screen or {}
    parts = [VIEWS.get(s.get("view"), s.get("view") or "알 수 없음")]
    if s.get("album"):
        parts.append(f"'{s['album']}' 앨범 안")
    if s.get("lightbox"):
        parts.append("사진 한 장을 크게 보는 중")
    if s.get("slideshow"):
        parts.append("슬라이드쇼 중")
    if s.get("count") is not None:
        parts.append(f"화면의 사진 {s['count']}장")
    return ", ".join(parts)


def _prompt(screen):
    actions = "\n".join(
        f"- {name}: {a['desc']}" + (f" params={json.dumps(a['params'], ensure_ascii=False)}"
                                    if a["params"] else "")
        for name, a in ACTIONS.items())
    albums = [a["name"] for a in db.list_albums()][:60]
    persons = [p["name"] for p in db.list_persons() if p.get("name")][:60]
    return _PROMPT.format(actions=actions, screen=_screen_text(screen),
                          albums=", ".join(albums) or "없음",
                          persons=", ".join(persons) or "없음")


def _messages(message, screen, history):
    msgs = [{"role": "system", "content": _prompt(screen)}]
    for q, a in _EXAMPLES:
        msgs.append({"role": "user", "content": q})
        msgs.append({"role": "assistant", "content": json.dumps(a, ensure_ascii=False)})
    for turn in (history or [])[-4:]:
        msgs.append(turn)
    msgs.append({"role": "user", "content": message})
    return msgs


def _openai_compatible():
    """설정의 엔진 순서대로 (이름, base, model, key, headers) — llm.parse와 같은 순서."""
    from . import gemini, openrouter
    mode = settings.load()["engine_mode"]
    order = {"auto": ["openrouter", "gemini", "local"], "openrouter": ["openrouter"],
             "gemini": ["gemini"], "local": ["local"]}.get(mode, [])
    for name in order:
        if name == "openrouter":
            key, model = openrouter.config()
            if key and model:
                yield name, settings.OPENROUTER_BASE, model, key, openrouter._HEADERS
        elif name == "gemini":
            key, model = gemini.config()
            if key and model:
                yield name, settings.GEMINI_BASE, model, key, None
        elif name == "local":
            base, model, _ = local_llm.discover()
            if base and model:
                yield name, base, model, None, None


def _claude(msgs):
    if not os.environ.get("ANTHROPIC_API_KEY"):
        return None
    try:
        import anthropic
        resp = anthropic.Anthropic().messages.create(
            model="claude-haiku-4-5-20251001", max_tokens=300,
            system=msgs[0]["content"], messages=msgs[1:])
        return local_llm._extract_json(resp.content[0].text, "kind")
    except Exception:
        return None


def _complete(msgs):
    """첫 번째로 답한 엔진의 (결과 dict, 엔진 이름). 엔진이 없거나 모두 실패하면 (None, None)."""
    for name, base, model, key, headers in _openai_compatible():
        out = local_llm.chat_json(msgs, base=base, model=model, key=key,
                                  extra_headers=headers, required="kind", timeout=25)
        if out:
            return out, name
    if settings.load()["engine_mode"] in ("auto", "claude"):
        out = _claude(msgs)
        if out:
            return out, "claude"
    return None, None


def normalize(raw):
    """AI 출력 검증 — 목록에 없는 동작·잘못된 값은 버린다. 반환 kind가 None이면 검색으로 간다."""
    if not isinstance(raw, dict):
        return {"kind": None}
    kind = raw.get("kind")
    if kind == "ask":
        reply = (raw.get("reply") or "").strip()
        return {"kind": "ask", "reply": reply} if reply else {"kind": None}
    if kind != "action":
        return {"kind": "search" if kind == "search" else None}
    name = raw.get("action")
    if name not in ACTIONS:
        return {"kind": None}
    p = raw.get("params") if isinstance(raw.get("params"), dict) else {}
    out = {}
    if name == "open_view":
        if p.get("view") not in VIEWS:
            return {"kind": None}
        out["view"] = p["view"]
    elif name in ("open_album", "create_album", "add_to_album", "open_person"):
        nm = str(p.get("name") or "").strip().strip("'\"“”‘’")
        if not nm:
            return {"kind": None}
        out["name"] = nm[:60]
    elif name == "slideshow":
        if p.get("op") not in ("start", "stop"):
            return {"kind": None}
        out["op"] = p["op"]
    elif name == "photo_nav":
        if p.get("op") not in ("next", "prev", "close"):
            return {"kind": None}
        out["op"] = p["op"]
    elif name == "open_photo":
        try:
            n = int(p.get("n"))
        except (TypeError, ValueError):
            return {"kind": None}
        if n < 1:
            return {"kind": None}
        out["n"] = n
    elif name == "photo_info":
        out["show"] = p.get("show") not in (False, "false", 0, "0")
    return {"kind": "action", "action": name, "params": out}


def _resolve_person(params):
    """인물 이름 → id. 이름이 붙은 인물 중 같거나 포함하는 이름."""
    want = re.sub(r"\s", "", params["name"])
    named = [p for p in db.list_persons() if p.get("name")]
    for p in named:
        if re.sub(r"\s", "", p["name"]) == want:
            return p
    hits = [p for p in named if want in re.sub(r"\s", "", p["name"])
            or re.sub(r"\s", "", p["name"]) in want]
    return hits[0] if len(hits) == 1 else None


def route(message, screen=None, history=None):
    """동작이면 /api/chat 응답 dict, 검색으로 갈 말이면 None."""
    if not looks_like_action(message):
        return None
    raw, engine = _complete(_messages(message, screen, history))
    if raw is None:
        return None  # AI 없음·실패 — 예전처럼 검색
    r = normalize(raw)
    if r["kind"] == "ask":
        return {"reply": r["reply"], "intent": "chat", "engine": engine, "results": []}
    if r["kind"] != "action":
        return None
    action, params = r["action"], r["params"]
    if action == "open_person":
        person = _resolve_person(params)
        if person is None:
            return {"reply": f"'{params['name']}'이라는 인물을 찾지 못했어요. 인물 목록을 보여드릴게요.",
                    "intent": "action", "action": "open_view", "params": {"view": "people"},
                    "engine": engine, "results": []}
        params = {"person_id": person["id"], "name": person["name"]}
    return {"reply": None, "intent": "action", "action": action, "params": params,
            "engine": engine, "results": []}
