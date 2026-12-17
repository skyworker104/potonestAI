"""화면 버전 — 태블릿 화면이 예전 코드로 남아 있는지 가린다(2026-12-17: 새로고침했다는데 닷새 전 코드가 돌았다)."""
import re

from backend import main


def test_index_carries_same_build_as_api():
    html = main._stamped_index()
    m = re.search(r'<meta name="pn-build" content="(\d+)">', html)
    assert m, "index.html에 버전이 채워져야 한다"
    assert int(m.group(1)) == main.version()["build"] > 0
    assert "__PN_BUILD__" not in html
