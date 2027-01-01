"""폰 사진 수신 — 업로드 API + WebDAV 서버.

- /api/upload: 모바일 업로드 페이지용 멀티파트 업로드 (원본 바이트 그대로 저장
  → 화질·EXIF·GPS 무손실). 콘텐츠 해시로 이미 있는 사진은 자동 스킵.
- /webdav/*: PhotoSync·FolderSync 등 자동백업 앱용 최소 WebDAV
  (OPTIONS/PROPFIND/MKCOL/PUT/HEAD/GET/DELETE) — 와이파이 진입 시
  백그라운드 자동 업로드는 이 앱들이 담당한다.
"""
import hashlib
import json
import os
import secrets
import shutil
import socket
import threading
import time
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Optional
from xml.sax.saxutils import escape

import numpy as np
from fastapi import APIRouter, Body, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse, JSONResponse

from . import db, indexer

router = APIRouter()


def _valid_client_vec(vec_json, model):
    """폰이 보낸 임베딩 검증 — 모델 태그·차원·유한값·정규화 확인 후 재정규화.

    통과 못 하면 None (조용히 버리고 서버 backfill이 나중에 계산).
    """
    from . import clip_onnx, embedder
    if model != clip_onnx.MODEL_TAG or embedder.model_id() != model:
        return None
    try:
        v = np.asarray(json.loads(vec_json), dtype=np.float32)
    except (ValueError, TypeError, json.JSONDecodeError):
        return None
    if v.shape != (clip_onnx.DIM,) or not np.isfinite(v).all():
        return None
    n = float(np.linalg.norm(v))
    if not (0.5 < n < 2.0):  # 정상 정규화 벡터 근처만 허용
        return None
    return v / n

UPLOAD_DIR_NAME = "MobileBackup"


def _upload_root():
    # SD 카드가 빠진 채로 받으면 proot 안의 빈 폴더(내부 저장소)에 쌓여 버린다
    if not indexer.library_online():
        raise HTTPException(status_code=503, detail=indexer.library_offline_message())
    root = indexer.PHOTOS_DIR / UPLOAD_DIR_NAME
    root.mkdir(parents=True, exist_ok=True)
    return root


def _hash_file(path: Path):
    h = hashlib.md5()
    h.update(str(path.stat().st_size).encode())
    with open(path, "rb") as f:
        h.update(f.read(4 * 1024 * 1024))
    return h.hexdigest()


# 방금 업로드되어 아직 색인 전인 파일의 해시 (비동기 색인 지연 동안의 중복 방지)
_recent_hashes = set()
# 중복 확인 → 이름 정하기 → 옮기기를 한 번에 하나씩 (업로드가 여러 스레드에서 겹쳐도 덮어쓰지 않게)
_save_lock = threading.Lock()


def _hash_exists(hash_):
    if hash_ in _recent_hashes:
        return True
    with db.conn() as c:
        # 활성 사진만 중복으로 간주 — 휴지통(삭제 예정)에 있는 것은 재업로드 허용
        return c.execute(
            "SELECT 1 FROM media WHERE hash=? AND trashed_at IS NULL LIMIT 1", (hash_,)
        ).fetchone() is not None


def forget_hash(hash_):
    """영구삭제 시 메모리 중복 캐시에서 해시 제거 (재업로드 가능하도록)."""
    _recent_hashes.discard(hash_)


def _safe_subdir(subdir: str):
    """업로드가 지정한 상대 하위경로 정리 — 경로 탈출·숨김·특수문자 제거."""
    parts = []
    for part in Path(subdir.replace("\\", "/")).parts:
        if part in ("/", "~") or part.startswith("."):
            continue
        clean = "".join(ch for ch in part if ch not in '<>:"|?*' and ord(ch) >= 32)
        clean = clean.strip().rstrip(".")  # 끝의 점은 exFAT·Windows에서 만들 수 없다
        # 특수문자를 걷어낸 뒤 점만 남는 경우가 있다(예: '<..>' → '..').
        # 그대로 두면 상위로 거슬러 올라가 라이브러리 밖에 파일이 생긴다.
        if not clean or set(clean) == {"."}:
            continue
        parts.append(clean)
    return Path(*parts) if parts else None


