// tests/external_playlist_import.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const React = require('react');
const renderer = require('react-test-renderer');
const App = require('../App').default;
const {
  FAVORITES_PLAYLIST_ID,
  getAppSetting,
  getPlaylistById,
  getPlaylists,
  initDatabase,
} = require('../services/database');
const {
  EXTERNAL_IMPORT_JOB_KEY,
  PLAYLIST_IMPORT_EVENT_NAME,
  cancelExternalImportJob,
  dismissExternalImportJob,
  getExternalImportJobSnapshot,
  hydrateExternalImportJob,
  resetExternalImportMemoryOnlyForTests,
  resolveExternalImportAlternative,
  startExternalImportJob,
  waitForExternalImportJobIdle,
} = require('../services/externalImportQueue');
const {
  AppState,
  Linking,
  NativeEventEmitter,
  NativeModules,
} = require('react-native');
const {
  patchAndroidManifestString,
  patchMainApplicationString,
} = require('../plugins/withPlaylistImportFGS');
const netInfoMock = require('./mocks/netInfoMock');
const { reportNetworkSample, startNetworkMonitor } = require('../services/networkStatus');
const {
  hasRegisteredMediaProvider,
  getMediaProvider,
  registerMediaProvider,
  resetMediaProvider,
  setMediaProviderBootstrap,
} = require('../services/mediaProvider');
const {
  MAX_EXTERNAL_IMPORT_SCRIPT_BYTES,
  MAX_IMPORT_AUTH_HOSTS,
  inspectExtensionFromUrl,
  installReviewedExtension,
  isImportUrlAllowed,
  validateExternalImportSource,
  validateExtensionManifest,
} = require('../services/mediaExtensionManager');
const {
  buildSandboxHtml,
  createWebViewProviderBridge,
} = require('../components/MediaProviderWebViewHost');
const { MediaProviderExtensionModal } = require('../components/MediaProviderExtensionModal');
const {
  ExternalImportModal,
  MAX_EXTERNAL_PLAYLISTS,
  MAX_TRACKS_PER_IMPORT,
  buildGuardedInjectScript,
  parseExternalImportWebViewMessage,
} = require('../components/ExternalImportModal');
const {
  matchExternalTracks,
  scoreTrackCandidate,
} = require('../services/trackMatcher');
const {
  actAsync,
  findButtonByText,
  getAllText,
  resetAllMocks,
} = require('./helpers/testUtils');
const {
  getTestExtensionFixture,
  TEST_EXTENSION_MANIFEST_URL,
} = require('./helpers/extensionFixture');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const originalFetch = global.fetch;

function makeTrack(overrides = {}) {
  return {
    id: overrides.id || 'trk_default_1',
    title: overrides.title || 'Midnight Sky',
    artist: overrides.artist || 'Aurora Pulse',
    artists: overrides.artists,
    album: overrides.album,
    duration: overrides.duration !== undefined ? overrides.duration : 210,
    formattedDuration: overrides.formattedDuration || '3:30',
    thumbnailUrl: overrides.thumbnailUrl || 'https://img.example.com/cover.jpg',
  };
}

function buildVmSandboxBridge(manifest, bundleCode) {
  const html = buildSandboxHtml(bundleCode);
  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).map((m) => m[1]);
  assert.strictEqual(scripts.length, 2);

  let sandboxWindow = null;
  let readyCount = 0;
  const { provider, bridge } = createWebViewProviderBridge({
    manifest,
    sendToSandbox: (msg) => {
      sandboxWindow.__SONARY_ON_HOST_MESSAGE__(msg);
    },
    onReady: () => {
      readyCount += 1;
    },
  });

  sandboxWindow = {
    ReactNativeWebView: {
      postMessage: (data) => bridge.handleMessage(String(data)),
    },
    addEventListener: () => {},
  };

  const sandboxCtx = vm.createContext({
    window: sandboxWindow,
    globalThis: undefined,
    console,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    Date,
    Error,
    Map,
    Set,
    encodeURIComponent,
    decodeURIComponent,
  });
  sandboxCtx.globalThis = sandboxCtx;

  vm.runInContext(scripts[0], sandboxCtx);
  vm.runInContext(scripts[1], sandboxCtx);

  return { provider, bridge, readyCount };
}

test.beforeEach(async () => {
  global.fetch = originalFetch;
  global.__sonaryWebViewMock = undefined;
  resetAllMocks();
  await initDatabase();
});

test.afterEach(() => {
  global.fetch = originalFetch;
  global.__sonaryWebViewMock = undefined;
});

test('Manifest importAuthHosts validation: accepts public HTTPS hosts, enforces limit <= 20, blocks private/IP/HTTP and keeps backwards compatibility', () => {
  const { manifest: baseManifest } = getTestExtensionFixture();

  // Retrocompatibilidade: manifesto sem importAuthHosts continua válido
  const legacyValidated = validateExtensionManifest(baseManifest);
  assert.strictEqual(legacyValidated.importAuthHosts, undefined);
  assert.strictEqual(isImportUrlAllowed('https://auth.example-music.com/login', legacyValidated.importAuthHosts), false);

  // Manifesto com importAuthHosts públicos válidos (normaliza e deduplica)
  const validManifest = validateExtensionManifest({
    ...baseManifest,
    importAuthHosts: [
      'Auth.Example-Music.com',
      'open.example-music.com',
      '*.accounts.example-music.com',
      'auth.example-music.com',
    ],
  });
  assert.deepStrictEqual(validManifest.importAuthHosts, [
    'auth.example-music.com',
    'open.example-music.com',
    '*.accounts.example-music.com',
  ]);

  // Regras de isImportUrlAllowed
  assert.strictEqual(
    isImportUrlAllowed('https://auth.example-music.com/login', validManifest.importAuthHosts),
    true
  );
  assert.strictEqual(
    isImportUrlAllowed('https://sso.accounts.example-music.com/oauth', validManifest.importAuthHosts),
    true
  );
  assert.strictEqual(
    isImportUrlAllowed('http://auth.example-music.com/login', validManifest.importAuthHosts),
    false,
    'Deve bloquear HTTP sem TLS'
  );
  assert.strictEqual(
    isImportUrlAllowed('file:///etc/passwd', validManifest.importAuthHosts),
    false,
    'Deve bloquear file://'
  );
  assert.strictEqual(
    isImportUrlAllowed('javascript:alert(1)', validManifest.importAuthHosts),
    false,
    'Deve bloquear javascript:'
  );
  assert.strictEqual(
    isImportUrlAllowed('https://127.0.0.1:8765/proxy', validManifest.importAuthHosts),
    false,
    'Deve bloquear loopback'
  );
  assert.strictEqual(
    isImportUrlAllowed('https://evil.example.net/phish', validManifest.importAuthHosts),
    false,
    'Deve bloquear domínio fora de importAuthHosts'
  );

  // Rejeita hosts privados, loopback, IPs e esquemas no manifesto
  for (const badHost of [
    'localhost',
    '127.0.0.1',
    '192.168.0.15',
    '10.0.0.8',
    'http://auth.example-music.com',
    '[::1]',
    '8.8.8.8',
  ]) {
    assert.throws(
      () => validateExtensionManifest({ ...baseManifest, importAuthHosts: [badHost] }),
      /não permitido/i,
      `Deve rejeitar host inválido: ${badHost}`
    );
  }

  // Limite máximo de 20 domínios
  const twentyOneHosts = Array.from({ length: MAX_IMPORT_AUTH_HOSTS + 1 }, (_, i) => `h${i}.example-music.com`);
  assert.throws(
    () => validateExtensionManifest({ ...baseManifest, importAuthHosts: twentyOneHosts }),
    /limite máximo de 20/i
  );

  // Validação de ExternalImportSource contra importAuthHosts
  const goodSource = validateExternalImportSource(
    {
      id: 'example-music',
      name: 'Example Music',
      description: 'Importe suas playlists',
      loginUrl: 'https://auth.example-music.com/login',
      readyUrlPrefixes: ['https://open.example-music.com/'],
    },
    validManifest.importAuthHosts
  );
  assert.ok(goodSource);
  assert.strictEqual(goodSource.id, 'example-music');

  assert.strictEqual(
    validateExternalImportSource(
      {
        id: 'bad-login',
        name: 'Bad',
        loginUrl: 'https://evil.example.net/login',
        readyUrlPrefixes: ['https://open.example-music.com/'],
      },
      validManifest.importAuthHosts
    ),
    null
  );
  assert.strictEqual(
    validateExternalImportSource(
      {
        id: 'bad-prefix',
        name: 'Bad Prefix',
        loginUrl: 'https://auth.example-music.com/login',
        readyUrlPrefixes: ['https://open.example-music.com/', 'https://evil.example.net/'],
      },
      validManifest.importAuthHosts
    ),
    null
  );
});

test('MediaProviderWebViewHost RPC bridge exposes getExternalImportSources/getExternalImportScript with safe fallback and security validation', async () => {
  const { manifest: baseManifest, bundle: legacyBundle } = getTestExtensionFixture();

  // 1. Extensão antiga SEM os métodos opcionais (mesmo com importAuthHosts no manifesto): fallback seguro [] / null
  const legacyWithHosts = validateExtensionManifest({
    ...baseManifest,
    importAuthHosts: ['auth.example-music.com', 'open.example-music.com'],
  });
  const legacyVm = buildVmSandboxBridge(legacyWithHosts, legacyBundle);
  assert.strictEqual(legacyVm.readyCount, 1);
  assert.deepStrictEqual(await legacyVm.provider.getExternalImportSources(), []);
  assert.strictEqual(await legacyVm.provider.getExternalImportScript('example-music'), null);
  legacyVm.bridge.dispose();

  // 2. Extensão moderna COM fontes externas + script: retorna fontes válidas, filtra fonte fora de importAuthHosts e bloqueia script > 512 KB
  const modernBundle = [
    '(function(){',
    'var provider = {',
    '  id: "modern-ext",',
    '  getExternalImportSources: async function() {',
    '    return [',
    '      { id: "example-music", name: "Example Music", loginUrl: "https://auth.example-music.com/login", readyUrlPrefixes: ["https://open.example-music.com/"] },',
    '      { id: "rogue-source", name: "Rogue", loginUrl: "https://rogue.invalid/login", readyUrlPrefixes: ["https://rogue.invalid/"] }',
    '    ];',
    '  },',
    '  getExternalImportScript: async function(sourceId) {',
    '    if (sourceId === "example-music") return { sourceId: "example-music", scriptCode: "console.log(1);" };',
    '    if (sourceId === "huge") return { sourceId: "huge", scriptCode: "x".repeat(600 * 1024) };',
    '    return null;',
    '  }',
    '};',
    'globalThis.__SONARY_REGISTER_PROVIDER__(provider);',
    '})();',
  ].join('\n');

  const modernManifest = validateExtensionManifest({
    ...baseManifest,
    sha256: crypto.createHash('sha256').update(modernBundle, 'utf8').digest('hex'),
    importAuthHosts: ['auth.example-music.com', 'open.example-music.com'],
  });
  const modernVm = buildVmSandboxBridge(modernManifest, modernBundle);
  const sources = await modernVm.provider.getExternalImportSources();
  assert.strictEqual(sources.length, 1, 'Deve filtrar fonte com domínio fora de importAuthHosts');
  assert.strictEqual(sources[0].id, 'example-music');

  const scriptPayload = await modernVm.provider.getExternalImportScript('example-music');
  assert.deepStrictEqual(scriptPayload, {
    sourceId: 'example-music',
    scriptCode: 'console.log(1);',
  });
  assert.strictEqual(await modernVm.provider.getExternalImportScript('unknown'), null);
  await assert.rejects(
    () => modernVm.provider.getExternalImportScript('huge'),
    /limite de segurança/i
  );
  modernVm.bridge.dispose();

  // 3. Manifesto SEM importAuthHosts bloqueia fontes e scripts mesmo se bundle implementar os métodos
  const noHostsManifest = validateExtensionManifest({
    ...baseManifest,
    sha256: crypto.createHash('sha256').update(modernBundle, 'utf8').digest('hex'),
  });
  const noHostsVm = buildVmSandboxBridge(noHostsManifest, modernBundle);
  assert.deepStrictEqual(await noHostsVm.provider.getExternalImportSources(), []);
  assert.strictEqual(await noHostsVm.provider.getExternalImportScript('example-music'), null);
  noHostsVm.bridge.dispose();
});

