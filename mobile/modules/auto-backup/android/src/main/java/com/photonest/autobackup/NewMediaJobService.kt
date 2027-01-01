package com.photonest.autobackup

import android.app.job.JobParameters
import android.app.job.JobService

/** '새 사진 + 와이파이'가 갖춰지면 OS가 부른다. 감시를 다시 걸고 업로드 작업만 넘긴 뒤 바로 끝난다. */
class NewMediaJobService : JobService() {
  override fun onStartJob(params: JobParameters): Boolean {
    val cfg = BackupStore(this).load()
    if (cfg.enabled && cfg.serverUrl.isNotEmpty()) {
      AutoBackupScheduler.runNow(this, cfg.wifiOnly)
      AutoBackupScheduler.watchNewMedia(this, cfg.wifiOnly)
    }
    return false
  }

  override fun onStopJob(params: JobParameters): Boolean = false
}
