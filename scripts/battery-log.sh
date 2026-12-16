#!/data/data/com.termux/files/usr/bin/bash
# 태블릿 배터리 기록 — 5분마다 data/dashboard/battery-log.jsonl에 한 줄 (Termux에서, Termux:API 필요).
#
# 왜: 대시보드를 켜 두어도 화면이 하루를 못 버팀(2026-12-12). 충전기를 꽂은 채 "충전 안 함·−300mA"로
# 배터리가 줄고 있었다 → 절전 모드가 화면 켜짐 유지를 거절하는지 확인하려면, 화면이 꺼져 브라우저 기록이
# 끊긴 동안의 배터리 변화도 있어야 한다. restart.sh가 tmux 세션 pn-battery로 띄운다('photonest'로 시작하는 이름은 서버 세션과 혼동된다).
#   한 줄: {"saved_at": "2026-12-12 21:15:00", "level": 76, "plugged": "PLUGGED_AC",
#           "status": "NOT_CHARGING", "current_ma": -300, "temp": 27.1}
set -u
PROJ=$(cd "$(dirname "$0")/.." && pwd)
OUT="$PROJ/data/dashboard/battery-log.jsonl"
KEEP=5000          # 5분 간격 약 17일
mkdir -p "$(dirname "$OUT")"

if ! command -v termux-battery-status >/dev/null 2>&1; then
  echo "termux-battery-status가 없습니다 — pkg install termux-api (그리고 Termux:API 앱)"
  exit 1
fi

while true; do
  timeout 20 termux-battery-status 2>/dev/null | python3 -c '
import json, sys, time
try:
    d = json.load(sys.stdin)
except ValueError:
    sys.exit(0)
cur = d.get("current")
row = {"saved_at": time.strftime("%Y-%m-%d %H:%M:%S"), "level": d.get("percentage"),
       "plugged": d.get("plugged"), "status": d.get("status"),
       "current_ma": round(cur / 1000) if isinstance(cur, (int, float)) else None,
       "temp": d.get("temperature")}
print(json.dumps(row, ensure_ascii=False))
' >> "$OUT"
  # 오래된 줄 정리
  if [ "$(wc -l < "$OUT")" -gt "$((KEEP + 200))" ]; then
    tail -n "$KEEP" "$OUT" > "$OUT.tmp" && mv "$OUT.tmp" "$OUT"
  fi
  sleep 300
done
