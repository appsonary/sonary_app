// tests/import_diagnostic_copy.test.js
// Modo Desenvolvedor: copiar o JSON das playlists marcadas na importação externa, sem importar nada.
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { Clipboard } = require('react-native');
const { getPlaylists, initDatabase } = require('../services/database');
const { setDevModeEnabledForTest } = require('../services/devMode');
const { getExternalImportJobSnapshot } = require('../services/externalImportQueue');
const { loadImportReadProgress } = require('../services/importReadProgress');
const { MAX_IMPORT_DIAGNOSTIC_CHARS } = require('../services/importDiagnostics');
const {
  getMediaProvider,
  hasRegisteredMediaProvider,
  registerMediaProvider,
} = require('../services/mediaProvider');
const { ExternalImportModal } = require('../components/ExternalImportModal');
const { actAsync, getAllText, resetAllMocks } = require('./helpers/testUtils');

const SOURCE = {
  id: 'example-music',
  name: 'Example Music',
  loginUrl: 'https://auth.example-music.com/login',
  readyUrlPrefixes: ['https://open.example-music.com/'],
};
const COPY_ID = 'external-import-copy-json-btn';
const START_ID = 'external-import-start-btn';

let prevProvider;
let tree;

test.beforeEach(async () => {
  resetAllMocks();
  await initDatabase();
  prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  registerMediaProvider({
    ...prevProvider,
    id: 'diagnostic-provider',
    async getExternalImportSources() {
      return [SOURCE];
    },
    async getExternalImportScript(sourceId) {
      return { sourceId, scriptCode: 'window.__ok = true;' };
    },
  });
});

test.afterEach(async () => {
  if (tree) await actAsync(async () => tree.unmount());
  tree = null;
  global.__sonaryWebViewMock = undefined;
  if (prevProvider) registerMediaProvider(prevProvider);
});

async function openPlaylistSelect(playlists) {
  const sent = [];
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(
        /window\.__SONARY_IMPORT_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/
      );
      if (match) sent.push(JSON.parse(match[1]));
    },
  };
  const props = {
    visible: true,
    sources: [SOURCE],
    importAuthHosts: ['auth.example-music.com', 'open.example-music.com'],
    hasMediaProvider: true,
    readResumeDelayMs: 0,
    onClose: () => {},
    onPlaylistsUpdated: () => {},
  };
  await actAsync(async () => {
    tree = renderer.create(React.createElement(ExternalImportModal, props));
  });
  const has = (testID) => tree.root.findAllByProps({ testID }).length > 0;
  const byId = (testID) => tree.root.findByProps({ testID });
  const emit = (payload) =>
    actAsync(async () => {
      byId('external-import-webview').props.onMessage({
        nativeEvent: { data: JSON.stringify(payload) },
      });
    });
  const press = (testID) =>
    actAsync(async () => {
      void byId(testID).props.onPress();
    });
  const reads = () => sent.filter((m) => m.type === 'fetch_playlist_tracks');
  await emit({ type: 'import_ready', sourceId: SOURCE.id });
  await emit({
    type: 'import_playlists_result',
    requestId: sent.find((m) => m.type === 'list_playlists').requestId,
    playlists,
  });
  const close = () =>
    actAsync(async () => {
      tree.update(React.createElement(ExternalImportModal, { ...props, visible: false }));
    });
  return { has, byId, emit, press, reads, close };
}

const status = (ui) => getAllText(ui.byId('external-import-copy-json-status'));

test('Botão de copiar JSON não aparece fora do Modo Desenvolvedor', async () => {
  const ui = await openPlaylistSelect([{ id: 'a', name: 'Rocks', trackCount: 1 }]);
  assert.strictEqual(ui.has(COPY_ID), false);
  assert.strictEqual(ui.has(START_ID), true);
});

