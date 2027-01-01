/** 서버 화면을 열 수 있는지 판정.
 *
 * 서버는 집 와이파이 안에만 있어서, 밖에 나가 있거나 서버가 꺼져 있으면
 * 웹뷰가 흰 화면이 된다. 그 전에 무엇이 문제인지 가려내 사람이 읽을 안내를
 * 만든다. 네이티브 모듈을 직접 부르지 않고 받은 값으로만 판단해 테스트가 된다.
 *
 * @param serverUrl 저장된 서버 주소 (없을 수 있음)
 * @param netState  {isConnected, isWifi, ip} — isWifi·ip는 모르면 null
 * @param ping      서버 확인 함수 (실패 시 throw)
 * @param backingUp 지금 이 폰이 백업 중인지 — 서버가 사진을 받느라 늦게 답하는 것을 꺼진 것으로 오해하지 않게
 * @returns null이면 열어도 된다. 아니면 {title, body}.
 */
/**
 * 폰과 서버가 같은 네트워크(공유기)인지 — IPv4 주소 앞 세 자리 비교(집 공유기는 대개 /24).
 * true/false, 판단할 수 없으면(폰 IP 모름, 서버가 이름 주소) null. 2027-01-01 추가: 예전엔 '와이파이인지'만 봤다.
 */
function sameNetwork(phoneIp, serverUrl) {
  const ip4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
  const host = (String(serverUrl || "").match(/^https?:\/\/([^/:]+)/i) || [])[1] || "";
  const a = String(phoneIp || "").match(ip4);
  const b = host.match(ip4);
  if (!a || !b || a[0] === "0.0.0.0") return null;
  return a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

const RECONNECT_HINT =
  "서버 IP가 바뀌었다면 서버(태블릿)에 “핸드폰 연결용 QR 띄워줘”라고 한 뒤, 앱의 설정 → 📷 QR 스캔이나 🔢 핀 번호로 다시 연결하세요.";

async function diagnose({ serverUrl, netState, ping, backingUp = false }) {
  if (!serverUrl) {
    return {
      title: "서버에 연결되어 있지 않아요",
      body: "대화창에서 ‘QR 스캔’을 눌러 PC 화면의 QR을 찍거나, 서버 주소를 입력해 주세요.",
    };
  }
  if (netState && netState.isConnected === false) {
    return {
      title: "네트워크가 꺼져 있어요",
      body: "와이파이를 켜고 집 네트워크에 연결한 뒤 다시 시도해 주세요.",
    };
  }
  try {
    await ping(serverUrl);
    return null;
  } catch (_) {
    if (backingUp) {
      return {
        title: "백업 중이라 서버가 바빠요",
        body: "지금 이 폰의 사진을 받느라 응답이 늦어요. 백업은 계속되고 있으니 잠시 뒤 다시 시도해 주세요.",
      };
    }
    // 와이파이가 아님이 확실할 때만 그렇게 말한다. 모르면(null) 일반 안내.
    if (netState && netState.isWifi === false) {
      return {
        title: "집 와이파이가 아니에요",
        body:
          "PhotoNest 서버는 집 네트워크 안에서만 열려 있어요. 모바일 데이터로는 연결되지 않습니다.\n" +
          "집 와이파이에 연결한 뒤 다시 눌러 주세요.",
      };
    }
    const same = netState && netState.isWifi !== false ? sameNetwork(netState.ip, serverUrl) : null;
    const host = String(serverUrl).replace(/^https?:\/\//, "");
    if (same === false) {
      return {
        title: "다른 와이파이에 연결돼 있어요",
        body:
          `폰(${netState.ip})과 서버(${host})의 네트워크 주소가 달라요.\n` +
          "① 폰이 서버와 같은 집 와이파이(공유기)에 연결돼 있는지 확인해 주세요 — 게스트·5G/2.4G 분리 와이파이는 다를 수 있어요.\n" +
          `② 같은 와이파이가 맞다면 서버 IP가 바뀐 거예요. ${RECONNECT_HINT}`,
      };
    }
    if (same === true) {
      return {
        title: "같은 와이파이인데 서버가 응답하지 않아요",
        body:
          `폰(${netState.ip})과 서버(${host})는 같은 네트워크예요. 확인해 주세요:\n` +
          "① 서버(태블릿·PC)에서 PhotoNest가 켜져 있는지\n" +
          `② ${RECONNECT_HINT}`,
      };
    }
    return {
      title: "서버에 연결하지 못했어요",
      body:
        `‘${serverUrl}’에 닿지 않아요. 확인해 주세요:\n` +
        "① 폰과 서버가 같은 와이파이인지\n" +
        "② 서버(태블릿·PC)에서 PhotoNest가 켜져 있는지\n" +
        "③ 주소가 바뀌지 않았는지 (공유기를 다시 켜면 IP가 바뀔 수 있어요)",
    };
  }
}

module.exports = { diagnose, sameNetwork };
