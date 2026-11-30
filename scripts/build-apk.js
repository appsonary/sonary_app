/**
 * scripts/build-apk.js
 *
 * Gera o APK standalone unificado Android (`npm run build:apk`).
 * O Modo Desenvolvedor é controlado em runtime em Configurações (feature flag persistida).
 */

const path = require('path');
const { execSync } = require('child_process');
const { runPatchAndroid } = require('./patch-android');

const PROJECT_ROOT = path.resolve(__dirname, '..');

function runBuildApk() {
  console.log('\n[SonaryPro] 📦 Buildando APK Android standalone...\n');

  runPatchAndroid();

  execSync('npx react-native build-android --tasks assembleRelease', {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
  });

  const apkPath = path.join(PROJECT_ROOT, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
  console.log(`\n[SonaryPro] ✅ APK gerado em: ${apkPath}\n`);
}

if (require.main === module) {
  runBuildApk();
}

module.exports = {
  runBuildApk,
};
