/**
 * Rekenwerk achter de grafieken, los van Dexie en React zodat het testbaar is.
 * Wat een uitgave is komt steeds uit utils/spending.js.
 */
import { isSpending, spendingAmount, sumSpending, txKind, completeMonths, monthRange } from './spending'
import { countsInTotals, VOORSCHOT_KEY } from './claims'
import { lokaleDatum } from './today'

const pad = n => String(n).padStart(2, '0')

/* ------------------------------------------------------------------ *
 * Dagelijks                                                            *
 * ------------------------------------------------------------------ */

/**
 * Bijdrage van één transactie aan Budgettempo en Dagelijks: afschrijving
 * positief, retour of deeldeclaratie negatief (zoals `spendingAmount`). Alleen
 * bekende uitgavencategorieën; Voorschot alleen als je dat aanzet. `null` =
 * hoort niet in de grafiek (een bedrag van 0 hoort er wel in).
 */
export function dagBijdrage(tx, catMap, transferKey, { metVoorschot = false } = {}) {
  if (tx?.category === VOORSCHOT_KEY) {
    if (!metVoorschot || !countsInTotals(tx)) return null
    const bedrag = Number(tx.amount) || 0
    return tx.type === 'credit' ? -bedrag : bedrag
  }
  if (catMap?.[tx?.category]?.type !== 'expense' || !isSpending(tx, catMap, transferKey)) return null
  return spendingAmount(tx, catMap, transferKey)
}

/** Netto uitgaven per dag van de maand (index 0 = dag 1). */
export function uitgavenPerDag(txs, daysInMonth, catMap, transferKey, opties) {
  const daily = Array(daysInMonth).fill(0)
  for (const tx of txs ?? []) {
    const bijdrage = dagBijdrage(tx, catMap, transferKey, opties)
    if (bijdrage == null) continue
    const day = parseInt(String(tx.date).slice(8, 10), 10)
    if (day >= 1 && day <= daysInMonth) daily[day - 1] += bijdrage
  }
  return daily
}

/**
 * Netto uitgaven per subcategorie per maand binnen één categorie.
 * @returns { [subKey | '_none']: number[maanden] }
 */
export function subcategoriePerMaand(txs, cat, maanden, catMap, transferKey) {
  const uit = { _none: Array(maanden).fill(0) }
  for (const s of cat?.subs ?? []) uit[s.key] = Array(maanden).fill(0)
  for (const tx of txs ?? []) {
    if (tx.category !== cat?.key || !isSpending(tx, catMap, transferKey)) continue
    const m = parseInt(tx.date.slice(5, 7), 10) - 1
    const rij = uit[tx.subcategory || '_none']
    if (rij && m >= 0 && m < maanden) rij[m] += spendingAmount(tx, catMap, transferKey)
  }
  return uit
}

/**
 * Verdeling van één categorie over haar subcategorieën, netto: een retour of
 * deeldeclaratie gaat van de subcategorie af, zoals op het dashboard. Een
 * onbekende (verwijderde) subcategorie valt onder Overig, zodat `total` altijd
 * gelijk is aan het categoriebedrag op het dashboard.
 * @returns { total, subs, tegoeden } `subs` zijn de segmenten (> 0, hoogste
 *   eerst, Overig achteraan); `tegoeden` kwamen per saldo onder nul uit en
 *   passen dus niet in een taartdiagram
 */
export function subcategorieVerdeling(txs, cat, catMap, transferKey) {
  const bekend = new Set((cat?.subs ?? []).map(s => s.key))
  const som = sumSpending(
    (txs ?? []).filter(tx => tx.category === cat?.key), catMap, transferKey,
    tx => (bekend.has(tx.subcategory) ? tx.subcategory : '_none'),
  )
  const bedrag = key => Math.round((som.get(key) ?? 0) * 100) / 100
  const rijen = (cat?.subs ?? [])
    .map(s => ({ key: s.key, label: s.label, amount: bedrag(s.key) }))
    .sort((a, b) => b.amount - a.amount)
  rijen.push({ key: '_none', label: 'Overig', amount: bedrag('_none') })
  return {
    total: Math.round(rijen.reduce((s, r) => s + r.amount, 0) * 100) / 100,
    subs: rijen.filter(r => r.amount > 0),
    tegoeden: rijen.filter(r => r.amount < 0),
  }
}

/**
 * @param daily     bedragen per dag (index 0 = dag 1)
 * @param todayDay  aantal verstreken dagen
 * @returns { total, average, piekDag, piekBedrag }
 *   average  totaal ÷ verstreken kalenderdagen (ook dagen zonder uitgave)
 *   piekDag  null als er nog niets is uitgegeven
 */
