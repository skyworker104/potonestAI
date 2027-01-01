package com.photonest.autobackup

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.os.Build
import androidx.core.app.NotificationCompat

/** 백업 시작(진행률 포함)·완료 알림. */
class BackupNotifier(private val context: Context) {
  private val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

  init {
    if (Build.VERSION.SDK_INT >= 26) {
      nm.createNotificationChannel(
        NotificationChannel(CHANNEL, "자동 백업", NotificationManager.IMPORTANCE_DEFAULT).apply {
          description = "자동 백업이 시작되고 끝날 때 알려드려요."
        }
      )
    }
  }

  private fun builder(): NotificationCompat.Builder {
    val open = context.packageManager.getLaunchIntentForPackage(context.packageName)?.let {
      PendingIntent.getActivity(context, 0, it, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
    return NotificationCompat.Builder(context, CHANNEL).setContentIntent(open)
  }

  /** 첫 표시만 소리가 나고, 이후 숫자 갱신은 조용하다. */
  fun progress(done: Int, total: Int): Notification = builder()
    .setSmallIcon(android.R.drawable.stat_sys_upload)
    .setContentTitle("사진 자동 백업을 시작했어요")
    .setContentText("새 사진·동영상 ${total}개 중 ${done}개 처리")
    .setProgress(total, done, false)
    .setOngoing(true)
    .setOnlyAlertOnce(true)
    .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
    .build()

  fun showProgress(n: Notification) = post(PROGRESS_ID, n)

  /** 지난 완료 알림이 새 백업과 함께 보이지 않게 한다. */
  fun clearResult() = nm.cancel(RESULT_ID)

  fun clearProgress() = nm.cancel(PROGRESS_ID)

  fun finished(title: String, text: String) = post(
    RESULT_ID,
    builder()
      .setSmallIcon(android.R.drawable.stat_sys_upload_done)
      .setContentTitle(title)
      .setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text))
      .setAutoCancel(true)
      .build()
  )

  private fun post(id: Int, n: Notification) {
    try { nm.notify(id, n) } catch (_: SecurityException) {} // 알림을 꺼 둔 경우에도 백업은 계속
  }

  companion object {
    private const val CHANNEL = "photonest_auto_backup"
    const val PROGRESS_ID = 7301
    private const val RESULT_ID = 7302
  }
}