test('trackMatcher.scoreTrackCandidate: prefers accurate duration over long music video or sped up, and handles version modifiers accurately', () => {
  const studioSource = {
    title: 'Neon Horizon',
    artist: 'Solar Echo',
    durationSec: 210,
  };

  const exactStudio = makeTrack({
    id: 'trk_studio',
    title: 'Neon Horizon',
    artist: 'Solar Echo',
    duration: 212,
  });
  const longMusicVideo = makeTrack({
    id: 'trk_long_mv',
    title: 'Neon Horizon (Official Music Video)',
    artist: 'Solar Echo',
    duration: 285, // +75s intro/outro
  });
  const spedUpVersion = makeTrack({
    id: 'trk_sped_up',
    title: 'Neon Horizon (Sped Up)',
    artist: 'Solar Echo',
    duration: 162, // -48s
  });
  const liveVersion = makeTrack({
    id: 'trk_live',
    title: 'Neon Horizon (Live at Arena)',
    artist: 'Solar Echo',
    duration: 211,
  });
  const remixVersion = makeTrack({
    id: 'trk_remix',
    title: 'Neon Horizon (Club Remix)',
    artist: 'Solar Echo',
    duration: 210,
  });
  const slowedVersion = makeTrack({
    id: 'trk_slowed',
    title: 'Neon Horizon (Slowed + Reverb)',
    artist: 'Solar Echo',
    duration: 210,
  });
  const karaokeVersion = makeTrack({
    id: 'trk_karaoke',
    title: 'Neon Horizon (Karaoke Version)',
    artist: 'Solar Echo',
    duration: 210,
  });
  const coverVersion = makeTrack({
    id: 'trk_cover',
    title: 'Neon Horizon (Piano Cover)',
    artist: 'Solar Echo',
    duration: 210,
  });
  const wrongSongSameDuration = makeTrack({
    id: 'trk_wrong_song',
    title: 'Completely Different Track',
    artist: 'Solar Echo',
    duration: 210,
  });

  const sStudio = scoreTrackCandidate(studioSource, exactStudio);
  const sLongMv = scoreTrackCandidate(studioSource, longMusicVideo);
  const sSpedUp = scoreTrackCandidate(studioSource, spedUpVersion);
  const sLive = scoreTrackCandidate(studioSource, liveVersion);
  const sRemix = scoreTrackCandidate(studioSource, remixVersion);
  const sSlowed = scoreTrackCandidate(studioSource, slowedVersion);
  const sKaraoke = scoreTrackCandidate(studioSource, karaokeVersion);
  const sCover = scoreTrackCandidate(studioSource, coverVersion);
  const sWrongSong = scoreTrackCandidate(studioSource, wrongSongSameDuration);

  assert.ok(sStudio >= 90, `Studio match deve ter score alto (obtido: ${sStudio})`);
  assert.ok(sStudio > sLongMv + 40, `Studio (${sStudio}) deve superar videoclipe longo (${sLongMv})`);
  assert.ok(sSpedUp < 20, `Sped up deve ser fortemente penalizado (obtido: ${sSpedUp})`);
  for (const [label, sc] of [
    ['Live', sLive],
    ['Remix', sRemix],
    ['Slowed', sSlowed],
    ['Karaoke', sKaraoke],
    ['Cover', sCover],
  ]) {
    assert.ok(sc < 65, `${label} não deve passar como alta confiança para origem de estúdio (score=${sc})`);
    assert.ok(sStudio > sc + 25, `Studio (${sStudio}) deve vencer ${label} (${sc}) com folga`);
  }
  assert.ok(sWrongSong < 30, `Música diferente do mesmo artista não pode dar match (score=${sWrongSong})`);

  // Quando a origem pede explicitamente (Acoustic) ou (Live), deve bonificar o candidato correspondente
  const acousticSource = {
    title: 'Neon Horizon (Acoustic)',
    artist: 'Solar Echo',
    durationSec: 205,
  };
  const acousticCandidate = makeTrack({
    id: 'trk_acoustic',
    title: 'Neon Horizon (Acústico)',
    artist: 'Solar Echo',
    duration: 206,
  });
  const studioForAcoustic = makeTrack({
    id: 'trk_studio_vs_ac',
    title: 'Neon Horizon',
    artist: 'Solar Echo',
    duration: 205,
  });
  const sAcousticMatch = scoreTrackCandidate(acousticSource, acousticCandidate);
  const sStudioVsAcoustic = scoreTrackCandidate(acousticSource, studioForAcoustic);
  assert.ok(
    sAcousticMatch > sStudioVsAcoustic,
    `Candidato acústico (${sAcousticMatch}) deve superar estúdio (${sStudioVsAcoustic}) quando origem pede Acoustic`
  );

  const liveSource = {
    title: 'Neon Horizon (Live)',
    artist: 'Solar Echo',
    durationSec: 240,
  };
  const liveCandidate = makeTrack({
    id: 'trk_live_match',
    title: 'Neon Horizon (Ao Vivo)',
    artist: 'Solar Echo',
    duration: 241,
  });
  const studioForLive = makeTrack({
    id: 'trk_studio_vs_live',
    title: 'Neon Horizon',
    artist: 'Solar Echo',
    duration: 240,
  });
  assert.ok(
    scoreTrackCandidate(liveSource, liveCandidate) > scoreTrackCandidate(liveSource, studioForLive),
    'Candidato Ao Vivo deve superar estúdio quando origem pede Live'
  );
});

test('trackMatcher.matchExternalTracks: classifies matched/low_confidence/not_found, uses 2nd clean query, deduplicates batch cache, enforces concurrency and supports cancellation', async () => {
  // 1. Classificação, 2ª busca limpa, cache em memória e retry único
  const queriesCalled = [];
  let transientFailedOnce = false;
  const searchStub = async (query) => {
    queriesCalled.push(query);
    if (query.includes('Retry Song') && !transientFailedOnce) {
      transientFailedOnce = true;
      throw new Error('HTTP 429 rate limited');
    }
    if (query === 'Solar Echo Neon Horizon') {
      return [makeTrack({ id: 'id_exact', title: 'Neon Horizon', artist: 'Solar Echo', duration: 210 })];
    }
    if (query === 'Band X Retry Song (Deluxe 2024)') {
      return [];
    }
    if (query === 'Band X Retry Song') {
      return [makeTrack({ id: 'id_retry', title: 'Retry Song', artist: 'Band X', duration: 195 })];
    }
    if (query === 'Indie Trio Uncertain Track') {
      return [
        makeTrack({ id: 'alt_1', title: 'Uncertain Track (Live)', artist: 'Indie Trio', duration: 201 }),
        makeTrack({ id: 'alt_2', title: 'Uncertain Track (Remix)', artist: 'Indie Trio', duration: 202 }),
        makeTrack({ id: 'alt_3', title: 'Uncertain Track (Acoustic)', artist: 'Indie Trio', duration: 203 }),
        makeTrack({ id: 'alt_4', title: 'Uncertain Track (Cover)', artist: 'Indie Trio', duration: 204 }),
      ];
    }
    return [];
  };

  const progressEvents = [];
  const batch = await matchExternalTracks(
    [
      { title: 'Neon Horizon', artist: 'Solar Echo', durationSec: 210 },
      { title: 'Neon Horizon', artist: 'Solar Echo', durationSec: 210 }, // duplicada: deve usar cache
      { title: 'Retry Song (Deluxe 2024)', artist: 'Band X', durationSec: 196 }, // 2ª busca + retry
      { title: 'Uncertain Track', artist: 'Indie Trio', durationSec: 200 }, // low_confidence com top 3
      { title: 'Ghost Missing Song', artist: 'Nobody', durationSec: 180 }, // not_found
    ],
    {
      searchTracks: searchStub,
      concurrency: 2,
      requestDelayMs: 0,
      retryBackoffMs: 0,
      onProgress: (done, total, title) => progressEvents.push({ done, total, title }),
    }
  );

  assert.strictEqual(batch.cancelled, false);
  assert.strictEqual(batch.results.length, 5);
  assert.strictEqual(batch.matched.length, 3);
  assert.strictEqual(batch.lowConfidence.length, 1);
  assert.strictEqual(batch.lowConfidence[0].alternatives.length, 3, 'Deve limitar alternativas ao top 3');
  assert.strictEqual(batch.notFound.length, 1);
  assert.strictEqual(progressEvents.length, 5);
  assert.strictEqual(
    queriesCalled.filter((q) => q === 'Solar Echo Neon Horizon').length,
    1,
    'Cache em memória por lote deve evitar busca duplicada para a mesma faixa'
  );
  assert.ok(queriesCalled.includes('Band X Retry Song'), 'Deve executar 2ª busca sem parênteses');

  // 2. Limite de concorrência + cancelamento cooperativo no meio do lote
  let inFlight = 0;
  let maxInFlight = 0;
  let searchesCompleted = 0;
  const controller = new AbortController();

  const slowTracks = Array.from({ length: 8 }, (_, idx) => ({
    title: `Track ${idx}`,
    artist: `Artist ${idx}`,
    durationSec: 200,
  }));

  const cancelBatch = await matchExternalTracks(slowTracks, {
    concurrency: 2,
    requestDelayMs: 0,
    retryBackoffMs: 0,
    signal: controller.signal,
    searchTracks: async (q) => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      searchesCompleted += 1;
      if (searchesCompleted >= 2) {
        controller.abort();
      }
      const idx = q.split(' ').pop();
      return [makeTrack({ id: `slow_${idx}`, title: `Track ${idx}`, artist: `Artist ${idx}`, duration: 200 })];
    },
  });

  assert.ok(maxInFlight <= 2, `Concorrência máxima excedida: ${maxInFlight}`);
  assert.strictEqual(cancelBatch.cancelled, true);
  assert.ok(
    cancelBatch.results.length < slowTracks.length,
    `Cancelamento deve interromper antes de processar todas as faixas (${cancelBatch.results.length}/${slowTracks.length})`
  );
});

test('trackMatcher: strips hyphen edition decorators in primary/fallback queries, prevents Live/Ao Vivo false positives, and calibrates missing/near duration cleanly', async () => {
  // 1. Falso positivo crítico: músicas diferentes do mesmo artista compartilhando "Ao Vivo" / "Live" / "Remix"
  const evidenciasSource = {
    title: 'Evidências - Ao Vivo',
    artist: 'Chitãozinho & Xororó',
    durationSec: 279,
  };
  const wrongLiveCandidate = makeTrack({
    id: 'wrong_live_1',
    title: 'Como Nossos Pais (Ao Vivo)',
    artist: 'Chitãozinho & Xororó',
    duration: 277,
  });
  const rightLiveCandidate = makeTrack({
    id: 'right_live_1',
    title: 'Evidências (Ao Vivo)',
    artist: 'Chitãozinho & Xororó',
    duration: 277,
  });
  const wrongLiveScore = scoreTrackCandidate(evidenciasSource, wrongLiveCandidate);
  const rightLiveScore = scoreTrackCandidate(evidenciasSource, rightLiveCandidate);
  assert.ok(
    wrongLiveScore < 40,
    `Músicas diferentes que só compartilham "Ao Vivo" nunca podem dar match ou low_confidence (score=${wrongLiveScore})`
  );
  assert.ok(
    rightLiveScore >= 90,
    `A música correta "Evidências (Ao Vivo)" deve continuar com score alto (score=${rightLiveScore})`
  );

  const wrongRemixScore = scoreTrackCandidate(
    { title: 'Midnight Sky - Club Remix', artist: 'Aurora Pulse', durationSec: 210 },
    makeTrack({ id: 'wrong_rmx', title: 'Solar Wind (Club Remix)', artist: 'Aurora Pulse', duration: 210 })
  );
  assert.ok(
    wrongRemixScore < 40,
    `Músicas diferentes compartilhando "Club Remix" nunca podem dar match (score=${wrongRemixScore})`
  );

  // 2. Faixa válida SEM durationSec ganha margem segura (> 65), sem abrir brecha para covers/remixes inesperados
  const noDurationSource = { title: 'Neon Horizon', artist: 'Solar Echo' };
  const exactNoDurScore = scoreTrackCandidate(
    noDurationSource,
    makeTrack({ id: 'nd_exact', title: 'Neon Horizon', artist: 'Solar Echo', duration: 210 })
  );
  const coverNoDurScore = scoreTrackCandidate(
    noDurationSource,
    makeTrack({ id: 'nd_cover', title: 'Neon Horizon (Piano Cover)', artist: 'Solar Echo', duration: 210 })
  );
  assert.ok(exactNoDurScore > 65, `Match exato sem durationSec deve ter margem acima de 65 (score=${exactNoDurScore})`);
  assert.ok(coverNoDurScore < 40, `Cover inesperado sem durationSec deve continuar rejeitado (score=${coverNoDurScore})`);

  // 3. Pequena variação de duração (12–15s) em título+artista exatos dá matched na 1ª busca; >25s continua rejeitado
  const slightDeltaSource = { title: 'Neon Horizon', artist: 'Solar Echo', durationSec: 210 };
  const slightDeltaScore = scoreTrackCandidate(
    slightDeltaSource,
    makeTrack({ id: 'sd_14', title: 'Neon Horizon', artist: 'Solar Echo', duration: 224 })
  );
  const hugeDeltaScore = scoreTrackCandidate(
    slightDeltaSource,
    makeTrack({ id: 'sd_35', title: 'Neon Horizon', artist: 'Solar Echo', duration: 245 })
  );
  assert.ok(slightDeltaScore >= 65, `Variação de 14s em título+artista exatos deve dar matched (score=${slightDeltaScore})`);
  assert.ok(hugeDeltaScore < 40, `Variação de 35s deve continuar rejeitada (score=${hugeDeltaScore})`);

  // 4. Sufixos de hífen (Remastered 2021, 2009 Remaster, Radio Edit, Single Version, Deluxe Edition, Bonus Track, feat.)
  //    limpam a primaryQuery, preservam títulos compostos legítimos e mantêm Ao Vivo com fallback limpo
  const calledQueries = [];
  const batch = await matchExternalTracks(
    [
      { title: 'Smells Like Teen Spirit - Remastered 2021', artist: 'Nirvana', durationSec: 301 },
      { title: 'Come As You Are - 2009 Remaster', artist: 'Nirvana', durationSec: 219 },
      { title: 'Blinding Lights - Radio Edit', artist: 'The Weeknd', durationSec: 200 },
      { title: 'Billie Jean - Single Version', artist: 'Michael Jackson', durationSec: 294 },
      { title: 'Midnight Sky - Deluxe Edition', artist: 'Aurora Pulse', durationSec: 210 },
      { title: 'Starlight - Bonus Track', artist: 'Aurora Pulse', durationSec: 205 },
      { title: 'Echoes - feat. Luna', artist: 'Aurora Pulse', durationSec: 215 },
      { title: 'Breathe - In the Air', artist: 'Pink Floyd', durationSec: 169 },
      { title: 'Evidências - Ao Vivo', artist: 'Chitãozinho & Xororó', durationSec: 279 },
      { title: 'Neon Horizon', artist: 'Solar Echo', durationSec: 210 },
    ],
    {
      concurrency: 1,
      requestDelayMs: 0,
      retryBackoffMs: 0,
      searchTracks: async (q) => {
        calledQueries.push(q);
        if (q === 'Nirvana Smells Like Teen Spirit') {
          return [makeTrack({ id: 'n_slts', title: 'Smells Like Teen Spirit', artist: 'Nirvana', duration: 301 })];
        }
        if (q === 'Nirvana Come As You Are') {
          return [makeTrack({ id: 'n_caya', title: 'Come As You Are', artist: 'Nirvana', duration: 219 })];
        }
        if (q === 'The Weeknd Blinding Lights') {
          return [makeTrack({ id: 'tw_bl', title: 'Blinding Lights', artist: 'The Weeknd', duration: 200 })];
        }
        if (q === 'Michael Jackson Billie Jean') {
          return [makeTrack({ id: 'mj_bj', title: 'Billie Jean', artist: 'Michael Jackson', duration: 294 })];
        }
        if (q === 'Aurora Pulse Midnight Sky') {
          return [makeTrack({ id: 'ap_ms', title: 'Midnight Sky', artist: 'Aurora Pulse', duration: 210 })];
        }
        if (q === 'Aurora Pulse Starlight') {
          return [makeTrack({ id: 'ap_sl', title: 'Starlight', artist: 'Aurora Pulse', duration: 205 })];
        }
        if (q === 'Aurora Pulse Echoes') {
          return [makeTrack({ id: 'ap_ec', title: 'Echoes', artist: 'Aurora Pulse', duration: 215 })];
        }
        if (q === 'Pink Floyd Breathe - In the Air') {
          return [makeTrack({ id: 'pf_ba', title: 'Breathe - In the Air', artist: 'Pink Floyd', duration: 169 })];
        }
        if (q === 'Chitãozinho & Xororó Evidências - Ao Vivo') {
          // Simula 1ª busca retornando apenas música errada (Ao Vivo) -> não pode dar falso positivo!
          return [wrongLiveCandidate];
        }
        if (q === 'Chitãozinho & Xororó Evidências') {
          // 2ª busca com título base limpo retorna a faixa certa (Ao Vivo)
          return [rightLiveCandidate];
        }
        if (q === 'Solar Echo Neon Horizon') {
          // Variação de 14s -> deve fechar na 1ª busca sem 2ª busca
          return [makeTrack({ id: 'se_nh', title: 'Neon Horizon', artist: 'Solar Echo', duration: 224 })];
        }
        return [];
      },
    }
  );

  assert.strictEqual(batch.matched.length, 10, `Todas as 10 faixas devem dar matched (matched=${batch.matched.length})`);
  assert.ok(calledQueries.includes('Nirvana Smells Like Teen Spirit'));
  assert.strictEqual(
    calledQueries.some((q) => /Remastered 2021|2009 Remaster|Radio Edit|Single Version|Deluxe Edition|Bonus Track|feat\. Luna/i.test(q)),
    false,
    'Decoradores de edição após hífen não devem poluir a query de busca'
  );
  assert.ok(
    calledQueries.includes('Pink Floyd Breathe - In the Air'),
    'Título composto legítimo não pode ser cortado no hífen'
  );
  assert.ok(
    calledQueries.includes('Chitãozinho & Xororó Evidências - Ao Vivo') &&
      calledQueries.includes('Chitãozinho & Xororó Evidências'),
    'Deve preservar Ao Vivo na 1ª busca e cair para título base limpo na 2ª busca'
  );
  const evidenciasMatch = batch.results.find((r) => r.source.title === 'Evidências - Ao Vivo');
  assert.strictEqual(evidenciasMatch.bestMatch.id, 'right_live_1');
  assert.strictEqual(
    calledQueries.filter((q) => q === 'Solar Echo Neon Horizon').length,
    1,
    'Variação pequena de 14s em match exato não deve disparar 2ª busca'
  );
});

