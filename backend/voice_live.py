"""Gemini Live 음성 대화 — 단기 토큰 발급 (이슈 #1 3단계).

브라우저는 Gemini Live WebSocket에 직접 붙는다(음성을 서버가 중계하지 않음 — 지연·태블릿 부하).
API 키는 서버(settings.json)에만 두고, 브라우저에는 한 번 쓰고 30분 뒤 사라지는 토큰만 준다.

공식 규격(2026-12-06 확인, aistudio.google.com/docs/live-api):
  POST https://generativelanguage.googleapis.com/v1beta/auth_tokens  (x-goog-api-key)
    {"uses":1, "expireTime":..., "newSessionExpireTime":...} → {"name": "auth_tokens/…"}
  wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.
      GenerativeService.BidiGenerateContentConstrained?access_token=<name>
태블릿 키로 실측: 토큰 발급 성공, 모델 gemini-4-live·gemini-3.8-live 사용 가능.
"""
import datetime as dt
import json
import urllib.error
import urllib.request

from fastapi import APIRouter, HTTPException
from . import gemini

router = APIRouter()

API_BASE = "https://generativelanguage.googleapis.com/v1beta"
WS_URL = ("wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta."
          "GenerativeService.BidiGenerateContentConstrained")
# 첫째가 기본, 둘째는 이전 세대(안정) — 측정 페이지에서 골라 비교한다
LIVE_MODELS = ["gemini-4-live", "gemini-3.8-live"]
TOKEN_MINUTES = 30        # 메시지를 보낼 수 있는 시간
# 이 안에 연결을 시작해야 한다 — 대기 중에 미리 받아 두므로(깨운 뒤 토큰 받기 2.9~3.8초를 없앰,
# 실사용 2026-12-07) 기본 1분 대신 20분. 화면은 15분마다 새로 받는다
NEW_SESSION_MINUTES = 20



def _iso(t):
    return t.isoformat(timespec="seconds").replace("+00:00", "Z")


def mint_token(key, now=None, opener=urllib.request.urlopen):
    """(토큰 문자열 auth_tokens/…, 만료 시각). 실패하면 HTTPException(502)."""
    now = now or dt.datetime.now(dt.timezone.utc)
    body = {"uses": 1,
            "expireTime": _iso(now + dt.timedelta(minutes=TOKEN_MINUTES)),
            "newSessionExpireTime": _iso(now + dt.timedelta(minutes=NEW_SESSION_MINUTES))}
    req = urllib.request.Request(
        f"{API_BASE}/auth_tokens", data=json.dumps(body).encode(), method="POST",
        headers={"x-goog-api-key": key, "Content-Type": "application/json"})
    try:
        with opener(req, timeout=15) as r:
            name = json.loads(r.read()).get("name") or ""
    except urllib.error.HTTPError as e:
        raise HTTPException(502, f"토큰 발급 실패({e.code}) — 키·한도를 확인하세요") from None
    except OSError:
        raise HTTPException(502, "Google에 연결하지 못했어요 — 인터넷 연결을 확인하세요") from None
    if not name.startswith("auth_tokens/"):
        raise HTTPException(502, "토큰 응답 형식이 예상과 달라요")
    return name, body["expireTime"]


@router.get("/api/voice/live-config")
def live_config():
    """설정 창·측정 페이지용 — 쓸 수 있는지만(키는 절대 내보내지 않는다)."""
    key, _ = gemini.config()
    return {"available": bool(key), "models": LIVE_MODELS}


@router.post("/api/voice/live-token")
def live_token():
    key, _ = gemini.config()
    if not key:
        raise HTTPException(400, "Gemini API 키가 없어요 — 설정 창에서 넣어 주세요")
    token, expires = mint_token(key.strip())
    return {"token": token, "expires": expires, "ws_url": WS_URL, "models": LIVE_MODELS}

