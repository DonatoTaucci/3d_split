# 3D Split

Sito web per **importare un modello 3D, riconoscerne le parti e staccarle** dal resto del modello con un connettore, pronte per la stampa 3D.
Esempio: in una statuetta clicchi sui capelli → vengono riconosciuti e selezionati → premi *Separa parte* → ottieni due pezzi chiusi (capelli e corpo) con un perno e il relativo foro.

Tutto gira **nel browser**: i file non vengono caricati su nessun server.

## Funzioni

| | |
|---|---|
| **Formati in ingresso** | STL, 3MF, OBJ, PLY, GLB/GLTF, OFF, STEP/STP, IGES/IGS, BREP |
| **Riconoscimento automatico** | *Riconosci parti* divide il modello lungo pieghe concave e strozzature (testa, braccia, mani, ciocche, basamento…) |
| **Selezione con un clic** | 🎯 *Parte*: clicchi un punto e viene proposta la parte che lo contiene; i chip "Possibili parti" mostrano le alternative (più piccola / più grande) |
| **Più segmenti insieme** | In 🧩 *Segmento* ogni clic aggiunge un colore e un secondo clic lo toglie; nell'elenco puoi spuntare più segmenti e unirli (*Unisci spuntati*) |
| **Ridividi una zona** | ✂ accanto a un segmento, o *Ridividi solo la zona selezionata*: riconosce di nuovo le parti solo lì, con più dettaglio, senza toccare il resto (si annulla con Ctrl+Z) |
| **Vedere cosa si stacca** | *Mostra: Tutto / Attenua resto / Solo selezione* evidenzia esattamente la porzione che verrà esportata |
| **Altri strumenti** | ▱ Superficie (fino agli spigoli), 🖌 Pennello (aggiungi / Alt per togliere), ⬢ Corpo separato, Nuova/Aggiungi/Togli, Espandi/Riduci/Inverti |
| **AI (facoltativa)** | Gemini online oppure un modello sul tuo computer con Ollama / LM Studio: *Riconosci e nomina le parti* (es. "capelli", "braccio destro") oppure scrivi cosa selezionare |
| **Taglio** | *Bordo naturale* (taglio pulito): il pezzo viene tagliato dentro il volume lungo una superficie liscia che parte esattamente dal contorno della parte; i due pezzi hanno **la stessa identica faccia di taglio** (nessuna fessura, niente sporge dalla superficie esterna, i volumi si sommano esattamente). *Piano*: taglio piatto, regolabile con frecce/rotazione, stampabile senza supporti |
| **Connettori** | Perno tondo, perno quadrato (anti-rotazione), sedi per magneti, coda di rondine scorrevole (solo piano), con anteprima. Il gioco è già nel modello: il foro è più largo del perno della *Tolleranza* per lato (0,2 mm di default) e più profondo, e la punta del perno è smussata, quindi nello slicer non serve impostare niente |
| **Gioco tra i pezzi** | Nel taglio a bordo naturale la faccia del pezzo staccato arretra della misura scelta (0,15 mm di default, 0 = facce a contatto): i pezzi si infilano o si incollano senza forzare anche dove il taglio è curvo. Il gioco è uniforme (misurato: 0,10 mm chiesti → 0,097–0,110 mm sul 90% della faccia) e i pezzi non si toccano mai |
| **Pezzi montabili** | L'unico incastro è il perno. Il programma cerca la direzione in cui il pezzo si infila (freccia verde nell'anteprima), piega la superficie di taglio in modo che non abbia sottosquadri lungo quella direzione e mette tutti i perni paralleli a essa; se serve sposta un po' il bordo (in blu). Se il pezzo non si può infilare in linea retta perché il resto del modello è d'intralcio, il taglio segue esattamente la selezione, niente perni: i pezzi si incollano (le facce combaciano) |
| **Numeri di montaggio** | Incide lo stesso numero progressivo sulle due facce di ogni taglio (leggibile dalla vista corrente) e lo mette nel nome del pezzo, per capire subito dove va |
| **Misure automatiche** | Per ogni taglio calcola diametro, lunghezza e numero di connettori dalla forma della sezione e dallo spessore reale dei due pezzi. Lo spessore è misurato sotto tutta l'impronta di ogni perno (anche negli angoli di quelli quadrati) e sotto ogni foro resta sempre un fondo pieno di almeno 1,2 mm: se il pezzo è sottile il perno si accorcia, e se non basta perno e foro si scambiano pezzo (anche con le misure manuali). Per i magneti sceglie una misura standard (3×1 … 15×3 mm). Modificando a mano un valore si passa alle misure manuali |
| **Riparazione** | Chiude i buchi, rimuove i triangoli non-manifold, riorienta le normali |
| **Esportazione** | 3MF con tutte le parti (oggetti separati in Bambu Studio / PrusaSlicer / Cura), STL o OBJ in ZIP, STL singolo |

