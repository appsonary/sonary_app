// tests/playback_interruption.test.js
// Queda de rede no meio de uma música online: fila e posição precisam sobreviver à recuperação.
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const AppModule = require('../App');
const App = AppModule.default;
const api = require('../services/api');
const player = require('../services/player');
const {
  downloadTrackFile,
  PLAYBACK_FALLBACK_CACHE_DIRECTORY,
  syncAndCleanStorage,
} = require('../services/storage');
const fileSystemMock = require('./mocks/fileSystemMock');
const netInfoMock = require('./mocks/netInfoMock');
const { initDatabase, getDownloadedTracks, getPlaybackHistory } = require('../services/database');
const {
  actAsync,
  findSearchActionButton,
  findInputByPlaceholder,
  getAllText,
  resetAllMocks,
} = require('./helpers/testUtils');
const { mockPlayer, Event, State } = require('./mocks/trackPlayerMock');

const NETWORK_ERROR = 'android-io-network-connection-failed';
const HTTP_ERROR = 'android-io-bad-http-status';
const QUEUE = ['song_a', 'song_b', 'song_c', 'song_d'];
const original = {
  searchTracks: api.searchTracks,
  getAudioStream: api.getAudioStream,
  getTrackRadio: api.getTrackRadio,
  getRelatedTracks: api.getRelatedTracks,
};

const makeTrack = (id) => ({
  id,
  title: `Title ${id}`,
  artist: 'Artist',
  duration: 200,
  formattedDuration: '3:20',
  thumbnailUrl: '',
});

let tree;
let streamCalls;
let networkDown;
let activeIds;

async function until(check, label) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Tempo esgotado: ${label}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}
const ids = () => mockPlayer.queue.map((t) => t.id);
const calls = (method) => mockPlayer.callLog.filter((c) => c.method === method).length;
const activeUrl = () => mockPlayer.getActiveTrack().url;

/** Toca song_a pela busca, com três faixas na sequência, e avança até `positionSec`. */
async function startPlaying(positionSec = 95) {
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });
  const root = tree.root;
  await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('q'));
  await actAsync(async () => findSearchActionButton(root).props.onPress());
  const card = root.findAll(
    (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Title song_a')
  )[0];
  await actAsync(async () => card.props.onPress());
  await actAsync(async () =>
    player.addTracksToQueue(
      QUEUE.slice(1).map((id) => ({ ...makeTrack(id), url: `https://cdn.example.com/${id}.m4a` }))
    )
  );
  assert.deepStrictEqual(ids(), QUEUE);
  mockPlayer.position = positionSec;
  mockPlayer.callLog.length = 0;
  mockPlayer.on(Event.PlaybackActiveTrackChanged, (e) => activeIds.push(e.track?.id));
}

/** Erro nativo: o ExoPlayer para em estado de erro, mas mantém fila, posição e playWhenReady. */
async function failPlayback(code = NETWORK_ERROR, message = 'Source error') {
  await actAsync(async () => {
    mockPlayer.state = State.Error;
    mockPlayer.emit(Event.PlaybackState, { state: State.Error });
    mockPlayer.emit(Event.PlaybackError, { code, message });
  });
}

async function setOffline() {
  networkDown = true;
  netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false });
  await actAsync(async () =>
    until(() => require('../services/networkStatus').isCurrentlyOffline(), 'status offline')
  );
}
async function setOnline() {
  networkDown = false;
  await actAsync(async () => {
    netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true });
  });
}

function assertQueuePreserved() {
  assert.deepStrictEqual(ids(), QUEUE, 'A fila deve ser preservada');
  assert.strictEqual(calls('reset'), 0, 'A recuperação não pode limpar a fila');
  assert.strictEqual(calls('setQueue'), 0, 'A recuperação não pode recriar a fila');
}

test.beforeEach(async () => {
  resetAllMocks();
  await initDatabase();
  tree = undefined;
  streamCalls = 0;
  networkDown = false;
  activeIds = [];
  AppModule.setInterruptedRetryDelayForTest(5);
  api.searchTracks = async () => [makeTrack('song_a')];
  api.getTrackRadio = async () => ({ tracks: [], continuationToken: null });
  api.getRelatedTracks = async () => [];
  api.getAudioStream = async (id) => {
    streamCalls += 1;
    if (networkDown) throw new Error('Network request failed');
    return {
      ...makeTrack(id),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}_v${streamCalls}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
    };
  };
});

test.afterEach(async () => {
  if (tree) await actAsync(async () => tree.unmount());
  Object.assign(api, original);
  AppModule.setInterruptedRetryDelayForTest(null);
});

