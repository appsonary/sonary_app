// tests/track_matcher_recovery.test.js — Recuperação de faixas que a busca rápida omite e desempate por artista
require('./setup');
const test = require('node:test');
const assert = require('node:assert');
const { matchExternalTracks } = require('../services/trackMatcher');
const { registerMediaProvider, resetMediaProvider } = require('../services/mediaProvider');

const SOURCE = { title: 'Neon Horizon', artist: 'Solar Echo', durationSec: 210 };
const track = (id, title, artist, duration = 210) => ({
  id,
  title,
  artist,
  duration,
  formattedDuration: '3:30',
  thumbnailUrl: '',
});
const OFFICIAL = track('official', 'Neon Horizon', 'Solar Echo');
const KARAOKE = track('karaoke', 'Neon Horizon (Karaoke Version)', 'Sing Along');
const FAST = { requestDelayMs: 0, retryBackoffMs: 0 };

/** Cada busca consome a próxima resposta da lista (a última se repete); `Error` é lançado. */
function sequence(...responses) {
  const fn = async (query) => {
    fn.calls.push(query);
    const next = responses[Math.min(fn.calls.length, responses.length) - 1];
    if (next instanceof Error) throw next;
    return next;
  };
  fn.calls = [];
  return fn;
}

async function matchOne(searchTracks, searchTracksFull) {
  const { results } = await matchExternalTracks([SOURCE], { ...FAST, searchTracks, searchTracksFull });
  return results[0];
}

test('recuperação: faixa achada de primeira não gera nenhuma busca extra', async () => {
  const fast = sequence([OFFICIAL]);
  const full = sequence([OFFICIAL]);
  assert.strictEqual((await matchOne(fast, full)).bestMatch.id, 'official');
  assert.deepStrictEqual([fast.calls.length, full.calls.length], [1, 0]);
});

test('recuperação: original omitida volta na repetição, sem usar a busca completa', async () => {
  const fast = sequence([KARAOKE], [KARAOKE, OFFICIAL]);
  const full = sequence([]);
  const result = await matchOne(fast, full);
  assert.strictEqual(result.status, 'matched');
  assert.strictEqual(result.bestMatch.id, 'official');
  assert.deepStrictEqual([fast.calls.length, full.calls.length], [2, 0]);
});

test('recuperação: original sempre omitida é achada pela busca completa', async () => {
  const fast = sequence([KARAOKE]);
  const full = sequence([KARAOKE, OFFICIAL]);
  const result = await matchOne(fast, full);
  assert.strictEqual(result.bestMatch.id, 'official');
  assert.deepStrictEqual([fast.calls.length, full.calls.length], [2, 1]);
});

test('recuperação: inexistente continua não encontrada, com número limitado de buscas', async () => {
  const fast = sequence([]);
  const full = sequence([]);
  const result = await matchOne(fast, full);
  assert.strictEqual(result.status, 'not_found');
  assert.strictEqual(result.error, undefined);
  assert.deepStrictEqual([fast.calls.length, full.calls.length], [2, 1]);
});

test('recuperação: falha na busca extra não vira "não encontrada" e preserva sugestões já achadas', async () => {
  const missing = await matchOne(sequence([]), sequence(new Error('HTTP 429')));
  assert.match(missing.error, /429/);

  const similar = track('similar', 'Neon Horizon', 'Outra Banda');
  const suggested = await matchOne(sequence([similar]), sequence(new Error('HTTP 429')));
  assert.strictEqual(suggested.status, 'low_confidence');
  assert.strictEqual(suggested.error, undefined);
  assert.strictEqual(suggested.alternatives[0].id, 'similar');
});

test('recuperação: por padrão a busca completa é a searchTracksPage do provedor ativo', async () => {
  const fast = sequence([]);
  const page = sequence({ tracks: [OFFICIAL], artists: [], continuationToken: null });
  registerMediaProvider({ id: 'recovery-test', searchTracks: fast, searchTracksPage: page });
  try {
    const { results } = await matchExternalTracks([SOURCE], FAST);
    assert.strictEqual(results[0].bestMatch.id, 'official');
    assert.deepStrictEqual([fast.calls.length, page.calls.length], [2, 1]);
  } finally {
    resetMediaProvider();
  }
});

test('desempate: com a mesma nota, vence a publicação do próprio artista', async () => {
  const fanUpload = track('fan', 'Solar Echo - Neon Horizon (Legendado)', 'Canal de Fã');
  const alone = await matchOne(sequence([fanUpload]), sequence([]));
  const both = await matchOne(sequence([fanUpload, OFFICIAL]), sequence([]));
  assert.strictEqual(alone.score, both.score, 'o cenário precisa ser um empate');
  assert.strictEqual(both.bestMatch.id, 'official');
});

test('ritmo: as buscas simultâneas respeitam o intervalo e a completa ocupa três espaços', async () => {
  const starts = [];
  const mark = (kind, hits) => async () => {
    starts.push([kind, Date.now()]);
    return hits;
  };
  await matchExternalTracks(
    [SOURCE, { ...SOURCE, title: 'Outra' }, { ...SOURCE, title: 'Mais Uma' }],
    { requestDelayMs: 40, retryBackoffMs: 0, concurrency: 3, searchTracks: mark('rapida', []), searchTracksFull: mark('completa', []) }
  );
  assert.strictEqual(starts.length, 9);
  for (let i = 1; i < starts.length; i += 1) {
    const min = starts[i - 1][0] === 'completa' ? 120 : 40;
    const gap = starts[i][1] - starts[i - 1][1];
    assert.ok(gap >= min - 3, `intervalo ${i}: ${gap}ms (mínimo ${min}ms)`);
  }
});

test('fonte travada: resposta vazia após esgotar o tempo é falha de busca, não "não encontrada"', async (t) => {
  const realNow = Date.now;
  let skew = 0;
  t.after(() => (Date.now = realNow));
  Date.now = () => realNow() + skew;
  const slowEmpty = async () => {
    skew += 6000;
    return [];
  };
  const slow = await matchOne(slowEmpty, sequence([]));
  assert.match(slow.error, /timeout/i);

  const slowButFound = await matchOne(async () => {
    skew += 6000;
    return [OFFICIAL];
  }, sequence([]));
  assert.strictEqual(slowButFound.status, 'matched');
});