test('Copia só as playlists marcadas, com as faixas lidas, sem importar nem salvar leitura', async () => {
  setDevModeEnabledForTest(true);
  const ui = await openPlaylistSelect([
    { id: 'a', name: 'Rocks', trackCount: 2 },
    { id: 'b', name: 'Fora', trackCount: 9 },
  ]);
  const before = (await getPlaylists()).length;
  assert.strictEqual(ui.byId(COPY_ID).props.disabled, true, 'Sem seleção não há o que copiar');

  await ui.press('external-import-playlist-a');
  await ui.press(COPY_ID);
  assert.strictEqual(ui.byId(START_ID).props.disabled, true, 'Importar espera a leitura terminar');
  const tracks = [
    { title: 'Iris', artist: 'Banda A', artists: ['Banda A'], album: 'X', durationSec: 289 },
    { title: 'Tek It', artist: 'Banda B', isrc: 'USABC1234567' },
  ];
  await ui.emit({
    type: 'import_tracks_progress',
    requestId: ui.reads()[0].requestId,
    loaded: 1,
    checkpoint: { offset: 0, nextOffset: 1, tracks: tracks.slice(0, 1) },
  });
  await ui.emit({
    type: 'import_tracks_result',
    requestId: ui.reads()[0].requestId,
    playlistId: 'a',
    tracks,
  });

  const json = JSON.parse(await Clipboard.getString());
  assert.strictEqual(json.sourceId, SOURCE.id);
  assert.strictEqual(json.playlists.length, 1);
  assert.strictEqual(json.playlists[0].name, 'Rocks');
  assert.strictEqual(json.playlists[0].trackCount, 2);
  assert.strictEqual(json.playlists[0].readCount, 2);
  assert.deepStrictEqual(json.playlists[0].tracks, tracks);
  assert.match(status(ui), /JSON copiado: 2 músicas de 1 playlist/);

  assert.strictEqual(ui.reads().length, 1);
  assert.strictEqual((await getPlaylists()).length, before);
  assert.ok(!getExternalImportJobSnapshot());
  assert.strictEqual(await loadImportReadProgress(), null);
  assert.strictEqual(ui.byId(START_ID).props.disabled, false);
});

test('Retoma da última página lida e, no limite do serviço, copia o que leu e avisa', async () => {
  setDevModeEnabledForTest(true);
  const ui = await openPlaylistSelect(
    ['a', 'b', 'c'].map((id) => ({ id, name: `Lista ${id}`, trackCount: 2 }))
  );
  for (const id of ['a', 'b', 'c']) await ui.press(`external-import-playlist-${id}`);
  await ui.press(COPY_ID);
  await ui.emit({
    type: 'import_tracks_progress',
    requestId: ui.reads()[0].requestId,
    loaded: 1,
    checkpoint: { offset: 0, nextOffset: 1, tracks: [{ title: 'Um', artist: 'A' }] },
  });
  await ui.emit({
    type: 'import_error',
    requestId: ui.reads()[0].requestId,
    message: 'Falha de rede',
  });
  assert.strictEqual(ui.reads()[1].resumeOffset, 1);
  await ui.emit({
    type: 'import_tracks_result',
    requestId: ui.reads()[1].requestId,
    playlistId: 'a',
    resumedFrom: 1,
    tracks: [{ title: 'Dois', artist: 'A' }],
  });
  await ui.emit({
    type: 'import_error',
    requestId: ui.reads()[2].requestId,
    code: 'RATE_LIMITED',
    message: 'Limite atingido',
  });

  assert.strictEqual(ui.reads().length, 3, 'Não pede a terceira playlist após o limite');
  const json = JSON.parse(await Clipboard.getString());
  assert.deepStrictEqual(json.playlists[0].tracks.map((t) => t.title), ['Um', 'Dois']);
  assert.strictEqual(json.playlists[1].error, 'Limite atingido');
  assert.match(status(ui), /incompleto: 2 músicas, 1 de 3 playlists/);
});

test('Não copia quando o JSON passa do teto nem quando a tela fecha no meio', async () => {
  setDevModeEnabledForTest(true);
  const ui = await openPlaylistSelect([{ id: 'a', name: 'Enorme', trackCount: 4000 }]);
  await ui.press('external-import-playlist-a');
  await ui.press(COPY_ID);
  const title = 'x'.repeat(200);
  await ui.emit({
    type: 'import_tracks_result',
    requestId: ui.reads()[0].requestId,
    playlistId: 'a',
    tracks: Array.from({ length: Math.ceil(MAX_IMPORT_DIAGNOSTIC_CHARS / 200) }, () => ({
      title,
      artist: 'A',
    })),
  });
  assert.strictEqual(await Clipboard.getString(), '');
  assert.match(status(ui), /Marque menos playlists/);

  await ui.press(COPY_ID);
  await ui.close();
  assert.strictEqual(await Clipboard.getString(), '');
});
