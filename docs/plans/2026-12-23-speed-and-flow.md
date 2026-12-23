# Velocità e flusso di lavoro

Piano di implementazione basato su `main` al commit `7c52d04` (Sovran 1.2.0). Branch: `feat/speed-and-flow`.
Le etichette dell'interfaccia restano in inglese, come nel resto dell'estensione.

> **Stato:** proposto il 2026-12-23. Avanzamento, misure e scostamenti in
> `2026-12-23-speed-and-flow-status.md`, che nasce con il primo commit del branch. La prova finale con il modello è in
> [2026-12-23-speed-and-flow-model-test.md](2026-12-23-speed-and-flow-model-test.md). I prototipi citati sono solo in
> locale, in `.artifacts/speed-and-flow/`, con un README.

## Obiettivo

Rendere Sovran veloce, prevedibile e piacevole con un modello grande dietro un gateway (GLM-5.2, finestra da 530.000
token), senza peggiorare nulla per i modelli locali piccoli. Per chi lo usa cambia questo:

| Oggi | Dopo |
|---|---|
| In una sidebar di 340 px o meno il pulsante Invia/Stop non si vede; il nome del modello non si legge fino a 480 px | Tutto visibile da 240 px in su |
| Una risposta che si fa attendere più di 5 minuti fallisce, anche con un timeout più alto | Conta solo il timeout impostato |
| Durante un'attesa si legge solo "Thinking" | Si legge perché si aspetta e da quanto: "Reading 128k tokens · 34s" |
| Una chat lunga perde in un colpo quasi tutti i risultati precedenti, senza dirlo | Il contenuto vecchio viene riassunto prima, e si vede |
| Mentre Sovran lavora non si può scrivere | Il messaggio parte al passo successivo |
| Ogni comando con una pipe chiede conferma, anche se legge soltanto | Chiede solo un comando che può cambiare qualcosa o leggere un file protetto |
| Playwright occupa decine di migliaia di token in poche azioni | Poche centinaia per azione |

## Regole

- **La sicurezza non si allenta.** Restano come sono: percorsi protetti, comandi ad alto rischio, percorsi fuori dal
  workspace, caratteri nascosti, Restricted Mode, conferma dei tool MCP, impostazioni di sicurezza solo da utente
  (ADR-006, 020, 031). L'unico cambiamento alle conferme è 3.4, con il suo ADR.
- **I modelli piccoli non cambiano.** Sotto i 128.000 token di finestra il contesto si costruisce come oggi
  (ADR-035). Ogni voce che dipende dalla finestra lo dice.
- **Il prefisso della richiesta resta stabile.** Niente cambia nei messaggi già inviati, salvo quando si riassume o si
  toglie contenuto (ADR-034). È ciò che permette al server di riusare la cache.
- **Niente codice da altre estensioni di questo tipo** (CONTRIBUTING). Nessuna nuova dipendenza nel VSIX. Il pacchetto
  Kubernetes (5.5) si installa solo su richiesta, come i browser.
- **Webview entro 650 kB** (oggi 628): componenti piccoli, nessuna libreria, colori solo dai token del tema.
- **Un'impostazione nuova** va in `package.json`, `settingUpdateSchema` (`src/shared/protocol.ts:499`), Settings e
  `USER_GUIDE.md`. Se riguarda la sicurezza è di ambito `application` e si legge con `userSetting()`.
- Test unitari per il core, test di componente per ogni nuovo stato dell'interfaccia. `npm run check` e
  `npm run build` passano alla fine di ogni fase. Ogni fase si può rilasciare da sola.
- `npm run test:extension` scarica VS Code. Si aggiunge a `scripts/test-extension.mjs` la variabile
  `SOVRAN_TEST_VSCODE_PATH`, che usa quello installato con un profilo temporaneo: `main` passa così tutte le 11 prove.

## Misure di partenza

Tutte ripetibili, ottenute sul codice di `main` con un modello simulato o con i server veri.

| Misura | Valore |
|---|---|
| `npm run test` | 999 superati, 9 saltati |
| Attesa di 330 s, `timeoutSeconds` 900 | fallisce a 301 s |
| Chat che cresce, 530k: scambio 23 | da 494.019 a 158.400 token, 84 risultati su 115 tolti insieme, nessun avviso |
| Una sola richiesta con 77 letture, 530k | 64 risultati arrivati interi; il file appena riletto arriva in 2.035 caratteri su 57.049 |
| Prefisso riusabile dopo un comando fallito | 2% di ~292.000 token |
| Playwright: catalogo, aggiungi prodotto, checkout, scrivi, salva | 54.394 token in chat, 438.288 inviati in tutto |
| Definizioni di Playwright (18 tool con `browser_find`) e DevTools (12) | 3.489 e 2.853 token |

---

## Fase 1 — Subito visibile

### 1.1 Barra del composer leggibile a ogni larghezza

