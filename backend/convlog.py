"""대화 기록 — 기능 개선용 데이터 (이슈 #7).

모든 /api/chat 요청(글자·음성·Gemini Live·폰 리모콘)과 Gemini Live 대화 한 번을 태블릿 안
data/convlog/convlog.db에 남긴다. 외부로 보내지 않는다. 사진 내용·얼굴은 남기지 않는다(말·답·수치만).

자동 표시(개선 후보) — 사람이 다 읽지 않아도 고칠 곳이 모이게:
  zero        검색했는데 0개
  relaxed     조건 그대로는 없어서 완화해 다시 찾음
  low_conf    확실히 일치하는 사진이 없음
  unsupported 답이 비어 있음(지원하지 않는 요청)
  slow        처리 5초 넘음
  rephrase    "아니·말고·잘못"으로 고쳐 말하거나, 신통찮은 검색 뒤 40초 안에 다시 물음
  feedback    교정 피드백("그거 아니야")
  many        1,000장 넘게 퍼짐(조건이 너무 넓게 읽힘)

설정: convlog_enabled(기본 켜짐), convlog_days(보관 기간, 기본 180일 — 지나면 자동 삭제).
"""
import datetime as dt
import json
import re
import sqlite3
import threading
import time
from typing import List, Optional

from fastapi import APIRouter, HTTPException
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel

from . import db, settings

router = APIRouter()

_LOCK = threading.Lock()
_last_purge = [0.0]
SLOW_MS = 5000
MANY = 1000
REPHRASE_S = 40
_CORRECTION = re.compile(r"^(아니|아냐|말고|그거\s*말고|잘못|틀렸)|(말고\s|아니고|잘못\s*찾)")
FLAGS = ("zero", "relaxed", "low_conf", "unsupported", "slow", "rephrase", "feedback", "many")

SCHEMA = """
CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL, session TEXT, channel TEXT,
  message TEXT, intent TEXT, engine TEXT, action TEXT, reply TEXT,
  result_count INTEGER, photos INTEGER, videos INTEGER, total INTEGER,
  explanation TEXT, screen TEXT, ms INTEGER, flags TEXT
);
CREATE INDEX IF NOT EXISTS turns_ts ON turns(ts);
CREATE TABLE IF NOT EXISTS live_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL, session TEXT, model TEXT, voice TEXT, end_reason TEXT, total_ms INTEGER,
  turn_count INTEGER, tool_count INTEGER, first_audio_median INTEGER, turns TEXT, events TEXT
);
CREATE TABLE IF NOT EXISTS marks (
  turn_id INTEGER PRIMARY KEY, label TEXT, note TEXT, ts TEXT
);
"""


DB_FILE = None   # 시험에서 임시 파일로 바꾼다(tests/conftest.py)


def _conn():
    f = DB_FILE or db.DATA_DIR / "convlog" / "convlog.db"
    f.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(f, timeout=5)
    c.row_factory = sqlite3.Row
    c.executescript(SCHEMA)
    return c


def enabled():
    return bool(settings.load().get("convlog_enabled", True))


def _now():
    return dt.datetime.now().isoformat(timespec="seconds")


def _purge(c):
    """보관 기간이 지난 기록 삭제 — 하루 한 번."""
    if time.time() - _last_purge[0] < 86400:
        return
    _last_purge[0] = time.time()
    days = int(settings.load().get("convlog_days", 180) or 180)
    cut = (dt.datetime.now() - dt.timedelta(days=days)).isoformat(timespec="seconds")
    c.execute("DELETE FROM turns WHERE ts < ?", (cut,))
    c.execute("DELETE FROM live_sessions WHERE ts < ?", (cut,))
    c.execute("DELETE FROM marks WHERE turn_id NOT IN (SELECT id FROM turns)")


def compute_flags(out, ms, prev=None, message=""):
    """응답 하나에서 개선 후보 표시를 계산한다. prev: 같은 세션의 직전 기록 요약 또는 None."""
    flags = []
    intent = out.get("intent")
    reply = out.get("reply") or ""
    n = len(out.get("results") or [])
    total = out.get("total") or n
    if intent == "search" and n == 0:
        flags.append("zero")
    if "조건 그대로는 없어서" in reply:
        flags.append("relaxed")
    if "확실히 일치하는" in reply:
        flags.append("low_conf")
    if not reply.strip() and intent not in ("action", "search"):
        flags.append("unsupported")
    if ms > SLOW_MS:
        flags.append("slow")
    if prev and (_CORRECTION.search(message.strip())
                 or (time.time() - prev["epoch"] < REPHRASE_S and prev.get("intent") == "search"
                     and set(prev.get("flags") or []) & {"zero", "low_conf", "relaxed", "many"})):
        flags.append("rephrase")
    if out.get("engine") == "feedback":
        flags.append("feedback")
    if total >= MANY:
        flags.append("many")
    return flags


