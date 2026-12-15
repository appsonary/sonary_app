/**
 * Miniaturas das telas reais do Sonary usadas no onboarding: Início, player com letras, Baixadas e Fila.
 * Repetem medidas, cores e textos das telas originais, com músicas e capas fictícias. Não são
 * interativas nem lidas pelo TalkBack. Ao mudar uma dessas telas, atualize a miniatura.
 */

import React from 'react';
import { Image, StyleSheet, Text, View } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import {
  ArrowUpDown,
  ChevronRight,
  Coffee,
  FolderDown,
  Guitar,
  Headphones,
  Heart,
  ListMusic,
  ListPlus,
  Maximize2,
  Menu,
  Moon,
  MoreVertical,
  Pause,
  Repeat,
  Search,
  Shuffle,
  SkipBack,
  SkipForward,
  Smartphone,
  X,
} from 'lucide-react-native';
import { theme } from '../theme';
import { PlayingEqualizer } from './PlayingEqualizer';

const HEADER_LOGO = require('../assets/brand-logo-header.png');

/** Largura lógica da tela em miniatura; a altura depende do espaço disponível. */
const SCREEN_WIDTH = 360;
const IDEAL_SCREEN_HEIGHT = 650;
const MIN_SCALE = 0.56;
const MAX_SCALE = 0.82;

/** Capas fictícias: degradê com uma forma simples por cima. */
const COVERS = {
  sunset: { colors: ['#F59E0B', '#7C1D3F'], shape: 'sun' },
  ocean: { colors: ['#38BDF8', '#172554'], shape: 'horizon' },
  tide: { colors: ['#A78BFA', '#3B0764'], shape: 'moon' },
  coral: { colors: ['#FB7185', '#4A0D2B'], shape: 'rings' },
  forest: { colors: ['#34D399', '#064E3B'], shape: 'horizon' },
  sand: { colors: ['#FDE68A', '#92400E'], shape: 'rings' },
} as const;

type CoverName = keyof typeof COVERS;

const Cover: React.FC<{ name: CoverName; size?: number; radius?: number }> = ({
  name,
  size = 48,
  radius = theme.radii.track,
}) => {
  const { colors, shape } = COVERS[name];
  const circle = (diameter: number, top: number, left: number, extra?: object) => (
    <View
      style={{
        position: 'absolute',
        width: size * diameter,
        height: size * diameter,
        borderRadius: size * diameter,
        top: size * top,
        left: size * left,
        backgroundColor: 'rgba(255, 255, 255, 0.55)',
        ...extra,
      }}
    />
  );
  const ring = { backgroundColor: 'transparent', borderWidth: 1, borderColor: 'rgba(255, 255, 255, 0.45)' };
  return (
    <LinearGradient
      colors={[...colors]}
      start={{ x: 0.1, y: 0 }}
      end={{ x: 0.9, y: 1 }}
      style={{ width: size, height: size, borderRadius: radius, overflow: 'hidden' }}
    >
      {shape === 'sun' ? circle(0.46, 0.34, 0.27) : null}
      {shape === 'moon' ? circle(0.3, 0.16, 0.54) : null}
      {shape === 'horizon' || shape === 'moon' ? (
        <View
          style={[styles.coverHorizon, { height: size * 0.36, borderTopRightRadius: size * 0.5 }]}
        />
      ) : null}
      {shape === 'rings' ? (
        <>
          {circle(0.72, 0.14, 0.14, ring)}
          {circle(0.4, 0.3, 0.3, ring)}
        </>
      ) : null}
    </LinearGradient>
  );
};

/** Texto de tamanho fixo, para a miniatura não quebrar quando o sistema usa fonte grande. */
const Label: React.FC<{ style?: any; children: React.ReactNode }> = ({ style, children }) => (
  <Text style={style} numberOfLines={1} allowFontScaling={false}>
    {children}
  </Text>
);