**Oggi.** Con la finestra da 530k l'etichetta `128k/530k` allarga la barra (`webview/src/styles/app.css:1188`). Il
pulsante Invia/Stop esce dal riquadro sotto i 400 px e sparisce del tutto da 340 px in giù; il nome del modello
(`app.css:1241`) misura 0 px fino a 420 px, e la sua freccia si sovrappone a "Tools" (`app.css:4213`).

**Cambia.** I controlli fissi non si restringono; il nome del modello prende lo spazio che resta e non perde mai la
leggibilità.

- Il nome del modello perde l'icona iniziale: si legge il nome.
- "Tools" diventa un pulsante a icona con `title` e `aria-label`.
- Sotto i 460 px di contenitore l'indicatore del contesto diventa un anello; i numeri restano nel tooltip e nel
  pannello (2.6). I livelli al 70% e 90% cambiano colore come oggi.
- Sotto i 345 px "Tools" passa nel menu degli allegati (`webview/src/components/AttachMenu.tsx`) come voce *Tools for
  this chat…*, e le frecce spariscono.

**Fatto quando.** A 240, 260, 280, 300, 340, 380, 420, 480 e 560 px, tema chiaro e scuro, chat ferma e in corso, con
`usage` a 128.400/530.000: il pulsante è interamente dentro il riquadro, il nome del modello misura almeno 40 px e
niente si sovrappone. jsdom non calcola il layout: si misura nell'harness (`npm run dev:webview`) e i valori vanno nel
file di stato. Aggiungere a `mockHost.ts` uno scenario con chat finita e finestra grande, che oggi manca: è il motivo
per cui il difetto non si vedeva.

### 1.2 Attese lunghe

**Oggi.** `globalThis.fetch` (`src/core/providers/openaiCompatible.ts:74`) chiude la richiesta dopo 300 secondi senza
dati. L'estensione non può alzare quel limite: quando usa i certificati di sistema (il default), VS Code sostituisce il
*dispatcher* passato da chi chiama con il proprio. `timeoutSeconds` arriva a 1800 ma oltre 300 non ha effetto.

**Cambia.** Nuovo `src/extension/adapters/ProviderTransport.ts`: stessa firma di `fetch`, costruito su
`http`/`https.request`. Lo passa `createProvider` (`src/extension/providerStore.ts:516`); lo usa anche il completamento
inline (`src/core/providers/infill.ts:57`).

- Proxy e certificati di sistema restano quelli di VS Code: modifica sul posto i moduli `http` e `https` di Node, nella
  1.95 come nella 1.145. Provato in un VS Code reale con `http.proxy` impostato: le richieste passano dal proxy.
- I redirect non si seguono (ADR-021 resta valido): il 3xx torna al provider, che lo rifiuta come oggi.
- Una risposta annullata a metà deve dire "annullata", non "connessione interrotta": Node la segnala come
  `ECONNRESET`, quindi il corpo va chiuso con un `AbortError`.
- Risposte 204, 205 e 304 senza corpo; intestazioni ripetute conservate; corpo decompresso se il gateway comprime
  senza che gli sia chiesto; TCP keep-alive attivo.
- Timeout predefinito da 120 a 300 secondi (`openaiCompatible.ts:82`, segnaposto in `Panels.tsx`). Il suggerimento
  dell'errore di timeout (`errors.ts:199`) indica il campo **Timeout** del provider.

**Prove.** Streaming a pezzi, corpo UTF-8, gzip, annullamento prima delle intestazioni e a metà, limite proprio,
redirect, errore 400 con JSON, server che chiude a metà, porta chiusa: dieci casi con un server locale, già scritti nel
prototipo. **Fatto quando** un server muto per 330 secondi con `timeoutSeconds: 900` dà la risposta, con e senza
intestazioni anticipate.

### 1.3 La riga di stato spiega l'attesa

**Oggi.** `RunStatus` (`webview/src/components/Composer.tsx:175`) mostra l'etichetta della fase e il tempo totale.

