"""이슈 #4 — 파일 이름으로 있는지 확인, '몇 장·있어?' 질문에 수·있음으로 답하기.

태블릿 실측(2026-12-06): "1517318306661 파일 있어?"는 사진 내용 검색이 돼 엉뚱한 60장이 나왔고,
"2023년 5월 5일 사진 몇 장이야?"는 잡담으로 분류돼 "몇 장을 찾으시는지 말씀해 주세요"라고 답했다.
음성과 글자는 같은 경로(handleUtterance → /api/chat)라 여기서 함께 확인된다.
"""
import pytest

from backend import db, indexer, landmarks, llm, main, query_frame, search_retry, skills


@pytest.mark.parametrize("msg, ask, residual", [
    ("2023년 5월 5일 사진 몇 장이야?", "count", "사진"),
    ("제주도 사진 얼마나 있어?", "count", "제주도 사진"),
    ("2019년 동영상 전부 몇 개야", "count", ""),
    ("어제 올린 사진 있어?", "exists", "사진"),
    ("강아지 있는 사진 보여줘", None, "강아지 있는 사진 보여줘"),   # '있는'은 내용
    ("바다 사진 찾아줘", None, "바다 사진 찾아줘"),
])
def test_ask_kind(msg, ask, residual):
    f = query_frame.parse(msg)
    assert f["ask"] == ask and f["residual"] == residual


@pytest.mark.parametrize("msg, token", [
    ("1517318306661 파일 있어?", "1517318306661"),
    ("IMG_20230505_1234.jpg 백업됐어?", "IMG_20230505_1234.jpg"),
    ("20230505_120000 사진", "20230505_120000"),
    ("KakaoTalk_20240101_abc 있어?", "KakaoTalk_20240101_abc"),
    ("010-1234-5678 사진", None),          # 전화번호
    ("12345678 사진", None),               # '파일'이라는 말 없는 숫자
    ("2019년 사진 몇 장", None),
])
def test_filename_token(msg, token):
    assert main._filename_token(msg) == token


@pytest.fixture
def chat(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DATA_DIR", tmp_path)
    monkeypatch.setattr(db, "DB_FILE", tmp_path / "photonest.db")
    db.init()
    with db.conn() as c:
        for mid, path, taken, trashed in [
            ("a", "2018/1517318306661.jpeg", "2018-01-30T12:00:00", None),
            ("b", "2023/IMG_20230505_0001.jpg", "2023-05-05T09:00:00", None),
            ("c", "2023/IMG_20230505_0002.jpg", "2023-05-05T10:00:00", None),
            ("d", "old/IMG_9999.jpg", "2020-01-01T10:00:00", "2026-01-01T00:00:00"),
        ]:
            c.execute("INSERT INTO media (id, path, type, taken_at, trashed_at) VALUES (?, ?, 'image', ?, ?)",
                      (mid, path, taken, trashed))

    def no_llm(*a, **k):
        raise AssertionError("조건만 있는 질문에 AI를 부르면 안 된다")
    monkeypatch.setattr(llm, "parse", no_llm)
    found = {"ids": ["b", "c"]}
    monkeypatch.setattr(search_retry, "run_with_retry", lambda plan, finder, **kw: (
        [{"id": i, "score": None, "path": i, "taken_at": None} for i in found["ids"]], []))
    monkeypatch.setattr(indexer, "ai_available", lambda: False)
    monkeypatch.setattr(db, "match_person_name", lambda m: None)
    monkeypatch.setattr(landmarks, "detect", lambda *a, **k: None)
    monkeypatch.setattr(skills, "match", lambda q: (None, 0.0))
    main._sessions.clear()

    def send(message):
        return main.chat(main.ChatRequest(message=message, history=[], session_id="F"))
    send.found = found
    return send


def test_file_exists(chat):
    out = chat("1517318306661 파일 있어?")
    assert out["intent"] == "search" and out["engine"] == "filename"
    assert [r["id"] for r in out["results"]] == ["a"]
    assert out["reply"] == "네, 있어요. '1517318306661.jpeg' 2018년 1월 30일 찍은 사진이에요."


def test_file_several_and_trash(chat):
    out = chat("IMG_20230505 파일 있어?")
    assert sorted(r["id"] for r in out["results"]) == ["b", "c"]
    assert out["reply"] == "네, 'IMG_20230505'이 들어간 파일이 2개 있어요."
    gone = chat("IMG_9999.jpg 백업됐어?")
    assert gone["intent"] == "chat" and "휴지통에 있어요" in gone["reply"]


def test_file_missing(chat):
    out = chat("IMG_0000_404.jpg 있어?")
    assert out["intent"] == "chat" and out["results"] == []
    assert "없어요" in out["reply"]


def test_count_question_by_date(chat):
    out = chat("2023년 5월 5일 사진 몇 장이야?")
    assert out["intent"] == "search"
    assert out["reply"] == "'2023년 5월 5일' 찍은 사진은 모두 2장이에요."


def test_no_result_says_which_conditions(chat):
    chat.found["ids"] = []
    out = chat("어제 올린 사진 보여줘")
    assert out["reply"] == "'어제' 올린 사진을 찾아봤지만 없어요."


def test_exists_question_none(chat):
    chat.found["ids"] = []
    out = chat("2023년 5월 5일 사진 있어?")
    assert out["reply"] == "'2023년 5월 5일' 찍은 사진은 없어요."


# ---------- 동영상 답변 문구 (Gemini Live 실측 2026-12-06) ----------
# "사진 내용으로… 26장이에요"라고 답하자 Live 모델이 사진으로 알아듣고 "동영상은 못 찾았어요"라고 지어냈다.
@pytest.mark.parametrize("reply, want", [
    ("'피아노 치고 있는'을 사진 내용으로 보고 찾았어요. 모두 19장이에요.",
     "동영상 중에서 '피아노 치고 있는'을 내용으로 보고 찾았어요. 모두 19개예요."),
    ("'고양이'를 사진 내용으로 보고 찾은 사진은 모두 60장이 넘어요.",
     "'고양이'를 내용으로 보고 찾은 동영상은 모두 60개가 넘어요."),
])
def test_video_wording(reply, want):
    assert main._video_wording(reply) == want


def test_person_video_explains_no_face_index(chat, monkeypatch):
    # 동영상은 얼굴 인식을 하지 않아 인물+동영상은 늘 0개 — "없다"가 아니라 이유를 말한다
    monkeypatch.setattr(db, "match_person_name",
                        lambda m: {"id": 1, "name": "윤예소"} if "윤예소" in m else None)
    monkeypatch.setattr(llm, "parse", lambda *a, **k: {"intent": "search"})   # 인물 문장은 AI 해석을 거친다
    chat.found["ids"] = []
    out = chat("윤예소 동영상 보여줘")
    assert out["reply"].startswith(
        "동영상은 아직 얼굴 인식을 하지 않아서 '윤예소'님이 나온 동영상은 찾을 수 없어요.")


@pytest.mark.parametrize("text, place", [
    ("우산 들고 있는 사진", None),     # 음성 대화 실측: '우산'(산) 반경 12km로 찾았다
    ("지도 사진", None),
    ("북한산 사진", "북한산"),
])
def test_object_words_are_not_landmarks(text, place):
    from backend import landmarks
    hit = landmarks.detect(text, exclude=main._CONTENT_WORDS)
    assert (hit or {}).get("name") == place
