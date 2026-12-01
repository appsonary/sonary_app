# Diagnóstico de TTFA (Tap → 1º Áudio) — Genjutsu HIT & MISS

> Escopo: caminho crítico entre o toque do usuário e o primeiro sample de áudio no Sonary (Android / `react-native-track-player` 4.1.2 / KotlinAudio v2.1.0 / ExoPlayer 2).
> Data da análise: 2026-11-29. Estimativas marcadas **[inferido]** devem ser confirmadas pela instrumentação da Fase 0.

## Resumo executivo

A hipótese de bloqueio por `moov`/`sidx` no proxy **muito provavelmente não é o vilão**. O código mostra que o proxy entrega o head inteiro antes de esperar a cauda. Os gargalos reais são:

- **Round-trips sequenciais no bridge executados na main thread Android** (o `MusicModule` do RNTP usa `MainScope`).
- **Trabalho de JS/React concorrente** dentro da janela crítica (resolução da cauda antes do play, re-renders do `App`).
- **No MISS, auto-competição de rede**: um download duplicado do head disputa banda com o ExoPlayer.
- **Métrica de TTFA contaminada**: ela é medida dentro de um `useEffect` pós-render.

**O Genjutsu deve ser mantido.** O RNTP 4.1.2 usa ExoPlayer 2 (sem `PreloadManager` do Media3). O `SimpleCache` do ExoPlayer não pode ser pré-semeado, porque a chave é a URL assinada e o RNTP não expõe `customCacheKey`. O proxy local é o único ponto de controle de bytes sem reescrever a camada de áudio.

Divergências entre a descrição do problema e o código real:

- O fluxo de toque é `handleSelectTrack` (não `handlePlayTrack`).
- O cliente InnerTube fica em `media-provider/infra/innerTubeClient.ts`.
- Os arquivos Kotlin gerados são `SonaryStreamProxyServer.kt`, `SonaryHeadCacheStore.kt` e `SonaryStreamProxyModule.kt`.

---

## 1. Diagnóstico baseado em evidências

### H1 — Container MP4 (`moov`/`sidx`) e bloqueio na cauda → provavelmente descartada

- O formato selecionado é o itag 140 (`extractAudioStream.ts`, `audioFormats.find((f) => f.itag === 140)`). Trata-se de **MP4 fragmentado**, com `ftyp` + `moov` + `sidx` no início do arquivo.
- `SonaryHeadCacheStore.isValidMp4Head` só aceita heads que começam com `ftyp`.
- `HEAD_CHUNK_SIZE = 163_840` (160 KB) equivale a cerca de 10 s @ 128 kbps. O head é auto-decodificável: o `FragmentedMp4Extractor` lê sequencialmente, sem buscar o fim do arquivo **[inferido do comportamento do ExoPlayer]**.
- Em `serveHeadAndTail`, os headers HTTP e os bytes do head são escritos e recebem `flush()` **antes** de `awaitTailStream(entry.videoId)`. O ExoPlayer recebe cerca de 10 s de áudio imediatamente.
- O proxy só bloqueia antes do primeiro byte em `startOffset >= headLen` ou com `knownTotal <= 0` + `Range`, o que leva a `serveDirectTail`. Isso ocorre em seek ou retry, não no play inicial.
- Migrar para WebM/Opus **não traz ganho**: o head seria rejeitado (não tem `ftyp`) e não há vantagem de decodificação.

### H2 — ExoPlayer / RNTP (confirmado no código instalado)

- **Bridge na main thread**: `MusicModule.kt` declara `private val scope = MainScope()`. Todo `add`/`skip`/`play`/`getQueue`/`getProgress` disputa a UI thread do Android.
- **A URL `127.0.0.1` passa por `CacheDataSource`**: `UtilsKt.isUriLocalFile` retorna `false` explicitamente para `http(s)://localhost|127.0.0.1|[::1]`. O fluxo vira `DefaultHttpDataSource` → `enableCaching` → `CacheDataSource` (`SimpleCache` de 50 MB, flag `FLAG_IGNORE_CACHE_ON_ERROR`). Isso gera uma cópia redundante em disco a cada play (< 10 ms no TTFA **[inferido]**).
- **Buffer**: o KotlinAudio chama `setBufferDurationsMs(min, max, play, play*2)`, o que resulta em `bufferForPlayback = 500 ms` e `afterRebuffer = 1000 ms`. No HIT, os dados chegam instantaneamente, então esse buffer não é o gargalo.
- **Round-trips sequenciais antes do som** (cada um passa pela main thread):

