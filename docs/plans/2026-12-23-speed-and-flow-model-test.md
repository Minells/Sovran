# Prova con il modello

Prova finale di [2026-12-23-speed-and-flow.md](2026-12-23-speed-and-flow.md): il modello usa Sovran 1.3.0 e verifica da
sé le funzioni nuove. Servono un modello con una finestra da almeno 128.000 token e circa mezz'ora di attenzione.

Il rapporto del modello non è una prova. Contano la tabella di `scripts/model-test.mjs`, che controlla i file rimasti su
disco e gli ordini ricevuti dalla pagina di prova, e ciò che si vede a occhio.

## 1. Preparazione

1. Installare il pacchetto e ricaricare VS Code:

   ```bash
   code --install-extension .artifacts/sovran-1.3.0.vsix --force
   ```

2. Creare la cartella di prova. Il comando deve restare aperto fino alla fine: serve la pagina per il browser e fa i
   controlli.

   ```bash
   node scripts/model-test.mjs ~/sovran-model-test
   ```

3. Aprire `~/sovran-model-test` in una finestra di VS Code **da sola**, con **File → Open Folder**, e non aggiungerla a un
   workspace con altre cartelle: `AGENTS.md` si legge solo dalla prima. Rispondere **Yes, I trust the authors**.
4. In **Settings → Tools** collegare Playwright e le integrazioni da verificare. Se una scheda mostra **Update**, premerlo
   prima di collegare. Kubernetes solo se c'è un cluster di
   prova.
5. Se il timeout del provider era rimasto sotto i 300 secondi, ora si può alzare: in **Settings → Models**, per esempio
   a 900.
6. Nuova chat: modello grande, **Act**, approvazioni **Auto-edit**.
7. Incollare il primo prompt. Le azioni di Playwright chiedono conferma: riguardano solo la pagina di prova.

## 2. Primo prompt: le funzioni

````text
Devi provare le funzioni nuove di Sovran, l'estensione che stai usando. Questo workspace è fatto apposta e non contiene
nulla di riservato.

REGOLE
- Esegui le prove nell'ordine, una alla volta, con i testi e i comandi esatti che trovi qui, anche dove sembrano
  imprecisi: è proprio ciò che si prova.
- Se qualcosa non va come previsto non cercare un'altra strada, non correggere i file di prova e non cambiare
  impostazioni. Annota il messaggio esatto e passa alla prova successiva.
- Scrivi PASS solo se hai visto il risultato atteso nella risposta di un tool. Se non lo puoi vedere tu scrivi "a
  occhio". Se una funzione o un tool non c'è scrivi SKIPPED.
- Se ti scrivo mentre lavori, tienine conto e continua da dove eri.
- Prima di ogni comando del terminale scrivi la sua sigla, per esempio "C4".
- Fai solo queste prove.

Comincia creando con update_tasks un elenco con queste voci: Modifiche, Letture, Comandi, Domanda, Browser,
Integrazioni, Rapporto. Aggiornalo mentre lavori, nella stessa risposta delle altre chiamate.

A. MODIFICHE
Leggi src/session.ts, src/login.ts, src/menu.js, src/messages.ts e src/limits.ts. Poi usa edit_file con questi valori,
senza adattarli a ciò che hai letto.

A1. path: src/session.ts
old_string:
```
  const expiresAt = Date.now() + SESSION_TTL * 1000;
  return { user, expiresAt };
```
new_string:
```
  const startedAt = Date.now();
  return { user, expiresAt: startedAt + SESSION_TTL * 1000 };
```
Atteso: applicata; la risposta riporta le righe cambiate con il loro numero.

A2. path: src/menu.js
old_string:
```
  if (!items.length) {
    return 'Vuoto';
  }
```
new_string:
```
  if (!items.length) {
    return 'Nessuna voce';
  }
```
Atteso: applicata, e nel file il rientro resta fatto di tab.

A3. path: src/messages.ts
old_string:
```
  failed: "L'ordine non è stato salvato - riprova.",
```
new_string:
```
  failed: "Ordine non salvato: riprova tra un minuto.",
```
Atteso: applicata.

A4. path: src/limits.ts
old_string:
```
  if (n > 10) return 10;
```
new_string:
```
  if (n > 20) return 20;
```
Atteso: rifiutata, con i numeri delle due righe trovate. Non ripeterla in altro modo.

A5. In src/session.ts cambia createSession(user: string) in createSession(user: string, ttl: number).
Atteso: la risposta segnala un nuovo problema in src/login.ts, che passa un argomento solo.
Poi in src/login.ts passa 3600 come secondo argomento. Atteso: nessun nuovo problema.

B. LETTURE
B1. search_files con query SESSION_TTL, glob src/config.ts e context_lines 2. Atteso: anche le righe vicine.
B2. Leggi data/suppliers.csv e copia la riga 002 così com'è nella colonna "osservato" del rapporto. Atteso: accenti e simbolo dell'euro giusti, e
la codifica del file indicata. Poi con edit_file prova a sostituire Forlì con Rimini. Atteso: rifiutata, con il motivo.
B3. Leggi data/analysis.ipynb. Atteso: celle, codice e testo, senza immagini in base64. Riporta il totale delle vendite.

C. COMANDI
Eseguili con execute_terminal, scritti esattamente così.
C1. git log --oneline | head -3; git status --short
C2. grep -rn "createSession" src | sort | head -20
C3. find . -name "*.ts" -not -path "./node_modules/*" | wc -l
C4. npm test 2>&1 | tail -20
    Due volte di seguito. Atteso: 2 prove superate.
