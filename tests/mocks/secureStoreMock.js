// tests/mocks/secureStoreMock.js
const store = new Map();

function resetSecureStore() {
  store.clear();
}

function getAllSecureStoreEntries() {
  return Object.fromEntries(store.entries());
}

module.exports = {
  __esModule: true,
  WHEN_UNLOCKED: 'WHEN_UNLOCKED',
  AFTER_FIRST_UNLOCK: 'AFTER_FIRST_UNLOCK',
  ALWAYS: 'ALWAYS',
  WHEN_PASSCODE_SET_THIS_DEVICE_ONLY: 'WHEN_PASSCODE_SET_THIS_DEVICE_ONLY',
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  ALWAYS_THIS_DEVICE_ONLY: 'ALWAYS_THIS_DEVICE_ONLY',
  isAvailableAsync: async () => true,
  getItemAsync: async (key) => (store.has(key) ? store.get(key) : null),
  setItemAsync: async (key, value) => {
    store.set(key, String(value));
  },
  deleteItemAsync: async (key) => {
    store.delete(key);
  },
  __reset: resetSecureStore,
  __getAll: getAllSecureStoreEntries,
  __store: store,
};