| Etapa | Local | Round-trips |
|---|---|---|
| `getQueue` + `getActiveTrackIndex` pré-play | `App.tsx` → `handleSelectTrack` (`Promise.all` inicial) | 2 (serializa a fila inteira) |
| `add` → `skip` → `play` com `await` entre cada um | `services/player.ts` → `playTrackPreservingQueue` | 3 sequenciais |
| `syncPlayerQueue` disparado por `PlaybackActiveTrackChanged` | `App.tsx` → `useTrackPlayerEvents` | +2, **intercalados** com o `play()` |

### Contenção da thread JS / React na janela crítica

- **HIT**: `resolveTailInBackground` é iniciado **antes** do `playTrackPreservingQueue`. Em miss do `streamCache`, ele executa o fetch do `/player` e o `response.json()` na thread JS, no meio dos `await` do bridge.
- **MISS**: `setSearchResults(healTrackInList)` agenda o re-render da lista antes do play.
- Os `setState` pré-play (`setOptimisticTrack`, `setIsLoadingAudio`, `setErrorMessage`) re-renderizam o `App` (cerca de 5,3k linhas) entre os `await` **[inferido]**.

### MISS — auto-competição

- `cacheHeadFromStream` dispara o `prefetchHead` nativo de 160 KB **antes** do play.
- `prefetchOnTouch` faz o mesmo assim que a URL resolve.
- O resultado são 2 handshakes TLS e 2 downloads paralelos ao mesmo CDN `googlevideo`, simultâneos ao ExoPlayer.
- O proxy usa `HttpURLConnection` (HTTP/1.1), sem pré-conexão.

### Métrica atual

- O TTFA é calculado num `useEffect` disparado quando `isPlaying` muda. Ele inclui o evento nativo → JS e o render do `App`, e **não** inclui a latência real de saída de áudio.
- No emulador, a latência do `AudioTrack` é alta (100–300 ms **[inferido]**). Não use o emulador como referência.
- O cronômetro começa no `onPress` (soltar o dedo), não no `onPressIn`.

### Riscos de "HIT falso" (gap/erro percebido como lentidão)

1. **Corrida em `prepareTailStream`**: ele cancela um `deferred` pendente. Se executar depois que o ExoPlayer já aguarda a cauda, o stream é truncado após o head. O resultado é `PlaybackError` seguido de recuperação audível (baixa probabilidade **[inferido]**).
2. **Mismatch de `contentLength`**: `find(itag === 140)` pega o primeiro formato. Se a resposta trouxer variantes 140 e 140-DRC, os tamanhos podem divergir entre o pre-warm e o play. Nesse caso, o proxy remove o head e trunca o stream **[inferido, verificar respostas reais]**.
3. **Boot**: antes de `initGenjutsuProxy` resolver, `hasCachedHead()` retorna `false` e todo toque vira MISS.

---

## 2. Ranking de vilões (ms estimados **[inferido]**)

### GENJUTSU HIT

| # | Vilão | ms |
|---|---|---|
| 1 | Round-trips sequenciais no bridge/main thread (2 pré-play + 3 do play + `syncPlayerQueue` intercalado) | 30–120 |
| 2 | Pipeline frio do ExoPlayer (`MediaCodec` AAC + `AudioTrack` + extractor) | 50–150 |
| 3 | Contenção da thread JS (fetch/JSON da cauda pré-play, re-renders do `App`) | 20–100 |
| 4 | Artefato de medição (evento → render → efeito) + latência de saída de áudio | 50–300 |
| 5 | Proxy: `store.get(touch=true)` grava a meta em disco no request path; `readBytes` de 160 KB | 2–15 |
| 6 | Cópia redundante via `CacheDataSource` | < 10 |

### MISS

