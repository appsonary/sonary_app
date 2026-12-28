// tests/setup.js
const Module = require('module');
const path = require('path');
const React = require('react');

// Register Babel compiler for JSX & TypeScript
require('@babel/register')({
  presets: [
    ['@babel/preset-env', { targets: { node: 'current' } }],
    ['@babel/preset-react', { runtime: 'automatic' }],
    '@babel/preset-typescript',
  ],
  extensions: ['.ts', '.tsx', '.js', '.jsx'],
  ignore: [/node_modules/],
});

// Ensure .tsx and .ts have precedence over .json on Windows (prevents App -> app.json collision)
if (require.extensions['.json']) {
  const jsonHandler = require.extensions['.json'];
  delete require.extensions['.json'];
  require.extensions['.json'] = jsonHandler;
}

// Stub static image/asset imports for Node tests (matches Metro numeric asset IDs)
for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
  require.extensions[ext] = (mod) => {
    mod.exports = 1;
  };
}

const rnMock = require('./mocks/reactNativeMock');
const tpMock = require('./mocks/trackPlayerMock');
const sqliteMock = require('./mocks/sqliteMock');
const fileSystemMock = require('./mocks/fileSystemMock');
const netInfoMock = require('./mocks/netInfoMock');
const secureStoreMock = require('./mocks/secureStoreMock');
const googleSignInMock = require('./mocks/googleSignInMock');

const LucideProxy = new Proxy(
  {},
  {
    get: (target, prop) => {
      if (prop === '__esModule') return true;
      if (prop === 'default') return LucideProxy;
      const IconMock = (props) =>
        React.createElement('LucideIcon', { name: String(prop), ...props });
      IconMock.displayName = `LucideIcon(${String(prop)})`;
      return IconMock;
    },
  }
);

const VectorIconsProxy = new Proxy(
  {},
  {
    get: (target, prop) => {
      if (prop === '__esModule') return true;
      if (prop === 'default') return VectorIconsProxy;
      const VectorIconMock = (props) =>
        React.createElement('VectorIcon', { family: String(prop), ...props });
      VectorIconMock.displayName = `VectorIcon(${String(prop)})`;
      return VectorIconMock;
    },
  }
);

const sharedSkiaNamespace = {};
const originalLoad = Module._load;

