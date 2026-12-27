const fs = require('fs');
const path = require('path');
const {
  withMainActivity,
  withMainApplication,
  withAndroidManifest,
  withDangerousMod,
  AndroidConfig,
} = require('@expo/config-plugins');

const DATA_EXTRACTION_RULES_REF = '@xml/sonary_data_extraction_rules';
const SYSTEM_INSETS_PACKAGE_IMPORT = 'import com.sonarypro.app.insets.SonarySystemInsetsPackage';

const SYSTEM_INSETS_KOTLIN_FILES = {
  'SonarySystemInsetsModule.kt': `package com.sonarypro.app.insets

import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

class SonarySystemInsetsModule(
  private val reactCtx: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactCtx) {

  override fun getName(): String = "SonarySystemInsets"

  private fun readBottomInsetDp(): Double {
    val density = reactCtx.resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
    val decorView = currentActivity?.window?.decorView
    if (decorView != null) {
      val insets = ViewCompat.getRootWindowInsets(decorView)
      if (insets != null) {
        val bottomPx = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
        return bottomPx.toDouble() / density.toDouble()
      }
    }
    val resId = reactCtx.resources.getIdentifier("navigation_bar_height", "dimen", "android")
    val fallbackPx = if (resId > 0) reactCtx.resources.getDimensionPixelSize(resId) else 0
    return fallbackPx.toDouble() / density.toDouble()
  }

  override fun getConstants(): MutableMap<String, Any> {
    return hashMapOf("bottomInsetDp" to readBottomInsetDp())
  }

  @ReactMethod
  fun getBottomInsetDp(promise: Promise) {
    val activity = currentActivity
    if (activity == null) {
      promise.resolve(readBottomInsetDp())
      return
    }
    activity.runOnUiThread {
      try {
        promise.resolve(readBottomInsetDp())
      } catch (_: Throwable) {
        promise.resolve(0.0)
      }
    }
  }
}
`,
  'SonarySystemInsetsPackage.kt': `package com.sonarypro.app.insets

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class SonarySystemInsetsPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(SonarySystemInsetsModule(reactContext))

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
`,
};

// Desativa backup automático em nuvem (Google Drive) e transferência dispositivo-a-dispositivo (Android 12+)
const DATA_EXTRACTION_RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
    <exclude domain="root" path="." />
    <exclude domain="file" path="." />
    <exclude domain="database" path="." />
    <exclude domain="sharedpref" path="." />
    <exclude domain="external" path="." />
  </cloud-backup>
  <device-transfer>
    <exclude domain="root" path="." />
    <exclude domain="file" path="." />
    <exclude domain="database" path="." />
    <exclude domain="sharedpref" path="." />
    <exclude domain="external" path="." />
  </device-transfer>
</data-extraction-rules>
`;

const V31_STYLES_XML = `<resources xmlns:tools="http://schemas.android.com/tools">
  <style name="AppTheme" parent="Theme.AppCompat.Light.NoActionBar">
    <item name="android:textColor">@android:color/black</item>
    <item name="android:editTextStyle">@style/ResetEditText</item>
    <item name="android:editTextBackground">@drawable/rn_edit_text_material</item>
    <item name="colorPrimary">@color/colorPrimary</item>
    <item name="android:statusBarColor">#000000</item>
    <item name="android:navigationBarColor">#000000</item>
    <item name="android:windowBackground">#000000</item>
    <item name="android:colorBackground">#000000</item>
    <item name="android:windowSplashScreenBackground">#000000</item>
    <item name="android:windowSplashScreenIconBackgroundColor">#000000</item>
  </style>
  <style name="Theme.App.SplashScreen" parent="AppTheme">
    <item name="android:windowBackground">@drawable/splashscreen</item>
    <item name="android:windowSplashScreenBackground">#000000</item>
    <item name="android:windowSplashScreenIconBackgroundColor">#000000</item>
  </style>