| # | Vilão | ms |
|---|---|---|
| 1 | Round-trip InnerTube `/player` (+ TLS se o pool estiver ocioso) + parse do JSON | 250–800 |
| 2 | Conexão do ExoPlayer ao `googlevideo` (DNS/TCP/TLS/TTFB, host único por vídeo, HTTP/1.1) | 150–500 |
| 3 | Download duplicado do head competindo por banda | 50–200 |
| 4 | Re-render da lista (`setSearchResults`) pré-play | 0–80 |
| 5 | Bridge + pipeline do ExoPlayer (igual ao HIT) | 80–270 |

---

## 3. Plano de ataque priorizado

**Instrumentar antes de mexer no nativo**: metade do ranking é inferida e a métrica atual mistura etapas.

### Fase 0 — Instrumentação (somente Modo Dev)

- **Timeline JS**: marcos `pressIn`, `tap`, snapshot da fila, URL pronta, chamada nativa enviada, `play()` resolvido.
- **Estados nativos**: `Event.PlaybackState` capturado via `TrackPlayer.addEventListener`, fora do React (timestamps de loading/buffering/ready/playing).
- **1º áudio real**: polling de `getProgress()` (cerca de 20 ms) até `position > 0`.
- **Proxy Kotlin**: ring buffer com `Range` exato, ramo (head/tail/direct), accept → 1º byte, espera da cauda, connect/TTFB/status upstream. Exposto via `getRequestLog()`, com `System.currentTimeMillis()` para correlação.
- **Painel no Dev Menu** com a quebra por etapa.
- **Medir em aparelho físico.**

### Fase 1 — Quick wins JS (sem build nativo)

1. **HIT**: adiar `resolveTailInBackground` para depois do `play()` (há 10 s de folga).
2. **MISS**: adiar `cacheHeadFromStream` e o head do `prefetchOnTouch` da faixa em início para depois do `State.Playing` (janela crítica de playback).
3. **Snapshot da fila**: usar o espelho da fila em JS quando estiver fresco, em vez de `getQueue`/`getActiveTrackIndex` pré-play.
4. **`syncPlayerQueue`**: adiar a chamada disparada por `PlaybackActiveTrackChanged` enquanto o início está em andamento.
5. **Pipeline no bridge**: enviar `add`/`skip`/`play` sem `await` intermediário (a ordem é preservada pela fila do módulo + `MainScope` **[inferido, coberto por teste]**).
6. **`setSearchResults`**: mover a correção de metadados para depois do play.
7. **Métrica**: corrigir para timestamp no listener do evento (não no `useEffect`).

### Fase 2 — Genjutsu v2 nativo

1. **Proxy também no MISS**: tee de 160 KB para o head cache em conexão única. Elimina o download duplicado, faz todo play popular o cache e dá observabilidade total.
2. **Abertura especulativa no `onPressIn`**: quando a URL é conhecida, o proxy pré-abre o upstream e bufferiza os primeiros KB em RAM.
3. **OkHttp** (pool compartilhado, HTTP/2, keep-alive) + pré-conexão ao host `googlevideo`.
4. **Disco fora do request path**: `touch` assíncrono e LRU em RAM dos ~10 heads mais quentes (cerca de 1,6 MB).
5. **Robustez**: `prepareTailStream` não deve cancelar um `deferred` aguardado; seleção determinística de formato (não-DRC), gravando itag/xtags na meta.
6. **Avaliar `maxCacheSize: 0`** após o item 1 (as URLs assinadas tornam o `SimpleCache` quase inútil).

### Fase 3 — Tier "URL-only"

- Resolver apenas o `/player` (JSON, sem bytes de áudio) das faixas visíveis, com orçamento próprio e circuit breaker.
- Guardar a URL até o seu `expire`.
- Corta 250–800 ms dos MISS já conhecidos.

### Fase 4 — Experimento: manter o codec quente

- O `playTrack` usa `setQueue`, que equivale a `clear()` + `add`. Isso provavelmente desmonta os renderers **[inferido]**.
- Testar `add` + `skip` + remoção posterior dos itens antigos.
- Validar com os números da Fase 0.

### Expectativa realista

- **HIT** (áudio real, aparelho médio): 150–250 ms após as Fases 1 e 2. O piso de hardware é de cerca de 60–120 ms.
- **MISS**: 400–700 ms hoje, cerca de 300–500 ms com a Fase 3.

---

## 4. Status de implementação

### Fase 0 — Instrumentação (concluída, somente Modo Dev)

