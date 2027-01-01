package com.photonest.autobackup

import android.content.Context
import java.io.File

data class BackupConfig(
  val enabled: Boolean,
  val wifiOnly: Boolean,
  val serverUrl: String,
  val device: String,
  val albumIds: List<String>,
  val recentCount: Int, // 0이면 전체
)

/** 앱(JS)이 꺼져 있어도 읽을 수 있는 자동 백업 설정과 '이미 처리한 사진' 기록. */
class BackupStore(context: Context) {
  private val prefs = context.getSharedPreferences("photonest_auto_backup", Context.MODE_PRIVATE)
  // 사진 id는 이 폰에서만 맞다 — 구글 백업으로 새 폰에 옮겨지면 엉뚱한 사진을 건너뛰므로 백업 제외 폴더에 둔다
  private val doneFile = File(context.noBackupFilesDir, "photonest_uploaded_ids.txt")

  fun load() = BackupConfig(
    enabled = prefs.getBoolean("enabled", false),
    wifiOnly = prefs.getBoolean("wifiOnly", true),
    serverUrl = prefs.getString("serverUrl", "") ?: "",
    device = prefs.getString("device", "내폰") ?: "내폰",
    albumIds = (prefs.getString("albumIds", "") ?: "").split(",").filter { it.isNotEmpty() },
    recentCount = prefs.getInt("recentCount", 0),
  )

  fun save(c: BackupConfig) {
    prefs.edit()
      .putBoolean("enabled", c.enabled)
      .putBoolean("wifiOnly", c.wifiOnly)
      .putString("serverUrl", c.serverUrl)
      .putString("device", c.device)
      .putString("albumIds", c.albumIds.joinToString(","))
      .putInt("recentCount", c.recentCount)
      .apply()
  }

  /** 예전 버전이 JS 저장소에 남긴 업로드 기록을 한 번만 넘겨받는다. */
  var seeded: Boolean
    get() = prefs.getBoolean("seeded", false)
    set(v) = prefs.edit().putBoolean("seeded", v).apply()

  var lastRunAt: Long
    get() = prefs.getLong("lastRunAt", 0)
    set(v) = prefs.edit().putLong("lastRunAt", v).apply()

  var lastResult: String
    get() = prefs.getString("lastResult", "") ?: ""
    set(v) = prefs.edit().putString("lastResult", v).apply()

  fun doneIds(): Set<Long> = synchronized(LOCK) {
    if (!doneFile.exists()) return emptySet()
    doneFile.useLines { lines -> lines.mapNotNullTo(HashSet()) { it.toLongOrNull() } }
  }

  /** 한 장 끝날 때마다 덧붙인다 — 도중에 끊겨도 다음에 그 자리부터 잇는다. */
  fun markDone(ids: Collection<Long>) {
    if (ids.isEmpty()) return
    synchronized(LOCK) { doneFile.appendText(ids.joinToString("\n", postfix = "\n")) }
  }

  /** 같은 파일이 계속 실패하면 포기한다 — 안 그러면 15분마다 시작 알림이 되풀이된다. */
  fun recordFailure(id: Long) {
    val key = "fail_$id"
    val n = prefs.getInt(key, 0) + 1
    if (n >= MAX_FAILURES) {
      markDone(listOf(id))
      prefs.edit().remove(key).apply()
    } else {
      prefs.edit().putInt(key, n).apply()
    }
  }

  private companion object {
    const val MAX_FAILURES = 3
    val LOCK = Any()
  }
}