</resources>
`;

function upsertStyleItem(styleBody, itemName, value) {
  const escaped = itemName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const itemRegex = new RegExp(`([ \\t]*)<item name="${escaped}">[^<]*<\\/item>`);
  const line = `<item name="${itemName}">${value}</item>`;
  if (itemRegex.test(styleBody)) {
    return styleBody.replace(itemRegex, `$1${line}`);
  }
  return styleBody.replace(/(\s*<\/style>)/, `\n    ${line}$1`);
}

/**
 * Ensures Android pre-API-31 and API-31+ splash & window backgrounds are solid black (#000000)
 * instead of inheriting Light theme's white surface during cold launch.
 */
function applyBlackSplashTheme(resDir) {
  let changed = false;

  const colorsPath = path.join(resDir, 'values', 'colors.xml');
  if (fs.existsSync(colorsPath)) {
    let colors = fs.readFileSync(colorsPath, 'utf8');
    let nextColors = colors
      .replace(/(<color name="splashscreen_background">)[^<]*(<\/color>)/, '$1#000000$2')
      .replace(/(<color name="iconBackground">)[^<]*(<\/color>)/, '$1#000000$2');
    if (nextColors !== colors) {
      fs.writeFileSync(colorsPath, nextColors, 'utf8');
      changed = true;
    }
  }

  const stylesPath = path.join(resDir, 'values', 'styles.xml');
  if (fs.existsSync(stylesPath)) {
    const styles = fs.readFileSync(stylesPath, 'utf8');
    let nextStyles = styles.replace(
      /(<style name="AppTheme"[\s\S]*?<\/style>)/,
      (block) => {
        let updated = block;
        updated = upsertStyleItem(updated, 'android:statusBarColor', '#000000');
        updated = upsertStyleItem(updated, 'android:navigationBarColor', '#000000');
        updated = upsertStyleItem(updated, 'android:windowBackground', '#000000');
        updated = upsertStyleItem(updated, 'android:colorBackground', '#000000');
        return updated;
      }
    );
    if (nextStyles !== styles) {
      fs.writeFileSync(stylesPath, nextStyles, 'utf8');
      changed = true;
    }
  }

  const v31Dir = path.join(resDir, 'values-v31');
  const v31StylesPath = path.join(v31Dir, 'styles.xml');
  const prevV31 = fs.existsSync(v31StylesPath) ? fs.readFileSync(v31StylesPath, 'utf8') : null;
  if (prevV31 !== V31_STYLES_XML) {
    fs.mkdirSync(v31Dir, { recursive: true });
    fs.writeFileSync(v31StylesPath, V31_STYLES_XML, 'utf8');
    changed = true;
  }

  return changed;
}

function upsertManifestTagAttr(tag, attrName, value) {
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const attrRegex = new RegExp(`${escaped}="[^"]*"`);
  if (attrRegex.test(tag)) {
    return tag.replace(attrRegex, `${attrName}="${value}"`);
  }
  return tag.replace(/\s*(\/?>)$/, ` ${attrName}="${value}"$1`);
}

function syncApplicationBackupManifestAttrs(manifestContent) {
  return manifestContent.replace(/<application\b[^>]*>/, (tag) => {
    let nextTag = upsertManifestTagAttr(tag, 'android:allowBackup', 'false');
    nextTag = upsertManifestTagAttr(nextTag, 'android:fullBackupContent', 'false');
    nextTag = upsertManifestTagAttr(nextTag, 'android:dataExtractionRules', DATA_EXTRACTION_RULES_REF);
    return nextTag;
  });
}

function applyDisableAndroidBackup(resDir) {
  const xmlDir = path.join(resDir, 'xml');
  const rulesPath = path.join(xmlDir, 'sonary_data_extraction_rules.xml');
  const prev = fs.existsSync(rulesPath) ? fs.readFileSync(rulesPath, 'utf8') : null;
  if (prev === DATA_EXTRACTION_RULES_XML) {
    return false;
  }
  fs.mkdirSync(xmlDir, { recursive: true });
  fs.writeFileSync(rulesPath, DATA_EXTRACTION_RULES_XML, 'utf8');
  return true;
}