export function dagStatistiek(daily, todayDay) {
  const dagen = (daily ?? []).slice(0, Math.max(0, todayDay))
  const total = dagen.reduce((s, v) => s + v, 0)
  let piekDag = null
  let piekBedrag = 0
  dagen.forEach((v, i) => { if (v > piekBedrag) { piekBedrag = v; piekDag = i + 1 } })
  return { total, average: todayDay > 0 ? total / todayDay : 0, piekDag, piekBedrag }
}

/* ------------------------------------------------------------------ *
 * Weekdag                                                              *
 * ------------------------------------------------------------------ */

/**
 * Netto uitgaven per weekdag (0 = maandag). De datum wordt lokaal geparset:
 * `new Date('YYYY-MM-DD')` is UTC en schuift in westelijke tijdzones een dag.
 * @returns { totals[7], counts[7], duurste, goedkoopste }  (index of null)
 */
export function weekdagTotalen(txs, catMap, transferKey) {
  const totals = Array(7).fill(0)
  const counts = Array(7).fill(0)
  for (const tx of txs ?? []) {
    if (!isSpending(tx, catMap, transferKey)) continue
    const dow = (lokaleDatum(tx.date).getDay() + 6) % 7
    totals[dow] += spendingAmount(tx, catMap, transferKey)
    counts[dow] += 1
  }
  let duurste = null
  let goedkoopste = null
  totals.forEach((v, i) => {
    if (v <= 0) return
    if (duurste === null || v > totals[duurste]) duurste = i
    if (goedkoopste === null || v < totals[goedkoopste]) goedkoopste = i
  })
  return { totals, counts, duurste, goedkoopste }
}

/* ------------------------------------------------------------------ *
 * Gemiddeld per maand                                                  *
 * ------------------------------------------------------------------ */

/**
 * Gemiddelde maanduitgave per categorie over de afgesloten, volledige maanden
 * van `jaar` (zie completeMonths). Zijn die er nog niet (januari), dan het
 * vorige jaar.
 * @returns { jaar, maanden, perCat: Map key -> { total, avg } }
 */
export function gemiddeldPerMaand(txs, catMap, transferKey, today, jaar) {
  const afgesloten = completeMonths((txs ?? []).map(t => t.date), today)
  const kies = j => [...afgesloten].filter(ym => ym.startsWith(`${j}-`)).sort()
  let gekozenJaar = jaar
  let lijst = kies(jaar)
  if (!lijst.length) { gekozenJaar = jaar - 1; lijst = kies(jaar - 1) }
  // Een maand binnen het bereik zonder enige transactie telt als 0 mee.
  const maanden = lijst.length ? monthRange(lijst[0], lijst[lijst.length - 1]) : []
  const inBereik = new Set(maanden)
  const totaal = sumSpending((txs ?? []).filter(t => inBereik.has(String(t.date).slice(0, 7))), catMap, transferKey)
  const perCat = new Map()
  for (const [key, total] of totaal) perCat.set(key, { total, avg: maanden.length ? total / maanden.length : 0 })
  return { jaar: gekozenJaar, maanden: maanden.length, perCat }
}

/**
 * Gemiddelde over de afgesloten maanden van een jaarrij (12 waarden). Maanden
 * vóór de eerste maand met data (nog niet geïmporteerd) tellen niet mee.
 * @param rij              bedragen per maand
 * @param afgesloten       aantal afgesloten maanden (lopend jaar: huidige maand − 1)
 * @param maandTotalen     totalen per maand over alle categorieën
 */
export function gemiddeldeAfgesloten(rij, afgesloten, maandTotalen) {
  let start = 0
  while (start < afgesloten && !(maandTotalen?.[start])) start++
  const n = afgesloten - start
  if (n <= 0) return null
  const som = (rij ?? []).slice(start, afgesloten).reduce((s, v) => s + Math.max(0, v), 0)
  return som / n
}

/* ------------------------------------------------------------------ *
 * Records                                                              *
 * ------------------------------------------------------------------ */

/**
 * Records over alle transacties. Duurste en goedkoopste maand alleen over
 * afgesloten, volledige maanden: de lopende en een half geïmporteerde eerste
 * maand zouden anders bijna altijd "goedkoopst" zijn.
 */
