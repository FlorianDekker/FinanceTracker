import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { addSub } from './useCategories'
import { clusterTrips, shiftDate, suggestTripTransactions, filterIgnored, ignoreEntriesFor } from '../utils/trips/suggest'
import { diffSplitserRows, round2, shareOf } from '../utils/trips/splitser'
import { TRIP_ROLE_REFUND, TRIP_ROLE_SETTLEMENT, matchedIdsOf, rejectedIdsOf, suggestMatches, tripCosts } from '../utils/trips/costs'
import { findTripCategory, guessTripSub, needsTripCategory, tripSubKey, TRIP_SUBS } from '../utils/trips/subcategory'
import { recordEvent } from '../utils/merchantLearning'

/**
 * Vakanties: de Dexie-kant. Alle rekenregels staan puur in `src/utils/trips/*`;
 * hier alleen queries en mutaties (zelfde opzet als `useClaims.js`).
 */

export const SPLITSER_NAME_SETTING = 'splitserName'
export const DEFAULT_SPLITSER_NAME = 'Florian'

// Voorstellen zoeken we niet door de hele historie: twee jaar terug is ruim.
const VOORSTEL_JAREN = 2

/* ------------------------------------------------------------------ *
 * Instelling: hoe heet ik in Splitser?                                 *
 * ------------------------------------------------------------------ */

export async function getSplitserName() {
  const row = await db.settings.get(SPLITSER_NAME_SETTING)
  const naam = String(row?.value ?? '').trim()
  return naam || DEFAULT_SPLITSER_NAME
}

export async function setSplitserName(naam) {
  const waarde = String(naam ?? '').trim()
  if (!waarde) return getSplitserName()
  await db.settings.put({ key: SPLITSER_NAME_SETTING, value: waarde })
  return waarde
}

export function useSplitserName() {
  return useLiveQuery(getSplitserName, [], DEFAULT_SPLITSER_NAME)
}

/* ------------------------------------------------------------------ *
 * Queries                                                              *
 * ------------------------------------------------------------------ */

const nieuwsteEerst = (a, b) => String(b.from ?? '').localeCompare(String(a.from ?? ''))

export function useTrips() {
  return useLiveQuery(async () => (await db.trips.toArray()).sort(nieuwsteEerst), [])
}

export function useTrip(tripId) {
  return useLiveQuery(() => (tripId == null ? null : db.trips.get(tripId)), [tripId])
}

export function useTripItems(tripId) {
  return useLiveQuery(
    () => (tripId == null ? [] : db.tripItems.where('tripId').equals(tripId).sortBy('date')),
    [tripId],
  )
}

export function useTripTransactions(tripId) {
  return useLiveQuery(
    () => (tripId == null ? [] : db.transactions.where('tripId').equals(tripId).sortBy('date')),
    [tripId],
  )
}

/** Alle transacties die aan een vakantie hangen (voor de kaartjes-overzicht). */
export function useAllTripTransactions() {
  return useLiveQuery(() => db.transactions.where('tripId').above(0).toArray(), [])
}

export function useAllTripItems() {
  return useLiveQuery(() => db.tripItems.toArray(), [])
}

/**
 * De kaartjes op de vakantiepagina: per vakantie de kosten, in één keer
 * uitgerekend uit drie queries in plaats van drie per reis.
 */
export function useTripsOverview() {
  const trips = useTrips()
  const txs = useAllTripTransactions()
  const items = useAllTripItems()
  if (!trips || !txs || !items) return null
  return trips.map(trip => ({
    trip,
    costs: tripCosts({
      items: items.filter(i => i.tripId === trip.id),
      transactions: txs.filter(t => t.tripId === trip.id),
      from: trip.from,
      to: trip.to,
    }),
  }))
}

/* ------------------------------------------------------------------ *
 * Negeerlijst: betalingen en partijen die nooit een vakantie zijn      *
 * (bijv. een incasso van een bedrijf dat in het buitenland zit).       *
 * ------------------------------------------------------------------ */

export const TRIP_IGNORE_SETTING = 'tripIgnored'
const LEGE_NEGEERLIJST = { txIds: [], notes: [] }

export async function getTripIgnore() {
  const row = await db.settings.get(TRIP_IGNORE_SETTING)
  const v = row?.value
  return {
    txIds: Array.isArray(v?.txIds) ? v.txIds : [],
    notes: Array.isArray(v?.notes) ? v.notes : [],
  }
}

