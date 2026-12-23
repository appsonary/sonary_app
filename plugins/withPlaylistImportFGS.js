const fs = require('fs');
const path = require('path');
const {
  withAndroidManifest,
  withMainApplication,
  withDangerousMod,
  AndroidConfig,
} = require('@expo/config-plugins');

const FGS_DATA_SYNC_PERM = 'android.permission.FOREGROUND_SERVICE_DATA_SYNC';
const FOREGROUND_SERVICE_PERM = 'android.permission.FOREGROUND_SERVICE';
const WAKE_LOCK_PERM = 'android.permission.WAKE_LOCK';
const IMPORT_SERVICE_CLASS = 'com.sonarypro.app.playlistimport.SonaryPlaylistImportService';
const CANCEL_RECEIVER_CLASS = 'com.sonarypro.app.playlistimport.SonaryPlaylistImportCancelReceiver';
const PACKAGE_IMPORT = 'import com.sonarypro.app.playlistimport.SonaryPlaylistImportPackage';

const KOTLIN_FILES = {
  'SonaryPlaylistImportService.kt': `package com.sonarypro.app.playlistimport

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

class SonaryPlaylistImportService : Service() {

  private var wakeLock: PowerManager.WakeLock? = null
  private var deferClearRunningProperty = false

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_UPDATE -> {
        val title = intent.getStringExtra(EXTRA_TITLE) ?: "Sincronizando playlists"
        val subtitle = intent.getStringExtra(EXTRA_SUBTITLE) ?: ""
        val current = intent.getIntExtra(EXTRA_CURRENT, 0).coerceAtLeast(0)
        val total = intent.getIntExtra(EXTRA_TOTAL, 0).coerceAtLeast(0)
        val indeterminate = intent.getBooleanExtra(EXTRA_INDETERMINATE, total <= 0)

        deferClearRunningProperty = false
        runningGeneration += 1L
        System.setProperty(RUNNING_PROPERTY, "true")
        acquireOrRenewWakeLock()
        val notification = buildProgressNotification(
          context = this,
          title = title,
          subtitle = subtitle,
          current = current,
          total = total,
          indeterminate = indeterminate,
        )
        startForegroundSafe(notification)
      }

      ACTION_FINISH -> {
        val title = intent.getStringExtra(EXTRA_TITLE) ?: "Importação concluída"
        val subtitle = intent.getStringExtra(EXTRA_SUBTITLE) ?: ""
        val showDone = intent.getBooleanExtra(EXTRA_SHOW_DONE, false)

        deferClearRunningProperty = false
        System.clearProperty(RUNNING_PROPERTY)
        stopForegroundSafe()
        cancelProgressNotification(this)
        if (showDone) {
          postCompletionNotification(this, title, subtitle)
        }
        releaseWakeLock()
        stopSelf()
      }

      ACTION_STOP -> {
        deferClearRunningProperty = false
        System.clearProperty(RUNNING_PROPERTY)
        stopForegroundSafe()
        cancelProgressNotification(this)
        releaseWakeLock()
        stopSelf()
      }

      else -> {
        deferClearRunningProperty = false
        System.clearProperty(RUNNING_PROPERTY)
        stopForegroundSafe()
        releaseWakeLock()
        stopSelf()
      }
    }

    return START_NOT_STICKY
  }

  override fun onTaskRemoved(rootIntent: Intent?) {
    // Ignora remoção da task transitória de notificação (expo-notifications)
    if (rootIntent?.component?.className == FORWARDER_ACTIVITY_CLASS) {
      super.onTaskRemoved(rootIntent)
      return
    }
    deferClearRunningProperty = true
    val gen = runningGeneration
    SonaryPlaylistImportModule.emitTaskRemovedEvent()
    stopForegroundSafe()
    cancelProgressNotification(this)
    releaseWakeLock()
    stopSelf()
    // Adia limpeza para que MusicService.onTaskRemoved veja RUNNING_PROPERTY="true" no mesmo turno
    // e o JS finalize o flush SQLite antes de liberar a guarda.
    android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(
      {
        if (runningGeneration == gen) {
          System.clearProperty(RUNNING_PROPERTY)
        }
      },
      1500L,
    )
    super.onTaskRemoved(rootIntent)
  }

  override fun onDestroy() {
    if (!deferClearRunningProperty) {
      System.clearProperty(RUNNING_PROPERTY)
    }
    releaseWakeLock()
    cancelProgressNotification(this)
    super.onDestroy()
  }

  private fun startForegroundSafe(notification: Notification) {
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        ServiceCompat.startForeground(
          this,
          NOTIFICATION_ID,
          notification,
          ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
        )
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
    } catch (_: Throwable) {
      try {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.notify(NOTIFICATION_ID, notification)
      } catch (_: Throwable) {
        // Ignora caso POST_NOTIFICATIONS esteja desabilitada ou FGS bloqueado
      }
    }
  }

  private fun stopForegroundSafe() {
    try {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    } catch (_: Throwable) {
      // ignore
    }
  }

  private fun acquireOrRenewWakeLock() {
    try {
      val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
      val wl = wakeLock ?: pm.newWakeLock(
        PowerManager.PARTIAL_WAKE_LOCK,
        WAKE_LOCK_TAG,
      ).apply {
        setReferenceCounted(false)
        wakeLock = this
      }
      wl.acquire(WAKE_LOCK_TIMEOUT_MS)
    } catch (_: Throwable) {
      // WakeLock opcional; não bloqueia a sincronização
    }
  }

  private fun releaseWakeLock() {
    try {
      val wl = wakeLock
      if (wl != null && wl.isHeld) {
        wl.release()
      }
    } catch (_: Throwable) {
      // ignore
    }
  }

  companion object {
    const val CHANNEL_ID = "sonary_playlist_import"
    const val CHANNEL_NAME = "Sincronização de playlists"
    const val CHANNEL_DESCRIPTION = "Progresso da importação de playlists em segundo plano"
    const val NOTIFICATION_ID = 4401
    const val COMPLETION_NOTIFICATION_ID = 4402
    const val CANCEL_REQUEST_CODE = 44011
    const val OPEN_REQUEST_CODE = 44012
    const val IMPORT_STATUS_DEEP_LINK = "com.sonarypro.app://import-status"

    const val ACTION_UPDATE = "com.sonarypro.app.playlistimport.ACTION_UPDATE"
    const val ACTION_FINISH = "com.sonarypro.app.playlistimport.ACTION_FINISH"
    const val ACTION_STOP = "com.sonarypro.app.playlistimport.ACTION_STOP"

    const val EXTRA_TITLE = "title"
    const val EXTRA_SUBTITLE = "subtitle"
    const val EXTRA_CURRENT = "current"
    const val EXTRA_TOTAL = "total"
    const val EXTRA_INDETERMINATE = "indeterminate"
    const val EXTRA_SHOW_DONE = "showDoneNotification"
    const val RUNNING_PROPERTY = "sonary.playlistimport.running"

    @Volatile
    private var runningGeneration: Long = 0L

    private const val FORWARDER_ACTIVITY_CLASS =
      "expo.modules.notifications.service.NotificationForwarderActivity"
    private const val WAKE_LOCK_TAG = "Sonary:PlaylistImportWakeLock"
    private const val WAKE_LOCK_TIMEOUT_MS = 30L * 60L * 1000L

    fun ensureNotificationChannel(context: Context) {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
          ?: return
        val channel = NotificationChannel(
          CHANNEL_ID,
          CHANNEL_NAME,
          NotificationManager.IMPORTANCE_LOW,
        ).apply {
          description = CHANNEL_DESCRIPTION
          setSound(null, null)
          enableVibration(false)
          setShowBadge(false)
        }
        nm.createNotificationChannel(channel)
      }
    }

    private fun buildOpenAppPendingIntent(context: Context): PendingIntent {
      val openIntent = Intent(Intent.ACTION_VIEW, Uri.parse(IMPORT_STATUS_DEEP_LINK)).apply {
        setPackage(context.packageName)
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP
        )
      }
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
      return PendingIntent.getActivity(context, OPEN_REQUEST_CODE, openIntent, flags)
    }

    fun buildProgressNotification(
      context: Context,
      title: String,
      subtitle: String,
      current: Int,
      total: Int,
      indeterminate: Boolean,
    ): Notification {
      ensureNotificationChannel(context)
      val cancelIntent = Intent(context, SonaryPlaylistImportCancelReceiver::class.java).apply {
        action = SonaryPlaylistImportCancelReceiver.ACTION_CANCEL
      }
      val cancelFlags = PendingIntent.FLAG_UPDATE_CURRENT or
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
      val cancelPendingIntent = PendingIntent.getBroadcast(
        context,
        CANCEL_REQUEST_CODE,
        cancelIntent,
        cancelFlags,
      )

      val safeTotal = total.coerceAtLeast(0)
      val safeCurrent = if (safeTotal > 0) current.coerceIn(0, safeTotal) else 0

      return NotificationCompat.Builder(context, CHANNEL_ID)
        .setSmallIcon(android.R.drawable.stat_notify_sync)
        .setContentTitle(title)
        .setContentText(subtitle)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setSilent(true)
        .setProgress(safeTotal, safeCurrent, indeterminate || safeTotal <= 0)
        .setContentIntent(buildOpenAppPendingIntent(context))
        .addAction(0, "Cancelar", cancelPendingIntent)
        .build()
    }

    fun postCompletionNotification(context: Context, title: String, subtitle: String) {
      try {
        ensureNotificationChannel(context)
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
          ?: return
        val notification = NotificationCompat.Builder(context, CHANNEL_ID)
          .setSmallIcon(android.R.drawable.stat_sys_download_done)
          .setContentTitle(title)
          .setContentText(subtitle)
          .setOngoing(false)
          .setAutoCancel(true)
          .setSilent(true)
          .setContentIntent(buildOpenAppPendingIntent(context))
          .build()
        nm.notify(COMPLETION_NOTIFICATION_ID, notification)
      } catch (_: Throwable) {
        // Ignora caso POST_NOTIFICATIONS não esteja concedida
      }
    }

    fun cancelProgressNotification(context: Context) {
      try {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        nm?.cancel(NOTIFICATION_ID)
      } catch (_: Throwable) {
        // ignore
      }
    }
  }
}
`,

  'SonaryPlaylistImportCancelReceiver.kt': `package com.sonarypro.app.playlistimport

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class SonaryPlaylistImportCancelReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    if (intent?.action != ACTION_CANCEL) return

    System.clearProperty(SonaryPlaylistImportService.RUNNING_PROPERTY)
    try {
      context.stopService(Intent(context, SonaryPlaylistImportService::class.java))
    } catch (_: Throwable) {
      // ignore
    }
    SonaryPlaylistImportService.cancelProgressNotification(context)
    SonaryPlaylistImportModule.emitCancelEvent()
  }

  companion object {
    const val ACTION_CANCEL = "com.sonarypro.app.playlistimport.ACTION_CANCEL"
  }
}
`,

  'SonaryPlaylistImportModule.kt': `package com.sonarypro.app.playlistimport

import android.content.Intent
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebView
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.UIManagerHelper
import java.lang.ref.WeakReference

class SonaryPlaylistImportModule(
  private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {

  init {
    contextRef = WeakReference(reactContext)
  }

  override fun getName(): String = "SonaryPlaylistImportService"

  @ReactMethod
  fun startOrUpdate(
    title: String,
    subtitle: String,
    current: Int,
    total: Int,
    indeterminate: Boolean,
    promise: Promise,
  ) {
    contextRef = WeakReference(reactContext)
    try {
      val intent = Intent(reactContext, SonaryPlaylistImportService::class.java).apply {
        action = SonaryPlaylistImportService.ACTION_UPDATE
        putExtra(SonaryPlaylistImportService.EXTRA_TITLE, title)
        putExtra(SonaryPlaylistImportService.EXTRA_SUBTITLE, subtitle)
        putExtra(SonaryPlaylistImportService.EXTRA_CURRENT, current)
        putExtra(SonaryPlaylistImportService.EXTRA_TOTAL, total)
        putExtra(SonaryPlaylistImportService.EXTRA_INDETERMINATE, indeterminate)
      }
      ContextCompat.startForegroundService(reactContext, intent)
    } catch (_: Throwable) {
      // Protege contra ForegroundServiceStartNotAllowedException em Android 12+
    }
    promise.resolve(null)
  }

  @ReactMethod
  fun finish(
    title: String,
    subtitle: String,
    showDoneNotification: Boolean,
    promise: Promise,
  ) {
    contextRef = WeakReference(reactContext)
    System.clearProperty(SonaryPlaylistImportService.RUNNING_PROPERTY)
    try {
      reactContext.stopService(Intent(reactContext, SonaryPlaylistImportService::class.java))
    } catch (_: Throwable) {
      // ignore
    }
    SonaryPlaylistImportService.cancelProgressNotification(reactContext)
    if (showDoneNotification) {
      SonaryPlaylistImportService.postCompletionNotification(reactContext, title, subtitle)
    }
    promise.resolve(null)
  }

  @ReactMethod
  fun stop(promise: Promise) {
    contextRef = WeakReference(reactContext)
    System.clearProperty(SonaryPlaylistImportService.RUNNING_PROPERTY)
    try {
      reactContext.stopService(Intent(reactContext, SonaryPlaylistImportService::class.java))
    } catch (_: Throwable) {
      // ignore
    }
    SonaryPlaylistImportService.cancelProgressNotification(reactContext)
    promise.resolve(null)
  }

  private fun findWebView(view: View?): WebView? {
    if (view == null) return null
    if (view is WebView) return view
    if (view is ViewGroup) {
      for (i in 0 until view.childCount) {
        val found = findWebView(view.getChildAt(i))
        if (found != null) return found
      }
    }
    return null
  }

  /**
   * Ajusta a prioridade do processo renderer da WebView (API 26+):
   * - keepAlive = true: waivedWhenNotVisible = false, impede o Android 14/15 de congelar
   *   o renderer oculto enquanto uma importação de playlist roda em segundo plano.
   * - keepAlive = false: devolve waivedWhenNotVisible = true para economia normal de memória.
   */
  @ReactMethod
  fun setWebViewRendererKeepAlive(reactTag: Int, keepAlive: Boolean, promise: Promise) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || reactTag <= 0) {
      promise.resolve(false)
      return
    }
    UiThreadUtil.runOnUiThread {
      try {
        val uiManager = UIManagerHelper.getUIManagerForReactTag(reactContext, reactTag)
        val rootView = uiManager?.resolveView(reactTag)
        val webView = findWebView(rootView)
        if (webView == null) {
          promise.resolve(false)
          return@runOnUiThread
        }
        webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, !keepAlive)
        promise.resolve(true)
      } catch (_: Throwable) {
        promise.resolve(false)
      }
    }
  }

  /**
   * Apaga os cookies das WebViews do app (CookieManager é único por processo).
   * Encerra a sessão do serviço externo de importação sem depender do modo incognito,
   * que apaga os cookies a cada WebView montada e derrubava a sessão no meio da leitura.
   */
  @ReactMethod
  fun clearWebSessionCookies(promise: Promise) {
    UiThreadUtil.runOnUiThread {
      try {
        val cookieManager = CookieManager.getInstance()
        cookieManager.removeAllCookies { removed ->
          try {
            cookieManager.flush()
          } catch (_: Throwable) {
            // ignore
          }
          promise.resolve(removed)
        }
      } catch (_: Throwable) {
        // WebView ausente/desabilitada no aparelho: não há cookies a apagar
        promise.resolve(false)
      }
    }
  }

  @ReactMethod
  fun addListener(eventName: String) {
    contextRef = WeakReference(reactContext)
  }

  @ReactMethod
  fun removeListeners(count: Int) {
    // Requerido pelo NativeEventEmitter no React Native
  }

  companion object {
    const val EVENT_NAME = "SonaryPlaylistImportEvent"

    @Volatile
    private var contextRef: WeakReference<ReactApplicationContext>? = null

    fun emitCancelEvent() {
      emitSimpleEvent("cancel")
    }

    fun emitTaskRemovedEvent() {
      emitSimpleEvent("task_removed")
    }

    private fun emitSimpleEvent(type: String) {
      val ctx = contextRef?.get() ?: return
      if (!ctx.hasActiveReactInstance()) return
      try {
        val payload = Arguments.createMap().apply {
          putString("type", type)
        }
        ctx
          .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit(EVENT_NAME, payload)
      } catch (_: Throwable) {
        // ignore se o runtime JS não estiver ativo
      }
    }
  }
}
`,

  'SonaryPlaylistImportPackage.kt': `package com.sonarypro.app.playlistimport

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class SonaryPlaylistImportPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
    return listOf(SonaryPlaylistImportModule(reactContext))
  }

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
    return emptyList()
  }
}
`,
};