def portable_name(name: str):
    """SD 카드(exFAT)와 Windows에서도 만들 수 있는 파일 이름.

    사진 원본은 카드를 빼서 PC 탐색기로 볼 수 있어야 한다 — 거기서 금지된
    문자(<>:"|?* 와 제어문자)는 '_'로, 끝의 점·공백은 뗀다.
    """
    name = Path(str(name).replace("\\", "/")).name  # 경로 조작 방지
    clean = "".join("_" if ch in '<>:"|?*' or ord(ch) < 32 else ch for ch in name)
    clean = clean.rstrip(" .")
    return clean or "file"


def _unique_path(d: Path, name: str):
    name = portable_name(name)
    p = d / name
    stem, suf = p.stem, p.suffix
    i = 1
    while p.exists():
        p = d / f"{stem}_{i}{suf}"
        i += 1
    return p


def _trigger_index():
    threading.Thread(target=indexer.build_index, daemon=True).start()


# ---------- 서버 정보 (QR 접속용) ----------

def _lan_ip():
    """같은 와이파이의 폰이 이 서버에 닿는 주소(바깥으로 나가는 길의 내 IP)."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"
    finally:
        s.close()


def _port():
    return int(os.environ.get("PORT", 8765))


@router.get("/api/server-info")
def server_info():
    ip = _lan_ip()
    port = _port()
    from . import embedder
    return {
        "ip": ip,
        "port": port,
        "upload_url": f"http://{ip}:{port}/upload",
        "webdav_url": f"http://{ip}:{port}/webdav",
        # 폰 임베딩 오프로드: 서버가 CLIP-ONNX일 때만 (SigLIP과 벡터 비호환).
        # 폰 브라우저가 transformers.js로 같은 모델을 돌려 벡터를 함께 올린다.
        "embed_offload": embedder.name() == "clip-onnx",
        "embed_model_tag": embedder.model_id(),
        "hf_model": "Xenova/clip-vit-base-patch32",
    }


# ---------- 폰 앱 연결: QR·핀 번호 (이슈 #5, 2027-01-01) ----------
# 공유기를 다시 켜 서버 IP가 바뀌면 폰 앱의 서버 주소만 다시 맞추면 된다. 서버 화면이 연결용 QR
# (http://IP:포트/connect?pin=…)과 6자리 핀을 띄운다. QR은 경로를 떼면 서버 주소라 예전 앱(1.3)으로
# 찍어도 연결된다. 핀 = 서버 IP 끝자리 3자리 + 무작위 3자리 — 폰은 자기 IP 앞 세 자리에 끝자리를 붙여
# 서버를 찾고, 무작위 3자리로 지금 화면에 뜬 그 서버가 맞는지 확인한다. 서버에 로그인이 없어 비밀번호가
# 아니라 '찾기'용이다. 화면에 떠 있는 동안 /api/pair/code를 다시 부르면 시간이 늘어난다.
PAIR_TTL = 600  # 초
_pair = {"pin": None, "until": 0.0}


def _pair_info(ip, port, pin):
    return {
        "pin": pin,
        "server_url": f"http://{ip}:{port}",
        "connect_url": f"http://{ip}:{port}/connect?pin={pin}",
        "expires_in": PAIR_TTL,
    }


@router.get("/api/pair/code")
def pair_code():
    ip, port = _lan_ip(), _port()
    now = time.time()
    last = ip.rsplit(".", 1)[-1]
    if not _pair["pin"] or now > _pair["until"] or not _pair["pin"].startswith(f"{int(last):03d}"):
        _pair["pin"] = f"{int(last):03d}{secrets.randbelow(1000):03d}"
    _pair["until"] = now + PAIR_TTL
    return _pair_info(ip, port, _pair["pin"])


@router.get("/api/pair/check")
def pair_check(pin: str = ""):
    pin = "".join(ch for ch in pin if ch.isdigit())
    if not (_pair["pin"] and time.time() <= _pair["until"] and secrets.compare_digest(pin, _pair["pin"])):
        raise HTTPException(403, "핀 번호가 맞지 않거나 시간이 지났어요. 서버 화면의 번호를 다시 확인해 주세요.")
    return {"ok": True, "server_url": f"http://{_lan_ip()}:{_port()}"}


_CONNECT_PAGE = """<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>PhotoNest 앱 연결</title>
<style>body{font-family:system-ui,sans-serif;background:#0f1117;color:#e8eaf0;margin:0;padding:28px 18px;
line-height:1.7}h1{font-size:20px}a{color:#7cc4ff}.box{background:#171a24;border:1px solid #262b3a;
border-radius:14px;padding:18px;max-width:520px}</style></head><body><div class="box">
<h1>📱 PhotoNest 업로더 앱 연결용 QR이에요</h1>
<p>이 QR은 <strong>PhotoNest 업로더 앱</strong>으로 찍어야 해요 —
앱의 <strong>설정 → 📷 QR 스캔</strong>(또는 🔢 핀 번호로 연결)을 써 주세요.</p>
<p>앱이 없다면 <a href="/download/app">여기서 앱(APK)을 받아</a> 설치하세요(안드로이드).</p>
</div></body></html>"""


@router.get("/connect")
def connect_page():
    return Response(_CONNECT_PAGE, media_type="text/html; charset=utf-8")


# ---------- 모바일 업로드 ----------

@router.post("/api/upload/check")
def upload_check(hashes: List[str] = Body(..., embed=True)):
    """폰이 보내기 전에 묻는다 — 해시(_hash_file과 같은 방식) 중 이미 있는 것만 돌려준다."""
    if len(hashes) > 500:
        raise HTTPException(status_code=413, detail="한 번에 500개까지 확인할 수 있습니다.")
    return {"exists": [h for h in hashes if _hash_exists(h)]}


# async로 바꾸지 말 것: 파일 저장·해시가 서버 전체를 멈춰, 큰 동영상을 받는 동안 다른 요청이 응답을 못 받는다.
@router.post("/api/upload")
def upload(
    files: List[UploadFile] = File(...),
    device: str = Form("phone"),
    meta: str = Form("{}"),  # {filename: lastModified(ms)} — EXIF 없는 파일 날짜 보존
    subdir: Optional[str] = Form(None),        # PC 폴더 업로드의 하위 폴더 구조 보존
    embedding: Optional[str] = Form(None),     # 폰이 계산한 CLIP 벡터 (JSON 배열)
    embed_model: Optional[str] = Form(None),   # 벡터를 만든 모델 태그
):
    try:
        meta_map = json.loads(meta)
    except Exception:
        meta_map = {}
    client_vec = _valid_client_vec(embedding, embed_model) if embedding else None
    device = "".join(ch for ch in device if ch.isalnum() or ch in "-_가-힣a-zA-Z") or "phone"
    dest_dir = _upload_root() / device
    if subdir:
        sd = _safe_subdir(subdir)
        # 정리를 거쳤더라도 최종 경로가 업로드 폴더 안인지 한 번 더 확인한다.
        # (정리 규칙이 나중에 바뀌어도 라이브러리 밖 쓰기는 막히도록)
        if sd and (dest_dir / sd).resolve().is_relative_to(_upload_root().resolve()):
            dest_dir = dest_dir / sd
    dest_dir.mkdir(parents=True, exist_ok=True)

    results = []
    saved_any = False
    for f in files:
        name = Path(f.filename or "file").name
        ext = Path(name).suffix.lower()
        if ext not in indexer.IMAGE_EXTS | indexer.VIDEO_EXTS:
            results.append({"name": name, "status": "unsupported"})
            continue
        tmp = dest_dir / f".uploading-{secrets.token_hex(4)}-{portable_name(name)}"
        try:
            with open(tmp, "wb") as out:  # 스트리밍 저장 — 대용량 동영상 대응
                shutil.copyfileobj(f.file, out, length=1024 * 1024)
            h = _hash_file(tmp)
            with _save_lock:
                duplicate = _hash_exists(h)
                if not duplicate:
                    dst = _unique_path(dest_dir, name)
                    tmp.rename(dst)
                    _recent_hashes.add(h)
            if duplicate:
                tmp.unlink()
                results.append({"name": name, "status": "duplicate"})
                continue
            if client_vec is not None:  # 폰이 만든 임베딩 — 색인 시 부착
                db.save_pending_embedding(h, embed_model, client_vec)
            lm = meta_map.get(f.filename)
            if lm:  # 파일 수정시각을 촬영 추정시각으로 보존
                try:
                    os.utime(dst, (lm / 1000, lm / 1000))
                except Exception:
                    pass
            saved_any = True
            results.append({"name": name, "status": "saved"})
        except Exception as e:  # noqa: BLE001
            if tmp.exists():
                tmp.unlink()
            results.append({"name": name, "status": "error", "detail": str(e)})

    if saved_any:
        _trigger_index()
    return {
        "ok": True,
        "saved": sum(1 for r in results if r["status"] == "saved"),
        "duplicate": sum(1 for r in results if r["status"] == "duplicate"),
        "results": results,
    }


# ---------- 최소 WebDAV (자동백업 앱용) ----------

def _dav_path(rest: str) -> Optional[Path]:
    rest = urllib.parse.unquote(rest or "").strip("/")
    root = _upload_root().resolve()
    # 저장·조회 모두 같은 규칙으로 이름을 바꿔야 앱이 올린 파일을 다시 찾는다
    parts = [portable_name(x) if x not in (".", "..") else x
             for x in rest.split("/") if x]
    p = root.joinpath(*parts).resolve()
    # 문자열 접두사 비교는 이름이 겹치는 형제 폴더를 통과시킨다
    # ('../MobileBackupEvil'이 'MobileBackup'으로 시작) — 경로 단위로 확인한다.
    if not p.is_relative_to(root):
        return None
    return p


def _http_date(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime(
        "%a, %d %b %Y %H:%M:%S GMT"
    )


def _propfind_entry(href: str, p: Path):
    is_dir = p.is_dir()
    return f"""<D:response>
