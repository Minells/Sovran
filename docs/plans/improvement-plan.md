# Improvement Plan — 2026-12-16

Branch: `docs/improvement-plan`, da `origin/main` (`3be8d2b`, Sovran 1.1.3). Documento di sola analisi: nessun file
di codice è modificato su questo branch. Ogni fase del piano di esecuzione ha il proprio branch da `main`.

## Executive summary

Un'analisi preliminare (prodotta da un altro modello) ha indicato 15 aree di miglioramento. Ognuna è stata verificata
leggendo il codice di `main`: file, righe, chiamanti, test che la coprono e documenti di progetto (`ARCHITECTURE.md`,
`DECISIONS.md`, piani in `docs/plans/`). Diverse descrizioni non reggono alla lettura del codice: `highlight.js` non
carica tutti i linguaggi, `run()` non è "la maggior parte" di `agentRunner.ts`, il loop di `fitAttachments` non è
lento, e il blocco delle porte e il pinning delle dipendenze sono decisioni documentate, non sviste.

L'analisi dichiara 15 punti, ma ne elenca 16 (A1–A3, B1–B6, C1–C7). **Esito: 3 confermati, 9 parzialmente
confermati, 4 respinti.**

| Esito | Punti |
|---|---|
| Confermato | A1 (controller monolitico), B5 (istruzioni personalizzate), B6 (export chat) |
| Parzialmente confermato | A2, A3, B1, B2, B3, C2, C3, C5, C6 |
| Respinto | B4, C1, C4, C7 |

"Parzialmente confermato" vuol dire che il fatto è vero ma la descrizione o la soluzione proposta va corretta: per
esempio C2 (un `import()` dinamico non riduce un bundle CommonJS: serve un entry point separato) e C6 (la caduta di
un server è già rilevata su evento: serve la riconnessione, non un health check periodico). B2 è fattibile, ma il
beneficio è basso e la scelta sequenziale è deliberata: si rimanda.

Priorità di esecuzione, dalla meno rischiosa alla più invasiva:

1. **Igiene e refactor senza cambio di comportamento** (A3, A2): piccoli, coperti dai test esistenti.
2. **Resilienza del core** (B1 fase 1: compattazione e retry su `context_length`; C5): cambi locali al runner, con test
   nuovi scritti prima.
3. **Funzioni utente a basso rischio** (B5, C3, B6): impostazioni `application`-scoped e un comando nuovo.
4. **Scomposizione di `SovranController`** (A1), in quattro PR di solo spostamento, ciascuna verificabile da sola.
5. **Ottimizzazioni misurate** (B3, C6, C2): dopo le precedenti, ognuna preceduta da una misura.

Rimandati o respinti, con motivazione: catena di fallback tra modelli (B1 fase 2, respinta dal proprietario il
2026-12-17 perché invierebbe la conversazione a un altro endpoint), esecuzione parallela (B2), porte non standard (B4),
lazy load di `highlight.js` (C1), ricerca binaria in `fitAttachments` (C4), `^` sulle dipendenze (C7).

## Analisi per problematica

### A1 — `SovranController.ts` è un God Object

**Stato:** Confermato (con una correzione: MCP e la sincronizzazione del file di configurazione sono già delegati).

**Evidenza**

- `src/extension/SovranController.ts`: 3.463 righe, 154 metodi, 59 `case` nel dispatcher `handle()` (righe 601–760),
  132 accessi a `this.deps.*`, ~35 campi di stato privati (righe 296–348).
- Responsabilità per blocco di righe:

  | Righe | Responsabilità | ~Righe |
  |---|---|---|
  | 357–600 | Ciclo di vita e superfici (sidebar, pannelli editor, focus) | 240 |
  | 601–760 | Dispatcher dei messaggi della webview | 160 |
  | 762–1039 | Proiezione dello stato (`snapshot`, `patch*`, `send*`, viste) | 280 |
  | 1039–1095 | Contesto dell'editor attivo | 55 |
  | 1095–1582 | Allegati, documenti, immagini, browser delle cartelle, suggerimenti `@` | 490 |
  | 1582–1700 | Viste, CRUD delle chat, persistenza differita | 120 |
  | 1701–1997 | Modalità, approval mode, scelta dei modelli | 300 |
  | 1997–2550 | Provider, sync `config.yaml`, chiavi, test di connessione, limiti del server | 550 |
  | 2550–2817 | Avvio e fine delle run, titoli generati | 270 |
  | 2817–3070 | Checkpoint, rewind, retry, edit, resume, compattazione | 250 |
  | 3100–3243 | Proiezione degli eventi dell'agente, batching dei delta | 145 |
  | 3243–3424 | Approvazioni (richiesta, risoluzione, diff, "always allow") | 180 |

- Già estratti: `McpHost` (`src/extension/mcpHost.ts`, 741 righe; il controller fa solo da passacarte nei 12 `case`
  MCP), `ConfigFileHost` (I/O del file, 206 righe), `config.ts` (lettura/scrittura impostazioni). La logica di
  *merge* del file di configurazione invece è ancora nel controller (righe 2012–2335).
- Test che lo usano: `tests/unit/surfaces.test.ts` (537 righe), `hostMcp.test.ts` (744), `hostAttachments.test.ts`
  (423). Usano quasi solo l'API pubblica (`handle`, `attach`, `init`, `openInEditor`, `snapshot`...), con un VS Code
  finto in memoria e un server OpenAI-compatibile vero. **Eccezione:** `hostAttachments.test.ts:131–136` legge i
  membri privati `sidebar`, `collectAttachments` e `collectImages` con un cast.

**Valutazione**

Il file è difficile da leggere e da revisionare, e ogni PR che lo tocca ha alta probabilità di conflitto. Il rischio
di regressione di una scomposizione è però reale: lo stato condiviso tra superfici (sessioni caricate, run attive,
approvazioni per sessione, invio dei messaggi alla superficie giusta) è il punto delicato, e `surfaces.test.ts`
è la rete di sicurezza principale. Dipende da: nulla. Ne beneficiano B6 (export) e B1 (fallback), che altrimenti
aggiungerebbero altro codice al controller.

**Proposta**

Estrazione incrementale, **una unità per PR, solo spostamento di codice** (nessun cambio di comportamento), in
quest'ordine (dalla più isolata alla più accoppiata):

1. `src/extension/approvals.ts` — `ApprovalCoordinator`: `request()`, `resolveApproval()`, `approvalsFor()`,
   `dropApprovals()`, `showApprovalDiff()`, `decideProposal()`, la mappa `approvals`. Collabora tramite
   un'interfaccia stretta `{ surfaceFor(sessionId), patchSession(id, p), liveSessionsChanged(), notice(...) }`
   e riceve `DiffPresenter`, `McpHost`, `addAllowedCommand`. ~250 righe.
2. `src/extension/attachments.ts` — `AttachmentService`: `collectAttachments`, `collectImages`, `imageUrls`,
   `checkFile`, `readChecked`, `convertDocument`, `addAttachment`, `attachPastedImage`, `uploadFiles`,
   `listDirectory`, `suggestFiles`, `filesExclude`, la cache `DocumentReader`. Lavora su un `AttachedFile[]` della
   superficie, non sulla superficie intera. ~500 righe.