Ogni taglio produce pezzi **chiusi (watertight)**; i connettori sono calcolati con booleane robuste ([manifold-3d](https://github.com/elalish/manifold)).

## Come si usa

1. **Apri modello…** (o trascinalo nella finestra). Se il modello è alto pochi mm probabilmente è in un'altra unità: imposta l'altezza reale nel pannello *Modello* e premi *Scala*.
2. Se il pannello *Modello* dice che la mesh non è chiusa, premi **Ripara mesh** (serve per i connettori e il taglio a piano).
3. Clicca sulla parte da staccare. Se la proposta non è giusta, scegli un'altra dimensione tra i chip *Possibili parti* (passandoci sopra vedi l'anteprima), oppure correggi con Shift+clic (aggiungi), Alt+clic (togli) o il pennello.
   - Se la parte è fatta di più colori (es. un busto con veste, maniche e ciocche), premi *Riconosci parti*, passa a 🧩 *Segmento* e clicca i colori uno per uno.
   - Se un colore è troppo grande, premi ✂ accanto al segmento: solo quella zona viene ridivisa.
   - Con *Mostra → Solo selezione* vedi esattamente il pezzo che verrà staccato.
4. Scegli **Bordo naturale** o **Piano** e il connettore. Con *Pezzi montabili* attivo l'anteprima mostra la freccia verde (direzione di inserimento) e in blu i bordi spostati per poterlo montare; la nota sotto dice se ci saranno i perni o se il pezzo va incollato. Sui modelli grandi l'anteprima del taglio pulito richiede fino a mezzo minuto. Con *Misure automatiche* attivo, il riquadro arancione indica cosa è stato scelto (es. "2 perni Ø 3 mm, lunghezza 5 mm") e le sagome arancioni dove verranno messi.
5. **✂ Separa parte**. Puoi continuare a dividere qualsiasi pezzo, usare *Esplodi* per vederli separati, e infine **Esporta**.

Scorciatoie: `S` parte · `G` segmento · `U` superficie · `B` pennello · `C` corpo · `I` inverti · `+`/`-` espandi/riduci · `[`/`]` raggio pennello · `F` inquadra · `Esc` deseleziona · `Ctrl+Z`/`Ctrl+Y` annulla/ripeti.

### Consigli di stampa
- Tolleranza del perno: 0,15–0,3 mm per lato (dipende dalla stampante: fai una prova). Il riepilogo del connettore mostra anche la misura del foro (es. *perno quadrato 10 mm (foro 10.4 mm)*): controllala prima di esportare. Oltre 0,5 mm compare un avviso, oltre 1 mm il valore viene limitato a 1 mm; la rotella del mouse non cambia più i campi numerici, e si può scrivere anche con la virgola (0,2). Gioco tra i pezzi: 0,1–0,2 mm in FDM, 0,05–0,1 mm in resina.
- I magneti più comuni sono 6×3 mm o 5×2 mm: imposta diametro e spessore del magnete, la tolleranza viene aggiunta automaticamente.
- Su figure piccole il collo può essere troppo sottile per un perno: in quel caso incolla i pezzi o taglia in un punto più spesso.

## Intelligenza artificiale (facoltativa)

Senza AI tutto funziona con il riconoscimento geometrico. Con l'AI il programma riconosce le parti per *significato* (capelli, viso, vestiti…) e puoi scrivere cosa selezionare. In ⚙ *Impostazioni → Intelligenza artificiale* scegli il servizio:

| Servizio | Come lavora | Note |
|---|---|---|
| **Google Gemini** (online) | Gemini restituisce le maschere delle parti in 6 viste, riportate sui triangoli e agganciate ai bordi geometrici | Il più preciso. Serve una chiave da <https://aistudio.google.com/apikey>; consigliato `gemini-2.5-flash` |
| **Ollama** (sul tuo computer) | Le parti trovate dalla geometria vengono colorate e numerate; il modello dice che cosa sono i numeri | Gratis e offline. Serve un modello con visione, es. `qwen2.5vl:7b`, `gemma3`, `llama3.2-vision` |
| **LM Studio** (sul tuo computer) | Come Ollama | Carica un modello con visione (es. Qwen2.5-VL, Gemma 3) |
| **Server compatibile OpenAI** | Come Ollama | llama.cpp, vLLM, LocalAI, Jan…; chiave API facoltativa |

Chiavi e impostazioni restano salvate **solo nel tuo browser**.

### Collegare Ollama
1. Installa Ollama e scarica un modello con visione:
   ```bash
   ollama pull qwen2.5vl:7b
   ```
2. Permetti al sito di usarlo impostando la variabile `OLLAMA_ORIGINS` con l'indirizzo del sito (es. `https://donatotaucci.github.io`). Su Windows, nel Prompt dei comandi:
   ```bash
   setx OLLAMA_ORIGINS "https://donatotaucci.github.io"
   ```
   poi chiudi Ollama dall'icona vicino all'orologio e riaprilo.
3. In *Impostazioni* scegli **Ollama**, premi **↻ Elenco**, scegli il modello, **Prova connessione** e **Salva**. Se il browser chiede di consentire l'accesso alla rete locale, accetta.

### Collegare LM Studio
1. Scarica e carica un modello con visione.
2. Scheda **Developer** → avvia il server (porta 1234) e attiva **Enable CORS**.
3. In *Impostazioni* scegli **LM Studio**, premi **↻ Elenco**, scegli il modello, **Prova connessione** e **Salva**.

Con i modelli locali i bordi delle parti sono quelli geometrici: se una zona numerata è troppo grande, dividila prima con ✂. Senza scheda video ogni vista può richiedere da qualche secondo a un minuto.

## Sviluppo

Richiede Node.js 20+.

```bash
npm install
```

```bash
npm run dev
```

```bash
npm test
```

```bash
npm run build
```

`npm run build` crea la cartella `dist/`, un sito statico pubblicabile ovunque.

### Pubblicazione su GitHub Pages

Il workflow `.github/workflows/deploy.yml` esegue test e build a ogni push e pubblica il sito quando il push arriva sul **branch predefinito** del repository.
Per attivarlo una volta: *Settings → Pages → Build and deployment → Source: GitHub Actions*. Il sito sarà su `https://<utente>.github.io/3d_split/`.
Puoi anche avviarlo a mano da *Actions → Deploy su GitHub Pages → Run workflow*.

### Struttura

```
src/
  main.js            interfaccia e interazione
  viewer.js          scena three.js, picking (BVH), evidenziazione per triangolo
  geoClient.js       client del worker di geometria
  workers/geo.worker.js   booleane, anteprime e tagli (fuori dal thread della UI)
  core/
    meshdata.js      saldatura vertici, topologia, angoli diedri
    patches.js       concavità, "super-facce" e grafo delle zone
    segment.js       selezione intelligente, segmentazione automatica, rifinitura bordi, strumenti
    split.js         anelli di bordo, superfici di chiusura curve, riempimento buchi
    csg.js           taglio a piano e connettori con manifold-3d
    cutter.js        pipeline di taglio (piano/bordo naturale + connettori + numeri incisi)
    volumecut.js     taglio pulito nel volume: campo di distanza, direzione di montaggio, marching tetrahedra
    cleancut.js      pezzi del taglio pulito (booleane), giunti, direzione di inserimento, fallback a colla
    assembly.js      direzione di montaggio, superfici scorrevoli, controllo collisioni, correzione bordi
    autoconnect.js   misure automatiche dei connettori
    digits.js        cifre incise
    repair.js        riparazione mesh
    demo.js          modello di esempio procedurale
  io/                importazione (3MF veloce, STEP via OpenCascade) ed esportazione
  ai/gemini.js       viste, prompt e proiezione delle maschere (Gemini)
  ai/providers.js    Gemini, Ollama, LM Studio, server compatibili OpenAI
  ai/marks.js        zone numerate per i modelli locali
tests/               test automatici (node:test)
```

### Algoritmi in breve
- **Concavità**: le parti di un oggetto si incontrano lungo pieghe concave ("minima rule"). Ogni coppia di triangoli adiacenti riceve un'affinità che crolla sulle pieghe concave, misurata sia sul singolo spigolo sia su scala più ampia (zone di ~30 triangoli), così funziona anche su sculture con pieghe arrotondate.
- **Clic → parte**: PageRank personalizzato sul grafo delle zone a partire dal punto cliccato, poi "sweep cut" che cerca il bordo con il miglior rapporto isoperimetrico (bordo corto o molto concavo rispetto all'area). I minimi locali diventano le alternative proposte.
- **Riconoscimento automatico**: bisezione spettrale ricorsiva (vettori di Fiedler) con lo stesso criterio di taglio.
- **Bordo preciso**: il confine tra zone viene rifinito triangolo per triangolo con un watershed minimax che lo fa scorrere sul fondo della piega.
- **Taglio pulito (bordo naturale)**: una griglia di campioni attorno alla parte (allineata alla direzione di montaggio) sa cosa è pieno (numero di avvolgimento, votato su tre direzioni) e quanto dista dalla parte e dal resto; il campo (dB−dA)/(dA+dB) è positivo dalla parte della selezione e nullo a metà, cioè proprio sul bordo. Il campo viene rilassato (armonico) per una superficie calma, poi ogni colonna lungo l'asse di montaggio deve leggere "pezzo, poi resto" così il pezzo si sfila in linea retta. Lo zero del campo (marching tetrahedra) è una forma chiusa K e i pezzi sono M ∩ K e M − K (booleane esatte di manifold-3d): le due facce di taglio sono la stessa superficie.

## Limiti noti
- Su mesh molto grandi (2 milioni di triangoli) caricamento e analisi richiedono alcuni secondi; il taglio a piano con connettori 10–20 s.
- Se due parti si fondono senza piega né strozzatura (es. capelli e viso scolpiti come un'unica superficie) la geometria da sola non può separarle con precisione: usa l'AI, il pennello o il taglio a piano.
- La coda di rondine è disponibile solo con il taglio a piano.
- Un pezzo che avvolge il resto (es. una veste attorno al busto) spesso non può sfilarsi in nessuna direzione: allora il taglio segue esattamente la selezione e i pezzi vanno incollati (le facce combaciano comunque).
- La superficie di taglio pulito ha la risoluzione della griglia (circa 1/160 della parte): dove corre parallela alla direzione di montaggio può avere piccoli gradini, identici sui due pezzi.
- Su sezioni molto sottili (pochi mm) non c'è spazio per perni o numeri incisi.
