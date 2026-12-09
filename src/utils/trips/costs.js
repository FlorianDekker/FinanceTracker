/**
 * Wat kostte deze vakantie *jou*?
 *
 * Twee bronnen die elkaar overlappen: de bank (wat er van jouw rekening ging)
 * en Splitser (wie wat voorschoot en wie welk deel droeg). Een Splitser-regel
 * waar jíj de betaler bent, is meestal ook een bankregel — die zou anders
 * dubbel tellen.
 *
 * Elke banktransactie van een reis heeft een rol (`tx.tripRole`):
 *   'settlement'  verrekening met reisgenoten, in beide richtingen: jij maakt
 *                 je deel van het hotel over, of een reisgenoot betaalt jou
 *                 terug. Wat het jou kostte staat al in Splitser (myShare),
 *                 dus een verrekening hoort niet bij je eigen kosten — wel bij
 *                 de afstemming bank ↔ Splitser.
 *   'refund'      alleen bij een bijschrijving: een terugbetaling van een
 *                 winkel of hotel (statiegeld, een geannuleerde nacht). Die
 *                 verlaagt je eigen kosten.
 *   geen rol      een afschrijving is een eigen uitgave. Een bijschrijving
 *                 zonder rol geldt als verrekening: op een reis met Splitser
 *                 is geld dat binnenkomt bijna altijd een reisgenoot die
 *                 terugbetaalt, en zo rekende de app het ook vóór de rollen
 *                 bestonden — bestaande reizen houden dus hun bedrag.
 * Daarom:
 *
 *   splitserShare   Σ item.myShare
 *   bankNotCovered  Σ gewone trip-afschrijvingen die géén Splitser-regel dekt
 *   bankRefunds     Σ trip-bijschrijvingen met de rol 'refund'
 *   myCost          splitserShare + bankNotCovered − bankRefunds
 *   bankOut         Σ trip-afschrijvingen (ook verrekeningen)
 *   bankIn          Σ trip-bijschrijvingen (ook verrekeningen)
 *   bankNet         bankOut − bankIn
 *   reconcile       bankNet − myCost   (≈ 0 als alles verrekend is)
 *
 * Lopende declaraties (voorgeschoten werkkosten) mogen wél in een vakantie
 * zitten maar tellen nergens mee: `isOpenClaim` houdt ze buiten de sommen.
 * Zonder Splitser is `myCost` gewoon `bankNet`, verrekeningen inbegrepen: dan
 * is er geen andere bron voor "jouw deel", en is wat je overmaakte of
 * terugkreeg precies wat het verschil maakt.
 *
 * De verdeling per (sub)categorie kent twee waarheden naast elkaar: `mine`
 * (wat het jou kostte) en `bank` (wat er van je rekening ging). Sleutel is
 * `categorie|subcategorie`, want binnen een vakantie zit alles in dezelfde
 * categorie en doet alleen de sub ertoe.
 *
 * Puur: geen db, geen React.
 */

import { isOpenClaim } from '../claims'
import { tripDays } from './suggest'

export const round2 = n => Math.round((Number(n) || 0) * 100) / 100

const bedrag = tx => Number(tx?.amount) || 0

/** `tx.tripRole` voor een verrekening met reisgenoten (zie de uitleg bovenaan). */
export const TRIP_ROLE_SETTLEMENT = 'settlement'
/** `tx.tripRole` voor een terugbetaling van een winkel of hotel (alleen bijschrijvingen). */
export const TRIP_ROLE_REFUND = 'refund'

/** Is deze bijschrijving een terugbetaling die je eigen kosten verlaagt? */
export function isTripRefund(tx) {
  return tx?.type === 'credit' && tx?.tripRole === TRIP_ROLE_REFUND
}

/**
 * Is deze banktransactie een verrekening met reisgenoten? Een bijschrijving
 * zonder rol telt ook als verrekening (zie de uitleg bovenaan).
 */
export function isTripSettlement(tx) {
  if (tx?.tripRole === TRIP_ROLE_SETTLEMENT) return true
  return tx?.type === 'credit' && !isTripRefund(tx)
}

/** Telt deze banktransactie mee in de vakantiekosten? */
export function countsInTrip(tx) {
  return !!tx && !isOpenClaim(tx)
}

/**
 * De banktransacties achter een Splitser-regel. Een regel kan er meer hebben
 * (hotel in twee afschrijvingen betaald) en een banktransactie kan bij meer
 * regels horen (één keer gepind, in Splitser als diner en wijn gezet).
 * Leest ook het oude veld `matchedTxId` van vóór schema v8, zodat een oude
 * backup of een half gemigreerde rij gewoon werkt.
 */
export function matchedIdsOf(item) {
  if (Array.isArray(item?.matchedTxIds)) return item.matchedTxIds.filter(id => id != null)
  return item?.matchedTxId != null ? [item.matchedTxId] : []
}

