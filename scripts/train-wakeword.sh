#!/usr/bin/env bash
# "헤이 포토" 웨이크워드 모델 학습 — 맥(Apple silicon)에서 실행한다. 태블릿 아님.
#
#   bash scripts/train-wakeword.sh            # 학습 + 평가 → data/wakeword/hey_photo.onnx
#
# 도구: LiveKit WakeWord (Apache-2.0). 학습 음성은 LiveKit Cloud TTS가 만든다(녹음 불필요).
# 준비(한 번만):
#   1) https://cloud.livekit.io 가입·프로젝트 생성 — 무료(Build) 플랜, 카드 불필요.
#      무료 크레딧은 월 $2.50. 한 문구 학습+평가가 그 안에 드는지는 실측 전이다
#      (대시보드에서 사용량 확인).
#   2) brew install livekit-cli && lk cloud auth
#   3) 이 스크립트가 작업 폴더에서 `lk app env -w`로 자격 증명을 받는다.
# 시간: M4 Pro 기준 음성 생성 약 22분 + 학습 약 37분. 첫 실행은 소음·잔향 자료 약 4GB를 받는다.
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

livekit-wakeword setup --wakeword "$PHRASE" --language ko --eval "${neg_args[@]}"
livekit-wakeword train --wakeword "$PHRASE" --type standard
livekit-wakeword eval --wakeword "$PHRASE" | tee eval.txt

# 결과 파일은 문구 이름으로 나온다(예: 헤이_포토.onnx) — 가장 최근 것을 고른다
model="$(ls -t ./*.onnx 2>/dev/null | head -1 || true)"
[ -n "$model" ] || { echo "학습 결과 .onnx를 못 찾음 ($WORK)" >&2; exit 1; }
mkdir -p "$ROOT/data/wakeword"
cp "$model" "$ROOT/data/wakeword/$OUT_NAME"
echo
echo "완료: $ROOT/data/wakeword/$OUT_NAME  (평가: $WORK/eval.txt)"
echo "태블릿으로 복사: scp -P 8022 \"$ROOT/data/wakeword/$OUT_NAME\" <태블릿IP>:~/photonestai/potonestai/data/wakeword/"