test('trackMatcher: substring sem duração, hífens internos/ano em sufixos e "Live"/"Cover" como parte do nome', async () => {
  const score = (sourceTitle, candidateTitle, durationSec) =>
    scoreTrackCandidate(
      { title: sourceTitle, artist: 'Aurora Pulse', durationSec },
      makeTrack({ id: 'cand', title: candidateTitle, artist: 'Aurora Pulse', duration: 210 })
    );
  const searchedFor = async (title) => {
    const queries = [];
    await matchExternalTracks([{ title, artist: 'Aurora Pulse', durationSec: 210 }], {
      requestDelayMs: 0,
      retryBackoffMs: 0,
      searchTracks: async (q) => {
        queries.push(q);
        return [];
      },
    });
    return queries;
  };

  // 1. Título contido em outro, sem duração, é só sugestão
  for (const [source, candidate] of [
    ['Amor', 'Meu Amor'],
    ['Fire', 'On Fire'],
    ['Amor (Ao Vivo)', 'Meu Amor (Ao Vivo)'],
    ['Fire - Remix', 'On Fire (Remix)'],
  ]) {
    const value = score(source, candidate);
    assert.ok(value >= 40 && value < 65, `"${source}" x "${candidate}" (score=${value})`);
  }
  assert.ok(score('Amor', 'Amor') >= 65, 'título exato sem duração continua matched');
  assert.ok(score('Amor (Ao Vivo)', 'Amor - Ao Vivo') >= 65, 'mesma versão com título exato continua matched');
  const { results } = await matchExternalTracks([{ title: 'Amor', artist: 'Aurora Pulse' }], {
    requestDelayMs: 0,
    retryBackoffMs: 0,
    searchTracks: async () => [
      makeTrack({ id: 'meu_amor', title: 'Meu Amor', artist: 'Aurora Pulse', duration: 210 }),
    ],
  });
  assert.strictEqual(results[0].status, 'low_confidence');

  // 2. Sufixos com hífen interno e par ano/remaster saem inteiros, sem hífen pendurado
  for (const title of ['Song - feat. Jay-Z', 'Song - 2011 - Remaster', 'Song - Remastered - 2011']) {
    assert.deepStrictEqual(await searchedFor(title), ['Aurora Pulse Song'], title);
    assert.ok(score(title, 'Song', 210) >= 90, title);
  }
  assert.deepStrictEqual(await searchedFor('Song - Lo-Fi Remix'), [
    'Aurora Pulse Song - Lo-Fi Remix',
    'Aurora Pulse Song',
  ]);
  assert.deepStrictEqual(await searchedFor('Song - (feat. Ne-Yo)'), [
    'Aurora Pulse Song - (feat. Ne-Yo)',
    'Aurora Pulse Song',
  ]);
  assert.deepStrictEqual(
    await searchedFor('Song - 2011'),
    ['Aurora Pulse Song - 2011'],
    'ano sem remaster faz parte do título'
  );

  // 3. "Live"/"Cover" soltos no fim são nome da música, não versão
  for (const [source, candidate] of [['We Live', 'We (Live)'], ['Under Cover', 'Under (Cover)']]) {
    const value = score(source, candidate, 210);
    assert.ok(value < 65, `"${source}" x "${candidate}" (score=${value})`);
    assert.ok(score(source, source, 210) >= 90, `"${source}" exato`);
  }
  assert.ok(score('Song Ao Vivo', 'Song (Ao Vivo)', 210) >= 90, 'expressão inequívoca é versão');

  // 4. Versão pedida explicitamente e não confirmada pelo candidato é só sugestão
  for (const source of ['Song - Live', 'Song (Ao Vivo)', 'Song - Acoustic', 'Song (Remix)', '(Live) Song']) {
    for (const durationSec of [210, 216]) {
      const value = score(source, 'Song', durationSec);
      assert.ok(value >= 40 && value < 65, `"${source}" x "Song" (score=${value})`);
    }
  }
  assert.ok(score('Song - Live', 'Song (Live)', 210) >= 90);
  assert.ok(score('Song - Live', 'Song Live', 210) >= 90, 'mesma duração confirma "Live" solto');
  assert.ok(score('We (Live)', 'We Live', 216) < 65, 'sem duração próxima, "We Live" pode ser outra música');
  const liveAlbumScore = scoreTrackCandidate(
    { title: 'Song - Ao Vivo', artist: 'Aurora Pulse', durationSec: 210 },
    makeTrack({ id: 'alb', title: 'Song', artist: 'Aurora Pulse', album: 'Aurora Pulse Ao Vivo', duration: 210 })
  );
  assert.ok(liveAlbumScore >= 65, `álbum ao vivo confirma a versão (score=${liveAlbumScore})`);
});

test('MediaProviderExtensionModal displays importAuthHosts in install review and installed details', async () => {
  const { manifest: baseManifest, bundle } = getTestExtensionFixture();
  const manifestWithAuth = {
    ...baseManifest,
    importAuthHosts: ['auth.example-music.com', 'open.example-music.com'],
  };

  global.fetch = async (url) => {
    if (String(url).endsWith('manifest.json')) {
      return { ok: true, status: 200, text: async () => JSON.stringify(manifestWithAuth) };
    }
    return { ok: true, status: 200, text: async () => bundle };
  };

  let modalTree;
  await actAsync(async () => {
    modalTree = renderer.create(
      React.createElement(MediaProviderExtensionModal, {
        visible: true,
        onClose: () => {},
      })
    );
  });

  await actAsync(async () => {
    modalTree.root
      .findByProps({ testID: 'extension-url-input' })
      .props.onChangeText(TEST_EXTENSION_MANIFEST_URL);
  });
  await actAsync(async () => {
    await modalTree.root.findByProps({ testID: 'extension-inspect-btn' }).props.onPress();
  });

  const reviewImportBox = modalTree.root.findByProps({ testID: 'extension-review-import-hosts' });
  const reviewText = getAllText(reviewImportBox);
  assert.ok(reviewText.includes('auth.example-music.com'));
  assert.ok(reviewText.includes('open.example-music.com'));
  assert.match(reviewText, /janela de login/i);

  // Instala e verifica exibição na tela de extensão instalada
  await actAsync(async () => {
    await modalTree.root.findByProps({ testID: 'extension-confirm-install-btn' }).props.onPress();
  });
  await actAsync(async () => {
    modalTree.root.findByProps({ testID: 'extension-install-success-btn' }).props.onPress();
  });

  let installedTree;
  await actAsync(async () => {
    installedTree = renderer.create(
      React.createElement(MediaProviderExtensionModal, {
        visible: true,
        onClose: () => {},
      })
    );
  });
  const installedImportBox = installedTree.root.findByProps({
    testID: 'extension-installed-import-hosts',
  });
  assert.ok(getAllText(installedImportBox).includes('auth.example-music.com'));
});

