package com.photonest.autobackup

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.net.Uri
import android.provider.MediaStore
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import java.util.concurrent.TimeUnit

/**
 * 언제 깨울지는 모두 OS(JobScheduler)에 맡긴다 — 앱이 따로 떠서 감시하지 않아 배터리를 거의 쓰지 않는다.
 *  1) 새 사진 + 와이파이: 둘 다 갖춰진 순간 한 번. 밖에서 찍고 집 와이파이에 들어올 때가 이 경우.
 *  2) 주기 점검(와이파이일 때만): 서버가 꺼져 있었거나, 회사 와이파이를 거쳐 왔거나, 폰을 껐다 켠 경우를 챙긴다.
 *     와이파이가 아닐 땐 밀려 있다가 연결되면 바로 실행된다.
 *
 * 1)을 WorkManager의 content trigger로 걸면 안 된다: 사용자가 앱을 최근 목록에서 밀어 끄면 WorkManager가 다음
 * 시작 때 예약을 모두 새로 걸면서 '이미 생긴 새 사진' 신호를 잃는다(에뮬레이터에서 확인, 2027-01-01).
 */
object AutoBackupScheduler {
  private const val PERIODIC = "photonest-auto-backup-periodic"
  private const val UPLOAD = "photonest-auto-backup-upload"
  private const val NEW_MEDIA_JOB_ID = 730_100

  private fun constraints(wifiOnly: Boolean) = Constraints.Builder()
    .setRequiredNetworkType(if (wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
    .build()

  fun start(context: Context, wifiOnly: Boolean) {
    val periodic = PeriodicWorkRequest.Builder(AutoBackupWorker::class.java, 15, TimeUnit.MINUTES)
      .setConstraints(constraints(wifiOnly))
      .build()
    WorkManager.getInstance(context)
      .enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.UPDATE, periodic)
    watchNewMedia(context, wifiOnly)
  }

  fun runNow(context: Context, wifiOnly: Boolean) {
    val work = OneTimeWorkRequest.Builder(AutoBackupWorker::class.java)
      .setConstraints(constraints(wifiOnly))
      .build()
    WorkManager.getInstance(context).enqueueUniqueWork(UPLOAD, ExistingWorkPolicy.KEEP, work)
  }

  fun watchNewMedia(context: Context, wifiOnly: Boolean) {
    fun trigger(uri: Uri) =
      JobInfo.TriggerContentUri(uri, JobInfo.TriggerContentUri.FLAG_NOTIFY_FOR_DESCENDANTS)
    val job = JobInfo.Builder(NEW_MEDIA_JOB_ID, ComponentName(context, NewMediaJobService::class.java))
      .setRequiredNetworkType(if (wifiOnly) JobInfo.NETWORK_TYPE_UNMETERED else JobInfo.NETWORK_TYPE_ANY)
      .addTriggerContentUri(trigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI))
      .addTriggerContentUri(trigger(MediaStore.Video.Media.EXTERNAL_CONTENT_URI))
      .setTriggerContentUpdateDelay(15_000) // 연달아 찍으면 모아서 한 번에
      .setTriggerContentMaxDelay(120_000)
      .build()
    jobs(context).schedule(job)
  }

  /** 폰을 다시 켜면 새 사진 감시가 사라진다(OS 제약) — 주기 점검이 빠진 것을 보고 다시 건다. */
  fun ensureWatching(context: Context, wifiOnly: Boolean) {
    if (jobs(context).allPendingJobs.none { it.id == NEW_MEDIA_JOB_ID }) watchNewMedia(context, wifiOnly)
  }

  fun stop(context: Context) {
    val wm = WorkManager.getInstance(context)
    wm.cancelUniqueWork(PERIODIC)
    wm.cancelUniqueWork(UPLOAD)
    jobs(context).cancel(NEW_MEDIA_JOB_ID)
  }

  private fun jobs(context: Context) =
    context.getSystemService(Context.JOB_SCHEDULER_SERVICE) as JobScheduler
}