const ScreenGlow: React.FC<{ color: string; height?: number }> = ({ color, height = 190 }) => (
  <LinearGradient
    colors={[`${color}99`, `${color}33`, `${color}00`]}
    style={[styles.glow, { height }]}
  />
);

const AppHeader = () => (
  <View style={styles.appHeader}>
    <Image source={HEADER_LOGO} style={styles.logo} resizeMode="contain" />
    <Menu color="#FFFFFF" size={26} />
  </View>
);

const SearchField: React.FC<{ placeholder: string }> = ({ placeholder }) => (
  <View style={styles.flex}>
    <View style={styles.searchRow}>
      <Search color="#AAAAAA" size={18} />
      <Label style={styles.searchPlaceholder}>{placeholder}</Label>
    </View>
    <View style={styles.searchLine}>
      <View style={styles.searchAccent} />
    </View>
  </View>
);

const TrackRow: React.FC<{
  cover: CoverName;
  title: string;
  artist: string;
  duration: string;
  isPlaying?: boolean;
  onDevice?: boolean;
  /** Sugestão do player: o botão adiciona à fila em vez de abrir o menu. */
  isSuggestion?: boolean;
}> = ({ cover, title, artist, duration, isPlaying, onDevice, isSuggestion }) => (
  <View style={[styles.trackCard, isPlaying && styles.trackCardActive]}>
    <View>
      <Cover name={cover} />
      {isPlaying ? <PlayingEqualizer isPlaying={false} /> : null}
    </View>
    <View style={styles.trackInfo}>
      <Label style={[styles.trackTitle, isPlaying && styles.trackTitleActive]}>{title}</Label>
      <View style={styles.trackMeta}>
        {onDevice ? <Smartphone color="#AAAAAA" size={12} /> : null}
        <Label style={styles.trackArtist}>{artist}</Label>
      </View>
    </View>
    <Label style={styles.trackDuration}>{duration}</Label>
    {isSuggestion ? (
      <ListPlus color="#FFFFFF" size={18} />
    ) : (
      <MoreVertical color={theme.colors.textSecondary} size={20} />
    )}
  </View>
);

const Dock: React.FC<{
  activeTab: 'search' | 'downloads';
  cover: CoverName;
  title: string;
  artist: string;
  tint: string;
}> = ({ activeTab, cover, title, artist, tint }) => {
  const tabs = [
    { id: 'search', label: 'Buscar', Icon: Search },
    { id: 'playlists', label: 'Playlists', Icon: ListMusic },
    { id: 'downloads', label: 'Baixadas', Icon: FolderDown },
  ];
  return (
    <View style={styles.dock}>
      <LinearGradient colors={['#03030300', '#030303', '#030303']} style={styles.dockFade} />
      <View style={[styles.miniPlayer, { backgroundColor: tint }]}>
        <Cover name={cover} size={40} />
        <View style={styles.trackInfo}>
          <Label style={styles.miniTitle}>{title}</Label>
          <Label style={styles.miniArtist}>{artist}</Label>
        </View>
        <View style={styles.miniControls}>
          <Heart color="#FF0000" fill="#FF0000" size={20} />
          <SkipBack color="#FFFFFF" size={20} />
          <Pause color="#FFFFFF" size={24} />
          <SkipForward color="#FFFFFF" size={20} />
        </View>
        <View style={styles.miniProgress} />
      </View>
      <View style={styles.tabBar}>
        {tabs.map(({ id, label, Icon }) => {
          const isActive = id === activeTab;
          return (
            <View key={id} style={styles.tab}>
              <Icon color={isActive ? '#FFFFFF' : '#B3B3B3'} size={22} strokeWidth={isActive ? 2.5 : 1.8} />
              <Label style={[styles.tabLabel, isActive && styles.tabLabelActive]}>{label}</Label>
            </View>
          );
        })}
        <View style={styles.tab}>
          <MaterialCommunityIcons name="hand-heart-outline" color="#B3B3B3" size={22} />
          <Label style={styles.tabLabel}>Apoiar</Label>
        </View>
      </View>
    </View>
  );
};