- **`services/playbackTimeline.ts`** (novo): timeline por início de faixa. Registra pressIn, tap, snapshot da fila (espelho JS ou bridge), URL pronta, chamada nativa enviada/resolvida e estados `loading`/`buffering`/`ready`/`playing` capturados no listener nativo. Também mede o **1º áudio real**, via polling de `getProgress()` a cada 20 ms até `position > 0,05 s`. Fora do Modo Dev é no-op.
- **Proxy Kotlin** (`plugins/withStreamHeadCacheProxy.js`): adicionado `ProxyRequestTrace` com ring buffer de 60 entradas. Cada entrada registra `Range` bruto, ramo (`head`/`direct`/`error`), status, accept, 1º byte, bytes do head, espera da cauda e connect/TTFB/status do upstream. Exposto por `setRequestLogEnabled` / `getRequestLog` / `clearRequestLog`, e **desligado por padrão**.
- **`services/headCache.ts`**: `setGenjutsuRequestLogEnabled` (reaplicado após o init do proxy), `getProxyRequestLog` e `clearProxyRequestLog`. Há fallback seguro para builds nativos antigos.
- **Dev Menu**: card "Linha do tempo de início (TTFA)" (`testID="ttfa-timeline-card"`) com as últimas 5 medições, quebra por etapa e linhas do proxy, além dos botões "Copiar JSON" e "Limpar".
- **Métrica**: o TTFA agora usa o timestamp do listener nativo (`subscribePlaybackStateEvents`), não o `useEffect` pós-render. O toast `Início em N ms` foi mantido.

### Fase 1 — Quick wins JS (concluída)

| # | Item | Onde |
|---|---|---|
| 1 | HIT: `resolveTailInBackground` só após `play()` resolver | `App.tsx` → `handleSelectTrack` (`deferredWork.tail`) |
| 2 | MISS: janela crítica de início (`beginPlaybackStartWindow`/`endPlaybackStartWindow`) adia `cacheHeadFromStream`/`prefetchOnTouch` e pausa o pre-warmer até `State.Playing` (timeout de segurança de 6 s) | `services/headCache.ts` |
| 3 | Espelho versionado da fila (`getFreshQueueSnapshot`/`refreshQueueSnapshot`), invalidado por toda mutação em `player.ts` e por `PlaybackActiveTrackChanged` | `services/player.ts`, `App.tsx` |
| 4 | `syncPlayerQueue` adiado durante o início (`startInFlightEpochRef` + `pendingQueueSyncRef`) | `App.tsx` |
| 5 | `remove`/`add`/`skip`/`play` e `setQueue`/`play` em pipeline no bridge, com ordem FIFO validada no `MusicModule` do RNTP 4.1.2 | `services/player.ts` |
| 6 | Correção de metadados na lista (`setSearchResults`) aplicada após o play no MISS | `App.tsx` |
| 7 | TTFA medido no listener nativo | `App.tsx` |

**Testes**: `tests/ttfa_timeline_and_start_window.test.js` (12 casos). A suíte completa tem 363 testes.

**Para ativar o log do proxy no aparelho**, o código nativo precisa ser regenerado: `npm run prebuild` (ou `npm run android`, que aplica o patch). Sem isso, a timeline JS funciona, mas as linhas `proxy` ficam vazias.

### Como coletar dados para a Fase 2

1. Use um aparelho físico (não o emulador) e ative o Modo Desenvolvedor em Configurações.
2. Toque em cerca de 10 faixas HIT (já aquecidas) e cerca de 10 faixas MISS (buscas novas).
3. No Dev Menu, use **Copiar JSON**. Os campos-chave são:
   - `native_sent → state_playing` (pipeline do ExoPlayer);
   - `state_playing → first_audio` (saída de áudio);
   - `proxyRequests[].rangeHeader`, para confirmar ou descartar a H1;
   - `tailWaitStart → tailReady`.

---

## 5. Análise do 1º teste no emulador e Fase 1.5

### O que a timeline mostrou (8 HITs, build debug, emulador)