/**
 * Banktransacties die je bij deze regel met de hand hebt losgehaald: die stelt
 * automatisch koppelen bij deze regel niet opnieuw voor.
 */
export function rejectedIdsOf(item) {
  return Array.isArray(item?.rejectedTxIds) ? item.rejectedTxIds.filter(id => id != null) : []
}

/**
 * Alles wat via koppelingen met deze regel samenhangt: de regel, zijn
 * banktransacties, de andere regels die aan die banktransacties hangen, hún
 * banktransacties, enzovoort. Alleen over zo'n groep is te zeggen of Splitser
 * en bank op elkaar aansluiten.
 *
 * @returns {{ items: Array, transactions: Array, itemSum: number, txSum: number, diff: number }}
 *          `diff` = bank − Splitser; ≈ 0 als de koppeling klopt.
 */
export function matchGroup(itemId, items, transactions) {
  const regels = (items ?? []).filter(Boolean)
  const perTx = new Map((transactions ?? []).filter(Boolean).map(tx => [tx.id, tx]))
  const groepItems = new Set()
  const groepTxs = new Set()
  const rij = [itemId]
  while (rij.length) {
    const id = rij.pop()
    if (groepItems.has(id)) continue
    const item = regels.find(i => i.id === id)
    if (!item) continue
    groepItems.add(id)
    for (const txId of matchedIdsOf(item)) {
      if (groepTxs.has(txId)) continue
      groepTxs.add(txId)
      for (const ander of regels) if (matchedIdsOf(ander).includes(txId)) rij.push(ander.id)
    }
  }
  const uitItems = regels.filter(i => groepItems.has(i.id))
  const uitTxs = [...groepTxs].map(id => perTx.get(id)).filter(Boolean)
  const itemSum = round2(uitItems.reduce((s, i) => s + (Number(i.amount) || 0), 0))
  const txSum = round2(uitTxs.reduce((s, tx) => s + bedrag(tx), 0))
  return { items: uitItems, transactions: uitTxs, itemSum, txSum, diff: round2(txSum - itemSum) }
}

/**
 * Welke banktransactie hoort bij welke Splitser-regel?
 *
 * Alleen regels die ík heb voorgeschoten kunnen een bankregel zijn. Match op
 * bedrag (± 1 cent) en datum (± 2 dagen); bij meerdere kandidaten wint de
 * dichtstbijzijnde datum, en bij een gelijke afstand een transactie die al aan
 * de vakantie `tripId` hangt. Een verrekening is nooit een kandidaat, en een
 * transactie in `item.rejectedTxIds` (met de hand losgehaald) bij die regel
 * ook niet. Elke banktransactie wordt hoogstens één keer gebruikt: automatisch
 * koppelen blijft één op één, samenvoegen doe je met de hand.
 *
 * @returns {Map<any, number>} itemId (of index) → transactie-id
 */
export function suggestMatches(items, transactions, myName, { dagen = 2, tripId = null } = {}) {
  const vrij = (transactions ?? []).filter(tx => tx && tx.type === 'debit' && countsInTrip(tx) && !isTripSettlement(tx))
  const gebruikt = new Set()
  const uit = new Map()
  const naam = String(myName ?? '').toLowerCase()
  const opReis = tx => tripId != null && tx.tripId === tripId

  ;(items ?? []).forEach((item, i) => {
    if (!item) return
    if (naam && String(item.payer ?? '').toLowerCase() !== naam) return
    const afgewezen = new Set(rejectedIdsOf(item))
    let beste = null
    let besteAfstand = Infinity
    for (const tx of vrij) {
      if (gebruikt.has(tx.id) || afgewezen.has(tx.id)) continue
      if (Math.abs(bedrag(tx) - (Number(item.amount) || 0)) > 0.01) continue
      const afstand = Math.abs(dagenTussen(item.date, tx.date))
      if (afstand > dagen || afstand > besteAfstand) continue
      // Gelijke afstand: alleen wisselen als deze al aan de reis hangt en de
      // huidige beste niet.
      if (afstand === besteAfstand && !(opReis(tx) && !opReis(beste))) continue
      beste = tx
      besteAfstand = afstand
    }
    if (beste) {
      gebruikt.add(beste.id)
      uit.set(item.id ?? i, beste.id)
    }
  })

  return uit
}

function dagenTussen(a, b) {
  const ms = Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)
  return Number.isNaN(ms) ? Infinity : Math.round(ms / 86400000)
}

function optellen(map, sleutel, waarde) {
  if (!sleutel) return
  map.set(sleutel, round2((map.get(sleutel) ?? 0) + waarde))
}

/**
 * Sleutel van de verdeling: categorie én subcategorie. Binnen een vakantie
 * staat vrijwel alles in dezelfde categorie (Vakantie); de sub maakt het
 * verschil tussen een vlucht en een terrasje.
 */
export const categoryKey = (category, subcategory) => `${category ?? ''}|${subcategory ?? ''}`