/**
 * Configura timeouts finitos no OkHttpClientProvider padrão do React Native (que usa 0 = infinito).
 * Garante que chamadas `fetch()` (incluindo extensões em segundo plano) nunca fiquem presas
 * indefinidamente com a tela bloqueada mesmo se o agendador JS for suspenso.
 */
function patchMainApplicationOkHttpTimeouts(contents) {
  let next = contents;

  if (!next.includes('import com.facebook.react.modules.network.OkHttpClientProvider')) {
    next = next.replace(
      /(package\s+[\w\.]+)/,
      `$1\n\nimport com.facebook.react.modules.network.OkHttpClientProvider\nimport java.util.concurrent.TimeUnit`
    );
  } else if (!next.includes('import java.util.concurrent.TimeUnit')) {
    next = next.replace(
      /(import com\.facebook\.react\.modules\.network\.OkHttpClientProvider)/,
      `$1\nimport java.util.concurrent.TimeUnit`
    );
  }

  if (!next.includes('OkHttpClientProvider.setOkHttpClientFactory')) {
    const factorySnippet = [
      '    OkHttpClientProvider.setOkHttpClientFactory {',
      '      OkHttpClientProvider.createClientBuilder()',
      '        .connectTimeout(15, TimeUnit.SECONDS)',
      '        .readTimeout(25, TimeUnit.SECONDS)',
      '        .writeTimeout(15, TimeUnit.SECONDS)',
      '        .build()',
      '    }',
    ].join('\n');
    next = next.replace(/(super\.onCreate\(\))/, `$1\n${factorySnippet}`);
  }

  return next;
}

function patchMainActivityEdgeToEdge(contents) {
  let next = contents;
  if (!next.includes('WindowCompat.setDecorFitsSystemWindows(window, false)')) {
    const snippet = [
      '    androidx.core.view.WindowCompat.setDecorFitsSystemWindows(window, false)',
      '    window.navigationBarColor = android.graphics.Color.TRANSPARENT',
    ].join('\n');
    next = next.replace(/(super\.onCreate\([^\)]*\))/, `$1\n${snippet}`);
  }
  return next;
}

