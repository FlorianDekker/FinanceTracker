/**
 * Eén definitie van "wat is een uitgave, wat is inkomen, wat is een
 * overboeking" voor het dashboard, alle grafieken en de spaarberekening.
 * Los van Dexie en React zodat het testbaar is.
 *
 * Een transactie valt in precies één soort (`txKind`):
 *   null        telt nergens mee: lopende declaratie of declaratie-uitbetaling
 *               (`countsInTotals` uit claims.js)
 *   'transfer'  overboeking: de categorie met rol 'transfer', elke categorie
 *               van type 'transfer' (bijv. een eigen "Sparen") en de
 *               verlegenheidscategorie Voorschot. Geen uitgave, geen inkomen.
 *   'income'    bijschrijving in een inkomstencategorie
 *   'refund'    bijschrijving in een uitgavencategorie: retour, verkoop of een
 *               deeldeclaratie. Telt als *negatieve* uitgave in die categorie.
 *               (Een bijschrijving in een onbekende categorie telt niet mee.)
 *   'expense'   elke andere afschrijving
 *
 * Beleggen: de seed-categorie Investeren is type 'expense' (en blijft dat,
 * want bestaande databases hebben hem zo). Budgetten en grafieken behandelen
 * hem dus als uitgave, net als het dashboard. Alleen de spaarberekening
 * (cashflow.js) telt beleggen expliciet als gespaard geld, via `isInvestment`.
 * Wie beleggen nergens als uitgave wil zien, zet het type van de categorie op
 * Overboeking; dan is het overal een 'transfer'.
 */
import { countsInTotals, VOORSCHOT_KEY } from './claims'

/** Sleutel van de seed-categorie voor beleggingen (zie de uitleg hierboven). */
export const INVESTEREN_KEY = 'investeren'

/**
 * @param tx          transactie
 * @param catMap      { [key]: { type, role } } uit useCategories
 * @param transferKey sleutel van de categorie met rol 'transfer' (optioneel;
 *                    wordt anders uit catMap afgeleid)
 */
export function txKind(tx, catMap = {}, transferKey = null) {
  if (!tx || !countsInTotals(tx)) return null
  const cat = catMap?.[tx.category]
  if (transferKey && tx.category === transferKey) return 'transfer'
  if (cat?.role === 'transfer' || cat?.type === 'transfer') return 'transfer'
  if (tx.category === VOORSCHOT_KEY) return 'transfer'
  if (tx.type === 'credit') {
    if (cat?.type === 'income') return 'income'
    if (cat?.type === 'expense') return 'refund'
    return null   // categorie onbekend: geen inkomen en geen retour
  }
  if (tx.type === 'debit') return 'expense'
  return null
}

/** Telt deze transactie mee in de uitgaven (afschrijving of retour)? */
export function isSpending(tx, catMap, transferKey) {
  const kind = txKind(tx, catMap, transferKey)
  return kind === 'expense' || kind === 'refund'
}

/**
 * Bijdrage aan de uitgaven: afschrijving positief, retour negatief, al het
 * andere 0. Optelbaar per dag, maand of categorie.
 */
export function spendingAmount(tx, catMap, transferKey) {
  const kind = txKind(tx, catMap, transferKey)
  const bedrag = Number(tx?.amount) || 0
  if (kind === 'expense') return bedrag
  if (kind === 'refund') return -bedrag
  return 0
}

/** Een belegging in de seed-categorie Investeren (zie de uitleg bovenaan). */
export function isInvestment(tx, catMap, transferKey) {
  return tx?.category === INVESTEREN_KEY && isSpending(tx, catMap, transferKey)
}

/**
 * Netto uitgaven per sleutel. `keyOf` bepaalt de emmer (standaard de
 * categorie); transacties die geen uitgave zijn vallen weg.
 * @returns Map sleutel -> bedrag (kan negatief zijn bij alleen retouren)
 */
export function sumSpending(txs, catMap, transferKey, keyOf = tx => tx.category) {
  const uit = new Map()
  for (const tx of txs ?? []) {
    if (!isSpending(tx, catMap, transferKey)) continue
    const key = keyOf(tx)
    uit.set(key, (uit.get(key) ?? 0) + spendingAmount(tx, catMap, transferKey))
  }
  return uit
}

/* ------------------------------------------------------------------ *
 * Afgesloten maanden                                                   *
 * ------------------------------------------------------------------ */

const pad = n => String(n).padStart(2, '0')

/** 'YYYY-MM' van een Date (lokale tijd). */
export function ymOf(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`
}

/**
 * Een eerste maand telt pas als volledig als de oudste transactie in de
 * eerste dagen valt; anders is hij half geïmporteerd.
 */
export const EERSTE_MAAND_MAX_DAG = 7

/**
 * Welke maanden zijn afgesloten en volledig? De lopende maand (en alles
 * daarna) niet, en de oudste maand met data alleen als die vroeg in de maand
 * begint (zie EERSTE_MAAND_MAX_DAG). Gemiddelden en records rekenen alleen
 * met deze maanden.
 *
 * @param dates  transactiedatums 'YYYY-MM-DD' (alle, ongesorteerd)
 * @param today  'YYYY-MM-DD'
 * @returns Set van 'YYYY-MM'
 */
export function completeMonths(dates, today) {
  const huidig = String(today).slice(0, 7)
  let oudste = null
  const maanden = new Set()
  for (const d of dates ?? []) {
    const s = String(d ?? '')
    if (!/^\d{4}-\d{2}-\d{2}/.test(s)) continue
    if (oudste === null || s < oudste) oudste = s
    const ym = s.slice(0, 7)
    if (ym < huidig) maanden.add(ym)
  }
  if (oudste && Number(oudste.slice(8, 10)) > EERSTE_MAAND_MAX_DAG) maanden.delete(oudste.slice(0, 7))
  return maanden
}

/**
 * Alle maanden tussen de eerste en laatste afgesloten maand, ook die zonder
 * transacties (die tellen in een gemiddelde als 0 mee). Oplopend.
 */
export function monthRange(van, tot) {
  if (!van || !tot || van > tot) return []
  const uit = []
  let [j, m] = van.split('-').map(Number)
  const [tj, tm] = tot.split('-').map(Number)
  while (j < tj || (j === tj && m <= tm)) {
    uit.push(`${j}-${pad(m)}`)
    m += 1
    if (m > 12) { m = 1; j += 1 }
  }
  return uit
}
