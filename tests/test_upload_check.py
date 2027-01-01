"""보내기 전 중복 확인(/api/upload/check)과, 업로드가 겹쳐도 안전한지."""
import hashlib
import inspect
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend import upload


def phone_hash(data):
    """폰 앱(MediaScanner.contentHash)이 계산하는 값: md5(파일 크기 + 앞 4MB)."""
    return hashlib.md5(str(len(data)).encode() + data[:4 * 1024 * 1024]).hexdigest()


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(upload, "_upload_root", lambda: tmp_path)
    monkeypatch.setattr(upload, "_recent_hashes", set())
    monkeypatch.setattr(upload, "_trigger_index", lambda: None)
    monkeypatch.setattr(upload, "_hash_exists", lambda h: h in upload._recent_hashes)
    app = FastAPI()
    app.include_router(upload.router)
    return TestClient(app)


def send(client, name, data):
    r = client.post("/api/upload", files={"files": (name, data, "image/jpeg")}, data={"device": "phone"})
    return r.json()["results"][0]["status"]


def test_check_returns_only_known(client):
    big = b"x" * (4 * 1024 * 1024 + 10)  # 앞 4MB만 보는 경계
    assert send(client, "a.jpg", big) == "saved"
    r = client.post("/api/upload/check", json={"hashes": [phone_hash(big), phone_hash(b"new")]})
    assert r.json() == {"exists": [phone_hash(big)]}


def test_check_limits_batch(client):
    assert client.post("/api/upload/check", json={"hashes": ["h"] * 501}).status_code == 413


def test_upload_runs_off_event_loop():
    """async가 되면 큰 파일을 받는 동안 서버 전체가 응답을 멈춘다."""
    assert not inspect.iscoroutinefunction(upload.upload)


def test_same_name_uploads_in_parallel_keep_every_file(client, tmp_path):
    files = [bytes([i]) * 200_000 for i in range(8)]
    with ThreadPoolExecutor(8) as ex:
        got = list(ex.map(lambda d: send(client, "IMG.jpg", d), files))
    assert got == ["saved"] * 8
    saved = sorted(p.read_bytes() for p in (tmp_path / "phone").iterdir())
    assert saved == sorted(files)


def test_same_photo_in_parallel_saved_once(client, tmp_path):
    with ThreadPoolExecutor(6) as ex:
        got = list(ex.map(lambda _: send(client, "IMG.jpg", b"same" * 1000), range(6)))
    assert sorted(got) == ["duplicate"] * 5 + ["saved"]
    assert len(list((tmp_path / "phone").iterdir())) == 1