test('Interrupção: com a rede de volta, renova a URL e continua da mesma posição com a fila intacta', async () => {
  await startPlaying(95);
  const oldUrl = activeUrl();
  await failPlayback();

  assertQueuePreserved();
  assert.strictEqual(mockPlayer.activeTrackIndex, 0);
  assert.strictEqual(mockPlayer.position, 95);
  assert.strictEqual(mockPlayer.state, State.Playing);
  assert.notStrictEqual(activeUrl(), oldUrl);
  assert.ok(activeIds.every((id) => id === 'song_a'), 'Nenhuma outra faixa pode ficar ativa');
  const history = await getPlaybackHistory(10);
  assert.deepStrictEqual(history.map((h) => h.trackId ?? h.id), ['song_a']);
});

test('Interrupção: preserva também as faixas anteriores quando a ativa está no meio da fila', async () => {
  await startPlaying();
  await actAsync(async () => player.skipToIndex(2));
  mockPlayer.position = 40;
  mockPlayer.callLog.length = 0;
  await failPlayback(HTTP_ERROR);

  assertQueuePreserved();
  assert.strictEqual(mockPlayer.activeTrackIndex, 2);
  assert.strictEqual(mockPlayer.position, 40);
});

test('Interrupção: offline mantém tudo e retoma sozinho na reconexão, respeitando a barra movida', async () => {
  await startPlaying(95);
  await setOffline();
  const before = streamCalls;
  await failPlayback();

  assertQueuePreserved();
  assert.strictEqual(mockPlayer.position, 95);
  assert.strictEqual(calls('play'), 0);
  assert.strictEqual(streamCalls, before, 'Offline não deve buscar stream');

  await actAsync(async () => player.seekTo(60));
  await setOnline();
  assertQueuePreserved();
  assert.strictEqual(mockPlayer.position, 60);
  assert.strictEqual(mockPlayer.state, State.Playing);
});

test('Interrupção: pausa durante a queda impede a retomada automática', async () => {
  await startPlaying(95);
  await setOffline();
  await failPlayback();
  await actAsync(async () => player.pausePlayer());
  await setOnline();

  assertQueuePreserved();
  assert.strictEqual(calls('play'), 0);
  assert.strictEqual(mockPlayer.position, 95);
});

test('Interrupção: erro com a música já pausada não volta a tocar', async () => {
  await startPlaying(95);
  await actAsync(async () => player.pausePlayer());
  await failPlayback();

  assertQueuePreserved();
  assert.strictEqual(calls('play'), 0);
});

test('Interrupção: após muito tempo offline não toca sozinho, mas guarda fila e posição', async () => {
  await startPlaying(95);
  await setOffline();
  await failPlayback();
  const realNow = Date.now;
  Date.now = () => realNow() + 11 * 60 * 1000;
  try {
    await setOnline();
  } finally {
    Date.now = realNow;
  }
  assertQueuePreserved();
  assert.strictEqual(calls('play'), 0);
  assert.strictEqual(mockPlayer.position, 95);
});

test('Interrupção: rede instável sem aviso de offline tenta de novo até conseguir', async () => {
  await startPlaying(95);
  networkDown = true;
  const before = streamCalls;
  await failPlayback();
  await actAsync(async () => until(() => streamCalls >= before + 2, 'segunda tentativa'));
  networkDown = false;
  await actAsync(async () => until(() => mockPlayer.state === State.Playing, 'retomada'));

  assertQueuePreserved();
  assert.strictEqual(mockPlayer.position, 95);
});

test('Interrupção: tentativas são limitadas e a fila continua pronta para o Play', async () => {
  await startPlaying(95);
  networkDown = true;
  const before = streamCalls;
  await failPlayback();
  await actAsync(async () => until(() => streamCalls === before + 5, 'tentativas esgotadas'));
  await actAsync(async () => new Promise((r) => setTimeout(r, 40)));
  assert.strictEqual(streamCalls, before + 5, 'Não pode tentar para sempre');
  assertQueuePreserved();

  networkDown = false;
  await actAsync(async () => player.togglePlayback());
  assertQueuePreserved();
  assert.strictEqual(mockPlayer.position, 95);
});

test('Interrupção: segunda queda depois de avançar renova a URL de novo, sem baixar a faixa', async () => {
  await startPlaying(50);
  await failPlayback();
  const firstRenewedUrl = activeUrl();
  mockPlayer.position = 120;
  await failPlayback(HTTP_ERROR);

  assert.match(activeUrl(), /^https:/, 'Deve continuar em streaming');
  assert.notStrictEqual(activeUrl(), firstRenewedUrl);
  assertQueuePreserved();
  assert.strictEqual(mockPlayer.position, 120);
  assert.strictEqual(mockPlayer.state, State.Playing);
});