export function berekenRecords(txs, catMap, transferKey, today) {
  const uitgaven = (txs ?? []).filter(t => isSpending(t, catMap, transferKey))
  const afschrijvingen = uitgaven.filter(t => txKind(t, catMap, transferKey) === 'expense')
  if (!afschrijvingen.length) return null

  const grootste = afschrijvingen.reduce((max, t) => (t.amount > max.amount ? t : max), afschrijvingen[0])

  const perDag = sumSpending(uitgaven, catMap, transferKey, t => t.date)
  let duursteDag = null
  let goedkoopsteDag = null
  for (const [date, amount] of perDag) {
    if (amount <= 0) continue
    if (!duursteDag || amount > duursteDag.amount) duursteDag = { date, amount }
    if (!goedkoopsteDag || amount < goedkoopsteDag.amount) goedkoopsteDag = { date, amount }
  }

  const afgesloten = completeMonths((txs ?? []).map(t => t.date), today)
  const perMaand = sumSpending(uitgaven, catMap, transferKey, t => t.date.slice(0, 7))
  let duursteMaand = null
  let goedkoopsteMaand = null
  for (const ym of afgesloten) {
    const amount = perMaand.get(ym) ?? 0
    if (!duursteMaand || amount > duursteMaand.amount) duursteMaand = { key: ym, amount }
    if (!goedkoopsteMaand || amount < goedkoopsteMaand.amount) goedkoopsteMaand = { key: ym, amount }
  }

  const aantalPerCat = new Map()
  for (const t of afschrijvingen) aantalPerCat.set(t.category, (aantalPerCat.get(t.category) ?? 0) + 1)
  const vaakst = [...aantalPerCat].sort((a, b) => b[1] - a[1])[0]
  const meest = [...sumSpending(uitgaven, catMap, transferKey)].sort((a, b) => b[1] - a[1])[0]

  return {
    grootste,
    duursteDag,
    goedkoopsteDag,
    duursteMaand,
    goedkoopsteMaand,
    vaakst: vaakst ? { key: vaakst[0], count: vaakst[1] } : null,
    meest: meest ? { key: meest[0], amount: meest[1] } : null,
    totaal: uitgaven.reduce((s, t) => s + spendingAmount(t, catMap, transferKey), 0),
    aantal: afschrijvingen.length,
  }
}

/* ------------------------------------------------------------------ *
 * Vergelijken met de vorige maand                                      *
 * ------------------------------------------------------------------ */

/**
 * Uitgaven per categorie in twee maanden. Met `totDag` tellen in beide
 * maanden alleen dag 1 t/m die dag (de lopende maand tegen dezelfde periode
 * van de vorige maand, niet tegen de hele vorige maand).
 * @returns { huidig: Map, vorig: Map }
 */
export function vergelijkMaanden(txs, catMap, transferKey, { huidig, vorig, totDag = null }) {
  const binnen = ym => t => String(t.date).startsWith(`${ym}-`) &&
    (totDag == null || Number(String(t.date).slice(8, 10)) <= totDag)
  return {
    huidig: sumSpending((txs ?? []).filter(binnen(huidig)), catMap, transferKey),
    vorig: sumSpending((txs ?? []).filter(binnen(vorig)), catMap, transferKey),
  }
}

/** 'YYYY-MM' van de maand vóór `ym`. */
export function vorigeMaand(ym) {
  const [j, m] = ym.split('-').map(Number)
  return m === 1 ? `${j - 1}-12` : `${j}-${pad(m - 1)}`
}

/* ------------------------------------------------------------------ *
 * Kleuren voor subcategorieën                                          *
 * ------------------------------------------------------------------ */

function hexNaarHsl(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex ?? '').trim())
  if (!m) return null
  const n = parseInt(m[1], 16)
  const r = ((n >> 16) & 255) / 255
  const g = ((n >> 8) & 255) / 255
  const b = (n & 255) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0)
  else if (max === g) h = (b - r) / d + 2
  else h = (r - g) / d + 4
  return { h: h * 60, s, l }
}

function hslNaarHex(h, s, l) {
  const k = n => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return `#${[f(0), f(8), f(4)].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`
}

/**
 * `count` geldige, onderscheidbare kleuren rond een basiskleur: de eerste is
 * de basiskleur zelf, de rest varieert in lichtheid (binnen 0,28–0,80) met een
 * kleine tint-verschuiving. Altijd '#rrggbb', ook bij tien of meer segmenten.
 */
export function subKleuren(basis, count) {
  const hsl = hexNaarHsl(basis) ?? { h: 0, s: 0, l: 0.55 }
  const eerste = hslNaarHex(hsl.h, hsl.s, hsl.l)
  return Array.from({ length: Math.max(0, count) }, (_, i) => {
    if (i === 0) return eerste
    const l = 0.28 + ((Math.min(Math.max(hsl.l, 0.28), 0.8) - 0.28 + i * 0.19) % 0.52)
    const h = (hsl.h + i * 17) % 360
    return hslNaarHex(h, Math.max(hsl.s, 0.35), l)
  })
}
