/** modules/auto-backup(안드로이드 전용) 네이티브 모듈 연결. 다른 플랫폼에선 Native가 null이다. */
import { Platform } from "react-native";
import { requireOptionalNativeModule } from "expo-modules-core";

export const Native = Platform.OS === "android" ? requireOptionalNativeModule("PhotonestAutoBackup") : null;

/** 앱에서 직접 백업하는 동안 자동 백업이 겹쳐 돌지 않게 한다. */
export function setManualRunning(on) {
  try { Native?.setManualRunning(on); } catch {}
}

/** 직접 올린 사진도 자동 백업이 다시 보내지 않게 기록한다. */
export function noteUploaded(id) {
  Native?.markUploaded([String(id)]).catch(() => {});
}

/** 서버에 이미 있는 asset id 집합. 물어볼 수 없으면 빈 집합 — 평소처럼 올리고 서버가 중복을 가린다. */
export async function alreadyOnServer(serverUrl, assets) {
  if (!Native?.alreadyOnServer) return new Set();
  try {
    return new Set(await Native.alreadyOnServer(
      serverUrl, assets.map((a) => ({ id: String(a.id), isVideo: a.mediaType === "video" })),
    ));
  } catch {
    return new Set();
  }
}