export function useTripIgnore() {
  return useLiveQuery(getTripIgnore, [], LEGE_NEGEERLIJST)
}

/** "Geen vakantie": deze betalingen én deze partijen niet meer voorstellen. */
export async function ignoreTripCluster(cluster) {
  const huidig = await getTripIgnore()
  const extra = ignoreEntriesFor(cluster)
  await db.settings.put({
    key: TRIP_IGNORE_SETTING,
    value: {
      txIds: [...new Set([...huidig.txIds, ...extra.txIds])],
      notes: [...new Set([...huidig.notes, ...extra.notes])],
    },
  })
  return extra
}

export async function clearTripIgnore() {
  await db.settings.put({ key: TRIP_IGNORE_SETTING, value: { txIds: [], notes: [] } })
}

/** Reisvoorstellen uit losse buitenlandse betalingen zonder vakantie. */
export function useTripSuggestions({ gapDays = 3 } = {}) {
  return useLiveQuery(async () => {
    const vanaf = shiftDate(new Date().toISOString().slice(0, 10), -365 * VOORSTEL_JAREN)
    const txs = await db.transactions.where('date').above(vanaf).toArray()
    return clusterTrips(filterIgnored(txs, await getTripIgnore()), { gapDays })
  }, [gapDays])
}

/**
 * De transacties waaruit je kiest bij aanmaken/bewerken: van − 1 dag t/m
 * tot + 1 dag, met de kandidaten al voorgevinkt.
 *
 * @param opties { vakantieKeys, isIncomeKey } — zie suggestTripTransactions
 */
export function useTripCandidates({ from, to, tripId = null, vakantieKeys, isIncomeKey }) {
  const keys = (vakantieKeys ?? []).join(',')
  return useLiveQuery(async () => {
    if (!from || !to) return { suggested: [], others: [], countries: [] }
    const txs = await db.transactions
      .where('date')
      .between(shiftDate(from, -1), shiftDate(to, 1), true, true)
      .sortBy('date')
    return suggestTripTransactions(txs, { vakantieKeys, isIncomeKey, tripId })
    // `keys` staat in de lijst in plaats van `vakantieKeys`/`isIncomeKey`: die
    // zijn bij elke render een nieuwe waarde, de sleutels zijn de echte invoer.
  }, [from, to, tripId, keys])
}

/* ------------------------------------------------------------------ *
 * Mutaties                                                             *
 * ------------------------------------------------------------------ */

function schoonTrip(input = {}) {
  return {
    name: String(input.name ?? '').trim() || 'Vakantie',
    from: input.from ?? null,
    to: input.to ?? input.from ?? null,
    countries: (Array.isArray(input.countries) ? input.countries : []).filter(Boolean),
    note: String(input.note ?? ''),
    icon: String(input.icon ?? '').trim(),   // leeg = vlag(gen) van de landen
  }
}

/**
 * Maakt een vakantie en koppelt er meteen transacties aan.
 * @returns {Promise<number>} het nieuwe trip-id
 */
export async function createTrip(input = {}) {
  const rij = { ...schoonTrip(input), createdAt: Date.now(), splitser: null }
  let id
  await db.transaction('rw', db.trips, db.transactions, db.tripItems, async () => {
    id = await db.trips.add(rij)
    await koppel(id, input.transactionIds ?? [])
  })
  return id
}

export async function updateTrip(tripId, patch = {}) {
  const bestaand = await db.trips.get(tripId)
  if (!bestaand) throw new Error('Deze vakantie bestaat niet meer.')
  const volgende = { ...bestaand, ...schoonTrip({ ...bestaand, ...patch }) }
  await db.transaction('rw', db.trips, db.transactions, db.tripItems, async () => {
    await db.trips.put({ ...volgende, id: tripId })
    if (Array.isArray(patch.transactionIds)) await koppel(tripId, patch.transactionIds)
  })
}

/** Vakantie weg; de transacties blijven bestaan en verliezen alleen hun tripId. */
export async function deleteTrip(tripId) {
  await db.transaction('rw', db.trips, db.transactions, db.tripItems, async () => {
    await koppel(tripId, [])
    await db.tripItems.where('tripId').equals(tripId).delete()
    await db.trips.delete(tripId)
  })
}

