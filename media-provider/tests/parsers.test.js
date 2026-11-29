// media-provider/tests/parsers.test.js
const test = require('node:test');
const assert = require('node:assert');
const {
  artistCandidateMatchesQuery,
  computeTrackQueryCoverage,
  extractQueryTokens,
  extractVideoId,
  mergeSongFirstResults,
  parseInnerTubeSearchResponse,
  parseInvidiousItems,
  parsePipedItems,
  parseYtmSearchTracksResponse,
  queryRequestsVideoVariant,
  upgradeYtmTrackThumbUrl,
} = require('../parsers/searchParsers');
require('../../services/providerBootstrap');
const {
  extractTrackMetadata,
  getTrackArtistCandidates,
  isGenericArtistName,
  splitArtistCollaborators,
} = require('../../services/trackMetadata');
const {
  extractArtTrackArtistFromDescription,
  extractPerformerFromVideoTitle,
  isOfficialArtTrackDescription,
  isProviderGenericArtistName,
  isProviderVersionSuffix,
  normalizeProviderArtistLabel,
  pickPreferredTrackArtist,
  pickPreferredTrackTitle,
  reconcileProviderStreamMetadata,
  resolveStreamArtist,
} = require('../parsers/providerMetadata');
const {
  parseAlbumBrowsePayload,
  parseArtistBrowsePayload,
  parseMusicListTrackItem,
  pickBestThumbnail,
} = require('../parsers/browseParsers');
const { parsePlaylistPanelItems } = require('../parsers/radioParsers');
const { extractDirectMediaId } = require('../use-cases/directLink');
const { hasLetterboxArtwork, resolveFallbackArtworkUrl } = require('../index');

