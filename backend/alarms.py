"""알람·타이머 — "10분 뒤 알람", "타이머 3분", "7시 30분에 알려줘", "알람 꺼".

사용자 요청(2026-12-29): "알람 설정해줘 하면 대시보드 화면 좌측 상단에 디지털시계로 알람 진행되는 것 표기해 주고,
완료되면 완료되었다고 알람으로 알려 주는 기능". 화면(frontend/alarm.js)이 남은 시간을 보여 주고 울린다.
알람은 서버(data/app/alarms.json)에 둔다 — 화면을 새로고침하거나 앱이 다시 떠도 이어진다.
  [{"id": "a1b2c3", "label": "10분 알람", "due": 1798500000000, "created": 1798499400000, "done": false}]
  due·created: epoch 밀리초
"""
import datetime as dt
import json
import re
import secrets
import threading
import time
from typing import Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from . import db

router = APIRouter()
_LOCK = threading.Lock()
MAX_SECONDS = 24 * 3600

_NUM_WORDS = {"한": 1, "두": 2, "세": 3, "네": 4, "다섯": 5, "여섯": 6, "일곱": 7, "여덟": 8, "아홉": 9, "열": 10,
              "열한": 11, "열두": 12, "열다섯": 15, "스무": 20, "스물": 20, "삼십": 30, "사십": 40, "오십": 50}
_NUM = r"(\d+|열다섯|열한|열두|다섯|여섯|일곱|여덟|아홉|스무|스물|삼십|사십|오십|한|두|세|네|열)"
_ALARM_WORD = re.compile(r"알람|타이머|알려\s*줘|알려\s*주세요|깨워\s*줘|울려\s*줘")
_CANCEL = re.compile(r"(알람|타이머)\s*(을|를)?\s*(꺼|끄|취소|멈춰|그만|중지|삭제|지워)|알람\s*끝")
_DUR = re.compile(rf"{_NUM}\s*(시간|분|초)(\s*반)?")
_CLOCK = re.compile(rf"(오전|오후|아침|저녁|밤|새벽)?\s*{_NUM}\s*시(?!간)(\s*(?:{_NUM}\s*분|반))?")


def _n(tok):
    return int(tok) if tok and tok.isdigit() else _NUM_WORDS.get(tok)


def parse_seconds(text, now=None):
    """말에서 알람까지 남은 초. 시간이 없으면 None.

    "10분 뒤" 600 / "1시간 반" 5400 / "타이머 3분 30초" 210 / "7시 30분에" 다음 7:30(오전·오후 중 가까운 쪽) /
    "오후 3시" 다음 15:00
    """
    now = now or dt.datetime.now()
    t = text or ""
    clock = _CLOCK.search(t)
    if clock and not re.search(r"(뒤|후|있다가|동안)", t[clock.end():clock.end() + 4]):
        ampm, h = clock.group(1), _n(clock.group(2))
        tail = clock.group(3) or ""
        mm = 30 if tail.strip() == "반" else (_n(clock.group(4)) or 0) if tail else 0
        if h is None or h > 24 or mm > 59:
            return None
        if ampm in ("오후", "저녁", "밤") and h < 12:
            cands = [h + 12]
        elif ampm in ("오전", "아침", "새벽"):
            cands = [h % 12]
        else:
            cands = [h % 24] if h > 12 else [h % 12, h % 12 + 12]
        best = None
        for hh in cands:
            target = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
            if target <= now:
                target += dt.timedelta(days=1)
            if best is None or target < best:
                best = target
        return int((best - now).total_seconds())
    total, found = 0, False
    for m in _DUR.finditer(t):
        v = _n(m.group(1))
        if v is None:
            continue
        unit = m.group(2)
        found = True
        total += v * {"시간": 3600, "분": 60, "초": 1}[unit]
        if m.group(3):   # "1시간 반", "3분 반"
            total += {"시간": 1800, "분": 30, "초": 0}[unit]
    if not found and re.search(r"반\s*시간", t):
        return 1800
    return total if found and 0 < total <= MAX_SECONDS else None


def _file():
    return db.DATA_DIR / "app" / "alarms.json"


def _load():
    try:
        return json.loads(_file().read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError, OSError):
        return []


