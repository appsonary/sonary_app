const fs = require('fs');
const path = require('path');
const {
  withAndroidManifest,
  withMainApplication,
  withDangerousMod,
  AndroidConfig,
} = require('@expo/config-plugins');

const STREAM_PROXY_PACKAGE_IMPORT = 'import com.sonarypro.app.streamproxy.SonaryStreamProxyPackage';
const NETWORK_SECURITY_CONFIG_REF = '@xml/sonary_network_security_config';

const NETWORK_SECURITY_CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="false" />
  <domain-config cleartextTrafficPermitted="true">
    <domain includeSubdomains="false">127.0.0.1</domain>
    <domain includeSubdomains="false">localhost</domain>
  </domain-config>
</network-security-config>
`;

// Preserva cleartext para Metro Bundler em LAN/10.0.2.2 apenas na variante debug (APK release usa main/)
const DEBUG_NETWORK_SECURITY_CONFIG_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <base-config cleartextTrafficPermitted="true" />
</network-security-config>
`;

const KOTLIN_FILES = {
  'SonaryHeadCacheStore.kt': `package com.sonarypro.app.streamproxy

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

data class HeadCacheEntry(
  val videoId: String,
  val headFile: File,
  val headSize: Long,
  val contentLength: Long,
  val mimeType: String,
  val lastUsedAt: Long,
)

data class HeadCacheStats(
  val count: Int,
  val totalBytes: Long,
  val maxBytes: Long,
)

data class HeadCachePutResult(
  val stored: Boolean,
  val evictedIds: List<String> = emptyList(),
)

class SonaryHeadCacheStore(context: Context) {
  companion object {
    const val MAX_CACHE_BYTES = 30L * 1024L * 1024L // 30 MB
    const val MIN_HEAD_BYTES = 16 * 1024 // 16 KB
    const val HEAD_CHUNK_SIZE = 163_840 // 160 KB (~10s @ 128 kbps)
    private const val STALE_PART_MS = 5L * 60L * 1000L
    private val SAFE_ID_REGEX = Regex("^[a-zA-Z0-9_-]{4,64}$")

    fun sanitizeId(videoId: String?): String? {
      val trimmed = videoId?.trim() ?: return null
      return if (SAFE_ID_REGEX.matches(trimmed)) trimmed else null
    }

    fun isValidMp4Head(data: ByteArray, length: Int): Boolean {
      if (length < MIN_HEAD_BYTES || data.size < length || length < 8) return false
      return data[4] == 'f'.code.toByte() &&
        data[5] == 't'.code.toByte() &&
        data[6] == 'y'.code.toByte() &&
        data[7] == 'p'.code.toByte()
    }
  }

  private val cacheDir = File(context.applicationContext.cacheDir, "head_cache")
  private val lock = Any()

  private fun ensureDir() {
    if (!cacheDir.exists()) {
      cacheDir.mkdirs()
    }
  }

  private fun headFileFor(safeId: String): File = File(cacheDir, "$safeId.head")
  private fun metaFileFor(safeId: String): File = File(cacheDir, "$safeId.meta")

  fun has(videoId: String): Boolean {
    val safeId = sanitizeId(videoId) ?: return false
    synchronized(lock) {
      val headFile = headFileFor(safeId)
      return headFile.exists() && headFile.length() >= MIN_HEAD_BYTES
    }
  }

  fun get(videoId: String, touch: Boolean = true): HeadCacheEntry? {
    val safeId = sanitizeId(videoId) ?: return null
    synchronized(lock) {
      val headFile = headFileFor(safeId)
      if (!headFile.exists()) return null
      val headSize = headFile.length()
      if (headSize < MIN_HEAD_BYTES) {
        removeLocked(safeId)
        return null
      }

      val meta = readMetaLocked(safeId, headSize, headFile.lastModified())
      val now = System.currentTimeMillis()
      val updated = if (touch) {
        headFile.setLastModified(now)
        writeMetaLocked(
          safeId = safeId,
          headSize = headSize,
          contentLength = meta.contentLength,
          mimeType = meta.mimeType,
          lastUsedAt = now,
        )
        meta.copy(lastUsedAt = now)
      } else {
        meta
      }
      return updated
    }
  }

  fun put(
    videoId: String,
    data: ByteArray,
    length: Int,
    contentLength: Long,
    mimeType: String = "audio/mp4",
  ): HeadCachePutResult {
    val safeId = sanitizeId(videoId) ?: return HeadCachePutResult(false)
    if (!isValidMp4Head(data, length)) return HeadCachePutResult(false)

    synchronized(lock) {
      ensureDir()
      val partFile = File(cacheDir, "$safeId.part")
      val targetFile = headFileFor(safeId)

      try {
        FileOutputStream(partFile).use { fos ->
          fos.write(data, 0, length)
          fos.flush()
        }
        if (targetFile.exists()) {
          targetFile.delete()
        }
        if (!partFile.renameTo(targetFile)) {
          partFile.copyTo(targetFile, overwrite = true)
          partFile.delete()
        }

        val now = System.currentTimeMillis()
        targetFile.setLastModified(now)
        writeMetaLocked(
          safeId = safeId,
          headSize = length.toLong(),
          contentLength = contentLength,
          mimeType = mimeType.ifBlank { "audio/mp4" },
          lastUsedAt = now,
        )
        val evictedIds = evictIfNeededLocked(protectedId = safeId)
        return HeadCachePutResult(stored = true, evictedIds = evictedIds)
      } catch (_: Throwable) {
        partFile.delete()
        return HeadCachePutResult(false)
      }
    }
  }

  fun remove(videoId: String) {
    val safeId = sanitizeId(videoId) ?: return
    synchronized(lock) {
      removeLocked(safeId)
    }
  }

  fun clear() {
    synchronized(lock) {
      if (!cacheDir.exists()) return
      cacheDir.listFiles()?.forEach { file ->
        try {
          file.delete()
        } catch (_: Throwable) {
        }
      }
    }
  }

  fun listCachedIds(): List<String> {
    synchronized(lock) {
      if (!cacheDir.exists()) return emptyList()
      val ids = mutableListOf<String>()
      cacheDir.listFiles()?.forEach { file ->
        if (file.isFile && file.name.endsWith(".head") && file.length() >= MIN_HEAD_BYTES) {
          val id = file.name.removeSuffix(".head")
          if (sanitizeId(id) != null) {
            ids.add(id)
          }
        }
      }
      return ids
    }
  }

  fun getStats(): HeadCacheStats {
    synchronized(lock) {
      if (!cacheDir.exists()) {
        return HeadCacheStats(count = 0, totalBytes = 0L, maxBytes = MAX_CACHE_BYTES)
      }
      var count = 0
      var totalBytes = 0L
      cacheDir.listFiles()?.forEach { file ->
        if (file.isFile && file.name.endsWith(".head") && file.length() >= MIN_HEAD_BYTES) {
          count += 1
          totalBytes += file.length()
        }
      }
      return HeadCacheStats(count = count, totalBytes = totalBytes, maxBytes = MAX_CACHE_BYTES)
    }
  }

  private fun removeLocked(safeId: String) {
    try { headFileFor(safeId).delete() } catch (_: Throwable) {}
    try { metaFileFor(safeId).delete() } catch (_: Throwable) {}
    try { File(cacheDir, "$safeId.part").delete() } catch (_: Throwable) {}
    try { File(cacheDir, "$safeId.meta.part").delete() } catch (_: Throwable) {}
  }

  private fun readMetaLocked(safeId: String, headSize: Long, fallbackLastUsedAt: Long): HeadCacheEntry {
    val headFile = headFileFor(safeId)
    val metaFile = metaFileFor(safeId)
    if (metaFile.exists()) {
      try {
        val json = JSONObject(metaFile.readText(Charsets.UTF_8))
        val storedLen = json.optLong("contentLength", -1L)
        val storedMime = json.optString("mimeType", "audio/mp4").ifBlank { "audio/mp4" }
        val storedUsed = json.optLong("lastUsedAt", fallbackLastUsedAt)
        return HeadCacheEntry(
          videoId = safeId,
          headFile = headFile,
          headSize = headSize,
          contentLength = storedLen,
          mimeType = storedMime,
          lastUsedAt = if (storedUsed > 0L) storedUsed else fallbackLastUsedAt,
        )
      } catch (_: Throwable) {
      }
    }
    return HeadCacheEntry(
      videoId = safeId,
      headFile = headFile,
      headSize = headSize,
      contentLength = -1L,
      mimeType = "audio/mp4",
      lastUsedAt = fallbackLastUsedAt,
    )
  }

  private fun writeMetaLocked(
    safeId: String,
    headSize: Long,
    contentLength: Long,
    mimeType: String,
    lastUsedAt: Long,
  ) {
    val metaPart = File(cacheDir, "$safeId.meta.part")
    val metaTarget = metaFileFor(safeId)
    try {
      val json = JSONObject().apply {
        put("videoId", safeId)
        put("headSize", headSize)
        put("contentLength", contentLength)
        put("mimeType", mimeType)
        put("lastUsedAt", lastUsedAt)
      }
      metaPart.writeText(json.toString(), Charsets.UTF_8)
      if (metaTarget.exists()) {
        metaTarget.delete()
      }
      if (!metaPart.renameTo(metaTarget)) {
        metaPart.copyTo(metaTarget, overwrite = true)
        metaPart.delete()
      }
    } catch (_: Throwable) {
      metaPart.delete()
    }
  }

  private fun evictIfNeededLocked(protectedId: String?): List<String> {
    val now = System.currentTimeMillis()
    val entries = mutableListOf<HeadCacheEntry>()
    val evictedIds = mutableListOf<String>()
    var totalBytes = 0L

    cacheDir.listFiles()?.forEach { file ->
      if (!file.isFile) return@forEach
      if (file.name.endsWith(".part")) {
        if (now - file.lastModified() > STALE_PART_MS) {
          file.delete()
        }
        return@forEach
      }
      if (file.name.endsWith(".head")) {
        val id = file.name.removeSuffix(".head")
        val size = file.length()
        if (size < MIN_HEAD_BYTES || sanitizeId(id) == null) {
          file.delete()
          metaFileFor(id).delete()
          if (sanitizeId(id) != null) {
            evictedIds.add(id)
          }
          return@forEach
        }
        totalBytes += size
        entries.add(readMetaLocked(id, size, file.lastModified()))
      }
    }

    if (totalBytes <= MAX_CACHE_BYTES) return evictedIds

    entries.sortBy { it.lastUsedAt }
    for (entry in entries) {
      if (totalBytes <= MAX_CACHE_BYTES) break
      if (entry.videoId == protectedId) continue
      removeLocked(entry.videoId)
      evictedIds.add(entry.videoId)
      totalBytes -= entry.headSize
    }
    return evictedIds
  }
}
`,

  'SonaryStreamProxyServer.kt': `package com.sonarypro.app.streamproxy

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.URL
import java.util.UUID

data class TailStreamInfo(
  val videoId: String,
  val streamUrl: String,
  val headers: Map<String, String>,
  val contentLength: Long,
  val providedAt: Long = System.currentTimeMillis(),
)

data class PrefetchResult(
  val cached: Boolean,
  val sizeBytes: Int,
  val evictedIds: List<String> = emptyList(),
)

/**
 * Telemetria por requisição do proxy (somente Modo Desenvolvedor).
 * Timestamps em System.currentTimeMillis() para correlação direta com Date.now() do JS.
 */
class ProxyRequestTrace(val acceptedAt: Long) {
  var videoId: String = ""
  var method: String = ""
  var rangeHeader: String? = null
  var branch: String = "pending"
  var status: Int = 0
  var firstByteAt: Long = 0L
  var headBytes: Long = 0L
  var totalBytes: Long = 0L
  var tailWaitStartAt: Long = 0L
  var tailReadyAt: Long = 0L
  var upstreamStartAt: Long = 0L
  var upstreamResponseAt: Long = 0L
  var upstreamStatus: Int = 0
  var endedAt: Long = 0L
  var error: String? = null
}

class SonaryStreamProxyServer(
  private val store: SonaryHeadCacheStore,
  private val onNeedTailStream: ((videoId: String, forceRefresh: Boolean) -> Unit)? = null,
) {
  companion object {
    private const val TAIL_AWAIT_TIMEOUT_MS = 16_000L
    private const val DIRECT_TAIL_AWAIT_TIMEOUT_MS = 7_500L
    private const val TAIL_CACHE_TTL_MS = 55L * 60L * 1000L // 55 min (< 1h do streamCache JS)
    private const val FAILED_TAIL_TTL_MS = 15_000L
    private const val MISMATCHED_HEAD_TTL_MS = 15_000L
    private const val CONNECT_TIMEOUT_MS = 7_000
    private const val READ_TIMEOUT_MS = 8_000
    private const val STREAM_BUFFER_BYTES = 16 * 1024
    private const val MAX_TAIL_CONTINUATIONS = 16
    private const val MAX_UPSTREAM_IO_RETRIES = 2
    private const val HTTP_RANGE_NOT_SATISFIABLE = 416
    private const val REQUEST_LOG_MAX = 60
    private val RANGE_REGEX = Regex("^bytes=(\\\\d+)-(\\\\d*)$", RegexOption.IGNORE_CASE)
    private val CONTENT_RANGE_TOTAL_REGEX = Regex("/(\\\\d+)$")
  }

  private class ClientDisconnectedException(cause: Throwable) : IOException(cause)

  private data class CopyStreamResult(
    val written: Long,
    val upstreamError: Throwable? = null,
  )

  private class TailSlot(
    var deferred: CompletableDeferred<TailStreamInfo> = CompletableDeferred(),
    var resolvedInfo: TailStreamInfo? = null,
    var failure: Throwable? = null,
    var updatedAt: Long = System.currentTimeMillis(),
  )

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val serverLock = Any()
  private val tailLock = Any()
  private val mismatchedHeadAt = HashMap<String, Long>()

  @Volatile
  private var serverSocket: ServerSocket? = null

  @Volatile
  var port: Int = 0
    private set

  @Volatile
  var sessionToken: String = UUID.randomUUID().toString()
    private set

  val isRunning: Boolean
    get() = serverSocket?.let { !it.isClosed } == true && port > 0

  private val tailSlots = HashMap<String, TailSlot>()

  @Volatile
  var requestLogEnabled: Boolean = false

  private val requestLogLock = Any()
  private val requestLog = ArrayDeque<ProxyRequestTrace>()

  private fun recordTrace(trace: ProxyRequestTrace) {
    synchronized(requestLogLock) {
      requestLog.addLast(trace)
      while (requestLog.size > REQUEST_LOG_MAX) {
        requestLog.removeFirst()
      }
    }
  }

  fun getRequestLogSnapshot(): List<ProxyRequestTrace> {
    synchronized(requestLogLock) {
      return requestLog.toList()
    }
  }

  fun clearRequestLog() {
    synchronized(requestLogLock) {
      requestLog.clear()
    }
  }

  fun start(): Pair<Int, String> {
    synchronized(serverLock) {
      if (isRunning) {
        return Pair(port, sessionToken)
      }
      val loopback = InetAddress.getByName("127.0.0.1")
      val socket = ServerSocket(0, 50, loopback)
      serverSocket = socket
      port = socket.localPort
      sessionToken = UUID.randomUUID().toString()

      scope.launch {
        acceptLoop(socket)
      }
      return Pair(port, sessionToken)
    }
  }

  fun stop() {
    synchronized(serverLock) {
      try {
        serverSocket?.close()
      } catch (_: Throwable) {
      }
      serverSocket = null
      port = 0
    }
    synchronized(tailLock) {
      tailSlots.values.forEach { slot ->
        if (!slot.deferred.isCompleted) {
          slot.deferred.cancel()
        }
      }
      tailSlots.clear()
    }
    scope.cancel()
  }

  fun prepareTailStream(videoId: String) {
    val safeId = SonaryHeadCacheStore.sanitizeId(videoId) ?: return
    synchronized(tailLock) {
      val prev = tailSlots[safeId]
      // Nunca cancela um deferred pendente que o ExoPlayer já pode estar aguardando
      if (prev != null && !prev.deferred.isCompleted) {
        return
      }
      tailSlots[safeId] = TailSlot()
    }
  }

  fun provideTailStream(
    videoId: String,
    streamUrl: String,
    headersJson: String?,
    contentLength: Long,
  ): Boolean {
    val safeId = SonaryHeadCacheStore.sanitizeId(videoId) ?: return false
    val existingEntry = store.get(safeId, touch = false)
    var headValid = true
    if (
      existingEntry != null &&
      existingEntry.contentLength > 0L &&
      contentLength > 0L &&
      existingEntry.contentLength != contentLength
    ) {
      store.remove(safeId)
      headValid = false
    }

    val info = TailStreamInfo(
      videoId = safeId,
      streamUrl = streamUrl,
      headers = parseHeadersJson(headersJson),
      contentLength = contentLength,
    )
    synchronized(tailLock) {
      val slot = tailSlots.getOrPut(safeId) { TailSlot() }
      slot.resolvedInfo = info
      slot.failure = null
      slot.updatedAt = info.providedAt
      if (!slot.deferred.isCompleted) {
        slot.deferred.complete(info)
      } else {
        slot.deferred = CompletableDeferred(info)
      }
    }
    return headValid
  }

  fun failTailStream(videoId: String, reason: String?) {
    val safeId = SonaryHeadCacheStore.sanitizeId(videoId) ?: return
    val err = IllegalStateException(reason?.ifBlank { null } ?: "Tail stream unavailable")
    synchronized(tailLock) {
      val slot = tailSlots.getOrPut(safeId) { TailSlot() }
      slot.resolvedInfo = null
      slot.failure = err
      slot.updatedAt = System.currentTimeMillis()
      if (!slot.deferred.isCompleted) {
        slot.deferred.completeExceptionally(err)
      } else {
        slot.deferred = CompletableDeferred<TailStreamInfo>().apply {
          completeExceptionally(err)
        }
      }
    }
  }

  fun invalidateTailCache() {
    synchronized(tailLock) {
      val iter = tailSlots.entries.iterator()
      while (iter.hasNext()) {
        val entry = iter.next()
        if (entry.value.deferred.isCompleted) {
          iter.remove()
        }
      }
    }
  }

  fun clearTailState() {
    synchronized(tailLock) {
      tailSlots.values.forEach { slot ->
        if (!slot.deferred.isCompleted) {
          slot.deferred.completeExceptionally(IllegalStateException("Cache cleared"))
        }
      }
      tailSlots.clear()
      mismatchedHeadAt.clear()
    }
  }

  fun prefetchHead(
    videoId: String,
    streamUrl: String,
    headersJson: String?,
    contentLength: Long,
  ): PrefetchResult {
    val safeId = SonaryHeadCacheStore.sanitizeId(videoId) ?: return PrefetchResult(false, 0)
    val existing = store.get(safeId, touch = false)
    if (existing != null) {
      return PrefetchResult(true, existing.headSize.toInt())
    }

    val headers = parseHeadersJson(headersJson)
    var conn: HttpURLConnection? = null
    try {
      conn = openUpstreamConnection(
        streamUrl = streamUrl,
        headers = headers,
        rangeHeader = "bytes=0-\${SonaryHeadCacheStore.HEAD_CHUNK_SIZE - 1}",
      )
      val status = conn.responseCode
      if (status != HttpURLConnection.HTTP_PARTIAL && status != HttpURLConnection.HTTP_OK) {
        return PrefetchResult(false, 0)
      }

      val mimeType = (conn.contentType ?: "audio/mp4").substringBefore(';').trim().ifBlank { "audio/mp4" }
      val contentRangeHeader = conn.getHeaderField("Content-Range")
      val parsedTotal = parseContentRangeTotal(contentRangeHeader)
      val resolvedTotal = when {
        parsedTotal > 0L -> parsedTotal
        contentLength > 0L -> contentLength
        status == HttpURLConnection.HTTP_OK && conn.contentLengthLongCompat() > 0L -> conn.contentLengthLongCompat()
        else -> -1L
      }

      val baos = ByteArrayOutputStream(SonaryHeadCacheStore.HEAD_CHUNK_SIZE)
      val buf = ByteArray(STREAM_BUFFER_BYTES)
      conn.inputStream.use { input ->
        while (baos.size() < SonaryHeadCacheStore.HEAD_CHUNK_SIZE) {
          val remaining = SonaryHeadCacheStore.HEAD_CHUNK_SIZE - baos.size()
          val toRead = minOf(buf.size, remaining)
          val n = input.read(buf, 0, toRead)
          if (n <= 0) break
          baos.write(buf, 0, n)
        }
      }

      val bytes = baos.toByteArray()
      val putRes = store.put(
        videoId = safeId,
        data = bytes,
        length = bytes.size,
        contentLength = resolvedTotal,
        mimeType = mimeType,
      )
      return if (putRes.stored) {
        PrefetchResult(true, bytes.size, putRes.evictedIds)
      } else {
        PrefetchResult(false, 0)
      }
    } catch (_: Throwable) {
      return PrefetchResult(false, 0)
    } finally {
      try {
        conn?.disconnect()
      } catch (_: Throwable) {
      }
    }
  }

  private suspend fun acceptLoop(socket: ServerSocket) {
    while (scope.isActive && !socket.isClosed) {
      try {
        val client = socket.accept()
        scope.launch {
          handleClient(client)
        }
      } catch (_: Throwable) {
        if (socket.isClosed) break
      }
    }
  }

  private data class ParsedRequest(
    val method: String,
    val videoId: String,
    val token: String?,
    val rangeStart: Long?,
    val rangeEnd: Long?,
    val hasRangeHeader: Boolean,
    val rawRangeHeader: String? = null,
  )

  private suspend fun handleClient(client: Socket) {
    val trace = if (requestLogEnabled) ProxyRequestTrace(System.currentTimeMillis()) else null
    client.soTimeout = READ_TIMEOUT_MS
    try {
      client.use { sock ->
        val input = BufferedInputStream(sock.getInputStream())
        val output = BufferedOutputStream(sock.getOutputStream())
        val req = readHttpRequest(input)
        if (req == null) {
          trace?.branch = "error"
          trace?.status = 400
          writeError(output, 400, "Bad Request")
          return
        }
        trace?.method = req.method
        trace?.videoId = req.videoId
        trace?.rangeHeader = req.rawRangeHeader

        if (req.token == null || req.token != sessionToken) {
          trace?.branch = "error"
          trace?.status = 403
          writeError(output, 403, "Forbidden")
          return
        }

        if (req.method != "GET" && req.method != "HEAD") {
          trace?.branch = "error"
          trace?.status = 405
          writeError(output, 405, "Method Not Allowed")
          return
        }

        val safeId = SonaryHeadCacheStore.sanitizeId(req.videoId)
        if (safeId == null) {
          trace?.branch = "error"
          trace?.status = 400
          writeError(output, 400, "Invalid ID")
          return
        }

        val startOffset = req.rangeStart ?: 0L
        val entry = store.get(safeId, touch = true)
        val isClientDisconnected: () -> Boolean = { isClientSocketDisconnected(sock, input) }

        if (entry != null && startOffset < entry.headSize) {
          serveHeadAndTail(
            entry = entry,
            req = req,
            startOffset = startOffset,
            output = output,
            isClientDisconnected = isClientDisconnected,
            trace = trace,
          )
        } else {
          serveDirectTail(
            videoId = safeId,
            req = req,
            output = output,
            isClientDisconnected = isClientDisconnected,
            trace = trace,
          )
        }
      }
    } catch (err: Throwable) {
      // Socket closed by ExoPlayer (seek/skip/stop) or upstream abort
      if (trace != null && trace.error == null) {
        trace.error = err.javaClass.simpleName
      }
    } finally {
      if (trace != null) {
        trace.endedAt = System.currentTimeMillis()
        recordTrace(trace)
      }
    }
  }

  private fun isClientSocketDisconnected(sock: Socket, input: BufferedInputStream): Boolean {
    if (sock.isClosed || sock.isOutputShutdown || sock.isInputShutdown) return true
    val prevTimeout = try { sock.soTimeout } catch (_: Throwable) { READ_TIMEOUT_MS }
    return try {
      sock.soTimeout = 1
      input.mark(1)
      val b = input.read()
      if (b == -1) {
        true
      } else {
        input.reset()
        false
      }
    } catch (_: SocketTimeoutException) {
      false
    } catch (_: Throwable) {
      true
    } finally {
      try { sock.soTimeout = prevTimeout } catch (_: Throwable) {}
    }
  }

  private suspend fun serveHeadAndTail(
    entry: HeadCacheEntry,
    req: ParsedRequest,
    startOffset: Long,
    output: OutputStream,
    isClientDisconnected: () -> Boolean,
    trace: ProxyRequestTrace? = null,
  ) {
    val headBytes = FileInputStream(entry.headFile).use { it.readBytes() }
    val headLen = headBytes.size.toLong()
    if (headLen < SonaryHeadCacheStore.MIN_HEAD_BYTES) {
      store.remove(entry.videoId)
      serveDirectTail(entry.videoId, req, output, isClientDisconnected, trace)
      return
    }

    val knownTotal = entry.contentLength.takeIf { it >= headLen } ?: -1L
    if (
      startOffset >= headLen ||
      (knownTotal <= 0L && req.hasRangeHeader && (startOffset > 0L || req.rangeEnd != null))
    ) {
      serveDirectTail(entry.videoId, req, output, isClientDisconnected, trace)
      return
    }
    trace?.branch = "head"
    val effectiveEnd = when {
      req.rangeEnd != null && knownTotal > 0L -> minOf(req.rangeEnd, knownTotal - 1L)
      req.rangeEnd != null -> req.rangeEnd
      knownTotal > 0L -> knownTotal - 1L
      else -> -1L
    }

    if (effectiveEnd >= 0L && effectiveEnd < startOffset) {
      trace?.status = 416
      writeError(output, 416, "Range Not Satisfiable")
      return
    }

    val headers = StringBuilder()
    trace?.status = if (req.hasRangeHeader && effectiveEnd >= 0L && knownTotal > 0L) 206 else 200
    if (req.hasRangeHeader && effectiveEnd >= 0L && knownTotal > 0L) {
      val contentLen = effectiveEnd - startOffset + 1L
      headers.append("HTTP/1.1 206 Partial Content\\r\\n")
      headers.append("Content-Type: \${entry.mimeType}\\r\\n")
      headers.append("Accept-Ranges: bytes\\r\\n")
      headers.append("Content-Range: bytes \$startOffset-\$effectiveEnd/\$knownTotal\\r\\n")
      headers.append("Content-Length: \$contentLen\\r\\n")
      headers.append("Connection: close\\r\\n\\r\\n")
    } else if (knownTotal > 0L && !req.hasRangeHeader) {
      headers.append("HTTP/1.1 200 OK\\r\\n")
      headers.append("Content-Type: \${entry.mimeType}\\r\\n")
      headers.append("Accept-Ranges: bytes\\r\\n")
      headers.append("Content-Length: \$knownTotal\\r\\n")
      headers.append("Connection: close\\r\\n\\r\\n")
    } else {
      headers.append("HTTP/1.1 200 OK\\r\\n")
      headers.append("Content-Type: \${entry.mimeType}\\r\\n")
      headers.append("Accept-Ranges: bytes\\r\\n")
      headers.append("Connection: close\\r\\n\\r\\n")
    }

    output.write(headers.toString().toByteArray(Charsets.US_ASCII))
    if (req.method == "HEAD") {
      output.flush()
      return
    }

    val headEndExclusive = if (effectiveEnd >= 0L) {
      minOf(headLen, effectiveEnd + 1L)
    } else {
      headLen
    }
    val headChunkWriteLen = (headEndExclusive - startOffset).toInt()
    if (headChunkWriteLen > 0) {
      output.write(headBytes, startOffset.toInt(), headChunkWriteLen)
      output.flush()
      if (trace != null) {
        if (trace.firstByteAt == 0L) trace.firstByteAt = System.currentTimeMillis()
        trace.headBytes = headChunkWriteLen.toLong()
        trace.totalBytes += headChunkWriteLen.toLong()
      }
    }

    // Se o range pedido já foi satisfeito inteiramente pelo head, encerra sem abrir cauda
    if (effectiveEnd >= 0L && effectiveEnd < headLen) {
      return
    }

    if (isClientDisconnected()) return

    // Aguarda URL fresca da cauda enviada em paralelo pelo JS
    trace?.tailWaitStartAt = System.currentTimeMillis()
    val tailInfo = try {
      awaitTailStream(entry.videoId)
    } catch (err: Throwable) {
      trace?.error = "tail_unavailable:" + err.javaClass.simpleName
      return
    }
    trace?.tailReadyAt = System.currentTimeMillis()

    // Valida integridade de contentLength antes da emenda
    if (knownTotal > 0L && tailInfo.contentLength > 0L && knownTotal != tailInfo.contentLength) {
      trace?.error = "length_mismatch"
      store.remove(entry.videoId)
      synchronized(tailLock) {
        mismatchedHeadAt[entry.videoId] = System.currentTimeMillis()
      }
      return
    }

    val finalEnd = when {
      effectiveEnd >= 0L -> effectiveEnd
      tailInfo.contentLength > 0L -> tailInfo.contentLength - 1L
      else -> -1L
    }

    pipeUpstreamRange(
      videoId = entry.videoId,
      tailInfo = tailInfo,
      initialStart = headLen,
      requestedEnd = finalEnd,
      expectedTotalLength = knownTotal,
      output = output,
      isClientDisconnected = isClientDisconnected,
      trace = trace,
    )
  }

  private suspend fun serveDirectTail(
    videoId: String,
    req: ParsedRequest,
    output: OutputStream,
    isClientDisconnected: () -> Boolean,
    trace: ProxyRequestTrace? = null,
  ) {
    trace?.branch = "direct"
    val startOffset = req.rangeStart ?: 0L
    if (startOffset > 0L) {
      val mismatchNow = System.currentTimeMillis()
      val hadMismatch = synchronized(tailLock) {
        val ts = mismatchedHeadAt.remove(videoId)
        ts != null && mismatchNow - ts < MISMATCHED_HEAD_TTL_MS
      }
      if (hadMismatch) {
        // Evita emendar formato diferente sobre o head antigo: força recuperação limpa do byte 0
        trace?.status = 409
        trace?.error = "head_length_mismatch"
        writeError(output, 409, "Conflict")
        return
      }
    }

    if (isClientDisconnected()) return

    trace?.tailWaitStartAt = System.currentTimeMillis()
    var tailInfo = try {
      awaitTailStream(videoId, DIRECT_TAIL_AWAIT_TIMEOUT_MS)
    } catch (err: Throwable) {
      trace?.status = 504
      trace?.error = "tail_timeout:" + err.javaClass.simpleName
      writeError(output, 504, "Gateway Timeout")
      return
    }
    trace?.tailReadyAt = System.currentTimeMillis()

    var refreshedTail = false
    var conn: HttpURLConnection? = null
    try {
      var targetEnd: Long
      var status: Int
      while (true) {
        if (isClientDisconnected()) return
        targetEnd = when {
          req.rangeEnd != null && tailInfo.contentLength > 0L -> minOf(req.rangeEnd, tailInfo.contentLength - 1L)
          req.rangeEnd != null -> req.rangeEnd
          tailInfo.contentLength > 0L -> tailInfo.contentLength - 1L
          else -> -1L
        }

        if (targetEnd >= 0L && targetEnd < startOffset) {
          trace?.status = 416
          writeError(output, 416, "Range Not Satisfiable")
          return
        }

        val rangeHeader = if (req.hasRangeHeader || startOffset > 0L || targetEnd >= 0L) {
          if (targetEnd >= 0L) "bytes=\$startOffset-\$targetEnd" else "bytes=\$startOffset-"
        } else {
          null
        }

        try {
          trace?.upstreamStartAt = System.currentTimeMillis()
          conn = openUpstreamConnection(
            streamUrl = tailInfo.streamUrl,
            headers = tailInfo.headers,
            rangeHeader = rangeHeader,
          )
          status = conn.responseCode
          trace?.upstreamResponseAt = System.currentTimeMillis()
          trace?.upstreamStatus = status
          trace?.status = status
        } catch (err: Throwable) {
          try { conn?.disconnect() } catch (_: Throwable) {}
          conn = null
          if (isClientDisconnected()) return
          if (!refreshedTail) {
            refreshedTail = true
            val fresh = requestFreshTailStream(videoId, tailInfo, forceRefresh = true, timeoutMs = DIRECT_TAIL_AWAIT_TIMEOUT_MS)
            if (fresh != null) {
              tailInfo = fresh
              continue
            }
          }
          trace?.status = 502
          trace?.error = "upstream_io:" + err.javaClass.simpleName
          writeError(output, 502, "Bad Gateway")
          return
        }

        if (status == HttpURLConnection.HTTP_OK || status == HttpURLConnection.HTTP_PARTIAL) {
          break
        }

        try { conn.disconnect() } catch (_: Throwable) {}
        conn = null
        if (isClientDisconnected()) return
        if (!refreshedTail && status != HTTP_RANGE_NOT_SATISFIABLE) {
          refreshedTail = true
          val fresh = requestFreshTailStream(videoId, tailInfo, forceRefresh = true, timeoutMs = DIRECT_TAIL_AWAIT_TIMEOUT_MS)
          if (fresh != null) {
            tailInfo = fresh
            continue
          }
        }
        trace?.error = "upstream_status"
        writeError(output, status, "Upstream Error")
        return
      }

      val activeConn = conn!!
      val mimeType = (activeConn.contentType ?: "audio/mp4").substringBefore(';').trim().ifBlank { "audio/mp4" }
      val upstreamContentRange = activeConn.getHeaderField("Content-Range")
      val upstreamTotal = parseContentRangeTotal(upstreamContentRange)
        .takeIf { it > 0L }
        ?: tailInfo.contentLength.takeIf { it > 0L }
        ?: -1L
      val upstreamLen = activeConn.contentLengthLongCompat()
      val expectedEnd = if (targetEnd >= 0L) {
        targetEnd
      } else if (upstreamTotal > 0L) {
        upstreamTotal - 1L
      } else {
        -1L
      }
      val announcedLen = when {
        expectedEnd >= startOffset -> expectedEnd - startOffset + 1L
        upstreamLen >= 0L -> upstreamLen
        else -> -1L
      }

      val statusLine = if (status == HttpURLConnection.HTTP_PARTIAL) {
        "HTTP/1.1 206 Partial Content"
      } else {
        "HTTP/1.1 200 OK"
      }

      val headers = StringBuilder()
      headers.append("\$statusLine\\r\\n")
      headers.append("Content-Type: \$mimeType\\r\\n")
      headers.append("Accept-Ranges: bytes\\r\\n")
      if (upstreamContentRange != null) {
        headers.append("Content-Range: \$upstreamContentRange\\r\\n")
      }
      if (announcedLen >= 0L) {
        headers.append("Content-Length: \$announcedLen\\r\\n")
      }
      headers.append("Connection: close\\r\\n\\r\\n")
      output.write(headers.toString().toByteArray(Charsets.US_ASCII))
      output.flush()

      if (req.method == "HEAD") {
        return
      }

      val copyRes = copyStream(
        input = activeConn.inputStream,
        output = output,
        maxBytes = announcedLen,
        trace = trace,
      )
      if (trace != null) trace.totalBytes += copyRes.written
      val nextOffset = startOffset + copyRes.written

      if (
        expectedEnd >= 0L &&
        nextOffset <= expectedEnd &&
        (copyRes.written > 0L || copyRes.upstreamError != null)
      ) {
        if (isClientDisconnected()) return
        activeConn.disconnect()
        conn = null
        pipeUpstreamRange(
          videoId = videoId,
          tailInfo = tailInfo,
          initialStart = nextOffset,
          requestedEnd = expectedEnd,
          expectedTotalLength = upstreamTotal,
          output = output,
          isClientDisconnected = isClientDisconnected,
          trace = trace,
        )
      }
    } finally {
      try {
        conn?.disconnect()
      } catch (_: Throwable) {
      }
    }
  }

  private suspend fun pipeUpstreamRange(
    videoId: String,
    tailInfo: TailStreamInfo,
    initialStart: Long,
    requestedEnd: Long,
    expectedTotalLength: Long,
    output: OutputStream,
    isClientDisconnected: () -> Boolean,
    trace: ProxyRequestTrace? = null,
  ) {
    var cursor = initialStart
    var currentTail = tailInfo
    var refreshedTail = false
    var ioRetriesForCursor = 0
    var attempts = 0

    while (attempts < MAX_TAIL_CONTINUATIONS) {
      if (requestedEnd >= 0L && cursor > requestedEnd) break
      if (isClientDisconnected()) return
      attempts += 1

      val rangeHeader = if (requestedEnd >= 0L) {
        "bytes=\$cursor-\$requestedEnd"
      } else {
        "bytes=\$cursor-"
      }

      var conn: HttpURLConnection? = null
      try {
        val isFirstUpstream = trace != null && trace.upstreamStartAt == 0L
        if (isFirstUpstream) trace?.upstreamStartAt = System.currentTimeMillis()
        conn = openUpstreamConnection(
          streamUrl = currentTail.streamUrl,
          headers = currentTail.headers,
          rangeHeader = rangeHeader,
        )
        val status = conn.responseCode
        if (isFirstUpstream) {
          trace?.upstreamResponseAt = System.currentTimeMillis()
          trace?.upstreamStatus = status
        }
        if (status != HttpURLConnection.HTTP_PARTIAL) {
          trace?.error = "tail_upstream_status_" + status
          // Nunca emenda 200 OK em uma retomada de range; só remove .head em 416
          if (status == HTTP_RANGE_NOT_SATISFIABLE && expectedTotalLength > 0L) {
            store.remove(videoId)
            evictCompletedTailSlot(videoId, currentTail)
            return
          }
          if (status == HttpURLConnection.HTTP_OK) {
            return
          }
          if (isClientDisconnected()) return
          if (!refreshedTail) {
            refreshedTail = true
            ioRetriesForCursor = 0
            val fresh = requestFreshTailStream(videoId, currentTail, forceRefresh = true, timeoutMs = DIRECT_TAIL_AWAIT_TIMEOUT_MS)
            if (
              fresh != null &&
              (expectedTotalLength <= 0L || fresh.contentLength <= 0L || fresh.contentLength == expectedTotalLength)
            ) {
              currentTail = fresh
              trace?.error = null
              continue
            }
          }
          evictCompletedTailSlot(videoId, currentTail)
          return
        }

        val cdnTotal = parseContentRangeTotal(conn.getHeaderField("Content-Range"))
        if (expectedTotalLength > 0L && cdnTotal > 0L && cdnTotal != expectedTotalLength) {
          trace?.error = "cdn_length_mismatch"
          store.remove(videoId)
          evictCompletedTailSlot(videoId, currentTail)
          return
        }

        val resolvedEnd = if (requestedEnd >= 0L) {
          requestedEnd
        } else if (cdnTotal > 0L) {
          cdnTotal - 1L
        } else {
          -1L
        }
        val remainingCap = if (resolvedEnd >= cursor) resolvedEnd - cursor + 1L else -1L
        val copyRes = copyStream(
          input = conn.inputStream,
          output = output,
          maxBytes = remainingCap,
          trace = trace,
        )
        if (copyRes.written > 0L) {
          if (trace != null) trace.totalBytes += copyRes.written
          cursor += copyRes.written
          ioRetriesForCursor = 0
        }

        if (resolvedEnd >= 0L && cursor > resolvedEnd) break

        if (copyRes.upstreamError != null) {
          trace?.error = "tail_upstream_io:" + copyRes.upstreamError.javaClass.simpleName
          if (isClientDisconnected()) return
          if (ioRetriesForCursor < MAX_UPSTREAM_IO_RETRIES) {
            ioRetriesForCursor += 1
            delay(if (ioRetriesForCursor == 1) 250L else 600L)
            continue
          }
          if (!refreshedTail) {
            refreshedTail = true
            ioRetriesForCursor = 0
            val fresh = requestFreshTailStream(videoId, currentTail, forceRefresh = true, timeoutMs = DIRECT_TAIL_AWAIT_TIMEOUT_MS)
            if (
              fresh != null &&
              (expectedTotalLength <= 0L || fresh.contentLength <= 0L || fresh.contentLength == expectedTotalLength)
            ) {
              currentTail = fresh
              trace?.error = null
              continue
            }
          }
          return
        }

        if (resolvedEnd < 0L) break
        if (copyRes.written <= 0L) {
          if (isClientDisconnected()) return
          if (ioRetriesForCursor < MAX_UPSTREAM_IO_RETRIES) {
            ioRetriesForCursor += 1
            delay(if (ioRetriesForCursor == 1) 250L else 600L)
            continue
          }
          break
        }
      } catch (_: ClientDisconnectedException) {
        return
      } catch (err: Throwable) {
        trace?.error = "tail_upstream_io:" + err.javaClass.simpleName
        if (isClientDisconnected()) return
        if (ioRetriesForCursor < MAX_UPSTREAM_IO_RETRIES) {
          ioRetriesForCursor += 1
          delay(if (ioRetriesForCursor == 1) 250L else 600L)
          continue
        }
        if (!refreshedTail) {
          refreshedTail = true
          ioRetriesForCursor = 0
          val fresh = requestFreshTailStream(videoId, currentTail, forceRefresh = true, timeoutMs = DIRECT_TAIL_AWAIT_TIMEOUT_MS)
          if (
            fresh != null &&
            (expectedTotalLength <= 0L || fresh.contentLength <= 0L || fresh.contentLength == expectedTotalLength)
          ) {
            currentTail = fresh
            trace?.error = null
            continue
          }
        }
        return
      } finally {
        try {
          conn?.disconnect()
        } catch (_: Throwable) {
        }
      }
    }
  }

  private suspend fun requestFreshTailStream(
    videoId: String,
    failedTail: TailStreamInfo,
    forceRefresh: Boolean,
    timeoutMs: Long = TAIL_AWAIT_TIMEOUT_MS,
  ): TailStreamInfo? {
    val callback = onNeedTailStream ?: run {
      evictCompletedTailSlot(videoId, failedTail)
      return null
    }
    var pendingDeferred: CompletableDeferred<TailStreamInfo>?
    var shouldRequest = false
    synchronized(tailLock) {
      val existing = tailSlots[videoId]
      if (existing != null && !existing.deferred.isCompleted) {
        pendingDeferred = existing.deferred
      } else {
        val fresh = TailSlot()
        tailSlots[videoId] = fresh
        pendingDeferred = fresh.deferred
        shouldRequest = true
      }
    }
    if (shouldRequest) {
      try {
        callback.invoke(videoId, forceRefresh)
      } catch (_: Throwable) {
        return null
      }
    }
    val deferred = pendingDeferred ?: return null
    return try {
      withTimeout(timeoutMs) {
        deferred.await()
      }
    } catch (_: Throwable) {
      if (!deferred.isCompleted) {
        synchronized(tailLock) {
          if (tailSlots[videoId]?.deferred === deferred && !deferred.isCompleted) {
            tailSlots.remove(videoId)
          }
        }
      }
      null
    }
  }

  private fun evictCompletedTailSlot(videoId: String, matching: TailStreamInfo) {
    synchronized(tailLock) {
      val slot = tailSlots[videoId]
      if (slot != null && slot.resolvedInfo === matching) {
        tailSlots.remove(videoId)
      }
    }
  }

  private suspend fun awaitTailStream(
    videoId: String,
    timeoutMs: Long = TAIL_AWAIT_TIMEOUT_MS,
  ): TailStreamInfo {
    val now = System.currentTimeMillis()
    var immediateInfo: TailStreamInfo? = null
    var immediateError: Throwable? = null
    var pendingDeferred: CompletableDeferred<TailStreamInfo>? = null
    var shouldRequestFromJs = false

    synchronized(tailLock) {
      val existing = tailSlots[videoId]
      if (existing != null) {
        val err = existing.failure
        val info = existing.resolvedInfo
        if (err != null && now - existing.updatedAt < FAILED_TAIL_TTL_MS) {
          immediateError = err
          return@synchronized
        }
        if (info != null && now - existing.updatedAt < TAIL_CACHE_TTL_MS) {
          immediateInfo = info
          return@synchronized
        }
        if (!existing.deferred.isCompleted) {
          pendingDeferred = existing.deferred
          return@synchronized
        }
      }
      val fresh = TailSlot()
      tailSlots[videoId] = fresh
      pendingDeferred = fresh.deferred
      shouldRequestFromJs = true
    }

    immediateError?.let { throw it }
    immediateInfo?.let { return it }

    if (shouldRequestFromJs) {
      try {
        onNeedTailStream?.invoke(videoId, false)
      } catch (_: Throwable) {
      }
    }

    val deferred = pendingDeferred!!
    try {
      return withTimeout(timeoutMs) {
        deferred.await()
      }
    } finally {
      if (!deferred.isCompleted) {
        synchronized(tailLock) {
          if (tailSlots[videoId]?.deferred === deferred && !deferred.isCompleted) {
            tailSlots.remove(videoId)
          }
        }
      }
    }
  }

  private fun openUpstreamConnection(
    streamUrl: String,
    headers: Map<String, String>,
    rangeHeader: String?,
  ): HttpURLConnection {
    val conn = URL(streamUrl).openConnection() as HttpURLConnection
    conn.instanceFollowRedirects = true
    conn.connectTimeout = CONNECT_TIMEOUT_MS
    conn.readTimeout = READ_TIMEOUT_MS
    conn.requestMethod = "GET"
    for ((k, v) in headers) {
      if (!k.equals("Range", ignoreCase = true) && !k.equals("Host", ignoreCase = true)) {
        conn.setRequestProperty(k, v)
      }
    }
    if (!rangeHeader.isNullOrBlank()) {
      conn.setRequestProperty("Range", rangeHeader)
    }
    conn.connect()
    return conn
  }

  private fun copyStream(
    input: InputStream,
    output: OutputStream,
    maxBytes: Long = -1L,
    trace: ProxyRequestTrace? = null,
  ): CopyStreamResult {
    val buffer = ByteArray(STREAM_BUFFER_BYTES)
    var total = 0L
    while (maxBytes < 0L || total < maxBytes) {
      val toRead = if (maxBytes >= 0L) {
        minOf(buffer.size.toLong(), maxBytes - total).toInt()
      } else {
        buffer.size
      }
      if (toRead <= 0) break
      val read = try {
        input.read(buffer, 0, toRead)
      } catch (upstreamErr: Throwable) {
        return CopyStreamResult(written = total, upstreamError = upstreamErr)
      }
      if (read <= 0) break
      try {
        output.write(buffer, 0, read)
        output.flush()
      } catch (clientErr: Throwable) {
        throw ClientDisconnectedException(clientErr)
      }
      if (trace != null && trace.firstByteAt == 0L) {
        trace.firstByteAt = System.currentTimeMillis()
      }
      total += read
    }
    return CopyStreamResult(written = total, upstreamError = null)
  }

  private fun readHttpRequest(input: BufferedInputStream): ParsedRequest? {
    val requestLine = readAsciiLine(input) ?: return null
    val parts = requestLine.trim().split(" ")
    if (parts.size < 2) return null

    val method = parts[0].uppercase()
    val rawTarget = parts[1]
    val pathPart = rawTarget.substringBefore('?')
    val queryPart = rawTarget.substringAfter('?', "")

    if (!pathPart.startsWith("/stream/")) return null
    val videoId = pathPart.removePrefix("/stream/").trim()

    var token: String? = null
    if (queryPart.isNotEmpty()) {
      for (pair in queryPart.split('&')) {
        val kv = pair.split('=', limit = 2)
        if (kv.size == 2 && kv[0] == "token") {
          token = kv[1]
        }
      }
    }

    var rangeStart: Long? = null
    var rangeEnd: Long? = null
    var hasRangeHeader = false
    var rawRangeHeader: String? = null

    while (true) {
      val line = readAsciiLine(input) ?: break
      if (line.isEmpty()) break
      val colonIdx = line.indexOf(':')
      if (colonIdx <= 0) continue
      val name = line.substring(0, colonIdx).trim()
      val value = line.substring(colonIdx + 1).trim()
      if (name.equals("Range", ignoreCase = true)) {
        hasRangeHeader = true
        rawRangeHeader = value
        val match = RANGE_REGEX.matchEntire(value)
        if (match != null) {
          rangeStart = match.groupValues[1].toLongOrNull()
          rangeEnd = match.groupValues[2].takeIf { it.isNotEmpty() }?.toLongOrNull()
        }
      }
    }

    return ParsedRequest(
      method = method,
      videoId = videoId,
      token = token,
      rangeStart = rangeStart,
      rangeEnd = rangeEnd,
      hasRangeHeader = hasRangeHeader,
      rawRangeHeader = rawRangeHeader,
    )
  }

  private fun readAsciiLine(input: InputStream): String? {
    val sb = StringBuilder(128)
    var prev = -1
    var readAny = false
    while (true) {
      val b = input.read()
      if (b == -1) {
        return if (readAny) sb.toString() else null
      }
      readAny = true
      if (b == '\\n'.code) {
        if (prev == '\\r'.code && sb.isNotEmpty()) {
          sb.setLength(sb.length - 1)
        }
        return sb.toString()
      }
      sb.append(b.toChar())
      prev = b
      if (sb.length > 8192) {
        throw IOException("HTTP header line too long")
      }
    }
  }

  private fun writeError(output: OutputStream, code: Int, reason: String) {
    try {
      val response = "HTTP/1.1 \$code \$reason\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n"
      output.write(response.toByteArray(Charsets.US_ASCII))
      output.flush()
    } catch (_: Throwable) {
    }
  }

  private fun parseHeadersJson(headersJson: String?): Map<String, String> {
    if (headersJson.isNullOrBlank()) return emptyMap()
    val result = LinkedHashMap<String, String>()
    try {
      val obj = JSONObject(headersJson)
      val keys = obj.keys()
      while (keys.hasNext()) {
        val key = keys.next()
        val value = obj.optString(key, "")
        if (key.isNotBlank() && value.isNotBlank()) {
          result[key] = value
        }
      }
    } catch (_: Throwable) {
    }
    return result
  }

  private fun parseContentRangeTotal(contentRange: String?): Long {
    if (contentRange.isNullOrBlank()) return -1L
    val match = CONTENT_RANGE_TOTAL_REGEX.find(contentRange.trim()) ?: return -1L
    return match.groupValues[1].toLongOrNull() ?: -1L
  }

  private fun HttpURLConnection.contentLengthLongCompat(): Long {
    return try {
      this.contentLengthLong
    } catch (_: Throwable) {
      this.contentLength.toLong()
    }
  }
}
`,

  'SonaryStreamProxyModule.kt': `package com.sonarypro.app.streamproxy

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.concurrent.ConcurrentHashMap

class SonaryStreamProxyModule(
  private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

  companion object {
    const val NEED_TAIL_EVENT = "SonaryStreamProxyNeedTail"
    const val BACKGROUND_TIMER_EVENT = "SonaryBackgroundTimerFired"
  }

  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val timerJobs = ConcurrentHashMap<String, Job>()
  private val store = SonaryHeadCacheStore(reactContext)
  private val server = SonaryStreamProxyServer(store) { videoId, forceRefresh ->
    emitNeedTailStream(videoId, forceRefresh)
  }

  override fun getName(): String = "SonaryStreamProxy"

  private fun emitNeedTailStream(videoId: String, forceRefresh: Boolean) {
    try {
      if (!reactContext.hasActiveReactInstance()) return
      val payload = Arguments.createMap().apply {
        putString("videoId", videoId)
        putBoolean("forceRefresh", forceRefresh)
      }
      reactContext
        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit(NEED_TAIL_EVENT, payload)
    } catch (_: Throwable) {
    }
  }

  private fun emitBackgroundTimerFired(timerId: String) {
    try {
      if (!reactContext.hasActiveReactInstance()) return
      val payload = Arguments.createMap().apply {
        putString("timerId", timerId)
      }
      reactContext
        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit(BACKGROUND_TIMER_EVENT, payload)
    } catch (_: Throwable) {
    }
  }

  private fun cancelAllTimerJobs() {
    val iterator = timerJobs.entries.iterator()
    while (iterator.hasNext()) {
      val entry = iterator.next()
      entry.value.cancel()
      iterator.remove()
    }
  }

  @ReactMethod
  fun scheduleTimer(timerId: String, delayMs: Double) {
    val safeDelay = if (!delayMs.isNaN() && delayMs > 0.0) delayMs.toLong() else 0L
    timerJobs.remove(timerId)?.cancel()
    val job = scope.launch {
      try {
        if (safeDelay > 0L) {
          delay(safeDelay)
        }
        timerJobs.remove(timerId)
        emitBackgroundTimerFired(timerId)
      } catch (_: Throwable) {
        timerJobs.remove(timerId)
      }
    }
    timerJobs[timerId] = job
  }

  @ReactMethod
  fun cancelTimer(timerId: String) {
    timerJobs.remove(timerId)?.cancel()
  }

  @ReactMethod
  fun cancelAllTimers() {
    cancelAllTimerJobs()
  }

  @Suppress("UNUSED_PARAMETER")
  @ReactMethod
  fun addListener(eventName: String) {
    // Necessário para compatibilidade com NativeEventEmitter no React Native
  }

  @Suppress("UNUSED_PARAMETER")
  @ReactMethod
  fun removeListeners(count: Int) {
    // Necessário para compatibilidade com NativeEventEmitter no React Native
  }

  override fun invalidate() {
    super.invalidate()
    cancelAllTimerJobs()
    server.stop()
    scope.cancel()
  }

  @ReactMethod
  fun startServer(promise: Promise) {
    scope.launch {
      try {
        val (port, token) = server.start()
        val cachedIds = store.listCachedIds()
        val idsArray = Arguments.createArray()
        for (id in cachedIds) {
          idsArray.pushString(id)
        }
        val map = Arguments.createMap().apply {
          putInt("port", port)
          putString("token", token)
          putArray("cachedIds", idsArray)
        }
        promise.resolve(map)
      } catch (err: Throwable) {
        promise.reject("STREAM_PROXY_START_FAILED", err.message ?: "Falha ao iniciar micro-proxy", err)
      }
    }
  }

  @ReactMethod
  fun prefetchHead(
    videoId: String,
    streamUrl: String,
    headersJson: String?,
    contentLength: Double,
    promise: Promise,
  ) {
    scope.launch {
      try {
        val len = if (!contentLength.isNaN() && contentLength > 0.0) contentLength.toLong() else -1L
        val result = server.prefetchHead(videoId, streamUrl, headersJson, len)
        val evictedArray = Arguments.createArray()
        for (id in result.evictedIds) {
          evictedArray.pushString(id)
        }
        val map = Arguments.createMap().apply {
          putBoolean("cached", result.cached)
          putInt("sizeBytes", result.sizeBytes)
          putArray("evictedIds", evictedArray)
        }
        promise.resolve(map)
      } catch (err: Throwable) {
        promise.reject("STREAM_PROXY_PREFETCH_FAILED", err.message ?: "Falha ao baixar head-chunk", err)
      }
    }
  }

  @ReactMethod
  fun prepareTailStream(videoId: String, promise: Promise) {
    try {
      server.prepareTailStream(videoId)
      promise.resolve(null)
    } catch (err: Throwable) {
      promise.reject("STREAM_PROXY_PREPARE_TAIL_FAILED", err.message ?: "Falha ao preparar cauda", err)
    }
  }

  @ReactMethod
  fun provideTailStream(
    videoId: String,
    streamUrl: String,
    headersJson: String?,
    contentLength: Double,
    promise: Promise,
  ) {
    try {
      val len = if (!contentLength.isNaN() && contentLength > 0.0) contentLength.toLong() else -1L
      val headValid = server.provideTailStream(videoId, streamUrl, headersJson, len)
      val map = Arguments.createMap().apply {
        putBoolean("headValid", headValid)
      }
      promise.resolve(map)
    } catch (err: Throwable) {
      promise.reject("STREAM_PROXY_TAIL_FAILED", err.message ?: "Falha ao fornecer cauda do stream", err)
    }
  }

  @ReactMethod
  fun failTailStream(videoId: String, reason: String?, promise: Promise) {
    try {
      server.failTailStream(videoId, reason)
      promise.resolve(null)
    } catch (err: Throwable) {
      promise.reject("STREAM_PROXY_FAIL_TAIL_ERROR", err.message ?: "Falha ao sinalizar erro de cauda", err)
    }
  }

  @ReactMethod
  fun invalidateTailCache(promise: Promise) {
    try {
      server.invalidateTailCache()
      promise.resolve(null)
    } catch (err: Throwable) {
      promise.reject("STREAM_PROXY_INVALIDATE_TAIL_ERROR", err.message ?: "Falha ao invalidar caudas", err)
    }
  }

  @ReactMethod
  fun removeCachedHead(videoId: String, promise: Promise) {
    scope.launch {
      try {
        store.remove(videoId)
        promise.resolve(null)
      } catch (err: Throwable) {
        promise.reject("STREAM_PROXY_REMOVE_FAILED", err.message ?: "Falha ao remover entrada do cache", err)
      }
    }
  }

  @ReactMethod
  fun getCacheStats(promise: Promise) {
    scope.launch {
      try {
        val stats = store.getStats()
        val map = Arguments.createMap().apply {
          putInt("count", stats.count)
          putDouble("totalBytes", stats.totalBytes.toDouble())
          putDouble("maxBytes", stats.maxBytes.toDouble())
          putInt("port", server.port)
          putBoolean("isRunning", server.isRunning)
        }
        promise.resolve(map)
      } catch (err: Throwable) {
        promise.reject("STREAM_PROXY_STATS_FAILED", err.message ?: "Falha ao ler estatísticas", err)
      }
    }
  }

  @ReactMethod
  fun clearCache(promise: Promise) {
    scope.launch {
      try {
        store.clear()
        server.clearTailState()
        promise.resolve(null)
      } catch (err: Throwable) {
        promise.reject("STREAM_PROXY_CLEAR_FAILED", err.message ?: "Falha ao limpar cache", err)
      }
    }
  }

  @ReactMethod
  fun setRequestLogEnabled(enabled: Boolean, promise: Promise) {
    server.requestLogEnabled = enabled
    if (!enabled) {
      server.clearRequestLog()
    }
    promise.resolve(null)
  }

  @ReactMethod
  fun clearRequestLog(promise: Promise) {
    server.clearRequestLog()
    promise.resolve(null)
  }

  @ReactMethod
  fun getRequestLog(promise: Promise) {
    scope.launch {
      try {
        val entries = server.getRequestLogSnapshot()
        val arr = Arguments.createArray()
        for (t in entries) {
          val map = Arguments.createMap()
          map.putString("videoId", t.videoId)
          map.putString("method", t.method)
          map.putString("rangeHeader", t.rangeHeader)
          map.putString("branch", t.branch)
          map.putInt("status", t.status)
          map.putDouble("acceptedAt", t.acceptedAt.toDouble())
          map.putDouble("firstByteAt", t.firstByteAt.toDouble())
          map.putDouble("headBytes", t.headBytes.toDouble())
          map.putDouble("totalBytes", t.totalBytes.toDouble())
          map.putDouble("tailWaitStartAt", t.tailWaitStartAt.toDouble())
          map.putDouble("tailReadyAt", t.tailReadyAt.toDouble())
          map.putDouble("upstreamStartAt", t.upstreamStartAt.toDouble())
          map.putDouble("upstreamResponseAt", t.upstreamResponseAt.toDouble())
          map.putInt("upstreamStatus", t.upstreamStatus)
          map.putDouble("endedAt", t.endedAt.toDouble())
          map.putString("error", t.error)
          arr.pushMap(map)
        }
        promise.resolve(arr)
      } catch (err: Throwable) {
        promise.reject("STREAM_PROXY_LOG_FAILED", err.message ?: "Falha ao ler log do proxy", err)
      }
    }
  }
}
`,

  'SonaryStreamProxyPackage.kt': `package com.sonarypro.app.streamproxy

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class SonaryStreamProxyPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
    return listOf(SonaryStreamProxyModule(reactContext))
  }

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
    return emptyList()
  }
}
`,
};

