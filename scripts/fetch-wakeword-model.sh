#!/usr/bin/env bash
# 웨이크워드 비교용 기성 모델(hey_jarvis, 영어) 내려받기 — PoC 측정 페이지 동작 확인용.
#
#   bash scripts/fetch-wakeword-model.sh
#
# "헤이 포토" 모델이 나오기 전에도 태블릿에서 CPU 점유·마이크 공존·화면 멈칫을
# 먼저 잴 수 있다(모델 구조가 같아 비용이 같다). 받은 뒤 브라우저에서
# http://localhost:8765/wakeword-poc.html 을 연다.
set -euo pipefail

VERSION="v2.1.3"   # frontend/vendor/livekit-wakeword 와 같은 릴리스
NAME="hey_jarvis.onnx"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/data/wakeword"

mkdir -p "$DEST"
if [ -s "$DEST/$NAME" ]; then
  echo "이미 있음: $DEST/$NAME"
  exit 0
fi
curl -fL --retry 3 -o "$DEST/$NAME.part" \
  "https://github.com/livekit/livekit-wakeword/releases/download/$VERSION/$NAME"
mv "$DEST/$NAME.part" "$DEST/$NAME"
echo "받음: $DEST/$NAME ($(du -h "$DEST/$NAME" | cut -f1))"