3. `src/extension/providerStore.ts` — `ProviderStore`: le tre liste di provider, `syncing`/`settingsStale`,
   `keyStatus`, i modelli scelti, la coda `configQueue`, `loadConfigFile`, `pushSettingsToFile`,
   `writeConfigText`, `saveProvider`/`deleteProvider`/`promptApiKey`/`testProvider`, i limiti del server. Espone
   un evento `onDidChange` che il controller usa per `patch({ providers, ... })`. ~600 righe.
4. `src/extension/surfaces.ts` — `SurfaceHub`: mappa delle superfici, `target()`, `surfaceFor()`, `send*`,
   `patch*`, batching di delta e output (`scheduleFlush`/`flush`). È l'unità più accoppiata: va per ultima, quando le
   altre già dipendono solo dalla sua interfaccia.

Il controller resta il *composition root*: dispatcher, sessioni, run e checkpoint. Obiettivo: sotto le 1.800 righe.

Alternative scartate:

- *Scomposizione per "feature slice" con un bus di eventi*: introduce indirezione e ordinamenti impliciti degli
  eventi, proprio dove i test controllano l'ordine dei messaggi.
- *Un'unica PR "big bang"*: impossibile da revisionare, e un errore nello stato condiviso non sarebbe localizzabile.
- *Estrarre anche la run (`startRun`/`onAgentEvent`)*: è il cuore dell'orchestrazione e tocca tutte le altre unità;
  si rivaluta dopo le quattro estrazioni.

**Sforzo:** L in totale (4 PR da S–M). Ogni PR è meccanica, ma la verifica in VS Code reale è obbligatoria.

**Test**

- Esistenti, invariati: `surfaces.test.ts`, `hostMcp.test.ts`, `hostAttachments.test.ts` (tranne le righe 131–136),
  `tests/extension/suite.cjs` (`npm run test:extension`).
- Migrazione: nella PR 2 i due helper di `hostAttachments.test.ts` passano a testare `AttachmentService`
  direttamente, invece di leggere membri privati del controller. Gli assert restano gli stessi.
- Nuovi: test unitari di `ApprovalCoordinator` (abort durante l'attesa, "always allow" che non combacia, grant
  ammessi solo per il tipo giusto) e di `ProviderStore` (merge al primo sync, file con problemi, scrittura
  concorrente), oggi coperti solo indirettamente.

### A2 — `AgentRunner.run()`: complessità e logica di retry duplicata

**Stato:** Parzialmente confermato.

**Evidenza**

- `src/core/agent/agentRunner.ts`: 1.091 righe. `run()` va dalla riga 170 alla 423 (**254 righe, ~23% del file**, non
  "la maggior parte"). `executeCall()` è lungo uguale (righe 750–1002) e ha più rami di decisione.
- I tre rami di recupero (righe 299–359) condividono la coda `removeMessage` → `notice` → `iteration--` →
  `continue`, ma **non sono duplicati**: hanno condizioni diverse (`vision_unsupported` solo se `model.vision` non è
  configurato; `tools_unsupported` solo con `toolMode` `auto`; retry solo per 429/502/503/504, senza testo già
  ricevuto e con attesa ≤ 30 s), effetti diversi (scrittura in `CapabilityStore`, `sleep`) e un **ordine che conta**.
- Altri blocchi estraibili in `run()`: la preparazione del contesto mirato (righe 247–262), la costruzione della
  richiesta con compattazione automatica (263–287), il commit dell'errore del provider (360–373), il ciclo sulle
  chiamate con loop guard (389–414).
- Test esistenti: `agentRunner.test.ts:195` (downgrade), `:226` (server occupato e `Retry-After`), `:274` (loop
  guard), `:75` (limiti conservati nel downgrade), `images.test.ts:248` e `:272` (rifiuto delle immagini).

**Valutazione**

Il problema è di leggibilità, non di correttezza. Il rischio di un refactor è medio: è il ciclo principale
dell'agente, e un cambio di ordine dei rami cambierebbe il comportamento (per esempio un 500 con messaggio di
immagini rifiutate deve diventare un downgrade, non un retry). Va fatto **prima** di B1 e C5, che altrimenti
aggiungerebbero altri rami a `run()`.

**Proposta**

- `recoveryFor(err, state, turn): Recovery | undefined`, metodo privato che restituisce
  `{ notice: string; waitMs?: number; remember?: Partial<Capabilities> }` e incapsula i tre rami **nello stesso
  ordine**. Lo stato della run (`downgraded`, `visionRefused`, `retries`) diventa un oggetto `RunState`. Il ciclo
  applica il recupero in un solo punto (rimuovi messaggio, notice, eventuale `sleep`, `continue`).