/** Zet precies deze transacties op de vakantie; de rest laat hem los. */
export async function setTripTransactions(tripId, ids) {
  await db.transaction('rw', db.transactions, db.tripItems, () => koppel(tripId, ids))
  // Nieuwe bankregels kunnen Splitser-regels dekken die nog los stonden.
  await autoMatchTripItems(tripId)
}

// Binnen een lopende Dexie-transactie (met `transactions` en `tripItems`):
// verschil bepalen en alleen dat schrijven. Wat de vakantie verlaat, verdwijnt
// ook uit de koppelingen van zijn Splitser-regels; wat uit een andere vakantie
// hierheen verhuist, verdwijnt uit de regels van die andere vakantie.
async function koppel(tripId, ids) {
  const gewenst = new Set((ids ?? []).filter(id => id != null))
  const huidig = await db.transactions.where('tripId').equals(tripId).toArray()
  const losmaken = huidig.filter(tx => !gewenst.has(tx.id)).map(tx => tx.id)
  const bestaand = new Set(huidig.map(tx => tx.id))
  const vastmaken = [...gewenst].filter(id => !bestaand.has(id))
  if (losmaken.length) {
    await db.transactions.where('id').anyOf(losmaken).modify({ tripId: null, tripRole: null })
    await forgetTripItemLinks(losmaken)
  }
  if (vastmaken.length) {
    await db.transactions.where('id').anyOf(vastmaken).modify({ tripId, tripRole: null })
    await forgetTripItemLinks(vastmaken, { exceptTripId: tripId })
  }
}

/* ------------------------------------------------------------------ *
 * Verwijzingen vanuit Splitser-regels naar banktransacties             *
 * ------------------------------------------------------------------ */

/**
 * Haalt deze transactie-id's uit `matchedTxIds` van alle Splitser-regels
 * (behalve die van `exceptTripId`): de transactie is verwijderd of hoort niet
 * meer bij die vakantie. Binnen een lopende Dexie-transactie met `tripItems`.
 *
 * @returns {Promise<Map<number, number[]>>} txId -> de regels waar hij aan hing
 *          (voor een undo via `restoreTripItemLinks`)
 */
export async function forgetTripItemLinks(txIds, { exceptTripId = null } = {}) {
  const weg = new Set((txIds ?? []).filter(id => id != null))
  const uit = new Map()
  if (!weg.size) return uit
  const regels = await db.tripItems
    .filter(i => i.tripId !== exceptTripId && matchedIdsOf(i).some(id => weg.has(id)))
    .toArray()
  for (const regel of regels) {
    const ids = matchedIdsOf(regel)
    for (const id of ids) {
      if (!weg.has(id)) continue
      if (!uit.has(id)) uit.set(id, [])
      uit.get(id).push(regel.id)
    }
    await db.tripItems.update(regel.id, { matchedTxIds: ids.filter(id => !weg.has(id)) })
  }
  return uit
}

/**
 * Zet koppelingen terug die `forgetTripItemLinks` weghaalde (undo van een
 * verwijdering). Regels die inmiddels weg zijn slaan we over.
 * @param links [{ txId, itemIds }]
 */
export async function restoreTripItemLinks(links) {
  for (const { txId, itemIds } of links ?? []) {
    if (txId == null) continue
    for (const itemId of itemIds ?? []) {
      const regel = await db.tripItems.get(itemId)
      if (!regel) continue
      const ids = matchedIdsOf(regel)
      if (!ids.includes(txId)) await db.tripItems.update(itemId, { matchedTxIds: [...ids, txId] })
    }
  }
}

/**
 * De rol van een banktransactie binnen zijn vakantie: `'settlement'`
 * (verrekening met reisgenoten: buiten je eigen kosten, wel in de afstemming),
 * `'refund'` (terugbetaling van een winkel: verlaagt je kosten) of `null`
 * (geen rol: een afschrijving is een eigen uitgave, een bijschrijving geldt
 * als verrekening). Zie `tripCosts`.
 */
export async function setTripTxRole(txId, role) {
  const geldig = role === TRIP_ROLE_SETTLEMENT || role === TRIP_ROLE_REFUND ? role : null
  await db.transactions.update(txId, { tripRole: geldig })
}

/* ------------------------------------------------------------------ *
 * Splitser                                                             *
 * ------------------------------------------------------------------ */

