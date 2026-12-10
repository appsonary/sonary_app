// tests/mocks/mockMediaProvider.js — Provedor mock leve e neutro para a suíte do core (sem dependência externa)

const MEDIA_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
const DIRECT_LINK_HOSTS = new Set([
  'media.example.com',
  'www.media.example.com',
  'short.example.com',
]);

function extractDirectMediaId(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (!DIRECT_LINK_HOSTS.has(host)) return null;
    const paramId = parsed.searchParams.get('id') || parsed.searchParams.get('v') || '';
    if (MEDIA_ID_RE.test(paramId)) return paramId;
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 1 && MEDIA_ID_RE.test(segments[0])) return segments[0];
    if (segments.length >= 2 && MEDIA_ID_RE.test(segments[1])) return segments[1];
    return null;
  } catch {
    return null;
  }
}

function createMockMediaProvider(hooks) {
  return {
    id: 'mock-media-provider',
    extractDirectMediaId,
    hasLetterboxArtwork(uri) {
      return Boolean(uri && /(?:thumb_4x3|letterbox_sd)\.jpg/i.test(uri));
    },
    resolveFallbackArtworkUrl(mediaId) {
      if (!mediaId || mediaId.startsWith('local_') || !MEDIA_ID_RE.test(mediaId)) {
        return null;
      }
      return `https://img.example.com/media/${mediaId}/thumb_4x3.jpg`;
    },
    normalizeArtistLabel(rawArtist) {
      const cleaned = String(rawArtist || '')
        .replace(/\s*(?:-\s*Auto|\[Auto\]|\(OfficialChannel\)|OfficialChannel)\s*$/i, '')
        .trim();
      if (/^(?:Release|Various Artists|Vários Artistas)$/i.test(cleaned)) return '';
      return cleaned;
    },
    isProviderVersionSuffix(suffix) {
      return /^(?:studio session|acoustic session|live session)$/i.test(
        String(suffix || '').trim()
      );
    },
    reconcileStreamMetadata(track, stream) {
      const isGeneric = (v) =>
        !v || /^(?:artista(?:\s+desconhecido)?|unknown(?:\s+artist)?|various artists|v[aá]rios artistas|release\s*-\s*auto)$/i.test(v);
      const cleanArtist = (v) =>
        String(v || '')
          .replace(/\s*-\s*Auto$/i, '')
          .trim();
      const curTitle = String(track?.title || '').trim();
      const curArtist = cleanArtist(track?.artist);
      const streamTitle = String(stream?.title || '').trim();
      const streamArtist = cleanArtist(stream?.artist);
      const nextTitle = curTitle || streamTitle || 'Música';
      const nextArtist = !isGeneric(curArtist)
        ? curArtist
        : !isGeneric(streamArtist)
          ? streamArtist
          : curArtist || streamArtist || 'Artista';
      return {
        title: nextTitle,
        artist: nextArtist,
        titleChanged: Boolean(nextTitle && nextTitle !== curTitle),
        artistChanged: Boolean(nextArtist && nextArtist !== String(track?.artist || '').trim()),
      };
    },
    async searchTracksPage(query, options) {
      const mockedSearch = hooks?.getSearchTracks?.();
      const mockedArtists = hooks?.getSearchArtists?.();
      const tracks = mockedSearch ? await mockedSearch(query) : [];
      const artists = mockedArtists ? await mockedArtists(query, 12) : undefined;
      return {
        tracks,
        ...(artists ? { artists } : {}),
        continuationToken: options?.continuationToken ? null : null,
      };
    },
    async searchTracks(query) {
      const mockedSearch = hooks?.getSearchTracks?.();
      return mockedSearch ? await mockedSearch(query) : [];
    },
    async searchArtists(query, limit) {
      const mockedArtists = hooks?.getSearchArtists?.();
      return mockedArtists ? await mockedArtists(query, limit) : [];
    },
    async getAudioStream(mediaId) {
      const mockedStream = hooks?.getAudioStream?.();
      if (mockedStream) return await mockedStream(mediaId);
      return {
        videoId: mediaId,
        title: `Track ${mediaId}`,
        artist: 'Mock Artist',
        duration: 180,
        thumbnailUrl: `https://cdn.example.com/${mediaId}.jpg`,
        streamUrl: `https://cdn.example.com/${mediaId}.m4a`,
        mimeType: 'audio/mp4',
        format: 'm4a',
        bitrate: 131072,
        userAgent: 'SonaryTest/1.0',
        headers: { 'User-Agent': 'SonaryTest/1.0' },
      };
    },
    invalidateStreamCache() {},
    async warmUp() {},
    async getRelatedTracks(mediaId, trackTitle, trackArtist) {
      const mockedRelated = hooks?.getRelatedTracks?.();
      return mockedRelated ? await mockedRelated(mediaId, trackTitle, trackArtist) : [];
    },
    async getRelatedContent(mediaId, trackTitle, trackArtist) {
      const relatedTracks = await this.getRelatedTracks(mediaId, trackTitle, trackArtist);
      return { videoId: mediaId, relatedTracks };
    },
    async getTrackRadio(mediaId, _token, trackTitle, trackArtist) {
      const tracks = await this.getRelatedTracks(mediaId, trackTitle, trackArtist);
      return { seedId: mediaId, title: trackTitle || 'Rádio', tracks };
    },
    async getArtistRadio(artistName) {
      const tracks = await this.searchTracks(artistName);
      return { seedId: artistName, title: `Rádio de ${artistName}`, tracks };
    },
    async getArtistTopTracks() {
      return [];
    },
    async getArtistProfile(artistName, channelId) {
      return {
        name: artistName,
        channelId,
        avatarUrl: '',
        topTracks: [],
        albums: [],
        singles: [],
      };
    },
    async getAlbumDetail(browseId, fallbackMeta) {
      return {
        browseId,
        title: fallbackMeta?.title || 'Álbum',
        artist: fallbackMeta?.artist || 'Artista',
        type: fallbackMeta?.type || 'album',
        thumbnailUrl: fallbackMeta?.thumbnailUrl || '',
        trackCount: 0,
        totalDuration: 0,
        tracks: [],
      };
    },
    clearArtistAndAlbumCaches() {},
  };
}

module.exports = {
  createMockMediaProvider,
};
