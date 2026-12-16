# Sonary — Offline-First & Extensible Audio Player

> Player de áudio Android com interface **Dark OLED**, arquitetura **Client-Side Pura (Zero-Backend)** e suporte a **fontes de mídia externas isoladas** (*plugins* em sandbox WebView). Desenvolvido sobre **Expo SDK 51**, **React Native Track Player v4.1+**, **Expo SQLite** e subsistemas nativos do **Android 14+ (API 34)**.

O Sonary reproduz **músicas locais do aparelho** e **faixas offline baixadas** nativamente. Para busca, catálogo, rádio e streaming online, o usuário pode conectar opcionalmente uma fonte de músicas externa compatível com o contrato `MediaProvider`.

---

## ⚡ Guia Rápido do Desenvolvedor

| Comando | Para que serve? | O que faz? |
| :--- | :--- | :--- |
| **`npm run setup`** | **Configurar do zero** | Executa `npm install`, gera a pasta `android/` limpa (`expo prebuild --clean`) e aplica os patches nativos. |
| **`npm run android`** | **Rodar no Android** | Aplica [`scripts/patch-android.js`](./scripts/patch-android.js), configura `adb reverse` das portas 8081 (Metro) e 3000 (site local), compila/instala o APK debug e mantém o Metro Bundler ativo. |
| **`npm test`** | **Suíte automatizada** | Executa os **356 testes** do core (UI, SQLite, player, auth/DAU, backup, rede, sandbox de extensões e plugins CNG) de forma 100% offline. |
| **`npm run clean`** | **Limpeza profunda** | Encerra daemons do Gradle (`gradlew.bat --stop`, evitando travas `EPERM`/`EBUSY` no Windows) e remove `node_modules/`, `android/` e `.expo/`. |
| **`npm run build:apk`** | **APK Release local** | Gera o APK standalone de produção assinado (requer keystore configurada via `npm run init:keystore`). |
| **`npm run release`** | **Publicar versão** | Automatiza bump de versão e fluxo de release (integrado ao CI em [`.github/workflows/release.yml`](./.github/workflows/release.yml)). |

---

## 🔌 Arquitetura de Fontes Externas (`MediaProvider` em Sandbox)

O núcleo do Sonary é totalmente desacoplado de qualquer plataforma de streaming. Todo acesso online passa por uma extensão externa carregada pelo usuário em **Menu → Fonte de músicas**:

- **Isolamento em WebView (Sandbox):** o bundle da extensão executa em uma WebView oculta ([`components/MediaProviderWebViewHost.tsx`](./components/MediaProviderWebViewHost.tsx)) com CSP restritiva (`default-src 'none'`), comunicando-se com o app apenas via ponte RPC.
- **Integridade SHA-256:** [`services/mediaExtensionManager.ts`](./services/mediaExtensionManager.ts) valida o hash SHA-256 do `bundle.js` na instalação e em toda inicialização, bloqueando execução em caso de adulteração em disco.
- **Firewall HTTP anti-SSRF:** todas as requisições de rede da extensão passam pelo host (`executeExtensionFetch`), que bloqueia HTTP não-criptografado, IPs locais/privados (`127.0.0.1`, LAN, loopback) e qualquer domínio não declarado em `allowedHosts` no manifesto.
- **Fluxo transparente de gerenciamento:** instalação em 2 etapas com revisão de domínios autorizados, troca/remoção protegida por confirmação em 2 etapas (alerta sobre playlists + frase de confirmação) e degradação automática da UI quando não há fonte conectada (mantendo músicas baixadas e arquivos locais 100% reproduzíveis).

### Criando sua própria fonte (`manifest.json` + `bundle.js`)

Desenvolvedores podem criar provedores próprios (ex.: servidores pessoais, catálogos independentes ou extensões da comunidade) publicando um `manifest.json` (schema v1) e um `bundle.js` auto-contido que registre um objeto compatível com a interface `MediaProvider` ([`services/mediaProvider.ts`](./services/mediaProvider.ts)) em `globalThis.__SONARY_REGISTER_PROVIDER__(provider)`:

