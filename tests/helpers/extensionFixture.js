// tests/helpers/extensionFixture.js — Fixture autocontido de manifesto + bundle para testes de sandbox/backup
const crypto = require('crypto');

const TEST_EXTENSION_BUNDLE = [
  '(function(){',
  '"use strict";',
  'var provider = {',
  '  id: "sonary-test-provider",',
  '  extractDirectMediaId: function(input) {',
  '    if (typeof input !== "string") return null;',
  '    var m = input.match(/(?:youtu\\.be\\/|v=)([a-zA-Z0-9_-]{11})/);',
  '    return m ? m[1] : null;',
  '  },',
  '  hasLetterboxArtwork: function(uri) {',
  '    return Boolean(uri && /(?:hqdefault|sddefault)\\.jpg/i.test(uri));',
  '  },',
  '  reconcileStreamMetadata: function(track, stream) {',
  '    var nextArtist = String((stream && stream.artist) || (track && track.artist) || "").replace(/\\s*-\\s*Topic$/i, "").trim();',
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

const TEST_EXTENSION_MANIFEST = {
  schemaVersion: 1,
  id: 'sonary-ytm-provider',
  name: 'Sonary Media Provider',
  version: '1.0.26',
  description: 'Fonte de músicas para busca, catálogo, rádio e reprodução online no Sonary.',
  repo: 'https://github.com/appsonary/media_provider',
  entry: './bundle.js',
  sha256: TEST_EXTENSION_SHA256,
  allowedHosts: [
    'www.youtube.com',
    'music.youtube.com',
    '*.googlevideo.com',
  ],
  syncRules: {
    mediaIdPattern: '^[a-zA-Z0-9_-]{11}$',
    directLinkHosts: [
      'youtube.com',
      'www.youtube.com',
      'm.youtube.com',
      'music.youtube.com',
      'youtu.be',
      'www.youtu.be',
    ],
    letterboxThumbSubstrings: ['hqdefault.jpg', 'sddefault.jpg'],
    fallbackArtworkTemplate: 'https://i.ytimg.com/vi/{id}/hqdefault.jpg',
    stripArtistSuffixes: ['- Topic', 'VEVO', '(VEVO)', '[Topic]'],
    syntheticArtistNames: [
      'Release - Topic',
      'Various Artists - Topic',
      'Vários Artistas - Topic',
    ],
    versionSuffixes: [
      'a colors show',
      'colors show',
      'tiny desk',
      'tiny desk concert',
      'live lounge',
    ],
  },
};

function getTestExtensionFixture() {
  return {
    manifest: JSON.parse(JSON.stringify(TEST_EXTENSION_MANIFEST)),
    bundle: TEST_EXTENSION_BUNDLE,
  };
}

module.exports = {
  TEST_EXTENSION_BUNDLE,
  TEST_EXTENSION_MANIFEST,
  TEST_EXTENSION_SHA256,
  getTestExtensionFixture,
};