test('Parsers: extractVideoId and extractDirectMediaId handle valid URLs and reject invalid input', () => {
  assert.strictEqual(extractVideoId('/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.strictEqual(extractDirectMediaId('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.strictEqual(
    extractDirectMediaId('https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RD123'),
    'dQw4w9WgXcQ'
  );
  assert.strictEqual(extractDirectMediaId('charlie brown jr'), null);
  assert.strictEqual(extractDirectMediaId('https://example.com/watch?v=dQw4w9WgXcQ'), null);
});

test('Parsers: parseInnerTubeSearchResponse deduplicates tracks and extracts continuation token', () => {
  const seen = new Set(['dup_1111111']);
  const res = parseInnerTubeSearchResponse(
    {
      contents: {
        sectionListRenderer: {
          contents: [
            {
              itemSectionRenderer: {
                contents: [
                  {
                    videoRenderer: {
                      videoId: 'dup_1111111',
                      title: { runs: [{ text: 'Already Seen' }] },
                      lengthText: { simpleText: '3:00' },
                    },
                  },
                  {
                    videoRenderer: {
                      videoId: 'new_2222222',
                      title: { runs: [{ text: 'Fresh Track' }] },
                      longBylineText: { runs: [{ text: 'Cool Artist' }] },
                      lengthText: { simpleText: '4:15' },
                    },
                  },
                  {
                    continuationItemRenderer: {
                      continuationEndpoint: {
                        continuationCommand: { token: 'NEXT_TOKEN_42' },
                      },
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    },
    seen
  );

  assert.strictEqual(res.tracks.length, 1);
  assert.strictEqual(res.tracks[0].id, 'new_2222222');
  assert.strictEqual(res.tracks[0].duration, 255);
  assert.strictEqual(res.continuationToken, 'NEXT_TOKEN_42');
});

test('Parsers: parsePipedItems and parseInvidiousItems normalize valid tracks and skip non-streams', () => {
  const seen = new Set();
  const piped = parsePipedItems(
    [
      { type: 'channel', url: '/channel/UC123', title: 'Skip Me' },
      { type: 'stream', url: '/watch?v=abc12345678', title: 'Song A', uploaderName: 'Art A', duration: 200 },
    ],
    seen
  );
  assert.strictEqual(piped.length, 1);
  assert.strictEqual(piped[0].id, 'abc12345678');

  const inv = parseInvidiousItems(
    [
      { videoId: 'abc12345678', title: 'Duplicate', author: 'Art A', lengthSeconds: 200 },
      { videoId: 'xyz98765432', title: 'Song B', author: 'Art B', lengthSeconds: 185 },
    ],
    seen
  );
  assert.strictEqual(inv.length, 1);
  assert.strictEqual(inv[0].id, 'xyz98765432');
  assert.strictEqual(inv[0].formattedDuration, '3:05');
});

test('Parsers: parsePlaylistPanelItems excludes seed track and filters shorts', () => {
  const parsed = parsePlaylistPanelItems(
    [
      {
        playlistPanelVideoRenderer: {
          videoId: 'seed_123456',
          title: { runs: [{ text: 'Seed Song' }] },
          shortBylineText: { runs: [{ text: 'Seed Artist' }] },
          lengthText: { simpleText: '3:20' },
        },
      },
      {
        playlistPanelVideoRenderer: {
          videoId: 'short_12345',
          title: { runs: [{ text: 'Short Clip #shorts' }] },
          shortBylineText: { runs: [{ text: 'Clipper' }] },
          lengthText: { simpleText: '0:25' },
        },
      },
      {
        playlistPanelVideoRenderer: {
          videoId: 'valid_12345',
          title: { runs: [{ text: 'Next Valid Song' }] },
          shortBylineText: { runs: [{ text: 'Next Artist' }] },
          lengthText: { simpleText: '3:45' },
        },
      },
    ],
    'seed_123456'
  );

  assert.strictEqual(parsed.seedTitle, 'Seed Song');
  assert.strictEqual(parsed.seedArtist, 'Seed Artist');
  assert.strictEqual(parsed.tracks.length, 1);
  assert.strictEqual(parsed.tracks[0].id, 'valid_12345');
  assert.strictEqual(hasLetterboxArtwork('https://i.ytimg.com/vi/abc/hqdefault.jpg'), true);
  assert.strictEqual(hasLetterboxArtwork('https://cdn.example.com/square.jpg'), false);
});

test('Parsers: browseParsers picks best thumbnail and parses track items with allowShortTracks', () => {
  assert.strictEqual(
    pickBestThumbnail(
      [
        { url: 'https://img/240.jpg', width: 240 },
        { url: 'https://img/544.jpg', width: 544 },
        { url: 'https://img/1200.jpg', width: 1200 },
      ],
      600
    ),
    'https://img/544.jpg'
  );
  assert.strictEqual(pickBestThumbnail([]), '');

  const shortIntroRenderer = {
    playlistItemData: { videoId: 'intro_12345' },
    flexColumns: [
      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Intro' }] } } },
      {
        musicResponsiveListItemFlexColumnRenderer: {
          text: {
            runs: [
              {
                text: 'Band X',
                navigationEndpoint: { browseEndpoint: { browseId: 'UCbandx123' } },
              },
              { text: ' • ' },
              {
                text: 'Album Y',
                navigationEndpoint: { browseEndpoint: { browseId: 'MPREb_albumY' } },
              },
            ],
          },
        },
      },
    ],
    fixedColumns: [
      { musicResponsiveListItemFixedColumnRenderer: { text: { runs: [{ text: '0:32' }] } } },
    ],
  };

  assert.strictEqual(parseMusicListTrackItem(shortIntroRenderer, 'Fallback'), null);
  const allowed = parseMusicListTrackItem(shortIntroRenderer, 'Fallback', {
    allowShortTracks: true,
  });
  assert.ok(allowed);
  assert.strictEqual(allowed.id, 'intro_12345');
  assert.strictEqual(allowed.artist, 'Band X');
  assert.strictEqual(allowed.album, 'Album Y');
  assert.strictEqual(allowed.duration, 32);
});

test('Parsers: parseArtistBrowsePayload and parseAlbumBrowsePayload extract shelves and headers', () => {
  const artistData = {
    contents: {
      singleColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        bottomEndpoint: {
                          browseEndpoint: { browseId: 'VLOLAK_top', params: 'p_top' },
                        },
                        contents: [
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: 'trk_1111111' },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'Hit Song' }] },
                                  },
                                },
                              ],
                              fixedColumns: [
                                {
                                  musicResponsiveListItemFixedColumnRenderer: {
                                    text: { runs: [{ text: '3:40' }] },
                                  },
                                },
                              ],
                            },
                          },
                        ],
                      },
                    },
                    {
                      musicCarouselShelfRenderer: {
                        header: {
                          musicCarouselShelfBasicHeaderRenderer: {
                            title: { runs: [{ text: 'Álbuns' }] },
                          },
                        },
                        contents: [
                          {
                            musicTwoRowItemRenderer: {
                              title: { runs: [{ text: 'Studio LP' }] },
                              subtitle: { runs: [{ text: 'Álbum • 2023' }] },
                              navigationEndpoint: {
                                browseEndpoint: { browseId: 'MPREb_lp2023' },
                              },
                            },
                          },
                        ],
                      },
                    },
                    {
                      musicCarouselShelfRenderer: {
                        header: {
                          musicCarouselShelfBasicHeaderRenderer: {
                            title: { runs: [{ text: 'Singles e EPs' }] },
                          },
                        },
                        contents: [
                          {
                            musicTwoRowItemRenderer: {
                              title: { runs: [{ text: 'Mini EP' }] },
                              subtitle: { runs: [{ text: 'EP • 2024' }] },
                              navigationEndpoint: {
                                browseEndpoint: { browseId: 'MPREb_ep2024' },
                              },
                            },
                          },
                        ],
                      },
                    },
                    {
                      musicCarouselShelfRenderer: {
                        header: {
                          musicCarouselShelfBasicHeaderRenderer: {
                            title: { runs: [{ text: 'Fãs também podem gostar' }] },
                          },
                        },
                        contents: [
                          {
                            musicTwoRowItemRenderer: {
                              title: { runs: [{ text: 'Similar Artist' }] },
                              subtitle: { runs: [{ text: '1M ouvintes' }] },
                              navigationEndpoint: {
                                browseEndpoint: { browseId: 'UCsimilar123' },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };

  const parsedArtist = parseArtistBrowsePayload(artistData, 'Main Artist');
  assert.strictEqual(parsedArtist.songsBrowseId, 'VLOLAK_top');
  assert.strictEqual(parsedArtist.songsBrowseParams, 'p_top');
  assert.strictEqual(parsedArtist.topTracks.length, 1);
  assert.strictEqual(parsedArtist.topTracks[0].artist, 'Main Artist');
  assert.strictEqual(parsedArtist.albums.length, 1);
  assert.strictEqual(parsedArtist.albums[0].year, '2023');
  assert.strictEqual(parsedArtist.albums[0].type, 'album');
  assert.strictEqual(parsedArtist.singles.length, 1);
  assert.strictEqual(parsedArtist.singles[0].type, 'ep');
  assert.strictEqual(parsedArtist.relatedArtists.length, 1);
  assert.strictEqual(parsedArtist.relatedArtists[0].id, 'UCsimilar123');

  const albumData = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicResponsiveHeaderRenderer: {
                        title: { runs: [{ text: 'Studio LP' }] },
                        straplineTextOne: { runs: [{ text: 'Main Artist' }] },
                        subtitle: { runs: [{ text: 'Álbum • 2023' }] },
                        thumbnail: {
                          musicThumbnailRenderer: {
                            thumbnail: {
                              thumbnails: [{ url: 'https://img/album544.jpg', width: 544 }],
                            },
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
        secondaryContents: {
          sectionListRenderer: {
            contents: [
              {
                musicShelfRenderer: {
                  contents: [
                    {
                      musicResponsiveListItemRenderer: {
                        playlistItemData: { videoId: 'alb_short01' },
                        flexColumns: [
                          {
                            musicResponsiveListItemFlexColumnRenderer: {
                              text: { runs: [{ text: 'Short Prelude' }] },
                            },
                          },
                        ],
                        fixedColumns: [
                          {
                            musicResponsiveListItemFixedColumnRenderer: {
                              text: { runs: [{ text: '0:28' }] },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };

  const parsedAlbum = parseAlbumBrowsePayload(albumData, {
    title: 'Fallback',
    artist: 'Fallback Artist',
    type: 'single',
    thumbnailUrl: '',
  });
  assert.strictEqual(parsedAlbum.title, 'Studio LP');
  assert.strictEqual(parsedAlbum.artist, 'Main Artist');
  assert.strictEqual(parsedAlbum.year, '2023');
  assert.strictEqual(parsedAlbum.type, 'album');
  assert.strictEqual(parsedAlbum.thumbnailUrl, 'https://img/album544.jpg');
  assert.strictEqual(parsedAlbum.tracks.length, 1);
  assert.strictEqual(parsedAlbum.tracks[0].album, 'Studio LP');
  assert.strictEqual(parsedAlbum.tracks[0].thumbnailUrl, 'https://img/album544.jpg');

  // Upgrades small Google thumbnails (=w120-h120) from artist profile /browse and radio /next to =w544-h544
  const lowResTrack = parseMusicListTrackItem(
    {
      playlistItemData: { videoId: 'joseph_0001' },
      flexColumns: [
        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Ex Factor' }] } } },
        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Joseph Solomon' }, { text: ' • ' }, { text: '3:57' }] } } },
      ],
      thumbnail: {
        musicThumbnailRenderer: {
          thumbnail: {
            thumbnails: [
              { url: 'https://lh3.googleusercontent.com/js_cover=w60-h60-l90-rj', width: 60, height: 60 },
              { url: 'https://lh3.googleusercontent.com/js_cover=w120-h120-l90-rj', width: 120, height: 120 },
            ],
          },
        },
      },
    },
    'Joseph Solomon'
  );
  assert.strictEqual(
    lowResTrack.thumbnailUrl,
    'https://lh3.googleusercontent.com/js_cover=w544-h544-l90-rj'
  );

  const radioParsed = parsePlaylistPanelItems([
    {
      playlistPanelVideoRenderer: {
        videoId: 'radio_hd_01',
        title: { runs: [{ text: 'Radio Track' }] },
        shortBylineText: { runs: [{ text: 'Joseph Solomon' }] },
        lengthText: { runs: [{ text: '3:10' }] },
        thumbnail: {
          thumbnails: [
            { url: 'https://yt3.googleusercontent.com/rad_cover=w120-h120-l90-rj' },
          ],
        },
      },
    },
  ]);
  assert.strictEqual(
    radioParsed.tracks[0].thumbnailUrl,
    'https://yt3.googleusercontent.com/rad_cover=w544-h544-l90-rj'
  );
});

test('Metadata & Artist Matching: extractTrackMetadata detects inverted "Song - Artist" on artist channel while preserving curator channels and artistCandidateMatchesQuery rejects unrelated artists', () => {
  // 1. Exact bug case: inverted "Dancing With You (Baby) - James Smith" on channel "James Smith"
  const james = extractTrackMetadata('Dancing With You (Baby) - James Smith', 'James Smith');
  assert.strictEqual(james.primaryArtist, 'James Smith');
  assert.strictEqual(james.cleanTitle, 'Dancing With You (Baby)');
  assert.strictEqual(james.secondaryArtist, undefined);

  // 2. Inverted with feat. and channel suffixes (Official / VEVO / - Topic / compacted handle / multi-dash)
  const featCase = extractTrackMetadata(
    'Dancing With You (Baby) - James Smith feat. Anne-Marie (Official Video)',
    'JamesSmithOfficial'
  );
  assert.strictEqual(featCase.primaryArtist, 'James Smith');
  assert.strictEqual(featCase.cleanTitle, 'Dancing With You (Baby)');
  assert.strictEqual(featCase.secondaryArtist, undefined);

  const topicCase = extractTrackMetadata(
    'Dancing With You (Baby) - James Smith (Official Video)',
    'James Smith - Topic'
  );
  assert.strictEqual(topicCase.primaryArtist, 'James Smith');
  assert.strictEqual(topicCase.cleanTitle, 'Dancing With You (Baby)');

  const vevoCase = extractTrackMetadata('Hello - Adele (Official Music Video)', 'AdeleVEVO');
  assert.strictEqual(vevoCase.primaryArtist, 'Adele');
  assert.strictEqual(vevoCase.cleanTitle, 'Hello');

  const multiDashInverted = extractTrackMetadata('Part 1 - Part 2 - James Smith', 'James Smith');
  assert.strictEqual(multiDashInverted.primaryArtist, 'James Smith');
  assert.strictEqual(multiDashInverted.cleanTitle, 'Part 1 - Part 2');

  // 3. Curator channel ("COLORS") must keep left-side artist ("Leon Thomas")
  const colors = extractTrackMetadata(
    "Leon Thomas - VIBES DON'T LIE | A COLORS SHOW",
    'COLORS'
  );
  assert.strictEqual(colors.primaryArtist, 'Leon Thomas');
  assert.strictEqual(colors.secondaryArtist, 'COLORS');
  assert.strictEqual(colors.cleanTitle, "VIBES DON'T LIE");

  // 4. Standard "Artist - Song" on artist's own channel and self-titled songs
  const standard = extractTrackMetadata('Other Artist - Target Band', 'Other Artist');
  assert.strictEqual(standard.primaryArtist, 'Other Artist');
  assert.strictEqual(standard.cleanTitle, 'Target Band');

  const selfTitled = extractTrackMetadata('Black Sabbath - Black Sabbath', 'Black Sabbath');
  assert.strictEqual(selfTitled.primaryArtist, 'Black Sabbath');
  assert.strictEqual(selfTitled.cleanTitle, 'Black Sabbath');

  // 4b. Candidate extraction must never propose song titles or version suffixes ("Live", "Future") on artist's own channel
  assert.deepStrictEqual(
    getTrackArtistCandidates('Indie Band XYZ - Live', 'Indie Band XYZ'),
    ['Indie Band XYZ']
  );
  assert.deepStrictEqual(
    getTrackArtistCandidates('Indie Band XYZ - Future', 'Indie Band XYZ'),
    ['Indie Band XYZ']
  );
  assert.deepStrictEqual(
    getTrackArtistCandidates('Indie Band XYZ - Live', 'Indie Uploads'),
    ['Indie Uploads']
  );
  assert.deepStrictEqual(
    getTrackArtistCandidates('Dancing With You (Baby) - James Smith', 'Indie Vibes'),
    ['Dancing With You (Baby)', 'James Smith', 'Indie Vibes']
  );

  // 5. Strict artist query matching (blocks single-word hijacks, accepts official/article/compact variants)
  assert.strictEqual(artistCandidateMatchesQuery('Bruno Mars', 'Dancing With You (Baby)'), false);
  assert.strictEqual(artistCandidateMatchesQuery('Sam Smith', 'James Smith'), false);
  assert.strictEqual(artistCandidateMatchesQuery('Bruno Mars', 'Bruno'), false);
  assert.strictEqual(artistCandidateMatchesQuery('Taylor Swift', 'Taylor'), false);
  assert.strictEqual(artistCandidateMatchesQuery('Courtney Love', 'Love'), false);
  assert.strictEqual(artistCandidateMatchesQuery('21 Savage', 'Savage'), false);
  assert.strictEqual(artistCandidateMatchesQuery('The Three Days Grace Tribute', 'Three Days Grace'), false);
  assert.strictEqual(artistCandidateMatchesQuery('James Smith', 'James Smith'), true);
  assert.strictEqual(artistCandidateMatchesQuery('James Smith', 'James Smith (Official)'), true);
  assert.strictEqual(artistCandidateMatchesQuery('Jonas Brothers', 'JonasBrothers'), true);
  assert.strictEqual(artistCandidateMatchesQuery('Coldplay', 'ColdplayOfficial'), true);
  assert.strictEqual(artistCandidateMatchesQuery('Coldplay', 'Coldplay - Topic'), true);
  assert.strictEqual(artistCandidateMatchesQuery('Coldplay', 'ColdplayVEVO'), true);
  assert.strictEqual(artistCandidateMatchesQuery('The Beatles', 'Beatles'), true);
  assert.strictEqual(artistCandidateMatchesQuery('James Smith Band', 'James Smith'), true);
});

test('Metadata: synthetic Topic channels, Art Track description extraction, stream artist resolution and preferred artist priority', () => {
  // 1. isGenericArtistName detects synthetic Topic channels without blocking plain "Release"
  assert.strictEqual(isGenericArtistName('Release - Topic'), true);
  assert.strictEqual(isGenericArtistName('Various Artists - Topic'), true);
  assert.strictEqual(isGenericArtistName('Vários Artistas - Topic'), true);
  assert.strictEqual(isGenericArtistName('Artista Desconhecido'), true);
  assert.strictEqual(isGenericArtistName('Unknown Artist'), true);
  assert.strictEqual(isGenericArtistName('Various Artists'), true);
  assert.strictEqual(isGenericArtistName('Playboi Carti'), false);
  assert.strictEqual(isGenericArtistName('Playboi Carti - Topic'), false);
  assert.strictEqual(isGenericArtistName('Release'), false);

  // 2. extractArtTrackArtistFromDescription
  const cartiDesc = [
    'Provided to YouTube by Atlantic Records',
    '',
    'AHH YEA · Playboi Carti',
    '',
    'Grand Theft Auto VI: The Album',
    '',
    'Auto-generated by YouTube.',
  ].join('\n');
  assert.strictEqual(
    extractArtTrackArtistFromDescription(cartiDesc, 'AHH YEA'),
    'Playboi Carti'
  );

  const multiArtistDesc = [
    'Provided to YouTube by YZY',
    '',
    'OK (feat. Don Toliver) · Kanye West · Ye · Don Toliver',
    '',
    'Album Name',
  ].join('\n');
  assert.strictEqual(
    extractArtTrackArtistFromDescription(multiArtistDesc, 'OK (feat. Don Toliver)'),
    'Kanye West, Ye, Don Toliver'
  );

  const dotInTitleDesc = [
    'Fornecido ao YouTube por Universal Music Group',
    '',
    'Part I · Prelude · Daft Punk · Pharrell Williams',
    '',
    'Random Access Memories',
  ].join('\n');
  assert.strictEqual(
    extractArtTrackArtistFromDescription(dotInTitleDesc, 'Part I · Prelude'),
    'Daft Punk, Pharrell Williams'
  );

  const normalVideoDesc = [
    'Official music video!',
    'AHH YEA · Playboi Carti',
  ].join('\n');
  assert.strictEqual(
    extractArtTrackArtistFromDescription(normalVideoDesc, 'AHH YEA'),
    null
  );

  const genericArtTrackDesc = [
    'Provided to YouTube by DistroKid',
    '',
    'Song · Various Artists · Release',
  ].join('\n');
  assert.strictEqual(
    extractArtTrackArtistFromDescription(genericArtTrackDesc, 'Song'),
    null
  );

  // 3. resolveStreamArtist
  assert.strictEqual(
    resolveStreamArtist('Release - Topic', 'AHH YEA', cartiDesc),
    'Playboi Carti'
  );
  assert.strictEqual(
    resolveStreamArtist('Lil Uzi Vert - Topic', 'Just Wanna Rock', null),
    'Lil Uzi Vert'
  );
  assert.strictEqual(
    resolveStreamArtist('Release - Topic', 'AHH YEA', null),
    'Artista Desconhecido'
  );
  assert.strictEqual(
    resolveStreamArtist('Atlantic Records', 'Official Clip', null),
    'Atlantic Records'
  );

  // 4. pickPreferredTrackArtist
  assert.strictEqual(
    pickPreferredTrackArtist('Playboi Carti', 'Release - Topic'),
    'Playboi Carti'
  );
  assert.strictEqual(
    pickPreferredTrackArtist('Playboi Carti', 'Atlantic Records'),
    'Playboi Carti'
  );
  assert.strictEqual(
    pickPreferredTrackArtist('Release - Topic', 'Playboi Carti'),
    'Playboi Carti'
  );
  assert.strictEqual(
    pickPreferredTrackArtist('Playboi Carti - Topic', 'Playboi Carti'),
    'Playboi Carti'
  );
  assert.strictEqual(
    pickPreferredTrackArtist('Release - Topic', 'Artista Desconhecido'),
    'Artista Desconhecido'
  );

  // 5. extractTrackMetadata & getTrackArtistCandidates never produce "Release" from "Release - Topic"
  const meta = extractTrackMetadata('AHH YEA', 'Release - Topic');
  assert.strictEqual(meta.primaryArtist, 'Artista');
  assert.strictEqual(meta.cleanTitle, 'AHH YEA');
  assert.deepStrictEqual(getTrackArtistCandidates('AHH YEA', 'Release - Topic'), []);
});

test('Parsers: YTM Song-First parser (Page 1 + continuation + multi-artist + w544-h544) and mergeSongFirstResults', () => {
  // 1. upgradeYtmTrackThumbUrl
  assert.strictEqual(
    upgradeYtmTrackThumbUrl('https://lh3.googleusercontent.com/abc=w120-h120-l90-rj'),
    'https://lh3.googleusercontent.com/abc=w544-h544-l90-rj'
  );
  assert.strictEqual(
    upgradeYtmTrackThumbUrl('https://yt3.googleusercontent.com/xyz=w60-h60-l90-rj'),
    'https://yt3.googleusercontent.com/xyz=w544-h544-l90-rj'
  );
  assert.strictEqual(
    upgradeYtmTrackThumbUrl('https://i.ytimg.com/vi/wzMrK-aGCug/hq720.jpg'),
    'https://i.ytimg.com/vi/wzMrK-aGCug/hq720.jpg'
  );

  // 2. parseYtmSearchTracksResponse (Page 1: ATV, multi-artist, stats/views skipped, short filtered)
  const page1Payload = {
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        continuations: [
                          { nextContinuationData: { continuation: 'YTM_CONT_SONGS_P2' } },
                        ],
                        contents: [
                          {
                            musicResponsiveListItemRenderer: {
                              overlay: {
                                musicItemThumbnailOverlayRenderer: {
                                  content: {
                                    musicPlayButtonRenderer: {
                                      playNavigationEndpoint: {
                                        watchEndpoint: { videoId: 'jH8Yox66CtQ' },
                                      },
                                    },
                                  },
                                },
                              },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'No Type' }] },
                                  },
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: {
                                      runs: [
                                        { text: 'Música' },
                                        { text: ' • ' },
                                        {
                                          text: 'Rae Sremmurd',
                                          navigationEndpoint: {
                                            browseEndpoint: { browseId: 'UC_rae_sremmurd' },
                                          },
                                        },
                                        { text: ' • ' },
                                        {
                                          text: 'SremmLife',
                                          navigationEndpoint: {
                                            browseEndpoint: { browseId: 'MPREb_sremmlife' },
                                          },
                                        },
                                        { text: ' • ' },
                                        { text: '3:21' },
                                      ],
                                    },
                                  },
                                },
                              ],
                              thumbnail: {
                                musicThumbnailRenderer: {
                                  thumbnail: {
                                    thumbnails: [
                                      { url: 'https://lh3.googleusercontent.com/notype=w120-h120-l90-rj' },
                                    ],
                                  },
                                },
                              },
                            },
                          },
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: 'multi_art01' },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'OK (feat. Don Toliver)' }] },
                                  },
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: {
                                      runs: [
                                        {
                                          text: 'Kanye West',
                                          navigationEndpoint: {
                                            browseEndpoint: { browseId: 'UC_kw' },
                                          },
                                        },
                                        { text: ', ' },
                                        {
                                          text: 'Ye',
                                          navigationEndpoint: {
                                            browseEndpoint: { browseId: 'UC_ye' },
                                          },
                                        },
                                        { text: ' e ' },
                                        {
                                          text: 'Don Toliver',
                                          navigationEndpoint: {
                                            browseEndpoint: { browseId: 'UC_dt' },
                                          },
                                        },
                                        { text: ' • ' },
                                        { text: 'Tocou 12 mi de vezes' },
                                        { text: ' • ' },
                                        { text: '2:45' },
                                      ],
                                    },
                                  },
                                },
                              ],
                              thumbnail: {
                                musicThumbnailRenderer: {
                                  thumbnail: {
                                    thumbnails: [
                                      { url: 'https://yt3.googleusercontent.com/ok=w120-h120-l90-rj' },
                                    ],
                                  },
                                },
                              },
                            },
                          },
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: 'short_skip1' },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'Tiny Clip' }] },
                                  },
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: {
                                      runs: [
                                        { text: 'Random' },
                                        { text: ' • ' },
                                        { text: '0:20' },
                                      ],
                                    },
                                  },
                                },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };

  const seen = new Set();
  const parsedP1 = parseYtmSearchTracksResponse(page1Payload, seen, { kind: 'song' });
  assert.strictEqual(parsedP1.tracks.length, 2);
  assert.strictEqual(parsedP1.continuationToken, 'YTM_CONT_SONGS_P2');
  assert.strictEqual(parsedP1.tracks[0].id, 'jH8Yox66CtQ');
  assert.strictEqual(parsedP1.tracks[0].title, 'No Type');
  assert.strictEqual(parsedP1.tracks[0].artist, 'Rae Sremmurd');
  assert.strictEqual(parsedP1.tracks[0].album, 'SremmLife');
  assert.strictEqual(parsedP1.tracks[0].duration, 201);
  assert.strictEqual(
    parsedP1.tracks[0].thumbnailUrl,
    'https://lh3.googleusercontent.com/notype=w544-h544-l90-rj'
  );
  assert.strictEqual(parsedP1.tracks[1].artist, 'Kanye West, Ye e Don Toliver');
  assert.strictEqual(parsedP1.tracks[1].duration, 165);

  // 3. parseYtmSearchTracksResponse (Page 2: musicShelfContinuation + dedup)
  const page2Payload = {
    continuationContents: {
      musicShelfContinuation: {
        continuations: [{ nextContinuationData: { continuation: 'YTM_CONT_SONGS_P3' } }],
        contents: [
          {
            musicResponsiveListItemRenderer: {
              playlistItemData: { videoId: 'jH8Yox66CtQ' }, // duplicate
              flexColumns: [
                { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'No Type' }] } } },
                { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Rae Sremmurd' }, { text: ' • ' }, { text: '3:21' }] } } },
              ],
            },
          },
          {
            musicResponsiveListItemRenderer: {
              playlistItemData: { videoId: 'song_page2a' },
              flexColumns: [
                { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Swang' }] } } },
                { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Rae Sremmurd' }, { text: ' • ' }, { text: '941\u00a0mi de visualizações' }, { text: ' • ' }, { text: '3:28' }] } } },
              ],
            },
          },
          {
            musicResponsiveListItemRenderer: {
              playlistItemData: { videoId: 'song_page2b' },
              flexColumns: [
                { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Look Alive' }] } } },
                { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Rae Sremmurd' }, { text: ' • ' }, { text: '12 mi de reproduções' }, { text: ' • ' }, { text: '3:48' }] } } },
              ],
            },
          },
        ],
      },
    },
  };
  const parsedP2 = parseYtmSearchTracksResponse(page2Payload, seen, { kind: 'song' });
  assert.strictEqual(parsedP2.tracks.length, 2);
  assert.strictEqual(parsedP2.tracks[0].id, 'song_page2a');
  assert.strictEqual(parsedP2.tracks[0].artist, 'Rae Sremmurd');
  assert.strictEqual(parsedP2.tracks[0].album, undefined, 'PT-BR "mi de visualizações" must not leak into album');
  assert.strictEqual(parsedP2.tracks[1].id, 'song_page2b');
  assert.strictEqual(parsedP2.tracks[1].album, undefined, 'PT-BR "mi de reproduções" must not leak into album');
  assert.strictEqual(parsedP2.continuationToken, 'YTM_CONT_SONGS_P3');

  // 4. queryRequestsVideoVariant & mergeSongFirstResults
  assert.strictEqual(queryRequestsVideoVariant('No Type Rae Sremmurd'), false);
  assert.strictEqual(queryRequestsVideoVariant('playboi carti ahh yea slowed reverb'), true);
  assert.strictEqual(queryRequestsVideoVariant('Blinding Lights Remix'), true);
  assert.strictEqual(queryRequestsVideoVariant('Legião Urbana acústico'), true);

  // 4a. Default Song-First: ATV on top, duplicate OMV suppressed, distinct videos kept
  const mergedNormal = mergeSongFirstResults(
    'No Type Rae Sremmurd',
    [
      { id: 'jH8Yox66CtQ', title: 'No Type', artist: 'Rae Sremmurd', duration: 201, formattedDuration: '3:21', thumbnailUrl: 'https://lh3.googleusercontent.com/notype=w544-h544' },
    ],
    [
      { id: 'wzMrK-aGCug', title: 'No Type (Official Video)', artist: 'Rae Sremmurd', duration: 198, formattedDuration: '3:18', thumbnailUrl: 'https://i.ytimg.com/vi/wzMrK-aGCug/hq720.jpg' },
      { id: 'live_notype', title: 'No Type (Live)', artist: 'Rae Sremmurd', duration: 215, formattedDuration: '3:35', thumbnailUrl: 'https://i.ytimg.com/vi/live_notype/hq720.jpg' },
      { id: 'bb_omv_0001', title: 'Black Beatles (Official Video)', artist: 'Rae Sremmurd', duration: 292, formattedDuration: '4:52', thumbnailUrl: 'https://i.ytimg.com/vi/bb_omv_0001/hq720.jpg' },
    ]
  );
  assert.deepStrictEqual(
    mergedNormal.map((t) => t.id),
    ['jH8Yox66CtQ', 'live_notype', 'bb_omv_0001']
  );

  // 4b. Variant query with NO matching ATV -> promotes matching UGC/OMV to top
  const mergedSlowed = mergeSongFirstResults(
    'playboi carti ahh yea slowed reverb',
    [
      { id: 'VeXRNZNfnTk', title: 'AHH YEA', artist: 'Playboi Carti', duration: 121, formattedDuration: '2:01', thumbnailUrl: '' },
    ],
    [
      { id: 'VovS6h8ynmY', title: 'playboi carti - ahh yea (slowed + reverb)', artist: 'Slowed Vibes', duration: 145, formattedDuration: '2:25', thumbnailUrl: '' },
      { id: 'other_vid01', title: 'Playboi Carti - AHH YEA (Official Video)', artist: 'Playboi Carti', duration: 122, formattedDuration: '2:02', thumbnailUrl: '' },
    ]
  );
  assert.deepStrictEqual(
    mergedSlowed.map((t) => t.id),
    ['VovS6h8ynmY', 'VeXRNZNfnTk']
  );

  // 4c. Variant query WITH matching ATV -> keeps official ATV on top
  const mergedRemix = mergeSongFirstResults(
    'Blinding Lights Remix',
    [
      { id: 'atv_remix01', title: 'Blinding Lights (Chromatics Remix)', artist: 'The Weeknd', duration: 260, formattedDuration: '4:20', thumbnailUrl: '' },
    ],
    [
      { id: 'ugc_remix01', title: 'Blinding Lights (Fan Remix)', artist: 'DJ Fan', duration: 240, formattedDuration: '4:00', thumbnailUrl: '' },
    ]
  );
  assert.deepStrictEqual(
    mergedRemix.map((t) => t.id),
    ['atv_remix01', 'ugc_remix01']
  );

  // 4d. Distant tail ATV (#6+) mentioning variant must NOT block promoting matching UGC videos
  const tailAtvSongs = [
    { id: 'atv_1', title: 'AHH YEA', artist: 'Playboi Carti', duration: 121, formattedDuration: '2:01', thumbnailUrl: '' },
    { id: 'atv_2', title: 'Magnolia', artist: 'Playboi Carti', duration: 181, formattedDuration: '3:01', thumbnailUrl: '' },
    { id: 'atv_3', title: 'Sky', artist: 'Playboi Carti', duration: 193, formattedDuration: '3:13', thumbnailUrl: '' },
    { id: 'atv_4', title: 'Shoota', artist: 'Playboi Carti', duration: 153, formattedDuration: '2:33', thumbnailUrl: '' },
    { id: 'atv_5', title: 'FE!N', artist: 'Travis Scott', duration: 191, formattedDuration: '3:11', thumbnailUrl: '' },
    { id: 'atv_6_tail', title: 'Unrelated Song (Reverb)', artist: 'Other Artist', duration: 200, formattedDuration: '3:20', thumbnailUrl: '' },
  ];
  const mergedTailVariant = mergeSongFirstResults(
    'playboi carti ahh yea slowed reverb',
    tailAtvSongs,
    [
      { id: 'VovS6h8ynmY', title: 'playboi carti - ahh yea (slowed + reverb)', artist: 'Slowed Vibes', duration: 145, formattedDuration: '2:25', thumbnailUrl: '' },
    ]
  );
  assert.strictEqual(mergedTailVariant[0].id, 'VovS6h8ynmY');
});