```json
{
  "schemaVersion": 1,
  "id": "minha-fonte-custom",
  "name": "Minha Fonte",
  "version": "1.0.0",
  "description": "Descrição da fonte de mídia.",
  "repo": "https://github.com/usuario/repositorio",
  "entry": "./bundle.js",
  "sha256": "<hash-sha256-hex-64-chars-do-bundle-js>",
  "allowedHosts": ["api.exemplo.com"],
  "syncRules": {
    "letterboxThumbSubstrings": ["thumb_4x3.jpg"]
  }
}
```

> **Aviso de responsabilidade:** o Sonary é um player independente e não hospeda, controla nem se responsabiliza pelo conteúdo, disponibilidade ou licenciamento de fontes externas instaladas pelo usuário.

---

## 🛡️ Continuous Native Generation (CNG) & A Pasta `android/`

A pasta `android/` é propositalmente ignorada no [`.gitignore`](./.gitignore) e **não deve ser versionada**. 100% das customizações nativas são geradas de forma reproduzível via **Expo Config Plugins** e [`scripts/patch-android.js`](./scripts/patch-android.js):

| Plugin CNG | Responsabilidade Nativa |
| :--- | :--- |
| [`plugins/withTrackPlayerFGS.js`](./plugins/withTrackPlayerFGS.js) | Declara `foregroundServiceType="mediaPlayback"` e `android:exported="true"` no `MusicService` (Android 14+ / API 34) e aplica guardas no ciclo de vida do serviço. |
| [`plugins/withAndroidStartupFix.js`](./plugins/withAndroidStartupFix.js) | Ajusta `MainActivity.kt`, `MainApplication.kt` e tema `#000000`, prevenindo deadlocks de janela (`mShownAlpha = 0.0`) e flashes claros no boot. |
| [`plugins/withBackgroundDownloads.js`](./plugins/withBackgroundDownloads.js) | Configura WorkManager e Foreground Service (`dataSync`) para manter downloads offline ativos em segundo plano. |
| [`plugins/withLocalMediaLibrary.js`](./plugins/withLocalMediaLibrary.js) | Módulo nativo Kotlin para leitura da biblioteca de áudios locais do aparelho (`MediaStore` / `READ_MEDIA_AUDIO`). |
| [`plugins/withStreamHeadCacheProxy.js`](./plugins/withStreamHeadCacheProxy.js) | Proxy HTTP local (`127.0.0.1`) para cache dos primeiros segundos de faixas da biblioteca (início instantâneo de áudio). |
| [`plugins/withAppUpdater.js`](./plugins/withAppUpdater.js) | Suporte nativo à verificação e instalação de atualizações do APK (`FileProvider` / `REQUEST_INSTALL_PACKAGES`). |
| [`plugins/withReleaseSigning.js`](./plugins/withReleaseSigning.js) | Injeta configuração segura de assinatura de release no Gradle a partir de variáveis de ambiente. |

---

## 1. Visão Geral da Arquitetura

```text
┌────────────────────────────────────────────────────────────────────────┐
│                          SONARY CLIENT (ANDROID)                       │
│                                                                        │
│   ┌────────────────────┐    ┌─────────────────────┐    ┌────────────┐  │
│   │    App.tsx (UI)    │    │  services/player.ts │    │  index.ts  │  │
│   │  Dark OLED + Boot  │───>│ Singleton Idempot.  │───>│ Entry Point│  │
│   │  3 Tiers (0/1/2)   │    │ autoInterruptions   │    │ Pre-reg.   │  │
│   └────────────────────┘    └─────────────────────┘    └────────────┘  │
│        │          │                    │                      │        │
│        ▼          ▼                    ▼                      ▼        │
│   ┌──────────┐ ┌──────────┐  ┌────────────────────┐    ┌────────────┐  │
│   │ Sandbox  │ │ SQLite & │  │ TrackPlayer v4.1+  │    │ service.js │  │
│   │ WebView  │ │ Scoped   │  │ Foreground Service │    │ Audio Focus│  │
│   │ Extension│ │ Storage  │  │ MediaSession/Notif │    │ RemoteDuck │  │
│   └──────────┘ └──────────┘  └────────────────────┘    └────────────┘  │
│        │          │                    │                               │
│        ▼          ▼                    ▼                               │
│   ┌──────────┐ ┌──────────┐  ┌────────────────────┐                    │
│   │ Firewall │ │ Backup   │  │ Android Media Core │                    │
│   │ allowed  │ │ JSON &   │─>│ ExoPlayer + Local  │                    │
│   │ Hosts    │ │ Genjutsu │  │ Head-Cache Proxy   │                    │
│   └──────────┘ └──────────┘  └────────────────────┘                    │
└────────────────────────────────────────────────────────────────────────┘
```

