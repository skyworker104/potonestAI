/* 서버 화면 진입 판정 검증 — node src/lib/serverCheck.test.js */
const { diagnose } = require("./serverCheck");

const URL = "http://192.168.0.10:8765";
const ok = async () => ({ ok: true });
const fail = async () => { throw new Error("unreachable"); };

const cases = [
  {
    name: "서버가 응답하면 그냥 연다",
    args: { serverUrl: URL, netState: { isConnected: true, isWifi: true }, ping: ok },
    expect: null,
  },
  {
    name: "와이파이 여부를 몰라도 응답하면 연다",
    args: { serverUrl: URL, netState: null, ping: ok },
    expect: null,
  },
  {
    name: "서버 주소가 없으면 연결부터 안내",
    args: { serverUrl: null, netState: { isConnected: true, isWifi: true }, ping: ok },
    expect: "서버에 연결되어 있지 않아요",
  },
  {
    name: "네트워크가 꺼져 있으면 그것부터 안내",
    args: { serverUrl: URL, netState: { isConnected: false, isWifi: false }, ping: fail },
    expect: "네트워크가 꺼져 있어요",
  },
  {
    name: "데이터망이면 집 와이파이 안내",
    args: { serverUrl: URL, netState: { isConnected: true, isWifi: false }, ping: fail },
    expect: "집 와이파이가 아니에요",
  },
  {
    name: "같은 와이파이인데 안 되면 서버 점검 안내",
    args: { serverUrl: URL, netState: { isConnected: true, isWifi: true }, ping: fail },
    expect: "서버에 연결하지 못했어요",
  },
  {
    name: "와이파이 여부를 모르면 단정하지 않고 일반 안내",
    args: { serverUrl: URL, netState: { isConnected: true, isWifi: null }, ping: fail },
    expect: "서버에 연결하지 못했어요",
  },
  // 같은 와이파이인지 — 폰 IP와 서버 IP 앞 세 자리 비교(2027-01-01)
  {
    name: "폰 IP 대역이 다르면 다른 와이파이 안내",
    args: { serverUrl: URL, netState: { isConnected: true, isWifi: true, ip: "192.168.45.31" }, ping: fail },
    expect: "다른 와이파이에 연결돼 있어요",
  },
  {
    name: "같은 대역인데 안 되면 서버 꺼짐·IP 변경 안내",
    args: { serverUrl: URL, netState: { isConnected: true, isWifi: true, ip: "192.168.0.31" }, ping: fail },
    expect: "같은 와이파이인데 서버가 응답하지 않아요",
  },
  {
    name: "대역이 달라도 서버가 응답하면 연다(단정하지 않는다)",
    args: { serverUrl: URL, netState: { isConnected: true, isWifi: true, ip: "10.0.0.5" }, ping: ok },
    expect: null,
  },
  {
    name: "데이터망이면 IP 비교보다 데이터망 안내가 먼저",
    args: { serverUrl: URL, netState: { isConnected: true, isWifi: false, ip: "10.20.30.40" }, ping: fail },
    expect: "집 와이파이가 아니에요",
  },
  {
    name: "백업 중이면 서버가 바쁘다고 안내한다",
    args: { serverUrl: URL, netState: { isConnected: true, isWifi: true, ip: "192.168.0.5" }, ping: fail, backingUp: true },
    expect: "백업 중이라 서버가 바빠요",
  },
  {
    name: "백업 중이어도 서버가 답하면 정상",
    args: { serverUrl: URL, netState: { isConnected: true, isWifi: true }, ping: async () => ({}), backingUp: true },
    expect: null,
  },
];

const { sameNetwork } = require("./serverCheck");
const netCases = [
  ["같은 대역", sameNetwork("192.168.45.31", "http://192.168.45.196:8765"), true],
  ["다른 대역", sameNetwork("192.168.0.31", "http://192.168.45.196:8765"), false],
  ["폰 IP 모름", sameNetwork(null, "http://192.168.45.196:8765"), null],
  ["폰 IP 0.0.0.0", sameNetwork("0.0.0.0", "http://192.168.45.196:8765"), null],
  ["서버 이름 주소", sameNetwork("192.168.45.31", "http://photonest.local:8765"), null],
];

(async () => {
  let pass = 0;
  for (const c of cases) {
    const r = await diagnose(c.args);
    const got = r === null ? null : r.title;
    const good = got === c.expect;
    pass += good ? 1 : 0;
    console.log(`${good ? "✓" : "✗"} ${c.name}${good ? "" : ` → ${got} (기대 ${c.expect})`}`);
  }

  // 안내문에 실제 주소가 들어가야 사용자가 확인할 수 있다
  const r = await diagnose({
    serverUrl: URL, netState: { isConnected: true, isWifi: true }, ping: fail,
  });
  const hasUrl = r.body.includes(URL);
  pass += hasUrl ? 1 : 0;
  console.log(`${hasUrl ? "✓" : "✗"} 안내문에 서버 주소가 들어간다`);

  for (const [name, got, want] of netCases) {
    const good = got === want;
    pass += good ? 1 : 0;
    console.log(`${good ? "✓" : "✗"} sameNetwork ${name}${good ? "" : ` → ${got} (기대 ${want})`}`);
  }

  const total = cases.length + 1 + netCases.length;
  console.log(`\n${pass}/${total} 통과`);
  process.exit(pass === total ? 0 : 1);
})();