test('Performer Association: reconciles covers/sessions/fan-uploads while blocking karaoke, ambiguous acronyms, official channels, and ATVs', () => {
  const artTrackDesc =
    'Provided to YouTube by Atlantic Records\n\nAHH YEA · Playboi Carti\n\nGrand Theft Auto VI: The Album';
  assert.strictEqual(isOfficialArtTrackDescription(artTrackDesc), true);
  assert.strictEqual(
    isOfficialArtTrackDescription('Jorja Smith performs Cry Me A River by Justin Timberlake in the BBC Radio 1 Live Lounge'),
    false
  );

  // 1. extractPerformerFromVideoTitle & resolveStreamArtist
  assert.strictEqual(
    extractPerformerFromVideoTitle(
      'Jorja Smith - Cry Me A River (Justin Timberlake cover) in the Live Lounge',
      'BBC Radio 1'
    ),
    'Jorja Smith'
  );
  assert.strictEqual(
    resolveStreamArtist(
      'BBC Radio 1',
      'Jorja Smith - Cry Me A River (Justin Timberlake cover) in the Live Lounge',
      'Jorja Smith performs Cry Me A River by Justin Timberlake in the BBC Radio 1 Live Lounge'
    ),
    'Jorja Smith'
  );
  assert.strictEqual(
    resolveStreamArtist(
      'COLORS',
      'ENNY ft. Jorja Smith - Peng Black Girls Remix | A COLORS SHOW',
      null
    ),
    'ENNY'
  );
  assert.strictEqual(
    resolveStreamArtist('MASSHENDRIX', 'Jorja Smith - Cry Me A River (Visual)', null),
    'Jorja Smith'
  );
  // Anti-hallucination rejections
  assert.strictEqual(
    extractPerformerFromVideoTitle(
      "Jorja Smith - Don't Watch Me Cry (Karaoke Piano)",
      'Sing2Piano | Piano Karaoke Instrumentals'
    ),
    null
  );
  assert.strictEqual(
    extractPerformerFromVideoTitle('JT - cry me a river (acoustic cover)', 'InsideTheMusicbox01'),
    null
  );
  assert.strictEqual(
    extractPerformerFromVideoTitle(
      'COCKTAIL COVER MUSIC _ Cry Me a River - Jorja Smith',
      'Cocktail Cover Music'
    ),
    null
  );
  assert.strictEqual(
    extractPerformerFromVideoTitle('Dancing With You (Baby) - James Smith', 'James Smith'),
    'James Smith'
  );
  assert.strictEqual(
    extractPerformerFromVideoTitle('X - Song', 'X'),
    null,
    'Single-character candidate must be rejected even if matching channel'
  );
  assert.strictEqual(
    extractPerformerFromVideoTitle('Ye - Runaway', 'Ye'),
    'Ye',
    'Two-character artist matching its own channel must be preserved'
  );
  // Official channels with hyphenated song titles must NEVER be misattributed by resolveStreamArtist
  assert.strictEqual(
    resolveStreamArtist('Pink Floyd', 'Shine On You Crazy Diamond - Parts I-V', null),
    'Pink Floyd'
  );
  assert.strictEqual(
    resolveStreamArtist('Pink Floyd', 'Shine On You Crazy Diamond - Parts I-V (Official Audio)', null),
    'Pink Floyd'
  );
  assert.strictEqual(
    resolveStreamArtist('Radiohead', 'Weird Fishes - Arpeggi', null),
    'Radiohead'
  );

  // 2. pickPreferredTrackArtist with stream context
  // Content ID cover override: Justin Timberlake -> Jorja Smith
  assert.strictEqual(
    pickPreferredTrackArtist('Justin Timberlake', 'Jorja Smith', {
      trackTitle: 'Cry Me a River',
      streamTitle: 'Jorja Smith - Cry Me A River (Justin Timberlake cover) in the Live Lounge',
      streamAuthor: 'BBC Radio 1',
      isOfficialArtTrack: false,
    }),
    'Jorja Smith'
  );
  // Fan upload override even when trackArtist === streamAuthor (MASSHENDRIX / Obrigado -> Jorja Smith)
  assert.strictEqual(
    pickPreferredTrackArtist('MASSHENDRIX', 'Jorja Smith', {
      trackTitle: 'Jorja Smith - Cry Me A River (Visual)',
      streamTitle: 'Jorja Smith - Cry Me A River (Visual)',
      streamAuthor: 'MASSHENDRIX',
      isOfficialArtTrack: false,
    }),
    'Jorja Smith'
  );
  assert.strictEqual(
    pickPreferredTrackArtist('Obrigado', 'Jorja Smith', {
      trackTitle: 'Jorja Smith - Cry Me A River (Lyrics)',
      streamTitle: 'Jorja Smith - Cry Me A River (Lyrics)',
      streamAuthor: 'Obrigado',
      isOfficialArtTrack: false,
    }),
    'Jorja Smith'
  );
  // Official Art Track must NEVER be overridden by title heuristics
  assert.strictEqual(
    pickPreferredTrackArtist('Playboi Carti', 'Atlantic Records', {
      trackTitle: 'AHH YEA',
      streamTitle: 'Other Artist - AHH YEA',
      streamAuthor: 'Atlantic Records',
      isOfficialArtTrack: true,
    }),
    'Playboi Carti'
  );
  // Official artist channels (hyphenated titles, inverted titles, official video) must NEVER be misattributed
  const pinkFloydStreamArtist = resolveStreamArtist(
    'Pink Floyd',
    'Shine On You Crazy Diamond - Parts I-V',
    null
  );
  assert.strictEqual(
    pickPreferredTrackArtist('Pink Floyd', pinkFloydStreamArtist, {
      trackTitle: 'Shine On You Crazy Diamond - Parts I-V',
      streamTitle: 'Shine On You Crazy Diamond - Parts I-V',
      streamAuthor: 'Pink Floyd',
      isOfficialArtTrack: false,
    }),
    'Pink Floyd'
  );
  const radioheadStreamArtist = resolveStreamArtist('Radiohead', 'Weird Fishes - Arpeggi', null);
  assert.strictEqual(
    pickPreferredTrackArtist('Radiohead', radioheadStreamArtist, {
      trackTitle: 'Weird Fishes - Arpeggi',
      streamTitle: 'Weird Fishes - Arpeggi',
      streamAuthor: 'Radiohead',
      isOfficialArtTrack: false,
    }),
    'Radiohead'
  );
  assert.strictEqual(
    pickPreferredTrackArtist('Rae Sremmurd', 'Rae Sremmurd', {
      trackTitle: 'No Type',
      streamTitle: 'Rae Sremmurd - No Type (Official Video)',
      streamAuthor: 'Rae Sremmurd',
      isOfficialArtTrack: false,
    }),
    'Rae Sremmurd'
  );
  assert.strictEqual(
    pickPreferredTrackArtist('James Smith', 'James Smith', {
      trackTitle: 'Dancing With You (Baby) - James Smith',
      streamTitle: 'Dancing With You (Baby) - James Smith',
      streamAuthor: 'James Smith',
      isOfficialArtTrack: false,
    }),
    'James Smith'
  );
  // Collaboration on curator channel keeps lead artist ENNY
  assert.strictEqual(
    pickPreferredTrackArtist('ENNY', 'ENNY', {
      trackTitle: 'Peng Black Girls Remix - A COLORS SHOW (part. Jorja Smith)',
      streamTitle: 'ENNY ft. Jorja Smith - Peng Black Girls Remix | A COLORS SHOW',
      streamAuthor: 'COLORS',
      isOfficialArtTrack: false,
    }),
    'ENNY'
  );

  // 3. parseYtmSearchTracksResponse (kind: 'video') cleans MUSIC_PAGE_TYPE_USER_CHANNEL fan uploads
  const videoPayload = {
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        contents: [
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: '0eVySESfTvw' },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'Jorja Smith - Cry Me A River (Visual)' }] },
                                  },
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: {
                                      runs: [
                                        {
                                          text: 'MASSHENDRIX',
                                          navigationEndpoint: {
                                            browseEndpoint: {
                                              browseId: 'UC_mass',
                                              browseEndpointContextSupportedConfigs: {
                                                browseEndpointContextMusicConfig: {
                                                  pageType: 'MUSIC_PAGE_TYPE_USER_CHANNEL',
                                                },
                                              },
                                            },
                                          },
                                        },
                                        { text: ' • ' },
                                        { text: '3:19' },
                                      ],
                                    },
                                  },
                                },
                              ],
                            },
                          },
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: '36ElIl1VjEo' },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: "Jorja Smith - Don't Watch Me Cry (Karaoke Piano)" }] },
                                  },
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: {
                                      runs: [
                                        {
                                          text: 'Sing2Piano',
                                          navigationEndpoint: {
                                            browseEndpoint: {
                                              browseId: 'UC_s2p',
                                              browseEndpointContextSupportedConfigs: {
                                                browseEndpointContextMusicConfig: {
                                                  pageType: 'MUSIC_PAGE_TYPE_USER_CHANNEL',
                                                },
                                              },
                                            },
                                          },
                                        },
                                        { text: ' • ' },
                                        { text: '3:45' },
                                      ],
                                    },
                                  },
                                },
                              ],
                            },
                          },
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: 'official_art1' },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'Someone Else - Official Title' }] },
                                  },
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: {
                                      runs: [
                                        {
                                          text: 'Official Artist',
                                          navigationEndpoint: {
                                            browseEndpoint: {
                                              browseId: 'UC_off',
                                              browseEndpointContextSupportedConfigs: {
                                                browseEndpointContextMusicConfig: {
                                                  pageType: 'MUSIC_PAGE_TYPE_ARTIST',
                                                },
                                              },
                                            },
                                          },
                                        },
                                        { text: ' • ' },
                                        { text: '3:12' },
                                      ],
                                    },
                                  },
                                },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
  const parsedVideos = parseYtmSearchTracksResponse(videoPayload, new Set(), { kind: 'video' });
  assert.strictEqual(parsedVideos.tracks[0].artist, 'Jorja Smith');
  assert.strictEqual(parsedVideos.tracks[1].artist, 'Sing2Piano');
  assert.strictEqual(
    parsedVideos.tracks[2].artist,
    'Official Artist',
    'MUSIC_PAGE_TYPE_ARTIST must never be overwritten during YTM video search parsing'
  );

  // 3b. computeTrackQueryCoverage must require whole-word match for short tokens (< 4 chars)
  assert.ok(
    computeTrackQueryCoverage(['me', 'river', 'jorja'], {
      id: 'x',
      title: 'Memories of a River',
      artist: 'Jorja',
      duration: 200,
      formattedDuration: '3:20',
      thumbnailUrl: '',
    }) < 0.75,
    'Short token "me" must not falsely match prefix "memories"'
  );

  // 4. mergeSongFirstResults relevance promotion when Top 5 ATV don't cover query (and blocks karaoke promotion)
  const mergedCoverQuery = mergeSongFirstResults(
    'jorja smith cry me a river',
    [
      { id: 'atv_1', title: 'Cry Me a River', artist: 'Longlivehshawn', duration: 187, formattedDuration: '3:07', thumbnailUrl: '' },
      { id: 'atv_2', title: 'Cry me a River', artist: 'Leah Crane', duration: 224, formattedDuration: '3:44', thumbnailUrl: '' },
      { id: 'atv_3', title: 'Fine Lines', artist: 'Jorja Smith', duration: 216, formattedDuration: '3:36', thumbnailUrl: '' },
    ],
    [
      { id: '-7s5pAQw9-g', title: 'Cry Me a River', artist: 'Justin Timberlake', duration: 218, formattedDuration: '3:38', thumbnailUrl: '' },
      { id: 'VW_UHYs3giU', title: 'Peng Black Girls Remix', artist: 'ENNY', duration: 205, formattedDuration: '3:25', thumbnailUrl: '' },
      { id: '0eVySESfTvw', title: 'Jorja Smith - Cry Me A River (Visual)', artist: 'Jorja Smith', duration: 199, formattedDuration: '3:19', thumbnailUrl: '' },
      { id: '36ElIl1VjEo', title: "Jorja Smith - Don't Watch Me Cry (Karaoke Piano)", artist: 'Sing2Piano', duration: 225, formattedDuration: '3:45', thumbnailUrl: '' },
    ]
  );
  assert.deepStrictEqual(
    mergedCoverQuery.slice(0, 2).map((t) => t.id),
    ['-7s5pAQw9-g', '0eVySESfTvw'],
    'Must promote relevant videos above low-coverage ATV results for covers not released as ATV'
  );
  assert.ok(
    mergedCoverQuery.findIndex((t) => t.id === '36ElIl1VjEo') >
      mergedCoverQuery.findIndex((t) => t.id === 'atv_3'),
    'Karaoke video must not be promoted above ATV tracks when query does not request karaoke'
  );
});

