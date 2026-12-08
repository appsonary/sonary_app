// tests/mocks/googleSignInMock.js
const statusCodes = Object.freeze({
  SIGN_IN_CANCELLED: 'SIGN_IN_CANCELLED',
  IN_PROGRESS: 'IN_PROGRESS',
  PLAY_SERVICES_NOT_AVAILABLE: 'PLAY_SERVICES_NOT_AVAILABLE',
  SIGN_IN_REQUIRED: 'SIGN_IN_REQUIRED',
});

let configuredParams = null;
let signInHandler = async () => ({
  type: 'success',
  data: {
    idToken: 'mock-google-id-token',
    serverAuthCode: null,
    scopes: ['email', 'profile'],
    user: {
      id: 'google-uid-1',
      name: 'Usuário Teste',
      email: 'teste@gmail.com',
      photo: 'https://example.com/avatar.jpg',
      familyName: 'Teste',
      givenName: 'Usuário',
    },
  },
});
let hasPlayServicesHandler = async () => true;
let signOutCalls = 0;
let revokeAccessCalls = 0;

const GoogleSignin = {
  configure: (params) => {
    configuredParams = params ? { ...params } : {};
  },
  hasPlayServices: async (params) => hasPlayServicesHandler(params),
  signIn: async (params) => signInHandler(params),
  signOut: async () => {
    signOutCalls += 1;
    return null;
  },
  revokeAccess: async () => {
    revokeAccessCalls += 1;
    return null;
  },
};

function isSuccessResponse(response) {
  return Boolean(response && response.type === 'success');
}

function isCancelledResponse(response) {
  return Boolean(response && response.type === 'cancelled');
}

function isErrorWithCode(error) {
  return Boolean(error && typeof error === 'object' && typeof error.code === 'string');
}

function __reset() {
  configuredParams = null;
  signOutCalls = 0;
  revokeAccessCalls = 0;
  hasPlayServicesHandler = async () => true;
  signInHandler = async () => ({
    type: 'success',
    data: {
      idToken: 'mock-google-id-token',
      serverAuthCode: null,
      scopes: ['email', 'profile'],
      user: {
        id: 'google-uid-1',
        name: 'Usuário Teste',
        email: 'teste@gmail.com',
        photo: 'https://example.com/avatar.jpg',
        familyName: 'Teste',
        givenName: 'Usuário',
      },
    },
  });
}

function __setSignInHandler(fn) {
  signInHandler = fn;
}

function __setHasPlayServicesHandler(fn) {
  hasPlayServicesHandler = fn;
}

function __getState() {
  return {
    configuredParams,
    signOutCalls,
    revokeAccessCalls,
  };
}

module.exports = {
  __esModule: true,
  GoogleSignin,
  statusCodes,
  isSuccessResponse,
  isCancelledResponse,
  isErrorWithCode,
  __reset,
  __setSignInHandler,
  __setHasPlayServicesHandler,
  __getState,
};