### Principais Subsistemas

- **Boot Rápido em 3 Camadas (Cold Start):**
  - *Tier 0:* leitura em lote do SQLite (`PRAGMA user_version` + `getAppSettingsBatch`), playlists, histórico, faixas locais e metadados da extensão (`hydrateExtensionMetadataFast`, sem tocar no `bundle.js` ainda) aplicados em um único `batchUiUpdates()`.
  - *Tier 1:* inicialização do `TrackPlayer`, restauração da sessão, verificação SHA-256 do bundle (`hydrateExtensionBundleAndVerify`) e fila de downloads.
  - *Tier 2 (escalonado em background):* proxy de head-cache, prefetch, permissões de notificação, limpeza de órfãos e checagem de atualização.
- **Player Nativo & Resiliência de Streaming ([`services/player.ts`](./services/player.ts), [`service.js`](./service.js)):**
  - `react-native-track-player` v4.1+ com `RemoteDuck` (perda permanente, pausa transitória e retomada de foco), `autoHandleInterruptions: true` e repasse dinâmico de `userAgent`/`headers` retornados pelo `MediaProvider` ativo para o `ExoPlayer`.
  - Auto-recuperação em `Event.PlaybackError` e fallback local (`file://`) sem travar a reprodução.
- **Head-Cache Local ([`services/headCache.ts`](./services/headCache.ts)):**
  - Proxy local para pré-aquecer os primeiros segundos das faixas mais acessadas e acelerar o tempo até o primeiro áudio (*TTFA*). Fica automaticamente inativo quando não há fonte conectada ou o aparelho está offline.
- **Persistência SQLite & Download Atômico ([`services/database.ts`](./services/database.ts), [`services/storage.ts`](./services/storage.ts)):**
  - Banco SQLite (`sonary.db`) com `WAL`, consultas em lote (`getDownloadedTrackIds`, `getAppSettingsBatch`) e cache persistido de proporção de capas.
  - Downloads gravados em `.part`, validados contra `Content-Length`, checagem mínima de espaço livre (25 MB), promoção atômica para `.m4a` e higienização de arquivos órfãos (`syncAndCleanStorage`).
- **Backup & Restauração Local-First ([`services/backup.ts`](./services/backup.ts), [`components/BackupModal.tsx`](./components/BackupModal.tsx)):**
  - Exporta/importa JSON (via Share Sheet ou Android SAF) contendo playlists, músicas curtidas, capas personalizadas em base64 (validadas por *magic bytes*), histórico de reprodução/busca, fila offline e **URL da fonte de músicas configurada**.
  - Ao restaurar em uma reinstalação limpa, valida a URL na fronteira de confiança e reativa a fonte automaticamente (com degradação segura caso o aparelho esteja offline).
- **Letras & Metadados Puros ([`services/lyrics.ts`](./services/lyrics.ts), [`services/trackMetadata.ts`](./services/trackMetadata.ts)):**
  - Letras sincronizadas/estáticas via LRCLIB com cache em SQLite e normalização pura de títulos, artistas e durações.

---

## 2. Estrutura de Arquivos