function syncPlaylistImportKotlinFiles(projectRoot) {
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
    'playlistimport'
  );
  if (!fs.existsSync(path.join(projectRoot, 'android'))) return false;

  fs.mkdirSync(targetDir, { recursive: true });
  let changed = false;

  for (const [filename, content] of Object.entries(KOTLIN_FILES)) {
    const filePath = path.join(targetDir, filename);
    const prev = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
    if (prev !== content) {
      fs.writeFileSync(filePath, content, 'utf8');
      changed = true;
    }
  }

  return changed;
}

function patchMainApplicationString(contents) {
  let next = contents;
  if (!next.includes(PACKAGE_IMPORT)) {
    next = next.replace(/(package\s+[\w.]+)/, `$1\n\n${PACKAGE_IMPORT}`);
  }
  if (!next.includes('SonaryPlaylistImportPackage()')) {
    if (next.includes('PackageList(this).packages.apply {')) {
      next = next.replace(
        /(PackageList\(this\)\.packages\.apply\s*\{)/,
        `$1\n              add(SonaryPlaylistImportPackage())`
      );
    } else if (next.includes('PackageList(this).packages')) {
      next = next.replace(
        /PackageList\(this\)\.packages/,
        `PackageList(this).packages.apply {\n              add(SonaryPlaylistImportPackage())\n            }`
      );
    }
  }
  return next;
}

function patchAndroidManifestString(contents) {
  let next = contents;
  for (const perm of [FOREGROUND_SERVICE_PERM, FGS_DATA_SYNC_PERM, WAKE_LOCK_PERM]) {
    if (!next.includes(perm)) {
      next = next.replace(/(<manifest[^>]*>)/, `$1\n  <uses-permission android:name="${perm}"/>`);
    }
  }
  if (!next.includes(IMPORT_SERVICE_CLASS)) {
    const serviceTag = `    <service android:name="${IMPORT_SERVICE_CLASS}" android:foregroundServiceType="dataSync" android:exported="false"/>\n`;
    next = next.replace(/(<application[^>]*>)/, `$1\n${serviceTag}`);
  }
  if (!next.includes(CANCEL_RECEIVER_CLASS)) {
    const receiverTag = `    <receiver android:name="${CANCEL_RECEIVER_CLASS}" android:exported="false"/>\n`;
    next = next.replace(/(<application[^>]*>)/, `$1\n${receiverTag}`);
  }
  return next;
}

function applyPlaylistImportFGSPatches(projectRoot) {
  const androidDir = path.join(projectRoot, 'android');
  if (!fs.existsSync(androidDir)) return false;
  let changed = false;

  if (syncPlaylistImportKotlinFiles(projectRoot)) {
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

const withPlaylistImportFGS = (config) => {
  config = withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults;
    manifest.manifest['uses-permission'] = manifest.manifest['uses-permission'] || [];
    for (const perm of [FOREGROUND_SERVICE_PERM, FGS_DATA_SYNC_PERM, WAKE_LOCK_PERM]) {
      const hasPerm = manifest.manifest['uses-permission'].some(
        (p) => p.$ && p.$['android:name'] === perm
      );
      if (!hasPerm) {
        manifest.manifest['uses-permission'].push({
          $: { 'android:name': perm },
        });
      }
    }

    const mainApplication = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    mainApplication.service = mainApplication.service || [];
    const existingService = mainApplication.service.find(
      (s) => s.$ && s.$['android:name'] === IMPORT_SERVICE_CLASS
    );
    if (existingService) {
      existingService.$['android:foregroundServiceType'] = 'dataSync';
      existingService.$['android:exported'] = 'false';
    } else {
      mainApplication.service.push({
        $: {
          'android:name': IMPORT_SERVICE_CLASS,
          'android:foregroundServiceType': 'dataSync',
          'android:exported': 'false',
        },
      });
    }

    mainApplication.receiver = mainApplication.receiver || [];
    const hasReceiver = mainApplication.receiver.some(
      (r) => r.$ && r.$['android:name'] === CANCEL_RECEIVER_CLASS
    );
    if (!hasReceiver) {
      mainApplication.receiver.push({
        $: {
          'android:name': CANCEL_RECEIVER_CLASS,
          'android:exported': 'false',
        },
      });
    }

    return modConfig;
  });

  config = withMainApplication(config, (modConfig) => {
    modConfig.modResults.contents = patchMainApplicationString(modConfig.modResults.contents);
    return modConfig;
  });

  config = withDangerousMod(config, [
    'android',
    (modConfig) => {
      syncPlaylistImportKotlinFiles(modConfig.modRequest.projectRoot);
      return modConfig;
    },
  ]);

  return config;
};

withPlaylistImportFGS.applyPlaylistImportFGSPatches = applyPlaylistImportFGSPatches;
withPlaylistImportFGS.patchMainApplicationString = patchMainApplicationString;
withPlaylistImportFGS.patchAndroidManifestString = patchAndroidManifestString;
withPlaylistImportFGS.KOTLIN_FILES = KOTLIN_FILES;
module.exports = withPlaylistImportFGS;