| Etapa | Valor medido | Interpretação |
|---|---|---|
| `tap → play nativo aceito` | ~650–850 ms (toques na busca) | Próximo do áudio real. O ExoPlayer toca independente da JS thread. |
| `tap → snapshot` | ~300 ms | Render síncrono do `App` disparado por `setOptimisticTrack`. |
| `snapshot → chamada nativa` | ~250 ms (até 2,8 s com o modal de playlist aberto) | Render síncrono de `setIsLoadingAudio(true)`. |
| `resolvida → loading` (UI) | ~1,1–2,4 s | Cerca de 5 renders pós-play enfileirados à frente dos eventos. |
| Intervalo entre estados (UI) | ~220–500 ms cada | Cada evento dispara um `setState` no `usePlaybackState`, o que custa 1 render. |

**Causa raiz**: o app usa `newArchEnabled=false`, portanto legacy root. `setState` fora de handlers de toque renderiza de forma síncrona e bloqueia a JS thread. Os eventos nativos e as respostas do bridge ficam enfileirados atrás desses renders.

**Por isso o toast de ~4 s não correspondia ao que se ouvia**: ele media o atraso da fila de eventos do JS.

O log do proxy veio vazio porque a pasta `android/` ainda tinha o Kotlin antigo (sem `ProxyRequestTrace`). É preciso rodar `npm run android`.

### Fase 1.5 (implementada)

1. **Início nativo imediato no HIT**: quando há head em cache e o espelho da fila está válido, nenhum `setState` ocorre antes de `add`/`skip`/`play`. A UI otimista e a limpeza de erro rodam no frame seguinte (`scheduleAfterNativeDispatch`), e não há spinner. Os outros caminhos mantêm a UI otimista imediata.
2. **Renders agrupados** (`unstable_batchedUpdates`): o feedback pós-play (loading, sessão, shuffle, correção da lista, toast) e o `syncPlayerQueue` (`setPlayerQueue` + `setActiveQueueIndex`) passam a gerar 1 render, em vez de 4 a 6.
3. **Métrica honesta**:
   - O TTFA (toast `Início em N ms` e `lastStart` do Dev Menu) agora é registrado quando o play nativo é aceito, e não no evento `State.Playing`.
   - A timeline usa como marco principal o **1º byte entregue pelo proxy** (relógio nativo), quando o log existe, ou o play aceito.
   - Estados e posição aparecem rotulados como **(UI)**.

### Próximo teste recomendado

1. Rode `npm run android` para regenerar o Kotlin com o log do proxy.
2. Repita o teste no emulador e depois em um aparelho físico com APK de release (`npm run build:apk`).
3. Compare `tap→chamada nativa`: o esperado é cair de cerca de 550 ms para dezenas de ms no HIT. Compare também `nativa→1º byte proxy`.

---

## 6. Resultado do 2º teste no emulador (pós-Fase 1.5) e próximos passos

### O que a timeline mostrou (4 HITs, build debug, emulador, log do proxy ativo)

| Etapa | Valor medido | Leitura |
|---|---|---|
| `tap → chamada nativa` (espelho válido) | **0–4 ms** | Antes eram ~550 ms. Os renders pré-play foram eliminados. |
| `tap → ExoPlayer pede ao proxy` | 86 ms | Medido no relógio nativo (faixa "Never Ever Forever"). |
| `tap → 1º byte do head entregue` | **89 ms** | Dentro da meta de 80–120 ms. Falta somar o decode do ExoPlayer (não medido). |
| Espera da cauda | 389 ms | Ocorre **depois** do head já entregue, sem impacto no início. |
| Upstream da cauda (conexão + 1º byte) | 399 ms, HTTP 206 | A cauda foi emendada sem gap (~2,8 MB servidos). |

- **H1 descartada com dados**: houve 1 único `GET` sem `Range`, servido pelo ramo `head`. O ExoPlayer não buscou `moov`/`sidx` fora do head.
- **Percepção**: o resultado foi "praticamente perfeito", mesmo no emulador.

### Pontos em aberto observados

