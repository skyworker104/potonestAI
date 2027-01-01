package com.photonest.autobackup

import android.content.ContentUris
import android.content.Context
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import java.io.InputStream

data class MediaItem(
  val id: Long,
  val name: String,
  val mime: String,
  val isVideo: Boolean,
  val takenMs: Long,
  val modifiedMs: Long,
) {
  val uri: Uri
    get() = ContentUris.withAppendedId(
      if (isVideo) MediaStore.Video.Media.EXTERNAL_CONTENT_URI
      else MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
      id,
    )
}

object MediaScanner {
  /** 백업 범위 안에서 아직 처리하지 않은 사진·동영상, 최신순. 목록만 읽으므로 가볍다. */
  fun pending(context: Context, cfg: BackupConfig, done: Set<Long>): List<MediaItem> {
    val files = MediaStore.Files.getContentUri("external")
    val cols = arrayOf(
      MediaStore.MediaColumns._ID,
      MediaStore.MediaColumns.DISPLAY_NAME,
      MediaStore.MediaColumns.MIME_TYPE,
      MediaStore.Files.FileColumns.MEDIA_TYPE,
      MediaStore.Images.Media.DATE_TAKEN,
      MediaStore.MediaColumns.DATE_MODIFIED,
    )
    var where = "${MediaStore.Files.FileColumns.MEDIA_TYPE} IN " +
      "(${MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE}, ${MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO})"
    if (cfg.albumIds.isNotEmpty()) {
      where += " AND ${MediaStore.Images.Media.BUCKET_ID} IN (${cfg.albumIds.joinToString(",") { "?" }})"
    }
    val items = ArrayList<MediaItem>()
    context.contentResolver.query(files, cols, where, cfg.albumIds.toTypedArray(), null)?.use { c ->
      while (c.moveToNext()) {
        val isVideo = c.getInt(3) == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO
        val modified = c.getLong(5) * 1000
        items += MediaItem(
          id = c.getLong(0),
          name = c.getString(1) ?: continue,
          mime = c.getString(2) ?: if (isVideo) "video/mp4" else "image/jpeg",
          isVideo = isVideo,
          takenMs = c.getLong(4).takeIf { it > 0 } ?: modified,
          modifiedMs = modified,
        )
      }
    }
    items.sortByDescending { it.takenMs }
    val scoped = if (cfg.recentCount > 0) items.take(cfg.recentCount) else items
    return scoped.filter { it.id !in done }
  }

  /** 원본 그대로(촬영 위치 포함) 연다. 위치 권한이 없으면 일반 방식으로. */
  fun open(context: Context, item: MediaItem): InputStream? {
    val resolver = context.contentResolver
    if (Build.VERSION.SDK_INT >= 29) {
      try {
        return resolver.openInputStream(MediaStore.setRequireOriginal(item.uri))
      } catch (_: SecurityException) {
      } catch (_: UnsupportedOperationException) {
      }
    }
    return resolver.openInputStream(item.uri)
  }
}