/**
 * Zet een ingelezen settlement in de database.
 *
 * Bestaande regels (zelfde datum + omschrijving + bedrag, of anders een uniek
 * paar op datum + bedrag) blijven staan met hun categorie en hun koppeling aan
 * de bank; omschrijving, betaler, deelnemers en aandeel lopen mee met de PDF.
 * Nieuwe komen erbij; regels die niet meer in de PDF staan verdwijnen — maar
 * alleen met `confirmRemoval: true`. Zonder die bevestiging gooit de functie
 * een fout en schrijft hij niets: de aanroeper toont eerst de diff
 * (`diffSplitserRows`) en vraagt het.
 *
 * @param tripId
 * @param rows        regels uit `parseSplitserPdf`
 * @param myName      mijn naam in Splitser
 * @param fileName    voor het importlogboek op de vakantie
 * @param categorize  async (row) => { category, subcategory } — de aanroeper
 *                    hangt hier `categorizeWithLearning` in.
 * @param confirmRemoval  true als de gebruiker heeft bevestigd dat regels
 *                    mogen verdwijnen
 * @returns {Promise<{added:number, kept:number, removed:number}>}
 */
export async function importSplitserRows(tripId, { rows = [], myName, fileName = '', categorize, confirmRemoval = false } = {}) {
  const trip = await db.trips.get(tripId)
  if (!trip) throw new Error('Deze vakantie bestaat niet meer.')

  const bestaand = await db.tripItems.where('tripId').equals(tripId).toArray()
  const { toAdd, kept, toRemove } = diffSplitserRows(bestaand, rows)
  if (toRemove.length && !confirmRemoval) {
    const err = new Error(`${toRemove.length} ${toRemove.length === 1 ? 'regel verdwijnt' : 'regels verdwijnen'} bij deze import. Bevestig dat eerst.`)
    err.code = 'SPLITSER_REMOVAL_UNCONFIRMED'
    err.removed = toRemove.length
    throw err
  }

  // Buiten de db-transactie: categoriseren leest zijn eigen tabellen.
  const nieuw = []
  for (const row of toAdd) {
    const gekozen = categorize ? await categorize(row) : {}
    nieuw.push({
      tripId,
      date: row.date,
      description: row.description,
      amount: round2(row.amount),
      payer: row.payer,
      participants: row.participants,
      myShare: shareOf(row, myName),
      category: gekozen.category ?? '',
      subcategory: gekozen.subcategory ?? '',
      matchedTxIds: [],
      source: 'splitser',
    })
  }

  await db.transaction('rw', db.trips, db.tripItems, async () => {
    if (toRemove.length) await db.tripItems.bulkDelete(toRemove)
    if (nieuw.length) await db.tripItems.bulkAdd(nieuw)
    // Wat Splitser zegt loopt mee (ook mijn naam kan gewijzigd zijn); de
    // categorie en de koppeling met de bank blijven van de bestaande regel.
    for (const { id, row } of kept) {
      await db.tripItems.update(id, {
        description: row.description,
        payer: row.payer,
        participants: row.participants,
        myShare: shareOf(row, myName),
      })
    }
    const eerder = Array.isArray(trip.splitser?.imported) ? trip.splitser.imported : []
    await db.trips.update(tripId, {
      splitser: {
        imported: [...eerder, { fileName, at: Date.now(), rows: rows.length }],
        myName,
      },
    })
  })

  await autoMatchTripItems(tripId, myName)
  return { added: nieuw.length, kept: kept.length, removed: toRemove.length }
}

/**
 * Banktransacties die bij deze vakantie kúnnen horen: al gekoppeld, óf in de
 * periode ± `marge` dagen (ruim, want een bank boekt soms dagen later). Splitser weet wat jij
 * pinde; daarmee vinden we je betalingen ook als je ze nog niet zelf had
 * gekoppeld.
 */
export async function tripCandidateTransactions(trip, { marge = 14 } = {}) {
  if (!trip) return []
  const gekoppeld = await db.transactions.where('tripId').equals(trip.id).toArray()
  if (!trip.from || !trip.to) return gekoppeld
  // Alle afschrijvingen in de periode die niet al aan déze vakantie hangen:
  // los, of per ongeluk in een andere vakantie (dan gemarkeerd, en bij kiezen
  // verhuist hij).
  const rest = await db.transactions
    .where('date').between(shiftDate(trip.from, -marge), shiftDate(trip.to, marge), true, true)
    .filter(tx => tx.tripId !== trip.id && tx.type === 'debit')
    .toArray()
  return [...gekoppeld, ...rest]
}

