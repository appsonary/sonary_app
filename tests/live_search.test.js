// tests/live_search.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const AppModule = require('../App');
const App = AppModule.default;
const { setLiveSearchDebounceForTest } = AppModule;
const api = require('../services/api');
const {
  createLiveSearchCache,
  filterOfflineLibraryTracks,
  isDirectLinkLikeQuery,
  LIVE_SEARCH_CACHE_TTL_MS,
  LIVE_SEARCH_DEBOUNCE_MS,
  LIVE_SEARCH_TARGET_COUNT,
} = require('../services/liveSearch');
const { TrackRowSkeleton } = require('../components/TrackRowSkeleton');
const {
  initDatabase,
  getSearchHistory,
  recordSearchHistory,
  saveDownloadedTrack,
  syncLocalDeviceTracks,
} = require('../services/database');
const { getPrewarmQueueForTest } = require('../services/headCache');
const {
  executeExtensionFetch,
  isExtensionRateLimitedRecently,
} = require('../services/mediaExtensionManager');
const {
  getMediaProvider,
  getMediaProviderHooks,
  hasRegisteredMediaProvider,
  isMediaProviderAvailable,
  registerMediaProvider,
  resetMediaProvider,
  setMediaProviderBootstrap,
} = require('../services/mediaProvider');
const { createMockMediaProvider } = require('./mocks/mockMediaProvider');
const { BackHandler, Keyboard } = require('./mocks/reactNativeMock');
const netInfoMock = require('./mocks/netInfoMock');
const fileSystemMock = require('./mocks/fileSystemMock');
const { mockPlayer } = require('./mocks/trackPlayerMock');
const {
  actAsync,
  findInputByPlaceholder,
  findSearchActionButton,
  getAllText,
  resetAllMocks,
} = require('./helpers/testUtils');

const originalSearchTracks = api.searchTracks;
const originalSearchTracksPage = api.searchTracksPage;
const originalSearchArtists = api.searchArtists;
const originalGetAudioStream = api.getAudioStream;
const originalGetRelatedTracks = api.getRelatedTracks;
const originalGetArtistProfile = api.getArtistProfile;
const originalGetTrackLyrics = api.getTrackLyrics;
const originalFetch = global.fetch;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTrack(id, title, artist) {
  return {
    id,
    title,
    artist,
    duration: 210,
    formattedDuration: '3:30',
    thumbnailUrl: `https://example.com/${id}.jpg`,
  };
}

test.beforeEach(async () => {
  resetAllMocks();
  setLiveSearchDebounceForTest(null);
  await initDatabase();
});

test.afterEach(() => {
  setLiveSearchDebounceForTest(null);
  api.searchTracks = originalSearchTracks;
  api.searchTracksPage = originalSearchTracksPage;
  api.searchArtists = originalSearchArtists;
  api.getAudioStream = originalGetAudioStream;
  api.getRelatedTracks = originalGetRelatedTracks;
  api.getArtistProfile = originalGetArtistProfile;
  api.getTrackLyrics = originalGetTrackLyrics;
  global.fetch = originalFetch;
});