// Telt op in de kolom `mine` of `bank` van één rij van de verdeling.
function optellenRij(map, category, subcategory, kolom, waarde) {
  if (!category) return
  const sleutel = categoryKey(category, subcategory)
  const rij = map.get(sleutel) ?? { key: sleutel, category, subcategory: subcategory ?? '', mine: 0, bank: 0 }
  rij[kolom] = round2(rij[kolom] + waarde)
  map.set(sleutel, rij)
}

/**
 * Alle cijfers van één vakantie.
 *
 * @param {{ items?: Array, transactions?: Array, from?: string, to?: string }} invoer
 *        `items` zijn de Splitser-regels (tripItems), `transactions` de
 *        gekoppelde banktransacties.
 */
export function tripCosts({ items = [], transactions = [], from = null, to = null } = {}) {
  const regels = (items ?? []).filter(Boolean)
  const txs = (transactions ?? []).filter(Boolean)
  const meetellend = txs.filter(countsInTrip)

  const gedekt = new Set(regels.flatMap(matchedIdsOf))
  const splitserShare = round2(regels.reduce((s, i) => s + (Number(i.myShare) || 0), 0))

  const debits = meetellend.filter(tx => tx.type === 'debit')
  const credits = meetellend.filter(tx => tx.type === 'credit')
  const verrekeningen = meetellend.filter(isTripSettlement)
  const ongedekt = debits.filter(tx => !gedekt.has(tx.id) && !isTripSettlement(tx))
  const terug = credits.filter(isTripRefund)

  const bankOut = round2(debits.reduce((s, tx) => s + bedrag(tx), 0))
  const bankIn = round2(credits.reduce((s, tx) => s + bedrag(tx), 0))
  const bankNet = round2(bankOut - bankIn)
  const bankNotCovered = round2(ongedekt.reduce((s, tx) => s + bedrag(tx), 0))
  const bankRefunds = round2(terug.reduce((s, tx) => s + bedrag(tx), 0))

  const hasSplitser = regels.length > 0
  const myCost = hasSplitser ? round2(splitserShare + bankNotCovered - bankRefunds) : bankNet
  const reconcile = round2(bankNet - myCost)

  // Per (sub)categorie twee waarheden naast elkaar:
  //   mine  wat het jou kostte — Splitser-aandeel plus de niet-gedekte
  //         bankregels min de terugbetalingen; telt samen precies op tot
  //         `myCost`;
  //   bank  wat er van je rekening ging — álle afschrijvingen van de reis,
  //         ook die een Splitser-regel dekt (die schoot je immers voor).
  // Per dag houden we één bedrag aan: dat is `mine`.
  const perCategorieMap = new Map()
  const perDagMap = new Map()
  if (hasSplitser) {
    for (const i of regels) {
      optellenRij(perCategorieMap, i.category, i.subcategory, 'mine', Number(i.myShare) || 0)
      optellen(perDagMap, i.date, Number(i.myShare) || 0)
    }
  }
  for (const tx of (hasSplitser ? ongedekt : debits)) {
    optellenRij(perCategorieMap, tx.category, tx.subcategory, 'mine', bedrag(tx))
    optellen(perDagMap, tx.date, bedrag(tx))
  }
  for (const tx of (hasSplitser ? terug : credits)) {
    optellenRij(perCategorieMap, tx.category, tx.subcategory, 'mine', -bedrag(tx))
    optellen(perDagMap, tx.date, -bedrag(tx))
  }
  for (const tx of debits) {
    optellenRij(perCategorieMap, tx.category, tx.subcategory, 'bank', bedrag(tx))
  }

  const perCategory = [...perCategorieMap.values()]
    // `amount` is de oude naam van `mine` en blijft bestaan: de donut en de
    // kaartjes rekenen ermee.
    .map(r => ({ ...r, amount: r.mine }))
    .filter(r => Math.abs(r.mine) > 0.005 || Math.abs(r.bank) > 0.005)
    .sort((a, b) => b.mine - a.mine || b.bank - a.bank)
  const perDay = [...perDagMap.entries()]
    .map(([date, amount]) => ({ date, amount }))
    .sort((a, b) => a.date.localeCompare(b.date))

  const days = tripDays(from ?? perDay[0]?.date ?? null, to ?? perDay[perDay.length - 1]?.date ?? null)

  return {
    hasSplitser,
    splitserShare,
    bankNotCovered,
    bankRefunds,
    myCost,
    bankOut,
    bankIn,
    bankNet,
    reconcile,
    days,
    perDayCost: round2(myCost / days),
    perCategory,
    perDay,
    coveredTxIds: [...gedekt],
    uncoveredTxIds: ongedekt.map(tx => tx.id),
    // Bijschrijvingen die je eigen kosten verlagen (met Splitser); zonder
    // Splitser telt álles al via bankNet.
    refundTxIds: hasSplitser ? terug.map(tx => tx.id) : [],
    settlementTxIds: verrekeningen.map(tx => tx.id),
    openClaimCount: txs.length - meetellend.length,
  }
}
