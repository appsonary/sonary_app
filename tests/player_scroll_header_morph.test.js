// tests/player_scroll_header_morph.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { Dimensions, Platform, StatusBar } = require('react-native');
const NowPlayingModal = require('../components/NowPlayingModal').default;
const { initDatabase } = require('../services/database');
const { actAsync, resetAllMocks } = require('./helpers/testUtils');

function evalAnim(val) {
  if (val && typeof val.__getValue === 'function') return val.__getValue();
  if (val && typeof val._value === 'number') return val._value;
  return val;
}

function flattenStyle(style) {
  const flat = Object.assign({}, ...[].concat(style).filter(Boolean));
  if (Array.isArray(flat.transform)) {
    flat._transforms = {};
    for (const entry of flat.transform) {
      for (const [k, v] of Object.entries(entry)) {
        flat._transforms[k] = evalAnim(v);
      }
    }
  }
  return flat;
}

test.beforeEach(async () => {
  resetAllMocks();
  await initDatabase();
});

test('Player Scroll Morph: Frame 1-6 choreography, full-bleed behind Title/Header, zero corner-pop/flash/overlap, native snapToOffsets', async () => {
  const sampleTrack = {
    id: 'rae_no_type',
    url: 'https://example.com/notype.m4a',
    title: 'No Type',
    artist: 'Rae Sremmurd',
    artwork: 'https://example.com/notype.jpg',
    duration: 200,
  };

  let toggledPlay = 0;
  let toggledFav = 0;
  let openedQueue = 0;

  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(NowPlayingModal, {
        visible: true,
        onClose: () => {},
        track: sampleTrack,
        isPlaying: true,
        isBuffering: false,
        isFavorite: false,
        onTogglePlay: () => {
          toggledPlay += 1;
        },
        onToggleFavorite: () => {
          toggledFav += 1;
        },
        onOpenQueue: () => {
          openedQueue += 1;
        },
        onSkipNext: () => {},
        onSkipPrevious: () => {},
        queue: [sampleTrack],
      })
    );
  });

  try {
    const root = tree.root;
    const { width: screenW, height: screenH } = Dimensions.get('window');
    const artworkBoxSize = Math.min(Math.round(screenW * 0.76), 300);
    const stickyTopInset = Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0;
    const defaultTopHeaderH =
      (Platform.OS === 'android' ? (StatusBar.currentHeight ?? 24) + 8 : 8) + 52 + 12;
    const defaultViewportH = Math.max(560, screenH - (Platform.OS === 'ios' ? 120 : 96));
    const resolvedLyricsY = defaultTopHeaderH + Math.max(460, defaultViewportH - 64);
    const S = Math.max(380, Math.round(resolvedLyricsY - (stickyTopInset + 64 + 8)));

    const expectedFullScale = Math.max(1.15, (screenW + 6) / artworkBoxSize);
    const fullSize = artworkBoxSize * expectedFullScale;
    const fullBottom = Math.min(
      screenW,
      Math.round(screenH * 0.41),
      Math.floor(fullSize - 16 * expectedFullScale - 2)
    );
    const tExpandEnd = Math.max(
      0.24,
      Math.min(0.36, (resolvedLyricsY - 265 + 63 - fullBottom) / S)
    );
    const midDetentY = Math.round(S * tExpandEnd);

    const mainScroll = root.findAll(
      (n) => n.type === 'ScrollView' && Array.isArray(n.props.snapToOffsets)
    )[0];
    assert.ok(mainScroll, 'Main Animated.ScrollView with native snapToOffsets must exist');
    assert.deepStrictEqual(
      mainScroll.props.snapToOffsets,
      [0, midDetentY, S],
      'Native OverScroller must snap cleanly to 3 symmetric detents [0, midDetentY, S]'
    );
    assert.strictEqual(
      mainScroll.props.disableIntervalMomentum,
      true,
      'disableIntervalMomentum must be true so flings always stop at midDetentY first'
    );
    assert.strictEqual(
      mainScroll.props.snapToEnd,
      false,
      'snapToEnd must be false so scrolling past S through lyrics/artist is 100% free'
    );

    const nativeViewWrapper = root.findAllByType('NativeViewGestureHandler');
    assert.ok(nativeViewWrapper.length >= 1, 'NativeViewGestureHandler must wrap Animated.ScrollView');

    const getLayerA = () =>
      root.find((n) => n.type === 'View' && n.props.testID === 'player-scroll-backdrop-artwork');
    const getReadingSurface = () =>
      root.find((n) => n.type === 'View' && n.props.testID === 'player-scroll-reading-surface');
    const getBottomBlend = () =>
      root.find((n) => n.type === 'View' && n.props.testID === 'player-scroll-bottom-blend');
    const getLayerB = () =>
      root.find((n) => n.type === 'View' && n.props.testID === 'player-scroll-morph-artwork');
    const getStickyHeader = () =>
      root.find((n) => n.type === 'View' && n.props.testID === 'player-sticky-collapsed-header');
    const getDismissPan = () => root.find((n) => n.props?.testID === 'player-dismiss-pan');
    const getHorizPan = () => root.find((n) => n.props?.testID === 'player-horizontal-pan');
    const getStickyExpandPan = () =>
      root.find((n) => n.props?.testID === 'sticky-header-expand-pan');
    const getTopHeader = () =>
      root.find((n) => n.type === 'View' && n.props.testID === 'hero-top-header');
    const getMinimizeBtnBackdrop = () =>
      root.find((n) => n.type === 'View' && n.props.testID === 'hero-minimize-btn-backdrop');
    const getMoreBtnBackdrop = () =>
      root.find((n) => n.type === 'View' && n.props.testID === 'hero-more-btn-backdrop');
    const getMetadataRow = () =>
      root.find((n) => n.type === 'View' && n.props.testID === 'hero-metadata-row');
    const getTransportControls = () =>
      root.find((n) => n.type === 'View' && n.props.testID === 'hero-transport-controls');

    // --- 1. RESTING STATE (Frame 1: scrollY = 0) ---
    const layerA0 = flattenStyle(getLayerA().props.style);
    const layerB0 = flattenStyle(getLayerB().props.style);
    const readingSurface0 = flattenStyle(getReadingSurface().props.style);
    const bottomBlend0 = flattenStyle(getBottomBlend().props.style);
    assert.strictEqual(evalAnim(layerA0.opacity), 0, 'Layer A hidden at scrollY=0');
    assert.strictEqual(evalAnim(layerB0.opacity), 0, 'Layer B hidden at scrollY=0');
    assert.strictEqual(evalAnim(readingSurface0.opacity), 0, 'Uniform dominant reading surface hidden at scrollY=0');
    assert.strictEqual(evalAnim(bottomBlend0.opacity), 0, 'Cover bottom blend hidden at scrollY=0');
    assert.strictEqual(evalAnim(flattenStyle(getMinimizeBtnBackdrop().props.style).opacity), 0, 'Top-left button circle hidden at rest');
    assert.strictEqual(evalAnim(flattenStyle(getMoreBtnBackdrop().props.style).opacity), 0, 'Top-right button circle hidden at rest');
    assert.strictEqual(layerA0.borderRadius, 16, 'Layer A borderRadius must match resting artwork (16)');
    assert.strictEqual(layerB0.borderRadius, 16, 'Layer B borderRadius must match Layer A (16)');
    assert.strictEqual(getStickyHeader().props.pointerEvents, 'none');
    assert.strictEqual(getHorizPan().props.enabled, true);

    // --- 2. FULL FRAME-BY-FRAME INVARIANTS (scrollY = 0..S) ---
    await actAsync(async () => {
      mainScroll.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: 0 } } });
    });

    const tShrinkStart = tExpandEnd + 0.05;
    const tControlsFadeStart = tExpandEnd + 0.11;
    const tHandoff = tExpandEnd + 0.22;

    // Frame 2 (t = tExpandEnd): Full-bleed edge-to-edge behind Title/Artist & Top Header, bottom blend 100%, 5 buttons 100% opaque below
    mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: S * tExpandEnd } } });
    const headerCenterMid = root.find((n) => n.props?.testID === 'hero-header-center');
    assert.strictEqual(
      evalAnim(flattenStyle(headerCenterMid.props.style).opacity),
      0,
      'TOCANDO AGORA / Sonary center title must fade out at midDetentY full-bleed'
    );
    const peakA = flattenStyle(getLayerA().props.style);
    const peakB = flattenStyle(getLayerB().props.style);
    const peakBlend = flattenStyle(getBottomBlend().props.style);
    assert.strictEqual(evalAnim(peakA.opacity), 1, 'Layer A (behind Title/Header) must be opaque at Frame 2');
    assert.strictEqual(evalAnim(peakB.opacity), 0, 'Layer B (above Header) must remain hidden at Frame 2');
    assert.strictEqual(evalAnim(flattenStyle(getReadingSurface().props.style).opacity), 1, 'Uniform dominant reading surface must be 100% opaque at Frame 2');
    assert.strictEqual(evalAnim(peakBlend.opacity), 1, 'Cover bottom blend must be 100% active at Frame 2 to melt seamlessly into reading surface');
    assert.ok(
      Math.abs(peakA._transforms.scale - expectedFullScale) < 1e-3,
      `Cover must expand to full-bleed scale without over-cropping sides (${peakA._transforms.scale} vs ${expectedFullScale})`
    );
    assert.strictEqual(peakA._transforms.translateX, 0, 'Cover stays centered horizontally at full-bleed');
    const peakRenderedHalf = (artworkBoxSize * peakA._transforms.scale) / 2;
    assert.ok(
      screenW / 2 - peakRenderedHalf <= 0,
      'Full-bleed cover must reach left edge x=0 cleanly'
    );
    assert.strictEqual(
      evalAnim(flattenStyle(getTopHeader().props.style).opacity),
      1,
      'Top Header stays 100% visible over full-bleed cover at Frame 2'
    );
    assert.strictEqual(
      evalAnim(flattenStyle(getMinimizeBtnBackdrop().props.style).opacity),
      1,
      'Top-left button circle backdrop active when cover passes behind header'
    );
    assert.strictEqual(
      evalAnim(flattenStyle(getMoreBtnBackdrop().props.style).opacity),
      1,
      'Top-right button circle backdrop active when cover passes behind header'
    );
    assert.strictEqual(
      evalAnim(flattenStyle(getMetadataRow().props.style).opacity),
      1,
      'Title/Artist stays 100% visible overlapping full-bleed cover at Frame 2'
    );
    assert.strictEqual(
      evalAnim(flattenStyle(getTransportControls().props.style).opacity),
      1,
      'Scrubber & 5 transport buttons stay 100% opaque below cover at Frame 2'
    );

    // At tControlsFadeStart (still clearly below cover): 5 buttons MUST still be 100% opaque (not fading early)
    mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: S * tControlsFadeStart } } });
    assert.strictEqual(
      evalAnim(flattenStyle(getTransportControls().props.style).opacity),
      1,
      '5 transport buttons must remain 100% opaque until tControlsFadeStart right as they approach the shaded bottom'
    );

    // Exact Handoff (t = tHandoff): Layer A & Layer B are bit-for-bit identical in transform & both 1.0 opaque,
    // while Header, Title/Artist, Transport Controls, and Rising Veil are all 0% opaque (invisible handoff!)
    mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: S * tHandoff } } });
    const handA = flattenStyle(getLayerA().props.style);
    const handB = flattenStyle(getLayerB().props.style);
    assert.strictEqual(evalAnim(handA.opacity), 1, 'Layer A still 1.0 at exact handoff point');
    assert.strictEqual(evalAnim(handB.opacity), 1, 'Layer B already 1.0 at exact handoff point (zero alpha dip)');
    assert.strictEqual(evalAnim(flattenStyle(getReadingSurface().props.style).opacity), 1, 'Uniform dominant reading surface stays 1.0 across handoff');
    assert.strictEqual(evalAnim(flattenStyle(getBottomBlend().props.style).opacity), 0, 'Cover bottom blend 0% opaque at handoff (zero brightness pop)');
    assert.strictEqual(handA._transforms.scale, handB._transforms.scale, 'Exact scale match at handoff');
    assert.strictEqual(handA._transforms.translateX, handB._transforms.translateX, 'Exact translateX match at handoff');
    assert.strictEqual(handA._transforms.translateY, handB._transforms.translateY, 'Exact translateY match at handoff');
    assert.strictEqual(evalAnim(flattenStyle(getTopHeader().props.style).opacity), 0, 'Top Header 0% opaque at handoff');
    assert.strictEqual(evalAnim(flattenStyle(getMetadataRow().props.style).opacity), 0, 'Title/Artist 0% opaque at handoff');
    assert.strictEqual(evalAnim(flattenStyle(getTransportControls().props.style).opacity), 0, '5 buttons 0% opaque at handoff');

    // Sweep 50 frames from 0..S: check zero alpha dip, immediate dismissPan disable past y>8,
    // monotonic shrink from tShrinkStart..S, and zero 5-button collision with cover
    let prevShrinkScale = expectedFullScale + 0.01;
    let prevShrinkTx = 0.01;
    for (let i = 1; i <= 50; i++) {
      const t = i / 50;
      const y = S * t;
      await actAsync(async () => {
        mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y } } });
      });
      const a = flattenStyle(getLayerA().props.style);
      const b = flattenStyle(getLayerB().props.style);
      const opA = evalAnim(a.opacity);
      const opB = evalAnim(b.opacity);
      assert.ok(
        opA === 1 || opB === 1,
        `At t=${t.toFixed(2)} at least one scroll artwork layer must be 1.0 opaque (A=${opA}, B=${opB})`
      );

      // Once scroll leaves top (y > 8), dismissPan MUST disable immediately so interrupting upward momentum
      // with a downward drag scrolls back to top instead of collapsing the whole modal
      if (y > 8) {
        assert.strictEqual(
          getDismissPan().props.enabled,
          false,
          `dismissPan must be disabled immediately at y=${y.toFixed(1)} to prevent mid-fling dismiss hijack`
        );
      }

      // Check Play button stays clear of unshaded cover while fading
      const ctrlOp = evalAnim(flattenStyle(getTransportControls().props.style).opacity);
      const covCenterY = a.top + artworkBoxSize / 2 + a._transforms.translateY;
      const covBot = covCenterY + (artworkBoxSize * a._transforms.scale) / 2;
      const playTop = resolvedLyricsY - 136 - y;
      const lyricsTop = resolvedLyricsY + 8 - y;
      if (ctrlOp >= 0.99) {
        assert.ok(
          playTop >= covBot - 20,
          `At t=${t.toFixed(2)} fully opaque Play button (${playTop.toFixed(1)}) must remain below unshaded cover (>= ${(covBot - 20).toFixed(1)})`
        );
      } else if (ctrlOp > 0.01) {
        assert.ok(
          playTop >= covBot - 52,
          `At t=${t.toFixed(2)} fading Play button (${playTop.toFixed(1)}) must remain inside bottom shaded zone (>= ${(covBot - 52).toFixed(1)})`
        );
      }
      assert.ok(
        lyricsTop > covBot + 12,
        `At t=${t.toFixed(2)} Letras (${lyricsTop.toFixed(1)}) must stay strictly below cover (${covBot.toFixed(1)})`
      );

      if (t >= tShrinkStart) {
        assert.ok(
          b._transforms.scale <= prevShrinkScale + 1e-6,
          `Scale must shrink monotonically after tShrinkStart (${b._transforms.scale} <= ${prevShrinkScale})`
        );
        assert.ok(
          b._transforms.translateX <= prevShrinkTx + 1e-6,
          `translateX must glide monotonically left after tShrinkStart`
        );
        prevShrinkScale = b._transforms.scale;
        prevShrinkTx = b._transforms.translateX;
      }
    }

    // Frame 6 (scrollY = S): Layer B docked at 48x48, Layer A hidden, uniform dominant reading surface stays 1.0
    mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: S } } });
    const finalA = flattenStyle(getLayerA().props.style);
    const finalB = flattenStyle(getLayerB().props.style);
    assert.strictEqual(evalAnim(finalA.opacity), 0, 'Layer A hidden at docked state');
    assert.strictEqual(evalAnim(finalB.opacity), 1, 'Layer B active at docked state');
    assert.strictEqual(evalAnim(flattenStyle(getReadingSurface().props.style).opacity), 1, 'Uniform dominant reading surface stays 1.0 in docked reading mode');
    assert.ok(
      Math.abs(finalB._transforms.scale - 48 / artworkBoxSize) < 1e-3,
      'Docked cover scale must match 48x48 thumb'
    );

    // Settle momentum at S -> threshold states sync cleanly once motion is over
    await actAsync(async () => {
      mainScroll.props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { y: S } } });
    });
    assert.strictEqual(getStickyHeader().props.pointerEvents, 'auto', 'Sticky header interactive once settled at S');
    assert.strictEqual(getHorizPan().props.enabled, false, 'Horizontal swipe disabled once settled in reading mode');

    // --- 3. STICKY HEADER INTERACTIVE CONTROLS ---
    const stickyFavBtn = root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.testID === 'sticky-header-favorite-btn'
    );
    const stickyPlayBtn = root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.testID === 'sticky-header-play-btn'
    );
    const stickyQueueBtn = root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.testID === 'sticky-header-queue-btn'
    );

    await actAsync(async () => {
      stickyFavBtn.props.onPress();
      stickyPlayBtn.props.onPress();
      stickyQueueBtn.props.onPress();
    });
    assert.strictEqual(toggledFav, 1);
    assert.strictEqual(toggledPlay, 1);
    assert.strictEqual(openedQueue, 1);

    // --- 4. SNAP & FLING HANDOFF VERIFICATION ---
    const scrollCalls = [];
    let fiber = mainScroll._fiber;
    while (fiber && typeof fiber.ref !== 'object') {
      fiber = fiber.return;
    }
    if (fiber && fiber.ref) {
      fiber.ref.current = {
        scrollTo: (opts) => scrollCalls.push(opts),
      };

      // Fling with momentum (|vy| >= 0.08): JS must NOT call scrollTo (native OverScroller handles it!)
      await actAsync(async () => {
        mainScroll.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: S * 0.3 } } });
        mainScroll.props.onScrollEndDrag({
          nativeEvent: { contentOffset: { y: S * 0.3 }, velocity: { y: 1.2 } },
        });
      });
      assert.strictEqual(scrollCalls.length, 0, 'JS must not fight native fling momentum with scrollTo');

      // Stationary finger release (vy === 0) near 0 -> gently snaps to 0
      await actAsync(async () => {
        mainScroll.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: midDetentY * 0.3 } } });
        mainScroll.props.onScrollEndDrag({
          nativeEvent: { contentOffset: { y: midDetentY * 0.3 }, velocity: { y: 0 } },
        });
      });
      assert.deepStrictEqual(scrollCalls.slice(-1)[0], { y: 0, animated: true });

      // Stationary finger release (vy === 0) at exact midDetentY -> STAYS parked (no scrollTo!)
      const countBeforeMidHold = scrollCalls.length;
      await actAsync(async () => {
        mainScroll.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: midDetentY } } });
        mainScroll.props.onScrollEndDrag({
          nativeEvent: { contentOffset: { y: midDetentY }, velocity: { y: 0 } },
        });
      });
      assert.strictEqual(scrollCalls.length, countBeforeMidHold, 'Releasing right at midDetentY must stay parked without continuing to S or bouncing to 0');

      // Stationary finger release (vy === 0) slightly past midDetentY -> snaps cleanly back to midDetentY
      await actAsync(async () => {
        mainScroll.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: midDetentY + 30 } } });
        mainScroll.props.onScrollEndDrag({
          nativeEvent: { contentOffset: { y: midDetentY + 30 }, velocity: { y: 0 } },
        });
      });
      assert.deepStrictEqual(scrollCalls.slice(-1)[0], { y: midDetentY, animated: true });

      // Stationary finger release (vy === 0) closer to S -> gently snaps to S
      await actAsync(async () => {
        mainScroll.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: S * 0.8 } } });
        mainScroll.props.onScrollEndDrag({
          nativeEvent: { contentOffset: { y: S * 0.8 }, velocity: { y: 0 } },
        });
      });
      assert.deepStrictEqual(scrollCalls.slice(-1)[0], { y: S, animated: true });

      // Free reading zone (y > S): native fling momentum unlocked (snapToOffsets=undefined, disableIntervalMomentum=false)
      await actAsync(async () => {
        mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: S * 1.5 } } });
      });
      assert.strictEqual(
        mainScroll.props.snapToOffsets,
        undefined,
        'Reading zone must disable snapToOffsets so Android OverScroller coasts freely'
      );
      assert.strictEqual(
        mainScroll.props.disableIntervalMomentum,
        false,
        'Reading zone must disable disableIntervalMomentum so upward flicks coast freely'
      );

      // Return fling from deep in reading zone (y = S * 1.5) docks cleanly at S without blowing open the full player
      await actAsync(async () => {
        mainScroll.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: S * 1.5 } } });
        mainScroll.props.onScrollEndDrag({
          nativeEvent: { contentOffset: { y: S * 1.3 }, velocity: { y: -1.8 } },
        });
        mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: S - 12 } } });
      });
      assert.deepStrictEqual(
        scrollCalls.slice(-1)[0],
        { y: S, animated: false },
        'Return fling from below S must dock cleanly at top of Letras (S)'
      );

      // Free scroll at 1.5*S -> never snaps
      const countBeforeFree = scrollCalls.length;
      await actAsync(async () => {
        mainScroll.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: S * 1.5 } } });
        mainScroll.props.onScrollEndDrag({
          nativeEvent: { contentOffset: { y: S * 1.5 }, velocity: { y: 0 } },
        });
      });
      assert.strictEqual(scrollCalls.length, countBeforeFree);

      // Tap Sticky Header -> smooth scroll back to top (0)
      const expandTopBtn = root.find(
        (n) => n.type === 'TouchableOpacity' && n.props.testID === 'sticky-header-expand-top'
      );
      await actAsync(async () => {
        expandTopBtn.props.onPress();
      });
      assert.deepStrictEqual(scrollCalls.slice(-1)[0], { y: 0, animated: true });

      // Rounded cap lives inside sticky-header-expand-pan so dragging the handle uses the same 1:1 gesture
      const roundedCapInsidePan = getStickyExpandPan().find(
        (n) => n.props?.testID === 'sticky-sheet-rounded-cap'
      );
      assert.ok(roundedCapInsidePan, 'sticky-sheet-rounded-cap must be inside sticky-header-expand-pan');

      // Bottom-sheet rounded cap + rising surface stay hidden at rest & midDetentY, track 1:1 (S - y) while descending, and stay docked (0) for y >= S
      const getCapStyle = () => flattenStyle(roundedCapInsidePan.props.style);
      const getSheetSurfaceStyle = () =>
        flattenStyle(root.find((n) => n.props?.testID === 'sheet-rising-surface').props.style);
      mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: 0 } } });
      assert.strictEqual(evalAnim(getCapStyle().opacity), 0, 'Sheet cap hidden at scrollY=0');
      mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: midDetentY } } });
      assert.strictEqual(evalAnim(getCapStyle().opacity), 0, 'Sheet cap hidden at midDetentY');
      mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: S - 80 } } });
      assert.strictEqual(getCapStyle()._transforms.translateY, 80, 'Sheet cap descends 1:1 with Letras');
      assert.strictEqual(getSheetSurfaceStyle()._transforms.translateY, 80, 'Sheet body descends 1:1 with Letras');
      mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: S * 1.5 } } });
      assert.strictEqual(evalAnim(getCapStyle().opacity), 1, 'Sheet cap visible when docked');
      assert.strictEqual(getCapStyle()._transforms.translateY, 0, 'Sheet cap stays docked while scrolling past S');

      // Drag down on Sticky Top Header from deep scroll (y = S * 1.5):
      // 1) Immediately anchors at S and tracks finger 1:1 via animated:false
      await actAsync(async () => {
        mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: S * 1.5 } } });
      });
      assert.strictEqual(roundedCapInsidePan.props.pointerEvents, 'auto');
      await actAsync(async () => {
        getStickyExpandPan().props.onHandlerStateChange({
          nativeEvent: { state: 4, translationY: 20, velocityY: 50 },
        });
      });
      assert.deepStrictEqual(scrollCalls.slice(-1)[0], { y: S - 20, animated: false });

      // 2) Continuous move tracks 1:1 toward midDetentY
      const dyToMid = Math.round(S - midDetentY);
      await actAsync(async () => {
        getStickyExpandPan().props.onGestureEvent({
          nativeEvent: { translationY: dyToMid, velocityY: 20 },
        });
      });
      assert.deepStrictEqual(scrollCalls.slice(-1)[0], { y: S - dyToMid, animated: false });

      // 3) Slow release near midDetentY parks at midDetentY
      await actAsync(async () => {
        getStickyExpandPan().props.onHandlerStateChange({
          nativeEvent: { state: 5, translationY: dyToMid, velocityY: 0 },
        });
      });
      assert.strictEqual(scrollCalls.slice(-1)[0].y, midDetentY);

      // 4) Fast downward fling from sticky header goes straight to 0 (player normal)
      await actAsync(async () => {
        mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: S } } });
        getStickyExpandPan().props.onHandlerStateChange({
          nativeEvent: { state: 4, translationY: 16, velocityY: 900 },
        });
        getStickyExpandPan().props.onHandlerStateChange({
          nativeEvent: { state: 5, translationY: 40, velocityY: 900 },
        });
      });
      assert.deepStrictEqual(scrollCalls.slice(-1)[0], { y: 0, animated: true });
    }
  } finally {
    await actAsync(async () => {
      tree.unmount();
    });
  }
});