function patchMainApplicationSystemInsets(contents) {
  let next = contents;
  if (!next.includes(SYSTEM_INSETS_PACKAGE_IMPORT)) {
    next = next.replace(/(package\s+[\w\.]+)/, `$1\n\n${SYSTEM_INSETS_PACKAGE_IMPORT}`);
  }
  if (!next.includes('add(SonarySystemInsetsPackage())')) {
    if (next.includes('PackageList(this).packages.apply {')) {
      next = next.replace(
        /(PackageList\(this\)\.packages\.apply\s*\{)/,
        `$1\n              add(SonarySystemInsetsPackage())`
      );
    } else {
      next = next.replace(
        /(val packages = PackageList\(this\)\.packages)/,
        `$1\n            packages.add(SonarySystemInsetsPackage())`
      );
    }
  }
  return next;
}

function syncSystemInsetsKotlinFiles(projectRoot) {
  const androidDir = path.join(projectRoot, 'android');
  if (!fs.existsSync(androidDir)) return false;
  const targetDir = path.join(
    androidDir,
    'app',
    'src',
    'main',
    'java',
    'com',
    'sonarypro',
    'app',
    'insets'
  );
  fs.mkdirSync(targetDir, { recursive: true });
  let changed = false;
  for (const [fileName, source] of Object.entries(SYSTEM_INSETS_KOTLIN_FILES)) {
    const filePath = path.join(targetDir, fileName);
    const prev = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
    if (prev !== source) {
      fs.writeFileSync(filePath, source, 'utf8');
      changed = true;
    }
  }
  return changed;
}

function applySystemInsetsPatches(projectRoot) {
  const androidDir = path.join(projectRoot, 'android');
  if (!fs.existsSync(androidDir)) return false;
  let changed = false;

  if (syncSystemInsetsKotlinFiles(projectRoot)) {
    changed = true;
  }

  const mainActivityPath = path.join(
    androidDir,
    'app',
    'src',
    'main',
    'java',
    'com',
    'sonarypro',
    'app',
    'MainActivity.kt'
  );
  if (fs.existsSync(mainActivityPath)) {
    const prev = fs.readFileSync(mainActivityPath, 'utf8');
    const next = patchMainActivityEdgeToEdge(prev);
    if (next !== prev) {
      fs.writeFileSync(mainActivityPath, next, 'utf8');
      changed = true;
    }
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
    const next = patchMainApplicationSystemInsets(prev);
    if (next !== prev) {
      fs.writeFileSync(mainAppPath, next, 'utf8');
      changed = true;
    }
  }

  return changed;
}

/**
 * Expo Config Plugin para Android 14+ (API 34) Startup & Deadlock Fix
 *
 * 1. Desativa popups flutuantes nativos do DevLoadingView no MainActivity e MainApplication
 *    para evitar que o WindowManager do Android 14 trave em mShownAlpha = 0.0 (tela preta).
 * 2. Garante que o MainActivity utilize android:theme="@style/AppTheme" com splash preta (#000000).
 */
const withAndroidStartupFix = (config) => {
  // 1. Modifica MainActivity
  config = withMainActivity(config, (modConfig) => {
    let contents = modConfig.modResults.contents;

    // Injeta import se ausente
    if (!contents.includes('DefaultDevLoadingViewImplementation')) {
      contents = contents.replace(
        /(package\s+[\w\.]+)/,
        `$1\n\nimport com.facebook.react.devsupport.DefaultDevLoadingViewImplementation`
      );
    }

    // Injeta chamada dentro de onCreate
    if (!contents.includes('DefaultDevLoadingViewImplementation.setDevLoadingEnabled(false)')) {
      if (contents.includes('super.onCreate')) {
        contents = contents.replace(
          /(override\s+fun\s+onCreate\s*\([^)]*\)\s*\{)/,
          `$1\n    DefaultDevLoadingViewImplementation.setDevLoadingEnabled(false)`
        );
      } else {
        // Se onCreate não existir, cria o método
        contents = contents.replace(
          /(class\s+MainActivity\s*:\s*ReactActivity\(\)\s*\{)/,
          `$1\n  override fun onCreate(savedInstanceState: android.os.Bundle?) {\n    DefaultDevLoadingViewImplementation.setDevLoadingEnabled(false)\n    super.onCreate(null)\n  }\n`
        );
      }
    }

    // Força formato de janela 32-bit RGBA_8888 para reduzir color banding em gradientes escuros
    if (!contents.includes('PixelFormat.RGBA_8888')) {
      contents = contents.replace(
        /(class\s+MainActivity\s*:\s*ReactActivity\(\)\s*\{)/,
        `$1\n  override fun onAttachedToWindow() {\n    super.onAttachedToWindow()\n    window?.setFormat(android.graphics.PixelFormat.RGBA_8888)\n  }\n`
      );
    }

    // Converte intent de notificação de apoio em deep link na abertura/cold start sem corrida com BroadcastReceiver
    if (!contents.includes('applySupportNotificationDeepLink')) {
      if (!contents.includes('import android.content.Intent')) {
        contents = contents.replace(
          /(package\s+[\w\.]+)/,
          `$1\n\nimport android.content.Intent\nimport android.net.Uri\nimport expo.modules.notifications.service.NotificationsService`
        );
      }
      contents = contents.replace(
        /(class\s+MainActivity\s*:\s*ReactActivity\(\)\s*\{)/,
        `$1\n  private fun applySupportNotificationDeepLink(targetIntent: Intent?) {\n    if (targetIntent == null || targetIntent.data != null) return\n    try {\n      val response = NotificationsService.getNotificationResponseFromOpenIntent(targetIntent) ?: return\n      val targetTab = response.notification.notificationRequest.content.body?.optString("targetTab")\n      if (targetTab == "support") {\n        val identifier = response.notification.notificationRequest.identifier\n        targetIntent.action = Intent.ACTION_VIEW\n        targetIntent.data = Uri.Builder()\n          .scheme("com.sonarypro.app")\n          .authority("support")\n          .appendQueryParameter("nid", identifier)\n          .build()\n      }\n    } catch (_: Throwable) {\n      // Never block Activity launch if notification extras cannot be parsed\n    }\n  }\n`
      );
      contents = contents.replace(
        /(super\.onCreate\([^\)]*\))/,
        `applySupportNotificationDeepLink(intent)\n    $1`
      );
      if (!contents.includes('override fun onNewIntent')) {
        contents = contents.replace(
          /(override\s+fun\s+getMainComponentName)/,
          `override fun onNewIntent(intent: Intent) {\n    applySupportNotificationDeepLink(intent)\n    setIntent(intent)\n    super.onNewIntent(intent)\n  }\n\n  $1`
        );
      }
    }

    // Habilita edge-to-edge inferior na MainActivity (barra de gestos translúcida no player expandido)
    contents = patchMainActivityEdgeToEdge(contents);

    modConfig.modResults.contents = contents;
    return modConfig;
  });

  // 2. Modifica MainApplication
  config = withMainApplication(config, (modConfig) => {
    let contents = modConfig.modResults.contents;

    // Injeta import se ausente
    if (!contents.includes('DefaultDevLoadingViewImplementation')) {
      contents = contents.replace(
        /(package\s+[\w\.]+)/,
        `$1\n\nimport com.facebook.react.devsupport.DefaultDevLoadingViewImplementation`
      );
    }

    // Injeta chamada dentro de onCreate
    if (!contents.includes('DefaultDevLoadingViewImplementation.setDevLoadingEnabled(false)')) {
      contents = contents.replace(
        /(super\.onCreate\(\))/,
        `$1\n    DefaultDevLoadingViewImplementation.setDevLoadingEnabled(false)`
      );
    }

    // Configura timeouts finitos no OkHttpClientProvider do RN para fetch() em segundo plano
    contents = patchMainApplicationOkHttpTimeouts(contents);

    // Registra módulo nativo de leitura do bottom inset da barra de navegação
    contents = patchMainApplicationSystemInsets(contents);

    modConfig.modResults.contents = contents;
    return modConfig;
  });

  // 3. Modifica AndroidManifest para garantir AppTheme e windowSoftInputMode="adjustNothing" na MainActivity
  config = withAndroidManifest(config, (modConfig) => {
    const mainApplication = AndroidConfig.Manifest.getMainApplicationOrThrow(modConfig.modResults);
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(modConfig.modResults);

    mainApplication.$['android:theme'] = '@style/AppTheme';
    mainApplication.$['android:allowBackup'] = 'false';
    mainApplication.$['android:fullBackupContent'] = 'false';
    mainApplication.$['android:dataExtractionRules'] = DATA_EXTRACTION_RULES_REF;
    mainActivity.$['android:theme'] = '@style/AppTheme';
    mainActivity.$['android:windowSoftInputMode'] = 'adjustNothing';

    return modConfig;
  });

  // 4. Aplica fundo preto (#000000) na Splash Screen nativa e desativa backup automático do Android
  config = withDangerousMod(config, [
    'android',
    (modConfig) => {
      const resDir = path.join(modConfig.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res');
      applyBlackSplashTheme(resDir);
      applyDisableAndroidBackup(resDir);
      syncSystemInsetsKotlinFiles(modConfig.modRequest.projectRoot);
      return modConfig;
    },
  ]);

  return config;
};

withAndroidStartupFix.applyBlackSplashTheme = applyBlackSplashTheme;
withAndroidStartupFix.applyDisableAndroidBackup = applyDisableAndroidBackup;
withAndroidStartupFix.syncApplicationBackupManifestAttrs = syncApplicationBackupManifestAttrs;
withAndroidStartupFix.patchMainApplicationOkHttpTimeouts = patchMainApplicationOkHttpTimeouts;
withAndroidStartupFix.patchMainActivityEdgeToEdge = patchMainActivityEdgeToEdge;
withAndroidStartupFix.patchMainApplicationSystemInsets = patchMainApplicationSystemInsets;
withAndroidStartupFix.syncSystemInsetsKotlinFiles = syncSystemInsetsKotlinFiles;
withAndroidStartupFix.applySystemInsetsPatches = applySystemInsetsPatches;
module.exports = withAndroidStartupFix;

