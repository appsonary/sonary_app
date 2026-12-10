// tests/helpers/extensionFixture.js — Fixture autocontido de manifesto + bundle para testes de sandbox/backup
const crypto = require('crypto');

const TEST_EXTENSION_BUNDLE = [
  '(function(){',
  '"use strict";',
  'var provider = {',
  '  id: "sonary-test-provider",',
  '  extractDirectMediaId: function(input) {',
  '    if (typeof input !== "string") return null;',
  '    var m = input.match(/(?:short\\.example\\.com\\/|track\\/|id=)([a-zA-Z0-9_-]{11})/);',
  '    return m ? m[1] : null;',
  '  },',
  '  hasLetterboxArtwork: function(uri) {',
  '    return Boolean(uri && /(?:thumb_4x3|letterbox_sd)\\.jpg/i.test(uri));',
  '  },',
  '  reconcileStreamMetadata: function(track, stream) {',
  '    var nextArtist = String((stream && stream.artist) || (track && track.artist) || "").replace(/\\s*-\\s*Auto$/i, "").trim();',
  '    var nextTitle = String((stream && stream.title) || (track && track.title) || "").trim();',
  '    return {',
  '      title: nextTitle,',
  '      artist: nextArtist,',
  '      titleChanged: nextTitle !== String((track && track.title) || ""),',
  '      artistChanged: nextArtist !== String((track && track.artist) || "")',
  '    };',
  '  },',
  '  searchTracks: async function() { return []; },',
  '  searchTracksPage: async function() { return { tracks: [], continuationToken: null }; },',
  '  searchArtists: async function() { return []; },',
  '  getAudioStream: async function(id) { return { videoId: id, title: "T", artist: "A", duration: 180, thumbnailUrl: "", streamUrl: "https://cdn.example.com/" + id + ".m4a", mimeType: "audio/mp4", format: "m4a", bitrate: 128000 }; },',
  '  invalidateStreamCache: function() {},',
  '  getRelatedTracks: async function() { return []; },',
  '  getRelatedContent: async function(id) { return { videoId: id, relatedTracks: [] }; },',
  '  getTrackRadio: async function(id) { return { seedId: id, title: "Radio", tracks: [] }; },',
  '  getArtistRadio: async function(name) { return { seedId: name, title: "Radio", tracks: [] }; },',
  '  getArtistTopTracks: async function() { return []; },',
  '  getArtistProfile: async function(name) { return { name: name, avatarUrl: "", topTracks: [], albums: [], singles: [] }; },',
  '  getAlbumDetail: async function(id) { return { browseId: id, title: "Album", artist: "Artist", type: "album", thumbnailUrl: "", trackCount: 0, totalDuration: 0, tracks: [] }; },',
  '  clearArtistAndAlbumCaches: function() {}',
  '};',
  'if (typeof globalThis.__SONARY_REGISTER_PROVIDER__ === "function") {',
  '  globalThis.__SONARY_REGISTER_PROVIDER__(provider);',
  '}',
  '})();',
  '',
].join('\n');

const TEST_EXTENSION_SHA256 = crypto
  .createHash('sha256')
  .update(TEST_EXTENSION_BUNDLE, 'utf8')
  .digest('hex');

const TEST_EXTENSION_MANIFEST_URL =
  'https://raw.githubusercontent.com/example-org/example-provider/main/dist/manifest.json';
const TEST_EXTENSION_BUNDLE_URL =
  'https://raw.githubusercontent.com/example-org/example-provider/main/dist/bundle.js';

const TEST_EXTENSION_MANIFEST = {
  schemaVersion: 1,
  id: 'sonary-example-provider',
  name: 'Sonary Example Provider',
  version: '1.0.26',
  description: 'Fonte de músicas de exemplo para testes da sandbox no Sonary.',
  repo: 'https://github.com/example-org/example-provider',
  entry: './bundle.js',
  sha256: TEST_EXTENSION_SHA256,
  allowedHosts: [
    'api.example.com',
    'media.example.com',
    '*.stream-cdn.example.com',
  ],
  syncRules: {
    mediaIdPattern: '^[a-zA-Z0-9_-]{11}$',
    directLinkHosts: [
      'media.example.com',
      'www.media.example.com',
      'short.example.com',
    ],
    directLinkQueryParams: ['id', 'v'],
    directLinkPathPrefixes: ['track', 'embed', 'live'],
    rangeParamHosts: ['*.stream-cdn.example.com'],
    letterboxThumbSubstrings: ['thumb_4x3.jpg', 'letterbox_sd.jpg'],
    fallbackArtworkTemplate: 'https://img.example.com/media/{id}/thumb_4x3.jpg',
    stripArtistSuffixes: ['- Auto', 'OfficialChannel', '[Auto]'],
    syntheticArtistNames: [
      'Release - Auto',
      'Various Artists - Auto',
      'Vários Artistas - Auto',
    ],
    versionSuffixes: [
      'studio session',
      'acoustic session',
      'live session',
    ],
  },
};

function getTestExtensionFixture() {
  return {
    manifest: JSON.parse(JSON.stringify(TEST_EXTENSION_MANIFEST)),
    bundle: TEST_EXTENSION_BUNDLE,
    manifestUrl: TEST_EXTENSION_MANIFEST_URL,
    bundleUrl: TEST_EXTENSION_BUNDLE_URL,
  };
}

module.exports = {
  TEST_EXTENSION_BUNDLE,
  TEST_EXTENSION_MANIFEST,
  TEST_EXTENSION_MANIFEST_URL,
  TEST_EXTENSION_BUNDLE_URL,
  TEST_EXTENSION_SHA256,
  getTestExtensionFixture,
};