1. **1º toque da sessão vai pelo caminho lento** (378 ms até a chamada nativa). O espelho da fila ainda não existe, então são 2 leituras no bridge (159 ms) mais 1 render (219 ms).
2. **Outlier de 1,26 s em `nativa enviada → resolvida`** (faixa "This Nightmare"). O JS despachou em 0 ms; o atraso foi na main thread do Android (RNTP `MainScope`). Possivelmente pontual (GC, animação, emulador) **[inferido]**.
3. **3 de 4 inícios sem linha no log do proxy**. A hipótese mais provável é que o ExoPlayer serviu essas faixas do próprio `SimpleCache`, porque a URL do proxy (com token) é estável na sessão e as faixas podem ter sido repetidas. No 1º toque, outra hipótese é o log ainda não estar ligado logo após o boot **[inferido]**.
4. **A UI ainda fica cerca de 1,8 s atrás do áudio** (`play aceito → loading (UI)`). Afeta o ícone de play/pause e a fila, não o som. A causa é que o `App` inteiro re-renderiza a cada evento do player (legacy root).

### Próximos passos (pendentes)

| Prioridade | Item | Esforço | Detalhe |
|---|---|---|---|
| 1 | **Aquecer o espelho da fila no boot** | Pequeno | Chamar `syncPlayerQueue()` / `refreshQueueSnapshot()` logo após `setupPlayer()` no efeito de inicialização do `App.tsx`. Assim o 1º toque da sessão também usa o início nativo imediato. |
| 2 | **Coletar amostras MISS** | Só medição | Tocar cerca de 10 faixas nunca aquecidas (buscas novas) com o Modo Dev ativo e exportar o JSON. Os campos-chave são `tap→URL pronta`, `URL pronta→chamada nativa` e `nativa→1º byte`. Esses dados decidem a ordem entre a Fase 2 (proxy no MISS / OkHttp / pré-conexão) e a Fase 3 (tier URL-only). |
| 3 | **Confirmar a hipótese do `SimpleCache`** | Só medição | Tocar faixas **nunca tocadas na sessão**: cada uma deve gerar uma linha no log do proxy. Se repetições não geram linha, isso confirma que o ExoPlayer está servindo do próprio cache (efeito positivo). |
| 4 | ~~**Medição final em aparelho físico com APK release**~~ **Concluído em 2026-12-01 (ver seção 7)** | Só medição | Usar `npm run build:apk`. O modo debug + emulador infla os tempos de JS/render **[inferido]**. Observar se o outlier da main thread (item 2 acima) se repete. |
| 5 | **Investigar o outlier da main thread** | Médio | Somente se ele se repetir no aparelho físico. Candidatos: animações Skia/Reanimated (`AmbientGlowBackground`), polling de `useProgress` (250/500 ms em vários componentes) e GC. |
| 6 | **Reduzir o lag da UI (re-render do `App` por evento)** | Grande | Refatoração separada do Genjutsu: isolar os consumidores de `usePlaybackState`/`useActiveTrack`/`useProgress` em componentes memoizados, para que eventos do player não re-renderizem o `App` inteiro. Alternativa de maior escopo: migrar para a New Architecture (concurrent root). |
| 7 | **Fases 2 a 4 do plano original** | Médio–grande | Aguardam os dados do item 2 (MISS). Robustez (`prepareTailStream` não cancelar o `deferred` aguardado; formato não-DRC determinístico) pode entrar junto com a Fase 2. |

---

## 7. Aparelho físico (APK release): bug do toque em playlist e pendências do cache maior

> Data: 2026-12-01. Medições em aparelho Android físico, APK gerado por `npm run build:apk` e instalado por cima da versão anterior (cache preservado).

### Contexto: tentativa de aumentar o cache (revertida)

- Foi implementado um índice LRU em memória no `SonaryHeadCacheStore` e o teto subiu de 30 MB para 100 MB.
- No aparelho, os toques pareceram mais lentos: 600–860 ms, a maioria como MISS. **A mudança foi revertida e o teto voltou a 30 MB.**
- A análise do código não encontrou nada no índice capaz de somar ~500 ms ao play:
  - o caminho do play faz um único `store.get(touch=true)`, que ficou mais barato;
  - o JS só usa `HEAD_CACHE_MAX_BYTES` no diagnóstico.
- A timeline mostrou depois que a lentidão vinha de **faixas tocadas a partir de playlists**, com qualquer tamanho de cache. Ou seja, **o índice não foi a causa comprovada**. Mesmo assim, ele volta a ser testado isoladamente (etapa A, abaixo).

### Timeline antes da correção (aparelho físico)

