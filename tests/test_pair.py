"""폰 앱 연결용 핀 번호·QR (backend/upload.py /api/pair/*, /connect) — 이슈 #5."""
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import upload


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(upload, "_lan_ip", lambda: "192.168.45.196")
    monkeypatch.setattr(upload, "_port", lambda: 8765)
    upload._pair.update(pin=None, until=0.0)
    app = FastAPI()
    app.include_router(upload.router)
    return TestClient(app)


def test_code_starts_with_server_ip_last_part(client):
    r = client.get("/api/pair/code").json()
    assert len(r["pin"]) == 6 and r["pin"].isdigit()
    assert r["pin"].startswith("196")
    assert r["server_url"] == "http://192.168.45.196:8765"
    # 경로를 떼면 서버 주소 — 예전 앱(1.3)의 QR 스캔도 그대로 연결된다
    assert r["connect_url"] == f"http://192.168.45.196:8765/connect?pin={r['pin']}"


def test_code_stays_same_while_shown(client):
    a = client.get("/api/pair/code").json()["pin"]
    b = client.get("/api/pair/code").json()["pin"]
    assert a == b


def test_short_last_part_is_zero_padded(client, monkeypatch):
    monkeypatch.setattr(upload, "_lan_ip", lambda: "10.0.0.7")
    assert client.get("/api/pair/code").json()["pin"].startswith("007")


def test_new_code_when_ip_changes(client, monkeypatch):
    client.get("/api/pair/code")
    monkeypatch.setattr(upload, "_lan_ip", lambda: "192.168.45.23")
    assert client.get("/api/pair/code").json()["pin"].startswith("023")


def test_check_accepts_current_pin(client):
    pin = client.get("/api/pair/code").json()["pin"]
    r = client.get("/api/pair/check", params={"pin": f"{pin[:3]} {pin[3:]}"})   # 띄어 써도 된다
    assert r.status_code == 200
    assert r.json() == {"ok": True, "server_url": "http://192.168.45.196:8765"}


def test_check_rejects_wrong_or_expired_pin(client, monkeypatch):
    pin = client.get("/api/pair/code").json()["pin"]
    wrong = pin[:3] + ("000" if pin[3:] != "000" else "001")
    assert client.get("/api/pair/check", params={"pin": wrong}).status_code == 403
    assert client.get("/api/pair/check", params={"pin": ""}).status_code == 403
    monkeypatch.setattr(upload.time, "time", lambda: upload._pair["until"] + 1)
    assert client.get("/api/pair/check", params={"pin": pin}).status_code == 403


def test_check_without_code_shown_rejects(client):
    assert client.get("/api/pair/check", params={"pin": "196123"}).status_code == 403


def test_connect_page_tells_to_use_app(client):
    r = client.get("/connect", params={"pin": "196123"})
    assert r.status_code == 200
    assert "업로더 앱" in r.text and "/download/app" in r.text
