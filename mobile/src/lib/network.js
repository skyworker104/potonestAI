/** 폰 네트워크 상태 — 서버 점검(serverCheck.diagnose)이 쓰는 형태로 읽는다.
 *
 * 서버 화면을 열 때·앱을 켤 때·자동 백업 전에 같은 방식으로 판단하려고 한 곳에 모았다(2027-01-01).
 * ip는 '같은 와이파이인지'(폰 IP와 서버 IP 앞 세 자리) 비교에 쓴다. 못 읽으면 각 값이 null(모름).
 */
import * as Network from "expo-network";

export async function readNetwork() {
  let st = null;
  let ip = null;
  try { st = await Network.getNetworkStateAsync(); } catch (_) {}
  try { ip = await Network.getIpAddressAsync(); } catch (_) {}
  if (!st && !ip) return null;
  return {
    isConnected: st ? st.isConnected : null,
    isWifi: st && st.type != null ? st.type === Network.NetworkStateType.WIFI : null,
    ip: ip && ip !== "0.0.0.0" ? ip : null,
  };
}
