#!/data/data/com.termux/files/usr/bin/bash
# 서버 감시 — 1분마다 살아 있는지만 확인하고, 3번 연속 응답이 없을 때만 restart.sh로 다시 켠다(Termux에서).
#
# 사용자 요청(2026-12-17): "주기적으로 서비스가 종료됐는지만 체크하고 실행하도록 해줘". 소리를 내지 않는다 —
# Termux:API를 부르지 않는다(5분마다 termux-battery-status를 부르던 배터리 기록은 그때마다 소리가 나서 없앰).
# restart.sh가 tmux 세션 pn-watchdog로 띄운다('photonest'로 시작하는 이름은 서버 세션과 혼동되어 쓰지 않는다).
# 기록: data/dashboard/watchdog.log — 다시 켤 때만 한 줄(예: "2026-12-17 23:40:00 응답 없음 3회 → 재시작")
set -u
PROJ=$(cd "$(dirname "$0")/.." && pwd)
LOG="$PROJ/data/dashboard/watchdog.log"
PORT="${PORT:-8765}"
CHECK_EVERY=60       # 초
FAILS_TO_RESTART=3   # 색인·모델 로딩으로 잠깐 느린 것과 구분 — 3분 연속 무응답일 때만
GRACE=300            # 다시 켠 뒤 이만큼은 확인하지 않는다(뜨는 중)
mkdir -p "$(dirname "$LOG")"

log() {
  echo "$(date '+%F %T') $*" >> "$LOG"
  if [ "$(wc -l < "$LOG")" -gt 600 ]; then tail -n 500 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"; fi
}

log "감시 시작 (${CHECK_EVERY}초마다, ${FAILS_TO_RESTART}번 연속 무응답이면 재시작)"
fails=0
while true; do
  code=$(curl -s -m 15 -o /dev/null -w "%{http_code}" "http://localhost:$PORT/api/status" 2>/dev/null)
  if [ "$code" = "200" ]; then
    fails=0
  else
    fails=$((fails + 1))
    if [ "$fails" -ge "$FAILS_TO_RESTART" ]; then
      log "응답 없음 ${fails}회(마지막 코드 ${code:-없음}) → 재시작"
      bash "$PROJ/scripts/restart.sh" >> "$LOG" 2>&1
      log "재시작 끝(종료 코드 $?)"
      fails=0
      sleep "$GRACE"
      continue
    fi
  fi
  sleep "$CHECK_EVERY"
done