- `prepareTurn(o, state, toolMode, vision)` per contesto mirato + `buildRequest` + compattazione + evento `context`.
- `runCalls(o, turn, offered, loadable, failures): RunOutcome | undefined` per il ciclo delle chiamate e il loop guard.
- `iteration--` resta (preserva l'evento `iteration` ripetuto con lo stesso numero che la UI già gestisce); in
  alternativa un contatore `attempt` separato, **solo** se i test confermano eventi identici.
- Il file resta uno: niente nuova "strategy" con classi o registro di handler (tre casi non giustificano
  l'astrazione, e l'ordine esplicito è più sicuro di una lista configurabile).

**Sforzo:** S–M. Refactor meccanico, ma da verificare con cura sui test di recupero.

**Test:** tutti quelli elencati sopra, invariati. Nuovo test: un errore che soddisfa sia `vision_unsupported` sia lo
stato 500 viene trattato come rifiuto delle immagini, non come retry (fissa l'ordine dei rami).

### A3 — File `.vsix` accumulati nella root

**Stato:** Parzialmente confermato (è un problema del workspace locale, non del repository).

**Evidenza**

- Sei file `sovran-*.vsix` nella root, 7,6 MB in totale (1,3 MB ciascuno, dal 20/11 al 07/12).
- `.gitignore:6` contiene `*.vsix`: non sono mai stati versionati. `.vscodeignore` è una allow-list e
  `scripts/verify-vsix.mjs` rifiuta qualsiasi `.vsix` dentro il pacchetto: nessun rischio che finiscano in un VSIX.
- CI e release usano sempre `vsce package -o <file>` (`ci.yml:63`, `release.yml:57`); solo lo script locale
  `npm run package` scrive nella root.

**Valutazione:** solo ingombro locale (ricerche nel workspace, file explorer). Nessun rischio di regressione.

**Proposta**

- `package.json`: `"package": "vsce package --no-dependencies --out .artifacts/"` e `.artifacts/` in `.gitignore`.
  CI e release non cambiano, perché passano già `-o`.
- Aggiornare i riferimenti in `docs/RELEASING.md` e `docs/DEVELOPMENT.md` (`code --install-extension
  .artifacts/sovran-<version>.vsix`).
- La pulizia dei sei file esistenti è un'azione manuale del proprietario (sono build installabili di versioni
  passate: conviene tenere al massimo l'ultima).

Alternativa scartata: uno script `clean` che cancella i `.vsix`. Cancellerebbe file che il proprietario usa per test
di upgrade (`RELEASING.md` chiede di provare un upgrade da una versione precedente).

**Sforzo:** S. **Test:** `npm run package` e `npm run verify:vsix -- .artifacts/sovran-1.1.3.vsix` in locale.

### B1 — Nessuna catena di fallback tra modelli

**Stato:** Parzialmente confermato.

**Evidenza**

- Su errore del provider, `run()` riprova solo 429/502/503/504 (due tentativi, righe 338–359) e poi termina con
  `reason: 'error'`.
- **Il caso più frequente, `context_length`, oggi non ha nessun recupero:** `errors.ts:127–134` lo classifica con il
  suggerimento "Start a new chat or set a smaller contextWindow", e nessun punto di `src/` reagisce a quel `kind`.
  Eppure il runner sa già compattare (`compact()`, riga 619) e lo fa in automatico solo quando la *stima* supera il
  budget (riga 264). Se la stima è troppo bassa (vedi B3), il server rifiuta e la run muore.
- Il runner riceve un solo `ChatProvider` nel costruttore (`AgentDeps.provider`) e calcola `toolMode`, `vision` e
  budget da `o.model` e dalla sua `capabilityKey`: cambiare modello a metà run richiede di cambiare provider,
  capacità, budget e system prompt insieme.

**Valutazione**

Una catena di fallback ha un costo di privacy non ovvio: ADR-023 fissa il principio che nessun endpoint nuovo vede i
messaggi per default, e un fallback verso un altro provider invia l'intera conversazione (con file e output del
terminale) a un altro server. È quindi una decisione del proprietario, non un default tecnico. Il recupero su
`context_length` invece è un miglioramento a basso rischio che resta sullo stesso modello.

**Proposta**

- **Fase 1 (ora):** in `recoveryFor()` (A2), su `context_length`, una sola volta per run e solo se nulla della risposta
  è arrivato: `compact()` con `keepTurns` ridotto, poi retry; se la compattazione non libera spazio, l'errore di oggi.
  Notice: "The conversation no longer fit the model's context window. Sovran summarized older messages and retried."
- **Fase 2 (rimandata, serve un ADR):** `sovran.agent.fallbackModels: string[]` (`providerId/modelId`),
  `application`-scoped (ADR-006), vuoto per default. Fallback solo per errori persistenti (`server`, `network`,
  `timeout`, `rate_limit` dopo i retry), mai per `auth` o `bad_request`. Implementazione: una `ProviderFactory` nelle
  `AgentDeps` e un `ModelTarget` (`provider`, `model`, `key`) ricalcolato a ogni passo invece delle costanti di
  `run()`. Ogni cambio di modello emette un notice esplicito con il nome dell'endpoint.
- **Decisione (2026-12-17): fase 2 respinta dal proprietario.** Un cambio automatico di modello può mandare codice e
  conversazione a un endpoint diverso da quello scelto, per esempio da un server locale a un provider cloud, e per chi
  usa un solo server il guadagno è piccolo. Quando il modello fallisce dopo i retry la run si ferma con un errore
  chiaro e **Try again**, e il modello si cambia a mano dal selettore. Nessun ADR: non si introduce nulla.

**Sforzo:** fase 1 S (dopo A2); fase 2 L (runner, controller, impostazioni, UI, ADR).

**Test:** fase 1 — nuovo test in `agentRunner.test.ts`: il mock server risponde 400 "maximum context length" alla
prima richiesta e 200 alla seconda; il runner compatta una volta e completa. Un secondo test: due errori
`context_length` di fila terminano con l'errore originale.

### B2 — Esecuzione sequenziale di tutti i tool

**Stato:** Parzialmente confermato. Tecnicamente fattibile; si rimanda.

**Evidenza**

- `ARCHITECTURE.md` §5: "Calls execute one at a time, even when the model emits several (safer approvals,
  deterministic diffs)". Ciclo sequenziale in `agentRunner.ts:389–414`.
- Tool `read`: 11 su 25 nativi (`readTools.ts` 6, `semanticTools.ts` 3, `gitTools.ts`, `diagnosticsTool.ts`) più
  `web_fetch`. **`risk: 'read'` non vuol dire "senza approvazione"**: `decide()` chiede per un path protetto e per
  ogni URL di `web_fetch` (`policy.ts:86`, `:88–91`).
- `executeCall()` intreccia preparazione, policy, approvazione, `observeAction` e una ri-validazione finale "senza
  await prima del dispatch" (righe 951–963). Il ciclo esterno, dopo ogni risultato, aggiorna il loop guard e può
  interrompere le chiamate seguenti.

**Valutazione**

Il beneficio è piccolo per Sovran: i tool di lettura locali impiegano millisecondi rispetto ai secondi di
generazione di un modello locale, e i modelli locali emettono raramente più chiamate per turno. Il rischio invece
tocca ordine degli eventi (`tool_phase` intrecciati nella UI), loop guard (oggi può fermare le chiamate seguenti),
annullamento e `load_tools` (che modifica le unità della sessione).

**Proposta (quando ci saranno dati che la giustificano):** dividere `executeCall` in `admit()` (parse, schema,
`prepare`, policy) ed `execute()`. Eseguire in parallelo solo il gruppo *consecutivo* di chiamate con
`risk: 'read'`, decisione `allow`, nessun `network`, nessun MCP e nessun `load_tools`, con concorrenza massima 4;
fare il commit dei risultati **nell'ordine delle chiamate**; valutare il loop guard dopo il gruppo. Prima: misurare
quante risposte reali contengono più chiamate di lettura (log della run).

**Sforzo:** M. **Test:** ordine dei `message_committed` uguale all'ordine delle chiamate; annullamento durante un
gruppo; approvazione richiesta su un path protetto che esce dal gruppo parallelo.

### B3 — Stima dei token troppo grezza (`chars / 3.5`)

**Stato:** Parzialmente confermato.

**Evidenza**

- `contextManager.ts:20–21`: `CHARS_PER_TOKEN = 3.5`, `estimateTokens = Math.ceil(len / 3.5)`. Usata anche in
  `agentRunner.ts:455, 458, 520, 528`, `mcp/hub.ts:379`, `SovranController.ts:831`.
- L'evento `usage` è mappato (`openaiCompatible.ts:264`, `agentRunner.ts:706`) e il controller sostituisce la stima
  con il valore del server nel misuratore (`SovranController.ts:3190–3199`, `source: 'server'`). **Ma `usage` arriva
  solo dai server che lo mandano spontaneamente**: `stream_options.include_usage` non viene inviato di proposito
  (`openaiCompatible.ts:154–155`, per non far rifiutare la richiesta).
- Il valore del server non torna mai nel calcolo del budget: serve solo alla visualizzazione.

**Valutazione**

Una sottostima porta all'errore `context_length` (vedi B1), una sovrastima taglia contesto inutilmente. Un tokenizer
vero non è praticabile: Sovran non sa quale tokenizer usa un modello servito da Ollama, vLLM o un gateway, e i file
dei tokenizer pesano megabyte. La calibrazione sui dati del server è utile dove `usage` c'è, e innocua dove manca.

**Proposta (ibrida, conservativa)**

- Nel runner, quando arriva `usage.promptTokens` per una richiesta **senza immagini**, calcolare
  `r = promptTokens / estimatedTokens` della richiesta appena inviata e salvarne una media mobile per
  `capabilityKey` nel `CapabilityStore` (`tokenRatio`, come i limiti del server).
- Applicare il fattore **al budget, non a ogni stima**: `inputBudget()` restituisce `budget / clamp(r, 0.85, 1.6)`.
  Così `estimateTokens` resta pura e invariata in tutti i chiamanti, e il misuratore mostra `stima × r`.
- Limite inferiore 0,85: anche un modello che tokenizza "meglio" del previsto recupera al massimo il 15% di spazio,
  così una media sbagliata non causa overflow.
- Combinato con B1 fase 1, un errore residuo viene comunque recuperato.

