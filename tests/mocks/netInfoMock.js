// tests/mocks/netInfoMock.js

const DEFAULT_STATE = {
  type: 'wifi',
  isConnected: true,
  isInternetReachable: true,
  details: {
    isConnectionExpensive: false,
    cellularGeneration: null,
  },
};

let currentState = { ...DEFAULT_STATE, details: { ...DEFAULT_STATE.details } };
const listeners = new Set();

const netInfoMock = {
  __esModule: true,
  fetch: async () => ({
    ...currentState,
    details: currentState.details ? { ...currentState.details } : null,
  }),
  addEventListener: (listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  configure: () => {},
  __emitNetInfoState: (partial) => {
    currentState = {
      ...currentState,
      ...partial,
      details:
        partial && 'details' in partial
          ? partial.details
          : currentState.details,
    };
    const snapshot = {
      ...currentState,
      details: currentState.details ? { ...currentState.details } : null,
    };
    for (const listener of Array.from(listeners)) {
      try {
        listener(snapshot);
      } catch {
        // ignore listener errors in tests
      }
    }
    return snapshot;
  },
  __getState: () => ({ ...currentState }),
  __resetState: () => {
    currentState = { ...DEFAULT_STATE, details: { ...DEFAULT_STATE.details } };
    listeners.clear();
  },
};

netInfoMock.default = netInfoMock;

module.exports = netInfoMock;