function syncStreamProxyFiles(projectRoot) {
  let changed = false;

  const targetDir = path.join(
    projectRoot,
    'android',
    'app',
    'src',
    'main',
    'java',
    'com',
    'sonarypro',
    'app',
    'streamproxy'
  );
  fs.mkdirSync(targetDir, { recursive: true });

  for (const [filename, content] of Object.entries(KOTLIN_FILES)) {
    const filePath = path.join(targetDir, filename);
    const prev = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
    if (prev !== content) {
      fs.writeFileSync(filePath, content, 'utf8');
      changed = true;
    }
  }

  const xmlDir = path.join(projectRoot, 'android', 'app', 'src', 'main', 'res', 'xml');
  fs.mkdirSync(xmlDir, { recursive: true });
  const xmlPath = path.join(xmlDir, 'sonary_network_security_config.xml');
  const prevXml = fs.existsSync(xmlPath) ? fs.readFileSync(xmlPath, 'utf8') : null;
  if (prevXml !== NETWORK_SECURITY_CONFIG_XML) {
    fs.writeFileSync(xmlPath, NETWORK_SECURITY_CONFIG_XML, 'utf8');
    changed = true;
  }

  const debugXmlDir = path.join(projectRoot, 'android', 'app', 'src', 'debug', 'res', 'xml');
  fs.mkdirSync(debugXmlDir, { recursive: true });
  const debugXmlPath = path.join(debugXmlDir, 'sonary_network_security_config.xml');
  const prevDebugXml = fs.existsSync(debugXmlPath) ? fs.readFileSync(debugXmlPath, 'utf8') : null;
  if (prevDebugXml !== DEBUG_NETWORK_SECURITY_CONFIG_XML) {
    fs.writeFileSync(debugXmlPath, DEBUG_NETWORK_SECURITY_CONFIG_XML, 'utf8');
    changed = true;
  }

  return changed;
}