| Arquivo / Diretório | Responsabilidade |
| :--- | :--- |
| [`App.tsx`](./App.tsx) | Interface principal, navegação responsiva, boot em 3 camadas, integração com player, SQLite, rede e extensão. |
| [`index.ts`](./index.ts) & [`service.js`](./service.js) | Registro antecipado do `PlaybackService` nativo e tratamento de eventos remotos / Audio Focus. |
| [`services/mediaProvider.ts`](./services/mediaProvider.ts) | Contrato `MediaProvider`, registry do provedor ativo e cache de proporção de capas. |
| [`services/mediaExtensionManager.ts`](./services/mediaExtensionManager.ts) | Ciclo de vida de extensões, normalização GitHub, verificação SHA-256 e firewall HTTP anti-SSRF. |
| [`services/api.ts`](./services/api.ts) | Fachada agnóstica unificando o `MediaProvider` ativo, letras e metadados. |
| [`services/player.ts`](./services/player.ts) | Singleton do `TrackPlayer`, gerenciamento de fila, headers de stream e telemetria TTFA. |
| [`services/headCache.ts`](./services/headCache.ts) | Orquestração do proxy nativo de head-cache e pré-aquecimento da biblioteca. |
| [`services/database.ts`](./services/database.ts) | Persistência SQLite (`playlists`, `downloaded_tracks`, histórico, `app_settings`, cache de letras). |
| [`services/storage.ts`](./services/storage.ts) | Scoped Storage, fila de downloads em background, validação atômica e mídia local do aparelho. |
| [`services/backup.ts`](./services/backup.ts) | Exportação, validação estrita e restauração de backup JSON (incluindo fonte de músicas) e playlists individuais. |
| [`services/auth.ts`](./services/auth.ts) & [`services/authApi.ts`](./services/authApi.ts) | Login com Google (opcional por env), tokens em `expo-secure-store`, refresh *single-flight* e check-in diário (DAU). |
| [`services/networkStatus.ts`](./services/networkStatus.ts) | Monitoramento de conectividade (`online` / `weak` / `offline`) com debounce e detecção de buffering/timeout. |
| [`components/LoginScreen.tsx`](./components/LoginScreen.tsx) | Tela de entrada Dark OLED com Login com Google (exibida apenas quando `EXPO_PUBLIC_AUTH_ENABLED=true`). |
| [`components/OnboardingFlow.tsx`](./components/OnboardingFlow.tsx) & [`services/onboarding.ts`](./services/onboarding.ts) | Apresentação exibida na primeira instalação (ou em **Menu → Conhecer o Sonary**), com conexão de fonte e importação de playlists opcionais no final. |
| [`components/MediaProviderWebViewHost.tsx`](./components/MediaProviderWebViewHost.tsx) | Host WebView isolado com CSP e ponte RPC bidirecional para a extensão ativa. |
| [`components/MediaProviderExtensionModal.tsx`](./components/MediaProviderExtensionModal.tsx) | Bottom sheet para instalar, gerenciar, atualizar, trocar e remover fontes de músicas. |
| [`components/BackupModal.tsx`](./components/BackupModal.tsx) | Interface de exportação, preview e restauração de backups JSON. |
| [`components/NowPlayingModal.tsx`](./components/NowPlayingModal.tsx) | Player em tela cheia com abas *A Seguir*, *Letras* e *Relacionados*, scrubber e gestos fluidos. |
| [`components/SideDrawerMenu.tsx`](./components/SideDrawerMenu.tsx) | Menu lateral com fila de downloads, status da fonte de músicas, backup, configurações e atualizações. |
| [`theme.ts`](./theme.ts) & [`DESIGN.md`](./DESIGN.md) | Tokens de design Dark OLED (`#030303`, `#181818`, `#FF0000`) e especificação visual. |
| [`plugins/`](./plugins) & [`scripts/`](./scripts) | Plugins Expo CNG e scripts de automação (`setup`, `clean`, `patch-android`, `run-android`, `build-apk`, `init-keystore`, `release`). |
| [`tests/`](./tests) | **356 testes automatizados** (`npm test`) executando totalmente offline e independentes de fontes externas. |

---

## 3. Desenvolvimento Local

> **Importante:** Por utilizar módulos nativos (`react-native-track-player`, `expo-sqlite`, `react-native-webview` e plugins Kotlin), **o Expo Go padrão não é suportado**. Use sempre o **Expo Dev Client** / build nativo.