test('Player Scroll Morph: interrupting upward fling never hijacks dismissPan and continuous return stops cleanly at top', async () => {
  const sampleTrack = {
    id: 'noden_hold_you',
    url: 'https://example.com/holdyou.m4a',
    title: 'Noden - Hold You (Lyric Video)',
    artist: 'Noden',
    artwork: 'https://example.com/holdyou.jpg',
    duration: 210,
  };

  let closedCount = 0;
  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(NowPlayingModal, {
        visible: true,
        onClose: () => {
          closedCount += 1;
        },
        track: sampleTrack,
        isPlaying: true,
        isBuffering: false,
        onTogglePlay: () => {},
        onSkipNext: () => {},
        onSkipPrevious: () => {},
        queue: [sampleTrack],
      })
    );
  });

  try {
    const root = tree.root;
    const mainScroll = root.findAll(
      (n) => n.type === 'ScrollView' && Array.isArray(n.props.snapToOffsets)
    )[0];
    const getDismissPan = () => root.find((n) => n.props?.testID === 'player-dismiss-pan');

    assert.strictEqual(getDismissPan().props.enabled, true, 'dismissPan enabled at rest y=0');

    // 1) Flick UP from y=0 -> release with upward velocity (momentum still running)
    await actAsync(async () => {
      mainScroll.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: 0 } } });
      mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: 40 } } });
      mainScroll.props.onScrollEndDrag({
        nativeEvent: { contentOffset: { y: 120 }, velocity: { y: 1.5 } },
      });
    });
    assert.strictEqual(
      getDismissPan().props.enabled,
      false,
      'dismissPan must already be disabled during upward momentum before onMomentumScrollEnd'
    );

    // 2) Interrupt momentum mid-flight and drag continuously back down to y=0:
    //    dismissPan MUST remain disabled while finger is still down at y=0
    await actAsync(async () => {
      mainScroll.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: 300 } } });
      mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: 0 } } });
    });
    assert.strictEqual(
      getDismissPan().props.enabled,
      false,
      'dismissPan must stay disabled while continuous downward drag hits y=0 before finger lift'
    );

    // 3) Once finger lifts at y=0, dismissPan re-enables cleanly for a NEW downward drag
    await actAsync(async () => {
      mainScroll.props.onScrollEndDrag({
        nativeEvent: { contentOffset: { y: 0 }, velocity: { y: -0.5 } },
      });
    });
    assert.strictEqual(
      getDismissPan().props.enabled,
      true,
      'dismissPan re-enables cleanly once finger lifts at y=0'
    );

    // 4) Parked at midDetentY -> top header remains interactive and tapping Minimize directly calls onClose cleanly
    const midY = mainScroll.props.snapToOffsets[1];
    await actAsync(async () => {
      mainScroll.props.onScrollBeginDrag({ nativeEvent: { contentOffset: { y: 0 } } });
      mainScroll.props.onScroll({ nativeEvent: { contentOffset: { y: midY } } });
      mainScroll.props.onScrollEndDrag({
        nativeEvent: { contentOffset: { y: midY }, velocity: { y: 0 } },
      });
    });
    const topHeaderAtMid = root.find((n) => n.type === 'View' && n.props.testID === 'hero-top-header');
    assert.strictEqual(
      topHeaderAtMid.props.pointerEvents,
      'box-none',
      'Top header must remain interactive (Minimizar / Mais opções) while parked at midDetentY'
    );
    const minimizeBtn = root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Minimizar player'
    );
    await actAsync(async () => {
      minimizeBtn.props.onPress();
    });
    assert.strictEqual(closedCount, 1, 'Tapping Minimize while parked at midDetentY must directly minimize the player');
  } finally {
    await actAsync(async () => {
      tree.unmount();
    });
  }
});

