/**
 * Parser puro para painéis de rádio e faixas relacionadas (/youtubei/v1/next).
 */

import { TrackArtistCredit, TrackSummary } from '../../services/mediaProvider';
import {
  isValidMusicTrack,
  parseDurationToSeconds,
} from '../../services/trackMetadata';
import { upgradeYtmTrackThumbUrl } from './searchParsers';

export interface ParsedPlaylistPanel {
  tracks: TrackSummary[];
  continuationToken?: string;
  seedTitle?: string;
  seedArtist?: string;
}

export function parsePlaylistPanelItems(
  contents: any[],
  excludeId?: string
): ParsedPlaylistPanel {
  const tracks: TrackSummary[] = [];
  let continuationToken: string | undefined;
  let seedTitle: string | undefined;
  let seedArtist: string | undefined;

  if (!Array.isArray(contents)) {
    return { tracks };
  }

  for (const item of contents) {
    const contToken =
      item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    if (contToken) {
      continuationToken = contToken;
      continue;
    }

    const renderer = item?.playlistPanelVideoRenderer;
    if (!renderer || !renderer.videoId) continue;

    const title =
      renderer.title?.runs?.[0]?.text ||
      renderer.title?.simpleText ||
      'Música';
    const artist =
      renderer.shortBylineText?.runs?.[0]?.text ||
      renderer.longBylineText?.runs?.[0]?.text ||
      'Artista';

    if (renderer.videoId === excludeId) {
      seedTitle = title;
      seedArtist = artist;
      continue;
    }

    const lengthText =
      renderer.lengthText?.runs?.[0]?.text ||
      renderer.lengthText?.simpleText ||
      '3:30';
    const duration = parseDurationToSeconds(lengthText);
    const thumbs = renderer.thumbnail?.thumbnails;
    const rawThumb =
      Array.isArray(thumbs) && thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url || '' : '';
    const thumbnailUrl =
      upgradeYtmTrackThumbUrl(rawThumb) ||
      `https://i.ytimg.com/vi/${renderer.videoId}/hqdefault.jpg`;

    const bylineRuns = Array.isArray(renderer.shortBylineText?.runs)
      ? renderer.shortBylineText.runs
      : Array.isArray(renderer.longBylineText?.runs)
        ? renderer.longBylineText.runs
        : [];
    const artistCredits: TrackArtistCredit[] = [];
    const seenCreditKeys = new Set<string>();
    for (const run of bylineRuns) {
      const runText = typeof run?.text === 'string' ? run.text.trim() : '';
      const browseId = run?.navigationEndpoint?.browseEndpoint?.browseId;
      const pageType =
        run?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
          ?.browseEndpointContextMusicConfig?.pageType;
      const isArtistRun =
        pageType === 'MUSIC_PAGE_TYPE_ARTIST' ||
        (typeof browseId === 'string' &&
          browseId.startsWith('UC') &&
          pageType !== 'MUSIC_PAGE_TYPE_USER_CHANNEL');
      if (!runText || !isArtistRun) continue;
      const key = `${runText.toLowerCase()}::${typeof browseId === 'string' ? browseId : ''}`;
      if (seenCreditKeys.has(key)) continue;
      seenCreditKeys.add(key);
      artistCredits.push({
        name: runText,
        ...(typeof browseId === 'string' && browseId.startsWith('UC') ? { id: browseId } : {}),
      });
    }

    const candidate: TrackSummary = {
      id: renderer.videoId,
      title,
      artist,
      ...(artistCredits.length > 0 ? { artists: artistCredits } : {}),
      duration,
      formattedDuration: lengthText,
      thumbnailUrl,
    };

    if (isValidMusicTrack(candidate)) {
      tracks.push(candidate);
    }
  }

  return { tracks, continuationToken, seedTitle, seedArtist };
}