### Pré-requisitos
- **Node.js** v18+ (CI roda em Node 22)
- **JDK 17 LTS** (`JAVA_HOME`)
- **Android SDK** Platform 34 e Build-Tools `34.0.0` (`ANDROID_HOME`)
- Emulador Android (API 34) ou aparelho físico com **Depuração USB**

### Comandos essenciais
```bash
# 1. Primeira configuração (ou após clean)
npm run setup
npm run android

# 2. Rodar testes e checagem de tipos
npx tsc --noEmit
npm test

# 3. Se o APK debug já está instalado e só precisa do Metro
npm start
```

### Variáveis de Ambiente (Login com Google & DAU)

Por padrão (sem arquivo `.env`), o Sonary executa em **modo standalone/open-source**: **não exige login** e **não realiza chamadas** para a API de autenticação ou check-in diário (DAU).

Para ativar ou apontar para sua API local/produção, copie [`.env.example`](./.env.example) para `.env` (arquivo ignorado no Git):

| Variável | Padrão | Descrição |
| :--- | :--- | :--- |
| `EXPO_PUBLIC_AUTH_ENABLED` | `false` | `true` ativa o gate de Login com Google, seção de Conta em Configurações e check-in diário (DAU); `false` desativa completamente. |
| `EXPO_PUBLIC_API_URL` | `http://localhost:3000` (dev) / `https://appsonary.com` (prod) | URL base da API (`/api/v1/*`) quando `EXPO_PUBLIC_AUTH_ENABLED=true`. Aceita dev (ex.: `http://localhost:3000`) ou produção (`https://appsonary.com`). Em builds release (`__DEV__ === false`), URLs `http://` locais são bloqueadas por segurança. |

Após criar ou alterar o `.env`, reinicie o Metro limpando o cache:
```bash
npx expo start --dev-client -c
```

**Site/API local no emulador:** com o `sonary_site` rodando na porta 3000, `http://localhost:3000` só chega ao PC com o túnel ADB. O `npm run android` já o cria; se usar só `npm start` ou reiniciar o emulador, rode:
```bash
adb reverse tcp:3000 tcp:3000
```
Não use `10.0.2.2`: o Google não aceita IP como origem autorizada e o login em `/apoiar` falha com 403.

> Nos builds oficiais de produção via [`.github/workflows/release.yml`](./.github/workflows/release.yml), o CI injeta automaticamente `EXPO_PUBLIC_AUTH_ENABLED=true` e `EXPO_PUBLIC_API_URL=https://appsonary.com`.

### Diagnóstico rápido

| Sintoma | Causa | Solução |
| :--- | :--- | :--- |
| **Tela branca no debug** | Metro desligado ou sem túnel ADB 8081. | Use `npm run android` (executa `adb reverse tcp:8081 tcp:8081` e inicia o Metro). |
| **Tela preta no Android 14** | Deadlock do `DevLoadingView` no WindowManager. | Corrigido por [`plugins/withAndroidStartupFix.js`](./plugins/withAndroidStartupFix.js) + `npm run patch:android`. |
| **`EPERM` ao apagar pastas no Windows** | Daemon do Gradle travando arquivos em `android/`. | Use `npm run clean` (encerra o Gradle antes de limpar). |

### Logs nativos do player
```bash
adb logcat -s MusicService:D TrackPlayer:D ExoPlayer:D ReactNativeJS:D
```

---

## 4. Build de Produção e Release

O projeto conta com automação local e CI em [`.github/workflows/release.yml`](./.github/workflows/release.yml) (que executa `npm ci`, `npm test`, prebuild nativo, assinatura e publicação do APK a cada tag `v*`).

### Build local assinado (APK standalone)
```bash
# 1. Criar/configurar keystore local (uma única vez)
npm run init:keystore

# 2. Compilar APK de produção assinado
npm run build:apk
```

O APK gerado fica em `android/app/build/outputs/apk/release/`.

---

## 📄 Licença

Distribuído sob a licença **GNU General Public License v3.0 (GPL-3.0)**. Consulte [`LICENSE`](./LICENSE).