Alternative scartate: tokenizer integrato (vedi sopra); `stream_options` sempre attivo (rompe i server che rifiutano
parametri sconosciuti, motivo per cui è stato tolto).

**Sforzo:** M. **Test:** unitari sul calcolo del fattore (clamp, media mobile, nessun aggiornamento con immagini o
senza `usage`); `coreUnits.test.ts:141` e i test di `toolLoading.test.ts` sul budget devono restare verdi con
fattore 1.

### B4 — `webUrl()` blocca tutte le porte non standard

**Stato:** Respinto.

**Evidenza**

- `src/core/web/urls.ts:33–34` rifiuta `url.port`; `PublicWebTransport.ts:133` si connette solo a 443/80.
- Decisione documentata: `2026-11-09-native-web-fetch-status.md:17` ("default ports only") e `:91` ("non-default
  ports and private destinations remain outside this tool's contract"); ADR-032 ("browsers retain a separate
  privileged boundary from public-IP native fetch").
- **L'esempio (Gitea:3000) non verrebbe sbloccato comunque:** un servizio self-hosted sta quasi sempre su un
  indirizzo privato, che `publicAddress()` rifiuta (anche dopo la risoluzione DNS, `PublicWebTransport.ts:102`).
- La policy proposta ("bloccare le porte private < 1024") confonde le porte ben note con le reti private.

**Valutazione:** aprire le porte alte su IP pubblici allarga la superficie SSRF (pannelli di amministrazione,
servizi interni esposti per errore) per un caso d'uso marginale. Per servizi interni la via prevista sono le
integrazioni MCP. Nessuna modifica.

**Sforzo:** —. **Test:** i test esistenti in `web.test.ts` fissano il comportamento attuale.

### B5 — System prompt non personalizzabile oltre `AGENTS.md`

**Stato:** Confermato.

**Evidenza**

- `src/core/agent/systemPrompt.ts` (71 righe): ruolo, modalità, regole, ambiente, poi `# Project instructions (from
  AGENTS.md)` (righe 62–64). Le istruzioni del progetto arrivano da `SovranController.projectInstructions()`
  (righe 3083–3098): solo `AGENTS.md` della prima root, workspace attendibile, max 8.000 caratteri.
- Nessuna istruzione a livello utente: chi vuole le stesse preferenze in ogni progetto deve copiare `AGENTS.md`.
- Che il prompt sia in inglese non è un problema: il modello risponde nella lingua dell'utente.

**Valutazione:** utile e a basso rischio, se l'impostazione è `application`-scoped (ADR-006: un repository non deve
poter iniettare istruzioni tramite `.vscode/settings.json`).

**Proposta**

- `package.json`: `sovran.agent.customInstructions` (`string`, `editPresentation: multilineText`,
  `scope: application`, max 8.000 caratteri come `AGENTS.md`).
- `config.ts`: lettura dal valore globale come le altre impostazioni di sicurezza.
- `SystemPromptInput.userInstructions`; sezione `# User instructions (from Sovran settings)` **dopo `# Environment`
  e prima di `# Project instructions`**, così le regole di sicurezza restano prima e le istruzioni del progetto, più
  specifiche, vengono dopo.
- Il pannello del contesto elenca la sorgente (come già fa per `AGENTS.md` con `projectInstructionsSource`).

**Sforzo:** S. **Test:** `systemPrompt` (sezione presente/assente, ordine), `config` (valore di workspace ignorato),
`toolLoading.test.ts` resta verde (la sezione cambia il prompt solo se impostata, quindi la cache del prefisso non
cambia per chi non la usa).

### B6 — Manca l'export della conversazione

**Stato:** Confermato.