test('Interrupção: servidor recusa a URL renovada e o cache temporário assume sem salvar na aba Baixadas nem assustar o usuário', async () => {
  await startPlaying(95);
  await failPlayback(HTTP_ERROR);
  await failPlayback(HTTP_ERROR);
  await actAsync(async () => until(() => activeUrl().startsWith('file://'), 'cache temporário'));

  assertQueuePreserved();
  assert.strictEqual(mockPlayer.position, 95);
  assert.strictEqual(mockPlayer.state, State.Playing);
  assert.ok(
    activeUrl().startsWith(PLAYBACK_FALLBACK_CACHE_DIRECTORY),
    'Fallback deve usar diretório de cache temporário, nunca tracks/ de Baixadas'
  );
  const downloaded = await getDownloadedTracks();
  assert.strictEqual(downloaded.length, 0, 'Faixa de fallback não pode aparecer na aba Baixadas');
  const screenText = getAllText(tree.root);
  assert.strictEqual(
    screenText.includes('Stream bloqueado pelo servidor'),
    false,
    'Não deve exibir aviso técnico assustador ao usuário'
  );
  assert.ok(
    screenText.includes('Ajustando o áudio para continuar tocando'),
    'Deve exibir aviso amigável durante a recuperação'
  );

  // Limpeza no boot remove arquivos temporários antigos sem afetar downloads legítimos
  fileSystemMock.files.set(`${PLAYBACK_FALLBACK_CACHE_DIRECTORY}stale_old.m4a`, {
    isDirectory: false,
    size: 1024 * 512,
  });
  await syncAndCleanStorage();
  assert.strictEqual(
    fileSystemMock.files.has(`${PLAYBACK_FALLBACK_CACHE_DIRECTORY}stale_old.m4a`),
    false,
    'syncAndCleanStorage deve limpar resíduos antigos do cache de fallback'
  );
  assert.strictEqual(
    fileSystemMock.files.has(activeUrl()),
    true,
    'Arquivo temporário ativo na sessão atual não deve ser apagado durante a reprodução'
  );
});

test('Interrupção: erros transitórios (503, 429, io-unspecified) não acionam fallback em arquivo temporário', async () => {
  await startPlaying(80);
  await failPlayback(HTTP_ERROR, 'Response code: 503');
  await failPlayback(HTTP_ERROR, 'Response code: 503');
  await actAsync(async () => new Promise((r) => setTimeout(r, 30)));

  assert.match(activeUrl(), /^https:/, 'HTTP 503 deve continuar renovando stream sem baixar arquivo');
  assert.strictEqual((await getDownloadedTracks()).length, 0);

  await failPlayback('android-io-unspecified', 'Socket reset');
  await actAsync(async () => new Promise((r) => setTimeout(r, 30)));
  assert.match(activeUrl(), /^https:/, 'android-io-unspecified não deve acionar download de fallback');

  await failPlayback(HTTP_ERROR, 'Response code: 429');
  await actAsync(async () => new Promise((r) => setTimeout(r, 30)));
  assert.match(activeUrl(), /^https:/, 'HTTP 429 nunca deve acionar download completo');
});

test('Interrupção: se a faixa já foi baixada, continua offline pelo arquivo local', async () => {
  await startPlaying(95);
  const { localAudioUri } = await downloadTrackFile(
    makeTrack('song_a'),
    'https://cdn.example.com/song_a_download.m4a'
  );
  await setOffline();
  await failPlayback();

  assertQueuePreserved();
  assert.strictEqual(activeUrl(), localAudioUri);
  assert.strictEqual(mockPlayer.position, 95);
  assert.strictEqual(mockPlayer.state, State.Playing);
});

test('Interrupção: pular de faixa durante a recuperação não é desfeito por ela', async () => {
  await startPlaying(95);
  const freshStream = api.getAudioStream;
  let release;
  api.getAudioStream = async (id) => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return freshStream(id);
  };
  await failPlayback();
  assert.ok(release, 'A recuperação deve estar em andamento');
  await actAsync(async () => player.skipToNext());
  await actAsync(async () => release());

  assertQueuePreserved();
  assert.strictEqual(mockPlayer.getActiveTrack().id, 'song_b');
  assert.strictEqual(activeUrl(), 'https://cdn.example.com/song_b.m4a');
});

test('Player: replaceActiveTrackSource não altera a fila se outra faixa estiver ativa', async () => {
  await player.playTrackList(
    QUEUE.map((id) => ({ ...makeTrack(id), url: `https://cdn.example.com/${id}.m4a` })),
    1
  );
  const replaced = await player.replaceActiveTrackSource({
    ...makeTrack('song_a'),
    url: 'https://cdn.example.com/new.m4a',
  });
  assert.strictEqual(replaced, false);
  assert.deepStrictEqual(ids(), QUEUE);
  assert.strictEqual(mockPlayer.activeTrackIndex, 1);
});
