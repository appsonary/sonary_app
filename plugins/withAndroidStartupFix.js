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
      return modConfig;
    },
  ]);

  return config;
};

withAndroidStartupFix.applyBlackSplashTheme = applyBlackSplashTheme;
withAndroidStartupFix.applyDisableAndroidBackup = applyDisableAndroidBackup;
withAndroidStartupFix.syncApplicationBackupManifestAttrs = syncApplicationBackupManifestAttrs;
withAndroidStartupFix.patchMainApplicationOkHttpTimeouts = patchMainApplicationOkHttpTimeouts;
module.exports = withAndroidStartupFix;