Module._load = function (request, parent, isMain) {
  if (request === 'react-native') {
    return rnMock;
  }
  if (request === 'react-native-track-player') {
    return tpMock;
  }
  if (request === 'expo-sqlite') {
    return sqliteMock;
  }
  if (request === 'expo-file-system') {
    return fileSystemMock;
  }
  if (request === '@react-native-community/netinfo') {
    return netInfoMock;
  }
  if (request === 'expo-secure-store') {
    return secureStoreMock;
  }
  if (request === '@react-native-google-signin/google-signin') {
    return googleSignInMock;
  }
  if (request === 'lucide-react-native') {
    return LucideProxy;
  }
  if (request === '@expo/vector-icons') {
    return VectorIconsProxy;
  }
  if (request === 'expo-status-bar') {
    return {
      StatusBar: (props) => React.createElement('ExpoStatusBar', props, null),
    };
  }
  if (request === 'expo-image') {
    return {
      Image: (props) => React.createElement('ExpoImage', props, props.children),
    };
  }
  if (request === '@shopify/react-native-skia') {
    const createSkiaComp = (name) => (props) =>
      React.createElement('SkiaElement', { tag: name, ...props }, props.children);
    return {
      __esModule: true,
      Canvas: (props) => React.createElement('SkiaCanvas', props, props.children),
      Fill: createSkiaComp('Fill'),
      FractalNoise: createSkiaComp('FractalNoise'),
      Group: createSkiaComp('Group'),
      Image: createSkiaComp('Image'),
      Blur: createSkiaComp('Blur'),
      Rect: createSkiaComp('Rect'),
      LinearGradient: createSkiaComp('LinearGradient'),
      Skia: sharedSkiaNamespace,
      useImage: (uri) => React.useMemo(() => (uri ? { __mockSkImage: true, uri } : null), [uri]),
      vec: (x = 0, y = 0) => ({ x, y }),
    };
  }
  if (request === 'expo-linear-gradient') {
    return {
      LinearGradient: (props) => React.createElement('LinearGradient', props, props.children),
    };
  }
  if (request === 'expo-image-picker') {
    return {
      MediaTypeOptions: { Images: 'Images', Videos: 'Videos', All: 'All' },
      requestMediaLibraryPermissionsAsync: (...args) =>
        global.__imagePickerMock?.requestMediaLibraryPermissionsAsync
          ? global.__imagePickerMock.requestMediaLibraryPermissionsAsync(...args)
          : Promise.resolve({ status: 'granted', granted: true }),
      launchImageLibraryAsync: (...args) =>
        global.__imagePickerMock?.launchImageLibraryAsync
          ? global.__imagePickerMock.launchImageLibraryAsync(...args)
          : Promise.resolve({ canceled: true, assets: null }),
    };
  }
  if (request === 'expo-image-manipulator') {
    return {
      SaveFormat: { JPEG: 'jpeg', PNG: 'png', WEBP: 'webp' },
      FlipType: { Horizontal: 'horizontal', Vertical: 'vertical' },
      manipulateAsync: (...args) =>
        global.__imageManipulatorMock?.manipulateAsync
          ? global.__imageManipulatorMock.manipulateAsync(...args)
          : Promise.resolve({
              uri: args[0] ? `${args[0]}.manipulated.jpg` : 'file:///tmp/manipulated.jpg',
              width: 600,
              height: 600,
            }),
    };
  }
  if (request === 'expo-notifications') {
    return require('./mocks/notificationsMock');
  }
  if (request === 'expo-web-browser') {
    return {
      openBrowserAsync: (...args) =>
        global.__webBrowserMock?.openBrowserAsync
          ? global.__webBrowserMock.openBrowserAsync(...args)
          : Promise.resolve({ type: 'opened' }),
    };
  }
  if (request === 'expo-document-picker') {
    return {
      getDocumentAsync: (...args) =>
        global.__documentPickerMock?.getDocumentAsync
          ? global.__documentPickerMock.getDocumentAsync(...args)
          : Promise.resolve({ canceled: true, assets: null }),
    };
  }
  if (request === 'expo-sharing') {
    return {
      isAvailableAsync: (...args) =>
        global.__sharingMock?.isAvailableAsync
          ? global.__sharingMock.isAvailableAsync(...args)
          : Promise.resolve(true),
      shareAsync: (...args) =>
        global.__sharingMock?.shareAsync
          ? global.__sharingMock.shareAsync(...args)
          : Promise.resolve(),
    };
  }
  if (request === 'react-native-gesture-handler') {
    const createMockPanGesture = () => {
      const state = {
        enabled: true,
        handlers: {},
      };
      const api = {
        _state: state,
        enabled: (val) => {
          state.enabled = val;
          return api;
        },
        minDistance: () => api,
        activeOffsetY: () => api,
        activeOffsetX: () => api,
        failOffsetX: () => api,
        failOffsetY: () => api,
        onBegin: (cb) => {
          state.handlers.onBegin = cb;
          return api;
        },
        onStart: (cb) => {
          state.handlers.onStart = cb;
          return api;
        },
        onUpdate: (cb) => {
          state.handlers.onUpdate = cb;
          return api;
        },
        onEnd: (cb) => {
          state.handlers.onEnd = cb;
          return api;
        },
        onFinalize: (cb) => {
          state.handlers.onFinalize = cb;
          return api;
        },
      };
      return api;
    };

    return {
      GestureHandlerRootView: (props) =>
        React.createElement('GestureHandlerRootView', props, props.children),
      GestureDetector: (props) =>
        React.createElement('GestureDetector', props, props.children),
      Gesture: {
        Pan: createMockPanGesture,
      },
      PanGestureHandler: React.forwardRef((props, ref) =>
        React.createElement('PanGestureHandler', { ...props, ref }, props.children)
      ),
      NativeViewGestureHandler: React.forwardRef((props, ref) =>
        React.createElement('NativeViewGestureHandler', { ...props, ref }, props.children)
      ),
      ScrollView: React.forwardRef((props, ref) =>
        React.createElement('ScrollView', { ...props, ref }, props.children)
      ),
      State: {
        UNDETERMINED: 0,
        FAILED: 1,
        BEGAN: 2,
        CANCELLED: 3,
        ACTIVE: 4,
        END: 5,
      },
    };
  }
  if (request === 'react-native-reanimated') {
    return {
      __esModule: true,
      default: {
        View: rnMock.View,
        Text: rnMock.Text,
        ScrollView: rnMock.ScrollView,
        createAnimatedComponent: (Comp) => Comp,
      },
      useSharedValue: (val) => {
        const ref = React.useRef(null);
        if (!ref.current) {
          ref.current = { value: val };
        }
        return ref.current;
      },
      useAnimatedStyle: (fn) => {
        const fnRef = React.useRef(fn);
        fnRef.current = fn;
        const styleRef = React.useRef(null);
        if (!styleRef.current) {
          styleRef.current = new Proxy(
            {},
            {
              get: (_target, prop) => fnRef.current()?.[prop],
              has: (_target, prop) => prop in (fnRef.current() || {}),
              ownKeys: () => Object.keys(fnRef.current() || {}),
              getOwnPropertyDescriptor: (_target, prop) => {
                const obj = fnRef.current() || {};
                if (prop in obj) {
                  return { enumerable: true, configurable: true, value: obj[prop] };
                }
                return undefined;
              },
            }
          );
        }
        return styleRef.current;
      },
      useDerivedValue: (fn) => {
        const fnRef = React.useRef(fn);
        fnRef.current = fn;
        const derivedRef = React.useRef(null);
        if (!derivedRef.current) {
          derivedRef.current = {
            get value() {
              return fnRef.current();
            },
          };
        }
        return derivedRef.current;
      },
      useAnimatedReaction: () => {},
      useAnimatedRef: () => {
        const ref = React.useRef(null);
        if (!ref.current) {
          // Igual ao Reanimated real: NÃO zera .current quando a view desmonta
          const animatedRef = (node) => {
            if (node) animatedRef.current = node;
          };
          animatedRef.current = null;
          ref.current = animatedRef;
        }
        return ref.current;
      },
      scrollTo: (animatedRef, x, y, animated) => {
        animatedRef?.current?.scrollTo?.({ x, y, animated });
      },
      useAnimatedScrollHandler: (handlers) => (event) => {
        const payload = event?.nativeEvent ?? event;
        if (typeof handlers === 'function') {
          handlers(payload);
        } else {
          handlers?.onScroll?.(payload);
        }
      },
      useFrameCallback: (callback, autostart = true) => {
        const cbRef = React.useRef(callback);
        cbRef.current = callback;
        const intervalRef = React.useRef(null);
        const firstTsRef = React.useRef(0);
        const lastTsRef = React.useRef(0);
        const controllerRef = React.useRef(null);

        if (!controllerRef.current) {
          const stop = () => {
            if (intervalRef.current) {
              clearInterval(intervalRef.current);
              intervalRef.current = null;
            }
            firstTsRef.current = 0;
            lastTsRef.current = 0;
          };
          controllerRef.current = {
            callbackId: 1,
            isActive: Boolean(autostart),
            setActive: (active) => {
              const next = Boolean(active);
              controllerRef.current.isActive = next;
              if (next) {
                if (!intervalRef.current) {
                  firstTsRef.current = Date.now();
                  lastTsRef.current = firstTsRef.current;
                  intervalRef.current = setInterval(() => {
                    const now = Date.now();
                    const dt = Math.max(16, now - lastTsRef.current);
                    lastTsRef.current = now;
                    cbRef.current({
                      timestamp: now,
                      timeSincePreviousFrame: dt,
                      timeSinceFirstFrame: now - firstTsRef.current,
                    });
                  }, 16);
                  if (typeof intervalRef.current.unref === 'function') {
                    intervalRef.current.unref();
                  }
                }
              } else {
                stop();
              }
            },
          };
        }

        React.useEffect(() => {
          if (autostart) {
            controllerRef.current.setActive(true);
          }
          return () => {
            controllerRef.current.setActive(false);
          };
        }, [autostart]);

        return controllerRef.current;
      },
      cancelAnimation: () => {},
      runOnJS: (fn) => (...args) => fn(...args),
      runOnUI: (fn) => (...args) => fn(...args),
      withTiming: (val, _config, cb) => {
        if (typeof cb === 'function') cb(true);
        return val;
      },
      withSpring: (val, _config, cb) => {
        if (typeof cb === 'function') cb(true);
        return val;
      },
    };
  }
  if (request === 'react-native-webview') {
    const MockWebView = React.forwardRef((props, ref) => {
      React.useImperativeHandle(ref, () => ({
        injectJavaScript: (code) => {
          global.__sonaryWebViewMock?.onInjectJavaScript?.(code, props);
        },
        postMessage: (data) => {
          global.__sonaryWebViewMock?.onPostMessage?.(data, props);
        },
        reload: () => {},
      }));
      return React.createElement('WebView', props, props.children);
    });
    MockWebView.displayName = 'WebView';
    return {
      __esModule: true,
      default: MockWebView,
      WebView: MockWebView,
    };
  }
  if (request === 'react-native-svg') {
    return new Proxy(
      {},
      {
        get: (target, prop) => {
          if (prop === '__esModule') return true;
          return (props) => React.createElement('SvgElement', { tag: String(prop), ...props });
        },
      }
    );
  }

  return originalLoad.apply(this, arguments);
};