test('Player no cold start: sugestões e artista carregam quando a fonte fica pronta depois da faixa restaurada', async () => {
  const api = require('../services/api');
  const provider = require('../services/mediaProvider');
  const { setMediaProviderBootstrap } = provider;
  const { getAllText } = require('./helpers/testUtils');
  const originals = {
    getRelatedTracks: api.getRelatedTracks,
    getArtistProfile: api.getArtistProfile,
  };
  const prevProvider = provider.getMediaProvider();
  const calls = { related: 0, artist: 0 };
  let tree;
  try {
    // Como no app real: sem bootstrap, a fonte só existe depois que a WebView avisa que está pronta
    setMediaProviderBootstrap(null);
    provider.resetMediaProvider();
    provider.setMediaProviderBooting(true);
    api.getRelatedTracks = async () => {
      calls.related += 1;
      provider.getMediaProvider();
      return [
        { id: 'sug_1', title: 'Sugestão Um', artist: 'Outra Artista', duration: 120, formattedDuration: '2:00', thumbnailUrl: '' },
      ];
    };
    api.getArtistProfile = async (name) => {
      calls.artist += 1;
      provider.getMediaProvider();
      return { channelId: 'UC_restaurado', name, subscriberCount: '3 mil inscritos', topTracks: [], albums: [], singles: [], relatedArtists: [] };
    };

    const element = () =>
      React.createElement(NowPlayingModal, {
        visible: true,
        onClose: () => {},
        track: { id: 'restaurada', title: 'Faixa Restaurada', artist: 'Artista Restaurado', duration: 200 },
        isPlaying: false,
        isBuffering: false,
        onTogglePlay: () => {},
      });
    await actAsync(async () => {
      tree = renderer.create(element());
    });
    assert.deepStrictEqual(calls, { related: 0, artist: 0 }, 'não busca antes de a fonte estar pronta');
    const { TrackRowSkeleton } = require('../components/TrackRowSkeleton');
    assert.ok(tree.root.findAllByType(TrackRowSkeleton).length > 0, 'mostra carregando enquanto a fonte inicia');

    await actAsync(async () => {
      provider.registerMediaProvider(prevProvider);
    });
    assert.deepStrictEqual(calls, { related: 1, artist: 1 });
    assert.ok(getAllText(tree.root).includes('Sugestão Um'));

    // Nova notificação da fonte para a mesma faixa não repete a busca
    await actAsync(async () => {
      provider.resetMediaProvider();
    });
    await actAsync(async () => {
      provider.registerMediaProvider(prevProvider);
    });
    assert.deepStrictEqual(calls, { related: 1, artist: 1 });
    assert.ok(getAllText(tree.root).includes('Sugestão Um'));
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
    Object.assign(api, originals);
    provider.setMediaProviderBooting(false);
    provider.registerMediaProvider(prevProvider);
  }
});