const GENRES = [
  { label: 'Lo-Fi', Icon: Coffee },
  { label: 'Pop', Icon: Headphones },
  { label: 'Rock', Icon: Guitar },
  { label: 'Acústico', Icon: Moon },
];

const HomePreview: React.FC<{ glow: string }> = ({ glow }) => (
  <View style={styles.flex}>
    <ScreenGlow color={glow} />
    <AppHeader />
    <View style={styles.searchWrap}>
      <SearchField placeholder="Buscar faixas, artistas ou álbuns..." />
    </View>
    <View style={styles.sectionHeader}>
      <Label style={styles.eyebrow}>DESCOBERTA RÁPIDA</Label>
      <Label style={styles.sectionTitle}>O que você quer ouvir?</Label>
    </View>
    <View style={styles.genreRow}>
      {GENRES.map(({ label, Icon }) => (
        <View key={label} style={styles.genreChip}>
          <Icon color="#E5E5EA" size={14} />
          <Label style={styles.genreText}>{label}</Label>
        </View>
      ))}
    </View>
    <View style={[styles.sectionHeader, styles.sectionGap]}>
      <Label style={styles.eyebrow}>RETOMAR</Label>
      <Label style={styles.sectionTitle}>Ouvidas recentemente</Label>
    </View>
    <View style={styles.trackList}>
      <TrackRow cover="sunset" title="Noite de Verão" artist="Aurora Lins" duration="3:24" isPlaying />
      <TrackRow cover="ocean" title="Verão na Varanda" artist="Os Navegantes" duration="2:58" />
      <TrackRow cover="coral" title="Depois da Noite" artist="Marina Sol" duration="4:07" />
      <TrackRow cover="forest" title="Estrada de Terra" artist="Trio Horizonte" duration="3:41" />
      <TrackRow cover="sand" title="Café da Manhã" artist="Marina Sol" duration="2:36" />
    </View>
    <Dock activeTab="search" cover="sunset" title="Noite de Verão" artist="Aurora Lins" tint="#351419" />
  </View>
);

const LYRICS = [
  'A cidade apaga a luz',
  'e o som me leva devagar',
  'feito onda que conduz',
  'todo mundo até o mar',
];

const LyricsPreview: React.FC<{ glow: string }> = ({ glow }) => (
  <View style={[styles.flex, styles.playerSurface]}>
    <ScreenGlow color={glow} height={420} />
    <View style={styles.playerBar}>
      <Cover name="tide" size={48} radius={6} />
      <View style={styles.trackInfo}>
        <Label style={styles.playerTitle}>Maré Alta</Label>
        <Label style={styles.playerArtist}>Aurora Lins</Label>
      </View>
      <View style={styles.playerActions}>
        <Heart color="#FF0000" fill="#FF0000" size={20} />
        <Pause color="#FFFFFF" size={22} />
        <ListMusic color="#FFFFFF" size={20} />
      </View>
    </View>
    <View style={styles.sheetHandle} />
    <View style={styles.playerContent}>
      <View style={styles.lyricsCard}>
        <View style={styles.rowBetween}>
          <Label style={styles.cardTitle}>Letras</Label>
          <View style={styles.expandBtn}>
            <Maximize2 color="#FFFFFF" size={15} />
          </View>
        </View>
        {LYRICS.map((line, index) => (
          <Label key={line} style={[styles.lyric, index === 1 && styles.lyricActive]}>
            {line}
          </Label>
        ))}
      </View>
      <View style={[styles.rowBetween, styles.artistHeader]}>
        <Label style={styles.cardTitle}>Sobre o artista</Label>
        <View style={styles.seeProfile}>
          <Label style={styles.seeProfileText}>Ver perfil</Label>
          <ChevronRight color="#E5E5EA" size={14} />
        </View>
      </View>
      <View style={styles.artistRow}>
        <Cover name="coral" size={46} radius={23} />
        <View>
          <Label style={styles.artistName}>Aurora Lins</Label>
          <Label style={styles.trackArtist}>128 mil inscritos</Label>
        </View>
      </View>
      <View style={styles.divider} />
      <Label style={[styles.cardTitle, styles.relatedTitle]}>Você também pode gostar</Label>
    </View>
    <View style={styles.relatedList}>
      <TrackRow cover="ocean" title="Céu de Abril" artist="Trio Horizonte" duration="3:12" isSuggestion />
      <TrackRow cover="sunset" title="Noite de Verão" artist="Aurora Lins" duration="3:24" isSuggestion />
      <TrackRow cover="forest" title="Estrada de Terra" artist="Trio Horizonte" duration="3:41" isSuggestion />
    </View>
  </View>
);

