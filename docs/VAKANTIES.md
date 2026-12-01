# Vakanties — ontwerp

Doel: per vakantie zien wat die *jou* kostte, met vlag van het land, per dag en
per categorie. Bron 1 is de bank (ABN-import), bron 2 is Splitser (PDF
"Settlement"), omdat je op reis vaak voor anderen voorschiet en andersom.

## Data (schema v7, al aanwezig in `src/db/db.js`)

```
trips:      ++id, from, to
  { id, name, from: 'YYYY-MM-DD', to: 'YYYY-MM-DD', countries: ['FRA', ...],
    note: '', createdAt, splitser: { imported: [{ fileName, at, rows }], myName: 'Florian' } | null }

tripItems:  ++id, tripId, date            // Splitser-regels
  { id, tripId, date: 'YYYY-MM-DD', description, amount, payer, participants: [{ name, share }],
    myShare, category, subcategory, matchedTxId: number | null, source: 'splitser' }

transactions.tripId (index)               // banktransactie hoort bij deze vakantie
```

`accounts`/`accountSnapshots`/`reservations`/`goals` horen bij Vermogen — niet aanraken.

## Land uit de omschrijving

ABN zet bij buitenlandse pinbetalingen `Land: FRA` (ISO-3166 alpha-3) in de
omschrijving; dat staat in `tx.note` (en bij sommige importen in `tx.remi`, dus
we kijken in allebei). Helper `countryOf(tx)` → 'FRA' | null
(regex `/\bLand:\s*([A-Z]{3})\b/`). `NLD` telt als thuis. Vlag: alpha-3 → alpha-2
→ regional-indicator-emoji; naam in het Nederlands. Een kleine tabel met de
~40 gangbare Europese/vakantielanden volstaat, met fallback "🌍 XXX".
Nieuw bestand: `src/utils/trips/country.js` (puur, getest).

## Welke banktransacties horen bij een vakantie?

Bij aanmaken/bewerken scant de app `from − 1 dag` t/m `to + 1 dag` en vinkt voor:
- `countryOf(tx)` is gezet en ≠ NLD;
- `tx.category` is de categorie met key `vakantie` (of label Vakantie);
- bijschrijvingen (`type: 'credit'`) in de periode die geen inkomen zijn
  (categorietype ≠ income) — kandidaat-verrekeningen van reisgenoten.
De gebruiker haalt weg / voegt toe (lijst met checkboxes, ook transacties uit
de periode die niet voorgevinkt zijn, onderaan ingeklapt). Opslaan zet
`tripId`; weghalen zet hem op `null`. Een transactie hoort bij maximaal één
vakantie. Lopende declaraties (`isOpenClaim`) kunnen wél in een vakantie
zitten maar tellen niet mee in de kosten (zie rekenregels).

**Voorstellen** (op de Vakanties-pagina, boven de lijst): cluster transacties
zonder `tripId` met een buitenlands land: sorteer op datum, nieuw cluster
zodra het gat > 3 dagen is óf het land wisselt (Land 'X' en 'Y' binnen 1 dag
= zelfde reis met twee landen; anders splitsen). Toon per cluster: vlaggen,
datums, aantal, totaal → "Vakantie aanmaken" vult het formulier voor.
Puur: `src/utils/trips/suggest.js` (`clusterTrips(txs, { gapDays: 3 })` plus
`suggestTripTransactions(txs, …)` voor het voorvinken in het formulier), getest.

## Splitser-PDF

Bestand kiezen (hergebruik `takeFile` uit `src/utils/fileInput.js`) →
`extractPdfText` uit `src/utils/receipts/pdfText.js` (bestaat; levert regels
per pagina) → `parseSplitserPdf(text)` in `src/utils/trips/splitser.js` (puur, getest
met de tekst uit `docs/voorbeelden/splitser-parijs.txt` — maak dat bestand aan
met onderstaande regels als testfixture).

