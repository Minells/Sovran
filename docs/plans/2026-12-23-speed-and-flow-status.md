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
| 1.2 Attese lunghe | da fare | | | |
| 1.3 Riga di stato | da fare | | | |
| 1.4 Costo di una risposta | da fare | | | |
| 2.1 Riassumere prima di perdere | da fare | | | |
| 2.2 Estratti accanto all'errore | da fare | | | |
| 2.3 Token veri e cache | da fare | | | |
| 2.4 Ragionamento | da fare | | | |
| 2.5 Check features | da fare | | | |
| 2.6 Pannello del contesto | da fare | | | |
| 3.1 Modifiche tolleranti | da fare | | | |
| 3.2 Esito della modifica | da fare | | | |
| 3.3 Ricerca con il contesto | da fare | | | |
| 3.4 Comandi di sola lettura | da fare | | | |
| 4.1 Scrivere mentre lavora | da fare | | | |
| 4.2 Domande | da fare | | | |
| 4.3 Elenco delle attività | da fare | | | |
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