test('ExternalImportModal: trust-boundary sanitization, WebView navigation firewall, and full E2E import + SQLite persistence + 1-tap review', async () => {
  // 1. Sanitização de fronteira de confiança (limites 500 playlists / 5000 faixas e payloads inválidos)
  assert.strictEqual(parseExternalImportWebViewMessage('not-json'), null);
  assert.strictEqual(parseExternalImportWebViewMessage(JSON.stringify({ type: 'unknown' })), null);

  const oversizedPlaylists = Array.from({ length: MAX_EXTERNAL_PLAYLISTS + 25 }, (_, i) => ({
    id: `pl_${i}`,
    name: `Playlist ${i}`,
    trackCount: 1,
  }));
  const parsedPlaylists = parseExternalImportWebViewMessage(
    JSON.stringify({
      type: 'import_playlists_result',
      requestId: 'req_1',
      playlists: oversizedPlaylists,
    })
  );
  assert.strictEqual(parsedPlaylists.playlists.length, MAX_EXTERNAL_PLAYLISTS);

  const oversizedTracks = Array.from({ length: MAX_TRACKS_PER_IMPORT + 25 }, (_, i) => ({
    title: `Song ${i}`,
    artist: 'Artist',
    durationSec: 180,
  }));
  const parsedTracks = parseExternalImportWebViewMessage(
    JSON.stringify({
      type: 'import_tracks_result',
      requestId: 'req_2',
      playlistId: 'pl_1',
      tracks: oversizedTracks,
    })
  );
  assert.strictEqual(parsedTracks.tracks.length, MAX_TRACKS_PER_IMPORT);

  const guarded = buildGuardedInjectScript('example-music', 'window.__run = true;');
  assert.ok(guarded.includes('__SONARY_IMPORT_INJECTED__'));

  // 2. Fluxo E2E completo com provedor mockado (matching + script + SQLite + revisão)
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const externalSource = {
    id: 'example-music',
    name: 'Example Music',
    description: 'Serviço externo de teste',
    loginUrl: 'https://auth.example-music.com/login',
    readyUrlPrefixes: ['https://open.example-music.com/'],
    userAgent: 'SonaryImportTest/1.0',
  };
  const importAuthHosts = ['auth.example-music.com', 'open.example-music.com'];

  const injectedScripts = [];
  const hostMessagesSent = [];
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      injectedScripts.push(code);
      const match = String(code).match(
        /window\.__SONARY_IMPORT_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/
      );
      if (match) {
        hostMessagesSent.push(JSON.parse(match[1]));
      }
    },
  };

  registerMediaProvider({
    ...prevProvider,
    id: 'e2e-import-provider',
    async getExternalImportSources() {
      return [externalSource];
    },
    async getExternalImportScript(sourceId) {
      if (sourceId !== 'example-music') return null;
      return { sourceId, scriptCode: 'window.__exampleImportLoaded = true;' };
    },
    // A importação também usa a busca completa quando a rápida não traz a faixa
    async searchTracksPage(query) {
      return { tracks: await this.searchTracks(query), artists: [], continuationToken: null };
    },
    async searchTracks(query) {
      if (query.includes('Starlight Drive')) {
        return [
          makeTrack({
            id: 'trk_starlight_studio',
            title: 'Starlight Drive',
            artist: 'Night Runner',
            duration: 215,
          }),
          makeTrack({
            id: 'trk_starlight_mv',
            title: 'Starlight Drive (Official Video)',
            artist: 'Night Runner',
            duration: 280,
          }),
        ];
      }
      if (query.includes('Amber Rain')) {
        return [
          makeTrack({
            id: 'trk_amber_live',
            title: 'Amber Rain (Live)',
            artist: 'Velvet Sky',
            duration: 201,
          }),
          makeTrack({
            id: 'trk_amber_alt2',
            title: 'Amber Rain (Acoustic)',
            artist: 'Velvet Sky',
            duration: 202,
          }),
        ];
      }
      if (query.includes('Favorite Anthem')) {
        return [
          makeTrack({
            id: 'trk_fav_1',
            title: 'Favorite Anthem',
            artist: 'Echo Band',
            duration: 190,
          }),
        ];
      }
      return [];
    },
  });

  try {
    let playlistsUpdatedCount = 0;
    let tree;
    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(ExternalImportModal, {
          visible: true,
          sources: [externalSource],
          importAuthHosts,
          hasMediaProvider: true,
          isOffline: false,
          onClose: () => {},
          onPlaylistsUpdated: () => {
            playlistsUpdatedCount += 1;
          },
          matchOptionsOverride: {
            requestDelayMs: 0,
            retryBackoffMs: 0,
          },
        })
      );
    });

    // Como há apenas 1 fonte, deve pular source_select direto para login_webview
    const webView = tree.root.findByProps({ testID: 'external-import-webview' });
    assert.strictEqual(webView.props.incognito, true, 'WebView interativa deve ser incognito');
    assert.strictEqual(webView.props.setSupportMultipleWindows, false);
    assert.strictEqual(webView.props.allowFileAccess, false);
    assert.strictEqual(webView.props.allowUniversalAccessFromFileURLs, false);
    assert.ok(
      typeof webView.props.injectedJavaScriptBeforeContentLoaded === 'string' &&
        webView.props.injectedJavaScriptBeforeContentLoaded.includes('__SONARY_IMPORT_INJECTED__') &&
        webView.props.injectedJavaScriptBeforeContentLoaded.includes('__exampleImportLoaded'),
      'Deve pré-injetar script guardado via injectedJavaScriptBeforeContentLoaded para interceptação passiva'
    );

    // Verifica bloqueio de navegação fora de importAuthHosts
    assert.strictEqual(
      webView.props.onShouldStartLoadWithRequest({ url: 'https://open.example-music.com/library' }),
      true
    );
    assert.strictEqual(
      webView.props.onShouldStartLoadWithRequest({ url: 'https://evil.example.net/steal' }),
      false
    );
    assert.strictEqual(
      webView.props.onShouldStartLoadWithRequest({ url: 'http://auth.example-music.com/login' }),
      false
    );
    assert.strictEqual(
      webView.props.onShouldStartLoadWithRequest({ url: 'javascript:alert(1)' }),
      false
    );

    // onLoadEnd injeta script com guarda anti dupla injeção
    await actAsync(async () => {
      webView.props.onLoadEnd({ nativeEvent: { url: 'https://open.example-music.com/' } });
    });
    assert.ok(
      injectedScripts.some((s) => s.includes('__SONARY_IMPORT_INJECTED__') && s.includes('__exampleImportLoaded')),
      'Deve injetar o script da extensão com guarda de janela'
    );

    // WebView envia import_ready -> Host envia list_playlists
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'import_ready', sourceId: 'example-music' }) },
      });
    });

    const listReq = hostMessagesSent.find((m) => m.type === 'list_playlists');
    assert.ok(listReq, 'Host deve solicitar list_playlists automaticamente após import_ready');

    // WebView responde import_playlists_result -> modal vai para playlist_select
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_playlists_result',
            requestId: listReq.requestId,
            playlists: [
              { id: 'ext_liked', name: 'Músicas Curtidas', trackCount: 1, isLikedSongs: true },
              { id: 'ext_road', name: 'Road Trip', description: 'Viagem', trackCount: 4 },
            ],
          }),
        },
      });
    });

    assert.ok(tree.root.findByProps({ testID: 'external-import-playlist-select' }));

    // Seleciona ambas as playlists e inicia importação
    await actAsync(async () => {
      tree.root.findByProps({ testID: 'external-import-playlist-ext_liked' }).props.onPress();
      tree.root.findByProps({ testID: 'external-import-playlist-ext_road' }).props.onPress();
    });

    // Inicia syncing (não aguarda término pois WebView ainda vai responder)
    let importPromise;
    await actAsync(async () => {
      importPromise = tree.root.findByProps({ testID: 'external-import-start-btn' }).props.onPress();
    });

    const fetchLikedReq = hostMessagesSent.find(
      (m) => m.type === 'fetch_playlist_tracks' && m.playlistId === 'ext_liked'
    );
    assert.ok(fetchLikedReq, 'Deve solicitar faixas da playlist de curtidas');

    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_tracks_progress',
            requestId: fetchLikedReq.requestId,
            loaded: 1,
            total: 1,
          }),
        },
      });
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_tracks_result',
            requestId: fetchLikedReq.requestId,
            playlistId: 'ext_liked',
            tracks: [{ title: 'Favorite Anthem', artist: 'Echo Band', durationSec: 190 }],
          }),
        },
      });
    });

    const fetchRoadReq = hostMessagesSent.find(
      (m) => m.type === 'fetch_playlist_tracks' && m.playlistId === 'ext_road'
    );
    assert.ok(fetchRoadReq, 'Deve solicitar faixas da playlist Road Trip');

    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_tracks_result',
            requestId: fetchRoadReq.requestId,
            playlistId: 'ext_road',
            tracks: [
              { title: 'Starlight Drive', artist: 'Night Runner', durationSec: 215 },
              { title: 'Starlight Drive', artist: 'Night Runner', durationSec: 215 }, // duplicada
              { title: 'Amber Rain', artist: 'Velvet Sky', durationSec: 200 }, // low_confidence
              { title: 'Vanished Track', artist: 'Unknown Ghost', durationSec: 180 }, // not_found
            ],
          }),
        },
      });
      await importPromise;
    });

    // Tela de revisão final
    const summaryView = tree.root.findByProps({ testID: 'external-import-summary' });
    const summaryText = getAllText(summaryView);
    assert.ok(summaryText.includes('2 playlists'));
    assert.ok(summaryText.includes('2 músicas importadas'));
    assert.ok(tree.root.findByProps({ testID: 'external-import-low-confidence' }));
    assert.ok(tree.root.findByProps({ testID: 'external-import-not-found' }));
    // O topo do resumo avisa o que faltou, sem depender de rolar até o fim
    assert.ok(summaryText.includes('Concluída, mas faltaram músicas'));
    assert.ok(!summaryText.includes('Importação concluída'));
    assert.ok(summaryText.includes('1 música não foi encontrada e ficou de fora.'));
    assert.ok(summaryText.includes('1 música espera a sua confirmação.'));
    assert.ok(summaryText.includes('Unknown Ghost • Road Trip'));
    assert.ok(playlistsUpdatedCount >= 1);

    // Verifica persistência no SQLite: Músicas Curtidas + Road Trip deduplicada
    const favDetail = await getPlaylistById(FAVORITES_PLAYLIST_ID);
    assert.strictEqual(favDetail.tracks.length, 1);
    assert.strictEqual(favDetail.tracks[0].trackId, 'trk_fav_1');

    const allPlaylists = await getPlaylists();
    const roadPlaylist = allPlaylists.find((p) => p.name === 'Road Trip');
    assert.ok(roadPlaylist, 'Playlist Road Trip deve ser gravada no SQLite');
    const roadDetail = await getPlaylistById(roadPlaylist.id);
    assert.strictEqual(roadDetail.tracks.length, 1, 'Deve deduplicar trackId igual na mesma playlist');
    assert.strictEqual(roadDetail.tracks[0].trackId, 'trk_starlight_studio');

    // 1 toque na alternativa sugerida adiciona à playlist criada no SQLite
    const altBtn = tree.root.findByProps({ testID: 'external-import-alt-0-trk_amber_live' });
    await actAsync(async () => {
      await altBtn.props.onPress();
    });
    const roadDetailAfter = await getPlaylistById(roadPlaylist.id);
    assert.strictEqual(roadDetailAfter.tracks.length, 2);
    assert.ok(roadDetailAfter.tracks.some((t) => t.trackId === 'trk_amber_live'));
    const textAfterConfirm = getAllText(tree.root.findByProps({ testID: 'external-import-summary' }));
    assert.ok(!textAfterConfirm.includes('espera a sua confirmação'));
    assert.ok(textAfterConfirm.includes('1 música não foi encontrada e ficou de fora.'));
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('App.tsx integration: hides external import option when extension has no external sources, shows it when available, and guards offline state', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;

  // 1. Sem fontes externas (extensão padrão / sem importAuthHosts): clicar em Importar NÃO abre sheet de serviço
  let appTreeNoExt;
  await actAsync(async () => {
    appTreeNoExt = renderer.create(React.createElement(App));
  });
  await actAsync(async () => {
    findButtonByText(appTreeNoExt.root, 'Playlists').props.onPress();
  });
  assert.strictEqual(
    appTreeNoExt.root.findAllByProps({ testID: 'library-import-options-sheet' }).length,
    0,
    'Sheet de opções não deve abrir antes do clique'
  );
  await actAsync(async () => {
    await appTreeNoExt.root.findByProps({ testID: 'library-import-playlist-button' }).props.onPress();
  });
  assert.strictEqual(
    appTreeNoExt.root.findAllByProps({ testID: 'library-import-options-sheet' }).length,
    0,
    'Sem fontes externas, botão Importar vai direto ao seletor JSON sem abrir menu de serviço'
  );
  await actAsync(async () => {
    appTreeNoExt.unmount();
  });

  // 2. Com extensão declarando importAuthHosts + provedor retornando fontes válidas: botão Importar abre bottom sheet com 2 opções
  const { manifest: baseManifest, bundle } = getTestExtensionFixture();
  const manifestWithAuth = {
    ...baseManifest,
    importAuthHosts: ['auth.example-music.com', 'open.example-music.com'],
  };
  global.fetch = async (url) => {
    if (String(url).endsWith('manifest.json')) {
      return { ok: true, status: 200, text: async () => JSON.stringify(manifestWithAuth) };
    }
    return { ok: true, status: 200, text: async () => bundle };
  };

  const review = await inspectExtensionFromUrl(TEST_EXTENSION_MANIFEST_URL);
  await installReviewedExtension(review);

  registerMediaProvider({
    ...prevProvider,
    id: manifestWithAuth.id,
    async getExternalImportSources() {
      return [
        {
          id: 'example-music',
          name: 'Example Music',
          loginUrl: 'https://auth.example-music.com/login',
          readyUrlPrefixes: ['https://open.example-music.com/'],
        },
      ];
    },
    async getExternalImportScript() {
      return { sourceId: 'example-music', scriptCode: 'window.__ok = 1;' };
    },
  });

  let appTreeWithExt;
  try {
    await actAsync(async () => {
      appTreeWithExt = renderer.create(React.createElement(App));
    });
    await actAsync(async () => {
      findButtonByText(appTreeWithExt.root, 'Playlists').props.onPress();
    });

    // Clica no botão "Importar" existente para abrir o menu de folha
    await actAsync(async () => {
      appTreeWithExt.root.findByProps({ testID: 'library-import-playlist-button' }).props.onPress();
    });

    const sheet = appTreeWithExt.root.findByProps({ testID: 'library-import-options-sheet' });
    assert.ok(sheet, 'Deve abrir bottom sheet unificado de importação');
    assert.ok(
      appTreeWithExt.root.findByProps({ testID: 'library-import-option-file' }),
      'Deve exibir opção Importar de arquivo'
    );
    const serviceOption = appTreeWithExt.root.findByProps({ testID: 'library-import-option-service' });
    assert.ok(getAllText(serviceOption).includes('Importar de serviço'));
    assert.ok(getAllText(serviceOption).includes('Example Music'));

    // Em modo offline, clicar em "Importar de serviço" exibe mensagem clara sem abrir WebView
    await startNetworkMonitor();
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false });
      reportNetworkSample({ durationMs: 100, networkError: true });
    });
    await actAsync(async () => {
      appTreeWithExt.root.findByProps({ testID: 'library-import-option-service' }).props.onPress();
    });
    assert.strictEqual(
      appTreeWithExt.root.findAllByProps({ testID: 'external-import-modal' }).length,
      0,
      'Não deve abrir modal WebView quando offline'
    );
    const toast = appTreeWithExt.root.findByProps({ testID: 'toast-banner' });
    assert.match(getAllText(toast), /sem conex[aã]o|internet/i);

    // Online: reabre sheet e escolhe "Importar de serviço" -> abre ExternalImportModal
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true });
    });
    await actAsync(async () => {
      appTreeWithExt.root.findByProps({ testID: 'library-import-playlist-button' }).props.onPress();
    });
    await actAsync(async () => {
      appTreeWithExt.root.findByProps({ testID: 'library-import-option-service' }).props.onPress();
    });
    assert.ok(appTreeWithExt.root.findByProps({ testID: 'external-import-modal' }));
  } finally {
    if (appTreeWithExt) {
      await actAsync(async () => {
        appTreeWithExt.unmount();
      });
    }
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('ExternalImportModal: cancelling during Phase 1 sends cancel_request and cancelling during Phase 2 preserves already imported playlists', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const externalSource = {
    id: 'example-music',
    name: 'Example Music',
    loginUrl: 'https://auth.example-music.com/login',
    readyUrlPrefixes: ['https://open.example-music.com/'],
  };
  const importAuthHosts = ['auth.example-music.com', 'open.example-music.com'];

  const hostMessagesSent = [];
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(
        /window\.__SONARY_IMPORT_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/
      );
      if (match) {
        hostMessagesSent.push(JSON.parse(match[1]));
      }
    },
  };

  let releaseSecondPlaylistSearch;
  let secondPlaylistSearchStarted;
  const secondPlaylistSearchStartedPromise = new Promise((resolve) => {
    secondPlaylistSearchStarted = resolve;
  });

  registerMediaProvider({
    ...prevProvider,
    id: 'cancel-test-provider',
    async getExternalImportSources() {
      return [externalSource];
    },
    async getExternalImportScript(sourceId) {
      return { sourceId, scriptCode: 'window.__ok = true;' };
    },
    async searchTracks(query) {
      if (query.includes('First Track')) {
        return [makeTrack({ id: 'trk_first_ok', title: 'First Track', artist: 'Alpha', duration: 200 })];
      }
      if (query.includes('Slow Second Track')) {
        secondPlaylistSearchStarted();
        await new Promise((resolve) => {
          releaseSecondPlaylistSearch = resolve;
        });
        return [makeTrack({ id: 'trk_second_ok', title: 'Slow Second Track', artist: 'Beta', duration: 200 })];
      }
      return [];
    },
  });

  try {
    // 1. Cancelamento na Fase 1 (leitura na WebView) envia cancel_request sem gravar playlists
    let tree;
    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(ExternalImportModal, {
          visible: true,
          sources: [externalSource],
          importAuthHosts,
          hasMediaProvider: true,
          onClose: () => {},
          onPlaylistsUpdated: () => {},
          matchOptionsOverride: { requestDelayMs: 0, retryBackoffMs: 0 },
        })
      );
    });

    const webView = tree.root.findByProps({ testID: 'external-import-webview' });
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'import_ready', sourceId: 'example-music' }) },
      });
    });

    const listReq = hostMessagesSent.find((m) => m.type === 'list_playlists');
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_playlists_result',
            requestId: listReq.requestId,
            playlists: [
              { id: 'pl_done', name: 'Completed Playlist', trackCount: 1 },
              { id: 'pl_pending', name: 'Pending Playlist', trackCount: 1 },
            ],
          }),
        },
      });
    });

    await actAsync(async () => {
      tree.root.findByProps({ testID: 'external-import-playlist-pl_done' }).props.onPress();
      tree.root.findByProps({ testID: 'external-import-playlist-pl_pending' }).props.onPress();
    });

    let phase1Promise;
    await actAsync(async () => {
      phase1Promise = tree.root.findByProps({ testID: 'external-import-start-btn' }).props.onPress();
    });

    const req1 = hostMessagesSent.find(
      (m) => m.type === 'fetch_playlist_tracks' && m.playlistId === 'pl_done'
    );
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_tracks_result',
            requestId: req1.requestId,
            playlistId: 'pl_done',
            tracks: [{ title: 'First Track', artist: 'Alpha', durationSec: 200 }],
          }),
        },
      });
    });

    // Durante leitura da 2ª playlist, usuário clica Cancelar
    const req2 = hostMessagesSent.find(
      (m) => m.type === 'fetch_playlist_tracks' && m.playlistId === 'pl_pending'
    );
    assert.ok(req2, 'Deve iniciar leitura da 2ª playlist');

    await actAsync(async () => {
      tree.root.findByProps({ testID: 'external-import-cancel-btn' }).props.onPress();
    });
    await actAsync(async () => {
      tree.root.findByProps({ testID: 'external-import-cancel-confirm-btn' }).props.onPress();
      await phase1Promise;
    });

    assert.ok(
      hostMessagesSent.some((m) => m.type === 'cancel_request' && m.requestId === req2.requestId),
      'Deve enviar cancel_request para a WebView ao cancelar durante leitura'
    );
    const phase1SummaryText = getAllText(tree.root.findByProps({ testID: 'external-import-summary' }));
    assert.ok(phase1SummaryText.includes('Importação cancelada'));

    // 2. Cancelamento na Fase 2 (matching em background) preserva 1ª playlist já concluída e não cria a 2ª
    let phase2Tree;
    const { completion } = await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [
          {
            externalId: 'pl_done',
            name: 'Completed Playlist',
            likedSongsMode: 'favorites',
            tracks: [{ title: 'First Track', artist: 'Alpha', durationSec: 200 }],
          },
          {
            externalId: 'pl_pending',
            name: 'Pending Playlist',
            likedSongsMode: 'favorites',
            tracks: [{ title: 'Slow Second Track', artist: 'Beta', durationSec: 200 }],
          },
        ],
      },
      {
        hasMediaProvider: true,
        isOffline: false,
        matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
      }
    );

    await secondPlaylistSearchStartedPromise;

    await actAsync(async () => {
      phase2Tree = renderer.create(
        React.createElement(ExternalImportModal, {
          visible: true,
          sources: [externalSource],
          importAuthHosts,
          hasMediaProvider: true,
          onClose: () => {},
          onPlaylistsUpdated: () => {},
        })
      );
    });

    await actAsync(async () => {
      phase2Tree.root.findByProps({ testID: 'external-import-cancel-btn' }).props.onPress();
    });
    await actAsync(async () => {
      phase2Tree.root.findByProps({ testID: 'external-import-cancel-confirm-btn' }).props.onPress();
      releaseSecondPlaylistSearch?.();
      await completion;
    });

    const summaryText = getAllText(phase2Tree.root.findByProps({ testID: 'external-import-summary' }));
    assert.ok(summaryText.includes('Importação cancelada'));
    assert.ok(summaryText.includes('1 playlist • 1 música importada'));

    const allPlaylists = await getPlaylists();
    assert.ok(allPlaylists.some((p) => p.name === 'Completed Playlist'));
    assert.strictEqual(allPlaylists.some((p) => p.name === 'Pending Playlist'), false);
  } finally {
    releaseSecondPlaylistSearch?.();
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('ExternalImportModal: RATE_LIMITED on list_playlists clears loading banner and allows 1-tap retry without re-login', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const externalSource = {
    id: 'example-music',
    name: 'Example Music',
    loginUrl: 'https://auth.example-music.com/login',
    readyUrlPrefixes: ['https://open.example-music.com/'],
  };
  const importAuthHosts = ['auth.example-music.com', 'open.example-music.com'];

  const hostMessagesSent = [];
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(
        /window\.__SONARY_IMPORT_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/
      );
      if (match) {
        hostMessagesSent.push(JSON.parse(match[1]));
      }
    },
  };

  registerMediaProvider({
    ...prevProvider,
    id: 'retry-playlists-provider',
    async getExternalImportSources() {
      return [externalSource];
    },
    async getExternalImportScript(sourceId) {
      return { sourceId, scriptCode: 'window.__ok = true;' };
    },
  });

  try {
    let tree;
    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(ExternalImportModal, {
          visible: true,
          sources: [externalSource],
          importAuthHosts,
          hasMediaProvider: true,
          onClose: () => {},
          onPlaylistsUpdated: () => {},
        })
      );
    });

    const webView = tree.root.findByProps({ testID: 'external-import-webview' });
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'import_ready', sourceId: 'example-music' }) },
      });
    });

    const firstListReq = hostMessagesSent.find((m) => m.type === 'list_playlists');
    assert.ok(firstListReq);

    // Simula RATE_LIMITED retornado pelo script
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_error',
            requestId: firstListReq.requestId,
            code: 'RATE_LIMITED',
            message: 'Serviço limitou temporariamente as requisições.',
          }),
        },
      });
    });

    // Faixa cinza de carregamento deve sumir e botão "Tentar novamente" deve aparecer
    assert.strictEqual(
      tree.root.findAllByProps({ testID: 'external-import-login-status' }).length,
      0,
      'Não deve manter faixa "Carregando suas playlists..." presa após erro'
    );
    const retryBtn = tree.root.findByProps({ testID: 'external-import-retry-playlists-btn' });
    assert.ok(retryBtn, 'Deve exibir botão Tentar novamente mantendo a sessão logada');

    // Clicar em Tentar novamente envia um novo list_playlists
    await actAsync(async () => {
      retryBtn.props.onPress();
    });
    const listReqs = hostMessagesSent.filter((m) => m.type === 'list_playlists');
    assert.strictEqual(listReqs.length, 2);
    assert.notStrictEqual(listReqs[1].requestId, firstListReq.requestId);

    // 2ª tentativa sucede e avança para playlist_select
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_playlists_result',
            requestId: listReqs[1].requestId,
            playlists: [{ id: 'pl_retry_ok', name: 'Recovered Playlist', trackCount: 5 }],
          }),
        },
      });
    });
    assert.ok(tree.root.findByProps({ testID: 'external-import-playlist-select' }));
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('ExternalImportModal: RATE_LIMITED cooldown blocks retry until Retry-After and stops reading remaining playlists', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const externalSource = {
    id: 'example-music',
    name: 'Example Music',
    loginUrl: 'https://auth.example-music.com/login',
    readyUrlPrefixes: ['https://open.example-music.com/'],
  };
  const importAuthHosts = ['auth.example-music.com', 'open.example-music.com'];
  const sent = [];
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(
        /window\.__SONARY_IMPORT_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/
      );
      if (match) sent.push(JSON.parse(match[1]));
    },
  };
  registerMediaProvider({
    ...prevProvider,
    id: 'cooldown-provider',
    async getExternalImportSources() {
      return [externalSource];
    },
    async getExternalImportScript(sourceId) {
      return { sourceId, scriptCode: 'window.__ok = true;' };
    },
  });

  const realNow = Date.now;
  let offsetMs = 0;
  Date.now = () => realNow() + offsetMs;
  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(ExternalImportModal, {
          visible: true,
          sources: [externalSource],
          importAuthHosts,
          hasMediaProvider: true,
          onClose: () => {},
          onPlaylistsUpdated: () => {},
        })
      );
    });
    const byId = (testID) => tree.root.findByProps({ testID });
    const webView = byId('external-import-webview');
    const emit = (payload) =>
      actAsync(async () => {
        webView.props.onMessage({ nativeEvent: { data: JSON.stringify(payload) } });
      });
    const press = (testID) =>
      actAsync(async () => {
        void byId(testID).props.onPress();
      });
    const ofType = (type) => sent.filter((m) => m.type === type);

    await emit({ type: 'import_ready', sourceId: 'example-music' });
    await emit({
      type: 'import_error',
      requestId: ofType('list_playlists')[0].requestId,
      code: 'RATE_LIMITED',
      message: 'Limite atingido [429 /v1/me/playlists retry-after=29s]',
    });

    const retryId = 'external-import-retry-playlists-btn';
    assert.strictEqual(byId(retryId).props.disabled, true);
    assert.match(getAllText(byId(retryId)), /Tentar novamente em (29|28)s/);
    await press(retryId);
    assert.strictEqual(ofType('list_playlists').length, 1, 'Não deve reenviar durante o cooldown');

    offsetMs = 30_000;
    await press(retryId);
    assert.strictEqual(ofType('list_playlists').length, 2, 'Deve reenviar após o Retry-After');

    await emit({
      type: 'import_playlists_result',
      requestId: ofType('list_playlists')[1].requestId,
      playlists: ['a', 'b', 'c'].map((id) => ({ id, name: `Lista ${id}`, trackCount: 3 })),
    });
    for (const id of ['a', 'b', 'c']) await press(`external-import-playlist-${id}`);
    await press('external-import-start-btn');
    await emit({
      type: 'import_error',
      requestId: ofType('fetch_playlist_tracks')[0].requestId,
      code: 'RATE_LIMITED',
      retryAfterSec: 59,
      message: 'Limite atingido',
    });

    assert.strictEqual(
      ofType('fetch_playlist_tracks').length,
      1,
      'Não deve pedir as demais playlists após um 429'
    );
    const summary = getAllText(byId('external-import-summary'));
    assert.ok(summary.includes('2 playlists não foram lidas'));

    await press('external-import-back-to-playlists-btn');
    assert.strictEqual(byId('external-import-start-btn').props.disabled, true);
    await press('external-import-start-btn');
    assert.strictEqual(ofType('fetch_playlist_tracks').length, 1);
  } finally {
    Date.now = realNow;
    if (tree) await actAsync(async () => tree.unmount());
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('ExternalImportModal: post-login overlay hides WebView on readyUrlPrefixes, keeps full viewport behind surface, renders real covers without fake 0 músicas, and supports error retry back to playlists', async () => {
  const { StyleSheet } = require('react-native');
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const externalSource = {
    id: 'example-music',
    name: 'Example Music',
    loginUrl: 'https://auth.example-music.com/login',
    readyUrlPrefixes: ['https://open.example-music.com/'],
  };
  const importAuthHosts = ['auth.example-music.com', 'open.example-music.com'];

  const hostMessagesSent = [];
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(
        /window\.__SONARY_IMPORT_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/
      );
      if (match) {
        hostMessagesSent.push(JSON.parse(match[1]));
      }
    },
  };

  registerMediaProvider({
    ...prevProvider,
    id: 'ui-ux-polish-provider',
    async getExternalImportSources() {
      return [externalSource];
    },
    async getExternalImportScript(sourceId) {
      return { sourceId, scriptCode: 'window.__ok = true;' };
    },
  });

  try {
    let tree;
    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(ExternalImportModal, {
          visible: true,
          sources: [externalSource],
          importAuthHosts,
          hasMediaProvider: true,
          onClose: () => {},
          onPlaylistsUpdated: () => {},
        })
      );
    });

    // 1. Em loginUrl, import_auth_required mantém WebView interativa visível (sem overlay cobrindo)
    const webView = tree.root.findByProps({ testID: 'external-import-webview' });
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({ type: 'import_auth_required', sourceId: 'example-music' }),
        },
      });
    });
    assert.strictEqual(
      tree.root.findAllByProps({ testID: 'external-import-connecting-overlay' }).length,
      0,
      'Na tela de login, WebView deve permanecer visível sem overlay'
    );

    // 2. Ao redirecionar para readyUrlPrefixes (pós-login), overlay nativo cobre WebView imediatamente
    await actAsync(async () => {
      webView.props.onNavigationStateChange({ url: 'https://open.example-music.com/' });
    });
    assert.ok(
      tree.root.findByProps({ testID: 'external-import-connecting-overlay' }),
      'Ao entrar em readyUrlPrefixes, overlay nativo deve cobrir a WebView desktop imediatamente'
    );
    const { AtmosphericGradient } = require('../components/AtmosphericGradient');
    assert.strictEqual(
      tree.root.findAllByType(AtmosphericGradient).length,
      1,
      'Deve renderizar apenas 1 AtmosphericGradient contínuo (sem emenda horizontal abaixo do header)'
    );

    // Verifica que a WebView oculta NÃO usa 0x0 (mantém dimensões reais atrás da superfície)
    const webViewWrap = tree.root.findByProps({ testID: 'external-import-webview-wrap' });
    const wrapStyle = StyleSheet.flatten(webViewWrap.props.style);
    assert.notStrictEqual(wrapStyle.width, 0, 'WebView oculta não deve encolher para width: 0');
    assert.notStrictEqual(wrapStyle.height, 0, 'WebView oculta não deve encolher para height: 0');

    // 3. Recebe import_ready + lista com capa real e trackCount desconhecido (-1 / 0)
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'import_ready', sourceId: 'example-music' }) },
      });
    });
    const listReq = hostMessagesSent.find((m) => m.type === 'list_playlists');
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_playlists_result',
            requestId: listReq.requestId,
            playlists: [
              { id: 'ext_liked', name: 'Músicas Curtidas', trackCount: 5, isLikedSongs: true },
              {
                id: 'ext_pl_1',
                name: 'Reggaeton',
                trackCount: -1,
                coverUrl: 'https://img.example.com/reggaeton.jpg',
              },
              {
                id: 'ext_pl_2',
                name: 'Rocks',
                trackCount: 0,
                coverUrl: null,
              },
            ],
          }),
        },
      });
    });

    const selectView = tree.root.findByProps({ testID: 'external-import-playlist-select' });
    const selectText = getAllText(selectView);
    assert.ok(selectText.includes('5 músicas curtidas'));
    assert.strictEqual(
      selectText.includes('0 músicas'),
      false,
      'Não deve exibir falso "0 músicas" quando a contagem não é informada'
    );
    const imgs = selectView.findAllByType('Image');
    assert.ok(
      imgs.some((img) => img.props.source?.uri === 'https://img.example.com/reggaeton.jpg'),
      'Deve renderizar a capa real (coverUrl) das playlists'
    );

    // 4. Erro total ao ler playlist exibe "Não foi possível importar" (nunca "Importação concluída") e permite voltar às playlists sem relogar
    await actAsync(async () => {
      tree.root.findByProps({ testID: 'external-import-playlist-ext_pl_1' }).props.onPress();
    });
    let importPromise;
    await actAsync(async () => {
      importPromise = tree.root.findByProps({ testID: 'external-import-start-btn' }).props.onPress();
    });
    const fetchReq = hostMessagesSent.find(
      (m) => m.type === 'fetch_playlist_tracks' && m.playlistId === 'ext_pl_1'
    );
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_error',
            requestId: fetchReq.requestId,
            code: 'RATE_LIMITED',
            message: 'Limite atingido [429 /v1/playlists/tracks retry-after=5s]',
          }),
        },
      });
      await importPromise;
    });

    const summaryView = tree.root.findByProps({ testID: 'external-import-summary' });
    const summaryText = getAllText(summaryView);
    assert.ok(summaryText.includes('Não foi possível importar'));
    assert.strictEqual(
      summaryText.includes('Importação concluída'),
      false,
      'Erro total (0 playlists) não pode mostrar título "Importação concluída"'
    );

    const backBtn = tree.root.findByProps({ testID: 'external-import-back-to-playlists-btn' });
    assert.ok(backBtn, 'Deve oferecer botão "Voltar às playlists" reutilizando a sessão');
    await actAsync(async () => {
      backBtn.props.onPress();
    });
    assert.ok(tree.root.findByProps({ testID: 'external-import-playlist-select' }));
    assert.ok(
      tree.root.findByProps({ testID: 'external-import-webview' }),
      'WebView autenticada deve permanecer montada ao voltar às playlists'
    );

    // 5. Se a extensão retornar tracks: [] (0 faixas extraídas), não deve criar playlist fantasma vazia no SQLite
    let emptyImportPromise;
    const realNow = Date.now;
    Date.now = () => realNow() + 6_000; // passa o cooldown de 5s do 429 anterior
    try {
      await actAsync(async () => {
        emptyImportPromise = tree.root
          .findByProps({ testID: 'external-import-start-btn' })
          .props.onPress();
      });
    } finally {
      Date.now = realNow;
    }
    const fetchReqsAfterBack = hostMessagesSent.filter(
      (m) => m.type === 'fetch_playlist_tracks' && m.playlistId === 'ext_pl_1'
    );
    const secondFetchReq = fetchReqsAfterBack[fetchReqsAfterBack.length - 1];
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_tracks_result',
            requestId: secondFetchReq.requestId,
            playlistId: 'ext_pl_1',
            tracks: [],
          }),
        },
      });
      await emptyImportPromise;
    });

    const emptySummaryText = getAllText(tree.root.findByProps({ testID: 'external-import-summary' }));
    assert.ok(emptySummaryText.includes('Nenhuma faixa foi retornada para "Reggaeton"'));
    const persistedPlaylists = await getPlaylists();
    assert.strictEqual(
      persistedPlaylists.some((p) => p.name === 'Reggaeton'),
      false,
      'Não deve criar playlist fantasma vazia no SQLite quando 0 faixas são extraídas'
    );
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Background import: minimizing modal during Phase 2 unmounts WebView, keeps job running, shows Library banner, handles deep link and completes in background', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const externalSource = {
    id: 'example-music',
    name: 'Example Music',
    loginUrl: 'https://auth.example-music.com/login',
    readyUrlPrefixes: ['https://open.example-music.com/'],
  };
  const importAuthHosts = ['auth.example-music.com', 'open.example-music.com'];

  const hostMessagesSent = [];
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(
        /window\.__SONARY_IMPORT_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/
      );
      if (match) {
        hostMessagesSent.push(JSON.parse(match[1]));
      }
    },
  };

  let releaseTrack2;
  let track2Started;
  const track2StartedPromise = new Promise((resolve) => {
    track2Started = resolve;
  });

  registerMediaProvider({
    ...prevProvider,
    id: 'bg-minimize-provider',
    async getExternalImportSources() {
      return [externalSource];
    },
    async getExternalImportScript(sourceId) {
      return { sourceId, scriptCode: 'window.__ok = true;' };
    },
    async searchTracks(query) {
      if (query.includes('Track One')) {
        return [makeTrack({ id: 'bg_trk_1', title: 'Track One', artist: 'Band A', duration: 200 })];
      }
      if (query.includes('Track Two')) {
        track2Started();
        await new Promise((resolve) => {
          releaseTrack2 = resolve;
        });
        return [makeTrack({ id: 'bg_trk_2', title: 'Track Two', artist: 'Band B', duration: 210 })];
      }
      return [];
    },
  });

  try {
    let isModalOpen = true;
    let tree;
    const renderModal = (visible) =>
      React.createElement(ExternalImportModal, {
        visible,
        sources: [externalSource],
        importAuthHosts,
        hasMediaProvider: true,
        isOffline: false,
        onClose: () => {
          isModalOpen = false;
        },
        onPlaylistsUpdated: () => {},
        matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
      });

    await actAsync(async () => {
      tree = renderer.create(renderModal(true));
    });

    const webView = tree.root.findByProps({ testID: 'external-import-webview' });
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'import_ready', sourceId: 'example-music' }) },
      });
    });

    const listReq = hostMessagesSent.find((m) => m.type === 'list_playlists');
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_playlists_result',
            requestId: listReq.requestId,
            playlists: [{ id: 'pl_bg', name: 'Anos 2000', trackCount: 2 }],
          }),
        },
      });
    });

    await actAsync(async () => {
      tree.root.findByProps({ testID: 'external-import-playlist-pl_bg' }).props.onPress();
    });

    let startPromise;
    await actAsync(async () => {
      startPromise = tree.root.findByProps({ testID: 'external-import-start-btn' }).props.onPress();
    });

    const fetchReq = hostMessagesSent.find(
      (m) => m.type === 'fetch_playlist_tracks' && m.playlistId === 'pl_bg'
    );
    await actAsync(async () => {
      webView.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'import_tracks_result',
            requestId: fetchReq.requestId,
            playlistId: 'pl_bg',
            tracks: [
              { title: 'Track One', artist: 'Band A', durationSec: 200 },
              { title: 'Track Two', artist: 'Band B', durationSec: 210 },
            ],
          }),
        },
      });
    });

    await track2StartedPromise;

    // Na Fase 2, a WebView anônima já deve estar desmontada e o botão de minimizar deve estar visível
    assert.strictEqual(
      tree.root.findAllByProps({ testID: 'external-import-webview' }).length,
      0,
      'WebView anônima deve ser desmontada ao iniciar a Fase 2'
    );
    const minimizeBtn = tree.root.findByProps({ testID: 'external-import-minimize-btn' });
    assert.ok(minimizeBtn);

    // Minimiza o modal (visible -> false)
    await actAsync(async () => {
      minimizeBtn.props.onPress();
      tree.update(renderModal(false));
    });
    assert.strictEqual(isModalOpen, false);

    // Job global continua rodando em background
    const runningSnap = getExternalImportJobSnapshot();
    assert.strictEqual(runningSnap.status, 'running');
    assert.strictEqual(runningSnap.playlists[0].resolvedIndices.length, 1);

    // Verifica que App.tsx exibe o banner na Biblioteca e responde ao deep link import-status
    let appTree;
    await actAsync(async () => {
      appTree = renderer.create(React.createElement(App));
    });
    await actAsync(async () => {
      findButtonByText(appTree.root, 'Playlists').props.onPress();
    });
    const banner = appTree.root.findByProps({ testID: 'library-external-import-banner' });
    const bannerText = getAllText(banner);
    assert.ok(bannerText.includes('Sincronizando Anos 2000'));
    assert.ok(bannerText.includes('1 de 2'));

    // Conclui faixa 2 em background
    await actAsync(async () => {
      releaseTrack2();
      await startPromise;
      await waitForExternalImportJobIdle();
    });

    const doneSnap = getExternalImportJobSnapshot();
    assert.strictEqual(doneSnap.status, 'completed');
    assert.strictEqual(doneSnap.playlistsImported, 1);
    assert.strictEqual(doneSnap.tracksImported, 2);

    const allPl = await getPlaylists();
    const bgPl = allPl.find((p) => p.name === 'Anos 2000');
    assert.ok(bgPl);
    const bgDetail = await getPlaylistById(bgPl.id);
    assert.strictEqual(bgDetail.tracks.length, 2);

    // Deep link com.sonarypro.app://import-status abre direto no resumo
    await actAsync(async () => {
      Linking.__emitUrl('com.sonarypro.app://import-status');
    });
    const summaryEl = appTree.root.findByProps({ testID: 'external-import-summary' });
    assert.ok(getAllText(summaryEl).includes('Importação concluída'));

    await actAsync(async () => {
      appTree.root.findByProps({ testID: 'external-import-finish-btn' }).props.onPress();
    });
    assert.strictEqual(getExternalImportJobSnapshot(), null);
    assert.strictEqual(await getAppSetting(EXTERNAL_IMPORT_JOB_KEY), null, 'a linha do job é apagada, sem valor vazio para trás');

    await actAsync(async () => {
      appTree.unmount();
    });
  } finally {
    releaseTrack2?.();
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Background import: process death + hydrateExternalImportJob resumes from exact remaining track without re-login or duplicating saved tracks, and persists zero credentials', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const searchedQueries = [];
  let releaseTrack2;
  let track2Started;
  const track2StartedPromise = new Promise((resolve) => {
    track2Started = resolve;
  });

  registerMediaProvider({
    ...prevProvider,
    id: 'resume-provider',
    async searchTracks(query) {
      searchedQueries.push(query);
      if (query.includes('Alpha Song')) {
        return [makeTrack({ id: 'res_1', title: 'Alpha Song', artist: 'Artist 1', duration: 180 })];
      }
      if (query.includes('Beta Song')) {
        if (!releaseTrack2) {
          track2Started();
          await new Promise((resolve) => {
            releaseTrack2 = resolve;
          });
        }
        return [makeTrack({ id: 'res_2', title: 'Beta Song', artist: 'Artist 2', duration: 190 })];
      }
      if (query.includes('Gamma Song')) {
        return [makeTrack({ id: 'res_3', title: 'Gamma Song', artist: 'Artist 3', duration: 200 })];
      }
      return [];
    },
  });

  try {
    // Inicia job com 3 músicas; pausa após a 1ª entrar em checkpoint simulando morte do processo
    await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [
          {
            externalId: 'pl_resume',
            name: 'Viagem Longa',
            likedSongsMode: 'favorites',
            tracks: [
              { title: 'Alpha Song', artist: 'Artist 1', durationSec: 180 },
              { title: 'Beta Song', artist: 'Artist 2', durationSec: 190 },
              { title: 'Gamma Song', artist: 'Artist 3', durationSec: 200 },
            ],
          },
        ],
      },
      {
        hasMediaProvider: true,
        isOffline: false,
        matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
      }
    );

    await track2StartedPromise;
    // Força persistência do checkpoint atual simulando parada após faixa 1 concluída
    const midSnap = getExternalImportJobSnapshot();
    assert.strictEqual(midSnap.playlists[0].resolvedIndices.length, 1);
    const { setAppSetting } = require('../services/database');
    await setAppSetting(EXTERNAL_IMPORT_JOB_KEY, JSON.stringify(midSnap));

    // Verifica privacidade: zero credenciais/tokens/cookies salvos em app_settings
    const rawPersisted = await getAppSetting(EXTERNAL_IMPORT_JOB_KEY);
    assert.ok(rawPersisted && rawPersisted.includes('Viagem Longa'));
    assert.strictEqual(
      /cookie|authorization|bearer|access_token|refresh_token|password/i.test(rawPersisted),
      false,
      'Checkpoint em app_settings nunca pode persistir credenciais ou cookies'
    );

    // Simula morte total do processo (limpa RAM mantendo SQLite)
    resetExternalImportMemoryOnlyForTests();
    releaseTrack2?.();
    assert.strictEqual(getExternalImportJobSnapshot(), null);

    searchedQueries.length = 0;

    // Próxima abertura do app: hydrateExternalImportJob retoma apenas faixas 2 e 3 (sem relogar)
    await hydrateExternalImportJob({
      isOffline: false,
      hasMediaProvider: true,
      matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
    });
    const finalSnap = await waitForExternalImportJobIdle();

    assert.strictEqual(finalSnap.status, 'completed');
    assert.strictEqual(finalSnap.playlistsImported, 1);
    assert.strictEqual(finalSnap.tracksImported, 3);
    assert.strictEqual(
      searchedQueries.some((q) => q.includes('Alpha Song')),
      false,
      'Não deve reprocessar faixa já resolvida antes da queda'
    );
    assert.ok(searchedQueries.some((q) => q.includes('Beta Song')));
    assert.ok(searchedQueries.some((q) => q.includes('Gamma Song')));

    const allPl = await getPlaylists();
    const resumedPl = allPl.filter((p) => p.name === 'Viagem Longa');
    assert.strictEqual(resumedPl.length, 1, 'Não deve duplicar a playlist no SQLite após restart');
    const detail = await getPlaylistById(resumedPl[0].id);
    assert.strictEqual(detail.tracks.length, 3, 'Deve conter exatamente as 3 faixas sem duplicatas');
  } finally {
    releaseTrack2?.();
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Background import: pauses to paused_offline when offline and resumes automatically when online, plus lazy playlist creation on low_confidence alternative', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  registerMediaProvider({
    ...prevProvider,
    id: 'offline-lazy-provider',
    async searchTracks(query) {
      if (query.includes('Rare Song')) {
        return [
          makeTrack({ id: 'rare_live', title: 'Rare Song (Live)', artist: 'Duo', duration: 201 }),
        ];
      }
      return [];
    },
  });

  try {
    // 1. Inicia enquanto offline -> fica em paused_offline sem criar playlist no SQLite
    await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [
          {
            externalId: 'pl_rare',
            name: 'Raridades',
            likedSongsMode: 'favorites',
            tracks: [{ title: 'Rare Song', artist: 'Duo', durationSec: 200 }],
          },
        ],
      },
      {
        isOffline: true,
        hasMediaProvider: true,
        matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
      }
    );

    assert.strictEqual(getExternalImportJobSnapshot().status, 'paused_offline');

    // 2. Volta online -> hydrateExternalImportJob retoma e conclui com 1 low_confidence e 0 playlists fantasmas no SQLite
    await hydrateExternalImportJob({
      isOffline: false,
      hasMediaProvider: true,
      matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
    });
    const doneSnap = await waitForExternalImportJobIdle();
    assert.strictEqual(doneSnap.status, 'completed');
    assert.strictEqual(doneSnap.playlistsImported, 0);
    assert.strictEqual(doneSnap.lowConfidenceItems.length, 1);

    let allPl = await getPlaylists();
    assert.strictEqual(
      allPl.some((p) => p.name === 'Raridades'),
      false,
      'Não deve criar playlist vazia no SQLite quando nenhuma faixa deu match automático'
    );

    // 3. Usuário confirma alternativa -> cria playlist sob demanda no SQLite com a faixa escolhida
    const revItem = doneSnap.lowConfidenceItems[0];
    const resolved = await resolveExternalImportAlternative(revItem.key, revItem.alternatives[0]);
    assert.strictEqual(resolved.ok, true);

    allPl = await getPlaylists();
    const createdPl = allPl.find((p) => p.name === 'Raridades');
    assert.ok(createdPl, 'Playlist deve ser criada sob demanda ao confirmar alternativa');
    const detail = await getPlaylistById(createdPl.id);
    assert.strictEqual(detail.tracks.length, 1);
    assert.strictEqual(detail.tracks[0].trackId, 'rare_live');

    const afterSnap = getExternalImportJobSnapshot();
    assert.strictEqual(afterSnap.playlistsImported, 1);
    assert.strictEqual(afterSnap.tracksImported, 1);
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Background import: Android native bridge calls startOrUpdate/finish/stop and native cancel event aborts job preserving saved tracks', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const nativeCalls = [];
  NativeModules.SonaryPlaylistImportService = {
    startOrUpdate: async (title, subtitle, current, total, indeterminate) => {
      nativeCalls.push({ method: 'startOrUpdate', title, subtitle, current, total, indeterminate });
    },
    finish: async (title, subtitle, showDoneNotification) => {
      nativeCalls.push({ method: 'finish', title, subtitle, showDoneNotification });
    },
    stop: async () => {
      nativeCalls.push({ method: 'stop' });
    },
  };

  let releaseSecond;
  let secondStarted;
  const secondStartedPromise = new Promise((resolve) => {
    secondStarted = resolve;
  });

  registerMediaProvider({
    ...prevProvider,
    id: 'native-bridge-provider',
    async searchTracks(query) {
      if (query.includes('Instant Hit')) {
        return [makeTrack({ id: 'nat_1', title: 'Instant Hit', artist: 'Solo', duration: 190 })];
      }
      if (query.includes('Pending Hit')) {
        secondStarted();
        await new Promise((resolve) => {
          releaseSecond = resolve;
        });
        return [makeTrack({ id: 'nat_2', title: 'Pending Hit', artist: 'Solo', duration: 200 })];
      }
      return [];
    },
  });

  try {
    // 1. Fluxo completo em background chama startOrUpdate e finish(showDoneNotification=true)
    AppState.currentState = 'background';
    const job1 = await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [
          {
            externalId: 'pl_ok',
            name: 'Sucessos',
            likedSongsMode: 'favorites',
            tracks: [
              { title: 'Instant Hit', artist: 'Solo', durationSec: 190 },
              { title: 'Vanished One', artist: 'Ghost', durationSec: 180 },
              { title: 'Vanished Two', artist: 'Ghost', durationSec: 180 },
            ],
          },
        ],
      },
      {
        isOffline: false,
        hasMediaProvider: true,
        matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
      }
    );
    await job1.completion;

    assert.ok(nativeCalls.some((c) => c.method === 'startOrUpdate'));
    const finishCall = nativeCalls.find((c) => c.method === 'finish');
    assert.ok(finishCall, 'Deve chamar finish ao concluir');
    assert.strictEqual(finishCall.showDoneNotification, true);
    assert.strictEqual(finishCall.subtitle, '1 playlist • 1 música • 2 não encontradas');

    await dismissExternalImportJob();
    nativeCalls.length = 0;

    // 2. Evento nativo 'cancel' da notificação aborta o job, chama stop() e preserva a 1ª faixa salva
    AppState.currentState = 'active';
    const job2 = await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [
          {
            externalId: 'pl_cancel_nat',
            name: 'Mix Notificação',
            likedSongsMode: 'favorites',
            tracks: [
              { title: 'Instant Hit', artist: 'Solo', durationSec: 190 },
              { title: 'Pending Hit', artist: 'Solo', durationSec: 200 },
            ],
          },
        ],
      },
      {
        isOffline: false,
        hasMediaProvider: true,
        matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
      }
    );

    await secondStartedPromise;
    NativeEventEmitter.__emit(PLAYLIST_IMPORT_EVENT_NAME, { type: 'cancel' });
    releaseSecond?.();
    const cancelledSnap = await job2.completion;

    assert.strictEqual(cancelledSnap.status, 'cancelled');
    assert.ok(nativeCalls.some((c) => c.method === 'stop'), 'Deve chamar stop() ao cancelar');
    const allPl = await getPlaylists();
    const mixPl = allPl.find((p) => p.name === 'Mix Notificação');
    assert.ok(mixPl, 'Faixa salva antes do cancelamento nativo deve ser preservada');
    const mixDetail = await getPlaylistById(mixPl.id);
    assert.strictEqual(mixDetail.tracks.length, 1);
    assert.strictEqual(mixDetail.tracks[0].trackId, 'nat_1');

    // 3. Patch CNG do plugin withPlaylistImportFGS é idempotente
    const manifestIn = '<manifest><application></application></manifest>';
    const manifestOnce = patchAndroidManifestString(manifestIn);
    assert.ok(manifestOnce.includes('SonaryPlaylistImportService'));
    assert.ok(manifestOnce.includes('android:foregroundServiceType="dataSync"'));
    assert.ok(manifestOnce.includes('SonaryPlaylistImportCancelReceiver'));
    assert.strictEqual(patchAndroidManifestString(manifestOnce), manifestOnce);

    const mainAppIn = 'package com.sonarypro.app\nclass MainApplication { val p = PackageList(this).packages.apply {\n}\n}';
    const mainAppOnce = patchMainApplicationString(mainAppIn);
    assert.ok(mainAppOnce.includes('import com.sonarypro.app.playlistimport.SonaryPlaylistImportPackage'));
    assert.ok(mainAppOnce.includes('add(SonaryPlaylistImportPackage())'));
    assert.strictEqual(patchMainApplicationString(mainAppOnce), mainAppOnce);
  } finally {
    AppState.currentState = 'active';
    releaseSecond?.();
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Background import: automatic periodic checkpoint (every 3 tracks), runtime offline pause/resume via network monitor, concurrency=2 dedupe, and cross-job isolation', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const { setAppSetting } = require('../services/database');
  const { LibrarySection } = require('../components/LibrarySection');

  // 1. Checkpoint automático a cada 3 faixas sem setAppSetting manual
  let releaseTrack4;
  let track4Started;
  const track4StartedPromise = new Promise((resolve) => {
    track4Started = resolve;
  });
  const queriedTitles = [];

  registerMediaProvider({
    ...prevProvider,
    id: 'audit-checkpoint-provider',
    async searchTracks(query) {
      queriedTitles.push(query);
      if (query.includes('Auto 4')) {
        if (!releaseTrack4) {
          track4Started();
          await new Promise((resolve) => {
            releaseTrack4 = resolve;
          });
        }
        return [makeTrack({ id: 'cp_4', title: 'Auto 4', artist: 'Band', duration: 200 })];
      }
      const m = query.match(/Auto (\d+)/);
      if (m) {
        return [makeTrack({ id: `cp_${m[1]}`, title: `Auto ${m[1]}`, artist: 'Band', duration: 200 })];
      }
      return [];
    },
  });

  try {
    await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [
          {
            externalId: 'pl_auto_cp',
            name: 'Auto Checkpoint',
            likedSongsMode: 'favorites',
            tracks: [
              { title: 'Auto 1', artist: 'Band', durationSec: 200 },
              { title: 'Auto 2', artist: 'Band', durationSec: 200 },
              { title: 'Auto 3', artist: 'Band', durationSec: 200 },
              { title: 'Auto 4', artist: 'Band', durationSec: 200 },
            ],
          },
        ],
      },
      {
        hasMediaProvider: true,
        isOffline: false,
        matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
      }
    );

    await track4StartedPromise;
    // Sem chamar setAppSetting manualmente: o checkpoint automático da 3ª faixa já deve estar no SQLite
    const rawAutoCp = await getAppSetting(EXTERNAL_IMPORT_JOB_KEY);
    assert.ok(rawAutoCp, 'Checkpoint automático deve ter sido gravado após a 3ª faixa');
    const parsedAutoCp = JSON.parse(rawAutoCp);
    assert.deepStrictEqual(parsedAutoCp.playlists[0].resolvedIndices, [0, 1, 2]);

    // Simula morte do processo e retoma apenas a 4ª faixa
    resetExternalImportMemoryOnlyForTests();
    releaseTrack4?.();
    queriedTitles.length = 0;

    await hydrateExternalImportJob({
      isOffline: false,
      hasMediaProvider: true,
      matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
    });
    const cpDone = await waitForExternalImportJobIdle();
    assert.strictEqual(cpDone.status, 'completed');
    assert.strictEqual(cpDone.tracksImported, 4);
    assert.strictEqual(queriedTitles.some((q) => /Auto [123]/.test(q)), false);
    assert.ok(queriedTitles.some((q) => q.includes('Auto 4')));
    await dismissExternalImportJob();

    // 2. Queda de rede durante execução ativa via subscribeNetworkStatus -> pausa sem marcar not_found -> retoma sozinho ao voltar online
    await startNetworkMonitor();
    netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true });

    let failedSecondOnce = false;
    registerMediaProvider({
      ...prevProvider,
      id: 'audit-runtime-offline-provider',
      async searchTracks(query) {
        if (query.includes('Net Track 1')) {
          return [makeTrack({ id: 'net_1', title: 'Net Track 1', artist: 'Net', duration: 200 })];
        }
        if (query.includes('Net Track 2')) {
          if (!failedSecondOnce) {
            failedSecondOnce = true;
            netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false });
            reportNetworkSample({ durationMs: 80, networkError: true });
            throw new Error('Network request failed');
          }
          return [makeTrack({ id: 'net_2', title: 'Net Track 2', artist: 'Net', duration: 200 })];
        }
        return [];
      },
    });

    const netJob = await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [
          {
            externalId: 'pl_net_drop',
            name: 'Conexão Instável',
            likedSongsMode: 'favorites',
            tracks: [
              { title: 'Net Track 1', artist: 'Net', durationSec: 200 },
              { title: 'Net Track 2', artist: 'Net', durationSec: 200 },
            ],
          },
        ],
      },
      {
        hasMediaProvider: true,
        isOffline: false,
        matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
      }
    );

    const pausedSnap = await netJob.completion;
    assert.strictEqual(pausedSnap.status, 'paused_offline');
    assert.strictEqual(pausedSnap.notFoundItems.length, 0, 'Erro de rede offline não deve marcar faixa como not_found');
    assert.deepStrictEqual(pausedSnap.playlists[0].resolvedIndices, [0]);

    // Reconecta via NetInfo (sem chamar hydrateExternalImportJob manualmente) -> retoma automaticamente
    netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true });
    await new Promise((r) => setTimeout(r, 25));
    const resumedNetSnap = await waitForExternalImportJobIdle();
    assert.strictEqual(resumedNetSnap.status, 'completed');
    assert.strictEqual(resumedNetSnap.tracksImported, 2);
    assert.strictEqual(resumedNetSnap.notFoundItems.length, 0);
    await dismissExternalImportJob();

    // 3. Concorrência >= 2 com duas primeiras faixas simultâneas (mesmo trackId) + alternativa duplicada não infla contador
    registerMediaProvider({
      ...prevProvider,
      id: 'audit-concurrency-provider',
      async searchTracks(query) {
        await new Promise((r) => setTimeout(r, 5));
        if (query.includes('Twin A') || query.includes('Twin B')) {
          return [makeTrack({ id: 'shared_trk_1', title: query.includes('Twin A') ? 'Twin A' : 'Twin B', artist: 'Sync', duration: 200 })];
        }
        if (query.includes('Dup Alt Song')) {
          return [makeTrack({ id: 'shared_trk_1', title: 'Dup Alt Song (Live)', artist: 'Sync', duration: 201 })];
        }
        return [];
      },
    });

    const concJob = await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [
          {
            externalId: 'pl_conc',
            name: 'Concorrente',
            likedSongsMode: 'favorites',
            tracks: [
              { title: 'Twin A', artist: 'Sync', durationSec: 200 },
              { title: 'Twin B', artist: 'Sync', durationSec: 200 },
              { title: 'Dup Alt Song', artist: 'Sync', durationSec: 200 },
            ],
          },
        ],
      },
      {
        hasMediaProvider: true,
        isOffline: false,
        matchOptionsOverride: { concurrency: 2, requestDelayMs: 0, retryBackoffMs: 0 },
      }
    );
    const concDone = await concJob.completion;
    assert.strictEqual(concDone.status, 'completed');
    assert.strictEqual(concDone.playlistsImported, 1, 'Concorrência 2 não pode inflar playlistsImported');
    assert.strictEqual(concDone.tracksImported, 1, 'TrackId igual sob concurrency=2 deve ser deduplicado');
    const concPls = (await getPlaylists()).filter((p) => p.name === 'Concorrente');
    assert.strictEqual(concPls.length, 1, 'Não pode criar playlists duplicadas sob concurrency=2');

    // Confirmar alternativa cujo trackId já foi salvo na playlist não deve inflar tracksImported
    assert.strictEqual(concDone.lowConfidenceItems.length, 1);
    const dupAltRes = await resolveExternalImportAlternative(
      concDone.lowConfidenceItems[0].key,
      concDone.lowConfidenceItems[0].alternatives[0]
    );
    assert.strictEqual(dupAltRes.ok, true);
    assert.strictEqual(getExternalImportJobSnapshot().tracksImported, 1);
    await dismissExternalImportJob();

    // 4. Cold start via Linking.getInitialURL('com.sonarypro.app://import-status') abre direto no resumo
    const persistedCompletedJob = {
      jobId: 'impjob_cold_start_1',
      sourceId: 'example-music',
      sourceName: 'Example Music',
      status: 'completed',
      playlists: [
        {
          externalId: 'pl_cold',
          name: 'Cold Start Mix',
          description: null,
          coverUrl: null,
          isLikedSongs: false,
          likedSongsMode: 'favorites',
          targetPlaylistId: 'pl_local_cold',
          targetPlaylistName: 'Cold Start Mix',
          tracks: [{ title: 'Cold Song', artist: 'Frost', durationSec: 180 }],
          resolvedIndices: [0],
          matchedTrackIds: ['cold_1'],
          matchedCount: 1,
          status: 'done',
        },
      ],
      activePlaylistIndex: 0,
      currentTrackTitle: 'Cold Song',
      playlistsImported: 1,
      tracksImported: 1,
      lowConfidenceItems: [],
      notFoundItems: [],
      warnings: [],
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
    };
    resetExternalImportMemoryOnlyForTests();
    await setAppSetting(EXTERNAL_IMPORT_JOB_KEY, JSON.stringify(persistedCompletedJob));
    Linking.__setInitialUrl('com.sonarypro.app://import-status');

    let coldAppTree;
    try {
      await actAsync(async () => {
        coldAppTree = renderer.create(React.createElement(App));
      });
      const coldSummary = coldAppTree.root.findByProps({ testID: 'external-import-summary' });
      assert.ok(getAllText(coldSummary).includes('Importação concluída'));
      assert.ok(getAllText(coldSummary).includes('1 playlist • 1 música importada'));
    } finally {
      if (coldAppTree) {
        await actAsync(async () => {
          coldAppTree.unmount();
        });
      }
      Linking.__setInitialUrl(null);
    }

    // 5. Banner da LibrarySection: botão X dispensa sem ser filho do TouchableOpacity principal e sem abrir status
    let openedStatusCount = 0;
    let dismissedBannerCount = 0;
    let libTree;
    await actAsync(async () => {
      libTree = renderer.create(
        React.createElement(LibrarySection, {
          playlists: [],
          isLoading: false,
          showQuickCreate: false,
          quickCreateName: '',
          onChangeQuickCreateName: () => {},
          onToggleQuickCreate: () => {},
          onSubmitQuickCreate: () => {},
          onSelectPlaylist: () => {},
          externalImportJob: persistedCompletedJob,
          onOpenExternalImportStatus: () => {
            openedStatusCount += 1;
          },
          onDismissExternalImportBanner: () => {
            dismissedBannerCount += 1;
          },
        })
      );
    });
    const mainBannerPress = libTree.root.findByProps({ testID: 'library-external-import-banner-press' });
    assert.strictEqual(
      mainBannerPress.findAllByProps({ testID: 'library-external-import-banner-dismiss' }).length,
      0,
      'Botão X não pode estar aninhado dentro do TouchableOpacity principal do banner'
    );
    await actAsync(async () => {
      libTree.root.findByProps({ testID: 'library-external-import-banner-dismiss' }).props.onPress();
    });
    assert.strictEqual(dismissedBannerCount, 1);
    assert.strictEqual(openedStatusCount, 0);
    assert.ok(getAllText(mainBannerPress).includes('1 playlist importada'));

    // 6. Com faixas não encontradas, o banner informa a quantidade em vez de só "importada"
    await actAsync(async () => {
      libTree.update(
        React.createElement(LibrarySection, {
          ...libTree.root.findByType(LibrarySection).props,
          externalImportJob: {
            ...persistedCompletedJob,
            notFoundItems: [
              {
                key: 'pl_cold:nf:0:1:Lost',
                playlistExternalId: 'pl_cold',
                targetPlaylistId: 'pl_local_cold',
                targetPlaylistName: 'Cold Start Mix',
                source: { title: 'Lost', artist: 'Frost', durationSec: 180 },
                status: 'not_found',
                alternatives: [],
              },
            ],
          },
        })
      );
    });
    const missingBanner = libTree.root.findByProps({ testID: 'library-external-import-banner-press' });
    assert.ok(getAllText(missingBanner).includes('1 não encontrada • Toque para ver'));
  } finally {
    releaseTrack4?.();
    netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true });
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Resumo: Buscar em faixa não encontrada pesquisa, adiciona na playlist de destino e atualiza as contagens', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const queries = [];
  let failSearch = false;
  registerMediaProvider({
    ...prevProvider,
    id: 'manual-search-provider',
    async searchTracks(query) {
      queries.push(query);
      if (failSearch) throw new Error('sem resposta');
      if (query === 'Perdida') {
        return [makeTrack({ id: 'manual_1', title: 'Perdida (Oficial)', artist: 'Banda', duration: 200 })];
      }
      return [];
    },
  });
  let tree;
  try {
    const job = await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [
          {
            externalId: 'pl_manual',
            name: 'Busca Manual',
            likedSongsMode: 'favorites',
            tracks: [{ title: 'Faixa Perdida', artist: 'Banda', durationSec: 200 }],
          },
        ],
      },
      {
        isOffline: false,
        hasMediaProvider: true,
        matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 },
      }
    );
    const done = await job.completion;
    assert.strictEqual(done.notFoundItems.length, 1);
    assert.strictEqual(done.playlistsImported, 0);

    const modalProps = {
      visible: true,
      sources: [],
      importAuthHosts: [],
      hasMediaProvider: true,
      onClose: () => {},
      onPlaylistsUpdated: () => {},
    };
    await actAsync(async () => {
      tree = renderer.create(React.createElement(ExternalImportModal, modalProps));
    });
    const summaryText = () =>
      getAllText(tree.root.findByProps({ testID: 'external-import-summary' }));
    const input = () => tree.root.findByProps({ testID: 'manual-track-search-input' });

    // Abre já pesquisando por título + artista; sem resultado, orienta o usuário
    queries.length = 0;
    await actAsync(async () => {
      tree.root.findByProps({ testID: 'external-import-search-0' }).props.onPress();
    });
    assert.deepStrictEqual(queries, ['Faixa Perdida Banda']);
    assert.ok(summaryText().includes('Nenhum resultado.'));

    // Falha de busca é informada, sem travar a tela
    failSearch = true;
    await actAsync(async () => {
      tree.root.findByProps({ testID: 'manual-track-search-submit' }).props.onPress();
    });
    assert.ok(summaryText().includes('Não foi possível buscar agora.'));
    failSearch = false;

    // Offline não pesquisa; ao reconectar refaz a busca do texto digitado
    await actAsync(async () => {
      input().props.onChangeText('Perdida');
    });
    queries.length = 0;
    await actAsync(async () => {
      tree.update(React.createElement(ExternalImportModal, { ...modalProps, isOffline: true }));
    });
    assert.deepStrictEqual(queries, []);
    assert.ok(summaryText().includes('Conecte-se à internet'));
    await actAsync(async () => {
      tree.update(React.createElement(ExternalImportModal, modalProps));
    });
    assert.deepStrictEqual(queries, ['Perdida']);

    // Falha ao adicionar aparece na própria linha (o toast fica atrás do Modal)
    const persisted = await getAppSetting(EXTERNAL_IMPORT_JOB_KEY);
    await actAsync(async () => {
      tree.update(
        React.createElement(ExternalImportModal, { ...modalProps, jobState: JSON.parse(persisted) })
      );
    });
    resetExternalImportMemoryOnlyForTests();
    await actAsync(async () => {
      await tree.root.findByProps({ testID: 'external-import-found-0-manual_1' }).props.onPress();
    });
    assert.ok(summaryText().includes('Não foi possível adicionar.'));
    await actAsync(async () => {
      await hydrateExternalImportJob({ isOffline: false, hasMediaProvider: true });
      tree.update(
        React.createElement(ExternalImportModal, {
          ...modalProps,
          jobState: getExternalImportJobSnapshot(),
        })
      );
    });

    // Escolher cria a playlist sob demanda, grava a faixa e zera a pendência
    await actAsync(async () => {
      await tree.root.findByProps({ testID: 'external-import-found-0-manual_1' }).props.onPress();
    });
    await actAsync(async () => {
      tree.update(
        React.createElement(ExternalImportModal, {
          ...modalProps,
          jobState: getExternalImportJobSnapshot(),
        })
      );
    });
    const created = (await getPlaylists()).find((p) => p.name === 'Busca Manual');
    assert.ok(created, 'Playlist deve ser criada ao adicionar a primeira faixa');
    const detail = await getPlaylistById(created.id);
    assert.deepStrictEqual(detail.tracks.map((t) => t.trackId), ['manual_1']);
    assert.ok(summaryText().includes('Importação concluída'));
    assert.ok(summaryText().includes('1 playlist • 1 música importada'));
    assert.ok(summaryText().includes('Adicionada'));
    assert.strictEqual(tree.root.findAllByProps({ testID: 'manual-track-search' }).length, 0);
    assert.strictEqual(tree.root.findAllByProps({ testID: 'external-import-search-0' }).length, 0);

    // A escolha sobrevive ao app ser fechado e reaberto
    resetExternalImportMemoryOnlyForTests();
    const reopened = await hydrateExternalImportJob({ isOffline: false, hasMediaProvider: true });
    assert.strictEqual(reopened.notFoundItems[0].resolvedTrackId, 'manual_1');
  } finally {
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Import source icon: comes from the extension, drops invalid payloads without rejecting the source, and falls back to generic icon', async () => {
  const { LibrarySection } = require('../components/LibrarySection');
  const hosts = ['auth.example-music.com', 'open.example-music.com'];
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const build = (iconBase64, id = 'example-music') =>
    validateExternalImportSource(
      {
        id,
        name: 'Example Music',
        loginUrl: 'https://auth.example-music.com/login',
        readyUrlPrefixes: ['https://open.example-music.com/'],
        iconBase64,
      },
      hosts
    );

  assert.strictEqual(build(png).iconBase64, png);
  for (const bad of [
    undefined,
    42,
    'https://evil.example.com/icon.png',
    `data:image/png;base64,${png}`,
    '/9j/4AAQSkZJRgABAQAAAQAB',
    `iVBORw0KGgo${'A'.repeat(33 * 1024)}`,
  ]) {
    const source = build(bad);
    assert.ok(source, 'Ícone inválido não pode derrubar a fonte');
    assert.strictEqual('iconBase64' in source, false);
  }

  const renderMenu = async (sources) => {
    let tree;
    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(LibrarySection, {
          playlists: [],
          onSelectPlaylist: () => {},
          onCreatePlaylist: () => {},
          onImportPlaylist: () => {},
          externalImportSources: sources,
          onImportExternalService: () => {},
        })
      );
    });
    await actAsync(async () => {
      tree.root.findByProps({ testID: 'library-import-playlist-button' }).props.onPress();
    });
    return tree.root.findByProps({ testID: 'library-import-option-service' });
  };
  const iconsIn = (row) => row.findAllByType('Image');

  const row = await renderMenu([build(png)]);
  assert.strictEqual(iconsIn(row)[0].props.source.uri, `data:image/png;base64,${png}`);
  await actAsync(async () => iconsIn(row)[0].props.onError());
  assert.strictEqual(iconsIn(row).length, 0, 'Falha ao decodificar volta ao ícone genérico');

  assert.strictEqual(iconsIn(await renderMenu([build(undefined)])).length, 0);
  assert.strictEqual(iconsIn(await renderMenu([build(png), build(png, 'other')])).length, 0);
});

test('Decoupling invariant: production files contain zero hardcoded third-party streaming platform names', () => {
  const rootFiles = [
    'App.tsx',
    'index.ts',
    'service.js',
    'theme.ts',
    'app.json',
    'package.json',
    'README.md',
    'DESIGN.md',
  ];
  const scanDirs = ['services', 'components', 'plugins', 'scripts'];
  const productionFiles = [...rootFiles];

  for (const dir of scanDirs) {
    const absDir = path.join(PROJECT_ROOT, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isFile() && /\.(?:ts|tsx|js|jsx|json|md)$/i.test(entry.name)) {
        productionFiles.push(path.join(dir, entry.name));
      }
    }
  }

  const forbiddenRegex =
    /\b(?:spotify|deezer|apple\s*music|amazon\s*music|tidal|youtube|ytmusic|soundcloud|pandora|qobuz|napster|innertube|invidious|piped|pathfinder|googlevideo|ytimg)\b|youtu\.be/i;

  for (const relPath of productionFiles) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, relPath), 'utf8');
    assert.strictEqual(
      forbiddenRegex.test(content),
      false,
      `Arquivo de produção "${relPath}" não pode conter referências hardcoded a serviços terceiros`
    );
  }
});