def _save(items):
    f = _file()
    f.parent.mkdir(parents=True, exist_ok=True)
    keep_after = (time.time() - 86400) * 1000   # 하루 지난 것은 버린다
    items = [a for a in items if a["due"] > keep_after]
    f.write_text(json.dumps(items, ensure_ascii=False), encoding="utf-8")
    return items


def active():
    return sorted((a for a in _load() if not a.get("done")), key=lambda a: a["due"])


def add(seconds, label=None):
    now_ms = int(time.time() * 1000)
    item = {"id": secrets.token_hex(3), "label": label or _label(seconds), "due": now_ms + seconds * 1000,
            "created": now_ms, "done": False}
    with _LOCK:
        _save(_load() + [item])
    return item


def cancel_all():
    with _LOCK:
        items = _load()
        n = sum(1 for a in items if not a.get("done"))
        for a in items:
            a["done"] = True
        _save(items)
    return n


def _label(seconds):
    h, rem = divmod(seconds, 3600)
    m, s = divmod(rem, 60)
    parts = [f"{h}시간" if h else "", f"{m}분" if m else "", f"{s}초" if s else ""]
    return " ".join(p for p in parts if p) + " 알람"


def _when(due_ms):
    t = dt.datetime.fromtimestamp(due_ms / 1000)
    ampm = "오전" if t.hour < 12 else "오후"
    return f"{ampm} {t.hour % 12 or 12}시" + (f" {t.minute}분" if t.minute else "")


def handle(message, session):
    """대화에서 알람 요청을 처리한다. 알람과 관계없으면 None.

    session: main의 세션 상태 — 시간 없이 "알람 설정해줘"라고 하면 다음 말에서 시간을 받는다.
    """
    text = (message or "").strip()
    pending = bool(_get(session, "alarm_pending"))
    if _CANCEL.search(text):
        n = cancel_all()
        _set(session, alarm_pending=False)
        return _reply("알람을 껐어요." if n else "켜진 알람이 없어요.", "alarm_cancel")
    is_alarm = bool(_ALARM_WORD.search(text))
    if not (is_alarm or pending):
        return None
    secs = parse_seconds(text)
    if secs is None:
        if pending and not is_alarm:
            _set(session, alarm_pending=False)   # 시간 대신 다른 말 — 알람은 접고 원래 처리로
            return None
        _set(session, alarm_pending=True)
        return {"reply": "몇 분 뒤로 맞출까요? 예를 들어 '10분 뒤'나 '7시 30분'처럼 말씀해 주세요.",
                "intent": "chat", "engine": "alarm", "results": []}
    _set(session, alarm_pending=False)
    item = add(secs)
    return _reply(f"네, {_when(item['due'])}에 알려 드릴게요. ({item['label'].replace(' 알람', '')} 뒤)",
                  "alarm_set", {"id": item["id"], "due": item["due"]})


def _get(session, key):
    try:
        return session.get(key)
    except Exception:
        return getattr(session, key, None)


def _set(session, **kw):
    try:
        session.update(**kw)
    except Exception:
        for k, v in kw.items():
            try:
                setattr(session, k, v)
            except Exception:
                pass


def _reply(text, action, params=None):
    return {"reply": text, "intent": "action", "action": action, "params": params or {},
            "engine": "alarm", "results": []}


# ---------- API (frontend/alarm.js) ----------
class AlarmIn(BaseModel):
    seconds: Optional[int] = None
    label: Optional[str] = None


@router.get("/api/alarms")
def list_alarms():
    return {"alarms": active(), "now": int(time.time() * 1000)}


@router.post("/api/alarms")
def create_alarm(body: AlarmIn):
    if not body.seconds or not 0 < body.seconds <= MAX_SECONDS:
        raise HTTPException(400, "seconds는 1초~24시간")
    return add(body.seconds, body.label)


@router.post("/api/alarms/{alarm_id}/done")
def done_alarm(alarm_id: str):
    with _LOCK:
        items = _load()
        for a in items:
            if a["id"] == alarm_id:
                a["done"] = True
        _save(items)
    return {"ok": True}


@router.delete("/api/alarms")
def delete_all():
    return {"cancelled": cancel_all()}
