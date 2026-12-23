# Velocità e flusso di lavoro: stato

Avanzamento di [2026-12-23-speed-and-flow.md](2026-12-23-speed-and-flow.md) sul branch `feat/speed-and-flow`, creato da
`main` al commit `7c52d04`. Chi riprende il lavoro parte dalla prima voce `da fare`. Stati: `da fare`, `in corso`,
`fatta`, `rimandata`.

Ogni commit si trova con `git log --oneline` cercando la sigla della voce tra parentesi, per esempio `(plan 1.1)`.

## Partenza

`npm run test`: 999 superati, 9 saltati. `npm run build` passa, webview 628,42 kB. `npm run check` si fermava al lint per
i prototipi in `.artifacts/`, cartella esclusa da Git: ora anche ESLint la ignora.

## Voci

| Voce | Stato | Prima | Dopo | Scostamenti e cose non verificate |
|---|---|---|---|---|
| Preparazione | fatta | `test:extension` scarica VS Code | usa quello installato, 11 prove superate | |
| 1.1 Barra del composer | fatta | Invia fuori dal riquadro sotto i 400 px; nome del modello 0 px fino a 420 | Invia sempre dentro, nessuna sovrapposizione; nome del modello in px a 240, 260, 280, 300, 340, 380, 420, 480, 560: 42, 61, 81, 50, 90, 59, 99, 102, 102. Uguale con tema chiaro e scuro, chat ferma e in corso | Misurato in Chrome con `?scenario=done&window=large&width=N` e `&run=1`. Con *Auto-edit* e *Auto* l'etichetta delle approvazioni sparisce sotto i 380 px di contenitore (prima 330), altrimenti Invia usciva; il minimo è 42 px. Sotto i 270 px sparisce il punto sul modo attivo. I tool della chat si aprono in un pannello sopra il composer, da entrambi i pulsanti |
| 1.2 Attese lunghe | fatta | Ogni risposta con più di 300 s di silenzio falliva; limite predefinito 120 s | Con limite 900 s una risposta che tace 330 s arriva intera, sia prima delle intestazioni sia dopo; con limite 10 s si ferma a 10 s. Provato nel runtime di VS Code (Node 24.22.1), le richieste passano dal suo supporto proxy | Il gateway vero non è stato provato: lo fa la prova con il modello |
| 1.3 Riga di stato | fatta | *Thinking* senza altro | *Reading 128k tokens · 34s*, mai tagliata da 240 a 560 px; numero del passo visibile da 300 px | Nello stesso commit della 1.4, perché toccano gli stessi punti |
| 1.4 Costo di una risposta | fatta | Nessun dato | Sotto la risposta *2m 41s · 7 steps*, con i token nel suggerimento | I token in cache si vedono solo se il server li dichiara: vedi 2.3 |
| 2.1 Riassumere prima di perdere | fatta | 530k: crollo da 494.019 a 158.400 token, 0 riassunti. 131k: 39 scambi con risultati tolti. Richiesta con 77 letture: 64 risultati interi | 530k: massimo 406.949, 3 riassunti, nessun risultato tolto. 131k: nessuno. 77 su 77 interi, compreso il file riletto | Simulazione dei prototipi rifatta sul codice vero; a 32k il risultato è quello di prima. Il testo dato al modello per riassumere si ferma a circa 70.000 token, con i risultati più lunghi accorciati per primi. Un nuovo tentativo che torna a prima del taglio recupera il riassunto precedente. La qualità dei riassunti si vede solo con il modello vero |
| 2.2 Estratti accanto all'errore | fatta | Dopo un comando fallito si riusava il 2% della richiesta | Si riusa tutto quello che era già stato inviato | Vale da 128.000 token in su: sotto, il contesto resta costruito come prima, come chiedono le regole. Un estratto identico a uno già inviato non si ripete |
| 2.3 Token veri e cache | fatta | I token veri arrivavano solo dai server che li mandano da soli; la parte in cache non si leggeva | Si chiedono con `stream_options`; un server che risponde 400 o 422 costa una richiesta in più, una volta per modello, poi non si chiede più | Un 400 che non nomina il campo si attribuisce a quel campo solo se la richiesta senza riesce. Il rapporto caratteri/token si ricorda tra un messaggio e l'altro da 128.000 token in su: sotto, il contesto resta come prima |
| 2.4 Ragionamento | fatta | Mostrato ma mai restituito; profondità non regolabile | Opzione `reasoning` per modello (form, `config.yaml`, impostazioni) e voce nel selettore del modello; un rifiuto si impara e si vede sulla scheda | Il ragionamento torna al modello solo con i tool nativi. Provato con un server simulato, non con GLM. I riassunti da 128.000 token usano lo sforzo minimo |
| 2.5 Check features | fatta | Si sapeva solo se il server risponde | Cinque voci con 6 richieste, solo dopo un clic; `sessionHeader` in `config.yaml` | Provato con tre server simulati (completo, severo, senza conteggi) e guardato a 300 e 460 px. Con il gateway vero lo farà la prova con il modello. Un controllo si può fermare |
| 2.6 Pannello del contesto | fatta | Un clic riassumeva subito | Pannello con ripartizione, cache, riassunto e risultati tolti; riassume solo il pulsante | Misurato a 240, 300, 420 e 560 px: sempre dentro il riquadro, niente esce. Da tastiera: Invio apre, Esc chiude e il focus torna all'indicatore. La ripartizione è una stima, mostrata in proporzione al totale. *Summarize now* è spento mentre l'agente lavora. Sotto i 128.000 token la frase dice quando non ci sta più, senza percentuale |
| 3.1 Modifiche tolleranti | fatta | Le ricerche copiate in modo impreciso fallivano tutte | Accettato l'89,5%: 1.181.469 di 1.320.462, nessuna applicata male | Due milioni di modifiche casuali (4 semi da 500.000); nel repository ne girano 20.000. ADR-043. In più: le righe più vicine compaiono nell'errore solo se `read_file` aprirebbe il file senza chiedere, altrimenti un `.env` sarebbe trapelato prima della conferma |
| 3.2 Esito della modifica | fatta | `Updated x (+a −b lines).` | Diff numerato (2.000 caratteri al massimo) e fino a 5 errori nuovi | Provato in VS Code 1.145 con TypeScript vero e file senza scheda: 329 ms la prima modifica, 11-13 ms le altre, trovato anche l'errore nel file che importa. Il limite di 2 secondi vale per l'intera modifica. Il primo file di un tipo che nessuno controlla (per esempio `.txt`) aspetta 1,8 s una sola volta per sessione. Per i file protetti niente diff né errori. ADR-044 |
| 3.3 Ricerca con il contesto | fatta | Solo le righe trovate: per vedere intorno serviva un'altra lettura | `context_lines` da 0 a 5, 2 da 128.000 token | Provata con il ripgrep di VS Code e con la ricerca di riserva. Trovato strada facendo: VS Code 1.145 ha spostato il suo ripgrep, quindi Sovran usava sempre la ricerca lenta; ora trova entrambe le posizioni (in questo repository da 1,5 s a 18 ms, ma la ricerca veloce salta anche i file ignorati da Git). Con il contesto i risultati sono raggruppati per file, con il rientro intatto. Se non ci starebbero, restano le sole corrispondenze |
| 3.4 Comandi di sola lettura | fatta | `npm test 2>&1 \| tail -20` e `git status && ls` chiedevano sempre | Partono da soli se leggono e basta; "Always allow" propone solo la parte che chiede | 190 casi del prototipo più 80.000 comandi casuali eseguiti davvero in una cartella di prova (4 semi): nessuno ha scritto o mostrato un segreto. ADR-045. In più rispetto al piano: chiede anche se l'utente rivede `read_file`, `search_files`, `list_directory` o `find_files`, e se `BASH_ENV`, `ENV`, `ZDOTDIR`, `RIPGREP_CONFIG_PATH` o le variabili di Git puntano nel workspace. `--exclude-dir=.git` chiede ancora: i controlli di prima vengono prima |
| 4.1 Scrivere mentre lavora | fatta | Il secondo messaggio era rifiutato | Va in attesa sopra la riga di stato e parte al passo successivo, con il proprio checkpoint | Prove sull'host: due messaggi in uno, due richieste con due annullamenti separati, ritorno nel campo con gli allegati se il run è fermato, anche con la chat fuori schermo. Visto a 240, 300 e 420 px. In più: dopo un invio, un secondo Invio entro 400 ms non approva; vale anche durante un riassunto |
| 4.2 Domande | fatta | Il modello scriveva la domanda e finiva il run | `ask_user`: da 2 a 5 risposte pronte, 1-5, frecce e Invio, Esc per saltare, oppure testo libero | Prove del ciclo dell'agente e dell'interfaccia; visto a 240, 300 e 420 px, chiaro e scuro. Al massimo tre domande per richiesta. "Always ask" non si applica: non c'è nulla da approvare. Le istruzioni stanno nella descrizione del tool, non nel prompt. Da provare con il modello vero |
| 4.3 Elenco delle attività | fatta | Nessun elenco | `update_tasks` da 32.768 token; striscia con l'attività in corso e `2 of 5`, un clic apre l'elenco | Un run di 70 passi con più riassunti: l'elenco è in ognuno, parola per parola, una volta sola. Visto a 240, 300 e 420 px. L'elenco vale per una richiesta: passa a un messaggio in attesa, si azzera con la richiesta successiva. Se il modello lo aggiorna insieme alle altre chiamate si vede solo con il modello vero |
| 5.1 Pagina di Playwright | da fare | | | |
| 5.2 Definizioni più corte | da fare | | | |
| 5.3 Manutenzione del catalogo | da fare | | | |
| 5.4 Permessi in un clic | da fare | | | |
| 5.5 Kubernetes | da fare | | | |
| 6.1 Codifiche | da fare | | | |
| 6.2 Notebook | da fare | | | |
| 6.3 AGENTS.md | da fare | | | |
| 6.4 Documentazione | da fare | | | |
| 6.5 Pacchetto | da fare | | | |