const DownloadsPreview: React.FC<{ glow: string }> = ({ glow }) => (
  <View style={styles.flex}>
    <View style={styles.flexClip}>
      <ScreenGlow color={glow} />
      <AppHeader />
      <View style={styles.filterRow}>
        {[
          ['Tudo', '48'],
          ['Playlists', '3'],
          ['No dispositivo', '12'],
        ].map(([label, count], index) => (
          <View key={label} style={[styles.filterChip, index === 0 && styles.filterChipActive]}>
            <Label style={[styles.filterText, index === 0 && styles.filterTextActive]}>{label}</Label>
            <Label style={[styles.filterCount, index === 0 && styles.filterCountActive]}>{count}</Label>
          </View>
        ))}
      </View>
      <View style={styles.searchWrap}>
        <SearchField placeholder="Buscar nas baixadas..." />
        <View style={styles.sortBtn}>
          <ArrowUpDown color="#CCCCCC" size={18} />
        </View>
      </View>
      <View style={styles.trackList}>
        <TrackRow cover="ocean" title="Céu de Abril" artist="Trio Horizonte" duration="3:12" isPlaying />
        <TrackRow cover="tide" title="Maré Alta" artist="Aurora Lins" duration="3:50" />
        <TrackRow cover="sand" title="Gravação do ensaio" artist="Minha banda" duration="5:18" onDevice />
        <TrackRow cover="forest" title="Estrada de Terra" artist="Trio Horizonte" duration="3:41" />
        <TrackRow cover="coral" title="Depois da Noite" artist="Marina Sol" duration="4:07" />
        <TrackRow cover="sunset" title="Noite de Verão" artist="Aurora Lins" duration="3:24" />
      </View>
      <Dock activeTab="downloads" cover="ocean" title="Céu de Abril" artist="Trio Horizonte" tint="#132438" />
    </View>
    <View style={styles.offlineBar}>
      <Label style={styles.offlineText}>Você está offline</Label>
    </View>
  </View>
);

const QUEUE: Array<{ cover: CoverName; title: string; artist: string }> = [
  { cover: 'ocean', title: 'Céu de Abril', artist: 'Trio Horizonte' },
  { cover: 'sunset', title: 'Noite de Verão', artist: 'Aurora Lins' },
  { cover: 'coral', title: 'Depois da Noite', artist: 'Marina Sol' },
  { cover: 'sand', title: 'Café da Manhã', artist: 'Marina Sol' },
  { cover: 'tide', title: 'Maré Alta', artist: 'Aurora Lins' },
];