Structuur van de tekst (zie fixture):
- Kop `Settlement - <naam>` en datum.
- Sectie `Expenses` met kopregel `Payer Description Amount Date Participants`.
- Regel: `<Payer> <Description> €<amount> <DD-MM-YYYY> <Name (€x.xx), Name (€y.yy), ...>`
  Parse van achteren naar voren: eerst de participants (`Naam (€bedrag)` herhaald,
  gescheiden door komma's), dan de datum, dan het bedrag met €, wat overblijft is
  `Payer` (eerste woord) en `Description` (de rest). Bedragen met punt als decimaal.
- Lange omschrijvingen kunnen over twee tekstregels breken; als een regel niet
  matcht, plak hem aan de volgende en probeer opnieuw.
- `Continuing on next page` en herhaalde kopregels overslaan; `Total spent €x` =
  controlegetal (som van amounts moet kloppen, anders waarschuwing).
- Sectie `Balance` (per lid: Balance, Expenses +/−) is een tweede controle:
  `Expenses −` van mij moet gelijk zijn aan Σ myShare.

Mijn naam: instelling `splitserName` (standaard 'Florian'); bij de eerste import
kiezen uit de gevonden namen als de standaard niet voorkomt. `myShare` = het
aandeel achter mijn naam (0 als ik niet meedeed).

Categorie per regel via `categorizeWithLearning(description, amount, 'debit')`
uit `src/utils/categorizer.js`; corrigeren in de lijst (CategoryPicker) en die
correctie leert via `recordEvent` net als in ImportPage. Standaard-fallback:
categorie `vakantie`.

Dubbele import (zelfde PDF nog eens, of een nieuwere versie): regels matchen op
`date + description + amount`; bestaande blijven (met hun categorie/matching),
nieuwe komen erbij, verdwenen regels worden verwijderd. Meld het resultaat.

## Bank ↔ Splitser matchen

Een Splitser-regel waar ík de betaler ben, is (meestal) ook een bankregel.
Match: `tx.tripId === trip.id`, `type === 'debit'`, `|tx.amount − item.amount| ≤ 0.01`,
datum binnen ±2 dagen (automatisch bij openen: ±10); bij meerdere kandidaten de
dichtstbijzijnde datum. Zet `item.matchedTxId` (sinds v8 `matchedTxIds`).
Automatisch koppelen kijkt alléén naar transacties die al aan de reis hangen
(zie "Uitbreiding (26 nov 2026)"). Handmatig aanpasbaar in het regel-detail ("Welke
banktransactie is dit?"): lijst van trip-transacties, of "geen".

## Rekenregels (puur, `src/utils/trips/costs.js`, getest)

```
splitserShare   = Σ item.myShare
bankNotCovered  = Σ tx.amount over trip-debits die door géén item gematcht zijn,
                  geen verrekening zijn en niet isOpenClaim (voorgeschoten
                  werkkosten tellen niet)
bankRefunds     = Σ trip-credits met tripRole 'refund' (terugbetalingen van een winkel/hotel)
myCost          = splitserShare + bankNotCovered − bankRefunds
bankOut         = Σ trip-debits (excl. open claims, incl. verrekeningen)
bankIn          = Σ trip-credits (incl. verrekeningen)
bankNet         = bankOut − bankIn
reconcile       = bankNet − myCost      // ≈ 0 als alles verrekend is
```
Per categorie: Splitser-regels op hun eigen categorie met `myShare`; niet-
gedekte bankregels op hun categorie met `amount`, terugbetalingen negatief.
Per dag idem op datum. Zonder Splitser: `myCost = bankNet` (verrekeningen
inbegrepen). Zie "Uitbreiding (26 nov 2026)" voor de rol *verrekening*.

## Schermen

- `/vakanties` (`src/pages/TripsPage.jsx`): voorstellen-blok (indien clusters),
  daaronder kaartjes per vakantie (vlag(gen), naam, periode, dagen, `myCost`,
  €/dag), nieuwste eerst; knop "+ Vakantie".
- Detail als **sheet** (geen subroute: `App.jsx` kent alleen `/vakanties`): kop met vlag, periode, dagen;
  tegels `Voor jou` / `Per dag` / `Bank netto` (+ verschil met uitleg);
  donut per categorie (hergebruik stijl van `SpendingDonut`/`GroceryGroupsChart`,
  kleuren via `catMap`); tabs **Regels** (Splitser + niet-gedekte bank, gemengd
  op datum, label "Splitser"/"bank", tik = categorie/matching) en **Bank**
  (alle gekoppelde transacties, incl. gedekte en verrekeningen, met badge);
  knoppen: Splitser-PDF importeren, Transacties kiezen, Bewerken, Verwijderen
  (transacties blijven bestaan, `tripId` → null).
- Formulier: naam, van/tot, landen (auto uit de voorgevinkte transacties;
  aanpasbaar via een landenkiezer met vlaggen), notitie.
- Transactieformulier: als `tx.tripId` gezet is een regeltje "🧳 <vakantienaam>"
  (alleen tonen, wijzigen via Vakanties). Bestand `TransactionForm.jsx` mag je
  hiervoor minimaal aanpassen.

## Backup

`trips`, `tripItems` staan al in `BACKUP_TABLES`. Bij herstel in modus
samenvoegen verschuiven trip-id's: remap `transactions.tripId` en
`tripItems.tripId` net zoals `claimBatchId` nu wordt geremapt in
`src/utils/backup.js` (lees hoe dat daar gaat en volg hetzelfde patroon;
test in `tests/unit/backup.test.mjs`).

## Gebouwd — waar staat wat

```
src/utils/trips/country.js    countryOf / isForeign / flagOf / countryName / flagsOf
src/utils/trips/suggest.js    clusterTrips, suggestTripTransactions, dayDiff/tripDays/shiftDate
src/utils/trips/splitser.js   parseSplitserPdf, shareOf/totalShareOf, checkMyShare, diffSplitserRows
src/utils/trips/costs.js      tripCosts (alle rekenregels), suggestMatches (bank ↔ Splitser)
src/hooks/useTrips.js         queries + mutaties (createTrip, setTripTransactions,
                              importSplitserRows, autoMatchTripItems, setTripItemMatch,
                              splitserName-instelling)
src/pages/TripsPage.jsx       voorstellen + kaartjes
src/components/trips/         TripFormSheet, TripTransactionsSheet, CountryPickerSheet,
                              TripDetailSheet, TripItemSheet, TripCategoryDonut,
                              SplitserImportSheet
tests/unit/trips.test.mjs, trips-splitser.test.mjs, trips-flow.test.mjs
```

Kleine keuzes die de spec openliet:
- `parseSplitserPdf` geeft naast de regels ook `members`, `balance`, `settledOn`,
  `from`/`to`, `sumAmounts` en `warnings` terug; de importsheet toont beide
  controles ("Total spent" en `Expenses −` uit de balans) als vinkjes.
- Het matchen bank ↔ Splitser (`suggestMatches`) staat in `costs.js`, want het
  hoort bij de vraag "welke bankregel is al gedekt?".
- Bij een tweede import lopen ook de aandelen van bestaande regels mee als je
  een andere naam kiest; categorie en handmatige koppeling blijven staan.
- Een Splitser-import accepteert ook een `.txt` met dezelfde tekst — handig om
  een settlement te controleren zonder PDF.
- Zonder Splitser-regels tellen bijschrijvingen in de verdeling per categorie/dag
  als negatief bedrag; de donut toont alleen de positieve rijen.

## Buiten scope (nu)

Meerdere valuta (Splitser rekent al in €), foto's, delen met reisgenoten.

## Uitbreiding (24 sep 2026): vakantie-subcategorieën en twee waarheden

Besluit met Florian: binnen een vakantie werken we met **subcategorieën van
de categorie Vakantie**, en de twee bronnen (Splitser = wat het jou kostte,
bank = wat er van je rekening ging) blijven zichtbaar naast elkaar.

### 1. Vaste subcategorieën van Vakantie
Standaard-subs (in `src/constants/categories.js` bij `vakantie`, en eenmalig
toegevoegd aan een bestaande Vakantie-categorie die nog géén subs heeft — via
een `ensureTripSubcategories()` die bij het openen van de Vakanties-pagina
draait; bestaande subs nooit overschrijven of hernoemen):

| key | label |
|---|---|
| `vlucht` | Vlucht |
| `vervoer` | Vervoer |
| `overnachting` | Overnachting |
| `eten_drinken` | Eten & drinken |
| `activiteiten` | Activiteiten |
| `boodschappen_vakantie` | Boodschappen |
| `overig_vakantie` | Overig |

De Vakantie-categorie wordt gevonden via key `vakantie`, anders op label
"Vakantie" (hoofdletterongevoelig). Bestaat hij niet: dan niets doen en in de
UI melden dat er geen Vakantie-categorie is.

### 2. Sub raden op omschrijving (puur, getest)
`src/utils/trips/subcategory.js`: `guessTripSub(text)` → sub-key of `overig_vakantie`.
Trefwoorden (NL/EN/FR/DE/ES, lowercase, substring):
- vlucht: vlucht, flight, klm, transavia, ryanair, easyjet, vueling, wizz, lufthansa, airline, airways, luchthaven, airport, schiphol
- vervoer: trein, train, ns , sncf, db , thalys, eurostar, metro, tram, bus, taxi, uber, bolt, huurauto, rental, hertz, sixt, avis, europcar, tol, toll, parkeren, parking, benzine, tank, fuel, veerboot, ferry, ov, fiets, bike
- overnachting: hotel, hostel, airbnb, booking, b&b, camping, appartement, apartment, verblijf, toeristenbelasting, city tax, overnacht
- eten_drinken: eten, diner, dinner, lunch, ontbijt, breakfast, restaurant, cafe, café, koffie, coffee, bar, bier, beer, wijn, wine, pizza, burger, frietje, friet, ijs, gelato, bakker, boulangerie, patisserie, tapas, snack, brunch, borrel, cocktail, drank, proeverij, sushi, streetfood, food, eat
- activiteiten: museum, musea, ticket, entree, entrance, tour, rondleiding, excursie, boot, kayak, kajak, klimmen, huur (zonder auto), concert, theater, show, zwembad, strand, park, tuin, kasteel, castle, kathedraal, cathedral, toren, tower, bezoek, attractie, zoo, aquarium, wellness, spa, sauna, ski, duik, surf
- boodschappen_vakantie: supermarkt, supermarket, albert heijn, jumbo, lidl, aldi, carrefour, spar, monoprix, mercadona, delhaize, colruyt, tesco, sainsbury, rewe, edeka, boodschappen, groceries
Meerdere treffers: de sub met de meeste treffers; gelijkspel → volgorde hierboven.
Geleerde correcties (bestaande `recordEvent`/`categorizeWithLearning` op de
omschrijving) gaan vóór het raden, mits het geleerde in Vakantie ligt; leert
de app iets buiten Vakantie (bijv. Kleding), dan volgen we dat óók — de
gebruiker koos dat bewust.

### 3. Splitser-regels: altijd categorie `vakantie` + geraden sub
Vervangt de huidige fallback-logica in `SplitserImportSheet`: categorie is
altijd de Vakantie-key; sub via geleerd → `guessTripSub(description)`.
Correctie in `TripItemSheet` blijft leren via `recordEvent`.

### 4. Banktransacties in één keer op Vakantie
- `recategorizeTripTransactions(tripId)` in `useTrips.js`: voor elke
  gekoppelde **afschrijving** die nog niet in Vakantie staat: categorie =
  Vakantie, sub = van de gematchte Splitser-regel (`tripItems.matchedTxId`),
  anders `guessTripSub(tx.note)`. Bijschrijvingen (verrekeningen) blijven
  ongemoeid. Lopende declaraties (`isOpenClaim`) ook. Per gewijzigde
  transactie `recordEvent(note, 'vakantie', sub, amount, 'debit', null,
  { was: true, from: oudeCategorie })` zodat de herkenning het onthoudt.
  Retourneert aantal gewijzigd.
- In het vakantiedetail een knop **"Zet gekoppelde uitgaven op Vakantie"**
  (met bevestiging die het aantal noemt); verborgen als er niets te doen is.
- In `TripFormSheet` bij een **nieuwe** vakantie een vinkje "Gekoppelde
  uitgaven op Vakantie zetten" (standaard aan); bij bewerken niet tonen.
  Uitvoeren ná het koppelen en ná een eventuele Splitser-match.
- Nooit automatisch bij het los koppelen van transacties achteraf.

### 5. Twee waarheden in het detail
`tripCosts` levert per (sub)categorie twee bedragen: `mine` (Splitser-aandeel
+ niet-gedekte bankuitgaven, zoals nu) en `bank` (Σ trip-afschrijvingen in die
categorie, incl. gedekte; open declaraties uitgesloten). Sleutel voor de
verdeling: `category|subcategory`; toon het label van de sub als de categorie
Vakantie is, anders het categorielabel. De donut blijft `mine`. Onder de
donut een lijst per rij: label · **Voor jou** · *Bank* (muted). Zonder
Splitser zijn beide kolommen gelijk (bank = mine + verrekeningen); toon dan
alleen één kolom.

### Tests
- `guessTripSub` (per sub minstens twee voorbeelden, o.a. "Museum 1",
  "Koffietje zaterdag", "Toeristenbelasting" → overnachting, "Le pain
  quotidien" → eten_drinken, "Contant" → overig).
- `ensureTripSubcategories`: voegt subs toe aan een Vakantie zonder subs;
  laat een Vakantie met eigen subs ongemoeid; doet niets zonder Vakantie.
- `recategorizeTripTransactions`: gematchte regel wint, bijschrijving en open
  declaratie blijven, learning-event met `was/from`.
- `tripCosts`: `bank` naast `mine` per sleutel; Brugge-fixture doorrekenen.

### Gebouwd (24 sep 2026) — en de keuzes die de spec openliet

```
src/utils/trips/subcategory.js   TRIP_SUBS, guessTripSub, findTripCategory,
                                 tripSubKey/subLabelOf, needsTripCategory, pickTripCategory
src/hooks/useTrips.js            ensureTripSubcategories(+Once), recategorizeTripTransactions
src/utils/trips/costs.js         perCategory op 'categorie|sub' met `mine` én `bank`
src/constants/categories.js      de zeven subs staan bij `vakantie`
components/trips/                TripCategoryDonut (sub-labels, tinten, bankkolom),
                                 TripDetailSheet (knop), TripFormSheet (vinkje),
                                 SplitserImportSheet (altijd Vakantie + sub)
tests/unit/trips-subs.test.mjs
```

- **Twee soorten sub-sleutels.** `guessTripSub` geeft de *kanonieke* sleutel uit
  de tabel hierboven. `ensureTripSubcategories` gebruikt `addSub`, en die maakt
  de sleutel uit het label: in een bestaande database wordt 'Boodschappen' dus
  `boodschappen` en 'Overig' `overig`, terwijl een verse installatie de sleutels
  uit `DEFAULT_CATEGORIES` krijgt (`boodschappen_vakantie`, `overig_vakantie`).
  `tripSubKey(cat, kanoniek)` vertaalt daartussen: eerst op sleutel, dan op
  label, anders de kanonieke sleutel. Alles wat naar de database schrijft gaat
  door `tripSubKey`.
- **Trefwoorden.** 'pain' is toegevoegd aan eten & drinken, anders viel "Le pain
  quotidien" in de restbak. Trefwoorden van hoogstens twee tekens ('ov') matchen
  alleen als heel woord, anders zit 'ov' in "overnachting". Bij gelijkspel wint
  eerst het *langste* trefwoord (Spar → boodschappen i.p.v. 'spa', huurauto →
  vervoer i.p.v. 'huur') en pas daarna de volgorde van de tabel.
- **Wat telt als "geleerd"?** Alleen de merchant-learning (`source` ≠ `rules` /
  `unknown`). De ingebouwde regels uit `constants/rules.js` kennen het verschil
  tussen thuis en op reis niet en overrulen de Vakantie-keuze dus niet.
- **`recategorizeTripTransactions`** gebruikt de sub van de gematchte
  Splitser-regel alleen als die regel zelf in Vakantie staat; anders raadt hij
  op `tx.note`. De learning-events gaan met `{ was: true, from: oudeCategorie }`
  de historie in, net als bij een handmatige correctie.
- **`ensureTripSubcategories()`** draait via `ensureTripSubcategoriesOnce()` —
  een module-variabele met de belofte — één keer per app-sessie, aangeroepen in
  een `useEffect` op de Vakanties-pagina. Zonder Vakantie-categorie meldt de
  pagina dat (en de Splitser-import ook).
- **Verdeling.** `perCategory` levert `{ key: 'categorie|sub', category,
  subcategory, mine, bank, amount }`; `amount` blijft de oude naam van `mine`
  zodat de donut ongewijzigd kon blijven rekenen. Een rij telt mee zodra `mine`
  óf `bank` niet nul is — zo blijft een via Splitser gedekte bankregel in een
  andere categorie zichtbaar. `perDay` blijft één bedrag (`mine`).
  De bestaande test `trips.test.mjs` ("een gematchte bankregel telt niet
  dubbel") is hierop aangepast; dat is de enige bewuste gedragswijziging.
- **Donut.** Alle vakantie-subs delen de kleur van Vakantie, dus krijgt elke sub
  een oplopende tint van die kleur — anders is de ring één massief vlak. De
  bankkolom staat alleen naast "Voor jou" als er Splitser-regels zijn.

## Uitbreiding (28 sep 2026): samengevoegde koppelingen bank ↔ Splitser

Besluit met Florian: koppelen mag **beide kanten op**. Eén Splitser-regel kan
meer banktransacties hebben (hotel in twee afschrijvingen betaald) en één
banktransactie kan bij meer Splitser-regels horen (één keer gepind, in
Splitser als diner en wijn gezet).

- **Schema v8.** `tripItems.matchedTxId` (één id) wordt `matchedTxIds` (lijst).
  De upgrade zet het oude veld om en haalt het weg; `matchedIdsOf(item)` in
  `costs.js` leest beide vormen, zodat backups van vóór v8 gewoon herstellen
  (`backup.js` zet ze om, ook bij samenvoegen met hernummerde transacties).
- **Rekenregels ongewijzigd.** `tripCosts` rekende al met "welke bankregels
  zijn gedekt"; dat is nu de vereniging over alle regels. Een bankregel die
  aan twee Splitser-regels hangt telt één keer.
- **Controle per groep.** `matchGroup(itemId, items, txs)` volgt de
  koppelingen door (regel → bankregels → andere regels aan die bankregels …)
  en geeft `itemSum`, `txSum` en `diff = bank − Splitser`. Alleen over zo'n
  groep valt te zeggen of het aansluit.
- **Automatisch koppelen blijft één op één** (`suggestMatches`); samenvoegen
  gebeurt met de hand.
- **Schermen.** In `TripItemSheet` zijn de bankregels vinkjes (aan/uit via
  `toggleTripItemMatch`; "Nog niet gekoppeld" = `clearTripItemMatches`). Al
  gekoppelde staan bovenaan; is er deels gekoppeld, dan is precies het open
  bedrag ook een voorstel. Per bankregel staat "ook bij …" als hij al aan een
  andere regel hangt, en onder de knop een regel "Samen met …" plus
  Splitser = bank (grijs) of het verschil (oranje). In het vakantiedetail
  wordt de pil `bank ✓` bij een verschil `bank −€ x` (oranje), telt de
  controlekaart afwijkende koppelingen mee en heet het filter "Alleen te doen"
  (open én afwijkend).
- `recategorizeTripTransactions`: hangt een bankregel aan meer regels, dan
  levert de eerste regel met een sub de subcategorie.
- Tests: `tests/unit/trips-links.test.mjs` (migratie, `matchGroup`, kosten in
  beide richtingen) en `trips-flow.test.mjs` (toggle, contant ↔ koppelen).
- **Ook vanaf de bankkant** (`TxSplitserLinks` in het transactieformulier):
  bij een afschrijving die aan een vakantie met Splitser-regels hangt, vink je
  aan welke van jouw regels je ermee betaalde. Dezelfde `toggleTripItemMatch`.

## Uitbreiding (26 nov 2026): fouten uit de code-review

### Verrekening als rol van een banktransactie
Vroeger telde met Splitser elke niet-gedekte afschrijving als eigen kosten en
werd elke bijschrijving genegeerd. Twee fouten daarvan:
- Reisgenoot betaalt het hotel (€400, jouw deel €200) en jij maakt €200 over:
  `myCost` werd 400 (aandeel 200 + de overboeking 200).
- €80 eigen uitgave en €50 terug van het hotel: `myCost` bleef 80.

Nu heeft elke banktransactie binnen een reis een rol, het veld
`transactions.tripRole` (geen index, geen schemawissel):
- `'settlement'` = **verrekening** met reisgenoten, in beide richtingen (jij
  maakt je deel over, of een reisgenoot betaalt jou terug). Telt níet in je
  eigen kosten — wat het jou kostte staat al in Splitser — wel in `bankOut`/
  `bankIn` en dus in de afstemming `reconcile`. Is nooit de betaling van een
  Splitser-regel (niet in `suggestMatches`, niet in de kandidatenlijst).
- `'refund'` = **terugbetaling** van een winkel of hotel (alleen bij een
  bijschrijving): verlaagt je eigen kosten (`bankRefunds`).
- geen rol = een afschrijving is een eigen uitgave; een bijschrijving geldt
  als verrekening. Zo rekende de app vóór de rollen bestonden, dus bestaande
  reizen houden hun bedrag zonder dat je iets hoeft te markeren.

Zonder Splitser verandert er niets: `myCost = bankNet`, verrekeningen
inbegrepen (dan is er geen andere bron voor "jouw deel").

In het vakantiedetail, tab **Bank**, staat bij elke transactie die niet gedekt
en geen lopende declaratie is een schakelaar: **⇄ verrekening** bij een
afschrijving, **↩ terugbetaling** bij een bijschrijving (alleen op een reis met Splitser)
(`setTripTxRole`). Tab **Regels** toont terugbetalingen als negatieve bankregel
(badge "terug"); boven de donut staat een melding zolang er met Splitser
bijschrijvingen als terugbetaling meetellen. `tripCosts` levert daarvoor ook
`bankRefunds`, `refundTxIds` en `settlementTxIds`.

**Let op, bewuste gedragswijziging:** een bestaande reis met Splitser waarin
een verrekening van een reisgenoot als bijschrijving hangt, krijgt lagere
kosten tot je die bijschrijving op verrekening zet.

### Automatisch koppelen: minder gretig
`autoMatchTripItems` (draait bij elke opening van het detail) koppelt alleen
nog aan banktransacties die al aan déze reis hangen; een losse betaling met
toevallig hetzelfde bedrag krijgt dus niet meer stilletjes een `tripId`.
Wie met de hand een bankregel bij een Splitser-regel uitvinkt (of "Nog niet
gekoppeld" kiest), komt in `tripItems.rejectedTxIds`; die stelt automatisch
koppelen bij die regel niet opnieuw voor. Opnieuw aanvinken haalt hem daar
weer uit. Regels op "contant" (`noBank`) slaat automatisch koppelen over. Bij
een gelijke kandidaat (zelfde bedrag, zelfde afstand) wint een transactie die
al aan de reis hangt (`suggestMatches(…, { tripId })`, en zo ook gesorteerd
in `TripItemSheet`).

### Geen verweesde koppelingen
Een transactie die verdwijnt of de reis verlaat, verdwijnt ook uit
`tripItems.matchedTxIds` (`forgetTripItemLinks` in `useTrips.js`):
- `deleteTransaction`/`bulkDeleteTransactions` (useTransactions.js); het
  teruggegeven undo-object draagt de regels mee in `tripItemLinks`, en
  `restoreTransactions` zet ze terug (dat veld komt nooit in de database);
- uit de selectie van de reis halen (`koppel` via `setTripTransactions`,
  `updateTrip`, `deleteTrip`);
- verhuizen naar een andere reis (`toggleTripItemMatch`, en `koppel` als een
  transactie uit een andere reis wordt gekozen).
Níet afgedekt: een andere vakantie kiezen in het transactieformulier
(`TransactionForm` → `updateTransaction`) en `bulkSetTrip` op het
Transacties-scherm. Die laten een verwijzing in de oude reis staan; ze vallen
buiten de kosten (`tripCosts` telt alleen transacties van de reis zelf).

### Splitser-parser
- Een regel die op een komma eindigt is onaf (afgebroken deelnemerslijst) en
  wordt altijd aan de volgende tekstregel geplakt. Voorheen werd hij met te
  weinig deelnemers geaccepteerd en belandde het restant vóór de volgende
  regel (verkeerde betaler en omschrijving).
- Per regel: Σ aandelen moet in hele centen gelijk zijn aan het bedrag
  (`shareSum`); anders een waarschuwing in het importresultaat.

### Herimport: eerst de diff, dan bevestigen
De importsheet toont na het lezen wat er nieuw is, wat blijft en wat
verdwijnt (met de verdwijnende regels erbij). Verdwijnen er regels, dan vraagt
hij bevestiging; `importSplitserRows` weigert zonder `confirmRemoval: true`
(fout met `code: 'SPLITSER_REMOVAL_UNCONFIRMED'`) en schrijft dan niets.
`diffSplitserRows` matcht na `rowKey` nog op datum + bedrag als dat paar aan
beide kanten uniek is (een hernoemde of eerder verkeerd gelezen regel): die
houdt categorie en koppeling, en krijgt de nieuwe omschrijving, betaler,
deelnemers en aandeel.

Tests: `trips.test.mjs` (verrekening en terugbetaling in `tripCosts`),
`trips-flow.test.mjs` (automatisch koppelen, afwijzen, opruimen bij
verwijderen/undo/loskoppelen/verhuizen, `setTripTxRole`, herimport),
`trips-splitser.test.mjs` (afgebroken deelnemerslijst, aandelen-check).