**Cambia.** `RunView.activity` (`src/shared/protocol.ts:101`) porta anche `since` (inizio della fase) e, mentre si
attende il primo token, `tokens` (stima della richiesta, dall'evento `context`).

| Situazione | Testo |
|---|---|
| Richiesta inviata, nessun dato, almeno 8.000 token | `Reading 128k tokens · 34s` |
| Richiesta inviata, nessun dato, meno di 8.000 token | `Thinking · 4s` |
| Arriva il ragionamento | `Thinking · 12s` |
| Arriva il testo | `Writing` |
| Tool in esecuzione | l'etichetta di oggi e il suo tempo |

Il tempo della fase compare dopo 3 secondi. A destra restano passo e tempo totale: se manca spazio spariscono prima
loro, mai il motivo dell'attesa e i suoi secondi, che nella bozza a 300 px vengono tagliati. Oltre i 60 secondi di
lettura il tooltip dice: "The server is reading the whole conversation. This is slower when it cannot reuse its cache."

### 1.4 Quanto è costata una risposta

`TurnFooter` (`webview/src/components/Transcript.tsx:681`) mostra `2m 41s · 7 steps`, con i token letti, riusati e
scritti nel tooltip quando il server li riporta. I dati stanno in `UserMessage.task.stats`
(`src/core/sessions/task.ts:26`), scritti a fine run, così restano dopo un riavvio. Una ripresa somma il tempo.
Attenzione a `sameTurn` (`Transcript.tsx:781`): il confronto è per riferimento sul messaggio dell'utente.

---

## Fase 2 — Chat lunghe senza perdere il filo

### 2.1 Riassumere prima di perdere

**Oggi.** Superato il budget, ogni risultato fuori dagli ultimi due turni diventa una riga segnaposto, tutti insieme
(`src/core/context/contextManager.ts:332`). Il riassunto automatico parte solo se poi mancano ancora token e si devono
togliere interi turni (`src/core/agent/agentRunner.ts:415`), una volta per run. `planCompaction`
(`src/core/context/compaction.ts:21`) taglia solo a un messaggio dell'utente, quindi una singola richiesta lunga non si
può riassumere. Il conteggio dei risultati tolti esiste (`contextManager.ts:365`) ma non lo mostra nessuno.

**Cambia, per finestre da 128.000 token in su:**

1. **Quando.** `buildContext` restituisce anche `rawTokens`, la dimensione prima di togliere qualcosa. Si riassume
   quando supera l'80% del budget. Impostazione `sovran.context.compactAtPercent`, da 50 a 95.
2. **Dove.** Si tiene alla lettera circa il 25% più recente del budget. Il taglio cade a un messaggio dell'utente se ce
   n'è uno in quella parte, altrimenti prima di un messaggio dell'assistente: chiamate e risultati restano insieme, e
   l'ultimo passo resta sempre. `messagesForModel` (`src/core/sessions/model.ts:173`) invia comunque per primo il
   messaggio dell'utente che ha aperto la richiesta.
3. **Quante volte.** Quante servono nello stesso run. Ci si ferma se un riassunto fallisce o non basta.
4. **Se serve ancora spazio** si tolgono i risultati più vecchi per primi, a scatti di un quinto del budget: tra uno
   scatto e l'altro il prefisso non cambia. Mai l'ultimo risultato né il quarto più recente. Anche i turni si tolgono a
   scatti.
5. **Un riassunto affidabile** (`compaction.ts:60`). Oggi ignora il motivo di fine e il ragionamento: con un modello che
   ragiona può tornare vuoto, e uno tagliato a metà viene salvato come buono. Quindi: spazio in più per il ragionamento
   (8.000 token di risposta da 128k), ragionamento spento dove il server lo permette (2.4), un riassunto troncato non si
   accetta, uno vuoto si richiede una volta. Se fallisce si passa al punto 4 e l'avviso lo dice.
6. **Un riassunto utile.** Struttura fissa: obiettivo e vincoli dell'utente, decisioni prese, lavoro fatto, in corso e
   da fare, file toccati con i fatti che contano, comandi ed esiti, problemi aperti. L'elenco delle attività (4.3) si
   allega alla lettera.

**Gli altri usi del taglio** vanno rivisti insieme: `src/extension/attachments.ts:544`, `SovranController.ts` alle righe
770, 1742 (`fixCompaction`), 1839 (`compactNow`) e 2020, e il divisore in `Transcript.tsx:797`, che oggi si disegna solo
tra un turno e l'altro e deve poter stare dentro un turno.

**Fatto quando** la simulazione dà almeno questi risultati, e i test esistenti per le finestre piccole passano senza
modifiche:

| 60 scambi | Oggi | Atteso |
|---|---|---|
| 530k | crollo da 494.019 a 158.400 token, 0 riassunti | mai oltre ~407.000, 3 riassunti, nessun risultato tolto |
| 131k | 39 scambi con risultati tolti | nessuno |
| Una richiesta con 77 letture | 64 risultati interi | 77 su 77, il file riletto arriva intero |

### 2.2 Gli estratti stanno accanto all'errore

**Oggi.** Dopo un comando fallito `targetedFor` (`agentRunner.ts:317`) sceglie nuovi estratti e li mette nel messaggio
iniziale dell'utente: tutto quello che segue cambia e il server rilegge la chat intera.

**Cambia.** Gli estratti seguono il risultato che li ha richiesti e ci restano, anche nei run successivi: si salvano con
quel `ToolMessage`. Il collegamento è `ToolMessage.toolCallId`; l'`id` della `TaskAction` è un altro. Resta il
controllo di ogni file a ogni richiesta (protetto, escluso, fuori dal workspace). **Fatto quando** la richiesta dopo un
comando fallito conserva tutto il prefisso precedente (oggi il 2%).

### 2.3 Token veri e cache visibile

- `stream_options: { include_usage: true }`, con lo stesso schema già usato per tool e immagini: si prova, e se il
  server risponde 400 o 422 si ripete senza e lo si ricorda in `LearnedCapabilities`
  (`src/core/providers/capabilities.ts:3`). Un tentativo in più, una volta per modello. Il commento a
  `openaiCompatible.ts:155` va aggiornato.
- L'evento `usage` (`src/core/providers/types.ts:72`) porta `cachedTokens`, da `prompt_tokens_details.cached_tokens` o
  `prompt_cache_hit_tokens`.
- Il rapporto caratteri/token riparte dall'ultimo misurato per lo stesso modello nella stessa chat, in memoria
  (`agentRunner.ts:256` oggi lo azzera a ogni run).

### 2.4 Il ragionamento si conserva e si regola

**Oggi.** Il ragionamento si mostra ma non torna mai al modello, e la profondità non si può scegliere. Per i modelli
GLM recenti è raccomandato restituirlo durante il lavoro con i tool, e il loro template lo conserva solo se richiesto.

**Cambia.** Opzione per modello, nel form del provider e in `config.yaml` (`src/core/config/configFile.ts:194`):

```yaml
reasoning:
  control: chat-template   # oppure openai
  effort: high             # off, high, max; con openai: low, medium, high
  preserve: true
```

- `chat-template` invia `chat_template_kwargs` con `enable_thinking`, `reasoning_effort` e `clear_thinking` (il
  contrario di `preserve`). `openai` invia `reasoning_effort`.
- Con `preserve`, i messaggi dell'assistente prodotti dallo stesso modello tornano con `reasoning_content` e
  `reasoning` (server diversi leggono nomi diversi). `wireTokens` (`contextManager.ts:68`) li conta.
- Senza l'opzione non si invia nulla: gli altri server non notano differenze. Un rifiuto si impara, come in 2.3, e la
  scheda del provider lo dice.
- Il selettore del modello ha una voce per cambiare lo sforzo senza aprire le impostazioni.

### 2.5 "Check features": che cosa sa fare questo server

Accanto a **Test connection** (`webview/src/components/Panels.tsx:228`). Parte solo da un clic, dice prima quante
richieste farà e mostra una riga per voce:

| Voce | Come |
|---|---|
| Tool calls | una richiesta con un tool fittizio |
| Token counts | `stream_options` |
| Cache reuse | lo stesso prompt da circa 6.000 token due volte: tempo al primo token e `cachedTokens` |
| Reasoning control | una richiesta con `effort: off` |
| Images | un'immagine di pochi pixel |

I risultati si salvano tra le capacità apprese. Dove manca qualcosa, una frase dice che cosa chiedere a chi gestisce il
server: per esempio, con vLLM i token in cache si vedono solo con `--enable-prompt-tokens-details`.

**Solo in `config.yaml`:** `sessionHeader` sul provider, il nome di un'intestazione in cui mandare un identificativo
casuale per chat. Serve ai gateway con più repliche che instradano la stessa chat allo stesso server. Spento di default.

### 2.6 Pannello del contesto

**Oggi.** Un clic sull'indicatore riassume subito, senza chiedere (`Composer.tsx:204`).

**Cambia.** Il clic apre un pannello:

```text
Context                128k of 530k tokens · 24%
[■■■■■■■■■■──────────────────────────────────]
■ Conversation                               124k
■ Tools                                      2.9k
■ Instructions                               1.1k
─────────────────────────────────────────────────
Reused from the server's cache         112k · 88%
Summarized so far                     42 messages
Sovran summarizes older messages by itself at 80%.
[Summarize now]  [New chat]
```

Le righe senza dati non compaiono. Si aggiunge "Tool results left out: 12" quando il punto 4 di 2.1 ne ha tolti.
*42 messages* apre il riassunto. Dialogo non modale come quello delle scorciatoie (`.sv-shortcuts__panel`): Esc chiude e
restituisce il focus. `/compact` non cambia.

---

## Fase 3 — Meno passi a vuoto, meno conferme

### 3.1 Modifiche che tollerano le piccole differenze

**Oggi.** `applySearchReplace` (`src/core/tools/edits.ts:33`) vuole una corrispondenza esatta. Uno spazio a fine riga,
tab al posto di spazi o un apostrofo tipografico costano un giro in più.

**Cambia.** Se la ricerca esatta non trova nulla si prova quella tollerante, già scritta nel prototipo
(`tolerantMatch.ts`). Ignora soltanto gli spazi a fine riga, il modo di rientrare, le virgolette, i trattini e gli spazi
tipografici, e i numeri di riga copiati in testa. Mai per somiglianza: tolte queste differenze ogni riga è identica.

- **Una sola corrispondenza**, altrimenti si rifiuta e l'errore dà i numeri di riga di ciascuna, anche quando la ricerca
  esatta ne trova più d'una: oggi dice solo quante sono.
- **Il testo nuovo prende il rientro del file**, con una regola sola per tutte le righe: lo stesso rientro aggiunto o
  tolto, oppure lo stesso numero di livelli con l'unità del file. Se le due letture danno risultati diversi si rifiuta:
  rileggere costa un passo, un rientro sbagliato in Python cambia il programma.
- Le righe che la modifica non tocca restano come sono nel file, spazi finali e caratteri tipografici compresi.
- Con `replace_all` vale solo la ricerca esatta.
- La scheda di approvazione mostra il diff vero, come oggi. Se non si trova nulla l'errore porta le righe più vicine, al
  massimo 12, con il loro numero: il modello corregge senza rileggere.

**Fatto quando** passa nel repository il test casuale del prototipo. Su due milioni di modifiche, 1,3 milioni delle
quali copiate in modo impreciso, nessuna è stata applicata male e nove su dieci sono state accettate: oggi fallirebbero
tutte.

### 3.2 La modifica torna al modello con il suo esito

**Oggi.** Il modello riceve solo `Updated x (+a −b lines).` (`src/core/tools/builtin/writeTools.ts:71`).

**Cambia.** Si aggiungono il diff con i numeri di riga nuovi (al massimo 2.000 caratteri) e i **nuovi errori**: solo
errori, solo quelli che prima della modifica non c'erano, al massimo 5, attesi per al massimo 2 secondi. In chat la riga
della modifica dice `1 new problem`.

- La raccolta *Problems* di VS Code (`WorkspacePort.diagnostics`) non basta: per TypeScript e JavaScript contiene solo i
  file aperti in una scheda, e l'agente modifica quasi sempre file chiusi.
- Per TypeScript e JavaScript si interroga il servizio di VS Code con il comando `typescript.tsserverRequest`
  (`semanticDiagnosticsSync` e `syntacticDiagnosticsSync`), presente anche nella 1.95. Provato: circa 300 ms la prima
  volta, pochi millisecondi dopo, anche per un file mai aperto che usa quello modificato. Prima si attiva, se serve,
  l'estensione `vscode.typescript-language-features`. Si controllano il file modificato e i file già letti o modificati
  in quella richiesta che lo importano.
- Non è un'API documentata: se manca, fallisce o tarda, non si dice nulla. Il resto vive dietro `WorkspacePort`.
- Per gli altri linguaggi vale la raccolta *Problems*, prima e dopo la modifica.

### 3.3 Ricerca con il contesto

`search_files` (`src/core/tools/builtin/readTools.ts:214`) accetta `context_lines` da 0 a 5; il default è 2 da 128.000
token, 0 altrimenti. Vale per ripgrep e per la ricerca di riserva, entro i limiti attuali del risultato. Le istruzioni
di Act dicono di usare `search_files` e `read_file` invece di `grep`, `cat` e `sed` nel terminale.

### 3.4 I comandi che leggono soltanto non chiedono conferma

**Oggi.** Un comando con qualunque simbolo della shell non corrisponde mai ai comandi consentiti
(`src/core/permissions/commands.ts:12`): dopo "Always allow npm test", `npm test 2>&1 | tail -20` chiede ogni volta. Su
97 comandi reali 53 leggono soltanto, e in altri 16 chiede una parte sola.

**Cambia.** Un comando parte senza conferma solo se **non può cambiare nulla e legge solo ciò che `read_file` aprirebbe
senza chiedere**. Il modulo è già scritto e provato nel prototipo (`commandParts.ts`, 190 test): va portato in
`src/core/permissions/` e collegato a `decide`.

- **Divide il comando in parti, o rinuncia.** Capisce parole, virgolette, `|`, `&&`, `||`, `;`, a capo, `cd`, `2>&1` e
  `/dev/null`. Con variabili, `$()`, altri redirect, `&`, parentesi o strutture di controllo si chiede come oggi.
- **Elenca ciò che è ammesso, mai ciò che è vietato.** I programmi accettano abbreviazioni: `sort --o=file` scrive e
  `git grep --open=x` esegue un programma. Un'opzione fuori elenco chiede.
- **Controlla i file, non le parole.** `cat .e*`, `grep -r TOKEN .`, `git show HEAD:.env`, un collegamento simbolico o
  un `cd` arrivano a un file protetto senza nominarlo. Ogni percorso, `*` compreso, si risolve e si verifica come in
  `read_file`; una cartella letta per intero non deve contenere file protetti.
- `git diff` e `git show` chiedono, salvo che mostrino solo nomi (`--stat`, `--name-only`): i tool `git_diff` e
  `git_show` filtrano già i file protetti. `git` chiede dove una cartella nasconde un repository proprio.
- **Una parte già consentita** non chiede nemmeno dentro un comando composto, purché nulla le arrivi da una pipe.
  "Always allow" su un comando composto propone solo la parte che chiede: per l'esempio sopra, `npm test`. Il testo
  "shell operators still ask" (`webview/src/components/Approval.tsx:405`) non è più vero e va riscritto.
- I controlli di oggi sul comando intero restano e vengono prima.
- Solo con `sh`, `bash`, `zsh`, `dash`, `ksh`. Non su Windows, né con `CDPATH` impostato, né se il programma trovato nel
  `PATH` sta nel workspace. Il comando parte con `GIT_OPTIONAL_LOCKS=0`.
- Impostazione `sovran.approvals.allowReadOnlyCommands`, di ambito `application`, attiva; in **Settings → Approvals**
  con l'elenco dei programmi.
- La descrizione di `execute_terminal` dice che l'output lungo si accorcia da solo: `| tail` nasconde il codice di
  uscita.

**Fatto quando** passano nel repository i test del prototipo: comandi utili, comandi ostili e il test casuale, che
esegue davvero i comandi accettati in una cartella temporanea e controlla che nulla cambi e nessun segreto compaia. Ha
retto 200.000 comandi, 89.202 dei quali eseguiti. Un programma aggiunto all'elenco passa dallo stesso test. Plan resta
senza terminale.

---

## Fase 4 — Lavorare insieme

### 4.1 Scrivere mentre lavora

**Oggi.** `sendPrompt` rifiuta con "Sovran is still working in this chat" (`src/extension/SovranController.ts:1339`).

**Cambia.** Il messaggio va in attesa nell'host e compare sopra la riga di stato, con *Edit* e *Remove*. Al confine tra
un passo e il successivo, cioè dopo i risultati e prima di una nuova richiesta (`agentRunner.ts:337`), il run cede il
posto e ne parte uno nuovo con quel messaggio. Così ogni messaggio conserva il proprio checkpoint, "Undo changes"
compreso, e nessuna chiamata resta senza risultato.

- `RunEndReason` (`src/core/agent/events.ts`) ha il nuovo valore `continued`: né errore né limite raggiunto, e non
  propone *Resume*.
- Se il run finisce prima, il messaggio parte subito. Se l'utente ferma o il run fallisce, il testo torna nel campo.
- Un secondo invio si accoda allo stesso messaggio. Gli allegati si raccolgono all'invio.
- Le istruzioni di sistema dicono che un messaggio arrivato a metà lavoro si aggiunge alla richiesta: il modello ne
  tiene conto e prosegue, a meno che la sostituisca.
- Il pulsante è Invia quando c'è testo, Stop quando il campo è vuoto; *Stop* sta anche nella riga di stato. Con
  un'approvazione in attesa, Invio approva solo a campo vuoto, come oggi; con del testo lo mette in attesa.
- `/new` e `/export` funzionano; `/compact` durante un run avvisa come oggi.

### 4.2 Domande con risposte pronte

Nuovo tool `ask_user`, di sola lettura, disponibile in Plan e in Act: una domanda (300 caratteri), da 2 a 5 opzioni con
una riga di dettaglio, risposta libera sempre possibile. Usa la stessa coda delle approvazioni
(`src/extension/approvals.ts:57`) con un tipo proprio, così valgono avvisi, chat in altre schede e annullamento.

```text
(?) Where should the session lifetime be set?
[1] Environment variable
    Read SESSION_TTL at start, 3600 if unset
[2] Settings table
    Change it at run time, one query per login
Or type another answer below.
```

Tasti 1-5 a campo vuoto, frecce e Invio, Esc per saltare. Vale la stessa protezione dai tasti già in volo delle
approvazioni (`ARM_MS`). Saltando, il modello legge che deve scegliere lui e dichiarare l'ipotesi. Al massimo tre
domande per run. Le istruzioni dicono di chiedere solo se la risposta cambia il lavoro e non si trova nel workspace.

### 4.3 Elenco delle attività

Nuovo tool `update_tasks`, di sola lettura, offerto da 32.768 token di finestra: l'elenco intero a ogni chiamata, al
massimo 12 voci con stato `todo`, `doing`, `done`. Si salva con la chat e sopravvive ai riassunti. Una striscia sopra la
riga di stato mostra l'attività in corso e `2 of 5`; un clic apre l'elenco. Le istruzioni chiedono di usarlo dai tre
passi in su e di aggiornarlo **nella stessa risposta** delle altre chiamate: un passo dedicato costerebbe quanto uno
vero. A lavoro finito la striscia sparisce.

---

## Fase 5 — MCP

### Verifica delle integrazioni attive (2026-12-23)

| Integrazione | Come | Esito |
|---|---|---|
| Playwright 0.0.84, DevTools 1.12.0 | server veri avviati e usati | Funzionano. Le ultime versioni sono 0.0.88 e 1.17.0 |
| Context7 | servizio vero, senza chiave | Collegato, entrambi i tool presenti |
| GitHub | documentazione 2.4.2 | I 21 nomi del catalogo ci sono |
| Grafana | documentazione 2.10.0 | I 22 nomi ci sono; il catalogo cita 2.3.0 |
| Terraform | documentazione 1.4.1 | I nomi ci sono, è l'ultima versione |
| OpenSearch | documentazione 0.12.0 | Gli 8 nomi ci sono |
| GitLab | documentazione | `get_issue` e `create_issue` non sono più elencati da 19.4; `create_merge_request` e `update_merge_request` sono alias di `save_merge_request` |

Le ultime cinque richiedono token o endpoint: la prova dal vivo è nel protocollo con il modello.

### 5.1 Playwright: la pagina la segue Sovran

**Oggi.** Ogni istantanea entra intera nella chat: 17.160 token per un elenco di 120 prodotti. Dopo un'azione il server
risponde con il link a un file che il modello non può leggere, quindi il modello ne chiede un'altra.

**Cambia.** Nuovo `src/core/mcp/pageView.ts`, usato da `callTool` (`src/core/mcp/hub.ts:568`) per i due profili
gestiti, con il server avviato con `--snapshot-mode none` (`src/core/mcp/catalog.ts:346`).

- Dopo ogni azione Sovran chiede l'istantanea per conto proprio, la compatta e la confronta con la precedente.
- **Stessa pagina:** il modello riceve solo le righe cambiate, fino a 3.000 caratteri.
- **Pagina nuova o cambiata molto:** intera se compattata sta in 3.000 caratteri, altrimenti uno schema con titoli,
  regioni e numero di link, pulsanti e campi. Uno schema al posto di una pagina piccola nasconderebbe proprio l'esito
  cercato, per esempio un codice di conferma. Il titolo senza nome prende il nome del primo discendente che ne ha uno.
- `browser_find` entra tra i tool consentiti (`catalog.ts:544`), con `maxResults` 10 se non indicato: senza limite una
  parola comune restituisce 14.615 token.
- `browser_snapshot` resta, compattato. Il più recente sostituisce il precedente, che diventa una riga segnaposto.
- **Compattare** significa togliere gli indirizzi dei link e i segni `[cursor=pointer]`, i contenitori senza nome e i
  riferimenti sugli elementi non interattivi, e riportare su una riga le voci con un solo figlio. Ogni elemento
  interattivo conserva il suo riferimento: va verificato con un test.
- Se l'istantanea interna fallisce (finestra di dialogo aperta, pagina chiusa) si restituisce la risposta originale.
- Il contenuto della pagina resta dato non attendibile, trattato come oggi.

**Fatto quando** lo stesso compito occupa al massimo 2.500 token in chat (oggi 54.394; il prototipo 1.846) e ne invia al
massimo 15.000 in tutto (oggi 438.288; il prototipo 11.265), riuscendo. L'acquisto del protocollo con il modello passa
da 184.352 a 4.375 token inviati. Per DevTools basta compattare `take_snapshot`: −49%.

### 5.2 Definizioni più corte

In `parametersOf` e `reviewedToolDescription` (`hub.ts:149`, `catalog.ts:683`): via i parametri che Sovran rifiuta
(`filename`, `filePath`) e quelli marginali (`boxes`, `slowly`, `verbose`), descrizioni riviste. Atteso: Playwright da
3.489 a circa 2.500 token, DevTools da 2.853 a circa 2.000.

### 5.3 Manutenzione del catalogo

- GitLab in sola lettura manda anche `X-Gitlab-Mcp-Server-Read-Only: true`.
- Il testo di Grafana dice "2.3.0 or later".
- **Aggiornare un'integrazione installata.** Oggi una versione nuova nel catalogo disattiva quelle salvate, con l'invito
  ad aggiungerle da capo (`catalog.ts:317`). Serve un pulsante **Update** sulla scheda: reinstalla e conserva profilo,
  connessione e permessi dei tool. Solo dopo si alzano Playwright e DevTools, perché richiede un download.

### 5.4 Permessi in un clic

`ToolList` (`webview/src/components/McpSettings.tsx:157`) ha una scelta per tool e nessuna azione comune. **Allow all
read-only tools** consente quelli che il *nostro* elenco conosce come letture. Vale per le integrazioni gestite: per i
server aggiunti a mano le annotazioni non sono attendibili (ADR-031).

### 5.5 Kubernetes in sola lettura

`kubernetes-mcp-server` 0.2.0 di `containers` (Apache-2.0), su npm: nessuno script di installazione, nessuna dipendenza,
un pacchetto per piattaforma. Rientra nell'installazione bloccata di ADR-032. **Valutato sulla documentazione, non
eseguito:** la prima cosa da fare è avviarlo.

- **Configurazione** in un file TOML generato nello storage dell'estensione e passato con `--config`:
  `read_only = true`, `toolsets = ["core", "config"]`, `enabled_tools` con l'elenco sotto, `list_output = "table"`,
  `kubeconfig` esplicito, `[[denied_resources]]` per `Secret`. Telemetria spenta.
- **Tool:** `namespaces_list`, `events_list`, `pods_list_in_namespace`, `pods_get`, `pods_log`, `pods_top`, `nodes_top`,
  `resources_list`, `resources_get`, `api_resources_list`, e `configuration_contexts_list` se i contesti sono più d'uno.
  Mai `configuration_view` né Helm. Con descrizioni riviste, al massimo 2.300 token.
- **Seconda barriera:** `integrationCallProblem` (`catalog.ts:692`) rifiuta `Secret` anche nelle chiamate generiche.
- **Collegamento:** l'utente sceglie il file kubeconfig e il contesto. La scheda e ogni approvazione mostrano il
  contesto. Il testo dice che il controllo vero è il ruolo assegnato a quell'accesso, e che ConfigMap, variabili dei
  pod e log possono contenere dati riservati che arrivano al modello.
- **Dove si interviene:** `catalog.ts`, `src/core/tools/routing.ts:169`, `legal.ts`, `mcpHost.ts`, `protocol.ts`,
  `McpSettings.tsx`, `ManagedMcpPackages.ts` (oggi `launch` presume un browser), `resources/mcp/kubernetes/` con il
  lock, `scripts/verify-vsix.mjs:33`, `npm run notices:mcp`.

---

## Fase 6 — Chiusura

- **6.1 Codifiche.** Un testo che non è UTF-8 si legge come Windows-1252 invece che con caratteri persi, e il modello lo
  sa. Modificarlo resta rifiutato (`writeTools.ts:24`). Punti: `src/core/documents/detect.ts:158` e
  `src/extension/adapters/VscodeWorkspace.ts:64`.
- **6.2 Notebook.** `.ipynb` si legge come celle con codice, testo e output testuali, senza le immagini in base64 (oggi
  circa 17.000 token inutili). Si legge soltanto.
- **6.3 AGENTS.md.** Il limite di 8.000 caratteri (`SovranController.ts:1915`) diventa 8.000, 16.000 o 32.000 secondo la
  finestra. Se il file è tagliato, un avviso lo dice.
- **6.4 Documentazione.** `USER_GUIDE.md` (dice ancora "preview (0.1)"), `ARCHITECTURE.md`, `README.md` (riga 321),
  `IMPLEMENTATION_STATUS.md`, `CHANGELOG.md`, `ROADMAP.md`.
- **6.5 Pacchetto.** Versione 1.3.0, pre-release secondo la regola delle minor dispari. `npm run package`,
  `npm run verify:vsix`, poi il protocollo con il modello. `scripts/model-test.mjs` crea la cartella di prova, serve la
  pagina per il browser e controlla da sé i file e gli ordini. Se una voce si realizza in modo diverso da qui,
  protocollo e script si aggiornano nello stesso commit.

## Decisioni da registrare

Righe nuove in `docs/DECISIONS.md`, dalla ADR-039, ognuna nel commit che la mette in pratica:

1. Le richieste ai modelli usano il client HTTP di Node e non `fetch` (modifica ADR-009).
2. Da 128.000 token si riassume prima di togliere, anche dentro un run (estende ADR-035 e 038; la regola dei due turni
   resta sotto quella soglia).
3. Gli estratti dopo un errore seguono il risultato.
4. Token, cache e ragionamento: si prova, si impara, si ricorda; il ragionamento torna al modello che l'ha prodotto.
5. Un comando fatto solo di letture o di comandi consentiti non chiede conferma (estende ADR-020).
6. Un messaggio scritto durante un run ne apre uno nuovo al confine del passo.
7. `ask_user` e `update_tasks` sono tool di sola lettura del nucleo.
8. Playwright gestito: Sovran segue la pagina e invia le differenze (estende ADR-032).
9. Kubernetes gestito, solo lettura, `Secret` esclusi (estende ADR-031 e 032).

## Rischi

| Rischio | Contromisura |
|---|---|
| Il trasporto nuovo si comporta diversamente dietro un proxy aziendale | Già collegato in una copia: test del repository e prove in VS Code superati, richieste viste passare da un proxy locale. La prova con il proxy vero è nel protocollo; il vecchio `fetch` resta a un parametro di distanza |
| Un riassunto perde un dettaglio | Un quarto del budget resta alla lettera; struttura fissa; riassunto consultabile; soglia regolabile; `sovran.context.autoCompact` lo spegne |
| Un comando pericoloso preso per lettura | Elenco chiuso di programmi e opzioni, parser che rinuncia, controllo dei file veri, test casuale che esegue i comandi accettati, impostazione per spegnere |
| Il server rifiuta i parametri nuovi | Il ragionamento si invia solo se configurato; ogni rifiuto si impara e si ripete senza |
| La pagina di Playwright cambia tra due azioni | L'istantanea interna segue ogni azione; un riferimento scaduto dà l'errore di oggi |
| Il branch diventa troppo grande | Fasi indipendenti, un commit per voce, file di stato |

## Fuori da questo piano

Comandi e MCP in Plan, comandi in background, sotto-agenti, indicizzazione semantica, Code Mode (branch prototipo),
numeri di riga in `read_file`, lettura di più file in una chiamata, descrizione automatica delle immagini, RTF, EPUB ed
email, altre integrazioni MCP.
