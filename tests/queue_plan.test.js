const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');

const AppModule = require('../App');
const api = require('../services/api');
const backgroundTimer = require('../services/backgroundTimer');
const NowPlayingModal = require('../components/NowPlayingModal').default;
const { initDatabase, createPlaylist, addTrackToPlaylist } = require('../services/database');
const { actAsync, findButtonByText, getAllText, resetAllMocks } = require('./helpers/testUtils');
const { mockPlayer } = require('./mocks/trackPlayerMock');
const {
  buildUpcomingEntries,
  createQueuePlan,
  findPlannedInsertIndex,
  reorderPlanUpcoming,
} = require('../services/queuePlan');

const t = (id) => ({ id, url: `https://cdn.example.com/${id}`, title: id, artist: 'A' });
const planOf = (...ids) => createQueuePlan(ids.map((id) => ({ id })), (x) => ({ ...t(x.id), url: '' }));
const show = (q, active, plan) =>
  buildUpcomingEntries(q.map(t), active, plan).map((e) => (e.nativeIndex < 0 ? `(${e.track.id})` : e.track.id));

test('Plano: pendentes aparecem no lugar em que vão entrar, sem alterar a ordem nativa', () => {
  assert.deepStrictEqual(show(['a', 'b'], 0, null), ['b']);
  assert.deepStrictEqual(show(['a'], 0, planOf('a', 'b', 'c')), ['(b)', '(c)']);
  assert.deepStrictEqual(show(['a', 'x', 'c'], 0, planOf('a', 'b', 'c', 'd')), ['x', '(b)', 'c', '(d)']);
  // A reprodução passou de b sem que ela resolvesse: toca no fim
  assert.deepStrictEqual(show(['a', 'c', 'd'], 1, planOf('a', 'b', 'c', 'd', 'e')), ['d', '(e)', '(b)']);
});

test('Plano: a inserção nativa cai exatamente onde a tela mostrava, em qualquer ordem de resolução', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  for (let seed = 0; seed < 200; seed += 1) {
    const shuffle = (l, k) => l.map((v, i) => [((i + 1) * 7919 * (k + 1)) % 101, v]).sort((x, y) => x[0] - y[0]).map((p) => p[1]);
    const plan = planOf(...ids);
    const upcoming = shuffle(ids.slice(1), seed);
    reorderPlanUpcoming(plan, 'a', upcoming);
    const queue = [t('a')];
    for (const id of shuffle(ids.slice(1), seed + 57)) {
      const at = findPlannedInsertIndex(queue, 0, plan, id);
      queue.splice(at < 0 ? queue.length : at, 0, t(id));
      assert.deepStrictEqual(buildUpcomingEntries(queue, 0, plan).map((e) => e.track.id), upcoming);
    }
  }
});

test('Plano: reordenar conserva o lugar de faixas fora da tela e as já tocadas', () => {
  const plan = planOf('a', 'b', 'c', 'd', 'e');
  plan.tracks.delete('d');
  reorderPlanUpcoming(plan, 'b', ['e', 'c']);
  assert.deepStrictEqual(plan.order, ['a', 'b', 'e', 'd', 'c']);
});

// ---------------------------------------------------------------- App de ponta a ponta
const originalStream = api.getAudioStream;
test.beforeEach(async () => {
  backgroundTimer.resetBackgroundTimerForTest();
  resetAllMocks();
  await initDatabase();
});
test.afterEach(() => {
  api.getAudioStream = originalStream;
  backgroundTimer.resetBackgroundTimerForTest();
  api.resetMediaProvider();
  AppModule.setPlaylistRemainderRetryDelayForTest(null);
});

const IDS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((x) => `qp_${x}`);
const short = (list) => list.map((x) => (x.id ?? x).replace('qp_', '')).join('');