**Evidenza:** `IMPLEMENTATION_STATUS.md:208` ("No conversation export. When it is added, it must reuse `redact()`
(SECURITY T1)"). I comandi slash di tipo `action` esistono già (`slashCommands.ts:58–59`, `/compact` e `/new`) e i
workspace non possono sovrascriverli (`:131–136`).

**Valutazione:** funzione richiesta, isolata, rischio basso. L'unico punto delicato è la redazione: l'export è per
persone, quindi va usato `redact()` (chiavi note + pattern), non `redactKnown()`, accettando qualche falso positivo.

**Proposta**

- `src/core/sessions/export.ts` (core, puro): `exportMarkdown(session, { secrets }): string`. Titolo, data, modello;
  messaggi utente e assistente; per ogni tool: nome, etichetta, stato, durata, e per le modifiche il diff (`display`)
  in un blocco `diff`; output dei tool troncato; ragionamento escluso per default; allegati indicati per path, senza
  contenuto; immagini per nome.
- Comando `sovran.exportChat` e slash `/export` (`kind: 'action'`), con `showSaveDialog` e `workspace.fs.writeFile`.
  Nessuna rete.
- Il nuovo `case` va nel controller dopo A1, oppure prima in un modulo `src/extension/exportChat.ts`, per non far
  crescere il controller.

**Sforzo:** M. **Test:** unitari di `exportMarkdown` (redazione di una chiave nota e di un `Bearer`, tool rifiutati e
annullati, diff), test UI del comando slash in `App.test.tsx`.

### C1 — Lazy load di `highlight.js` nella webview

**Stato:** Respinto.

**Evidenza**

- `webview/src/lib/markdown.ts:3–29` importa `highlight.js/lib/core` e **23 linguaggi scelti**, non tutto il pacchetto.
- `webview/vite.config.mts`: bundle unico per scelta ("This bundle is read from local disk, where splitting it would
  only add files") con `chunkSizeWarningLimit: 650` usato come budget.
- Misura attuale: `dist/webview/assets/index.js` è 630.773 byte (il 535 KB di `IMPLEMENTATION_STATUS.md:209` è
  superato da allora: va aggiornato).

**Valutazione:** la webview è letta dal disco locale; caricare i linguaggi a richiesta aggiunge file e un rendering
asincrono dei blocchi di codice in streaming (sfarfallio) per un risparmio stimato di poche decine di KB. Non vale.

**Azione collegata (piccola):** il bundle è al 97% del budget. Prima di aggiungere dipendenze alla webview,
misurarlo con una build con sourcemap (come indica il commento di `vite.config.mts`) e aggiornare la cifra in
`IMPLEMENTATION_STATUS.md`.

### C2 — Lazy load dell'SDK MCP nel bundle host

**Stato:** Parzialmente confermato (il fatto è vero, la soluzione proposta non funziona così).

**Evidenza**

- ADR-030 e `IMPLEMENTATION_STATUS.md:206–207`: l'SDK aggiunge ~380 KB al bundle host (784 KB → 1,17 MB);
  `dist/extension.js` oggi è 1.357.259 byte.
- L'SDK è importato come valore nel **core** (`src/core/mcp/hub.ts:9–16`: `Client`, `ProtocolError`, `SdkError`,
  `SdkErrorCode`) e nell'adapter `McpTransports.ts:6–7`.
- `scripts/build-host.mjs`: esbuild con `format: 'cjs'` e senza `splitting` (che esbuild supporta solo con ESM). **Un
  `await import()` verrebbe incluso nello stesso `extension.js`**, senza alcun risparmio.

**Valutazione:** il guadagno reale è il tempo di parsing all'attivazione (`onStartupFinished`) per chi non usa MCP.
Va misurato prima. Il rischio principale è di packaging: un file nuovo in `dist/` che manca dalla allow-list di
`.vscodeignore` rompe MCP **solo nel VSIX**, non nei test.

**Proposta**

- Nuovo entry point `mcpRuntime` in `build-host.mjs` (come `documentWorker` e `webWorker`) che esporta `Client`,
  le classi di errore e i transport.
- `McpHub` riceve una `clientFactory` iniettata (come già i transport) e classifica gli errori tramite funzioni del
  runtime, così `src/core` non importa più l'SDK come valore. `require('./mcpRuntime.js')` solo al primo `start()`.
- `.vscodeignore`: `!dist/mcpRuntime.js` e `!dist/mcpRuntime.js.LEGAL.txt`; `verify-vsix.mjs`: il file è
  obbligatorio.
- Prima: misurare l'attivazione (`Developer: Show Running Extensions`) con e senza l'SDK; procedere solo se la
  differenza è percepibile.

**Sforzo:** M. **Test:** `mcp.test.ts` e `mcpTransports.test.ts` con la factory iniettata; `npm run test:extension`
sul VSIX (CI lo fa già con `SOVRAN_TEST_VSIX`); `verify:vsix` aggiornato.

**Misura (2026-12-17, Apple M5, Node 26, build di produzione minificata):**

| Cosa | Byte | Tempo |
|---|---|---|
| `dist/extension.js` intero | 1.371.452 | parsing ~15 ms |
| Parte dell'SDK (client, transport stdio e HTTP, senza zod) | ~373.000 | parsing ~4,5 ms, `require` completo ~14 ms (mediana di 15 avvii) |

zod resta comunque nel bundle host, perché lo usano protocollo, impostazioni e tool. Un runtime separato dovrebbe
quindi includerne una seconda copia (~440 KB), oppure tenerlo esterno e risolverlo a runtime.

**Esito: non si procede.** Il risparmio è di circa 14 ms per finestra. Avviene all'evento `onStartupFinished`, cioè
dopo che la finestra è pronta, e solo per chi non ha server MCP configurati: chi li ha carica l'SDK subito, perché i
server partono all'attivazione. Non è percepibile. Il costo invece è reale: un file in più che deve entrare nel VSIX
(`.vscodeignore`, `verify-vsix.mjs`), il core che smette di importare le classi di errore dell'SDK, e zod duplicato o
risolto a runtime. Si rivaluta se l'SDK cresce di molto o se l'attivazione diventa bloccante.

### C3 — `HIGH_RISK` non estensibile

**Stato:** Parzialmente confermato.

**Evidenza**

- `src/core/permissions/commands.ts:35–80`: `HIGH_RISK` statico; `commandGuardrails(command)` (riga 121) non riceve
  impostazioni; `decide()` lo chiama in `policy.ts:105`, dove le impostazioni sono già disponibili.
- Esistono già due leve per tool: `sovran.tools.forceAsk` e i tool disabilitati (`policy.ts:79–84`). Manca una leva
  per *pattern di comando*, utile per F9 (policy gestite).

**Valutazione:** aggiungere guardrail può solo aumentare le richieste di conferma (ADR-020: i guardrail vincono su
tutto), quindi non indebolisce la sicurezza. Il rischio è un altro: un'espressione regolare scritta dall'utente
valutata su ogni comando può bloccare l'extension host (ReDoS), lo stesso problema già affrontato in
`2026-11-20-picomatch-glob-hardening.md`.

**Proposta**

- `sovran.approvals.alwaysAskCommands: { command: string; reason?: string }[]`, `application`-scoped.
- `command` non è una regex: sono parole (`"aws s3 rm"`, `"gcloud"`), escapate e compilate con il già esistente
  `asCommand()` (posizione di comando, dopo operatori e launcher). Niente ReDoS, stessa semantica dei guardrail
  interni. Lunghezza massima 200 caratteri, al massimo 100 voci.
- `commandGuardrails(command, extra = [])`; `decide()` passa `settings.alwaysAskCommands`.

Alternativa scartata: regex libere come chiede l'analisi (ReDoS, regex invalide che falliscono in silenzio).

**Sforzo:** S. **Test:** in `approvals.test.ts`, guardrail personalizzato che chiede anche in Auto e con allow-list;
nessun match come argomento (`echo gcloud`); valore di workspace ignorato.

### C4 — `fitAttachments`: loop di riduzione O(n)

**Stato:** Respinto.

**Evidenza:** `contextManager.ts:159–170`. Prima del `while` il contenuto è **già tagliato** alla stima del budget
(`room = (remaining - overhead) × 3.5`, righe 159–165). Il `while` (166–170) assorbe solo lo scarto introdotto da
`neutralizeClosingTags` e dagli attributi, di solito zero o una iterazione. Ogni iterazione riduce del 20%, quindi
anche nel caso peggiore il numero di passi è logaritmico (`log₁.₂₅` dello sforamento), non lineare. Una ricerca
binaria farebbe lo stesso numero di render, con codice più complesso.

**Azione:** nessuna.

### C5 — Loop guard basato solo su ripetizione identica

**Stato:** Parzialmente confermato.

**Evidenza**

- `agentRunner.ts:135` (`LOOP_GUARD_LIMIT = 3`) e righe 401–413: firma `nome:argomenti canonici`; contano `error` e
  `denied`; il contatore si azzera solo quando **la stessa firma** riesce. Quindi non è "3 volte di fila" come dice
  `ARCHITECTURE.md` §5: fallimenti intervallati da altre chiamate contano comunque (la documentazione va corretta).
- `terminalTool.ts:61`: `isError` è vero per **ogni exit code diverso da zero**. `grep` e `rg` senza risultati
  escono con 1, e i test che falliscono pure.

**Valutazione:** un modello che varia leggermente gli argomenti sfugge al guard (per esempio `edit_file` con un
blocco di ricerca che cambia di uno spazio). Ma il guard proposto ("> 50% degli ultimi N falliti") fermerebbe
esplorazioni legittime: una serie di `grep` senza risultati, o un ciclo TDD "esegui test → fallisce → modifica".

**Proposta**

- Secondo guard **per nome del tool**, solo sui fallimenti di protocollo (JSON invalido, schema violato, tool
  sconosciuto, `edit_file`/`apply_diff` con ricerca non trovata, negazioni della policy) e **non** sugli exit code
  del terminale né sui rifiuti dell'utente (l'utente è già nel ciclo).
- Per distinguerli, un campo interno `failure: 'protocol' | 'tool' | 'user'` sul risultato di `executeCall` (non
  persistito nel `ToolMessage`).
- Soglia: 5 fallimenti di protocollo consecutivi dello stesso tool; messaggio esplicito come quello esistente.

**Sforzo:** S (dopo A2, dentro `runCalls`). **Test:** cinque `edit_file` con ricerche diverse non trovate fermano la
run; dieci `execute_terminal` con exit code 1 non la fermano; il test esistente `agentRunner.test.ts:274` resta verde.

### C6 — Nessun health check né riconnessione dei server MCP