export function useTripCandidateTransactions(trip) {
  const key = trip ? `${trip.id}|${trip.from}|${trip.to}` : ''
  return useLiveQuery(() => tripCandidateTransactions(trip), [key], null)
}

/**
 * Koppelt Splitser-regels die ík voorschoot aan hun banktransactie: zelfde
 * bedrag, datum dichtbij. Alleen banktransacties die al aan déze vakantie
 * hangen: een losse betaling met toevallig hetzelfde bedrag trekken we niet
 * stilletjes de reis in (dat doe je met de hand in het regel-detail).
 * Bestaande (handmatige) koppelingen blijven met rust, een regel die bewust
 * "contant" is ook, en een bankregel die je bij een regel hebt losgehaald
 * (`rejectedTxIds`) komt bij die regel niet automatisch terug.
 * @returns {Promise<number>} aantal nieuwe koppelingen
 */
export async function autoMatchTripItems(tripId, myName) {
  const trip = await db.trips.get(tripId)
  if (!trip) return 0
  const naam = myName ?? trip.splitser?.myName ?? (await getSplitserName())
  const items = await db.tripItems.where('tripId').equals(tripId).toArray()
  const open = items.filter(i => matchedIdsOf(i).length === 0 && !i.noBank)
  if (!open.length) return 0

  const bezet = new Set(items.flatMap(matchedIdsOf))
  // Een verrekening met een reisgenoot is nooit de betaling van een regel.
  const vrij = (await db.transactions.where('tripId').equals(tripId).toArray())
    .filter(tx => !bezet.has(tx.id) && tx.tripRole !== TRIP_ROLE_SETTLEMENT)

  // Banken boeken soms dagen later; een exact bedrag binnen 10 dagen is
  // vrijwel zeker dezelfde betaling.
  const matches = suggestMatches(open, vrij, naam, { dagen: 10, tripId })
  if (!matches.size) return 0
  await db.transaction('rw', db.tripItems, async () => {
    for (const [itemId, txId] of matches) await db.tripItems.update(itemId, { matchedTxIds: [txId] })
  })
  return matches.size
}

export async function updateTripItem(itemId, patch = {}) {
  await db.tripItems.update(itemId, patch)
}

/**
 * "Welke banktransacties horen hierbij?": zet één banktransactie aan of uit
 * bij deze regel. Een regel mag er meer hebben (hotel in twee keer betaald) en
 * een banktransactie mag bij meer regels horen (één keer gepind, in Splitser
 * als diner en wijn gezet); of het dan klopt, laat `matchGroup` zien.
 */
export async function toggleTripItemMatch(itemId, txId) {
  const item = await db.tripItems.get(itemId)
  if (!item || txId == null) return
  const huidig = matchedIdsOf(item)
  const afgewezen = rejectedIdsOf(item)
  await db.transaction('rw', db.tripItems, db.transactions, async () => {
    if (huidig.includes(txId)) {
      // Handmatig losgehaald: onthouden, zodat automatisch koppelen hem bij de
      // volgende opening niet terugzet.
      await db.tripItems.update(itemId, {
        matchedTxIds: huidig.filter(id => id !== txId),
        rejectedTxIds: [...new Set([...afgewezen, txId])],
      })
      return
    }
    // Een bankregel die los stond (of in een andere vakantie) hoort vanaf nu
    // bij deze; de regels van die andere vakantie laten hem los.
    const tx = await db.transactions.get(txId)
    if (tx && tx.tripId !== item.tripId) {
      await db.transactions.update(txId, { tripId: item.tripId })
      if (tx.tripId != null) await forgetTripItemLinks([txId], { exceptTripId: item.tripId })
    }
    // Een echte koppeling maakt een eerdere "contant"-markering ongedaan.
    await db.tripItems.update(itemId, {
      matchedTxIds: [...huidig, txId],
      rejectedTxIds: afgewezen.filter(id => id !== txId),
      noBank: false,
    })
  })
}

/**
 * "Nog niet gekoppeld": alle banktransacties van deze regel los — en die
 * komen bij deze regel ook niet automatisch terug.
 */