test('Multi-Artist Collab Credits: preserves structured YTM artists, recognizes COLORS session suffix, and never splits single duos', () => {
  // 1. "Folded - A COLORS SHOW" must never treat "Folded" as artist
  const colorsMeta = extractTrackMetadata('Folded - A COLORS SHOW', 'Kehlani e COLORS');
  assert.strictEqual(colorsMeta.primaryArtist, 'Kehlani e COLORS');
  assert.strictEqual(colorsMeta.cleanTitle, 'Folded');
  assert.deepStrictEqual(
    getTrackArtistCandidates('Folded - A COLORS SHOW', 'Kehlani e COLORS'),
    ['Kehlani e COLORS']
  );

  // Collab tail on curator session suffix ("Peng Black Girls Remix - A COLORS SHOW (part. Jorja Smith)")
  const ennyMeta = extractTrackMetadata(
    'Peng Black Girls Remix - A COLORS SHOW (part. Jorja Smith)',
    'ENNY'
  );
  assert.strictEqual(ennyMeta.primaryArtist, 'ENNY');
  assert.strictEqual(ennyMeta.cleanTitle, 'Peng Black Girls Remix');

  // 2. splitArtistCollaborators handles PT-BR "e", commas, "&", "ft."
  assert.strictEqual(artistCandidateMatchesQuery('Henrique & Juliano', 'Henrique e Juliano'), true);
  assert.strictEqual(artistCandidateMatchesQuery('Kehlani', 'Kehlani e COLORS'), false);
  assert.deepStrictEqual(splitArtistCollaborators('Kehlani e COLORS'), ['Kehlani', 'COLORS']);
  assert.deepStrictEqual(splitArtistCollaborators('Kanye West, Ye e Don Toliver'), [
    'Kanye West',
    'Ye',
    'Don Toliver',
  ]);
  assert.deepStrictEqual(splitArtistCollaborators('Beyoncé'), ['Beyoncé']);

  // 3. parseYtmSearchTracksResponse extracts structured artists[] for collabs & single duos, omits for user-channel fan uploads
  const multiArtistPayload = {
    contents: {
      tabbedSearchResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      musicShelfRenderer: {
                        contents: [
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: 'folded_col1' },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'Folded - A COLORS SHOW' }] },
                                  },
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: {
                                      runs: [
                                        {
                                          text: 'Kehlani',
                                          navigationEndpoint: {
                                            browseEndpoint: {
                                              browseId: 'UCONwFIjhxe4MR2sY3Cv0adA',
                                              browseEndpointContextSupportedConfigs: {
                                                browseEndpointContextMusicConfig: {
                                                  pageType: 'MUSIC_PAGE_TYPE_ARTIST',
                                                },
                                              },
                                            },
                                          },
                                        },
                                        { text: ' e ' },
                                        {
                                          text: 'COLORS',
                                          navigationEndpoint: {
                                            browseEndpoint: {
                                              browseId: 'UCwCjP1efcw7BH7JvUgO788A',
                                              browseEndpointContextSupportedConfigs: {
                                                browseEndpointContextMusicConfig: {
                                                  pageType: 'MUSIC_PAGE_TYPE_ARTIST',
                                                },
                                              },
                                            },
                                          },
                                        },
                                        { text: ' • ' },
                                        { text: '4:22' },
                                      ],
                                    },
                                  },
                                },
                              ],
                            },
                          },
                          {
                            musicResponsiveListItemRenderer: {
                              playlistItemData: { videoId: 'duo_hej0001' },
                              flexColumns: [
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: { runs: [{ text: 'Liberdade Provisória' }] },
                                  },
                                },
                                {
                                  musicResponsiveListItemFlexColumnRenderer: {
                                    text: {
                                      runs: [
                                        {
                                          text: 'Henrique e Juliano',
                                          navigationEndpoint: {
                                            browseEndpoint: {
                                              browseId: 'UC_hej_official',
                                              browseEndpointContextSupportedConfigs: {
                                                browseEndpointContextMusicConfig: {
                                                  pageType: 'MUSIC_PAGE_TYPE_ARTIST',
                                                },
                                              },
                                            },
                                          },
                                        },
                                        { text: ' • ' },
                                        { text: '3:05' },
                                      ],
                                    },
                                  },
                                },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
  const parsedMulti = parseYtmSearchTracksResponse(multiArtistPayload, new Set(), { kind: 'song' });
  assert.strictEqual(parsedMulti.tracks[0].artist, 'Kehlani e COLORS');
  assert.deepStrictEqual(parsedMulti.tracks[0].artists, [
    { name: 'Kehlani', id: 'UCONwFIjhxe4MR2sY3Cv0adA' },
    { name: 'COLORS', id: 'UCwCjP1efcw7BH7JvUgO788A' },
  ]);
  assert.strictEqual(parsedMulti.tracks[1].artist, 'Henrique e Juliano');
  assert.deepStrictEqual(parsedMulti.tracks[1].artists, [
    { name: 'Henrique e Juliano', id: 'UC_hej_official' },
  ]);

  // 4. browseParsers & radioParsers also preserve structured artists[]
  const browseItem = parseMusicListTrackItem(
    {
      playlistItemData: { videoId: 'browse_col1' },
      flexColumns: [
        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Folded - A COLORS SHOW' }] } } },
        {
          musicResponsiveListItemFlexColumnRenderer: {
            text: {
              runs: [
                { text: 'Kehlani', navigationEndpoint: { browseEndpoint: { browseId: 'UCONwFIjhxe4MR2sY3Cv0adA' } } },
                { text: ' e ' },
                { text: 'COLORS', navigationEndpoint: { browseEndpoint: { browseId: 'UCwCjP1efcw7BH7JvUgO788A' } } },
              ],
            },
          },
        },
      ],
      fixedColumns: [{ musicResponsiveListItemFixedColumnRenderer: { text: { runs: [{ text: '4:22' }] } } }],
    },
    'Artista'
  );
  assert.deepStrictEqual(browseItem.artists, [
    { name: 'Kehlani', id: 'UCONwFIjhxe4MR2sY3Cv0adA' },
    { name: 'COLORS', id: 'UCwCjP1efcw7BH7JvUgO788A' },
  ]);

  const radioParsed = parsePlaylistPanelItems([
    {
      playlistPanelVideoRenderer: {
        videoId: 'radio_col01',
        title: { runs: [{ text: 'Folded - A COLORS SHOW' }] },
        shortBylineText: {
          runs: [
            { text: 'Kehlani', navigationEndpoint: { browseEndpoint: { browseId: 'UCONwFIjhxe4MR2sY3Cv0adA' } } },
            { text: ' e ' },
            { text: 'COLORS', navigationEndpoint: { browseEndpoint: { browseId: 'UCwCjP1efcw7BH7JvUgO788A' } } },
          ],
        },
        lengthText: { runs: [{ text: '4:22' }] },
      },
    },
  ]);
  assert.deepStrictEqual(radioParsed.tracks[0].artists, [
    { name: 'Kehlani', id: 'UCONwFIjhxe4MR2sY3Cv0adA' },
    { name: 'COLORS', id: 'UCwCjP1efcw7BH7JvUgO788A' },
  ]);
});