async function playSlowPlaylist() {
  const pl = await createPlaylist('Playlist Lenta');
  for (const id of IDS) {
    await addTrackToPlaylist(pl.id, { id, title: `T ${id}`, artist: 'Band', duration: 180, thumbnailUrl: '' });
  }
  const waiting = [];
  const asked = [];
  let gated = true;
  api.getAudioStream = async (id) => {
    asked.push(id);
    if (gated && id !== IDS[0]) await new Promise((resolve) => waiting.push({ id, resolve }));
    return {
      videoId: id, title: `T ${id}`, artist: 'Band', duration: 180, thumbnailUrl: '',
      streamUrl: `https://cdn.example.com/${id}.m4a`, mimeType: 'audio/mp4', format: 'm4a', bitrate: 128000,
    };
  };
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(AppModule.default));
  });
  const root = tree.root;
  await actAsync(async () => findButtonByText(root, 'Playlists').props.onPress());
  const press = (text) =>
    actAsync(async () =>
      root.findAll((n) => n.type === 'TouchableOpacity' && getAllText(n).includes(text))[0].props.onPress()
    );
  await press('Playlist Lenta');
  await press('Tocar');
  await actAsync(async () =>
    root.findAll((n) => n.type === 'TouchableOpacity' && String(n.props.accessibilityLabel).includes('Toque para expandir player'))[0].props.onPress({ stopPropagation: () => {} })
  );
  const modal = () => root.findByType(NowPlayingModal).props;
  const settle = () => actAsync(async () => new Promise((r) => setTimeout(r, 30)));
  const until = (check, label) =>
    actAsync(async () => {
      const deadline = Date.now() + 4000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error(`Tempo esgotado: ${label} (nativa: ${short(mockPlayer.queue)})`);
        await new Promise((r) => setTimeout(r, 5));
      }
    });
  await until(() => waiting.length > 0, 'resolução iniciada');
  return {
    modal, settle, until, asked, waiting,
    shown: () => short(modal().queue),
    native: () => short(mockPlayer.queue),
    openGate: async () => {
      gated = false;
      waiting.splice(0).forEach((w) => w.resolve());
      await settle();
    },
    close: async () => {
      gated = false;
      waiting.splice(0).forEach((w) => w.resolve());
      await actAsync(async () => tree.unmount());
    },
  };
}

test('App: a fila inteira aparece no toque e a troca de ordem feita antes de carregar é respeitada', async () => {
  const p = await playSlowPlaylist();
  try {
    assert.strictEqual(p.native(), 'a');
    assert.strictEqual(p.shown(), 'bcdefgh', 'Todas as faixas visíveis com só uma no player');
    await actAsync(async () => p.modal().onMoveQueueTrack(6, 0));
    assert.strictEqual(p.shown(), 'hbcdefg');
    await actAsync(async () => p.modal().onRemoveQueueTrack(1));
    assert.strictEqual(p.shown(), 'hcdefg');
    await p.openGate();
    await p.until(() => mockPlayer.queue.length === 7, 'fila completa');
    await p.settle();
    assert.strictEqual(p.native(), 'ahcdefg', 'Player na ordem escolhida e sem a removida');
    assert.strictEqual(p.shown(), 'hcdefg');
    assert.strictEqual(new Set(p.asked).size, p.asked.length, 'Nenhuma faixa resolvida duas vezes');
    assert.ok(p.asked.indexOf('qp_h') < p.asked.indexOf('qp_f'), 'A faixa movida para o topo resolve antes');
  } finally {
    await p.close();
  }
});

test('App: tocar uma faixa ainda não carregada começa por ela e mantém o restante', async () => {
  const p = await playSlowPlaylist();
  try {
    await actAsync(async () => {
      const selecting = p.modal().onSelectQueueTrack(p.modal().queue[3], 3);
      await p.openGate();
      await selecting;
    });
    await p.until(() => mockPlayer.queue.length === 4, 'restante carregado');
    await p.settle();
    assert.strictEqual(p.native(), 'efgh');
    assert.strictEqual(p.shown(), 'fgh');
  } finally {
    await p.close();
  }
});

test('App: Aleatório com a fila carregando embaralha tudo e desligar restaura a ordem original', async () => {
  const p = await playSlowPlaylist();
  try {
    await actAsync(async () => p.modal().onToggleShuffle());
    const shuffled = p.shown();
    assert.strictEqual([...shuffled].sort().join(''), 'bcdefgh');
    await p.openGate();
    await p.until(() => mockPlayer.queue.length === 8, 'fila completa');
    await p.settle();
    assert.strictEqual(p.native(), `a${shuffled}`, 'O player segue a ordem embaralhada exibida');
    await actAsync(async () => p.modal().onToggleShuffle());
    assert.strictEqual(p.native(), 'abcdefgh');
    assert.strictEqual(p.shown(), 'bcdefgh');
  } finally {
    await p.close();
  }
});

test('App: Próxima com a seguinte ainda pendente toca a seguinte e não perde a playlist', async () => {
  const p = await playSlowPlaylist();
  try {
    await actAsync(async () => {
      p.modal().onSkipNext();
      await p.openGate();
    });
    await p.until(() => mockPlayer.queue.length === 7, 'restante carregado');
    await p.settle();
    assert.strictEqual(p.native(), 'bcdefgh');
    assert.strictEqual(p.shown(), 'cdefgh');
  } finally {
    await p.close();
  }
});