**Stato:** Parzialmente confermato (la riconnessione manca, l'health check periodico non serve).

**Evidenza**

- `hub.ts:308–318` (`onClosed`): alla chiusura inattesa lo stato diventa `error` con l'ultima riga di stderr, e
  basta. Riavvio solo manuale (`restart()`, riga 203; `case 'restartMcpServer'` nel controller).
- La chiusura è già rilevata **su evento** (`client.onclose`) per stdio; per Streamable HTTP un server che cade
  emerge al primo errore di una chiamata.

**Valutazione:** un polling periodico aggiungerebbe traffico e processi svegli senza rilevare nulla che `onclose`
non rilevi già. Una riconnessione automatica è utile, ma deve evitare cicli: un server che crasha all'avvio con `npx`
riscaricherebbe il pacchetto in loop. Ogni riconnessione cambia le definizioni dei tool e invalida la cache del
prompt (ADR-034).

**Proposta:** in `onClosed`, solo per server che erano `connected` da almeno 10 s: fino a 3 tentativi di `start()`
con attesa 2 s / 10 s / 30 s, azzerati dopo 5 minuti di connessione stabile. Mai dopo uno stop voluto, una
disabilitazione o un errore di configurazione (`McpConfigError`). Stato `reconnecting` nella UI. Le chiamate in corso
falliscono come oggi, con un errore che il modello legge.

**Sforzo:** M. **Test:** in `mcp.test.ts` con il trasporto in memoria: chiusura → riconnessione → strumenti di nuovo
disponibili; tre crash di fila → `error` senza altri tentativi; `dispose()` durante l'attesa non riconnette.

### C7 — Dipendenze con versione esatta senza `^`

**Stato:** Respinto.

**Evidenza**

- Decisione documentata in `2026-11-09-native-web-fetch-status.md:54`: "Exact direct dependencies: `htmlparser2@10.0.0`,
  `ipaddr.js@2.5.0`, `robots-parser@3.0.1`. HTML parser 12 requires Node >=20.19, so it was not selected for the
  20.18.0 floor". Anche `ipaddr.js` (non citato dall'analisi) è esatto per lo stesso motivo.
- Sono i parser che leggono input non attendibile dal Web, eseguiti in un worker isolato: aggiornarli deve essere un
  atto revisionato.
- `^` non porterebbe comunque aggiornamenti da solo: con `npm ci` conta il `package-lock.json`. Gli aggiornamenti
  arrivano da Dependabot (`.github/dependabot.yml`, mensile), che aggiorna anche le versioni esatte.

**Azione collegata (piccola, facoltativa):** una PR di aggiornamento deliberato a `htmlparser2@10.1.0` (dipende da
`entities@^7`) e `robots-parser@3.1.2` (`engines: node >=10`), con le note di terze parti rigenerate, e una regola
`ignore` in Dependabot per `htmlparser2 >= 11` finché vale ADR-027 (Node 20.18).

**Fatto (2026-12-17)** su `refactor/controller-services`: `htmlparser2@10.1.0` (con `entities@7.0.1`) e
`robots-parser@3.1.2`, versioni sempre esatte, note di terze parti rigenerate. La regola `ignore` per
`htmlparser2 >= 11` era già in `.github/dependabot.yml`. robots-parser 3.1 porta il confronto lineare dei percorsi
(prima O(M·N) nel caso peggiore su un robots.txt non attendibile), un limite di parsing di 2 MB e un parsing più
aderente alla RFC 9309; lo user-agent `SovranWeb` resta un token valido. htmlparser2 10.1 corregge la decodifica delle
entità nel tokenizer.

## Riepilogo per punto

| ID | Stato | Sforzo | Fase |
|---|---|---|---|
| A1 | Confermato | L (4 × S–M) | 4 |
| A2 | Parzialmente confermato | S–M | 1 |
| A3 | Parzialmente confermato | S | 0 |
| B1 | Parzialmente confermato | S (fase 1) / L (fase 2) | fase 1 implementata (vedi sotto) / fase 2 respinta |
| B2 | Parzialmente confermato | M | implementato (P1, vedi sotto) |
| B3 | Parzialmente confermato | M | implementato (P5, vedi sotto) |
| B4 | Respinto | — | — |
| B5 | Confermato | S | 3 |
| B6 | Confermato | M | 3 |
| C1 | Respinto | — | — (solo aggiornare la cifra in docs) |
| C2 | Parzialmente confermato | M | 5 |
| C3 | Parzialmente confermato | S | 3 |
| C4 | Respinto | — | — |
| C5 | Parzialmente confermato | S | 2 |
| C6 | Parzialmente confermato | M | 5 |
| C7 | Respinto | — | — (bump facoltativo) |

## Piano di esecuzione

Ogni fase è una o più PR indipendenti da `main`, con commit Conventional Commits. Gate per ogni PR:
`npm run check` (licenze, typecheck, lint, test) e `npm run build`. Per le PR che toccano host o comandi anche
`npm run test:extension`; per quelle che toccano packaging anche `npm run package` e `npm run verify:vsix`.

| Fase | Contenuto | Dipende da | File coinvolti | Branch | Verifica |
|---|---|---|---|---|---|
| 0 | A3 output del packaging | — | `package.json`, `.gitignore`, `docs/RELEASING.md`, `docs/DEVELOPMENT.md` | fatto su `perf/large-context-models` | `npm run package`, `npm run verify:vsix -- .artifacts/*.vsix` |
| 0b | C1/C7 note e bump facoltativo | — | `docs/IMPLEMENTATION_STATUS.md`, `package.json`, `package-lock.json`, `THIRD_PARTY_NOTICES.md`, `.github/dependabot.yml` | note fatte su `perf/large-context-models`, bump fatto su `refactor/controller-services` | `npm run check`, `npm run test -- tests/integration/webFetch.test.ts` |
| 1 | A2 refactor di `run()` | — | `src/core/agent/agentRunner.ts`, `tests/unit/agentRunner.test.ts` (1 test nuovo) | fatto su `perf/large-context-models` | `npm run check`; diff dei test: nessun assert modificato |
| 2a | B1 fase 1 recupero da `context_length` | 1 | `agentRunner.ts`, `tests/unit/agentRunner.test.ts`, `docs/ARCHITECTURE.md` §5 | fatto su `perf/large-context-models` | `npm run check` |
| 2b | C5 guard sui fallimenti di protocollo | 1 | `agentRunner.ts`, `tests/unit/agentRunner.test.ts`, `docs/ARCHITECTURE.md` §5 | fatto su `perf/large-context-models` | `npm run check` |
| 3a | B5 istruzioni utente | — | `package.json`, `src/extension/config.ts`, `src/core/agent/systemPrompt.ts`, controller (`startRun`), test | fatto su `perf/large-context-models` | `npm run check`, `npm run test:extension` |
| 3b | C3 guardrail personalizzati | — | `package.json`, `config.ts`, `commands.ts`, `policy.ts`, `approvals.test.ts`, `docs/DECISIONS.md` | fatto su `perf/large-context-models` (ADR-036) | `npm run check` |
| 3c | B6 export della chat | (meglio dopo 4b) | `src/core/sessions/export.ts`, `slashCommands.ts`, `src/extension/exportChat.ts`, `package.json`, test | fatto su `perf/large-context-models` (in `src/extension/exportChat.ts`, prima di A1) | `npm run check`, `npm run test:extension` |
| 4a | A1 `ApprovalCoordinator` | 2a, 2b mergiate (riduce conflitti) | `SovranController.ts`, `src/extension/approvals.ts`, test nuovi | fatto su `refactor/controller-services` (`tests/unit/approvalCoordinator.test.ts`) | `npm run check`, `npm run test:extension` |
| 4b | A1 `AttachmentService` | 4a | `SovranController.ts`, `src/extension/attachments.ts`, `hostAttachments.test.ts` | fatto su `refactor/controller-services` | idem |
| 4c | A1 `ProviderStore` | 4b | `SovranController.ts`, `src/extension/providerStore.ts`, test nuovi | fatto su `refactor/controller-services` (`tests/unit/providerStore.test.ts`) | idem |
| 4d | A1 `SurfaceHub` | 4c | `SovranController.ts`, `src/extension/surfaces.ts` | fatto su `refactor/controller-services` (`tests/unit/surfaceHub.test.ts`) | idem |
| 5b | C6 riconnessione MCP | — | `src/core/mcp/hub.ts`, `src/core/mcp/status.ts`, webview (stato), `mcp.test.ts` | fatto su `refactor/controller-services` (ADR-037) | `npm run check`, `npm run test:extension` |
| 5c | C2 runtime MCP separato | misura prima | `scripts/build-host.mjs`, `hub.ts`, `McpTransports.ts`, `.vscodeignore`, `scripts/verify-vsix.mjs` | misurato: ~14 ms all'attivazione, non si procede (vedi C2) | `npm run check`, `npm run build`, `npm run package`, `npm run verify:vsix`, `npm run test:extension` sul VSIX |

Esempi di messaggi di commit: `refactor(core): extract provider error recovery from AgentRunner.run`,
`feat(core): compact and retry once when the context window overflows`,
`refactor(ui): move approvals out of SovranController`, `chore: package VSIX files into .artifacts`.

Le fasi 0, 1, 3a e 3b possono procedere in parallelo (file disgiunti). Le fasi 2 dipendono da 1; la 4 va eseguita in
sequenza e conviene dopo che le PR che toccano `startRun` (3a) sono mergiate.

## Aggiornamento — limiti per modelli con contesto ampio (2026-12-16)

Su richiesta del proprietario, il branch `perf/large-context-models` (da `main`) implementa sei modifiche per i
modelli con finestra ampia (≥128K), con un commit ciascuna più uno per le fasce comuni. Questa richiesta anticipa B2
(esecuzione parallela) e sostituisce la proposta di B3. Decisione registrata come ADR-035.

| Commit | Contenuto | Note rispetto alla richiesta |
|---|---|---|
| `feat(core): add context window tiers` | `src/core/context/scaling.ts`: fasce <32 768, ≥32 768, ≥128 000 e tutte le soglie in un solo modulo | **Correzione:** conta solo una finestra nota (dell'utente o del server). Il fallback di 32 768 per i modelli sconosciuti (ADR-025) avrebbe spostato Ollama nella fascia "grande" |
| `perf(agent): execute read-only tools in parallel` (P1) | Gruppi consecutivi di chiamate `read` offerte, al massimo 4 insieme; commit in ordine | Una chiamata che chiederebbe approvazione (path protetto, URL Web) non chiede dal gruppo: viene eseguita dopo, da sola e al suo posto. Loop guard e annullamento si comportano come in esecuzione sequenziale |
| `perf(agent): scale maxIterations default by context window` (P2) | 25 / 50 / 80 quando l'impostazione non è impostata in nessuno scope | **Correzione:** la UI delle Settings cancellava un valore uguale al default, quindi scegliere 25 lo avrebbe fatto tornare adattivo; ora le chiavi adattive restano salvate. Anche un valore di workspace conta come esplicito (la chiave è sovrascrivibile per workspace) |
| `perf(core): scale result budget share by context window` (P4) | Quota 15% / 20% / 30% | **Aggiunta necessaria:** con il default di 20 000 caratteri la quota non cambiava nulla oltre ~38K token. Il default di `maxToolResultChars` diventa 60 000 per la fascia ≥128K, solo se l'utente non lo ha impostato |
| `perf(host): scale attachment limits by context window` (P3) | 12 000 / 50 000 sotto 32K; ~15% / ~40% della finestra sopra, max 120 000 / 200 000 | **Correzione:** la formula da sola avrebbe cambiato i limiti già a 24K; sotto 32K restano esattamente i valori di prima |
| `perf(core): calibrate token estimate from usage feedback` (P5) | Rapporto caratteri/token per run, EMA 0,7/0,3, limiti 2,5–5, mai persistito | La calibrazione salta le richieste con immagini (stimate a parte) e quelle sotto 1 000 token stimati (dominate dal template della chat). Il caricamento dei tool resta a 3,5, così le unità offerte non cambiano a metà run (ADR-034) |
| `perf(core): scale targeted context limits by context window` (P6) | 256 KiB / 10 estratti; 512 KiB / 20 per ≥128K | Nessuna |

Rischio residuo: con un rapporto calibrato fino a 5 caratteri per token la stima può scendere fino al 30% sotto quella
fissa. Se il server conta più token del previsto in un turno successivo (per esempio un file molto diverso dal resto),
la richiesta può superare la finestra. Per questo lo stesso branch implementa anche B1 fase 1: dopo un rifiuto
`context_length`, prima che arrivi qualcosa della risposta, il runner abbassa il rapporto della run quanto basta perché
la richiesta rifiutata risulti oltre il budget (almeno del 10%, mai sotto 2,5) e riprova una volta, compattando se la
compattazione automatica è attiva e tagliando i turni vecchi altrimenti. Un secondo rifiuto viene segnalato con il suo
suggerimento.

## Aggiornamento — verifica delle evidenze E1–E6 su contesto e latenza (2026-12-17)

Un'analisi esterna proponeva sei limiti da rendere adattivi per i modelli con finestra ≥128K, sempre con il tier
`base` invariato. Verifica sul codice di `feat/ui-ux-improvements`: **2 confermate e implementate, 4 respinte.** Ogni
modifica fatta passa da `scaling.ts`; decisione registrata come ADR-038.

| ID | Proposta | Esito | Motivo |
|---|---|---|---|
| E1 | Quota dei tool caricati in anticipo 10% / 15% / 25% | Respinta (rimandata a una misura) | Il 10% (ADR-034) non è un limite pensato per i modelli piccoli: è il compromesso, dichiarato aperto nel piano dei tool on demand, tra un round trip in più e accuratezza nella scelta del tool e prefill. Un'unità esclusa non è persa: il router e `load_tools` la caricano quando serve. Il 25% di 124K porterebbe ~31K token di definizioni in ogni richiesta, su hardware locale. Si cambia solo dopo una misura su Maia/GLM con un server MCP reale (tool scelti, tempo di prefill) |
| E2 | Turni tenuti dalla compattazione 2 / 4 / 6 | Respinta | La premessa è falsa: la compattazione parte solo quando la richiesta non entra più nella finestra (`droppedTurns > 0`, una volta per run), non "anche se il modello ha spazio". Con 6, una chat con al più 6 messaggi utente (il caso tipico: un task lungo in pochi messaggi) non ha nulla da compattare (`planCompaction` → `null`) e i turni vengono scartati senza riassunto. Tenerne di più libera anche meno spazio. Se servirà, l'alternativa giusta è tenere i turni recenti per budget di token, non per numero |
| E3 | Quota degli allegati 35% / 40% / 50% | Confermata, implementata | Incoerenza reale con P3: a 128K `attachmentLimits` ammette un file di 179 200 caratteri, ma `fitAttachments` gli lasciava ~40K token (~139K caratteri) e lo tagliava di nuovo. Con il 50% entra intero (test in `contextScaling.test.ts`). `base` resta 35% |
| E4 | Riassunto 800 parole / 2 400 token da 128K | Confermata con correzione, implementata | La proposta leggeva la finestra con un fallback di 32 768 e una soglia fissa, fuori da `scaling.ts`: ora `summaryLimits(knownContextWindow(...))`, quindi un modello sconosciuto resta a 400/1 200. Il transcript lascia spazio alla risposta più lunga (`maxTokens + 300`, cioè i 1 500 di prima per il riassunto standard). Richiesta identica per `base` e `large` (test in `agentRunner.test.ts`) |
| E5 | Letture parallele 8 da 128K | Respinta | Il limite protegge la macchina (le ricerche avviano `rg`), non dipende dalla finestra del modello: un modello da 128K locale carica anzi di più la stessa macchina. Il guadagno è di millisecondi contro secondi di latenza del modello. ADR-035 fissa "al massimo quattro" |
| E6 | Terzo retry (8 s) da 128K | Respinta | I retry ripartono da zero dopo ogni passo riuscito (`state.retries = 0`), quindi sono per passo, non per sessione: 80 iterazioni non rendono un passo più fragile. La disponibilità del server non dipende dalla finestra. Dopo i retry la run si ferma con **Try again** (decisione su B1 fase 2) |

Commit: `perf(core): scale attachment budget share by context window`,
`perf(core): allow richer summaries for large context windows`. `webview/` e impostazioni non cambiano.

## Aggiornamento — UI/UX e uso quotidiano (2026-12-17)

Chiusi i punti A–C, la fase successiva riguarda l'esperienza d'uso di Sovran: chat, composer, approvazioni,
impostazioni, stati di errore e flussi ricorrenti dell'utente. Branch: `feat/ui-ux-improvements`, da `main` (`86d997d`),
che porta anche la decisione su B1 fase 2.

Metodo, come per i punti precedenti:

- Ogni richiesta del proprietario riceve un ID (`U1`, `U2`, …) ed è verificata sul codice prima di cambiarlo:
  componente della webview (`webview/src/`), messaggi host ↔ webview (`src/shared/`), comandi e impostazioni
  (`src/extension/`, `package.json`).
- Un commit Conventional Commits per miglioria (`feat(ui): …`, `fix(ui): …`), con test della webview quando il
  comportamento cambia (`webview/src/**/*.test.tsx`).
- Nessun cambio al core dell'agente se non serve alla miglioria; un'impostazione nuova segue ADR-006 sugli scope.
- Gate per ogni commit: `npm run check` e `npm run build`; `npm run test:extension` quando cambiano comandi,
  impostazioni o messaggi host ↔ webview. Verifica manuale nella webview per i cambi visivi.

| ID | Richiesta | Esito della verifica | File | Stato |
|---|---|---|---|---|
| U1 | Non aprire il terminale di VS Code a ogni comando: l'output si legge già nella tendina del comando in chat | Confermato. Lo fa `TerminalMirror` (`src/extension/adapters/NodeProcessRunner.ts`), che apre e porta in primo piano il terminale "Sovran" a ogni comando. Esiste già l'impostazione `sovran.terminal.mirrorToTerminal` (Settings → Agent), ma era attiva di default. L'output in chat non dipende dal mirror. Decisione del proprietario: default `false`, impostazione e mirror restano per chi li vuole, sempre `application`-scoped | `package.json`, `src/extension/config.ts`, `webview/src/components/Settings.tsx`, `webview/src/dev/mockHost.ts`, `tests/extension/suite.cjs`, `README.md`, `docs/USER_GUIDE.md`, `docs/PRODUCT_REQUIREMENTS.md`, `CHANGELOG.md` | fatto |
| U2 | Con il terminale spento, poter riprendere l'output di un comando dalla chat | Confermato. La chat tiene l'output tagliato a `maxToolResultChars` (60% iniziale e 40% finale) e non aveva un pulsante per copiarlo. Sotto l'output ora ci sono **Copy output** e **Open in terminal**, che apre un terminale nella stessa cartella con il comando scritto e non eseguito. L'host legge comando e cartella dalla chat (`commandToType`), non dalla webview, e non scrive comandi con a capo, tab o caratteri nascosti (`canTypeInTerminal`) | `src/core/permissions/shell.ts`, `src/core/sessions/commandToType.ts`, `src/shared/protocol.ts`, `src/extension/SovranController.ts`, `webview/src/components/Transcript.tsx`, `webview/src/styles/app.css`, test, `docs/USER_GUIDE.md`, `docs/IMPLEMENTATION_STATUS.md`, `CHANGELOG.md` | fatto |
| U3 | Ridurre l'impatto visivo della richiesta di conferma: in Auto un riquadro giallo sopra il comando e un elenco giallo di motivi sotto | Confermato. Riquadro ed elenco diventano una riga sola (`ApprovalNotice`) con una piccola icona di avviso e testo neutro: il motivo per cui Auto chiede ancora, o il primo avviso, resta sempre leggibile per intero; gli altri si aprono con **+N more** (anche da tastiera, senza approvare) e sono tutti nel tooltip. Nascondere anche il primo motivo dietro l'hover avrebbe tolto un'informazione di sicurezza a chi usa tastiera, touch o screen reader. Stesso elemento per comandi, Git, MCP, Web, modifiche e letture protette. Con un motivo la barra passa da 198 a 152 px (larghezza 480 px) | `webview/src/components/Approval.tsx`, `webview/src/styles/app.css`, `webview/src/App.test.tsx`, `docs/ARCHITECTURE.md`, `CHANGELOG.md` | fatto |

## Rischi e mitigazioni

| Rischio | Dove | Mitigazione |
|---|---|---|
| Ordine dei rami di recupero cambiato nel refactor | A2 | Test nuovo che fissa l'ordine; il diff di una PR di refactor non modifica assert esistenti |
| Stato condiviso tra superfici rotto dalla scomposizione | A1 | Una unità per PR, solo spostamento; `surfaces.test.ts` e `test:extension` a ogni PR; interfacce di collaborazione strette invece di passare il controller |
| Test che leggono membri privati | A1 (4b) | Migrazione esplicita di `hostAttachments.test.ts:131–136` verso `AttachmentService`, assert invariati |
| Compattazione automatica che perde informazioni utili | B1 | Una sola volta per run, solo dopo un rifiuto reale del server, notice esplicito; `/compact` e rewind restano disponibili |
| Fallback che invia dati a un endpoint non previsto | B1 fase 2 | Respinta dal proprietario (2026-12-17): nessun cambio automatico di modello |
| Calibrazione dei token che causa overflow | B3 | Fattore applicato al budget con limite inferiore 0,85; nessun aggiornamento con immagini; B1 fase 1 come rete |
| Guard che ferma esplorazioni legittime | C5 | Conta solo i fallimenti di protocollo, non exit code né rifiuti dell'utente |
| Istruzioni iniettate da un repository | B5, C3 | Impostazioni `application`-scoped, lette solo dal valore globale (ADR-006), test dedicato |
| ReDoS da pattern utente | C3 | Parole di comando escapate in `asCommand()`, niente regex libere, limiti di lunghezza |
| Riconnessione MCP in loop | C6 | Massimo 3 tentativi con backoff, solo dopo connessioni stabili, mai su errori di configurazione |
| Runtime MCP assente nel VSIX | C2 | Allow-list in `.vscodeignore`, file obbligatorio in `verify-vsix.mjs`, `test:extension` sul VSIX in CI |
| Conflitti tra PR parallele su `SovranController.ts` | tutte | Fase 4 sequenziale e dopo le PR che toccano il controller; le altre fasi toccano il controller in punti piccoli |
