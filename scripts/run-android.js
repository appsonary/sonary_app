/**
 * scripts/run-android.js
 *
 * Script Integrado de Execução no Android + Metro Bundler
 *
 * 1. Executa a blindagem nativa do Android (scripts/patch-android.js)
 * 2. Garante o redirecionamento de portas ADB para o Metro (8081) e o site/API local (3000)
 * 3. Compila, instala e inicia o app no Android via Expo CLI
 * 4. Mantém o Metro Bundler ativo para recarregamento em tempo real
 *
 * Uso:
 *   npm run android
 */

const { execFileSync, execSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const EMULATOR_IPV6_NET = 'ipv6-net=2001:db8:1::/64';

function findEmulatorBinary() {
  const exe = process.platform === 'win32' ? 'emulator.exe' : 'emulator';
  const sdkRoots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.platform === 'win32' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk')
      : null,
    path.join(os.homedir(), 'Android', 'Sdk'),
    path.join(os.homedir(), 'Library', 'Android', 'sdk'),
  ].filter(Boolean);

  for (const root of sdkRoots) {
    const candidate = path.join(root, 'emulator', exe);
    if (fs.existsSync(candidate)) return candidate;
  }
  return exe;
}

function getConnectedDevices() {
  try {
    const out = execSync('adb devices', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
    return out
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line.endsWith('\tdevice') || /\s+device$/.test(line))
      .map((line) => {
        const serial = line.split(/\s+/)[0];
        return { serial, isEmulator: serial.startsWith('emulator-') };
      });
  } catch (_) {
    return [];
  }
}

function warnIfEmulatorUsesSiteLocalIpv6(serial) {
  try {
    const out = execFileSync('adb', ['-s', serial, 'shell', 'ip', '-6', 'addr'], {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 4000,
    });
    if (/fec0::/i.test(out) && !/scope global/i.test(out)) {
      console.warn(
        `[SonaryPro] ⚠️ Emulador ${serial} está com IPv6 site-local (fec0::), o que força tráfego via IPv4.`
      );
      console.warn(
        `[SonaryPro]    Se o streaming falhar, feche o emulador e rode npm run android (ou inicie com -no-snapshot-load -network-user-mode-options ${EMULATOR_IPV6_NET} + adb shell svc wifi disable).`
      );
    }
  } catch (_) {
    // Ignora se ip não estiver disponível
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function bootEmulatorWithGlobalIpv6() {
  const emuBin = findEmulatorBinary();
  let avds = [];
  try {
    avds = execFileSync(emuBin, ['-list-avds'], {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 5000,
    })
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch (_) {
    return false;
  }
  if (avds.length === 0) return false;

  const avdName =
    process.env.ANDROID_AVD && avds.includes(process.env.ANDROID_AVD)
      ? process.env.ANDROID_AVD
      : avds[0];

  console.log(
    `[SonaryPro] 📱 Iniciando emulador "${avdName}" com IPv6 global (-network-user-mode-options ${EMULATOR_IPV6_NET})...`
  );
  const emu = spawn(
    emuBin,
    ['-avd', avdName, '-no-snapshot-load', '-network-user-mode-options', EMULATOR_IPV6_NET],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    }
  );
  emu.unref();

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const devices = getConnectedDevices();
    if (devices.length > 0) {
      try {
        const booted = execFileSync(
          'adb',
          ['-s', devices[0].serial, 'shell', 'getprop', 'sys.boot_completed'],
          { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 3000 }
        ).trim();
        if (booted === '1') {
          try {
            // Na API 36+, wlan0 usa netsimd com fec0::/64; desabilitar Wi-Fi virtual direciona para eth0 (2001:db8:1::/64)
            execFileSync('adb', ['-s', devices[0].serial, 'shell', 'svc', 'wifi', 'disable'], {
              stdio: ['pipe', 'pipe', 'ignore'],
              timeout: 4000,
            });
          } catch (_) {
            // Ignora se svc wifi não estiver disponível
          }
          console.log(`[SonaryPro] ✔️ Emulador ${devices[0].serial} pronto com IPv6 global.`);
          return true;
        }
      } catch (_) {
        // Ainda inicializando
      }
    }
    sleepSync(1500);
  }
  console.warn('[SonaryPro] ⚠️ Emulador ainda está iniciando; prosseguindo com o Expo CLI...');
  return false;
}

console.log('\n======================================================');
console.log('🤖 [SonaryPro] Iniciando Android + Metro Bundler');
console.log('======================================================\n');

// 1. Executa a blindagem nativa
try {
  execSync('node scripts/patch-android.js', {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
  });
} catch (err) {
  console.error('[SonaryPro] ❌ Falha ao aplicar patch nativo:', err.message);
  process.exit(1);
}

// 2. Garante emulador com IPv6 global (quando nenhum dispositivo está conectado) e mapeia portas ADB
let devices = getConnectedDevices();
if (devices.length === 0) {
  bootEmulatorWithGlobalIpv6();
  devices = getConnectedDevices();
}

if (devices.length > 0) {
  for (const dev of devices) {
    if (dev.isEmulator) warnIfEmulatorUsesSiteLocalIpv6(dev.serial);
  }
  try {
    execSync('adb reverse tcp:8081 tcp:8081', { stdio: ['pipe', 'pipe', 'ignore'] });
    execSync('adb reverse tcp:3000 tcp:3000', { stdio: ['pipe', 'pipe', 'ignore'] });
    console.log('[SonaryPro] 🔌 Portas 8081 (Metro) e 3000 (site/API local) mapeadas no emulador/dispositivo.');
  } catch (_) {
    // Ignora se o adb não estiver disponível
  }
} else {
  console.log('[SonaryPro] ℹ️ Nenhum emulador ou dispositivo conectado no momento.');
  console.log('[SonaryPro]    O Expo tentará abrir ou listar os emuladores disponíveis a seguir...\n');
}

// 3. Executa o expo run:android (que compila, instala e inicia o Metro Bundler interativo)
console.log('[SonaryPro] 🚀 Compilando APK e iniciando Metro Bundler...\n');

const child = spawn(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['expo', 'run:android'],
  {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    shell: true,
  }
);

child.on('exit', (code) => {
  if (code !== 0) {
    console.log(`\n[SonaryPro] ℹ️ Processo encerrado com código ${code}.`);
  }
  process.exit(code || 0);
});