| Faixa | Origem | Toque → fila pronta | Toque → chamada nativa | Toque → play aceito | pressIn → 1º áudio |
|---|---|---|---|---|---|
| CAN'T SAY | playlist, **HIT** | 155 ms | 670 ms | 730 ms | 1.313 ms |
| Boss Life | playlist, **HIT** | 124 ms | 596 ms | 677 ms | 1.520 ms |
| Hot (Remix) | playlist, **HIT** | 120 ms | 658 ms | 699 ms | 1.621 ms |
| Breakn' a Sweat | busca, MISS | 151 ms | 288 ms | 314 ms | 1.511 ms |
| Burial | busca, MISS | 147 ms | 321 ms | 364 ms | 1.491 ms |
| Rock n' Roll | busca, MISS | 152 ms | 266 ms | 294 ms | 1.557 ms |

**Leitura**: as faixas de playlist eram HIT, mas levavam o dobro do tempo dos MISS da busca. Os ~500 ms ficavam entre "fila pronta" e a chamada nativa, um trecho só de JS, sem rede.

### Causa raiz

Em `handleSelectTrack` (`App.tsx`), a decisão "a faixa tem arquivo baixado?" era feita com `'localUri' in track`. Todo `PlaylistTrackItem` vem de `getPlaylistById` (`services/database.ts`) com `localUri: null` quando não foi baixado. A chave existe, então o teste dava verdadeiro para **toda faixa de playlist**. A faixa era tratada como "download apagado por fora", e a cada toque o app:

1. desligava o fast-path do HIT (`isKnownOnlineGenjutsuHit = false`) e fazia o render síncrono do `App` (`setOptimisticTrack` + `setIsLoadingAudio`) **antes** do play (custo medido na seção 5);
2. não abria a janela crítica de início (`beginPlaybackStartWindow`), deixando pre-warmer e head-chunks livres para competir com o play;
3. no MISS, não disparava o `getAudioStream` em paralelo;
4. chamava `deleteDownloadedTrack` (`services/storage.ts`), que apaga 3 arquivos, remove a faixa do SQLite e **cancela um download pendente da faixa**, que também é um bug funcional;
5. recarregava toda a lista offline (`loadOfflineTracks`: várias consultas SQL e mais `setState`).

Faixas da busca não têm a chave `localUri`, por isso não eram afetadas.

### Correção

- Nova condição `claimsLocalFile`: só é verdadeira com `localUri` preenchido (string não vazia). Ela substitui os 4 usos de `'localUri' in track` em `handleSelectTrack`.
- Faixas realmente baixadas seguem pelo mesmo caminho de antes.
- **Teste de regressão** em `tests/genjutsu_head_cache.test.js`: "Playlist (faixa não baixada, localUri=null): HIT usa fast-path e nada apaga registro offline/download antes do play". O teste falha no código anterior e passa com a correção. A suíte completa tem 371 testes, todos passando.

### Timeline depois da correção (aparelho físico, 9 HITs, 7 a partir de playlist)

| Etapa | Antes (playlist HIT) | Depois (playlist HIT) |
|---|---|---|
| Toque → fila pronta | 120–155 ms | **0–1 ms** |
| Toque → chamada nativa | 596–670 ms | **0–1 ms** |
| Toque → play aceito | 677–730 ms | **8–39 ms** (1º toque da sessão: 228 ms) |
| pressIn → **1º áudio real** | 1.313–1.621 ms | **194–289 ms** (1º toque da sessão: 562 ms) |

O tempo até o 1º áudio real ficou cerca de **6× menor**. Ele também ficou dentro da expectativa da seção 3 para o HIT (150–250 ms, com piso de hardware de ~60–120 ms).

### Outras observações

- **Proxy**: o 1º byte do head sai 5–17 ms após o `accept`. A cauda chega do upstream em ~110–140 ms (HTTP 206), muito antes de os ~10 s do head acabarem. Não há espera perceptível.
- **Só 3 dos 9 inícios geraram linha no log do proxy.** Isso é compatível com a hipótese de o ExoPlayer servir repetições do próprio `SimpleCache` (seção 6, item 3) **[inferido]**.
- **1º toque da sessão**: levou 228 ms entre a chamada nativa e o play aceito, com o pipeline nativo ainda frio. É pontual. Está relacionado ao item 1 da seção 6 (aquecer espelho/player no boot).
- **A UI continua ~300 ms atrás do áudio** (`state_playing` vs `first_audio`), sem efeito no som (seção 6, item 6).