_prev = {}   # session → 직전 기록 요약(다시 묻기 판단용)


def log_turn(req, out, ms):
    """/api/chat 요청 하나를 기록한다. 기록 실패는 대화에 영향을 주지 않는다."""
    try:
        if not enabled() or not isinstance(out, dict):
            return None
        results = out.get("results") or []
        videos = sum(1 for r in results if (r or {}).get("type") == "video")
        session = req.session_id or ""
        flags = compute_flags(out, ms, _prev.get(session), req.message or "")
        row = (_now(), session, getattr(req, "channel", None) or "text", req.message, out.get("intent"),
               out.get("engine"), out.get("action"), out.get("reply"), len(results), len(results) - videos,
               videos, out.get("total"), json.dumps(out.get("explanation") or [], ensure_ascii=False),
               json.dumps(req.screen, ensure_ascii=False) if req.screen else None, int(ms), ",".join(flags))
        with _LOCK, _conn() as c:
            cur = c.execute("INSERT INTO turns (ts, session, channel, message, intent, engine, action, reply,"
                            " result_count, photos, videos, total, explanation, screen, ms, flags)"
                            " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", row)
            _purge(c)
        _prev[session] = {"epoch": time.time(), "intent": out.get("intent"), "flags": flags}
        return cur.lastrowid
    except Exception:   # 기록은 부가 기능 — 실패해도 답은 나가야 한다
        return None


# ---------- API ----------
class LiveSession(BaseModel):
    session: Optional[str] = None
    model: Optional[str] = None
    voice: Optional[str] = None
    end: Optional[str] = None
    total_ms: Optional[int] = None
    turns: List[dict] = []
    events: list = []


@router.post("/api/convlog/live")
def save_live(body: LiveSession):
    if not enabled():
        return {"ok": False, "disabled": True}
    lats = sorted(t["first_audio_ms"] for t in body.turns if t.get("first_audio_ms"))
    tools = sum(len(t.get("tools") or []) for t in body.turns)
    with _LOCK, _conn() as c:
        c.execute("INSERT INTO live_sessions (ts, session, model, voice, end_reason, total_ms, turn_count,"
                  " tool_count, first_audio_median, turns, events) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                  (_now(), body.session, body.model, body.voice, body.end, body.total_ms, len(body.turns), tools,
                   lats[len(lats) // 2] if lats else None, json.dumps(body.turns, ensure_ascii=False)[:200000],
                   json.dumps(body.events, ensure_ascii=False)[:20000]))
    return {"ok": True}


def _since(days):
    return (dt.datetime.now() - dt.timedelta(days=max(1, int(days)))).isoformat(timespec="seconds")


def _row(r):
    d = dict(r)
    d["flags"] = [f for f in (d.get("flags") or "").split(",") if f]
    for k in ("explanation", "screen"):
        if d.get(k):
            try:
                d[k] = json.loads(d[k])
            except ValueError:
                pass
    return d


_JOINED = ("SELECT t.*, m.label AS mark, m.note AS mark_note FROM turns t"
           " LEFT JOIN marks m ON m.turn_id = t.id WHERE t.ts >= ?")


@router.get("/api/convlog/turns")
def list_turns(flag: str = "", channel: str = "", q: str = "", marked: str = "", days: int = 30, limit: int = 200):
    sql, args = _JOINED, [_since(days)]
    if flag == "any":
        sql += " AND t.flags != ''"
    elif flag:
        sql += " AND (',' || t.flags || ',') LIKE ?"
        args.append(f"%,{flag},%")
    if channel:
        sql += " AND t.channel = ?"
        args.append(channel)
    if q:
        sql += " AND (t.message LIKE ? OR t.reply LIKE ?)"
        args += [f"%{q}%", f"%{q}%"]
    if marked == "any":
        sql += " AND m.label IS NOT NULL"
    elif marked:
        sql += " AND m.label = ?"
        args.append(marked)
    sql += " ORDER BY t.id DESC LIMIT ?"
    args.append(max(1, min(int(limit), 2000)))
    with _conn() as c:
        return {"turns": [_row(r) for r in c.execute(sql, args)]}


