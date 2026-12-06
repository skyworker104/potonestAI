import sys
from pathlib import Path

# 저장소 루트를 import 경로에 추가 (backend 패키지 임포트용)
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest  # noqa: E402


@pytest.fixture(autouse=True)
def _no_command_llm(monkeypatch):
    """음성 명령 분류(commands.route)가 테스트 중 실제 AI 엔진을 부르지 않게 한다.

    '앨범'이 들어간 대화 테스트가 분류기를 거쳐 맥의 LM Studio 등에 닿으면 느리고
    결과가 흔들린다. 분류기를 시험하는 테스트는 commands._complete를 직접 바꾼다.
    """
    from backend import commands
    monkeypatch.setattr(commands, "_complete", lambda msgs: (None, None))


@pytest.fixture(autouse=True)
def _convlog_tmp(tmp_path, monkeypatch):
    """대화 기록(이슈 #7)이 시험 대화를 실제 data/convlog에 쌓지 않게 임시 파일로."""
    from backend import convlog
    monkeypatch.setattr(convlog, "DB_FILE", tmp_path / "convlog.db")
    monkeypatch.setattr(convlog, "_prev", {})