export async function clearTripItemMatches(itemId) {
  const item = await db.tripItems.get(itemId)
  if (!item) return
  await db.tripItems.update(itemId, {
    matchedTxIds: [],
    rejectedTxIds: [...new Set([...rejectedIdsOf(item), ...matchedIdsOf(item)])],
  })
}

/**
 * "Contant / niet via deze rekening": deze regel hoort géén bankregel te
 * krijgen. Zo blijft de controle "alles wat ik betaalde is gekoppeld" schoon.
 */
export async function setTripItemNoBank(itemId, value) {
  await db.tripItems.update(itemId, value ? { noBank: true, matchedTxIds: [] } : { noBank: false })
}

/* ------------------------------------------------------------------ *
 * Subcategorieën van Vakantie                                          *
 * ------------------------------------------------------------------ */

/**
 * Zorgt dat de categorie Vakantie de vaste subs heeft (Vlucht, Vervoer, …).
 *
 * Eén keer per installatie genoeg: een Vakantie-categorie die al subs heeft
 * laten we met rust — die heeft de gebruiker zelf ingericht. `addSub` maakt de
 * sleutel uit het label, dus in een bestaande database kan 'Boodschappen'
 * `boodschappen` heten in plaats van `boodschappen_vakantie`; `tripSubKey`
 * vertaalt daartussen.
 *
 * @returns {Promise<{ok: boolean, key: string|null, added: number}>}
 *          `ok: false` = er is helemaal geen categorie Vakantie.
 */
export async function ensureTripSubcategories() {
  const cat = findTripCategory(await db.categories.toArray())
  if (!cat) return { ok: false, key: null, added: 0 }
  if (Array.isArray(cat.subs) && cat.subs.length) return { ok: true, key: cat.key, added: 0 }
  for (const sub of TRIP_SUBS) await addSub(cat.key, sub.label)
  return { ok: true, key: cat.key, added: TRIP_SUBS.length }
}

// Module-variabele: de Vakanties-pagina vraagt dit bij elke render, maar de
// controle hoeft maar één keer per app-sessie te draaien.
let subsBelofte = null

export function ensureTripSubcategoriesOnce() {
  subsBelofte ??= ensureTripSubcategories()
  return subsBelofte
}

/**
 * Zet de gekoppelde uitgaven van een vakantie in één keer op Vakantie + sub.
 *
 * Alleen afschrijvingen die er nog niet in staan; bijschrijvingen
 * (verrekeningen) en lopende declaraties blijven zoals ze zijn. De sub komt
 * van de gematchte Splitser-regel als die er een heeft, anders geraden uit de
 * bankomschrijving. Elke wijziging gaat als correctie de merchant-learning in,
 * zodat dezelfde partij de volgende keer meteen goed staat.
 *
 * @returns {Promise<number>} aantal gewijzigde transacties
 */
export async function recategorizeTripTransactions(tripId) {
  const cat = findTripCategory(await db.categories.toArray())
  if (!cat) return 0

  const txs = await db.transactions.where('tripId').equals(tripId).toArray()
  const items = await db.tripItems.where('tripId').equals(tripId).toArray()
  // Hangt een banktransactie aan meer regels, dan wint de eerste met een sub.
  const perTx = new Map()
  for (const i of items) {
    for (const txId of matchedIdsOf(i)) {
      const al = perTx.get(txId)
      if (!al || (!al.subcategory && i.subcategory)) perTx.set(txId, i)
    }
  }

  const wijzigingen = txs
    .filter(tx => needsTripCategory(tx, cat.key))
    .map(tx => {
      const item = perTx.get(tx.id)
      // De Splitser-regel wint: daar heeft de gebruiker de sub al gezien.
      const sub = item && item.category === cat.key && item.subcategory
        ? item.subcategory
        : tripSubKey(cat, guessTripSub(tx.note))
      return { tx, sub }
    })
  if (!wijzigingen.length) return 0

  await db.transaction('rw', db.transactions, async () => {
    for (const { tx, sub } of wijzigingen) {
      await db.transactions.update(tx.id, { category: cat.key, subcategory: sub })
    }
  })
  for (const { tx, sub } of wijzigingen) {
    if (!tx.note) continue
    await recordEvent(tx.note, cat.key, sub, tx.amount, 'debit', null, { was: true, from: tx.category })
  }
  return wijzigingen.length
}
