/** iOS 자동 백업 — 백그라운드 태스크. (안드로이드는 modules/auto-backup이 맡는다)
 *
 * iOS는 OS가 실행 타이밍을 통제하므로 "즉시"가 아니라 주기적으로 깨어날 때
 * 동작한다(Immich 등도 동일).
 * 앱이 포그라운드로 돌아올 때도 한 번 더 백업을 시도하는 것을 권장.
 */
import * as BackgroundFetch from "expo-background-fetch";
import * as TaskManager from "expo-task-manager";
import * as Network from "expo-network";
import { Platform } from "react-native";
import { loadConfig } from "./storage";
import { runBackup } from "./backup";
import { checkServer } from "./api";

export const TASK = "photonest-auto-backup";

TaskManager.defineTask(TASK, async () => {
  if (Platform.OS === "android") return BackgroundFetch.BackgroundFetchResult.NoData;
  try {
    const cfg = await loadConfig();
    if (!cfg.autoBackup || !cfg.serverUrl) {
      return BackgroundFetch.BackgroundFetchResult.NoData;
    }
    // 와이파이 전용이면 현재 연결 확인
    if (cfg.wifiOnly) {
      const state = await Network.getNetworkStateAsync();
      const onWifi = state.type === Network.NetworkStateType.WIFI && state.isConnected;
      if (!onWifi) return BackgroundFetch.BackgroundFetchResult.NoData;
    }
    // 서버에 닿을 때만(2027-01-01) — 다른 와이파이(회사·카페)거나 서버 IP가 바뀌었으면 올리기를 시도하지 않는다
    try {
      await checkServer(cfg.serverUrl, 6000);
    } catch {
      return BackgroundFetch.BackgroundFetchResult.NoData;
    }
    // 아직 올리지 않은 사진만
    const stat = await runBackup({ newOnly: true }, () => {});
    return stat.saved > 0
      ? BackgroundFetch.BackgroundFetchResult.NewData
      : BackgroundFetch.BackgroundFetchResult.NoData;
  } catch {
    return BackgroundFetch.BackgroundFetchResult.Failed;
  }
});

export async function registerAutoBackup() {
  try {
    await BackgroundFetch.registerTaskAsync(TASK, {
      minimumInterval: 15 * 60, // 최소 15분 (OS가 실제 타이밍 결정)
      stopOnTerminate: false,
      startOnBoot: true,
    });
  } catch {}
}

export async function unregisterAutoBackup() {
  try {
    if (await TaskManager.isTaskRegisteredAsync(TASK)) {
      await BackgroundFetch.unregisterTaskAsync(TASK);
    }
  } catch {}
}