test('Title Healing & Relative Video Relevance: pickPreferredTrackTitle cures Content ID titles safely and mergeSongFirstResults promotes clear relative video leads', () => {
  // 1. Spurious Content ID collab ("Blue Lights (part. Dosseh)") -> "Blue Lights | A COLORS SHOW" (with and without query)
  assert.strictEqual(
    pickPreferredTrackTitle(
      'Blue Lights (part. Dosseh)',
      'Jorja Smith - Blue Lights | A COLORS SHOW',
      {
        trackArtist: 'Jorja Smith',
        streamAuthor: 'COLORS',
        isOfficialArtTrack: false,
        query: 'Jorja Smith - Blue Lights | A COLORS SHOW',
      }
    ),
    'Blue Lights | A COLORS SHOW'
  );
  assert.strictEqual(
    pickPreferredTrackTitle(
      'Blue Lights (part. Dosseh)',
      'Jorja Smith - Blue Lights | A COLORS SHOW',
      {
        trackArtist: 'Jorja Smith',
        streamAuthor: 'COLORS',
        isOfficialArtTrack: false,
      }
    ),
    'Blue Lights | A COLORS SHOW',
    'Must still heal spurious Content ID collab without query (/player path)'
  );

  // 2. Superior query coverage restores session suffix even without spurious collab
  assert.strictEqual(
    pickPreferredTrackTitle('Blue Lights', 'Jorja Smith - Blue Lights | A COLORS SHOW', {
      trackArtist: 'Jorja Smith',
      streamAuthor: 'COLORS',
      isOfficialArtTrack: false,
      query: 'Jorja Smith - Blue Lights | A COLORS SHOW',
    }),
    'Blue Lights | A COLORS SHOW'
  );

  // 3. Anti-hallucination: preserves clean cover title ("Cry Me a River")
  assert.strictEqual(
    pickPreferredTrackTitle(
      'Cry Me a River',
      'Jorja Smith - Cry Me A River (Justin Timberlake cover) in the Live Lounge',
      {
        trackArtist: 'Jorja Smith',
        streamAuthor: 'BBC Radio 1',
        isOfficialArtTrack: false,
        query: 'jorja smith cry me a river',
      }
    ),
    'Cry Me a River'
  );

  // 4. Anti-hallucination: never overwrites official Art Track or official artist channel
  assert.strictEqual(
    pickPreferredTrackTitle(
      'Blue Lights (part. Dosseh)',
      'Jorja Smith - Blue Lights | A COLORS SHOW',
      {
        trackArtist: 'Jorja Smith',
        streamAuthor: 'COLORS',
        isOfficialArtTrack: true,
        query: 'Jorja Smith - Blue Lights | A COLORS SHOW',
      }
    ),
    'Blue Lights (part. Dosseh)'
  );
  assert.strictEqual(
    pickPreferredTrackTitle(
      'Blue Lights (part. Dosseh)',
      'Jorja Smith - Blue Lights | A COLORS SHOW',
      {
        trackArtist: 'Jorja Smith',
        streamAuthor: 'Jorja Smith',
        isOfficialArtTrack: false,
        query: 'Jorja Smith - Blue Lights | A COLORS SHOW',
      }
    ),
    'Blue Lights (part. Dosseh)'
  );

  // 5. Anti-hallucination: never replaces title if streamTitle refers to a different song
  assert.strictEqual(
    pickPreferredTrackTitle(
      'Unrelated Track (part. Dosseh)',
      'Jorja Smith - Blue Lights | A COLORS SHOW',
      {
        trackArtist: 'Jorja Smith',
        streamAuthor: 'COLORS',
        isOfficialArtTrack: false,
        query: 'Jorja Smith - Blue Lights | A COLORS SHOW',
      }
    ),
    'Unrelated Track (part. Dosseh)'
  );

  // 6. mergeSongFirstResults: relative video lead (videos[0] 0.67 vs songs[0] 0.17, even if studio ATV sits at #2) promotes COLORS video to #0
  const mergedColors = mergeSongFirstResults(
    'Jorja Smith - Blue Lights | A COLORS SHOW',
    [
      { id: 'atv_light', title: 'Light', artist: 'Blue Light', duration: 200, formattedDuration: '3:20', thumbnailUrl: '' },
      { id: 'pu2ZKXv4m3c', title: 'Blue Lights', artist: 'Jorja Smith', duration: 251, formattedDuration: '4:11', thumbnailUrl: '' },
      { id: 'atv_one', title: 'The One (High Contrast Remix)', artist: 'Jorja Smith', duration: 220, formattedDuration: '3:40', thumbnailUrl: '' },
    ],
    [
      { id: 'fYwRsJAPfec', title: 'Blue Lights (part. Dosseh)', artist: 'Jorja Smith', duration: 219, formattedDuration: '3:39', thumbnailUrl: '' },
      { id: 'vid_other', title: 'Blue Lights (Official Video)', artist: 'Jorja Smith', duration: 245, formattedDuration: '4:05', thumbnailUrl: '' },
    ]
  );
  assert.strictEqual(
    mergedColors[0].id,
    'fYwRsJAPfec',
    'Clear relative video lead (0.67 vs 0.17 at #0, best song 0.67 < 0.75) must promote fYwRsJAPfec to #0'
  );

  // 6b. Anti-regression: if an exact studio ATV (>= 0.75) exists in songs[1..4], a weaker video (0.67) must NOT jump ahead even when songs[0] is noisy
  const mergedWithExactAtvAtIdx1 = mergeSongFirstResults(
    'Jorja Smith - Blue Lights | A COLORS SHOW',
    [
      { id: 'atv_noise', title: 'Light', artist: 'Blue Light', duration: 200, formattedDuration: '3:20', thumbnailUrl: '' },
      { id: 'atv_exact', title: 'Blue Lights | A COLORS SHOW', artist: 'Jorja Smith', duration: 219, formattedDuration: '3:39', thumbnailUrl: '' },
    ],
    [
      { id: 'fYwRsJAPfec', title: 'Blue Lights (part. Dosseh)', artist: 'Jorja Smith', duration: 219, formattedDuration: '3:39', thumbnailUrl: '' },
    ]
  );
  assert.strictEqual(
    mergedWithExactAtvAtIdx1[0].id,
    'atv_noise',
    'Must keep Song-First when an exact ATV (>= 0.75) already sits in top 5 songs'
  );

  // 6c. Unspaced "|" and ":" separators tokenize cleanly in extractQueryTokens and computeTrackQueryCoverage
  assert.deepStrictEqual(extractQueryTokens('Blue Lights|COLORS'), ['blue', 'lights', 'colors']);
  assert.deepStrictEqual(extractQueryTokens('Mac: Tiny Desk'), ['mac', 'tiny', 'desk']);
  assert.strictEqual(
    computeTrackQueryCoverage(['mac', 'tiny', 'desk'], {
      id: 'td_1',
      title: 'Mac: Tiny Desk',
      artist: 'NPR',
      duration: 600,
      formattedDuration: '10:00',
      thumbnailUrl: '',
    }),
    1
  );

  // 7. Non-regression: normal studio query ("Blue Lights Jorja Smith") stays 100% Song-First
  const mergedStudio = mergeSongFirstResults(
    'Blue Lights Jorja Smith',
    [
      { id: 'atv_bl', title: 'Blue Lights', artist: 'Jorja Smith', duration: 251, formattedDuration: '4:11', thumbnailUrl: '' },
    ],
    [
      { id: 'fYwRsJAPfec', title: 'Blue Lights (part. Dosseh)', artist: 'Jorja Smith', duration: 219, formattedDuration: '3:39', thumbnailUrl: '' },
    ]
  );
  assert.strictEqual(
    mergedStudio[0].id,
    'atv_bl',
    'Studio query with full ATV coverage must remain 100% Song-First'
  );
});