<D:href>{escape(href)}</D:href>
<D:propstat><D:prop>
<D:displayname>{escape(p.name or UPLOAD_DIR_NAME)}</D:displayname>
<D:resourcetype>{"<D:collection/>" if is_dir else ""}</D:resourcetype>
{"" if is_dir else f"<D:getcontentlength>{p.stat().st_size}</D:getcontentlength>"}
<D:getlastmodified>{_http_date(p.stat().st_mtime)}</D:getlastmodified>
</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
</D:response>"""


DAV_HEADERS = {
    "DAV": "1, 2",
    "MS-Author-Via": "DAV",
    "Allow": "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, MKCOL",
}


@router.api_route("/webdav", methods=["OPTIONS", "PROPFIND", "GET", "HEAD"])
@router.api_route("/webdav/{rest:path}",
                  methods=["OPTIONS", "PROPFIND", "MKCOL", "PUT", "GET", "HEAD", "DELETE"])
async def webdav(request: Request, rest: str = ""):
    method = request.method
    p = _dav_path(rest)
    if p is None:
        return Response(status_code=403)

    if method == "OPTIONS":
        return Response(status_code=200, headers=DAV_HEADERS)

    if method == "PROPFIND":
        if not p.exists():
            return Response(status_code=404, headers=DAV_HEADERS)
        depth = request.headers.get("Depth", "1")
        base_href = "/webdav" + ("/" + rest.strip("/") if rest.strip("/") else "")
        entries = [_propfind_entry(base_href + ("/" if p.is_dir() else ""), p)]
        if depth != "0" and p.is_dir():
            for child in sorted(p.iterdir()):
                if child.name.startswith("."):
                    continue
                href = base_href.rstrip("/") + "/" + urllib.parse.quote(child.name)
                entries.append(_propfind_entry(href + ("/" if child.is_dir() else ""), child))
        xml = ('<?xml version="1.0" encoding="utf-8"?>\n'
               '<D:multistatus xmlns:D="DAV:">' + "".join(entries) + "</D:multistatus>")
        return Response(xml, status_code=207, media_type="application/xml",
                        headers=DAV_HEADERS)

    if method == "MKCOL":
        if p.exists():
            return Response(status_code=405, headers=DAV_HEADERS)
        p.mkdir(parents=True, exist_ok=True)
        return Response(status_code=201, headers=DAV_HEADERS)

    if method == "PUT":
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(f".uploading-{p.name}")
        with open(tmp, "wb") as out:
            async for chunk in request.stream():
                out.write(chunk)
        h = _hash_file(tmp)
        if _hash_exists(h) and not p.exists():
            tmp.unlink()  # 라이브러리에 이미 있는 사진 — 저장 생략, 앱에는 성공 응답
            return Response(status_code=201, headers=DAV_HEADERS)
        tmp.replace(p)
        _recent_hashes.add(h)
        if p.suffix.lower() in indexer.IMAGE_EXTS | indexer.VIDEO_EXTS:
            _trigger_index()
        return Response(status_code=201, headers=DAV_HEADERS)

    if method in ("GET", "HEAD"):
        if not p.is_file():
            return Response(status_code=404, headers=DAV_HEADERS)
        if method == "HEAD":
            return Response(status_code=200, headers={
                **DAV_HEADERS,
                "Content-Length": str(p.stat().st_size),
                "Last-Modified": _http_date(p.stat().st_mtime),
            })
        return FileResponse(p, headers=DAV_HEADERS)

    if method == "DELETE":
        if p.is_file():
            p.unlink()
            return Response(status_code=204, headers=DAV_HEADERS)
        return Response(status_code=404, headers=DAV_HEADERS)

    return Response(status_code=405, headers=DAV_HEADERS)