const QueuePreview: React.FC<{ glow: string }> = ({ glow }) => (
  <View style={styles.flex}>
    <ScreenGlow color={glow} height={260} />
    <View style={styles.dimmedPlayer}>
      <Label style={styles.playerEyebrow}>TOCANDO AGORA</Label>
      <Label style={styles.playerContext}>Rádio de Trio Horizonte</Label>
    </View>
    <View style={styles.queueSheet}>
      <View style={styles.sheetHandle} />
      <View style={[styles.rowBetween, styles.queueHeader]}>
        <View>
          <Label style={styles.queueTitle}>Fila</Label>
          <Label style={styles.queueSubtitle}>Tocando agora • Rádio de Trio Horizonte</Label>
        </View>
        <View style={styles.editBtn}>
          <Label style={styles.editText}>Editar</Label>
        </View>
      </View>
      <View style={styles.queueRow}>
        <View>
          <Cover name="forest" size={44} radius={6} />
          <PlayingEqualizer isPlaying={false} />
        </View>
        <View style={styles.queueInfo}>
          <Label style={styles.queueNowTitle}>Estrada de Terra</Label>
          <Label style={styles.queueArtist}>Trio Horizonte</Label>
        </View>
        <View style={styles.queuePlayBtn}>
          <Pause color="#FFFFFF" size={18} strokeWidth={1.85} />
        </View>
      </View>
      <View style={[styles.divider, styles.queueDivider]} />
      <View style={[styles.rowBetween, styles.queueSection]}>
        <Label style={styles.queueSectionLabel}>A seguir</Label>
        <Label style={styles.queueArtist}>25 músicas • 1:24:10</Label>
      </View>
      <View style={styles.flexClip}>
        {QUEUE.map(({ cover, title, artist }) => (
          <View key={title} style={styles.queueRow}>
            <Cover name={cover} size={44} radius={6} />
            <View style={styles.queueInfo}>
              <Label style={styles.queueItemTitle}>{title}</Label>
              <Label style={styles.queueArtist}>{artist}</Label>
            </View>
          </View>
        ))}
      </View>
      <View style={styles.queueBar}>
        {[
          { label: 'Aleatório', Icon: Shuffle },
          { label: 'Repetir', Icon: Repeat },
          { label: 'Fechar', Icon: X },
        ].map(({ label, Icon }) => (
          <View key={label} style={styles.queueAction}>
            <Icon color="#FFFFFF" size={20} />
            <Label style={styles.queueActionText}>{label}</Label>
          </View>
        ))}
      </View>
    </View>
  </View>
);

/** Moldura de celular que encaixa a tela em miniatura na altura disponível. */
export const PreviewFrame: React.FC<{ height: number; children: React.ReactNode }> = ({
  height,
  children,
}) => {
  const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, height / IDEAL_SCREEN_HEIGHT));
  const width = SCREEN_WIDTH * scale;
  const screenHeight = height / scale;
  return (
    <View style={[styles.frame, { width: width + FRAME_BORDER * 2, height: height + FRAME_BORDER * 2 }]}>
      <View
        style={[
          styles.screen,
          {
            height: screenHeight,
            // A escala parte do centro: recentraliza a tela lógica dentro da moldura
            left: (width - SCREEN_WIDTH) / 2,
            top: (height - screenHeight) / 2,
            transform: [{ scale }],
          },
        ]}
      >
        {children}
      </View>
    </View>
  );
};

export interface OnboardingSlide {
  id: string;
  title: string;
  body: string;
  /** Cor do brilho no topo do onboarding e da própria miniatura. */
  glow: string;
  Preview: React.FC<{ glow: string }>;
}

export const ONBOARDING_SLIDES: OnboardingSlide[] = [
  {
    id: 'search',
    title: 'Encontre o que quer ouvir',
    body: 'Busque por música ou artista, ou cole um link.',
    glow: '#8F0011',
    Preview: HomePreview,
  },
  {
    id: 'player',
    title: 'Cante junto, verso a verso',
    body: 'Letras sincronizadas em um player que acompanha as cores da capa.',
    glow: '#5B21B6',
    Preview: LyricsPreview,
  },
  {
    id: 'offline',
    title: 'Sua música, mesmo sem internet',
    body: 'Baixe suas favoritas e ouça também os arquivos do celular.',
    glow: '#1D4ED8',
    Preview: DownloadsPreview,
  },
  {
    id: 'radio',
    title: 'Uma música puxa a outra',
    body: 'Inicie uma rádio a partir de qualquer faixa e guarde o que gostar em playlists.',
    glow: '#047857',
    Preview: QueuePreview,
  },
];