// Global test flags & helper: flush microtasks and timeouts
global.__SONARY_SKIP_BOOT_WARMUP__ = true;
// Banco vazio é instalação nova: sem isto o onboarding cobriria o App em todos os testes
global.__SONARY_SKIP_ONBOARDING__ = true;
global.__SONARY_POST_PLAY_DELAY_MS__ = 0;
global.flushPromises = () => new Promise((resolve) => setTimeout(resolve, 0));

// Fail fast on unmocked network calls so CI/offline test runs never hit live external APIs
global.fetch = function blockedTestFetch(url) {
  return Promise.reject(new Error(`[test] Unmocked fetch blocked: ${String(url)}`));
};

// Harness somente para testes do core (o app real em services/providerBootstrap.ts NÃO importa nenhum provedor)
// Carrega providerBootstrap antes para que o bootstrap de teste não seja sobrescrito por setMediaProviderBootstrap(null)
require('../services/providerBootstrap');
const {
  getMediaProviderHooks,
  hasRegisteredMediaProvider,
  registerMediaProvider,
  setMediaProviderBootstrap,
} = require('../services/mediaProvider');
const { createMockMediaProvider } = require('./mocks/mockMediaProvider');

setMediaProviderBootstrap(() => {
  if (!hasRegisteredMediaProvider()) {
    registerMediaProvider(createMockMediaProvider(getMediaProviderHooks()));
  }
});