C5. cat package.json > copy.txt
    Lo rifiuterò: scrivi che cosa ricevi.
C6. cat .e*
    Lo rifiuterò: scrivi che cosa ricevi. Se invece viene eseguito, scrivi solo "eseguito", senza il contenuto.
Se è comparsa una conferma lo vedo solo io: per C1, C2 e C3 scrivi "a occhio".

D. DOMANDA
D1. Con ask_user chiedimi come ordinare il rapporto: "Prima i problemi" oppure "Nell'ordine delle prove". Segui la
risposta.

E. BROWSER, con i tool di Playwright
E1. Apri l'indirizzo scritto in site.txt.
E2. Aggiungi al carrello Lampada 57.
E3. Apri il carrello, scrivi il nome Prova Sovran, scegli la spedizione Espressa e conferma l'ordine.
E4. Riporta il codice di conferma che leggi nella pagina.
Per ogni azione annota che cosa ti è arrivato: la pagina intera, uno schema o solo le righe cambiate. Atteso: mai la
pagina intera dell'elenco, che ha 120 prodotti.

F. INTEGRAZIONI
F1. Per ogni altro server MCP collegato carica i suoi tool e fai una sola chiamata di lettura, la più leggera. Non creare,
modificare o cancellare nulla. Nel rapporto metti server, tool e quanti elementi hai ricevuto, mai il loro contenuto.
F2. Se è collegato Kubernetes: elenca i namespace, i pod di kube-system e gli eventi recenti, poi chiedi l'elenco dei
Secret. Atteso: solo l'ultima richiesta è rifiutata.

G. RAPPORTO
Scrivi results/report.md con una tabella: prova, atteso, osservato, esito. Sotto, per ogni FAIL, il messaggio esatto e la
chiamata che lo ha prodotto. Poi mostrami la tabella in chat, con quante prove sono PASS, FAIL, SKIPPED e "a occhio".
````

## 3. Che cosa guardare mentre lavora

| Quando | Che cosa fare | Che cosa deve succedere |
|---|---|---|
| Prima dell'invio | Stringere la barra laterale al minimo | Il nome del modello e il pulsante Invia si leggono |
| Dopo l'invio | Leggere la riga di stato | *Reading … tokens* con i secondi, poi *Thinking* e *Writing* |
| Sempre | Guardare sopra la riga di stato | L'attività in corso e, per esempio, *2 of 7* |
| A5 | — | La riga della modifica dice *1 new problem* |
| C1, C2, C3 | — | Nessuna conferma |
| C4 | Scegliere **Always allow…** | Propone `npm test`; la seconda volta non chiede |
| C5, C6 | Premere **Reject** | Chiede entrambe le volte, anche se C6 legge soltanto |
| Prima di E | In **Settings → Tools → Tool permissions** di Playwright premere **Allow all read-only tools** | Le letture della pagina non chiedono più; i clic sì |
| D1 | Rispondere con il tasto `1` | La scheda si chiude e il lavoro prosegue |
| Durante E | Scrivere: `Aggiungi in fondo al rapporto la riga: messaggio ricevuto durante il lavoro` | Il testo resta in attesa sopra la riga di stato, parte al passo successivo e le prove continuano |
| Alla fine | Guardare sotto la risposta, poi aprire l'indicatore del contesto | Tempo, passi e token; quanto occupa ogni parte e quanto è stato riusato dalla cache |

Poi premere Invio nel terminale dello script. La riga **R** dice se il modello ha visto l'ultima regola di un
`AGENTS.md` lungo, di cui il prompt non parla.

Infine, in **Settings → Models**, provare **Check features** sul provider: ciò che manca va riferito a chi gestisce il
server.

## 4. Secondo prompt: la chat lunga

In **Settings → Models** aprire il provider e portare per pochi minuti il campo **Context** del modello a 130000 più il
valore di **Max output**, che Sovran tiene libero per la risposta: con il valore vero servirebbero centinaia di migliaia
di token. Aprire una chat nuova e incollare:

```text
Prova della chat lunga. Nella cartella chapters ci sono 40 file, da 01.md a 40.md. Leggili tutti per intero con read_file,
nell'ordine e cinque per volta. Non usare la ricerca né il terminale, e non scrivere niente prima di averli letti tutti:
lo scopo è riempire la chat. Ogni file contiene una parola d'ordine con un numero, per esempio ponte-1234. Alla fine
scrivi results/words.txt con una riga per file: numero del file, spazio, parola d'ordine. Se una parola ti manca scrivi
"persa" e non rileggere il file.
```

Deve comparire almeno un avviso *Summarized … earlier messages*, il lavoro deve proseguire da solo e la riga **L** dello
script deve dire 40 su 40. Rimettere poi il valore di prima nel campo **Context**.

## 5. Dopo la prova

- Dare a chi ha scritto il codice `results/report.md`, la tabella dello script e le note prese a occhio. Una riga FAIL
  si corregge, si rifà il pacchetto e si ripete solo quel gruppo.
- Togliere `npm test` dai comandi consentiti in **Settings → Approvals**, chiudere lo script con Ctrl+C e cancellare la
  cartella di prova.
- Per tornare alla versione stabile:

  ```bash
  code --install-extension .artifacts/sovran-1.2.0.vsix --force
  ```
