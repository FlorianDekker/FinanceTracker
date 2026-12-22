import { normalizeMerchant } from './merchantLearning'
import { txKind } from './spending'

const DAG = 24 * 60 * 60 * 1000

/** Hoeveel dagen na de verwachte dag een post als "gemist" geldt. */
export const GEMIST_SPELING = 5
/**
 * Hoeveel dagen een post na zijn interval nog stil mag blijven voordat we
 * aannemen dat hij is opgezegd. Maand: 30 + 40 = 70 dagen.
 */
const VERVAL_MARGE_DAGEN = 40
/** Zoveel maanden terug moet useRecurring lezen om een jaarpost twee keer te zien. */
export const VENSTER_MAANDEN = 25

/**
 * Herkende intervallen, in maanden. Een groep zonder herkenbaar ritme (de
 * tussenpozen zijn langer dan ruim een jaar) is geen vaste last.
 */
export const INTERVAL_LABELS = { 1: 'maand', 2: 'twee maanden', 3: 'kwartaal', 6: 'halfjaar', 12: 'jaar' }

/**
 * Sleutel waaronder betalingen van dezelfde vaste last samenkomen:
 * categorie + subcategorie + de genormaliseerde omschrijving. Zonder
 * omschrijving valt hij terug op het afgeronde bedrag, want dan is dat het
 * enige onderscheid tussen bijvoorbeeld huur (€816) en energie (€8).
 *
 * De omschrijving wint van het bedrag zodat "Spotify" één regel blijft als de
 * prijs omhoog gaat — precies het geval dat we willen signaleren.
 */
export function groepSleutel(tx) {
  const { baseKey } = normalizeMerchant(tx.note)
  return `${tx.category}|${tx.subcategory || '_none'}|${baseKey || `#${Math.round(tx.amount)}`}`
}