function patchMainApplicationString(contents) {
  let next = contents;
  if (!next.includes(STREAM_PROXY_PACKAGE_IMPORT)) {
    next = next.replace(/(package\s+[\w.]+)/, `$1\n\n${STREAM_PROXY_PACKAGE_IMPORT}`);
  }
  if (!next.includes('SonaryStreamProxyPackage()')) {
    if (next.includes('PackageList(this).packages.apply {')) {
      next = next.replace(
        /(PackageList\(this\)\.packages\.apply\s*\{)/,
        `$1\n              add(SonaryStreamProxyPackage())`
      );
    } else if (next.includes('PackageList(this).packages')) {
      next = next.replace(
        /PackageList\(this\)\.packages/,
        `PackageList(this).packages.apply {\n              add(SonaryStreamProxyPackage())\n            }`
      );
    }
  }
  return next;
}

function patchAndroidManifestString(contents) {
  let next = contents;
  if (!next.includes(`android:networkSecurityConfig="${NETWORK_SECURITY_CONFIG_REF}"`)) {
    next = next.replace(/<application\b([^>]*)>/, (fullTag, attrs) => {
      if (/android:networkSecurityConfig="[^"]*"/.test(attrs)) {
        return fullTag.replace(
          /android:networkSecurityConfig="[^"]*"/,
          `android:networkSecurityConfig="${NETWORK_SECURITY_CONFIG_REF}"`
        );
      }
      return `<application${attrs} android:networkSecurityConfig="${NETWORK_SECURITY_CONFIG_REF}">`;
    });
  }
  return next;
}

