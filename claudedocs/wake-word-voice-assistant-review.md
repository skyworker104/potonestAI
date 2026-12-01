# 웨이크워드 기반 음성 대화 — 기술 검토

> **목표**: 슬라이드쇼 등으로 대기 중인 태블릿을 웨이크워드로 깨워("네, 말씀하세요"),
> 대화로 현재 지원되는 음성 명령(검색·슬라이드쇼·앨범 등)을 조작한다.
> 대화 엔진은 서비스가 발전하는 대로 **바꿔 끼울 수 있게** 한다.
>
> 작성일: 2026-11-29 · 상태: **검토 완료·방향 확정, 구현 전** (PoC로 확인할 항목은 §8)
> 가격·모델명은 작성일 기준 공식 페이지 확인값이며 자주 바뀐다.

---

## 1. 확정된 요구사항

| 항목 | 결정 |
|---|---|
| 용도 | 개인·가정용 |
| 화면 기기 | 서버 태블릿 자신 (Galaxy Tab A8, Termux 서버 + 크롬). 네이티브 앱으로 감싸는 것도 허용 |
| 웨이크워드 | 기본값 **"헤이 자비스"**(기성 영어 모델 hey_jarvis, 2026-11-29 변경). "헤이 포토"는 학습 스크립트만 두고 보류. 사용자 변경은 추후(유료 기능 후보) |
| 소음 환경 | 슬라이드쇼 음악·동영상 소리가 나는 중에도 깨울 수 있어야 함 |
| 상태 표시 | "지금 듣는 중인지 / 웨이크워드로 불러야 하는지"를 화면 테두리 등으로 명확히 |
| 클라우드 | 깨어난 뒤의 음성은 외부 전송 허용. 우선 **무료 등급 범위**에서만 사용 |

## 2. 현재 코드 기준점

- 모든 발화는 `frontend/voice.js`의 `handleUtterance(text, from)` 하나로 들어온다.
  `tryUICommand()`(정규식 화면 조작) → 실패 시 `sendToAI()`(`/api/chat` 검색).
  폰 리모콘(`backend/remote.py`)도 같은 경로를 쓴다.
- 화면 조작 명령은 브라우저 안에만 있다 → 대화 엔진도 브라우저(또는 웹뷰) 쪽에 붙인다.
- 현재 "계속 듣기"는 Web Speech API를 2.5초마다 재시작하는 방식(`startKeepAlive`)이라
  상시 대기용으로 부적합하다(대기 중에도 음성이 클라우드로 나가고, 세션이 계속 끊김).

## 3. 구조 — 3계층

```
┌ 1. 웨이크워드 (기기 내, 상시) ┐   ┌ 2. 대화 엔진 (교체형, 깨어 있을 때만) ┐   ┌ 3. 명령 계층 (PhotoNest 고유) ┐
│ 마이크 → ONNX 모델(WASM)      │ → │ 어댑터: start/onToolCall/sendResult/stop │ → │ execute(utterance)             │
│ 감지 시 "네, 말씀하세요"       │   │ WebSpeech | Gemini Live | OpenAI Realtime │   │  = handleUtterance → 결과 문구 │
└───────────────────────────────┘   └──────────────────────────────────────────┘   └────────────────────────────────┘
        ▲                                        │ 무음 N초 / "그만" / 오류
        └────────────── 대기 복귀 ───────────────┘
```

**상태 기계**: `대기(standby)` → `깨어남·듣는 중(listening)` → `처리 중(thinking)` →
`말하는 중(speaking)` → (후속 발화 대기 N초) → `대기`. UI 표시(§6)는 이 상태를 그대로 따른다.

**명령 계층의 원칙**
- 1단계에서는 엔진에 도구 **하나**(`execute(utterance)`)만 준다. 엔진은 사용자의 말을
  지원되는 명령 문장으로 정리해 넘기고, PhotoNest가 돌려준 응답 문구를 읽는다.
  고유명사 보정·검색 스킬·"아니 ~" 교정 등 기존 검색 로직이 그대로 유지된다.
- 원 발화 전사도 함께 넘긴다(엔진의 재해석으로 "씨메르" 같은 고유명사가 바뀌는 것 방지).
- 이후 `tryUICommand`의 정규식 명령을 **명령 레지스트리**(이름·설명·파라미터·핸들러)로
  뽑아, 도구 스키마와 도움말을 여기서 생성한다.

## 4. 웨이크워드 엔진 검토