const FRAME_BORDER = 5;

const styles = StyleSheet.create({
  frame: {
    borderWidth: FRAME_BORDER,
    borderColor: '#1C1C1F',
    borderRadius: 32,
    overflow: 'hidden',
    backgroundColor: theme.colors.background,
  },
  screen: { position: 'absolute', width: SCREEN_WIDTH, backgroundColor: theme.colors.background },
  flex: { flex: 1 },
  flexClip: { flex: 1, overflow: 'hidden' },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  glow: { position: 'absolute', top: 0, left: 0, right: 0 },
  divider: { height: 1, backgroundColor: 'rgba(255, 255, 255, 0.08)' },
  coverHorizon: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0, 0, 0, 0.35)',
  },

  // Cabeçalho e busca
  appHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 18,
    paddingBottom: 6,
  },
  logo: { width: 110, height: 38 },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 10, height: 42 },
  searchPlaceholder: { color: '#71717A', fontSize: 16 },
  searchLine: { height: 1, backgroundColor: 'rgba(255, 255, 255, 0.16)', alignItems: 'center' },
  searchAccent: { width: '35%', height: 1, backgroundColor: '#B91C1C' },

  // Início
  sectionHeader: { paddingHorizontal: 16, paddingTop: 10 },
  sectionGap: { paddingTop: 24 },
  eyebrow: {
    fontSize: 11,
    fontWeight: '700',
    color: '#8E8E93',
    letterSpacing: 1.1,
    marginBottom: 4,
  },
  sectionTitle: { fontSize: 20, fontWeight: '700', color: '#FFFFFF', letterSpacing: -0.3 },
  genreRow: { flexDirection: 'row', gap: 8, paddingLeft: 16, marginTop: 12 },
  genreChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  genreText: { fontSize: 13, fontWeight: '500', color: '#E5E5EA' },

  // Faixas
  trackList: { paddingTop: 8 },
  trackCard: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 8,
    marginHorizontal: 8,
    marginBottom: 2,
    borderRadius: 12,
    height: 64,
  },
  trackCardActive: { backgroundColor: '#141414' },
  trackInfo: { flex: 1, minWidth: 0, marginLeft: 12 },
  trackTitle: { fontSize: 14, fontWeight: '500', color: '#FFFFFF', marginBottom: 3 },
  trackTitleActive: { color: theme.colors.brandPrimary, fontWeight: '700' },
  trackMeta: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  trackArtist: { fontSize: 12, color: '#AAAAAA' },
  trackDuration: { fontSize: 12, color: '#AAAAAA', marginHorizontal: 12 },

  // Mini player e abas
  dock: { position: 'absolute', left: 0, right: 0, bottom: 0 },
  dockFade: { position: 'absolute', left: 0, right: 0, top: 24, bottom: 0 },
  miniPlayer: {
    height: 56,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    overflow: 'hidden',
  },
  miniTitle: { fontSize: 13.5, fontWeight: '700', color: '#FFFFFF' },
  miniArtist: { fontSize: 12, color: '#B3B3B3', marginTop: 1 },
  miniControls: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingRight: 6 },
  miniProgress: {
    position: 'absolute',
    left: 0,
    bottom: 0,
    width: '54%',
    height: 2.5,
    backgroundColor: '#FFFFFF',
  },
  tabBar: { flexDirection: 'row', paddingTop: 12, paddingBottom: 16 },
  tab: { flex: 1, alignItems: 'center', gap: 3 },
  tabLabel: { fontSize: 11, color: '#B3B3B3' },
  tabLabelActive: { color: '#FFFFFF', fontWeight: '600' },

  // Player com letras
  playerSurface: { backgroundColor: '#0D0817' },
  playerBar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingTop: 22 },
  playerTitle: { fontSize: 14.5, fontWeight: '700', color: '#FFFFFF' },
  playerArtist: { fontSize: 12.5, color: '#B3B3B3', marginTop: 1 },
  playerActions: { flexDirection: 'row', alignItems: 'center', gap: 18 },
  sheetHandle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255, 255, 255, 0.35)',
    alignSelf: 'center',
    marginVertical: 12,
  },
  playerContent: { paddingHorizontal: 20 },
  lyricsCard: {
    borderRadius: 24,
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    backgroundColor: '#4C2A8C',
  },
  cardTitle: { fontSize: 16, fontWeight: '700', color: '#FFFFFF', letterSpacing: -0.2 },
  expandBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(255, 255, 255, 0.14)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  lyric: {
    color: 'rgba(255, 255, 255, 0.45)',
    fontSize: 17,
    fontWeight: '600',
    lineHeight: 25,
    marginTop: 10,
  },
  lyricActive: { color: '#FFFFFF', fontSize: 20, fontWeight: '800', lineHeight: 28 },
  artistHeader: { marginTop: 20 },
  seeProfile: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  seeProfileText: { fontSize: 12, fontWeight: '500', color: '#E5E5EA' },
  artistRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 12, marginBottom: 18 },
  artistName: { fontSize: 15, fontWeight: '700', color: '#FFFFFF', marginBottom: 2 },
  relatedTitle: { marginTop: 18 },
  relatedList: { paddingHorizontal: 4, paddingTop: 6 },

  // Baixadas
  filterRow: { flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingVertical: 8 },
  filterChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 38,
    paddingHorizontal: 15,
    borderRadius: 19,
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
  },
  filterChipActive: { backgroundColor: '#FFFFFF', borderColor: '#FFFFFF' },
  filterText: { color: '#FFFFFF', fontSize: 13.5, fontWeight: '500' },
  filterTextActive: { color: '#030303', fontWeight: '700' },
  filterCount: { color: '#9A9A9A', fontSize: 13.5, fontWeight: '500' },
  filterCountActive: { color: '#444444' },
  sortBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  offlineBar: {
    height: 30,
    backgroundColor: '#2A2A2A',
    alignItems: 'center',
    justifyContent: 'center',
  },
  offlineText: { color: '#FFFFFF', fontSize: 12, fontWeight: '600' },

  // Fila
  dimmedPlayer: { height: 76, alignItems: 'center', paddingTop: 22, opacity: 0.5 },
  playerEyebrow: { fontSize: 11, fontWeight: '700', color: '#AAAAAA', letterSpacing: 1.4 },
  playerContext: { fontSize: 13, fontWeight: '600', color: '#FFFFFF', marginTop: 3 },
  queueSheet: {
    flex: 1,
    backgroundColor: '#181818',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
  },
  queueHeader: { paddingHorizontal: 20, paddingBottom: 10 },
  queueTitle: { color: '#FFFFFF', fontSize: 22, fontWeight: '700', letterSpacing: -0.3 },
  queueSubtitle: { color: '#AAAAAA', fontSize: 12, fontWeight: '500', marginTop: 2 },
  editBtn: {
    backgroundColor: '#2A2A2A',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 20,
  },
  editText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },
  queueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    height: 60,
    paddingHorizontal: 20,
  },
  queueInfo: { flex: 1, minWidth: 0 },
  queueNowTitle: { color: theme.colors.brandPrimary, fontSize: 15, fontWeight: '700' },
  queueItemTitle: { color: '#FFFFFF', fontSize: 14, fontWeight: '600' },
  queueArtist: { color: '#AAAAAA', fontSize: 12, marginTop: 2 },
  queuePlayBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1.5,
    borderColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  queueDivider: { marginHorizontal: 20, marginVertical: 10 },
  queueSection: { paddingHorizontal: 20, marginBottom: 4 },
  queueSectionLabel: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  queueBar: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 18,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.06)',
  },
  queueAction: {
    flex: 1,
    height: 58,
    borderRadius: 10,
    backgroundColor: '#2A2A2A',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  queueActionText: { color: '#FFFFFF', fontSize: 12, fontWeight: '600' },
});
