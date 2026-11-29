"""웨이크워드 PoC — 모델 파일 제공과 측정 결과 저장.

모델(.onnx, 약 7MB)은 저장소에 넣지 않고 data/wakeword/에 둔다.
  - 비교용 기성 모델: scripts/fetch-wakeword-model.sh (hey_jarvis)
  - "헤이 포토": scripts/train-wakeword.sh 로 학습한 결과물을 복사
측정 페이지(/wakeword-poc.html)가 결과를 POST하면 poc-results.jsonl에 한 줄씩 쌓는다.
태블릿에서 잰 값을 SSH로 바로 읽기 위해서다.
"""
import json
import re
import time

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel

from . import db

router = APIRouter()

WAKEWORD_DIR = db.DATA_DIR / "wakeword"
RESULTS_FILE = WAKEWORD_DIR / "poc-results.jsonl"
RECORDINGS_DIR = WAKEWORD_DIR / "recordings"
MAX_RECORDING = 5 * 1024 * 1024  # 3초 48kHz 16bit 모노는 약 290KB
# 파일 이름은 학습 도구가 문구로 만든다(예: 헤이_포토.onnx) — 한글 허용, 경로 문자는 불허
_NAME = re.compile(r"^[\w가-힣.-]+\.onnx$")


def _model_path(name):
    if not _NAME.match(name) or name.startswith("."):
        raise HTTPException(400, "잘못된 모델 이름")
    p = WAKEWORD_DIR / name
    if not p.is_file():
        raise HTTPException(404, "모델 없음")
    return p


@router.get("/api/wakeword/models")
def list_models():
    if not WAKEWORD_DIR.is_dir():
        return {"models": []}
    models = sorted(
        ({"name": p.name, "bytes": p.stat().st_size} for p in WAKEWORD_DIR.glob("*.onnx")),
        key=lambda m: m["name"],
    )
    return {"models": models}


@router.get("/api/wakeword/models/{name}")
def get_model(name: str):
    return FileResponse(_model_path(name), media_type="application/octet-stream")


class PocResult(BaseModel):
    result: dict


@router.post("/api/wakeword/poc-result")
def save_result(body: PocResult):
    WAKEWORD_DIR.mkdir(parents=True, exist_ok=True)
    row = {"saved_at": time.strftime("%Y-%m-%d %H:%M:%S"), **body.result}
    with RESULTS_FILE.open("a", encoding="utf-8") as f:
        f.write(json.dumps(row, ensure_ascii=False) + "\n")
    return {"ok": True}


@router.get("/api/wakeword/poc-results")
def list_results():
    if not RESULTS_FILE.is_file():
        return {"results": []}
    rows = []
    for line in RESULTS_FILE.read_text(encoding="utf-8").splitlines():
        try:
            rows.append(json.loads(line))
        except ValueError:
            continue
    return {"results": rows}


@router.post("/api/wakeword/recording")
async def save_recording(request: Request, proc: str = "on", rate: int = 0, peak: str = ""):
    """진단 녹음 — 모델이 받은 소리 그대로(WAV). 맥에서 같은 모델에 다시 넣어
    발음 문제인지 태블릿 소리 경로 문제인지 가른다."""
    body = await request.body()
    if not body.startswith(b"RIFF") or len(body) > MAX_RECORDING:
        raise HTTPException(400, "WAV가 아니거나 너무 큼")
    RECORDINGS_DIR.mkdir(parents=True, exist_ok=True)
    tag = "proc" if proc == "on" else "raw"
    safe_peak = re.sub(r"[^0-9.]", "", peak)[:6] or "na"
    name = f"{time.strftime('%Y%m%d-%H%M%S')}_{tag}_{rate}hz_peak{safe_peak}.wav"
    (RECORDINGS_DIR / name).write_bytes(body)
    return {"ok": True, "name": name}