| 후보 | 판단 | 근거 |
|---|---|---|
| Picovoice Porcupine | **제외** | 한국어·커스텀 단어 지원은 좋으나 무료 플랜이 2026-06-30 종료, 비상업 플랜 계획 없음. 유효한 키 없이는 SDK가 동작하지 않음 |
| **LiveKit WakeWord (v2.1.3)** | **채택** | Apache-2.0. 2026-11 기준 openWakeWord 기반이 아니라 자체 사전학습 인코더를 쓰며, 같은 벤치마크(0.5회/시간 오탐 기준)에서 감지율 89% vs openWakeWord 46%로 보고(자사 벤치마크라 유리할 수 있음). 브라우저 JS 클라이언트(`@livekit/wakeword`, onnxruntime-web)가 있고 모델 약 7MB, 80ms 처리에 약 1ms. 학습 음성은 LiveKit Cloud TTS로 생성 — 무료 Build 플랜(카드 불필요, 월 $2.50 크레딧)이 필요. `--language ko` 지원, 비영어는 비슷한 말(hard negative)을 직접 적어야 함 |
| openWakeWord 직접 학습 | 대안 | 오픈소스, 로컬 TTS(Piper 등)로 학습 가능해 클라우드 계정 불필요. 한국어 적용 논문 사례("하나") 있음. 감지율은 위보다 낮게 보고됨 |
| sherpa-onnx KWS | 보류 | WASM·안드로이드 지원은 되나 한국어 키워드 스포팅 모델을 찾지 못함 |

**기본 웨이크워드 추천 기준**: 3~4음절 이상, 파열음·된소리 등 뚜렷한 자음, 일상 대화·
슬라이드쇼 배경음에 잘 안 나오는 조합. 처음엔 "헤이 포토"로 정했으나(2026-11-29),
**같은 날 "헤이 자비스"(LiveKit 기성 모델 hey_jarvis)로 변경** — 학습·클라우드 계정 없이 바로
쓸 수 있어서다. 영어 음성으로 학습된 모델이라 한국어 발음 "헤이 자비스"의 감지율은 태블릿
실측으로 확인한다(미검증). 부족하면 `scripts/train-wakeword.sh`로 "헤이 포토"를 학습한다.
주의: "Jarvis"는 마블 캐릭터 이름이라 개인·가정용은 문제없지만, 유료 배포 시에는 다른 문구가 필요하다.

**사용자 지정 웨이크워드(추후)**: 단어마다 모델 학습이 필요하다(GPU로 수십 분~수 시간).
기기 내 즉석 생성은 불가 → 서버 측 학습 파이프라인이 있어야 하므로 유료 기능으로 두는
방향과 맞는다.

## 5. 대화 엔진 검토

| 엔진 | 방식 | 비용(작성일 기준) | 비고 |
|---|---|---|---|
| A. Web Speech (현행) | STT → 명령 → TTS | 무료 | 코드 재사용. 의도 파악은 현재 수준. 1단계 검증용 |
| **B. Gemini 3.8 Live** | 음성↔음성, 함수 호출 | 무료 등급 있음. 유료 시 입력 $0.005/분, 출력 $0.018/분 | 브라우저에서 WebSocket 직결, 단기 토큰 권장. 70개 언어 지원이라 하나 한국어 품질은 PoC로 확인 |
| C. OpenAI gpt-realtime-2.1(-mini) | 음성↔음성, 함수 호출 | 오디오 1M 토큰당 입력 $32 / 출력 $64 (mini $10 / $20) | WebRTC·WebSocket. 대화 중에도 도구 결과를 기다리는 비동기 함수 호출 지원. B보다 비쌈 |

- B·C 모두 "도구 호출" 모델이라 같은 어댑터 인터페이스로 묶인다.
- API 키는 서버에만 두고, 서버가 단기 토큰을 발급하는 엔드포인트를 둔다.
- 과금·전송은 깨어 있는 동안만 발생한다(무음 타임아웃으로 세션 종료).
- 사진은 계속 로컬에만 있고, **깨어난 뒤의 음성만** 외부로 나간다.

## 6. 상태 표시 UI

참고한 동향
- **Siri(iOS 18~)**: 화면 가장자리를 감싸는 빛. 목소리 크기에 반응하고, 표시 중에도
  화면 내용을 계속 쓸 수 있다.
- **Claude in Chrome**: 에이전트가 제어 중일 때 화면 전체 테두리에 주황색 맥동 효과.
  단, 상시 애니메이션이 고주사율 화면에서 GPU를 과하게 쓴다는 보고와 "끄거나 약하게"
  요청이 있다 → 저사양 태블릿에서는 반드시 피해야 할 함정.

설계안

