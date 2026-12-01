#!/usr/bin/env bash
# "헤이 포토" 웨이크워드 모델 학습 — 맥(Apple silicon)에서 실행한다. 태블릿 아님.
#
#   bash scripts/train-wakeword.sh            # 학습 → data/wakeword/hey_photo.onnx (평가는 WAKEWORD_EVAL=1)
#
# 도구: LiveKit WakeWord (Apache-2.0). 학습 음성은 LiveKit Cloud TTS가 만든다(녹음 불필요).
# 준비(한 번만):
#   1) https://cloud.livekit.io 가입·프로젝트 생성 — 무료(Build) 플랜, 카드 불필요.
#      무료 크레딧은 월 $2.50. 한 문구 학습+평가가 그 안에 드는지는 실측 전이다
#      (대시보드에서 사용량 확인).
#   2) brew install livekit-cli && lk cloud auth
#   3) 이 스크립트가 작업 폴더에서 `lk app env -w`로 자격 증명을 받는다.
# 시간: 도구 문서는 M4 Pro 기준 음성 생성 약 22분 + 학습 약 37분이라 하지만, 2026-12 실측은
#   음성 생성 26시간(LiveKit TTS 시간 초과가 잦음) + 학습 4.5시간(Hugging Face에서 음성을 받아 가며 학습).
#   음성은 저장돼 다시 돌리면 학습만 한다. 첫 실행은 소음·잔향 자료 약 4GB를 받는다.
# 전원: 충전기를 꽂고 `caffeinate -dims bash scripts/train-wakeword.sh`로 돌린다 —
#   배터리로 잠들면 GPU 작업이 멈춘 채 깨어나지 않고, 학습은 중간부터 이어 할 수 없다.
#
# 작업 폴더(기본 ~/.cache/photonest-wakeword)는 저장소 밖이다 — 4GB 캐시가 git에 섞이지 않게.
set -euo pipefail

PHRASE="헤이 포토"
OUT_NAME="hey_photo.onnx"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${WAKEWORD_WORK:-$HOME/.cache/photonest-wakeword}"
# 소리 하나만 바꾼 비슷한 말 — 이것에는 반응하지 않도록 가르친다.
# 영어가 아니면 자동 생성이 없어서 직접 적어야 한다(도구 문서).
HARD_NEGATIVES=("헤이 포도" "헤이 보토" "헤이 토토" "에이 포토" "헤이 코코" "포토" "헤이")

need() { command -v "$1" >/dev/null 2>&1 || { echo "필요: $1 — $2" >&2; exit 1; }; }
need uv "https://docs.astral.sh/uv/"
need lk "brew install livekit-cli && lk cloud auth"

mkdir -p "$WORK"
cd "$WORK"

if [ -z "${LIVEKIT_API_KEY:-}" ]; then
  [ -f .env.local ] || lk app env -w
  set -a; . ./.env.local; set +a
fi
for v in LIVEKIT_URL LIVEKIT_API_KEY LIVEKIT_API_SECRET; do
  [ -n "${!v:-}" ] || { echo "$v 가 없음 — lk cloud auth 후 다시 실행" >&2; exit 1; }
done

command -v livekit-wakeword >/dev/null 2>&1 \
  || uv tool install --python 3.13 "livekit-wakeword[train]"

neg_args=()
for n in "${HARD_NEGATIVES[@]}"; do neg_args+=(--hard-negative "$n"); done

# 평가 세트(--eval)는 끈다(기본). 실제 평가는 태블릿 실측(/wakeword-poc.html)으로 한다.
# 도구는 평가를 안 해도 평가용 소음·음성 자료까지 전부 받는데, 그중 ESC-50·GTZAN은
# Hugging Face 로그인과 이용 동의가 필요해 setup이 401로 멈춘다(2026-11 livekit-wakeword).
# 그래서 평가를 끌 때는 학습에 쓰는 자료 4개만 쓰도록 bench의 `sources` 설정을 넘긴다
# (CLI 옵션이 없어 도구의 python으로 generate를 감싼다).
#   평가까지 하려면: 두 자료에 HF에서 동의 → HF_TOKEN=... WAKEWORD_EVAL=1 bash scripts/train-wakeword.sh
TRAIN_SOURCES='["musan_noise","dns_noise","mit_rir","librispeech"]'
if [ "${WAKEWORD_EVAL:-0}" = 1 ]; then
  livekit-wakeword setup --wakeword "$PHRASE" --language ko --eval "${neg_args[@]}"
else
  TOOL_PY="$(uv tool dir)/livekit-wakeword/bin/python"
  TRAIN_SOURCES="$TRAIN_SOURCES" "$TOOL_PY" - setup --wakeword "$PHRASE" --language ko "${neg_args[@]}" <<'PY'
import os, sys
import livekit_wakeword_bench as bench
from livekit.wakeword._cli import main

_generate = bench.generate
def generate(*a, **knobs):
    knobs.setdefault("sources", os.environ["TRAIN_SOURCES"])  # YAML로 읽히는 JSON 목록
    return _generate(*a, **knobs)
bench.generate = generate  # pipeline이 호출 시점에 `from livekit_wakeword_bench import generate`
sys.argv[0] = "livekit-wakeword"
sys.exit(main())
PY
fi
livekit-wakeword train --wakeword "$PHRASE" --type standard --out "$WORK/out"
model="$(ls -t "$WORK"/out/*.onnx 2>/dev/null | head -1 || true)"
if [ -n "$model" ] && [ "${WAKEWORD_EVAL:-0}" = 1 ]; then
  livekit-wakeword eval --wakeword "$PHRASE" --model "$model" | tee eval.txt
fi

[ -n "$model" ] || { echo "학습 결과 .onnx를 못 찾음 ($WORK)" >&2; exit 1; }
mkdir -p "$ROOT/data/wakeword"
cp "$model" "$ROOT/data/wakeword/$OUT_NAME"
echo
echo "완료: $ROOT/data/wakeword/$OUT_NAME"
echo "태블릿으로 복사: scp -P 8022 \"$ROOT/data/wakeword/$OUT_NAME\" <태블릿IP>:~/photonestai/potonestai/data/wakeword/"
