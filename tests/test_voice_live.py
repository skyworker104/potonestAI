"""이슈 #1 3단계 — Gemini Live 단기 토큰 발급. 키는 서버에만 두고 브라우저엔 토큰만 준다."""
import datetime as dt
import io
import json
import urllib.error

import pytest
from fastapi import HTTPException

from backend import voice_live


class _Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def test_mint_token_request_and_response():
    seen = {}

    def opener(req, timeout):
        seen["url"], seen["headers"] = req.full_url, dict(req.header_items())
        seen["body"] = json.loads(req.data)
        return _Resp(json.dumps({"name": "auth_tokens/abc"}).encode())

    now = dt.datetime(2026, 12, 6, 6, 0, tzinfo=dt.timezone.utc)
    token, expires = voice_live.mint_token("KEY", now=now, opener=opener)
    assert token == "auth_tokens/abc" and expires == "2026-12-06T06:30:00Z"
    assert seen["url"].endswith("/v1beta/auth_tokens")
    assert seen["headers"]["X-goog-api-key"] == "KEY"
    assert seen["body"] == {"uses": 1, "expireTime": "2026-12-06T06:30:00Z",
                            "newSessionExpireTime": "2026-12-06T06:20:00Z"}


def test_mint_token_errors_hide_details():
    def denied(req, timeout):
        raise urllib.error.HTTPError(req.full_url, 403, "no", {}, io.BytesIO(b"KEY leaked?"))
    with pytest.raises(HTTPException) as e:
        voice_live.mint_token("KEY", opener=denied)
    assert e.value.status_code == 502 and "KEY" not in e.value.detail

    with pytest.raises(HTTPException):
        voice_live.mint_token("KEY", opener=lambda r, timeout: _Resp(b'{"name": "weird"}'))


def test_endpoints_never_return_key(monkeypatch):
    monkeypatch.setattr(voice_live.gemini, "config", lambda: ("SECRET-KEY", "m"))
    monkeypatch.setattr(voice_live, "mint_token", lambda key: ("auth_tokens/t", "2026-12-06T06:30:00Z"))
    cfg, tok = voice_live.live_config(), voice_live.live_token()
    assert cfg == {"available": True, "models": voice_live.LIVE_MODELS}
    assert tok["token"] == "auth_tokens/t" and "Constrained" in tok["ws_url"]
    assert "SECRET-KEY" not in json.dumps([cfg, tok])


def test_no_key(monkeypatch):
    monkeypatch.setattr(voice_live.gemini, "config", lambda: (None, "m"))
    assert voice_live.live_config()["available"] is False
    with pytest.raises(HTTPException) as e:
        voice_live.live_token()
    assert e.value.status_code == 400