test('LiveSearch helpers: detects URLs/direct links, enforces LRU capacity & 5m TTL, and filters offline/local library', () => {
  assert.strictEqual(LIVE_SEARCH_DEBOUNCE_MS, 800);
  assert.strictEqual(LIVE_SEARCH_TARGET_COUNT, 15);
  assert.strictEqual(LIVE_SEARCH_CACHE_TTL_MS, 5 * 60 * 1000);

  // URL and direct link detection
  assert.strictEqual(isDirectLinkLikeQuery('https://youtu.be/dQw4w9WgXcQ'), true);
  assert.strictEqual(isDirectLinkLikeQuery('http://example.com/song'), true);
  assert.strictEqual(isDirectLinkLikeQuery('youtu.be/dQw4w9WgXcQ'), true);
  assert.strictEqual(isDirectLinkLikeQuery('youtube.com/watch?v=dQw4w9WgXcQ'), true);
  assert.strictEqual(isDirectLinkLikeQuery('music.youtube.com/watch?v=dQw4w9WgXcQ'), true);
  assert.strictEqual(isDirectLinkLikeQuery('leon thomas'), false);
  assert.strictEqual(isDirectLinkLikeQuery('youtube music hits'), false);
  assert.strictEqual(isDirectLinkLikeQuery(''), false);

  // LRU cache eviction + normalization + TTL
  const cache = createLiveSearchCache(3, 5000);
  const t0 = 100_000;
  cache.set('  Metallica ', { tracks: [makeTrack('m1', 'One', 'Metallica')], artists: [], continuationToken: null }, t0);
  cache.set('Nirvana', { tracks: [makeTrack('n1', 'Lithium', 'Nirvana')], artists: [], continuationToken: null }, t0 + 10);
  cache.set('Queen', { tracks: [makeTrack('q1', 'Bohemian', 'Queen')], artists: [], continuationToken: null }, t0 + 20);

  // Touching 'metallica' promotes it as most recently used
  const hit = cache.get('metallica', t0 + 30);
  assert.ok(hit);
  assert.strictEqual(hit.tracks[0].id, 'm1');

  // Adding 4th entry evicts 'nirvana' (oldest untouched), keeping 'metallica'
  cache.set('Coldplay', { tracks: [makeTrack('c1', 'Yellow', 'Coldplay')], artists: [], continuationToken: null }, t0 + 40);
  assert.strictEqual(cache.size(), 3);
  assert.strictEqual(cache.get('nirvana', t0 + 50), null);
  assert.ok(cache.get('METALLICA', t0 + 50));

  // TTL expiry
  assert.strictEqual(cache.get('metallica', t0 + 6000), null);

  // Offline/local library filtering (accent-insensitive, excludes hidden/corrupted/excluded folders)
  const filtered = filterOfflineLibraryTracks(
    'musica',
    [
      {
        id: 'dl_1',
        title: 'Música Urbana',
        artist: 'Legião Urbana',
        duration: 240,
        thumbnailUrl: '',
        localUri: 'file:///dl_1.m4a',
        downloadedAt: 200,
      },
    ],
    [
      {
        id: 'local_1',
        title: 'Faixa Local',
        artist: 'Banda Música',
        duration: 180,
        localUri: 'file:///local_1.mp3',
        folderName: 'Music',
        scannedAt: 300,
        isCorrupted: false,
        isHidden: false,
      },
      {
        id: 'local_bad',
        title: 'Música Corrompida',
        artist: 'Teste',
        duration: 180,
        localUri: 'file:///bad.mp3',
        folderName: 'Music',
        scannedAt: 400,
        isCorrupted: true,
        isHidden: false,
      },
      {
        id: 'local_excl',
        title: 'Música Excluída',
        artist: 'Teste',
        duration: 180,
        localUri: 'file:///excl.mp3',
        folderName: 'WhatsApp Audio',
        scannedAt: 500,
        isCorrupted: false,
        isHidden: false,
      },
    ],
    ['WhatsApp Audio']
  );

  assert.deepStrictEqual(
    filtered.map((t) => t.id),
    ['dl_1', 'local_1']
  );
});

