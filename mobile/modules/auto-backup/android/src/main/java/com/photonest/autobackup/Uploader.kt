package com.photonest.autobackup

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

enum class UploadResult { SAVED, DUPLICATE, UNSUPPORTED, ERROR }

/** 사진 파일 자체를 읽지 못함 — 네트워크 끊김과 구분한다. */
class SourceException(cause: Throwable?) : Exception(cause)

class Uploader(private val context: Context, private val serverUrl: String) {
  @Volatile private var current: HttpURLConnection? = null

  /** 진행 중인 전송을 끊는다(와이파이를 벗어나 작업이 멈출 때). */
  fun abort() {
    try { current?.disconnect() } catch (_: Exception) {}
  }

  /** 집 서버인지 확인 — 다른 와이파이에서 같은 IP를 쓰는 기기에 사진을 보내지 않도록 응답 내용까지 본다. */
  fun serverReachable(): Boolean {
    var conn: HttpURLConnection? = null
    return try {
      conn = URL("$serverUrl/api/status").openConnection() as HttpURLConnection
      conn.connectTimeout = 4000
      conn.readTimeout = 8000
      conn.instanceFollowRedirects = false
      conn.responseCode == 200 &&
        JSONObject(conn.inputStream.bufferedReader().use { it.readText() }).has("indexing")
    } catch (_: Exception) {
      false
    } finally {
      conn?.disconnect()
    }
  }

  /** 서버에 이미 있는 항목의 id. 확인하지 못하면(예전 서버·연결 문제) 빈 목록 — 평소처럼 올리면 된다. */
  fun alreadyOnServer(items: List<MediaItem>): Set<Long> {
    val hashes = items.mapNotNull { item -> MediaScanner.contentHash(context, item)?.let { item.id to it } }
    if (hashes.isEmpty()) return emptySet()
    var conn: HttpURLConnection? = null
    return try {
      conn = URL("$serverUrl/api/upload/check").openConnection() as HttpURLConnection
      current = conn
      conn.requestMethod = "POST"
      conn.doOutput = true
      conn.connectTimeout = 10_000
      conn.readTimeout = 30_000
      conn.setRequestProperty("Content-Type", "application/json")
      val body = JSONObject().put("hashes", JSONArray(hashes.map { it.second })).toString()
      conn.outputStream.use { it.write(body.toByteArray()) }
      if (conn.responseCode != 200) return emptySet()
      val found = JSONObject(conn.inputStream.bufferedReader().use { it.readText() }).getJSONArray("exists")
      val known = (0 until found.length()).mapTo(HashSet()) { found.getString(it) }
      hashes.filter { it.second in known }.mapTo(HashSet()) { it.first }
    } catch (_: Exception) {
      emptySet()
    } finally {
      current = null
      conn?.disconnect()
    }
  }

  /** 한 장을 메모리에 올리지 않고 흘려보낸다. 네트워크 문제면 IOException. */
  fun upload(item: MediaItem, device: String): UploadResult {
    val input = try {
      MediaScanner.open(context, item) ?: throw SourceException(null)
    } catch (e: SourceException) {
      throw e
    } catch (e: Exception) {
      throw SourceException(e)
    }
    input.use { src ->
      val boundary = "photonest-${UUID.randomUUID()}"
      val conn = URL("$serverUrl/api/upload").openConnection() as HttpURLConnection
      current = conn
      try {
        conn.requestMethod = "POST"
        conn.doOutput = true
        conn.connectTimeout = 10_000
        conn.readTimeout = 180_000 // 큰 동영상은 서버가 해시를 계산하느라 늦게 답한다
        conn.setChunkedStreamingMode(64 * 1024)
        conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
        val name = item.name.replace(Regex("[\"\\r\\n]"), "_")
        val meta = JSONObject().put(name, item.modifiedMs).toString()
        conn.outputStream.use { out ->
          fun text(s: String) = out.write(s.toByteArray(Charsets.UTF_8))
          fun field(key: String, value: String) =
            text("--$boundary\r\nContent-Disposition: form-data; name=\"$key\"\r\n\r\n$value\r\n")
          field("device", device)
          field("meta", meta)
          text(
            "--$boundary\r\nContent-Disposition: form-data; name=\"files\"; filename=\"$name\"\r\n" +
              "Content-Type: ${item.mime}\r\n\r\n"
          )
          val buf = ByteArray(64 * 1024)
          while (true) {
            val n = try { src.read(buf) } catch (e: IOException) { throw SourceException(e) }
            if (n < 0) break
            out.write(buf, 0, n)
          }
          text("\r\n--$boundary--\r\n")
        }
        if (conn.responseCode !in 200..299) return UploadResult.ERROR
        val body = conn.inputStream.bufferedReader().use { it.readText() }
        val status = try {
          JSONObject(body).getJSONArray("results").getJSONObject(0).getString("status")
        } catch (_: Exception) {
          "error"
        }
        return when (status) {
          "saved" -> UploadResult.SAVED
          "duplicate" -> UploadResult.DUPLICATE
          "unsupported" -> UploadResult.UNSUPPORTED
          else -> UploadResult.ERROR
        }
      } finally {
        current = null
        conn.disconnect()
      }
    }
  }
}
