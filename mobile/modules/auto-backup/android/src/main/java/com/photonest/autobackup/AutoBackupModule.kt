package com.photonest.autobackup

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class AutoBackupOptions : Record {
  @Field val enabled: Boolean = false
  @Field val wifiOnly: Boolean = true
  @Field val serverUrl: String = ""
  @Field val device: String = "내폰"
  @Field val albumIds: List<String> = emptyList()
  @Field val recentCount: Int = 0
}

class AssetRef : Record {
  @Field val id: String = ""
  @Field val isVideo: Boolean = false
}

class AutoBackupModule : Module() {
  private val context: Context
    get() = appContext.reactContext?.applicationContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("PhotonestAutoBackup")

    /** 설정을 저장하고 예약을 맞춘다. 바뀐 것이 없고 이미 예약돼 있으면 OS가 시각을 유지한다. */
    AsyncFunction("configure") { o: AutoBackupOptions ->
      val cfg = BackupConfig(o.enabled, o.wifiOnly, o.serverUrl, o.device, o.albumIds, o.recentCount)
      BackupStore(context).save(cfg)
      if (cfg.enabled && cfg.serverUrl.isNotEmpty()) AutoBackupScheduler.start(context, cfg.wifiOnly)
      else AutoBackupScheduler.stop(context)
    }

    AsyncFunction("isSeeded") { BackupStore(context).seeded }

    AsyncFunction("seed") { ids: List<String> ->
      val store = BackupStore(context)
      store.markDone(ids.mapNotNull { it.toLongOrNull() })
      store.seeded = true
    }

    AsyncFunction("markUploaded") { ids: List<String> ->
      BackupStore(context).markDone(ids.mapNotNull { it.toLongOrNull() })
    }

    /** '백업 시작'에서도 보내기 전에 묻는다 — 서버에 이미 있는 asset id만 돌려준다. */
    AsyncFunction("alreadyOnServer") Coroutine { serverUrl: String, assets: List<AssetRef> ->
      withContext(Dispatchers.IO) {
        val items = assets.mapNotNull { a ->
          a.id.toLongOrNull()?.let { MediaItem(it, "", "", a.isVideo, 0, 0) }
        }
        Uploader(context, serverUrl).alreadyOnServer(items).map { it.toString() }
      }
    }

    Function("setManualRunning") { on: Boolean -> AutoBackupWorker.manualRunning.set(on) }

    AsyncFunction("getStatus") {
      val store = BackupStore(context)
      val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
      mapOf(
        "running" to AutoBackupWorker.running.get(),
        "batteryExempt" to power.isIgnoringBatteryOptimizations(context.packageName),
        "notificationsEnabled" to NotificationManagerCompat.from(context).areNotificationsEnabled(),
        "lastRunAt" to store.lastRunAt.toDouble(),
        "lastResult" to store.lastResult,
      )
    }

    /** '배터리 사용량 최적화 제외' 확인 창. 제외해야 앱을 오래 안 열어도 OS가 백업을 미루지 않는다. */
    AsyncFunction("requestBatteryExemption") {
      @SuppressLint("BatteryLife")
      val intent = Intent(
        Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
        Uri.parse("package:${context.packageName}"),
      )
      val activity = appContext.currentActivity
      if (activity != null) activity.startActivity(intent)
      else context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }
  }
}