test('LiveSearch: immediate skeleton on >=3 chars, debounces network call with targetCount 15, keeps keyboard open, skips history and Genjutsu prewarm', async () => {
  setLiveSearchDebounceForTest(180);
  const calls = [];
  api.searchTracksPage = async (query, opts = {}) => {
    calls.push({ query, opts });
    return {
      tracks: [
        makeTrack('leon_1', 'Mutt', 'Leon Thomas'),
        makeTrack('leon_2', 'Vibes Don\'t Lie', 'Leon Thomas'),
      ],
      artists: [
        {
          id: 'UC_leon',
          name: 'Leon Thomas',
          subtitle: 'Artista',
          thumbnailUrl: 'https://example.com/leon.jpg',
        },
      ],
      continuationToken: 'tok_leon',
    };
  };

  let dismissCount = 0;
  const origDismiss = Keyboard.dismiss;
  Keyboard.dismiss = () => {
    dismissCount += 1;
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    // Focus with empty query -> shows recent history overlay, 0 network calls
    await actAsync(async () => {
      input.props.onFocus();
    });
    assert.ok(root.findByProps({ testID: 'search-history-list' }));

    // Typing < 3 chars keeps recent history overlay and triggers 0 network calls
    await actAsync(async () => {
      input.props.onChangeText('le');
    });
    await actAsync(async () => {
      await wait(200);
    });
    assert.ok(root.findByProps({ testID: 'search-history-list' }));
    assert.strictEqual(calls.length, 0, 'Must not trigger live search for < 3 chars');

    // Crossing >= 3 chars hides history overlay and shows TrackRowSkeleton immediately BEFORE network fires
    await actAsync(async () => {
      input.props.onChangeText('leo');
    });
    assert.strictEqual(root.findAllByProps({ testID: 'search-history-list' }).length, 0);
    assert.ok(root.findAllByType(TrackRowSkeleton).length >= 1, 'Must show immediate TrackRowSkeleton during debounce');
    assert.strictEqual(calls.length, 0, 'Must still hold network call during debounce window');

    // Continuing to type resets debounce (cancels "leo" before it fires)
    await actAsync(async () => {
      await wait(40);
      input.props.onChangeText('leon');
    });
    assert.strictEqual(calls.length, 0, 'Typing again must reset debounce timer');

    // Wait for debounce to fire for "leon"
    await actAsync(async () => {
      await wait(220);
    });
    assert.strictEqual(calls.length, 1, 'Must execute only one network call after debounce');
    assert.strictEqual(calls[0].query, 'leon');
    assert.strictEqual(calls[0].opts.targetCount, 15, 'Live search must request targetCount: 15');

    // Renders full layout (Artistas + Escolhas Rápidas + Músicas e Resultados)
    const fullText = getAllText(root);
    assert.ok(fullText.includes('Artistas'));
    assert.ok(fullText.includes('Leon Thomas'));
    assert.ok(fullText.includes('Escolhas Rápidas'));
    assert.ok(fullText.includes('Músicas e Resultados'));
    assert.ok(fullText.includes('Mutt'));

    // FlatList uses keyboardDismissMode="on-drag"
    const flatList = root.findByType('FlatList');
    assert.strictEqual(flatList.props.keyboardDismissMode, 'on-drag');

    // Keyboard stays open during live results
    assert.strictEqual(dismissCount, 0, 'Keyboard must stay open when live results arrive');

    // Search history must NOT record partial live queries
    const history = await getSearchHistory();
    assert.strictEqual(history.length, 0, 'Live search must never write to search history');

    // Anti-429: Genjutsu /player prewarm queue must NOT include live search tracks
    const prewarmQueue = getPrewarmQueueForTest();
    assert.strictEqual(prewarmQueue.includes('leon_1'), false, 'Live search must not enqueue Genjutsu prewarm');
    assert.strictEqual(prewarmQueue.includes('leon_2'), false);
  } finally {
    Keyboard.dismiss = origDismiss;
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('LiveSearch: discards stale out-of-order responses via searchSeqRef', async () => {
  setLiveSearchDebounceForTest(25);
  let resolveAlpha;
  let resolveOmega;
  api.searchTracksPage = (query) =>
    new Promise((resolve) => {
      if (query === 'alpha') {
        resolveAlpha = () =>
          resolve({
            tracks: [makeTrack('a1', 'Stale Alpha Track', 'Alpha Band')],
            artists: [],
            continuationToken: null,
          });
      } else {
        resolveOmega = () =>
          resolve({
            tracks: [makeTrack('o1', 'Fresh Omega Track', 'Omega Band')],
            artists: [],
            continuationToken: null,
          });
      }
    });

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('alpha');
    });
    await actAsync(async () => {
      await wait(50);
    });
    assert.ok(resolveAlpha, 'First query request should be in flight');

    // User types a newer query before first responds
    await actAsync(async () => {
      input.props.onChangeText('omega');
    });
    await actAsync(async () => {
      await wait(50);
    });
    assert.ok(resolveOmega, 'Second query request should be in flight');

    // Newer response resolves first
    await actAsync(async () => {
      resolveOmega();
    });
    assert.ok(getAllText(root).includes('Fresh Omega Track'));

    // Stale response resolves later -> must be ignored
    await actAsync(async () => {
      resolveAlpha();
    });
    const text = getAllText(root);
    assert.ok(text.includes('Fresh Omega Track'), 'Newer results must remain visible');
    assert.strictEqual(text.includes('Stale Alpha Track'), false, 'Stale response must never overwrite newer results');
  } finally {
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('LiveSearch: LRU cache serves repeated queries with 0 network calls and deduplicates Enter in all 3 states', async () => {
  setLiveSearchDebounceForTest(140);
  const calls = [];
  let holdInFlight = null;

  api.searchTracksPage = (query, opts = {}) => {
    calls.push({ query, targetCount: opts.targetCount });
    if (query === 'in flight query') {
      return new Promise((resolve) => {
        holdInFlight = () =>
          resolve({
            tracks: [makeTrack('if_1', 'In Flight Song', 'Pilot')],
            artists: [],
            continuationToken: null,
          });
      });
    }
    return Promise.resolve({
      tracks: [makeTrack(`id_${query.toLowerCase()}`, `Hit of ${query}`, query)],
      artists: [],
      continuationToken: null,
    });
  };

  let dismissCount = 0;
  const origDismiss = Keyboard.dismiss;
  Keyboard.dismiss = () => {
    dismissCount += 1;
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    // 1) Enter during debounce wait -> cancels debounce and fires immediately (0 duplicate)
    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('enter early');
    });
    await actAsync(async () => {
      findSearchActionButton(root).props.onPress();
    });
    await actAsync(async () => {
      await wait(180);
    });
    assert.strictEqual(calls.length, 1, 'Enter during debounce must fire exactly once');
    assert.strictEqual(calls[0].targetCount, 30, 'Manual Enter uses targetCount 30');
    assert.ok((await getSearchHistory()).includes('enter early'));

    // 2) Enter while same query is already in flight -> reuses request (0 second call)
    calls.length = 0;
    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('in flight query');
    });
    await actAsync(async () => {
      await wait(180);
    });
    assert.strictEqual(calls.length, 1);
    assert.ok(holdInFlight, 'Live request must be in flight');

    await actAsync(async () => {
      findSearchActionButton(root).props.onPress();
    });
    assert.strictEqual(calls.length, 1, 'Enter while in-flight must NOT fire a 2nd request');
    await actAsync(async () => {
      holdInFlight();
    });
    assert.ok(getAllText(root).includes('In Flight Song'));
    assert.ok((await getSearchHistory()).includes('in flight query'));

    // 3) Enter for same query already loaded and visible -> 0 network calls, closes keyboard, records history
    calls.length = 0;
    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('daft punk');
    });
    await actAsync(async () => {
      await wait(180);
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual((await getSearchHistory()).includes('daft punk'), false);

    dismissCount = 0;
    await actAsync(async () => {
      findSearchActionButton(root).props.onPress();
    });
    assert.strictEqual(calls.length, 1, 'Enter on already-loaded visible query must make 0 extra network calls');
    assert.ok(dismissCount >= 1, 'Enter must close keyboard');
    assert.ok(getAllText(root).includes('Hit of daft punk'), 'Results must remain visible');
    assert.ok((await getSearchHistory()).includes('daft punk'), 'Enter must record query in history');
    assert.ok(
      getPrewarmQueueForTest().includes('id_daft punk'),
      'Manual Enter confirmation enables Genjutsu prewarm'
    );

    // 4) LRU Cache: switching to another query and retyping "Daft Punk " restores with 0 network calls
    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('nirvana');
    });
    await actAsync(async () => {
      await wait(180);
    });
    assert.strictEqual(calls.length, 2);

    await actAsync(async () => {
      input.props.onChangeText('  Daft Punk ');
    });
    await actAsync(async () => {
      await wait(180);
    });
    assert.strictEqual(calls.length, 2, 'Retyping cached query must restore with 0 network calls');
    assert.ok(getAllText(root).includes('Hit of daft punk'));
  } finally {
    Keyboard.dismiss = origDismiss;
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('LiveSearch: blocks automatic search for URLs/direct links without breaking DirectLinkResultCard on Enter', async () => {
  setLiveSearchDebounceForTest(30);
  const prevProvider = getMediaProvider();
  let networkCalls = 0;

  let tree;
  try {
    registerMediaProvider({
      ...prevProvider,
      extractDirectMediaId: (raw) => {
        const m = String(raw || '').trim().match(/^https:\/\/media\.example\.com\/track\/([a-zA-Z0-9_-]+)$/);
        return m ? m[1] : null;
      },
      searchTracksPage: async (query) => {
        networkCalls += 1;
        const m = String(query || '').trim().match(/^https:\/\/media\.example\.com\/track\/([a-zA-Z0-9_-]+)$/);
        if (m) {
          return {
            tracks: [
              makeTrack(m[1], 'Direct Link Song', 'Direct Artist'),
              makeTrack('rel_1', 'Related Track', 'Other Artist'),
            ],
            artists: [],
            continuationToken: null,
          };
        }
        return { tracks: [], artists: [], continuationToken: null };
      },
    });

    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    await actAsync(async () => {
      input.props.onFocus();
    });

    for (const url of [
      'https://youtu.be/dQw4w9WgXcQ',
      'youtube.com/watch?v=dQw4w9WgXcQ',
      'music.youtube.com/watch?v=dQw4w9WgXcQ',
      'https://media.example.com/track/directTrack99',
    ]) {
      await actAsync(async () => {
        input.props.onChangeText(url);
      });
      await actAsync(async () => {
        await wait(60);
      });
      assert.strictEqual(networkCalls, 0, `Live search must NOT fire for URL: ${url}`);
      assert.ok(root.findByProps({ testID: 'search-history-list' }), 'History overlay stays visible for URL input');
      assert.strictEqual(root.findAllByType(TrackRowSkeleton).length, 0, 'No skeleton for URL input');
    }

    // Pressing Enter/lupa triggers DirectLinkResultCard cleanly and skips history
    await actAsync(async () => {
      findSearchActionButton(root).props.onPress();
    });
    assert.strictEqual(networkCalls, 1);
    assert.ok(root.findByProps({ testID: 'direct-link-result-section' }));
    assert.ok(getAllText(root).includes('Direct Link Song'));
    assert.strictEqual((await getSearchHistory()).length, 0, 'Direct link must never enter search history');
  } finally {
    registerMediaProvider(prevProvider);
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('LiveSearch: records history and dismisses keyboard on track/artist tap, scroll drag, and preserves 2-step Back', async () => {
  setLiveSearchDebounceForTest(25);
  api.searchTracksPage = async (q) => ({
    tracks: [makeTrack(`t_${q}`, `Track ${q}`, `Artist ${q}`)],
    artists: [
      {
        id: `UC_${q}`,
        name: `Artist ${q}`,
        subtitle: 'Artista',
        thumbnailUrl: 'https://example.com/artist.jpg',
      },
    ],
    continuationToken: null,
  });
  api.getAudioStream = async (videoId) => ({
    videoId,
    title: 'Track coldplay',
    artist: 'Artist coldplay',
    duration: 210,
    thumbnailUrl: 'https://example.com/t.jpg',
    streamUrl: 'https://stream.example.com/t.m4a',
    mimeType: 'audio/mp4',
    format: 'm4a',
    bitrate: 128000,
  });
  api.getRelatedTracks = async () => [];
  api.getTrackLyrics = async () => null;
  api.getArtistProfile = async (name, channelId) => ({
    name,
    channelId,
    avatarUrl: 'https://example.com/artist.jpg',
    topTracks: [],
    albums: [],
    singles: [],
  });

  let dismissCount = 0;
  const origDismiss = Keyboard.dismiss;
  Keyboard.dismiss = () => {
    dismissCount += 1;
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    // Live search "coldplay" -> results visible, keyboard open, history empty
    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('coldplay');
    });
    await actAsync(async () => {
      await wait(55);
    });
    assert.strictEqual((await getSearchHistory()).length, 0);

    // Dragging FlatList dismisses keyboard while keeping results visible
    dismissCount = 0;
    await actAsync(async () => {
      root.findByType('FlatList').props.onScrollBeginDrag();
    });
    assert.ok(dismissCount >= 1, 'Scroll drag must dismiss keyboard');
    assert.ok(getAllText(root).includes('Track coldplay'), 'Scroll drag keeps results open');

    // Re-focus and tap a track -> plays immediately, dismisses keyboard, keeps results, records history
    await actAsync(async () => {
      input.props.onFocus();
    });
    dismissCount = 0;
    const trackBtn = root.findAll(
      (n) =>
        n.type === 'TouchableOpacity' &&
        n.props.accessibilityLabel === 'Tocar Track coldplay de Artist coldplay'
    )[0];
    await actAsync(async () => {
      trackBtn.props.onPress();
    });
    assert.ok(dismissCount >= 1, 'Tapping track must dismiss keyboard');
    assert.ok(getAllText(root).includes('Track coldplay'), 'Results stay visible after tapping track');
    assert.ok((await getSearchHistory()).includes('coldplay'), 'Tapping track records search term');

    // Live search "paramore" -> tap artist -> dismisses keyboard, opens ArtistProfile, records history
    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('paramore');
    });
    await actAsync(async () => {
      await wait(55);
    });
    assert.strictEqual((await getSearchHistory()).includes('paramore'), false);

    dismissCount = 0;
    const artistBtn = root.find(
      (n) =>
        n.type === 'TouchableOpacity' &&
        n.props.accessibilityLabel === 'Abrir perfil do artista Artist paramore'
    );
    await actAsync(async () => {
      artistBtn.props.onPress();
    });
    assert.ok(dismissCount >= 1, 'Tapping artist must dismiss keyboard');
    assert.ok(root.findByProps({ testID: 'artist-profile-modal' }));
    assert.ok((await getSearchHistory()).includes('paramore'), 'Tapping artist records search term');

    // Close artist profile -> focus search bar again -> 1st Back blurs without clearing, 2nd Back returns to Discovery
    await actAsync(async () => {
      assert.strictEqual(BackHandler.__emitHardwareBackPress(), true);
    });
    assert.strictEqual(root.findAllByProps({ testID: 'artist-profile-modal' }).length, 0);

    await actAsync(async () => {
      findInputByPlaceholder(root, 'Buscar faixas').props.onFocus();
    });
    await actAsync(async () => {
      assert.strictEqual(BackHandler.__emitHardwareBackPress(), true);
    });
    assert.ok(getAllText(root).includes('Track paramore'), '1st Back must keep live results visible');

    await actAsync(async () => {
      assert.strictEqual(BackHandler.__emitHardwareBackPress(), true);
    });
    assert.ok(root.findByProps({ testID: 'search-discovery-home' }), '2nd Back clears results back to Discovery');
  } finally {
    Keyboard.dismiss = origDismiss;
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('LiveSearch: fails silently with 0 retries, no red error banner, and no stuck skeleton', async () => {
  setLiveSearchDebounceForTest(25);
  let calls = 0;
  api.searchTracksPage = async () => {
    calls += 1;
    throw new Error('Timeout (15000ms) ao executar "searchTracksPage" na extensão.');
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('slow query');
    });
    await actAsync(async () => {
      await wait(60);
    });

    assert.strictEqual(calls, 1, 'Live search must never auto-retry on error');
    assert.strictEqual(root.findAllByType(TrackRowSkeleton).length, 0, 'Skeleton must not get stuck on error');
    const text = getAllText(root);
    assert.strictEqual(text.includes('A busca demorou'), false, 'Live search must not show red error banner');
    assert.strictEqual(text.includes('Ocorreu um erro'), false);
  } finally {
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('LiveSearch: offline mode and HTTP 429 cooldown make 0 network calls, show no skeleton/error, and play matching downloaded/local tracks offline', async () => {
  setLiveSearchDebounceForTest(25);
  let networkCalls = 0;
  api.searchTracksPage = async () => {
    networkCalls += 1;
    return { tracks: [], artists: [], continuationToken: null };
  };

  const dlUri = `${fileSystemMock.documentDirectory}tracks/dl_master.m4a`;
  const localUri = 'file:///storage/emulated/0/Music/local_master.mp3';
  fileSystemMock.files.set(dlUri, { isDirectory: false, size: 1024 * 1024 });
  fileSystemMock.files.set(localUri, { isDirectory: false, size: 1024 * 1024 });

  await saveDownloadedTrack({
    id: 'dl_master',
    title: 'Master of Puppets',
    artist: 'Metallica',
    duration: 515,
    thumbnailUrl: 'https://example.com/mop.jpg',
    localUri: dlUri,
    downloadedAt: Date.now(),
  });
  await syncLocalDeviceTracks([
    {
      id: 'local_master_1',
      mediaStoreId: 'ms_master_1',
      contentUri: localUri,
      fileName: 'local_master.mp3',
      folderName: 'Music',
      relativePath: 'Music/local_master.mp3',
      mimeType: 'audio/mpeg',
      fileSize: 1024 * 1024,
      dateModified: Date.now(),
      title: 'Masterplan Acoustic',
      artist: 'Oasis',
      duration: 240,
      isCorrupted: false,
      scannedAt: Date.now(),
    },
  ]);
  await recordSearchHistory('masterclass rock');
  await recordSearchHistory('jazz chill');

  let dismissCount = 0;
  const origDismiss = Keyboard.dismiss;
  Keyboard.dismiss = () => {
    dismissCount += 1;
  };

  let tree;
  try {
    // --- 1. Offline mode ---
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false });

    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('master');
    });
    await actAsync(async () => {
      await wait(60);
    });

    assert.strictEqual(networkCalls, 0, 'Offline mode must make 0 network calls');
    assert.strictEqual(root.findAllByType(TrackRowSkeleton).length, 0, 'Offline mode must not show skeleton');
    const offlineHistory = root.findByProps({ testID: 'search-history-list' });
    const offlineText = getAllText(offlineHistory);
    assert.ok(offlineText.includes('masterclass rock'), 'Filtered recent search must appear');
    assert.strictEqual(offlineText.includes('jazz chill'), false, 'Non-matching recent search must be filtered out');
    assert.ok(root.findByProps({ testID: 'search-offline-tracks-section' }), 'Offline tracks section must render');
    assert.ok(offlineText.includes('Master of Puppets'), 'Matching downloaded track must appear');
    assert.ok(offlineText.includes('Masterplan Acoustic'), 'Matching local track must appear');

    // Tapping a suggested offline track starts offline playback immediately and closes keyboard
    dismissCount = 0;
    const offlineTrackRow = root.findByProps({ testID: 'search-offline-track-dl_master' });
    await actAsync(async () => {
      await offlineTrackRow.props.onPress();
    });
    assert.ok(dismissCount >= 1, 'Tapping offline suggestion must dismiss keyboard');
    assert.strictEqual(networkCalls, 0, 'Offline playback must make 0 network calls');
    const activeAfterOfflinePlay = await mockPlayer.getActiveTrack();
    assert.strictEqual(activeAfterOfflinePlay?.id, 'dl_master', 'Must immediately start playing the tapped offline track');

    // --- 2. Online, but inside HTTP 429 cooldown ---
    netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true });
    global.fetch = async () => ({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      url: 'https://media.example.com/api',
      headers: { forEach: () => {} },
      text: async () => 'rate limited',
    });
    await executeExtensionFetch('https://media.example.com/api', {}, 5000, ['media.example.com']);
    assert.strictEqual(isExtensionRateLimitedRecently(), true);

    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('metallica');
    });
    await actAsync(async () => {
      await wait(60);
    });

    assert.strictEqual(networkCalls, 0, 'HTTP 429 cooldown must make 0 network calls');
    assert.strictEqual(root.findAllByType(TrackRowSkeleton).length, 0, 'HTTP 429 cooldown must not show skeleton');
    const rateLimitedSection = root.findByProps({ testID: 'search-offline-tracks-section' });
    assert.ok(getAllText(rateLimitedSection).includes('Master of Puppets'));
    assert.strictEqual(getAllText(root).includes('Muitas buscas em sequência'), false, 'Must not show red error banner during 429 typing');
  } finally {
    Keyboard.dismiss = origDismiss;
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('LiveSearch: Back or keyboardDidHide during debounce cancels timer, hides skeleton, makes 0 network calls, and keeps Discovery intact', async () => {
  setLiveSearchDebounceForTest(140);
  let calls = 0;
  api.searchTracksPage = async () => {
    calls += 1;
    return {
      tracks: [makeTrack('ghost_1', 'Ghost Track', 'Ghost Artist')],
      artists: [],
      continuationToken: null,
    };
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    // 1) Cancel via hardware Back during debounce
    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('leo');
    });
    assert.ok(root.findAllByType(TrackRowSkeleton).length >= 1, 'Skeleton must appear during debounce');

    await actAsync(async () => {
      assert.strictEqual(BackHandler.__emitHardwareBackPress(), true);
    });
    assert.strictEqual(root.findAllByType(TrackRowSkeleton).length, 0, 'Back must immediately clear skeleton');
    assert.ok(root.findByProps({ testID: 'search-discovery-home' }), 'Discovery home must remain intact after Back');

    await actAsync(async () => {
      await wait(190);
    });
    assert.strictEqual(calls, 0, '0 network calls must fire after cancelling debounce with Back');
    assert.ok(root.findByProps({ testID: 'search-discovery-home' }), 'Discovery home must not be overwritten');

    // 2) Cancel via keyboardDidHide during debounce
    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('leon');
    });
    assert.ok(root.findAllByType(TrackRowSkeleton).length >= 1, 'Skeleton must appear during debounce');

    await actAsync(async () => {
      Keyboard.__emit('keyboardDidHide');
    });
    assert.strictEqual(root.findAllByType(TrackRowSkeleton).length, 0, 'keyboardDidHide must immediately clear skeleton');
    assert.ok(root.findByProps({ testID: 'search-discovery-home' }));

    await actAsync(async () => {
      await wait(190);
    });
    assert.strictEqual(calls, 0, '0 network calls must fire after cancelling debounce with keyboardDidHide');
  } finally {
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('LiveSearch: reconnecting offline -> online while search input is unfocused triggers 0 spontaneous network calls', async () => {
  setLiveSearchDebounceForTest(40);
  let calls = 0;
  api.searchTracksPage = async () => {
    calls += 1;
    return {
      tracks: [makeTrack('spont_1', 'Spontaneous Song', 'Band')],
      artists: [],
      continuationToken: null,
    };
  };

  let tree;
  try {
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false });

    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    // Type query while offline, then unfocus
    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('metallica');
    });
    await actAsync(async () => {
      Keyboard.__emit('keyboardDidHide');
    });
    assert.strictEqual(calls, 0);

    // Network reconnects while search input is blurred -> must NOT fire a surprise background search
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true });
    });
    await actAsync(async () => {
      await wait(90);
    });

    assert.strictEqual(calls, 0, 'Reconnecting while unfocused must trigger 0 spontaneous network calls');
    assert.strictEqual(root.findAllByType(TrackRowSkeleton).length, 0);
  } finally {
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('LiveSearch: pressing Enter during an in-flight live search that fails surfaces error banner instead of failing silently', async () => {
  setLiveSearchDebounceForTest(40);
  let calls = 0;
  let rejectInFlight = null;
  api.searchTracksPage = () => {
    calls += 1;
    return new Promise((_resolve, reject) => {
      rejectInFlight = () =>
        reject(new Error('Timeout (15000ms) ao executar "searchTracksPage" na extensão.'));
    });
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('failing query');
    });
    await actAsync(async () => {
      await wait(70);
    });
    assert.strictEqual(calls, 1, 'Live search request should be in flight');
    assert.ok(rejectInFlight);

    // User explicitly confirms with Enter while in flight (closes focus & promotes error feedback)
    await actAsync(async () => {
      findSearchActionButton(root).props.onPress();
    });
    assert.strictEqual(calls, 1, 'Must reuse in-flight request without issuing a 2nd call');

    // In-flight request fails -> error banner MUST appear
    await actAsync(async () => {
      rejectInFlight();
    });

    const text = getAllText(root);
    assert.ok(
      text.includes('A busca demorou mais que o esperado'),
      'Confirmed in-flight live search failure must display error banner to the user'
    );
    assert.strictEqual(root.findAllByType(TrackRowSkeleton).length, 0);
  } finally {
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('LiveSearch: unavailable media provider (!isMediaProviderAvailable) shows history + offline/local fallback instead of empty live state', async () => {
  setLiveSearchDebounceForTest(30);
  const prevProvider = getMediaProvider();

  const dlUri = `${fileSystemMock.documentDirectory}tracks/dl_noprov.m4a`;
  fileSystemMock.files.set(dlUri, { isDirectory: false, size: 1024 * 1024 });
  await saveDownloadedTrack({
    id: 'dl_noprov',
    title: 'Paranoid Offline',
    artist: 'Black Sabbath',
    duration: 170,
    thumbnailUrl: 'https://example.com/paranoid.jpg',
    localUri: dlUri,
    downloadedAt: Date.now(),
  });
  await recordSearchHistory('paranoid live');

  let tree;
  try {
    setMediaProviderBootstrap(null);
    resetMediaProvider();
    assert.strictEqual(isMediaProviderAvailable(), false);

    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('paranoid');
    });
    await actAsync(async () => {
      await wait(70);
    });

    assert.strictEqual(root.findAllByProps({ testID: 'search-live-empty' }).length, 0, 'Must NOT render "Nenhum resultado encontrado" when provider is unavailable');
    assert.strictEqual(root.findAllByType(TrackRowSkeleton).length, 0, 'Must not show skeleton when provider is unavailable');
    const historyList = root.findByProps({ testID: 'search-history-list' });
    const historyText = getAllText(historyList);
    assert.ok(historyText.includes('paranoid live'), 'Filtered recent query must remain visible');
    assert.ok(root.findByProps({ testID: 'search-offline-tracks-section' }), 'Downloaded/local fallback must render');
    assert.ok(historyText.includes('Paranoid Offline'), 'Matching downloaded track must appear');
  } finally {
    setMediaProviderBootstrap(() => {
      if (!hasRegisteredMediaProvider()) {
        registerMediaProvider(createMockMediaProvider(getMediaProviderHooks()));
      }
    });
    if (prevProvider) registerMediaProvider(prevProvider);
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('LiveSearch: tapping X clear button while focused with live results clears query & results while keeping keyboard and history open', async () => {
  setLiveSearchDebounceForTest(30);
  await recordSearchHistory('buscas anteriores');
  api.searchTracksPage = async () => ({
    tracks: [makeTrack('clr_1', 'Clear Me Track', 'Clear Artist')],
    artists: [],
    continuationToken: null,
  });

  let dismissCount = 0;
  const origDismiss = Keyboard.dismiss;
  Keyboard.dismiss = () => {
    dismissCount += 1;
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const input = findInputByPlaceholder(root, 'Buscar faixas');

    // Focus and wait for live results
    await actAsync(async () => {
      input.props.onFocus();
      input.props.onChangeText('clear me');
    });
    await actAsync(async () => {
      await wait(70);
    });
    assert.ok(getAllText(root).includes('Clear Me Track'));

    // Tap X clear button while focused -> clears query/results, keeps search-history-list open, 0 Keyboard.dismiss()
    dismissCount = 0;
    const clearBtn = root.find(
      (n) =>
        n.type === 'TouchableOpacity' &&
        n.props.accessibilityLabel === 'Limpar busca'
    );
    await actAsync(async () => {
      clearBtn.props.onPress();
    });

    assert.strictEqual(dismissCount, 0, 'Clear button while focused must NOT dismiss keyboard');
    assert.strictEqual(findInputByPlaceholder(root, 'Buscar faixas').props.value, '');
    assert.strictEqual(getAllText(root).includes('Clear Me Track'), false, 'Live results must be cleared');
    const historyList = root.findByProps({ testID: 'search-history-list' });
    assert.ok(historyList, 'Must immediately show Buscas recentes ready for next typing');
    assert.ok(getAllText(historyList).includes('buscas anteriores'));
  } finally {
    Keyboard.dismiss = origDismiss;
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});
