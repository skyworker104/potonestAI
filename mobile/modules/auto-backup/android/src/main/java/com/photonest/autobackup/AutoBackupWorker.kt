package com.photonest.autobackup

import android.content.Context
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.SystemClock
import android.util.Log
import androidx.work.ForegroundInfo
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * 앱이 꺼져 있어도 OS가 깨워 실행하는 자동 백업.
 * 가벼운 확인부터 한다: 올릴 사진이 없으면 네트워크를 쓰지 않고, 서버에 닿지 않으면 알림 없이 끝낸다.
 */
class AutoBackupWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  @Volatile private var uploader: Uploader? = null

  override fun doWork(): Result {
    val store = BackupStore(applicationContext)
    val cfg = store.load()
    if (!cfg.enabled || cfg.serverUrl.isEmpty()) return Result.success()
    AutoBackupScheduler.ensureWatching(applicationContext, cfg.wifiOnly)
    if (!manualRunning.get() && running.compareAndSet(false, true)) {
      try {
        backup(store, cfg)
      } catch (e: Exception) {
        Log.w(TAG, "자동 백업 실패", e)
        store.lastResult = "오류: ${e.javaClass.simpleName}"
      } finally {
        running.set(false)
      }
    }
    return Result.success()
  }

  override fun onStopped() {
    uploader?.abort()
  }

  private fun onWifi(): Boolean {
    val cm = applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
    return caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
  }

  private fun backup(store: BackupStore, cfg: BackupConfig) {
    store.lastRunAt = System.currentTimeMillis()
    if (cfg.wifiOnly && !onWifi()) return
    val handled = HashSet(store.doneIds())
    var queue = MediaScanner.pending(applicationContext, cfg, handled)
    if (queue.isEmpty()) {
      store.lastResult = "새로 올릴 사진 없음"
      return
    }
    val up = Uploader(applicationContext, cfg.serverUrl).also { uploader = it }
    if (!up.serverReachable()) {
      store.lastResult = "서버에 닿지 않아 대기 중 (${queue.size}개)"
      return
    }

    val notifier = BackupNotifier(applicationContext)
    var total = queue.size
    var done = 0
    var saved = 0
    var duplicate = 0
    var failed = 0
    var interrupted = false
    begin(notifier, total)
    try {
      var lastShown = SystemClock.elapsedRealtime()
      while (queue.isNotEmpty() && !interrupted) {
        var onServer: Set<Long> = emptySet()
        for ((index, item) in queue.withIndex()) {
          if (isStopped || manualRunning.get()) { interrupted = true; break }
          // 보내기 전에 묶음으로 물어 이미 있는 것은 전송 없이 건너뛴다
          if (index % CHECK_BATCH == 0) {
            onServer = up.alreadyOnServer(queue.subList(index, minOf(index + CHECK_BATCH, queue.size)))
          }
          val result = try {
            if (item.id in onServer) UploadResult.DUPLICATE else up.upload(item, cfg.device)
          } catch (_: SourceException) {
            UploadResult.ERROR
          } catch (_: IOException) {
            // 연결이 끊긴 것이면 여기서 멈추고 다음에 잇는다. 서버가 살아 있으면 이 파일의 문제다.
            if (isStopped || !up.serverReachable()) { interrupted = true; break }
            UploadResult.ERROR
          }
          handled.add(item.id)
          when (result) {
            UploadResult.SAVED -> { saved++; store.markDone(listOf(item.id)) }
            UploadResult.DUPLICATE -> { duplicate++; store.markDone(listOf(item.id)) }
            UploadResult.UNSUPPORTED -> { failed++; store.markDone(listOf(item.id)) }
            UploadResult.ERROR -> { failed++; store.recordFailure(item.id) }
          }
          done++
          val now = SystemClock.elapsedRealtime()
          if (now - lastShown > 1500) {
            lastShown = now
            notifier.showProgress(notifier.progress(done, total))
          }
        }
        // 올리는 사이에 찍은 사진까지 마저 올린다
        queue = if (interrupted) emptyList() else MediaScanner.pending(applicationContext, cfg, handled)
        total += queue.size
      }
    } finally {
      notifier.clearProgress()
      val parts = ArrayList<String>()
      parts += "새로 ${saved}개 올렸어요"
      if (duplicate > 0) parts += "이미 있던 ${duplicate}개는 건너뜀"
      if (failed > 0) parts += "${failed}개는 올리지 못함"
      if (done < total) parts += "남은 ${total - done}개는 집 와이파이에서 이어서 올려요"
      val text = parts.joinToString(" · ")
      store.lastResult = text
      notifier.finished(when {
        done < total -> "자동 백업이 잠시 멈췄어요"
        saved == 0 -> "자동 백업 완료 — 새로 올린 사진 없음"
        else -> "자동 백업 완료 — ${saved}개"
      }, text)
    }
  }

  /** 오래 걸려도 OS가 끊지 않게 포그라운드로 올린다. 허용되지 않으면 일반 작업으로 이어 간다(제한 시간 뒤엔 다음에 이어서). */
  private fun begin(notifier: BackupNotifier, total: Int) {
    notifier.clearResult()
    val n = notifier.progress(0, total)
    try {
      val info = if (Build.VERSION.SDK_INT >= 29) {
        ForegroundInfo(BackupNotifier.PROGRESS_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
      } else {
        ForegroundInfo(BackupNotifier.PROGRESS_ID, n)
      }
      setForegroundAsync(info).get()
    } catch (e: Exception) {
      Log.i(TAG, "포그라운드 전환 불가 — 일반 작업으로 진행: ${e.message}")
      notifier.showProgress(n)
    }
  }

  companion object {
    private const val TAG = "PhotonestAutoBackup"
    private const val CHECK_BATCH = 50
    val running = AtomicBoolean(false)
    val manualRunning = AtomicBoolean(false) // 앱에서 직접 백업 중이면 겹쳐 돌지 않는다
  }
}