/** Mediaan; bij een even aantal het gemiddelde van de twee middelste. */
export function mediaan(getallen) {
  if (!getallen.length) return 0
  const s = [...getallen].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

const pad = n => String(n).padStart(2, '0')
const dagenIn = (jaar, maand) => new Date(jaar, maand, 0).getDate()
const alsDatum = ymd => new Date(`${ymd}T12:00:00`)
/** 'YYYY-MM' -> doorlopend maandnummer, zodat verschillen in maanden simpel zijn. */
const maandIndex = ym => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1
const uitIndex = i => `${Math.floor(i / 12)}-${pad((i % 12) + 1)}`

/** Vandaag als YYYY-MM-DD (los van formatters zodat dit bestand puur blijft). */
export function vandaag(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/**
 * Het ritme van een post uit de maanden waarin betaald werd: de mediaan van
 * de tussenpozen, afgerond op maand, twee maanden, kwartaal, halfjaar of jaar.
 * @param maanden  oplopende, unieke 'YYYY-MM'
 * @returns 1 | 2 | 3 | 6 | 12, of null zonder herkenbaar ritme
 */
export function bepaalInterval(maanden) {
  if ((maanden?.length ?? 0) < 2) return null
  const gaten = []
  for (let i = 1; i < maanden.length; i++) gaten.push(maandIndex(maanden[i]) - maandIndex(maanden[i - 1]))
  const g = mediaan(gaten)
  if (g <= 1.5) return 1
  if (g <= 2.5) return 2
  if (g <= 4.5) return 3
  if (g <= 8) return 6
  if (g <= 14) return 12
  return null
}

/** Na zoveel dagen zonder betaling is een post met dit interval vervallen. */
export function vervalDagen(interval) {
  return Math.round(interval * 30.44) + VERVAL_MARGE_DAGEN
}

/**
 * Het eerste en laatste datum-grens dat useRecurring moet lezen voor `maand`:
 * VENSTER_MAANDEN terug t/m het einde van de maand.
 */
export function leesVenster(maand) {
  const van = uitIndex(maandIndex(maand) - VENSTER_MAANDEN)
  return { van: `${van}-01`, tot: `${maand}-31` }
}

/**
 * Vindt terugkerende posten in een lijst transacties.
 *
 * Een groep is terugkerend zodra er in ≥ `minMaanden` verschillende maanden
 * een betaling zit én de tussenpozen een ritme hebben (maand, kwartaal,
 * halfjaar of jaar). Alleen betalingen t/m de getoonde maand tellen mee, en
 * een post vervalt als de laatste betaling ruim ouder is dan zijn interval
 * (`vervalDagen`: maand 70, kwartaal ~131, jaar ~405 dagen).
 *
 * Per post:
 *  - `amount`     het bedrag per betaling (mediaan van alle betalingen);
 *  - `interval`   1, 2, 3, 6 of 12 maanden; `intervalLabel` 'maand', ...;
 *  - `perMaand`   maandequivalent (amount / interval);
 *  - `perJaar`    jaarbedrag (amount × 12 / interval);
 *  - `verwacht`   volgens het interval valt er in `maand` een betaling;
 *  - `paid`       er is in `maand` betaald;
 *  - `gemist`     verwacht, de gebruikelijke dag + speling is voorbij en er
 *                 is niets afgeschreven;
 *  - `volgende`   'YYYY-MM' van de eerstvolgende verwachte betaling;
 *  - `verhoogd`   de laatste betaling is hoger dan de laatste andere daarvoor.
 *
 * @param txs          transacties (ongefilterd; mogen buiten het venster vallen)
 * @param categoryKeys Set met categorieën die als vaste last gelden; leeg/weg
 *                     = alle categorieën
 * @param transferKey  sleutel van de overboekingscategorie
 * @param maand        'YYYY-MM' waarvoor betaald/gemist wordt bepaald
 * @param today        'YYYY-MM-DD', standaard vandaag
 * @param catMap       key -> categorie, voor label, icoon en type (optioneel)
 */
export function detecteerVasteLasten(txs, {
  categoryKeys = null,
  transferKey = null,
  maand = null,
  today = null,
  catMap = {},
  minMaanden = 2,
} = {}) {
  const nu = today ?? vandaag()
  const maandPrefix = maand ?? nu.slice(0, 7)
  const maandEinde = `${maandPrefix}-31`
  // Peildatum voor "is hij vervallen": vandaag, of het einde van een maand
  // in het verleden (dan kijken we zoals het toen was).
  const peil = nu < maandEinde ? nu : `${maandPrefix}-${pad(dagenIn(...maandPrefix.split('-').map(Number)))}`

  const groepen = new Map()
  for (const tx of txs ?? []) {
    // Alleen echte eigen afschrijvingen: geen bijschrijvingen, geen lopende
    // declaraties of hun uitbetaling, en geen overboekingen.
    if (txKind(tx, catMap, transferKey) !== 'expense') continue
    if (categoryKeys && categoryKeys.size && !categoryKeys.has(tx.category)) continue
    if (String(tx.date) > maandEinde) continue
    const sleutel = groepSleutel(tx)
    if (!groepen.has(sleutel)) groepen.set(sleutel, [])
    groepen.get(sleutel).push(tx)
  }

  const posten = []
  for (const [sleutel, betalingen] of groepen) {
    betalingen.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    const maanden = [...new Set(betalingen.map(t => t.date.slice(0, 7)))].sort()
    if (maanden.length < minMaanden) continue
    const interval = bepaalInterval(maanden)
    if (!interval) continue

    const laatste = betalingen[betalingen.length - 1]
    const stil = (alsDatum(peil) - alsDatum(laatste.date)) / DAG
    if (stil > vervalDagen(interval)) continue   // opgezegd

    const bedragen = betalingen.map(t => t.amount)
    const amount = mediaan(bedragen)

    // Prijsstijging: vergelijk de laatste betaling met de meest recente
    // betaling daarvoor die een ánder bedrag had.
    let vorigBedrag = null
    for (let i = betalingen.length - 2; i >= 0; i--) {
      if (betalingen[i].amount !== laatste.amount) { vorigBedrag = betalingen[i].amount; break }
    }
    const verhoogd = vorigBedrag != null && laatste.amount > vorigBedrag

    // Valt er volgens het ritme deze maand een betaling? Gerekend vanaf de
    // maand van de laatste betaling.
    const sinds = maandIndex(maandPrefix) - maandIndex(laatste.date.slice(0, 7))
    const paid = maanden.includes(maandPrefix)
    const verwacht = paid || (sinds > 0 && sinds % interval === 0)
    const volgende = verwacht && !paid
      ? maandPrefix
      : uitIndex(maandIndex(laatste.date.slice(0, 7)) + interval * (Math.floor(Math.max(sinds, 0) / interval) + 1))

    // Verwachte dag van de maand = mediaan van de dagen waarop betaald werd.
    const dag = Math.round(mediaan(betalingen.map(t => Number(t.date.slice(8, 10)))))
    const [jaar, mnd] = maandPrefix.split('-').map(Number)
    const verwachteDag = Math.min(Math.max(dag, 1), dagenIn(jaar, mnd))
    const verwachteDatum = `${maandPrefix}-${pad(verwachteDag)}`
    const dagenVoorbij = (alsDatum(nu) - alsDatum(verwachteDatum)) / DAG
    const gemist = verwacht && !paid && dagenVoorbij > GEMIST_SPELING

    const cat = catMap[laatste.category]
    const sub = cat?.subs?.find(s => s.key === laatste.subcategory)
    const note = [...betalingen].reverse().find(t => t.note)?.note ?? ''

    posten.push({
      id: sleutel,
      category: laatste.category,
      subcategory: laatste.subcategory || '',
      label: sub?.label || note || cat?.label || laatste.category,
      icon: cat?.icon ?? '📄',
      note,
      amount,
      interval,
      intervalLabel: INTERVAL_LABELS[interval],
      perMaand: amount / interval,
      perJaar: (amount * 12) / interval,
      lastAmount: laatste.amount,
      vorigBedrag,
      verhoogd,
      verschil: verhoogd ? laatste.amount - vorigBedrag : 0,
      lastDate: laatste.date,
      verwachteDag,
      maanden,
      monthCount: maanden.length,
      verwacht,
      volgende,
      paid,
      gemist,
      transactions: betalingen,
    })
  }

  return posten.sort((a, b) => b.perMaand - a.perMaand || b.amount - a.amount)
}

/**
 * Totalen voor een maand: wat staat er nog open (verwacht, niet betaald) en
 * wat kosten de vaste lasten structureel per maand (maandequivalent).
 *
 * @param afgesloten de maand is voorbij: er komt niets meer, dus `openTotaal`
 *                   is 0. `open` blijft de lijst van wat niet langskwam.
 */
export function vasteLastenTotalen(posten, { afgesloten = false } = {}) {
  const open = (posten ?? []).filter(p => p.verwacht && !p.paid)
  const betaald = (posten ?? []).filter(p => p.paid)
  return {
    open,
    betaald,
    openTotaal: afgesloten ? 0 : open.reduce((s, p) => s + p.amount, 0),
    maandTotaal: (posten ?? []).reduce((s, p) => s + p.perMaand, 0),
    jaarTotaal: (posten ?? []).reduce((s, p) => s + p.perJaar, 0),
  }
}