test('Provider Contract Helpers: resolveFallbackArtworkUrl, normalizeProviderArtistLabel, isProviderGenericArtistName, isProviderVersionSuffix and reconcileProviderStreamMetadata', () => {
  // 1. resolveFallbackArtworkUrl
  assert.strictEqual(
    resolveFallbackArtworkUrl('dQw4w9WgXcQ'),
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'
  );
  assert.strictEqual(resolveFallbackArtworkUrl('short_id'), null);
  assert.strictEqual(resolveFallbackArtworkUrl('local_12345'), null);
  assert.strictEqual(resolveFallbackArtworkUrl(''), null);
  assert.strictEqual(resolveFallbackArtworkUrl(null), null);

  // 2. isProviderGenericArtistName & normalizeProviderArtistLabel
  assert.strictEqual(isProviderGenericArtistName('Release - Topic'), true);
  assert.strictEqual(isProviderGenericArtistName('Various Artists - Topic'), true);
  assert.strictEqual(isProviderGenericArtistName('Playboi Carti - Topic'), false);
  assert.strictEqual(normalizeProviderArtistLabel('Release - Topic'), '');
  assert.strictEqual(normalizeProviderArtistLabel('Playboi Carti - Topic'), 'Playboi Carti');
  assert.strictEqual(normalizeProviderArtistLabel('AdeleVEVO'), 'Adele');
  assert.strictEqual(normalizeProviderArtistLabel('Leon Thomas (VEVO)'), 'Leon Thomas');
  assert.strictEqual(normalizeProviderArtistLabel('Leon Thomas [Topic]'), 'Leon Thomas');
  assert.strictEqual(normalizeProviderArtistLabel('Topic'), 'Topic');

  // 3. isProviderVersionSuffix
  assert.strictEqual(isProviderVersionSuffix('A COLORS SHOW'), true);
  assert.strictEqual(isProviderVersionSuffix('Tiny Desk Concert'), true);
  assert.strictEqual(isProviderVersionSuffix('Live Lounge'), true);
  assert.strictEqual(isProviderVersionSuffix('James Smith'), false);

  // 4. reconcileProviderStreamMetadata
  const coverReconciled = reconcileProviderStreamMetadata(
    { title: 'Cry Me a River', artist: 'Justin Timberlake' },
    {
      title: 'Jorja Smith - Cry Me A River (Justin Timberlake cover) in the Live Lounge',
      artist: 'Jorja Smith',
      rawAuthor: 'BBC Radio 1',
      isOfficialArtTrack: false,
    }
  );
  assert.strictEqual(coverReconciled.artist, 'Jorja Smith');
  assert.strictEqual(coverReconciled.artistChanged, true);

  const titleReconciled = reconcileProviderStreamMetadata(
    { title: 'Blue Lights (part. Dosseh)', artist: 'Jorja Smith' },
    {
      title: 'Jorja Smith - Blue Lights | A COLORS SHOW',
      artist: 'Jorja Smith',
      rawAuthor: 'COLORS',
      isOfficialArtTrack: false,
    }
  );
  assert.strictEqual(titleReconciled.title, 'Blue Lights | A COLORS SHOW');
  assert.strictEqual(titleReconciled.titleChanged, true);
  assert.strictEqual(titleReconciled.artistChanged, false);
});