| 상태 | 화면 | 소리 |
|---|---|---|
| 대기 | 테두리 없음. 구석에 작은 마이크 아이콘과 "「헤이 자비스」라고 불러 주세요" (슬라이드쇼 중에는 흐리게) | 없음 |
| 듣는 중 | 화면 전체 테두리 빛(파랑 계열), 음성 크기에 반응 | 짧은 알림음 + "네, 말씀하세요" |
| 처리 중 | 테두리 빛이 한 방향으로 흐름 | 없음 |
| 말하는 중 | 다른 색(초록 계열) 맥동 + 하단 자막 | 응답 음성 |
| 대기 복귀 | 테두리가 사라짐 | 짧은 종료음 |

구현 주의
- 슬라이드쇼·라이트박스보다 위 레이어의 고정 오버레이, 터치는 통과(`pointer-events: none`).
- `opacity`/`transform`만 애니메이션, 대기 상태에서는 애니메이션 정지,
  `prefers-reduced-motion` 존중.
- 멀리서도 알 수 있게 색과 소리를 함께 쓴다(색만으로 구분하지 않음).

## 7. 실행 환경 제약과 네이티브 감싸기

- 마이크는 HTTPS 또는 `localhost`에서만 열린다 → 태블릿은 자기 서버를 `localhost`로 연다.
- 안드로이드 크롬은 **화면이 꺼지면 약 1분 안에 마이크가 끊긴다.** 크롬만으로는
  "화면 켜진 상태(슬라이드쇼·액자 모드)"에서만 상시 대기가 된다(Wake Lock 사용).
- 화면이 꺼진 상태에서도 깨우려면 네이티브 셸이 필요하다: 웹뷰로 현재 UI를 감싸고,
  마이크 유형 포그라운드 서비스(`FOREGROUND_SERVICE_MICROPHONE`)에서 웨이크워드를 돌린다.
- 웨이크워드 마이크 스트림과 Web Speech 인식이 동시에 안 될 수 있다 → 전환 시 한쪽 정지.
- TTS·동영상 소리에 스스로 깨는 것을 막기 위해 에코 캔슬을 켜고, 말하는 동안은 감지를 멈춘다.

## 8. 단계 계획

1. **웨이크워드 PoC** — "헤이 자비스"(hey_jarvis)로 태블릿 크롬에서 인식률·오탐률·CPU
   점유를 실측(조용할 때 / 슬라이드쇼 음악 중). → 진행 상황은 §9.
2. **상태 기계 + 테두리 UI + A 엔진** — 깨우기 → 응답 → 명령 → 대기 복귀를 무료 경로로 완성.
3. **엔진 어댑터 + Gemini Live(무료 등급)** — 단기 토큰 엔드포인트, `execute` 도구 연결.
   한국어 품질 확인. 무료 한도를 넘으면 A 엔진으로 자동 전환.
4. **명령 레지스트리·되묻기** — 구조화 도구, "어느 앨범이요?" 같은 다중 턴.
5. **네이티브 셸** — 화면 꺼짐 상태 대기가 필요해지면.
6. **사용자 지정 웨이크워드** — 서버 측 학습 파이프라인(유료 기능 후보).

**PoC로 확인할 것**
- 한국어 발음 "헤이 자비스"의 실제 인식률과 시간당 오탐 횟수 (영어 모델의 한계)
- Tab A8에서 상시 추론의 CPU·발열·배터리
- 크롬에서 웨이크워드 스트림과 Web Speech의 마이크 공존 여부
- Gemini Live의 한국어 품질과 무료 등급 한도

## 9. 1단계 PoC — 측정 도구 (2026-11-29)

