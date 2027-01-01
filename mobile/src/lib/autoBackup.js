/** 자동 백업 켜기·끄기·설정 전달.
 *
 * 안드로이드: 네이티브(modules/auto-backup, WorkManager)가 앱이 꺼져 있어도 올린다.
 *   OS가 '새 사진 + 와이파이' 조건에서만 깨우고, JS 엔진을 띄우지 않아 배터리를 적게 쓴다.
 * iOS: 기존 백그라운드 태스크(backgroundTask.js). 실행 시점은 OS가 정한다.
 */
import { PermissionsAndroid, Platform } from "react-native";
import { registerAutoBackup, unregisterAutoBackup } from "./backgroundTask";
import { Native } from "./autoBackupNative";

/** 현재 설정을 백그라운드 쪽에 맞춘다. 앱을 켤 때와 설정이 바뀔 때 부른다. */
export async function syncAutoBackup(cfg) {
  const on = !!(cfg.autoBackup && cfg.serverUrl);
  if (!Native) {
    return on ? registerAutoBackup() : unregisterAutoBackup();
  }
  await unregisterAutoBackup(); // 1.4 이하에서 걸어 둔 15분 알람을 걷어낸다
  if (!(await Native.isSeeded())) await Native.seed(cfg.uploadedIds || []);
  await Native.configure({
    enabled: on,
    wifiOnly: !!cfg.wifiOnly,
    serverUrl: cfg.serverUrl || "",
    device: cfg.device || "내폰",
    albumIds: (cfg.albums || []).map((a) => String(a.id)),
    recentCount: cfg.scope?.range === "recent" ? cfg.scope.count || 50 : 0,
  });
}

/** {running, batteryExempt, notificationsEnabled, lastRunAt, lastResult} — 안드로이드가 아니면 null. */
export async function autoBackupStatus() {
  try { return Native ? await Native.getStatus() : null; } catch { return null; }
}

/** 시작·완료 알림(안드로이드 13+)과 배터리 최적화 제외를 차례로 묻는다. 이미 허용된 것은 묻지 않는다. */
export async function requestAutoBackupPermissions() {
  if (!Native) return;
  if (Platform.Version >= 33) {
    try { await PermissionsAndroid.request("android.permission.POST_NOTIFICATIONS"); } catch {}
  }
  const st = await autoBackupStatus();
  if (st && !st.batteryExempt) {
    try { await Native.requestBatteryExemption(); } catch {}
  }
}