function applyStreamHeadCacheProxyPatches(projectRoot) {
  const androidDir = path.join(projectRoot, 'android');
  if (!fs.existsSync(androidDir)) return false;
  let changed = false;

  if (syncStreamProxyFiles(projectRoot)) {
    changed = true;
  }

  const mainAppPath = path.join(
    androidDir,
    'app',
    'src',
    'main',
    'java',
    'com',
    'sonarypro',
    'app',
    'MainApplication.kt'
  );
  if (fs.existsSync(mainAppPath)) {
    const prev = fs.readFileSync(mainAppPath, 'utf8');
    const next = patchMainApplicationString(prev);
    if (next !== prev) {
      fs.writeFileSync(mainAppPath, next, 'utf8');
      changed = true;
    }
  }

  const manifestPath = path.join(androidDir, 'app', 'src', 'main', 'AndroidManifest.xml');
  if (fs.existsSync(manifestPath)) {
    const prev = fs.readFileSync(manifestPath, 'utf8');
    const next = patchAndroidManifestString(prev);
    if (next !== prev) {
      fs.writeFileSync(manifestPath, next, 'utf8');
      changed = true;
    }
  }

  return changed;
}

const withStreamHeadCacheProxy = (config) => {
  config = withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults;
    const mainApplication = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    mainApplication.$ = mainApplication.$ || {};
    mainApplication.$['android:networkSecurityConfig'] = NETWORK_SECURITY_CONFIG_REF;
    return modConfig;
  });

  config = withMainApplication(config, (modConfig) => {
    modConfig.modResults.contents = patchMainApplicationString(modConfig.modResults.contents);
    return modConfig;
  });

  config = withDangerousMod(config, [
    'android',
    (modConfig) => {
      syncStreamProxyFiles(modConfig.modRequest.projectRoot);
      return modConfig;
    },
  ]);

  return config;
};

withStreamHeadCacheProxy.applyStreamHeadCacheProxyPatches = applyStreamHeadCacheProxyPatches;
withStreamHeadCacheProxy.patchMainApplicationString = patchMainApplicationString;
withStreamHeadCacheProxy.patchAndroidManifestString = patchAndroidManifestString;
withStreamHeadCacheProxy.NETWORK_SECURITY_CONFIG_XML = NETWORK_SECURITY_CONFIG_XML;
withStreamHeadCacheProxy.DEBUG_NETWORK_SECURITY_CONFIG_XML = DEBUG_NETWORK_SECURITY_CONFIG_XML;
withStreamHeadCacheProxy.KOTLIN_FILES = KOTLIN_FILES;
module.exports = withStreamHeadCacheProxy;
