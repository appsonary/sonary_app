const test = require('node:test');
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const React = require('react');
const renderer = require('react-test-renderer');
require('./setup');

const TrackCard = require('../components/TrackCard').default;
const NavigationTabBar = require('../components/NavigationTabBar').default;
const {
  computeAndroidAssetsHash,
  syncGradleVersions,
  syncAndroidAppName,
  syncMainActivityManifestAttrs,
  syncNativeBuildMemoryLimits,
} = require('../scripts/patch-android');
const { patchTrackPlayerMusicService } = require('../plugins/withTrackPlayerFGS');
const {
  applyDisableAndroidBackup,
  syncApplicationBackupManifestAttrs,
} = require('../plugins/withAndroidStartupFix');

test('Android icon cache guard: app.json bumps versionCode and patch-android.js syncs Gradle & detects asset hash changes', () => {
  const rootDir = path.resolve(__dirname, '..');
  const appJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'app.json'), 'utf8'));

  assert.strictEqual(appJson.expo?.name, 'Sonary', 'app.json expo.name must be "Sonary"');
  assert.ok(
    Number.isInteger(appJson.expo?.android?.versionCode) && appJson.expo.android.versionCode >= 3,
    `app.json expo.android.versionCode should be >= 3 (got ${appJson.expo?.android?.versionCode})`
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-patch-test-'));
  try {
    const tmpAppJsonPath = path.join(tmpRoot, 'app.json');
    const tmpAssetsDir = path.join(tmpRoot, 'assets');
    const tmpGradlePath = path.join(tmpRoot, 'build.gradle');
    const tmpAndroidDir = path.join(tmpRoot, 'android');
    const tmpValuesDir = path.join(tmpAndroidDir, 'app', 'src', 'main', 'res', 'values');
    fs.mkdirSync(tmpAssetsDir, { recursive: true });
    fs.mkdirSync(tmpValuesDir, { recursive: true });
    fs.writeFileSync(
      tmpAppJsonPath,
      JSON.stringify({
        expo: {
          name: 'Sonary',
          version: '1.0.5',
          icon: './assets/icon.png',
          android: {
            versionCode: 7,
            adaptiveIcon: { foregroundImage: './assets/adaptive-icon.png', backgroundColor: '#000000' },
          },
        },
      })
    );
    fs.writeFileSync(path.join(tmpAssetsDir, 'icon.png'), 'icon-v1');
    fs.writeFileSync(path.join(tmpAssetsDir, 'adaptive-icon.png'), 'adaptive-v1');
    fs.writeFileSync(
      tmpGradlePath,
      'defaultConfig {\n  versionCode 1\n  versionName "1.0.0"\n}\n'
    );
    fs.writeFileSync(
      path.join(tmpValuesDir, 'strings.xml'),
      '<resources>\n  <string name="app_name">Sonary Pro</string>\n</resources>\n'
    );
    fs.writeFileSync(
      path.join(tmpAndroidDir, 'settings.gradle'),
      "rootProject.name = 'Sonary Pro'\n"
    );

    const hash1 = computeAndroidAssetsHash(tmpRoot);
    fs.writeFileSync(path.join(tmpAssetsDir, 'adaptive-icon.png'), 'adaptive-v2');
    const hash2 = computeAndroidAssetsHash(tmpRoot);
    assert.notStrictEqual(hash1, hash2, 'Assets hash must change when adaptive-icon.png changes');

    const synced = syncGradleVersions(tmpGradlePath, JSON.parse(fs.readFileSync(tmpAppJsonPath, 'utf8')));
    assert.strictEqual(synced, true, 'syncGradleVersions should update mismatched versionCode/versionName');
    const updatedGradle = fs.readFileSync(tmpGradlePath, 'utf8');
    assert.ok(updatedGradle.includes('versionCode 7'), 'Gradle versionCode should match app.json');
    assert.ok(updatedGradle.includes('versionName "1.0.5"'), 'Gradle versionName should match app.json');

    const nameSynced = syncAndroidAppName(tmpAndroidDir, JSON.parse(fs.readFileSync(tmpAppJsonPath, 'utf8')));
    assert.strictEqual(nameSynced, true, 'syncAndroidAppName should update strings.xml and settings.gradle');
    assert.ok(
      fs.readFileSync(path.join(tmpValuesDir, 'strings.xml'), 'utf8').includes('<string name="app_name">Sonary</string>'),
      'strings.xml app_name must match app.json name'
    );
    assert.ok(
      fs.readFileSync(path.join(tmpAndroidDir, 'settings.gradle'), 'utf8').includes("rootProject.name = 'Sonary'"),
      'settings.gradle rootProject.name must match app.json name'
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('NavigationTabBar renders 4 equal tabs including Apoiar and continuous SVG LinearGradient overlay', () => {
  let lastTab = null;
  let tree;
  renderer.act(() => {
    tree = renderer.create(
      React.createElement(NavigationTabBar, {
        activeTab: 'support',
        onTabChange: (tab) => {
          lastTab = tab;
        },
        playlistCount: 2,
        downloadCount: 1,
      })
    );
  });

  const fadeContainer = tree.root.findByProps({ testID: 'bottom-nav-fade' });
  const linearGradients = fadeContainer.findAll((n) => n.props?.tag === 'LinearGradient');
  const stops = fadeContainer.findAll((n) => n.props?.tag === 'Stop');

  assert.strictEqual(linearGradients.length, 1, 'Expected a single continuous SVG LinearGradient');
  assert.ok(stops.length >= 8, `Expected smooth multi-stop gradient (got ${stops.length})`);

  const tabs = tree.root
    .findAllByType('TouchableOpacity')
    .filter((n) => n.props?.accessibilityRole === 'tab');
  assert.strictEqual(tabs.length, 4, 'NavigationTabBar must render 4 equal tabs');
  const supportTab = tabs.find((t) => t.props?.accessibilityLabel === 'Apoiar');
  assert.ok(supportTab, '4th tab must have accessibilityLabel="Apoiar"');
  assert.strictEqual(supportTab.props.accessibilityState?.selected, true);
  assert.strictEqual(supportTab.props.style?.flex, 1);

  const heartIcon = supportTab.find(
    (n) => n.type === 'VectorIcon' && n.props?.family === 'MaterialCommunityIcons'
  );
  assert.strictEqual(heartIcon.props.name, 'hand-heart');
  assert.strictEqual(heartIcon.props.size, 22);
  assert.strictEqual(heartIcon.props.color, '#FFFFFF');

  renderer.act(() => {
    tabs[0].props.onPress();
  });
  assert.strictEqual(lastTab, 'search');

  renderer.act(() => {
    tree.update(
      React.createElement(NavigationTabBar, {
        activeTab: 'search',
        onTabChange: () => {},
        playlistCount: 2,
        downloadCount: 1,
      })
    );
  });
  const inactiveHeartIcon = tree.root
    .findAllByType('TouchableOpacity')
    .find((n) => n.props?.accessibilityLabel === 'Apoiar')
    .find((n) => n.type === 'VectorIcon' && n.props?.family === 'MaterialCommunityIcons');
  assert.strictEqual(inactiveHeartIcon.props.name, 'hand-heart-outline');
  assert.strictEqual(inactiveHeartIcon.props.color, '#B3B3B3');
});

test('Animation UI-thread audit: zero useNativeDriver: false, isolated useProgress, and lazy TrackContextSheet', async () => {
  const rootDir = path.resolve(__dirname, '..');
  const trackCardSrc = fs.readFileSync(path.join(rootDir, 'components', 'TrackCard.tsx'), 'utf8');
  const nowPlayingSrc = fs.readFileSync(
    path.join(rootDir, 'components', 'NowPlayingModal.tsx'),
    'utf8'
  );

  assert.strictEqual(
    /useNativeDriver\s*:\s*false/.test(trackCardSrc),
    false,
    'TrackCard.tsx must never use useNativeDriver: false'
  );
  assert.strictEqual(
    /useNativeDriver\s*:\s*false/.test(nowPlayingSrc),
    false,
    'NowPlayingModal.tsx must never use useNativeDriver: false'
  );

  const nowPlayingBody = nowPlayingSrc.slice(
    nowPlayingSrc.indexOf('export default function NowPlayingModal')
  );
  assert.strictEqual(
    /\buseProgress\s*\(/.test(nowPlayingBody),
    false,
    'Root NowPlayingModal must not call useProgress(250) directly'
  );

  let cardTree;
  await renderer.act(async () => {
    cardTree = renderer.create(
      React.createElement(TrackCard, {
        track: { id: 't1', title: 'Track One', artist: 'Artist One', duration: 180 },
        onPress: () => {},
        onAddToPlaylist: () => {},
      })
    );
  });

  assert.strictEqual(
    cardTree.root.findAllByType('Modal').length,
    0,
    'Closed TrackCard must not eagerly mount its bottom sheet Modal'
  );

  // PanGestureHandler com Animated.event(..., { useNativeDriver: true }) exige Animated.View como filho direto no Hermes/Android
  const horizontalPanSnippet = nowPlayingSrc.slice(
    nowPlayingSrc.indexOf('testID="player-horizontal-pan"'),
    nowPlayingSrc.indexOf('testID="player-horizontal-pan"') + 1200
  );
  assert.ok(
    horizontalPanSnippet.includes('<Animated.View style={styles.container}>'),
    'player-horizontal-pan must wrap an Animated.View so native Animated.event attaches cleanly without RCTView error'
  );
  assert.ok(
    /\.onEnd\([\s\S]{0,400}basePositionsSV\.value = \{ \.\.\.positionsSV\.value \}/.test(
      nowPlayingSrc
    ) && nowPlayingSrc.includes('stableQueueKeysRef'),
    'Queue drop must commit basePositionsSV atomically on UI thread in onEnd and keep React DOM order fixed'
  );
  const ambientGlowIdx = nowPlayingSrc.indexOf('<AmbientGlowBackground');
  const ambientGlowWrapperStart = nowPlayingSrc.lastIndexOf('<Animated.View', ambientGlowIdx);
  const ambientGlowSnippet = nowPlayingSrc.slice(ambientGlowWrapperStart, ambientGlowIdx + 40);
  assert.ok(
    /renderToHardwareTextureAndroid(?:=\{true\})?/.test(ambientGlowSnippet) &&
      !ambientGlowSnippet.includes('!isQueueSheetVisible'),
    'NowPlayingModal must keep static AmbientGlowBackground layer cached in a hardware texture even while sheets are open'
  );
  const modalContentSnippet = nowPlayingSrc.slice(
    nowPlayingSrc.indexOf('styles.modalContentWrapper') - 140,
    nowPlayingSrc.indexOf('styles.modalContentWrapper') + 80
  );
  assert.strictEqual(
    modalContentSnippet.includes('renderToHardwareTextureAndroid'),
    false,
    'modalContentWrapper must NOT set renderToHardwareTextureAndroid because its children animate opacity/transform every frame (causes full-screen FBO thrashing)'
  );
  const queueSheetSnippet = nowPlayingSrc.slice(
    nowPlayingSrc.indexOf('styles.queueSheetContainer') - 120,
    nowPlayingSrc.indexOf('styles.queueSheetContainer') + 120
  );
  assert.strictEqual(
    queueSheetSnippet.includes('renderToHardwareTextureAndroid'),
    false,
    'queueSheetContainer must not permanently enable renderToHardwareTextureAndroid while reordering rows'
  );
  const queueThumbSnippet = nowPlayingSrc.slice(
    nowPlayingSrc.indexOf('styles.queueThumbImg') - 240,
    nowPlayingSrc.indexOf('styles.queueThumbImg') + 60
  );
  assert.ok(
    queueThumbSnippet.includes('transition={0}') && queueThumbSnippet.includes('recyclingKey='),
    'QueueTrackRow artwork thumbnail must use expo-image with transition={0} and recyclingKey to prevent recycled cover flash'
  );
  const appSrc = fs.readFileSync(path.join(rootDir, 'App.tsx'), 'utf8');
  assert.ok(
    appSrc.includes('upcomingQueue') && appSrc.includes('queue={upcomingQueue}'),
    'App.tsx must pass memoized upcomingQueue prop to NowPlayingModal'
  );
});

test('TrackPlayer MusicService guard: patchTrackPlayerMusicService skips NotificationForwarderActivity and guards exitProcess(0) when downloads are running idempotently', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-rntp-guard-'));
  try {
    const svcDir = path.join(
      tmpRoot,
      'node_modules',
      'react-native-track-player',
      'android',
      'src',
      'main',
      'java',
      'com',
      'doublesymmetry',
      'trackplayer',
      'service'
    );
    fs.mkdirSync(svcDir, { recursive: true });
    const svcPath = path.join(svcDir, 'MusicService.kt');
    fs.writeFileSync(
      svcPath,
      'class MusicService {\n  override fun onTaskRemoved(rootIntent: Intent?) {\n    super.onTaskRemoved(rootIntent)\n    if (!::player.isInitialized) return\n    stopSelf()\n    exitProcess(0)\n  }\n}\n'
    );

    assert.strictEqual(patchTrackPlayerMusicService(tmpRoot), true);
    const patched = fs.readFileSync(svcPath, 'utf8');
    assert.ok(
      patched.includes('if (rootIntent?.component?.className == "expo.modules.notifications.service.NotificationForwarderActivity") return'),
      'MusicService.onTaskRemoved should ignore NotificationForwarderActivity task removal'
    );
    assert.ok(
      patched.includes('System.getProperty("sonary.downloads.running") != "true"'),
      'MusicService.onTaskRemoved should guard exitProcess(0) when sonary.downloads.running is true'
    );
    assert.strictEqual(patchTrackPlayerMusicService(tmpRoot), false, 'Second call must be idempotent');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AndroidManifest soft input guard: syncMainActivityManifestAttrs enforces adjustNothing idempotently', () => {
  const sampleManifest =
    '<manifest><application><activity android:name=".MainActivity" android:windowSoftInputMode="adjustResize" android:theme="@style/Other"></activity></application></manifest>';
  const patched = syncMainActivityManifestAttrs(sampleManifest);
  assert.ok(patched.includes('android:windowSoftInputMode="adjustNothing"'));
  assert.ok(!patched.includes('adjustResize'));
  assert.ok(patched.includes('android:theme="@style/AppTheme"'));
  assert.strictEqual(syncMainActivityManifestAttrs(patched), patched, 'Patch must be idempotent');

  const withoutAttr = '<manifest><application><activity android:name=".MainActivity"></activity></application></manifest>';
  const inserted = syncMainActivityManifestAttrs(withoutAttr);
  assert.ok(inserted.includes('android:windowSoftInputMode="adjustNothing"'));
  assert.ok(inserted.includes('android:theme="@style/AppTheme"'));
});

test('Android Auto Backup disabled: app.json, AndroidManifest attributes, and data_extraction_rules.xml are enforced idempotently', () => {
  const rootDir = path.resolve(__dirname, '..');
  const appJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'app.json'), 'utf8'));
  assert.strictEqual(appJson.expo?.android?.allowBackup, false, 'app.json must set android.allowBackup=false');

  const manifestWithBackup =
    '<manifest><application android:name=".MainApplication" android:allowBackup="true"><activity android:name=".MainActivity"/></application></manifest>';
  const patched = syncApplicationBackupManifestAttrs(manifestWithBackup);
  assert.ok(patched.includes('android:allowBackup="false"'));
  assert.ok(!patched.includes('android:allowBackup="true"'));
  assert.ok(patched.includes('android:fullBackupContent="false"'));
  assert.ok(patched.includes('android:dataExtractionRules="@xml/sonary_data_extraction_rules"'));
  assert.strictEqual(syncApplicationBackupManifestAttrs(patched), patched, 'Manifest backup patch must be idempotent');

  const manifestWithoutAttrs = '<manifest><application android:name=".MainApplication"></application></manifest>';
  const inserted = syncApplicationBackupManifestAttrs(manifestWithoutAttrs);
  assert.ok(inserted.includes('android:allowBackup="false"'));
  assert.ok(inserted.includes('android:fullBackupContent="false"'));
  assert.ok(inserted.includes('android:dataExtractionRules="@xml/sonary_data_extraction_rules"'));

  const tmpResDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-backup-rules-'));
  try {
    assert.strictEqual(applyDisableAndroidBackup(tmpResDir), true);
    const xmlPath = path.join(tmpResDir, 'xml', 'sonary_data_extraction_rules.xml');
    const xml = fs.readFileSync(xmlPath, 'utf8');
    assert.ok(xml.includes('<cloud-backup>') && xml.includes('<device-transfer>'));
    for (const domain of ['root', 'file', 'database', 'sharedpref', 'external']) {
      const matches = xml.match(new RegExp(`<exclude domain="${domain}" path="\\." />`, 'g')) || [];
      assert.strictEqual(matches.length, 2, `Domain "${domain}" must be excluded from cloud-backup and device-transfer`);
    }
    assert.strictEqual(applyDisableAndroidBackup(tmpResDir), false, 'Second call must be idempotent');
  } finally {
    fs.rmSync(tmpResDir, { recursive: true, force: true });
  }
});

test('BackgroundDownloads plugin: applies WorkManager, dataSync FGS, MainApplication package, and Kotlin worker idempotently', () => {
  const {
    applyBackgroundDownloadPatches,
  } = require('../plugins/withBackgroundDownloads');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-bg-dl-'));
  try {
    const appDir = path.join(tmpRoot, 'android', 'app');
    const javaDir = path.join(appDir, 'src', 'main', 'java', 'com', 'sonarypro', 'app');
    fs.mkdirSync(javaDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'build.gradle'),
      'dependencies {\n    implementation("com.facebook.react:react-android")\n}\n'
    );
    fs.writeFileSync(
      path.join(javaDir, 'MainApplication.kt'),
      'package com.sonarypro.app\nclass MainApplication {\n  fun getPackages(): List<ReactPackage> {\n    return PackageList(this).packages\n  }\n}\n'
    );
    fs.writeFileSync(
      path.join(appDir, 'src', 'main', 'AndroidManifest.xml'),
      '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n  <application>\n  </application>\n</manifest>\n'
    );

    const downloadsDir = path.join(javaDir, 'downloads');
    fs.mkdirSync(downloadsDir, { recursive: true });
    const obsoleteFile = path.join(downloadsDir, 'ObsoleteLegacyClient.kt');
    fs.writeFileSync(obsoleteFile, 'package com.sonarypro.app.downloads\nobject ObsoleteLegacyClient\n');

    assert.strictEqual(applyBackgroundDownloadPatches(tmpRoot), true);

    const gradle = fs.readFileSync(path.join(appDir, 'build.gradle'), 'utf8');
    assert.ok(gradle.includes('androidx.work:work-runtime-ktx:2.9.0'));

    const mainApp = fs.readFileSync(path.join(javaDir, 'MainApplication.kt'), 'utf8');
    assert.ok(mainApp.includes('SonaryDownloadPackage()'));

    const manifest = fs.readFileSync(path.join(appDir, 'src', 'main', 'AndroidManifest.xml'), 'utf8');
    assert.ok(manifest.includes('android.permission.FOREGROUND_SERVICE_DATA_SYNC'));
    assert.ok(manifest.includes('androidx.work.impl.foreground.SystemForegroundService'));
    assert.ok(manifest.includes('android:foregroundServiceType="dataSync"'));
    assert.ok(manifest.includes('SonaryDownloadCancelReceiver'));

    assert.ok(fs.existsSync(path.join(downloadsDir, 'SonaryDownloadWorker.kt')));
    assert.ok(fs.existsSync(path.join(downloadsDir, 'SonaryDownloadEvents.kt')));
    assert.ok(fs.existsSync(path.join(downloadsDir, 'SonaryDownloadDb.kt')));
    assert.ok(fs.existsSync(path.join(downloadsDir, 'SonaryDownloadModule.kt')));
    assert.strictEqual(
      fs.existsSync(obsoleteFile),
      false,
      'syncDownloadKotlinFiles must prune obsolete generated Kotlin files'
    );

    const dbKt = fs.readFileSync(path.join(downloadsDir, 'SonaryDownloadDb.kt'), 'utf8');
    assert.ok(dbKt.includes('sonary_downloads.db'), 'Kotlin DB must use dedicated sonary_downloads.db');
    assert.ok(dbKt.includes('SQLiteOpenHelper'), 'Kotlin DB must use singleton SQLiteOpenHelper');
    assert.ok(dbKt.includes('DB_VERSION = 2'), 'Kotlin DB must bump schema version for streamUrl/headersJson');
    assert.ok(dbKt.includes('streamUrl') && dbKt.includes('headersJson'), 'Kotlin DB must persist streamUrl and headersJson');
    assert.ok(!dbKt.includes('sonary.db'), 'Kotlin DB must never open expo-sqlite sonary.db');
    assert.ok(!dbKt.includes('downloaded_tracks'), 'Kotlin DB must never write downloaded_tracks directly');

    const workerKt = fs.readFileSync(path.join(downloadsDir, 'SonaryDownloadWorker.kt'), 'utf8');
    assert.ok(
      workerKt.includes('System.setProperty("sonary.downloads.running", "true")') &&
        workerKt.includes('System.setProperty("sonary.downloads.running", "false")'),
      'SonaryDownloadWorker must manage sonary.downloads.running system property'
    );
    assert.ok(
      workerKt.includes('private suspend fun trySetForegroundSafely(info: ForegroundInfo)') &&
        workerKt.includes('notificationManager.notify('),
      'SonaryDownloadWorker must guard setForeground via trySetForegroundSafely and use notificationManager.notify for progress'
    );
    assert.ok(
      workerKt.includes('db.clearStreamInfo(item.trackId)') &&
        workerKt.includes('resolveStreamForItem(item, forceRefresh = true)'),
      'SonaryDownloadWorker must clear stale streamUrl and request a fresh stream via JS MediaProvider bridge before retry'
    );
    assert.ok(
      workerKt.includes('parseHeadersJson'),
      'SonaryDownloadWorker must apply dynamic HTTP headers from headersJson'
    );
    assert.ok(
      workerKt.includes('pausedForJs = true') && workerKt.includes('!pausedForJs'),
      'SonaryDownloadWorker must break outer loop on StreamPendingJsException to avoid infinite retry loop'
    );

    const moduleKt = fs.readFileSync(path.join(downloadsDir, 'SonaryDownloadModule.kt'), 'utf8');
    assert.ok(
      moduleKt.includes('ExistingWorkPolicy.REPLACE') && moduleKt.includes('ExistingWorkPolicy.KEEP'),
      'SonaryDownloadModule must use REPLACE when worker is not running and KEEP when running'
    );
    assert.ok(
      moduleKt.includes('fun updateTrackStream(') && moduleKt.includes('fun provideResolvedStream('),
      'SonaryDownloadModule must expose stream pre-resolution and on-demand bridge methods'
    );

    assert.strictEqual(applyBackgroundDownloadPatches(tmpRoot), false, 'Second call must be idempotent');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Native CMake memory guard: syncNativeBuildMemoryLimits caps Gradle workers and Ninja compile pool idempotently', () => {
  const tmpAndroid = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-cmake-mem-'));
  try {
    const propsPath = path.join(tmpAndroid, 'gradle.properties');
    const gradlePath = path.join(tmpAndroid, 'build.gradle');
    fs.writeFileSync(propsPath, 'org.gradle.jvmargs=-Xmx2048m\n');
    fs.writeFileSync(gradlePath, 'allprojects {}\n');

    assert.strictEqual(syncNativeBuildMemoryLimits(tmpAndroid), true);
    assert.ok(fs.readFileSync(propsPath, 'utf8').includes('org.gradle.workers.max=2'));
    assert.ok(fs.readFileSync(gradlePath, 'utf8').includes('CMAKE_JOB_POOLS=compile='));
    assert.strictEqual(syncNativeBuildMemoryLimits(tmpAndroid), false, 'Second call must be idempotent');
  } finally {
    fs.rmSync(tmpAndroid, { recursive: true, force: true });
  }
});

test('Android System Insets & Edge-to-Edge: patches MainActivity, MainApplication, Kotlin module idempotently and normalizes dp insets', () => {
  const {
    patchMainActivityEdgeToEdge,
    patchMainApplicationSystemInsets,
    applySystemInsetsPatches,
  } = require('../plugins/withAndroidStartupFix');
  const { normalizeNavBarInsetDp } = require('../services/systemInsets');

  assert.strictEqual(normalizeNavBarInsetDp(24.4), 24);
  assert.strictEqual(normalizeNavBarInsetDp(48), 48);
  assert.strictEqual(normalizeNavBarInsetDp(0), 0);
  assert.strictEqual(normalizeNavBarInsetDp(-5), 0);
  assert.strictEqual(normalizeNavBarInsetDp(null), 0);

  const sampleActivity =
    'package com.sonarypro.app\nclass MainActivity : ReactActivity() {\n  override fun onCreate(savedInstanceState: Bundle?) {\n    super.onCreate(null)\n  }\n}\n';
  const patchedActivity = patchMainActivityEdgeToEdge(sampleActivity);
  assert.ok(patchedActivity.includes('WindowCompat.setDecorFitsSystemWindows(window, false)'));
  assert.ok(patchedActivity.includes('window.navigationBarColor = android.graphics.Color.TRANSPARENT'));
  assert.strictEqual(patchMainActivityEdgeToEdge(patchedActivity), patchedActivity);

  const sampleApp =
    'package com.sonarypro.app\nclass MainApplication : Application() {\n  fun getPackages() = PackageList(this).packages.apply {\n  }\n}\n';
  const patchedApp = patchMainApplicationSystemInsets(sampleApp);
  assert.ok(patchedApp.includes('import com.sonarypro.app.insets.SonarySystemInsetsPackage'));
  assert.ok(patchedApp.includes('add(SonarySystemInsetsPackage())'));
  assert.strictEqual(patchMainApplicationSystemInsets(patchedApp), patchedApp);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-sys-insets-'));
  try {
    const appSrcDir = path.join(tmpRoot, 'android', 'app', 'src', 'main', 'java', 'com', 'sonarypro', 'app');
    fs.mkdirSync(appSrcDir, { recursive: true });
    fs.writeFileSync(path.join(appSrcDir, 'MainActivity.kt'), sampleActivity);
    fs.writeFileSync(path.join(appSrcDir, 'MainApplication.kt'), sampleApp);

    assert.strictEqual(applySystemInsetsPatches(tmpRoot), true);
    assert.ok(fs.existsSync(path.join(appSrcDir, 'insets', 'SonarySystemInsetsModule.kt')));
    assert.ok(fs.existsSync(path.join(appSrcDir, 'insets', 'SonarySystemInsetsPackage.kt')));
    assert.strictEqual(applySystemInsetsPatches(tmpRoot), false, 'Second call must be idempotent');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Perf regression: player-scroll-reading-surface stays outside AmbientGlowBackground HW texture, Skia Canvas stays pre-warmed in persistentMode, and Hero MarqueeText pauses when collapsed', async () => {
  const NowPlayingModal = require('../components/NowPlayingModal').default;
  const { AmbientGlowBackground } = require('../components/AmbientGlowBackground');
  const { MarqueeText } = require('../components/MarqueeText');

  const sampleTrack = {
    id: 'perf_track_1',
    url: 'https://example.com/perf.m4a',
    title: 'Very Long Song Title For Marquee Testing',
    artist: 'Very Long Artist Name For Marquee Testing',
    artwork: 'https://example.com/perf.jpg',
    duration: 210,
  };

  let tree;
  await renderer.act(async () => {
    tree = renderer.create(
      React.createElement(NowPlayingModal, {
        visible: false,
        persistentMode: true,
        isModalActive: false,
        isMiniDragging: false,
        onClose: () => {},
        track: sampleTrack,
        isPlaying: true,
        isBuffering: false,
        onTogglePlay: () => {},
        onSkipNext: () => {},
        onSkipPrevious: () => {},
      })
    );
  });

  try {
    const root = tree.root;
    const hwLayerNode = root.find(
      (n) => n.type === 'View' && n.props?.renderToHardwareTextureAndroid === true
    );
    assert.ok(hwLayerNode, 'Static AmbientGlowBackground wrapper with renderToHardwareTextureAndroid must exist');
    assert.strictEqual(
      hwLayerNode.findAllByType(AmbientGlowBackground).length,
      1,
      'AmbientGlowBackground must live inside the static renderToHardwareTextureAndroid wrapper'
    );
    assert.strictEqual(
      hwLayerNode.findAll((n) => n.props?.testID === 'player-scroll-reading-surface').length,
      0,
      'player-scroll-reading-surface must NOT be inside the renderToHardwareTextureAndroid wrapper'
    );
    assert.strictEqual(
      root.findAll((n) => n.type === 'View' && n.props?.testID === 'player-scroll-reading-surface').length,
      1,
      'player-scroll-reading-surface must still render as sibling outside the HW layer'
    );

    // Collapsed persistentMode: Skia Canvas remains pre-warmed, Hero & Sticky marquees pause, only visible compactMiniBar runs
    assert.strictEqual(
      root.findAllByType('SkiaCanvas').length,
      1,
      'Skia Canvas must stay pre-warmed in persistentMode to prevent black flash on open/drag'
    );
    const heroTitleCollapsed = root.findByProps({ testID: 'hero-title-cluster' }).findByType(MarqueeText);
    const miniBarCollapsedMarquees = root
      .findByProps({ testID: 'player-morph-mini-bar' })
      .findAllByType(MarqueeText);
    const stickyCollapsedMarquees = root
      .findByProps({ testID: 'player-sticky-collapsed-header' })
      .findAllByType(MarqueeText);
    assert.strictEqual(heroTitleCollapsed.props.active, false, 'Hero MarqueeText must pause when collapsed');
    assert.ok(
      miniBarCollapsedMarquees.length === 2 && miniBarCollapsedMarquees.every((m) => m.props.active === true),
      'Visible compactMiniBar MarqueeText must run when collapsed and idle'
    );
    assert.ok(
      stickyCollapsedMarquees.length === 2 && stickyCollapsedMarquees.every((m) => m.props.active === false),
      'Hidden sticky header MarqueeText must pause when collapsed'
    );

    // Dragging mini-player -> all marquees pause during gesture
    await renderer.act(async () => {
      tree.update(
        React.createElement(NowPlayingModal, {
          visible: true,
          persistentMode: true,
          isModalActive: false,
          isMiniDragging: true,
          onClose: () => {},
          track: sampleTrack,
          isPlaying: true,
          isBuffering: false,
          onTogglePlay: () => {},
          onSkipNext: () => {},
          onSkipPrevious: () => {},
        })
      );
    });
    assert.ok(
      root.findAllByType(MarqueeText).every((m) => m.props.active === false),
      'All MarqueeText loops must pause while dragging mini-player'
    );

    // Open persistentMode player at top -> Skia Canvas remains mounted, Hero activates, compactMiniBar & Sticky pause
    await renderer.act(async () => {
      tree.update(
        React.createElement(NowPlayingModal, {
          visible: true,
          persistentMode: true,
          isModalActive: true,
          isMiniDragging: false,
          onClose: () => {},
          track: sampleTrack,
          isPlaying: true,
          isBuffering: false,
          onTogglePlay: () => {},
          onSkipNext: () => {},
          onSkipPrevious: () => {},
        })
      );
    });
    assert.strictEqual(
      root.findAllByType('SkiaCanvas').length,
      1,
      'Skia Canvas must remain mounted when persistentMode player opens'
    );
    const heroTitleExpanded = root.findByProps({ testID: 'hero-title-cluster' }).findByType(MarqueeText);
    const miniBarExpandedMarquees = root
      .findByProps({ testID: 'player-morph-mini-bar' })
      .findAllByType(MarqueeText);
    const stickyExpandedMarquees = root
      .findByProps({ testID: 'player-sticky-collapsed-header' })
      .findAllByType(MarqueeText);
    assert.strictEqual(heroTitleExpanded.props.active, true, 'Hero MarqueeText must be active when expanded at top');
    assert.ok(
      miniBarExpandedMarquees.every((m) => m.props.active === false),
      'Hidden compactMiniBar MarqueeText must pause when expanded'
    );
    assert.ok(
      stickyExpandedMarquees.every((m) => m.props.active === false),
      'Hidden sticky header MarqueeText must pause at top'
    );
  } finally {
    await renderer.act(async () => {
      tree.unmount();
    });
  }
});

test('Perf regression: PlayerArtistSection onLayout firing before below-fold container onLayout still resolves related scroll target', async () => {
  const { Platform, StatusBar } = require('react-native');
  const NowPlayingModal = require('../components/NowPlayingModal').default;

  const sampleTrack = {
    id: 'layout_race_1',
    url: 'https://example.com/race.m4a',
    title: 'Layout Race Song',
    artist: 'Layout Artist',
    artwork: 'https://example.com/race.jpg',
    duration: 200,
  };

  let tree;
  await renderer.act(async () => {
    tree = renderer.create(
      React.createElement(NowPlayingModal, {
        visible: true,
        onClose: () => {},
        track: sampleTrack,
        isPlaying: true,
        isBuffering: false,
        onTogglePlay: () => {},
        onSkipNext: () => {},
        onSkipPrevious: () => {},
      })
    );
  });

  try {
    const root = tree.root;
    const mainScroll = root.findAll(
      (n) => n.type === 'ScrollView' && Array.isArray(n.props.snapToOffsets)
    )[0];
    const scrollCalls = [];
    let fiber = mainScroll._fiber;
    while (fiber && typeof fiber.ref !== 'object') {
      fiber = fiber.return;
    }
    assert.ok(fiber && fiber.ref, 'Main ScrollView ref must be accessible');
    fiber.ref.current = {
      scrollTo: (opts) => scrollCalls.push(opts),
    };

    const belowFold = root.find(
      (n) => n.type === 'View' && n.props?.testID === 'player-below-fold-container'
    );
    const artistSection = root.find(
      (n) => n.type === 'View' && n.props?.testID === 'player-artist-section'
    );

    // Child fires FIRST (when parent offset is still unknown), then parent fires later
    await renderer.act(async () => {
      artistSection.props.onLayout({ nativeEvent: { layout: { y: 340 } } });
    });
    await renderer.act(async () => {
      belowFold.props.onLayout({ nativeEvent: { layout: { y: 780 } } });
    });

    const relatedBtn = root.find(
      (n) => n.type === 'TouchableOpacity' && n.props?.accessibilityLabel === 'Relacionados'
    );
    await renderer.act(async () => {
      relatedBtn.props.onPress();
    });

    const stickyTopInset = Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0;
    const stickyHeaderTotalHeight = stickyTopInset + 64;
    const expectedY = Math.round(780 + 340 - (stickyHeaderTotalHeight + 12));
    assert.deepStrictEqual(
      scrollCalls.slice(-1)[0],
      { y: expectedY, animated: true },
      'Tapping Relacionados must scroll to parentY + artistLocalY even when child onLayout fired first'
    );
  } finally {
    await renderer.act(async () => {
      tree.unmount();
    });
  }
});

test('Perf regression: downloadProgress updates do not re-render non-downloading TrackCards in SearchDiscoveryHome', async () => {
  const { SearchDiscoveryHome } = require('../components/SearchDiscoveryHome');
  const { CircularDownloadProgress } = require('../components/TrackCard');

  const recentTracks = [
    {
      id: 'dl_trk_1',
      title: 'Downloading Track',
      artist: 'Artist A',
      duration: 180,
      formattedDuration: '3:00',
      thumbnailUrl: '',
      isLocalDevice: false,
      playedAt: 2000,
      playCount: 1,
    },
    {
      id: 'dl_trk_2',
      title: 'Idle Track',
      artist: 'Artist B',
      duration: 190,
      formattedDuration: '3:10',
      thumbnailUrl: '',
      isLocalDevice: false,
      playedAt: 1000,
      playCount: 1,
    },
  ];

  const noop = () => {};
  const downloadedIds = new Set();
  const queuedDownloadIds = new Set();

  const TrackCardModule = require('../components/TrackCard');
  const OriginalTrackCard = TrackCardModule.TrackCard;

  // Verify direct TrackCard memo skips re-render when isDownloading=false and only downloadProgress changes
  const idleProps = {
    id: 'idle_card',
    title: 'Idle Song',
    artist: 'Idle Artist',
    durationText: '3:10',
    isDownloading: false,
    downloadProgress: 10,
    onPress: noop,
    onAddToPlaylist: noop,
  };
  const compareFn = OriginalTrackCard.compare;
  assert.strictEqual(typeof compareFn, 'function', 'TrackCard must use custom React.memo comparator');
  assert.strictEqual(
    compareFn(idleProps, { ...idleProps, downloadProgress: 55 }),
    true,
    'TrackCard comparator must skip re-render when isDownloading is false and only downloadProgress changes'
  );
  assert.strictEqual(
    compareFn({ ...idleProps, isDownloading: true, downloadProgress: 10 }, { ...idleProps, isDownloading: true, downloadProgress: 55 }),
    false,
    'TrackCard comparator must re-render when isDownloading is true and downloadProgress changes'
  );

  // Verify SearchDiscoveryHome passes downloadProgress=0 to non-downloading TrackCard and real progress to downloading TrackCard
  const baseDiscoveryProps = {
    playlists: [],
    recentTracks,
    favoriteArtists: [],
    recommendedTracks: [],
    isPlaying: false,
    downloadedIds,
    downloadingId: 'dl_trk_1',
    queuedDownloadIds,
    downloadProgress: 25,
    onSelectPlaylist: noop,
    onPlayRecentTrack: noop,
    onSelectFavoriteArtist: noop,
    onPlayRecommendedTrack: noop,
    onRefreshRecommendations: noop,
    onAddToPlaylist: noop,
    onDownloadTrack: noop,
    onPlayNext: noop,
    onAddToQueue: noop,
  };

  let tree;
  await renderer.act(async () => {
    tree = renderer.create(React.createElement(SearchDiscoveryHome, baseDiscoveryProps));
  });
  try {
    const getCards = () => tree.root.findAllByType(OriginalTrackCard);
    const cards1 = getCards();
    assert.strictEqual(cards1.length, 2);
    assert.strictEqual(cards1[0].props.downloadProgress, 25);
    assert.strictEqual(cards1[1].props.downloadProgress, 0);

    await renderer.act(async () => {
      tree.update(React.createElement(SearchDiscoveryHome, { ...baseDiscoveryProps, downloadProgress: 70 }));
    });
    const cards2 = getCards();
    assert.strictEqual(cards2[0].props.downloadProgress, 70);
    assert.strictEqual(cards2[1].props.downloadProgress, 0);
    const progressRings = tree.root.findAllByType(CircularDownloadProgress);
    assert.strictEqual(progressRings.length, 1);
    assert.strictEqual(progressRings[0].props.progress, 70);
  } finally {
    await renderer.act(async () => {
      tree.unmount();
    });
  }
});

test('Queue drag auto-scroll runs on UI thread via useFrameCallback + reanimatedScrollTo + useAnimatedScrollHandler and culls off-screen neighbor springs', () => {
  const rootDir = path.resolve(__dirname, '..');
  const nowPlayingSrc = fs.readFileSync(
    path.join(rootDir, 'components', 'NowPlayingModal.tsx'),
    'utf8'
  );

  assert.ok(
    nowPlayingSrc.includes('const AnimatedGHScrollView = Reanimated.createAnimatedComponent(GHScrollView);'),
    'NowPlayingModal must define module-level AnimatedGHScrollView for UI-thread scrollTo and scroll handler'
  );
  assert.ok(
    nowPlayingSrc.includes('useFrameCallback(') &&
      nowPlayingSrc.includes('reanimatedScrollTo(queueScrollRef, 0, nextScrollY, false)') &&
      nowPlayingSrc.includes('useAnimatedScrollHandler('),
    'Queue auto-scroll must run via useFrameCallback + reanimatedScrollTo and track scroll via useAnimatedScrollHandler'
  );
  assert.strictEqual(
    nowPlayingSrc.includes('queueAutoScrollRafRef'),
    false,
    'Legacy JS requestAnimationFrame queue auto-scroll ref must be removed'
  );
  assert.strictEqual(
    nowPlayingSrc.includes('triggerQueueEdgeAutoScroll'),
    false,
    'Legacy JS triggerQueueEdgeAutoScroll handler must be removed'
  );
  assert.strictEqual(
    nowPlayingSrc.includes('edgeActiveSV'),
    false,
    'Stuck-prone edgeActiveSV latch must be removed'
  );

  const animatedRowStart = nowPlayingSrc.indexOf('const animatedRowStyle = useAnimatedStyle(');
  const animatedRowEnd = nowPlayingSrc.indexOf('}, [rowKeySV]);', animatedRowStart);
  assert.ok(animatedRowStart > 0 && animatedRowEnd > animatedRowStart, 'animatedRowStyle block must exist');
  const animatedRowSnippet = nowPlayingSrc.slice(animatedRowStart, animatedRowEnd);
  const animatedRowCode = animatedRowSnippet.replace(/\/\/[^\n]*/g, '');
  assert.ok(
    animatedRowCode.includes('reanimatedWithSpring(neighborTargetY.value, QUEUE_NEIGHBOR_SPRING)'),
    'QueueTrackRow animatedRowStyle must isolate neighbor spring updates behind neighborTargetY'
  );
  assert.strictEqual(
    animatedRowCode.includes('currentScrollYSV') ||
      animatedRowCode.includes('scrollDeltaSV') ||
      animatedRowCode.includes('scrollStartSV'),
    false,
    'QueueTrackRow animatedRowStyle must not subscribe to scroll SharedValues (prevents 120Hz worklet wakeups across all rows)'
  );

  // Overlay flutuante fora do ScrollView: zero tremor matemático durante auto-scroll
  const overlayStyleStart = nowPlayingSrc.indexOf('const overlayAnimatedStyle = useAnimatedStyle(');
  const overlayStyleEnd = nowPlayingSrc.indexOf('const isUnavailableOffline =', overlayStyleStart);
  assert.ok(overlayStyleStart > 0 && overlayStyleEnd > overlayStyleStart, 'QueueDragOverlay overlayAnimatedStyle must exist');
  const overlayStyleCode = nowPlayingSrc
    .slice(overlayStyleStart, overlayStyleEnd)
    .replace(/\/\/[^\n]*/g, '');
  assert.strictEqual(
    overlayStyleCode.includes('scrollDeltaSV') || overlayStyleCode.includes('currentScrollYSV'),
    false,
    'QueueDragOverlay overlayAnimatedStyle must not read scrollDeltaSV or currentScrollYSV'
  );
  assert.ok(
    nowPlayingSrc.includes('testID="queue-drag-overlay"'),
    'QueueDragOverlay must expose testID="queue-drag-overlay"'
  );
  const scrollCloseIdx = nowPlayingSrc.indexOf('</AnimatedGHScrollView>');
  const overlayRenderIdx = nowPlayingSrc.indexOf('<QueueDragOverlay', scrollCloseIdx);
  assert.ok(
    scrollCloseIdx > 0 && overlayRenderIdx > scrollCloseIdx && overlayRenderIdx - scrollCloseIdx < 200,
    'QueueDragOverlay must be rendered as a sibling outside </AnimatedGHScrollView>'
  );

  // Eliminação de 54 Views/SVGs extras e isolamento de estado do overlay (sem re-render de NowPlayingModalBody)
  assert.strictEqual(
    nowPlayingSrc.includes('queueRowDragSurface'),
    false,
    'QueueTrackRow must no longer mount per-row queueRowDragSurface overlays'
  );
  assert.strictEqual(
    /<Menu\b/.test(nowPlayingSrc),
    false,
    'QueueTrackRow must not render SVG <Menu /> icons per row'
  );
  assert.ok(
    nowPlayingSrc.includes('function computeClampedOverlayY(') &&
      nowPlayingSrc.includes('queueOverlaySetterRef') &&
      !nowPlayingSrc.includes('setActiveDragOverlay('),
    'QueueDragOverlay must own its state via setterRef (zero NowPlayingModalBody re-render on drag start) and share computeClampedOverlayY'
  );
});