| 파일 | 역할 |
|---|---|
| `frontend/wakeword-poc.html`, `wakeword-poc.js` | 측정 페이지(`/wakeword-poc.html`). 실시간 점수, 감지율("말했어요 +1"), 시간당 감지(오탐), 추론 시간·CPU 추정, 50ms+ 멈칫 횟수, 배경음 재생, Web Speech 공존 테스트, 감지 시 테두리 빛 시안 |
| `backend/wakeword.py` | `/api/wakeword/models`(data/wakeword/*.onnx 제공), `/api/wakeword/poc-result(s)`(결과를 data/wakeword/poc-results.jsonl에 저장 — SSH로 확인) |
| `frontend/vendor/livekit-wakeword/` | JS 클라이언트 원본 dist(약 50KB). onnxruntime-web 1.31.1은 CDN(jsdelivr) |
| `scripts/fetch-wakeword-model.sh` | 비교용 기성 모델 hey_jarvis 내려받기 — "헤이 포토" 전에도 CPU·공존을 잴 수 있음 |
| `scripts/train-wakeword.sh` | 맥에서 "헤이 포토" 학습·평가 → data/wakeword/hey_photo.onnx |

맥 크롬에서 확인한 것: 모델 로드 0.7초. 합성 음성 "hey jarvis" 10개 목소리의 점수
0.16~0.96(6/10이 0.5 이상), 무관한 문장 0.001 — 측정 경로가 제대로 동작함을 확인.
마이크 실측은 아직. "헤이 포토" 학습은 보류(기본값을 "헤이 자비스"로 바꿔 LiveKit Cloud 가입 불필요).

## 출처

- Picovoice 무료 플랜 종료: https://community.home-assistant.io/t/fyi-picovoice-confirmed-free-tier-accesskeys-will-stop-working-after-june-30-2026/1012744
- LiveKit WakeWord: https://github.com/livekit/livekit-wakeword (README·TRAINING.md·client/js), 가격 https://livekit.com/pricing
- openWakeWord 한국어 적용 논문: https://arxiv.org/abs/2501.12194
- openWakeWord 브라우저 포트: https://deepcorelabs.com/open-wake-word-on-the-web
- sherpa-onnx: https://github.com/k2-fsa/sherpa-onnx
- Gemini API 가격·Live API: https://ai.google.dev/gemini-api/docs/pricing , https://ai.google.dev/gemini-api/docs/live-api
- OpenAI API 가격: https://developers.openai.com/api/docs/pricing
- OpenAI gpt-realtime 소개: https://openai.com/index/introducing-gpt-realtime/
- Siri 테두리 빛: https://techcrunch.com/2024/06/10/apple-gives-siri-a-makeover/
- Claude in Chrome 테두리 효과 GPU 보고: https://claudeissues.com/issue/52826-bug-claude-in-chrome-agent-glow-border-pegs-gpu-at-150-on-120hz-displays
- 안드로이드 크롬 화면 꺼짐 시 마이크 중단: https://lists.w3.org/Archives/Public/public-webrtc-logs/2020Mar/0129.html
- 안드로이드 마이크 포그라운드 서비스: https://docs.agora.io/en/help/quality-issues/android_background

### 태블릿 실측과 진단 (2026-11-29) — hey_jarvis는 한국어 발음을 못 잡는다

| 항목 | 결과 |
|---|---|
| CPU | 추론 1회 약 10ms / 80ms → 코어 1개의 약 13% (8코어). 50ms 넘는 멈칫 0~1회 — 충분히 가볍다 |
| 감지율 | "헤이 자비스" 18번 중 1번(6%), 대부분 최고 점수 0.1~0.3 |
| 소리 경로 | 녹음은 깨끗함(배경 대비 약 35dB, 끊김 없음). 소리 처리를 켜면 입력이 1.0까지 차서 잘리고, 끄면 0.75 |
| Web Speech 공존 | 웨이크워드는 계속 동작, Web Speech는 결과 없음 — 경합 의심(미확정). 설계대로 전환 시 한쪽을 멈춘다 |

같은 모델에 맥에서 다시 넣은 점수:

| 소리 | 점수 |
|---|---|
| 태블릿 녹음(사용자 "헤이 자비스") | 0.10 (음량 0.3배 0.09 / 2배 0.24) |
| 영어 합성 Daniel "hey jarvis" | 0.96 (음량과 무관) |
| 영어 합성 Samantha "hey jarvis" | 0.40 |
| 한국어 합성 Yuna "헤이 자비스" / "헤이 쟈비스" / "hey jarvis" | 0.004 / 0.003 / 0.004 |

결론: 태블릿 소리 경로 문제가 아니라 **발음 문제**다. 영어 화자로 학습된 모델이라 한국어
발음은 같은 문구라도 거의 반응하지 않는다. → 한국어로 학습한 모델이 필요하다
(`scripts/train-wakeword.sh`, LiveKit Cloud 무료 계정). 문구는 바꿔도 학습 방법은 같다.

### "헤이 포토" 한국어 모델 학습 (2026-12-02)

- 결과: `data/wakeword/hey_photo.onnx`(7.4MB, hey_jarvis와 같은 구조) — 태블릿에 복사 완료.
- 설정: 한국어 TTS 95개 목소리로 1,650개 합성, 비슷한 말 7개("헤이 포도"·"에이 포토" 등)를 오답으로,
  5000단계, 목표 오탐 시간당 0.5회. 손실 0.14 → 0.015.
- 걸린 시간: 음성 생성 26시간(LiveKit TTS 시간 초과 반복), 학습 4.5시간. 첫 학습은 맥이 배터리로
  잠들어 GPU가 멈추는 바람에 4000단계에서 버리고 다시 했다 → 충전기 + `caffeinate` 필수.
- 평가 세트(ESC-50·GTZAN)는 HF 동의가 필요해 끄고, 태블릿 실측으로 평가한다(다음 할 일).
