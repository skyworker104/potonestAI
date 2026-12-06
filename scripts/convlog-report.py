#!/usr/bin/env python3
"""대화 기록 보고서 (이슈 #7) — 기록을 개선 과제 목록(마크다운)으로.

  python3 scripts/convlog-report.py --url http://localhost:8765 --days 7     # 서버에서 바로
  python3 scripts/convlog-report.py --file convlog.jsonl                     # 내보낸 파일로

출력을 그대로 GitHub 이슈 댓글에 붙여 개선 과제로 쓴다. 표준 라이브러리만 쓴다(태블릿 Termux에서도 실행).
"""
import argparse
import collections
import json
import statistics
import sys
import urllib.request

FLAG_KO = {"zero": "못 찾음", "relaxed": "조건 완화", "low_conf": "확신 낮음", "unsupported": "지원 안 함",
           "slow": "느림(5초+)", "rephrase": "다시 물음", "feedback": "교정", "many": "너무 많음(1,000+)"}
CH_KO = {"text": "글자", "voice": "음성", "live": "Live", "phone": "폰"}


def load(args):
    if args.file:
        text = open(args.file, encoding="utf-8").read()
    else:
        with urllib.request.urlopen(f"{args.url.rstrip('/')}/api/convlog/export?days={args.days}", timeout=30) as r:
            text = r.read().decode()
    rows = [json.loads(line) for line in text.splitlines() if line.strip()]
    return [r for r in rows if r.get("kind") == "turn"], [r for r in rows if r.get("kind") == "live"]


def report(turns, lives, days):
    out = [f"### 대화 기록 보고서 — 최근 {days}일", ""]
    if not turns and not lives:
        return "\n".join(out + ["기록이 없어요."])
    ch = collections.Counter(CH_KO.get(t.get("channel"), t.get("channel")) for t in turns)
    it = collections.Counter(t.get("intent") or "-" for t in turns)
    ms = [t["ms"] for t in turns if t.get("ms") is not None]
    flagged = [t for t in turns if t.get("flags")]
    out += [f"- 대화 **{len(turns)}**건 ({', '.join(f'{k} {v}' for k, v in ch.most_common())}) · "
            f"의도 {', '.join(f'{k} {v}' for k, v in it.most_common())}",
            f"- 처리 시간 중앙값 {statistics.median(ms) / 1000:.1f}초" if ms else "- 처리 시간 —",
            f"- 개선 후보 **{len(flagged)}**건 ({len(flagged) * 100 // max(1, len(turns))}%)", ""]
    fc = collections.Counter(f for t in turns for f in t.get("flags") or [])
    if fc:
        out += ["| 표시 | 건수 | 자주 나온 말 |", "|---|---|---|"]
        for f, k in fc.most_common():
            msgs = collections.Counter(t["message"] for t in turns if f in (t.get("flags") or []))
            ex = " / ".join(f"\"{m}\"" + (f" ×{c}" if c > 1 else "") for m, c in msgs.most_common(3))
            out.append(f"| {FLAG_KO.get(f, f)} | {k} | {ex} |")
        out.append("")
    marked = [t for t in turns if t.get("mark") in ("bad", "case")]
    if marked:
        out += ["**사람이 표시한 것(👎·📌)**", ""]
        for t in marked[-15:]:
            note = f" — 메모: {t['mark_note']}" if t.get("mark_note") else ""
            out.append(f"- {'📌' if t['mark'] == 'case' else '👎'} \"{t['message']}\" → "
                       f"\"{(t.get('reply') or '')[:60]}\"{note}")
        out.append("")
    if lives:
        ends = collections.Counter(s.get("end_reason") or "-" for s in lives)
        meds = [s["first_audio_median"] for s in lives if s.get("first_audio_median")]
        out += [f"**Gemini Live** 대화 {len(lives)}번 · 도구 {sum(s.get('tool_count') or 0 for s in lives)}회 · "
                f"종료 {', '.join(f'{k} {v}' for k, v in ends.most_common())}"
                + (f" · 첫 음성 중앙값 {statistics.median(meds) / 1000:.1f}초" if meds else ""), ""]
    return "\n".join(out)


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--url", default="http://localhost:8765")
    ap.add_argument("--file")
    ap.add_argument("--days", type=int, default=7)
    args = ap.parse_args()
    turns, lives = load(args)
    sys.stdout.write(report(turns, lives, args.days) + "\n")


if __name__ == "__main__":
    main()