test('Player Scroll Morph: sem sugestões, o conteúdo ainda permite rolar até o fim do recolhimento', async () => {
  const api = require('../services/api');
  const originalRelated = api.getRelatedTracks;
  api.getRelatedTracks = async () => [];
  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(NowPlayingModal, {
          visible: true,
          onClose: () => {},
          track: { id: 'curta', title: 'Faixa Curta', artist: 'Artista', duration: 200 },
          isPlaying: false,
          isBuffering: false,
          onTogglePlay: () => {},
        })
      );
    });
    const scroll = tree.root.findAll((n) => Array.isArray(n.props.snapToOffsets) && n.props.onMomentumScrollEnd)[0];
    const collapse = scroll.props.snapToOffsets[scroll.props.snapToOffsets.length - 1];
    const scrollHeight = 900;
    await actAsync(async () => {
      scroll.props.onLayout({ nativeEvent: { layout: { height: scrollHeight } } });
    });
    const updated = tree.root.findAll((n) => Array.isArray(n.props.snapToOffsets) && n.props.onMomentumScrollEnd)[0];
    const finalCollapse = updated.props.snapToOffsets[updated.props.snapToOffsets.length - 1];
    const { minHeight } = flattenStyle(updated.props.contentContainerStyle);
    assert.ok(collapse > 0);
    assert.ok(
      minHeight - scrollHeight >= finalCollapse,
      `rolagem máxima ${minHeight - scrollHeight} precisa alcançar ${finalCollapse}`
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
    api.getRelatedTracks = originalRelated;
  }
});
