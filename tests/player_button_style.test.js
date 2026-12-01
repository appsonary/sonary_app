// tests/player_button_style.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { initDatabase, getAppSetting } = require('../services/database');
const {
  DEFAULT_PLAYER_BUTTON_STYLE,
  PLAYER_BUTTON_STYLE_SETTING_KEY,
  getPlayerButtonStyle,
  hydratePlayerButtonStyle,
  resetPlayerButtonStyleForTest,
  setPlayerButtonStyle,
  subscribePlayerButtonStyle,
} = require('../services/playerButtonStyle');
const { SettingsModal } = require('../components/SettingsModal');
const NowPlayingModal = require('../components/NowPlayingModal').default;
const { PersistentMiniPlayer } = require('../components/PersistentMiniPlayer');
const { actAsync, findButtonByIcon, resetAllMocks } = require('./helpers/testUtils');

function flattenStyle(style) {
  return Object.assign({}, ...[].concat(style).filter(Boolean));
}

test.beforeEach(async () => {
  resetAllMocks();
  await initDatabase();
});

test('playerButtonStyle service: defaults to outline, persists in SQLite, and hydrates across restarts', async () => {
  assert.strictEqual(DEFAULT_PLAYER_BUTTON_STYLE, 'outline');
  assert.strictEqual(getPlayerButtonStyle(), 'outline');
  assert.strictEqual(await hydratePlayerButtonStyle(), 'outline');

  const events = [];
  const unsub = subscribePlayerButtonStyle((style) => events.push(style));
  try {
    await setPlayerButtonStyle('filled');
    assert.strictEqual(getPlayerButtonStyle(), 'filled');
    assert.strictEqual(await getAppSetting(PLAYER_BUTTON_STYLE_SETTING_KEY), 'filled');
    assert.deepStrictEqual(events, ['filled']);

    // Simulate cold start: memory reset, SQLite preserved
    unsub();
    resetPlayerButtonStyleForTest();
    assert.strictEqual(getPlayerButtonStyle(), 'outline');
    assert.strictEqual(await hydratePlayerButtonStyle(), 'filled');
    assert.strictEqual(getPlayerButtonStyle(), 'filled');

    // Switch back to outline
    await setPlayerButtonStyle('outline');
    assert.strictEqual(await getAppSetting(PLAYER_BUTTON_STYLE_SETTING_KEY), 'outline');
    resetPlayerButtonStyleForTest();
    assert.strictEqual(await hydratePlayerButtonStyle(), 'outline');
  } finally {
    unsub();
  }
});

test('SettingsModal: renders Contornado (default) and Preenchido cards and switches style on press', async () => {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(SettingsModal, {
        visible: true,
        onClose: () => {},
      })
    );
  });

  try {
    const root = tree.root;
    const getOutlineCard = () =>
      root.find((n) => n.type === 'TouchableOpacity' && n.props.testID === 'settings-player-style-outline');
    const getFilledCard = () =>
      root.find((n) => n.type === 'TouchableOpacity' && n.props.testID === 'settings-player-style-filled');

    assert.strictEqual(getOutlineCard().props.accessibilityState.selected, true);
    assert.strictEqual(getFilledCard().props.accessibilityState.selected, false);

    await actAsync(async () => {
      getFilledCard().props.onPress();
    });

    assert.strictEqual(getPlayerButtonStyle(), 'filled');
    assert.strictEqual(getOutlineCard().props.accessibilityState.selected, false);
    assert.strictEqual(getFilledCard().props.accessibilityState.selected, true);

    await actAsync(async () => {
      getOutlineCard().props.onPress();
    });

    assert.strictEqual(getPlayerButtonStyle(), 'outline');
    assert.strictEqual(getOutlineCard().props.accessibilityState.selected, true);
    assert.strictEqual(getFilledCard().props.accessibilityState.selected, false);
  } finally {
    await actAsync(async () => {
      tree.unmount();
    });
  }
});

test('NowPlayingModal and PersistentMiniPlayer reactively switch between outline (default) and filled button styles', async () => {
  const sampleTrack = {
    id: 'style_track_1',
    url: 'https://example.com/a.m4a',
    title: 'Notion',
    artist: 'The Rare Occasions',
    duration: 195,
  };

  let modalTree;
  let miniTree;
  await actAsync(async () => {
    modalTree = renderer.create(
      React.createElement(NowPlayingModal, {
        visible: true,
        onClose: () => {},
        track: sampleTrack,
        isPlaying: false,
        isBuffering: false,
        onTogglePlay: () => {},
        onSkipNext: () => {},
        onSkipPrevious: () => {},
        queue: [sampleTrack],
      })
    );
    miniTree = renderer.create(
      React.createElement(PersistentMiniPlayer, {
        activeTrack: sampleTrack,
        isPlaying: false,
        isLoadingAudio: false,
        isBuffering: false,
        progressPct: 30,
        onExpand: () => {},
        onTogglePlay: () => {},
        onSkipNext: () => {},
        onSkipPrevious: () => {},
      })
    );
  });

  try {
    const getModalPlayBtn = () =>
      modalTree.root.find((n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Tocar');
    const getModalSkipNextIcon = () =>
      modalTree.root
        .find((n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Próxima faixa')
        .find((n) => n.type === 'LucideIcon' && n.props.name === 'SkipForward');
    const getMiniPlayIcon = () =>
      findButtonByIcon(miniTree.root, 'Play').find((n) => n.type === 'LucideIcon' && n.props.name === 'Play');

    // Default: outline
    const outlineStyle = flattenStyle(getModalPlayBtn().props.style);
    assert.strictEqual(outlineStyle.backgroundColor, 'transparent');
    assert.strictEqual(outlineStyle.borderColor, '#FFFFFF');
    assert.strictEqual(
      getModalPlayBtn().find((n) => n.type === 'LucideIcon' && n.props.name === 'Play').props.fill,
      'none'
    );
    assert.strictEqual(
      getModalPlayBtn().find((n) => n.type === 'LucideIcon' && n.props.name === 'Play').props.color,
      '#FFFFFF'
    );
    assert.strictEqual(getModalSkipNextIcon().props.fill, 'none');
    assert.strictEqual(getMiniPlayIcon().props.fill, 'none');

    // Switch to filled
    await actAsync(async () => {
      await setPlayerButtonStyle('filled');
    });

    const filledStyle = flattenStyle(getModalPlayBtn().props.style);
    assert.strictEqual(filledStyle.backgroundColor, '#FFFFFF');
    assert.strictEqual(
      getModalPlayBtn().find((n) => n.type === 'LucideIcon' && n.props.name === 'Play').props.fill,
      '#030303'
    );
    assert.strictEqual(
      getModalPlayBtn().find((n) => n.type === 'LucideIcon' && n.props.name === 'Play').props.color,
      '#030303'
    );
    assert.strictEqual(getModalSkipNextIcon().props.fill, '#FFFFFF');
    assert.strictEqual(getMiniPlayIcon().props.fill, '#FFFFFF');
  } finally {
    await actAsync(async () => {
      modalTree.unmount();
      miniTree.unmount();
    });
  }
});
