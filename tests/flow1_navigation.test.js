// tests/flow1_navigation.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const App = require('../App').default;
const {
  actAsync,
  findButtonByText,
  findTextNodes,
  getAllText,
  resetAllMocks,
} = require('./helpers/testUtils');
const { initDatabase } = require('../services/database');
const { Clipboard } = require('./mocks/reactNativeMock');
const { mockPlayer } = require('./mocks/trackPlayerMock');
const DesktopSidebar = require('../components/DesktopSidebar').default;

test.beforeEach(async () => {
  resetAllMocks();
  await initDatabase();
});

test('Flow 1: Initial rendering displays brand header and default search tab', async () => {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  const root = tree.root;

  // Verify brand header logo & slogan
  const brandLogo = root.find(
    (n) => n.type === 'Image' && n.props && n.props.accessibilityLabel === 'Sonary'
  );
  assert.ok(brandLogo, 'Brand logo image must exist in initial render');
  const brandText = getAllText(root);
  assert.strictEqual(brandText.includes('Só você e a música'), false);

  // Verify tab buttons exist
  const searchTabBtn = findButtonByText(root, 'Buscar');
  const playlistsTabBtn = findButtonByText(root, 'Playlists');
  const downloadsTabBtn = findButtonByText(root, 'Baixadas');
  const supportTabBtn = findButtonByText(root, 'Apoiar');

  assert.ok(searchTabBtn, 'Tab button "Buscar" must exist');
  assert.ok(playlistsTabBtn, 'Tab button "Playlists" must exist');
  assert.ok(downloadsTabBtn, 'Tab button "Baixadas" must exist');
  assert.ok(supportTabBtn, 'Tab button "Apoiar" must exist');

  const navFade = root.findByProps({ testID: 'bottom-nav-fade' });
  assert.ok(navFade, 'Bottom NavigationTabBar must render vertical fade gradient');
  const gradientStops = navFade.findAll(
    (n) => n.type === 'SvgElement' && n.props && n.props.tag === 'Stop'
  );
  assert.ok(gradientStops.length >= 8, 'SVG gradient must render smooth multi-stop vertical fade');

  // Verify default tab is 'search' showing playlists 3-column horizontal carousel (including Músicas Curtidas)
  const catalog = root.findByProps({ testID: 'search-playlists-catalog' });
  assert.ok(catalog, 'Search initial screen must render playlists catalog');
  const playlistsCarousel = root.findByProps({ testID: 'search-playlists-carousel' });
  assert.strictEqual(playlistsCarousel.props.horizontal, true, 'Playlists catalog must be a horizontal carousel');
  assert.ok(brandText.includes('Suas Playlists'));
  assert.ok(brandText.includes('Músicas Curtidas'));
  const favoritesCard = root.find(
    (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Abrir playlist Músicas Curtidas'
  );
  assert.ok(favoritesCard, 'Músicas Curtidas card must be clickable in search catalog');
  const { StyleSheet } = require('react-native');
  const cardStyle = StyleSheet.flatten(favoritesCard.props.style);
  assert.strictEqual(typeof cardStyle.width, 'number', 'Catalog cards must have numeric 3-column carousel width');
  assert.ok(cardStyle.width >= 92 && cardStyle.width <= 160, 'Catalog cards must fit 3-column carousel sizing');
  const favGradients = favoritesCard.findAllByType('LinearGradient');
  assert.strictEqual(favGradients.length, 1, 'Músicas Curtidas card must fill the cover directly with ruby gradient without nested box');
  assert.deepStrictEqual(favGradients[0].props.colors, ['#D91B2C', '#7A0B1B']);
  const favCoverStyle = StyleSheet.flatten(favGradients[0].props.style);
  assert.strictEqual(favCoverStyle.width, '100%');
  assert.strictEqual(favCoverStyle.aspectRatio, 1);
  assert.strictEqual(favCoverStyle.borderWidth, 0);
});

test('Flow 1: Navigation to "Playlists" tab loads and displays library and system favorites', async () => {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  const root = tree.root;

  // Navigate to Playlists tab
  const playlistsTabBtn = findButtonByText(root, 'Playlists');
  assert.ok(playlistsTabBtn);

  await actAsync(async () => {
    playlistsTabBtn.props.onPress();
  });

  const contentText = getAllText(root);
  assert.ok(contentText.includes('Sua Biblioteca'), 'Should display "Sua Biblioteca" header');
  assert.ok(contentText.includes('Nova'), 'Should display "Nova" playlist button');
  assert.ok(contentText.includes('Músicas Curtidas'), 'Should display system Favorites card');
});

test('Flow 1: Navigation to "Baixadas" tab displays downloads view', async () => {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  const root = tree.root;

  // Navigate to Downloads tab
  const downloadsTabBtn = findButtonByText(root, 'Baixadas');
  assert.ok(downloadsTabBtn);

  await actAsync(async () => {
    downloadsTabBtn.props.onPress();
  });

  const contentText = getAllText(root);
  assert.ok(contentText.includes('Nenhuma música baixada'), 'Should display empty offline message');
  assert.ok(
    contentText.includes('podem ser ouvidas sem internet'),
    'Should display offline description'
  );
});

test('Flow 1: Navigation between all tabs maintains stable state', async () => {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  const root = tree.root;

  // 1. Search -> Playlists
  const playlistsTabBtn = findButtonByText(root, 'Playlists');
  await actAsync(async () => {
    playlistsTabBtn.props.onPress();
  });
  assert.ok(getAllText(root).includes('Sua Biblioteca'));

  // 2. Playlists -> Downloads
  const downloadsTabBtn = findButtonByText(root, 'Baixadas');
  await actAsync(async () => {
    downloadsTabBtn.props.onPress();
  });
  assert.ok(getAllText(root).includes('Nenhuma música baixada'));

  // 3. Downloads -> Support
  const supportTabBtn = findButtonByText(root, 'Apoiar');
  await actAsync(async () => {
    supportTabBtn.props.onPress();
  });
  assert.ok(getAllText(root).includes('Apoie o Sonary'));

  // 4. Support -> Search
  const searchTabBtn = findButtonByText(root, 'Buscar');
  await actAsync(async () => {
    searchTabBtn.props.onPress();
  });
  const searchScreenText = getAllText(root);
  assert.ok(searchScreenText.includes('Suas Playlists'));
  assert.ok(root.findAllByProps({ testID: 'search-discovery-home' }).length > 0);
});

test('Flow 1: Support tab renders the monthly plan, copies the site link, and keeps playback active', async () => {
  await mockPlayer.add({
    id: 'track-playing-1',
    url: 'https://example.com/audio.mp3',
    title: 'Música em Execução',
    artist: 'Banda Teste',
    duration: 210,
  });
  await mockPlayer.play();

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  const root = tree.root;
  const supportTabBtn = findButtonByText(root, 'Apoiar');
  assert.ok(supportTabBtn, 'Tab "Apoiar" must render in NavigationTabBar');

  await actAsync(async () => {
    supportTabBtn.props.onPress();
  });

  assert.strictEqual(
    supportTabBtn.props.accessibilityState?.selected,
    true,
    'Support tab must expose selected accessibilityState'
  );

  const { StyleSheet } = require('react-native');
  const { AtmosphericGradient } = require('../components/AtmosphericGradient');
  const { SupportSection } = require('../components/SupportSection');
  assert.strictEqual(
    root.findAllByType(AtmosphericGradient).length,
    1,
    'Support tab must reuse the single App-level AtmosphericGradient without a duplicate stacked glow'
  );
  const supportRootStyle = StyleSheet.flatten(
    root.findByType(SupportSection).findAllByType('View')[0].props.style
  );
  assert.strictEqual(
    supportRootStyle.backgroundColor,
    'transparent',
    'SupportSection root container must be transparent so the top glow flows seamlessly below BrandHeader'
  );

  const supportText = getAllText(root);
  assert.ok(supportText.includes('PROJETO INDEPENDENTE'), 'Should show eyebrow');
  assert.ok(supportText.includes('Apoie o Sonary'), 'Should show main title');
  assert.ok(
    supportText.includes('Apoiar com R$ 9,90/mês'),
    'Should display the monthly support CTA'
  );
  assert.strictEqual(
    root.findAll((n) => n.props?.testID === 'support-qr-code').length,
    0,
    'One-off Pix QR code must no longer exist'
  );
  assert.ok(
    root.findByProps({ testID: 'support-community-card' }),
    'Community card must remain as a secondary action'
  );
  assert.ok(
    supportText.includes('https://appsonary.com/'),
    'Official Sonary website link must be displayed in SupportSection'
  );
  const copySiteBtn = root.find(
    (n) =>
      n.type === 'TouchableOpacity' &&
      n.props.accessibilityLabel === 'Copiar link do site oficial do Sonary'
  );
  assert.ok(copySiteBtn, 'Copy official site link button must exist');
  await actAsync(async () => {
    await copySiteBtn.props.onPress();
  });
  const { Clipboard } = require('./mocks/reactNativeMock');
  assert.strictEqual(
    await Clipboard.getString(),
    'https://appsonary.com/',
    'Clicking copy site button must copy https://appsonary.com/ to clipboard'
  );
  assert.ok(
    getAllText(root).includes('Copiado'),
    'Copy site button must display Copiado confirmation state'
  );
  assert.ok(
    supportText.includes('Música em Execução'),
    'PersistentMiniPlayer must remain visible and playing on Apoiar tab'
  );
});

test('Flow 1: DesktopSidebar supports "support" tab parity', async () => {
  let selectedTab = 'search';
  let sidebarTree;
  await actAsync(async () => {
    sidebarTree = renderer.create(
      React.createElement(DesktopSidebar, {
        isCollapsed: false,
        onToggleCollapse: () => {},
        activeTab: 'search',
        onTabChange: (tab) => {
          selectedTab = tab;
        },
        playlists: [],
      })
    );
  });

  const supportSidebarBtn = findButtonByText(sidebarTree.root, 'Apoiar');
  assert.ok(supportSidebarBtn, 'Desktop sidebar must include "Apoiar" navigation item');
  await actAsync(async () => {
    supportSidebarBtn.props.onPress();
  });
  assert.strictEqual(selectedTab, 'support', 'Clicking Apoiar in sidebar must switch to support tab');
});