### Cobertura do pre-warmer (por que o cache maior não basta sozinho)

O pre-warmer segue esta prioridade (`rebuildPriorityQueue` em `services/headCache.ts`) e tem um orçamento de **25 faixas a cada 10 min no Wi-Fi** (12 em dados móveis):

| Prioridade | Lista | Faixas |
|---|---|---|
| 1 | Ouvidas recentemente | 10 |
| 2 | Para você | 10 |
| 3 | Contexto aberto (top 3 de álbum, artista ou playlist) | 3 |
| 4 | Todas as faixas de até 15 playlists | centenas |
| 5 | Top 3 da busca | 3 |

As prioridades 1 a 3 consomem 23 das 25 vagas. Sobram ~2 faixas por janela para todas as playlists. Hoje as playlists só ficam em cache quando a faixa já foi tocada antes, pelo `cacheHeadFromStream` no MISS. Com 30 MB (192 faixas), o cache já aparece cheio (`30.0 / 30 MB`).

### Pendências: aumento do cache (testar uma etapa por APK)

**Regras para todas as etapas**:

- **Ambiente**: APK release (`npm run build:apk`), instalado por cima da versão anterior, **sem desinstalar** (desinstalar apaga o cache), em aparelho físico.
- **Coleta**: tocar cerca de 10 HITs (incluindo playlists) e cerca de 5 MISS, e exportar o JSON pelo **Copiar timeline de início**.
- **Critério de aprovação**: no HIT, toque → play aceito ≤ ~40 ms e pressIn → 1º áudio ≤ ~300 ms (valores atuais). O MISS não pode piorar.

| Etapa | O que muda | O que medir | Status |
|---|---|---|---|
| **A** | Só o **índice LRU em memória** no `SonaryHeadCacheStore`, **mantendo 30 MB** | HIT e MISS iguais aos atuais. O `put` não pode mais varrer o disco. | Pendente |
| **B** | Só o **teto**: 30 → 60 MB e, se aprovado, → 100 MB. Mudar juntos `MAX_CACHE_BYTES` (Kotlin) e `HEAD_CACHE_MAX_BYTES` (`services/headCache.ts`). | Mesmos tempos. Acompanhar a taxa de HIT ao longo dos dias pelo card do Dev Menu. | Pendente (depende de A) |
| **C** | **Pre-warmer alcança as playlists**: por exemplo, as primeiras faixas de cada playlist e as vizinhas da faixa em reprodução, com orçamento próprio ou repartido. | Taxa de HIT nas playlists sem piorar o início (a janela crítica deve continuar pausando o pre-warmer). | Pendente (depende de B) |

**Desenho da etapa A** (já implementado e revertido uma vez; reaproveitar):

- **Estrutura**:
  - `LinkedHashMap<String, HeadCacheEntry>` em ordem de inserção, protegido pelo `lock`;
  - carregado uma única vez (`ensureIndexLoadedLocked`) no primeiro acesso, que hoje é o `listCachedIds()` do `startServer`, em `Dispatchers.IO`.
- **Leitura (`get`/`has`)**:
  - validam `headFile.exists()` e `length() >= MIN_HEAD_BYTES`; se o arquivo sumiu, removem a entrada do índice (MISS limpo);
  - `get(touch=true)` só promove em memória, **sem gravar o `.meta`**.
- **Escrita e evicção**:
  - `put` atualiza o índice;
  - `evictIfNeededLocked` percorre o início do mapa, sem `listFiles()`;
  - `getStats`/`listCachedIds` leem só o índice.
- **Ordem LRU entre sessões**: toques pendentes (`dirtyTouchIds`) são gravados no `.meta` fora do caminho do play, no `put`, no início do `prefetchHead` e no `invalidate()`.
- **Pasta apagada pelo Android**: se `head_cache` não existir mais, `getStats`/`listCachedIds`/`put` zeram o índice (checagem O(1)).
- **Riscos residuais conhecidos**:
  - `.part` órfão só é limpo no boot;
  - `evictedIds` da evicção no boot não são enviados ao JS (o `startServer` já devolve a lista atualizada).