@router.get("/api/convlog/summary")
def summary(days: int = 7):
    since = _since(days)
    with _conn() as c:
        rows = [_row(r) for r in c.execute("SELECT * FROM turns WHERE ts >= ?", (since,))]
        lives = [dict(r) for r in c.execute(
            "SELECT end_reason, turn_count, tool_count, first_audio_median FROM live_sessions WHERE ts >= ?",
            (since,))]
        marks = dict(c.execute("SELECT label, COUNT(*) FROM marks GROUP BY label").fetchall())

    def count(key):
        out = {}
        for r in rows:
            k = r.get(key) or "-"
            out[k] = out.get(k, 0) + 1
        return dict(sorted(out.items(), key=lambda kv: -kv[1]))

    def top(flag, n=10):
        agg = {}
        for r in rows:
            if flag in r["flags"]:
                agg[r["message"]] = agg.get(r["message"], 0) + 1
        return [{"message": m, "count": k} for m, k in sorted(agg.items(), key=lambda kv: -kv[1])[:n]]

    ms = sorted(r["ms"] for r in rows if r.get("ms") is not None)
    ends = {}
    for s in lives:
        ends[s["end_reason"] or "-"] = ends.get(s["end_reason"] or "-", 0) + 1
    meds = sorted(s["first_audio_median"] for s in lives if s["first_audio_median"])
    return {
        "days": days, "turns": len(rows), "by_channel": count("channel"), "by_intent": count("intent"),
        "flags": {f: sum(1 for r in rows if f in r["flags"]) for f in FLAGS},
        "flagged": sum(1 for r in rows if r["flags"]),
        "ms_median": ms[len(ms) // 2] if ms else None, "ms_p90": ms[int(len(ms) * 0.9)] if ms else None,
        "top": {f: top(f) for f in ("zero", "unsupported", "rephrase", "slow", "many", "relaxed")},
        "live": {"sessions": len(lives), "ends": ends, "turns": sum(s["turn_count"] or 0 for s in lives),
                 "tools": sum(s["tool_count"] or 0 for s in lives),
                 "first_audio_median": meds[len(meds) // 2] if meds else None},
        "marks": marks,
    }


class Mark(BaseModel):
    turn_id: int
    label: Optional[str] = None   # good | bad | case | None(지우기)
    note: Optional[str] = None


@router.post("/api/convlog/mark")
def mark(body: Mark):
    if body.label not in (None, "", "good", "bad", "case"):
        raise HTTPException(400, "label은 good·bad·case 중 하나")
    with _LOCK, _conn() as c:
        if not body.label:
            c.execute("DELETE FROM marks WHERE turn_id = ?", (body.turn_id,))
        else:
            c.execute("INSERT INTO marks (turn_id, label, note, ts) VALUES (?,?,?,?) ON CONFLICT(turn_id)"
                      " DO UPDATE SET label = excluded.label, note = excluded.note, ts = excluded.ts",
                      (body.turn_id, body.label, body.note, _now()))
    return {"ok": True}


@router.get("/api/convlog/cases")
def cases():
    """📌 표시한 대화 → 회귀 시험 후보(말·당시 의도·답·메모)."""
    with _conn() as c:
        rows = c.execute("SELECT t.id, t.message, t.intent, t.reply, t.result_count, t.flags, m.note"
                         " FROM marks m JOIN turns t ON t.id = m.turn_id WHERE m.label = 'case'"
                         " ORDER BY t.id").fetchall()
    return {"cases": [dict(r) for r in rows]}


@router.get("/api/convlog/export", response_class=PlainTextResponse)
def export(days: int = 30):
    """JSONL 내보내기 — 분석·보고서용. 한 줄에 한 기록(kind: turn | live)."""
    since = _since(days)
    with _conn() as c:
        lines = [json.dumps(dict(_row(r), kind="turn"), ensure_ascii=False)
                 for r in c.execute(_JOINED + " ORDER BY t.id", (since,))]
        for r in c.execute("SELECT * FROM live_sessions WHERE ts >= ? ORDER BY id", (since,)):
            d = dict(r, kind="live")
            for k in ("turns", "events"):
                try:
                    d[k] = json.loads(d[k] or "[]")
                except ValueError:
                    pass
            lines.append(json.dumps(d, ensure_ascii=False))
    return PlainTextResponse("\n".join(lines) + ("\n" if lines else ""), media_type="application/x-ndjson")


@router.delete("/api/convlog")
def clear():
    """전체 삭제 — 설정 창 '대화 기록 지우기'."""
    with _LOCK, _conn() as c:
        c.execute("DELETE FROM turns")
        c.execute("DELETE FROM live_sessions")
        c.execute("DELETE FROM marks")
    return {"ok": True}
