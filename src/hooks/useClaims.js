import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { recordEvent } from '../utils/merchantLearning'
import { deleteTransaction } from './useTransactions'
import {
  CLAIM_STATUSES,
  DEFAULT_CLAIM_EXPIRY_MONTHS,
  batchExpectedTotal,
  claimStatusOf,
  defaultBatchName,
  isClaim,
  isPartialClaim,
  isPayout,
  isSyntheticPartialClaim,
  outstandingClaims,
  round2,
  sumAmount,
  VOORSCHOT_KEY,
} from '../utils/claims'

export { VOORSCHOT_KEY }

export const CLAIM_EXPIRY_SETTING = 'claimExpiryMonths'

/* ------------------------------------------------------------------ *
 * Instelling: hoe lang mag je een werkkost nog declareren?             *
 * Altijd via deze helpers lezen/schrijven, nooit rechtstreeks.         *
 * ------------------------------------------------------------------ */

export async function getClaimExpiryMonths() {
  const row = await db.settings.get(CLAIM_EXPIRY_SETTING)
  const value = Number(row?.value)
  return Number.isFinite(value) && value > 0 ? Math.round(value) : DEFAULT_CLAIM_EXPIRY_MONTHS
}

export async function setClaimExpiryMonths(months) {
  const value = Math.max(1, Math.min(60, Math.round(Number(months) || DEFAULT_CLAIM_EXPIRY_MONTHS)))
  await db.settings.put({ key: CLAIM_EXPIRY_SETTING, value })
  return value
}

export function useClaimExpiryMonths() {
  return useLiveQuery(getClaimExpiryMonths, [], DEFAULT_CLAIM_EXPIRY_MONTHS)
}

/* ------------------------------------------------------------------ *
 * Declaraties zelf                                                     *
 * ------------------------------------------------------------------ */

/** Alle declaraties met een van de gegeven statussen (index op claimStatus). */
export function useClaimsByStatus(statuses) {
  const key = statuses.join(',')
  return useLiveQuery(
    () => db.transactions.where('claimStatus').anyOf(statuses).sortBy('date'),
    [key],
  )
}

/** Wat staat er nog uit bij werk: open + ingediend. */
export function useOutstandingClaims() {
  const txs = useClaimsByStatus(['open', 'submitted'])
  return { ...outstandingClaims(txs), transactions: txs ?? null, loading: txs === undefined }
}

/** Markeert of ontmarkeert een bestaande transactie als declaratie. */
export async function setClaimStatus(id, status) {
  if (status != null) return db.transactions.update(id, { claimStatus: status })
  // Geen declaratie meer: dan ook uit zijn batch, en het batchtotaal bijwerken.
  return unmarkClaim(id)
}

/** Alles wat met declaraties te maken heeft (inclusief de uitbetalingen). */
export function useAllClaims() {
  return useLiveQuery(
    () => db.transactions.where('claimStatus').anyOf(CLAIM_STATUSES).sortBy('date'),
    [],
    null,
  )
}

/* ------------------------------------------------------------------ *
 * Batches                                                              *
 * ------------------------------------------------------------------ */

export function useClaimBatches() {
  return useLiveQuery(() => db.claimBatches.toArray(), [], null)
}

/** De batches waar nog een betaling voor kan binnenkomen. */
export function useSubmittedBatches() {
  return useLiveQuery(() => db.claimBatches.where('status').equals('submitted').toArray(), [], null)
}

// Er is geen index op claimBatchId (dat zou een schemawissel kosten voor een
// handvol rijen); filteren op de claimStatus-index is ruim snel genoeg.
export function batchItemsQuery(batchId) {
  return db.transactions
    .where('claimStatus').anyOf(['submitted', 'paid', 'rejected'])
    .filter(tx => tx.claimBatchId === batchId)
    .sortBy('date')
}

export function useBatchItems(batchId) {
  return useLiveQuery(() => (batchId == null ? [] : batchItemsQuery(batchId)), [batchId], null)
}

/** De bijschrijving die aan deze batch gekoppeld is (indien al gekoppeld). */
export function usePayoutForBatch(batchId) {
  return useLiveQuery(
    () => (batchId == null
      ? null
      : db.transactions.where('claimStatus').equals('payout')
          .filter(tx => tx.claimBatchId === batchId).first().then(tx => tx ?? null)),
    [batchId],
    undefined,
  )
}

/**
 * Wijzigt de categorie van een lopende declaratie. Het bedrag van een batch
 * verandert hier niet van, dus dit mag ook bij een ingediend item.
 * De correctie gaat naar de merchant-learning, net als in het transactieformulier.
 */
export async function changeClaimCategory(tx, category, subcategory = '') {
  if (!tx?.id || !category) return
  await db.transactions.update(tx.id, { category, subcategory: subcategory ?? '' })
  const gewijzigd = tx.category !== category || (tx.subcategory ?? '') !== (subcategory ?? '')
  // Een deeldeclaratie is een synthetische rij ("OV werk september 2026"),
  // geen herkenbare merchant — die notitie hoort niet in de learning.
  if (tx.note && !isPartialClaim(tx)) {
    recordEvent(tx.note, category, subcategory ?? '', tx.amount, tx.type, null,
      gewijzigd ? { was: true, from: tx.category } : null)
  }
}

/**
 * Zet `expectedTotal` van deze batches gelijk aan wat er nu in zit (zie
 * `batchExpectedTotal`). Alleen ingediende batches: bij een afgehandelde is
 * het totaal historie, en heropenen rekent hem opnieuw uit. Mag binnen een
 * lopende Dexie-transactie, mits `transactions` en `claimBatches` in de scope
 * zitten.
 */
export async function refreshBatchTotals(batchIds) {
  const ids = [...new Set((batchIds ?? []).filter(id => id != null))]
  for (const id of ids) {
    const batch = await db.claimBatches.get(id)
    if (!batch || batch.status !== 'submitted') continue
    const total = batchExpectedTotal(await batchItemsQuery(id))
    if (batch.expectedTotal !== total) await db.claimBatches.update(id, { expectedTotal: total })
  }
}

/** Haalt de declaratiemarkering van een transactie weg (en hem uit zijn batch). */
export async function unmarkClaim(id) {
  return db.transaction('rw', db.transactions, db.claimBatches, async () => {
    const tx = await db.transactions.get(id)
    if (!tx) return 0
    await db.transactions.update(id, { claimStatus: null, claimBatchId: null })
    await refreshBatchTotals([tx.claimBatchId])
    return 1
  })
}

/**
 * "Toch geen declaratie", ongeacht de fase: de markering gaat eraf en het item
 * verlaat zijn batch (een ingediende batch rekent zijn totaal opnieuw uit; een
 * afgehandelde houdt wat je destijds indiende).
 *
 * Een synthetische deeldeclaratie (uit "Bedrag uit categorie declareren")
 * heeft zonder markering geen bestaansrecht: die zou als losse bijschrijving
 * de categorie blijven verlagen, dus die verdwijnt — via `deleteTransaction`,
 * zodat een gekoppelde bon loskomt en de aanroeper de rij met een undo kan
 * terugzetten. Een echte bankregel die als deeldeclaratie gemarkeerd was
 * (zie `isSyntheticPartialClaim`) blijft staan en verliest alleen de markering.
 *
 * @returns { deleted: tx | null } — de verwijderde rij (voor de undo-toast)
 */
export async function discardClaim(tx) {
  if (!tx?.id) return { deleted: null }
  if (isSyntheticPartialClaim(tx)) return { deleted: await deleteTransaction(tx.id) }
  await unmarkClaim(tx.id)
  return { deleted: null }
}

/**
 * Bundelt open declaraties tot een ingediende batch.
 * @returns het id van de nieuwe batch
 */
export async function submitClaimBatch({ name, note = '', transactionIds }) {
  const ids = [...new Set(transactionIds ?? [])]
  if (!ids.length) throw new Error('Selecteer minstens één declaratie.')
  return db.transaction('rw', db.transactions, db.claimBatches, async () => {
    const txs = (await db.transactions.bulkGet(ids)).filter(tx => tx && claimStatusOf(tx) === 'open')
    if (!txs.length) throw new Error('Deze declaraties staan niet meer open.')
    const now = Date.now()
    const batchId = await db.claimBatches.add({
      name: String(name ?? '').trim() || defaultBatchName(),
      note: String(note ?? ''),
      status: 'submitted',
      createdAt: now,
      submittedAt: now,
      expectedTotal: batchExpectedTotal(txs),
      paidTransactionId: null,
      paidAmount: null,
      paidAt: null,
    })
    await db.transactions.where('id').anyOf(txs.map(t => t.id))
      .modify({ claimStatus: 'submitted', claimBatchId: batchId })
    return batchId
  })
}

/**
 * Voegt ingediende batches samen tot één, zodat één betaling van werk ze
 * allemaal dekt. De eerste (target) blijft bestaan en houdt zijn naam; de
 * andere verdwijnen, hun items en een eventueel al gekoppelde uitbetaling
 * gaan mee (heeft de target al een uitbetaling, dan raakt die van de ander los).
 * @returns het aantal items dat is verhuisd
 */
export async function mergeClaimBatches(targetId, otherIds) {
  const ids = [...new Set(otherIds ?? [])].filter(id => id !== targetId)
  if (!ids.length) return 0
  return db.transaction('rw', db.transactions, db.claimBatches, async () => {
    const target = await db.claimBatches.get(targetId)
    if (!target || target.status !== 'submitted') throw new Error('Alleen ingediende batches kun je samenvoegen.')
    const others = (await db.claimBatches.bulkGet(ids)).filter(b => b && b.status === 'submitted')
    if (!others.length) throw new Error('Alleen ingediende batches kun je samenvoegen.')

    let moved = 0
    let targetHasPayout = !!(await db.transactions.where('claimStatus').equals('payout')
      .filter(tx => tx.claimBatchId === targetId).first())
    for (const other of others) {
      const items = await batchItemsQuery(other.id)
      if (items.length) {
        await db.transactions.where('id').anyOf(items.map(t => t.id)).modify({ claimBatchId: targetId })
        moved += items.length
      }
      await db.transactions.where('claimStatus').equals('payout')
        .filter(tx => tx.claimBatchId === other.id)
        .modify(tx => {
          if (targetHasPayout) { tx.claimStatus = null; tx.claimBatchId = null }
          else { tx.claimBatchId = targetId; targetHasPayout = true }
        })
      await db.claimBatches.delete(other.id)
    }

    const all = await batchItemsQuery(targetId)
    const extra = `samengevoegd met ${others.map(b => b.name).join(', ')}`
    await db.claimBatches.update(targetId, {
      expectedTotal: batchExpectedTotal(all),
      note: [String(target.note ?? '').trim(), extra].filter(Boolean).join(' · '),
    })
    return moved
  })
}

// Alle bijschrijvingen die als uitbetaling aan deze batch hangen.
function payoutsOfBatch(batchId) {
  return db.transactions.where('claimStatus').equals('payout').filter(tx => tx.claimBatchId === batchId)
}

/**
 * Zet alles uit de batch terug op open en verwijdert de batch. Een al
 * gekoppelde uitbetaling wordt weer een gewone bijschrijving: anders bleef die
 * als 'payout' naar een batch wijzen die niet meer bestaat en telde hij nooit
 * meer als inkomen.
 */
export async function dissolveClaimBatch(batchId) {
  return db.transaction('rw', db.transactions, db.claimBatches, async () => {
    const items = await batchItemsQuery(batchId)
    if (items.length) {
      await db.transactions.where('id').anyOf(items.map(t => t.id))
        .modify({ claimStatus: 'open', claimBatchId: null })
    }
    await payoutsOfBatch(batchId).modify({ claimStatus: null, claimBatchId: null })
    await db.claimBatches.delete(batchId)
    return items.length
  })
}

/**
 * "Uitbetaling loskoppelen" vanaf de bijschrijving zelf. Hoort hij bij een
 * afgehandelde batch, dan is dat hetzelfde als die batch heropenen (de items
 * gaan terug naar Ingediend). Hangt hij aan een ingediende batch of aan een
 * batch die niet meer bestaat, dan wordt hij gewoon weer een bijschrijving.
 */
export async function detachPayout(transactionId) {
  const tx = await db.transactions.get(transactionId)
  if (!tx || !isPayout(tx)) return
  const batch = tx.claimBatchId == null ? null : await db.claimBatches.get(tx.claimBatchId)
  if (batch?.status === 'closed') {
    // Wijst de batch naar iets dat zijn uitbetaling niet (meer) is, zoals na een
    // oudere samengevoegde backup, dan is deze bijschrijving de uitbetaling.
    const andere = batch.paidTransactionId == null || batch.paidTransactionId === tx.id
      ? null
      : await db.transactions.get(batch.paidTransactionId)
    if (!andere || !isPayout(andere) || andere.claimBatchId !== batch.id) {
      await reopenClaimBatch(batch.id)
      return
    }
  }
  await db.transactions.update(transactionId, { claimStatus: null, claimBatchId: null })
}

/* ------------------------------------------------------------------ *
 * Afkeuren: de uitgave is alsnog van jou en landt in een categorie.    *
 * ------------------------------------------------------------------ */

// decisions: [{ tx, category, subcategory }]
function applyRejections(decisions) {
  return Promise.all((decisions ?? []).map(d => db.transactions.update(d.tx.id, {
    claimStatus: 'rejected',
    category: d.category ?? d.tx.category,
    subcategory: d.subcategory ?? '',
  })))
}

// Buiten de transactie: merchantHistory hoort niet in dezelfde scope en een
// mislukte leerstap mag de afhandeling nooit terugdraaien.
function learnFromRejections(decisions) {
  for (const d of decisions ?? []) {
    const note = d.tx?.note
    // Bij een deeldeclaratie verandert de categorie bij afkeuren juist niet
    // (zie RejectClaimSheet/LinkPayoutSheet) en is de notitie sowieso
    // synthetisch — niets om van te leren.
    if (!note || isPartialClaim(d.tx)) continue
    const changed = d.tx.category !== d.category || (d.tx.subcategory ?? '') !== (d.subcategory ?? '')
    recordEvent(note, d.category, d.subcategory ?? '', d.tx.amount, d.tx.type, null,
      changed ? { was: true, from: d.tx.category } : null)
  }
}

/** "Niet declareren" / afgekeurd, zonder dat er een betaling aan te pas komt. */
export async function rejectClaims(decisions) {
  await db.transaction('rw', db.transactions, db.claimBatches, async () => {
    await applyRejections(decisions)
    await refreshBatchTotals((decisions ?? []).map(d => d.tx?.claimBatchId))
  })
  learnFromRejections(decisions)
}

/* ------------------------------------------------------------------ *
 * Uitbetaling koppelen                                                 *
 * ------------------------------------------------------------------ */

/**
 * Controles vóór je een bijschrijving als uitbetaling aan een batch hangt.
 * Binnen een lopende Dexie-transactie aanroepen.
 *
 * @param replacePayout  bewust een andere uitbetaling koppelen: de oude gaat
 *                       eerst los (en telt weer als gewone bijschrijving)
 * @returns { batch, payout }
 */
async function checkPayoutLink({ batchId, transactionId, replacePayout = false }) {
  const batch = await db.claimBatches.get(batchId)
  if (!batch) throw new Error('Deze declaratiebatch bestaat niet meer.')
  if (batch.status !== 'submitted') {
    throw new Error(batch.status === 'closed'
      ? `"${batch.name}" is al afgehandeld. Heropen de batch als je een andere uitbetaling wilt koppelen.`
      : `"${batch.name}" is nog niet ingediend.`)
  }
  const payout = await db.transactions.get(transactionId)
  if (!payout) throw new Error('Deze transactie bestaat niet meer.')
  if (payout.type !== 'credit') throw new Error('Een uitbetaling moet een bijschrijving zijn, geen afschrijving.')
  if (isClaim(payout)) throw new Error('Deze bijschrijving is zelf een declaratie en kan geen uitbetaling zijn.')
  if (isPayout(payout) && payout.claimBatchId != null && payout.claimBatchId !== batchId
      && await db.claimBatches.get(payout.claimBatchId)) {
    throw new Error('Deze bijschrijving is al de uitbetaling van een andere batch. Koppel hem daar eerst los.')
  }
  const anderen = (await payoutsOfBatch(batchId).toArray()).filter(tx => tx.id !== transactionId)
  if (anderen.length) {
    if (!replacePayout) {
      throw new Error(`"${batch.name}" heeft al een uitbetaling. Koppel die eerst los of kies bewust voor vervangen.`)
    }
    await db.transactions.where('id').anyOf(anderen.map(tx => tx.id)).modify({ claimStatus: null, claimBatchId: null })
  }
  return { batch, payout }
}

/**
 * Datum van de bijschrijving als tijdstip (lokale middernacht), voor `paidAt`.
 * Valt terug op nu als de datum onleesbaar is.
 */
function paidAtOf(payout) {
  const at = Date.parse(`${String(payout?.date ?? '').slice(0, 10)}T00:00:00`)
  return Number.isFinite(at) ? at : Date.now()
}

/**
 * Alleen koppelen; de batch blijft ingediend tot je hem afsluit. Dezelfde
 * controles als `closeBatchWithPayout`.
 */
export async function attachPayoutToBatch({ batchId, transactionId, replacePayout = false }) {
  return db.transaction('rw', db.transactions, db.claimBatches, async () => {
    await checkPayoutLink({ batchId, transactionId, replacePayout })
    return db.transactions.update(transactionId, { claimStatus: 'payout', claimBatchId: batchId })
  })
}

/**
 * Sluit een batch af met de binnengekomen bulkbetaling.
 *
 * Weigert (met een foutmelding) een batch die niet ingediend is, een
 * afschrijving of declaratie als uitbetaling, een bijschrijving die al de
 * uitbetaling van een andere batch is, en een batch die al een andere
 * uitbetaling heeft — tenzij `replacePayout`: dan gaat die oude eerst los.
 *
 * @param rejections [{ tx, category, subcategory }] — de afgekeurde items
 * @param deferred   [tx] — nog niet betaald, maar ook niet afgekeurd: die gaan
 *                   terug naar Open (los van deze batch) om later opnieuw te
 *                   worden ingediend en aan een volgende betaling te hangen
 * @param note       extra regel op de batch (bijv. een verschil dat niet paste)
 * @param replacePayout  zie hierboven
 * @returns { paid, rejected, deferred } aantallen
 */
export async function closeBatchWithPayout({ batchId, transactionId, rejections = [], deferred = [], note = '', replacePayout = false }) {
  return db.transaction('rw', db.transactions, db.claimBatches, async () => {
    const { batch, payout } = await checkPayoutLink({ batchId, transactionId, replacePayout })

    const items = await batchItemsQuery(batchId)
    const rejectedIds = new Set(rejections.map(r => r.tx.id))
    const deferredIds = new Set(deferred.map(t => t.id))
    // Wat al eerder is afgekeurd blijft afgekeurd: werk betaalt dat niet.
    const paidIds = items
      .filter(t => !rejectedIds.has(t.id) && !deferredIds.has(t.id) && claimStatusOf(t) !== 'rejected')
      .map(t => t.id)

    await applyRejections(rejections)
    if (deferredIds.size) {
      await db.transactions.where('id').anyOf([...deferredIds]).modify({ claimStatus: 'open', claimBatchId: null })
    }
    if (paidIds.length) {
      await db.transactions.where('id').anyOf(paidIds).modify({ claimStatus: 'paid', claimBatchId: batchId })
    }
    await db.transactions.update(transactionId, { claimStatus: 'payout', claimBatchId: batchId })

    const extra = String(note ?? '').trim()
    await db.claimBatches.update(batchId, {
      status: 'closed',
      paidTransactionId: transactionId,
      paidAmount: round2(payout.amount),
      // De datum van de bijschrijving, niet het moment van afronden: daar
      // rekenen "uitbetaald op" en de gemiddelde doorlooptijd mee.
      paidAt: paidAtOf(payout),
      note: [String(batch.note ?? '').trim(), extra].filter(Boolean).join(' · '),
    })
    return { paid: paidIds.length, rejected: rejections.length, deferred: deferredIds.size }
  }).then(result => {
    learnFromRejections(rejections)
    return result
  })
}

/**
 * Een afgekeurd item alsnog opnieuw indienen: terug naar Open, los van de oude
 * batch. Voor als werk hem toch nog vergoedt, of als "afgekeurd" destijds de
 * enige manier was om een deelbetaling af te ronden. De categorie blijft
 * staan (die was misschien juist gecorrigeerd).
 */
export async function resubmitClaim(id) {
  return db.transaction('rw', db.transactions, db.claimBatches, async () => {
    const tx = await db.transactions.get(id)
    if (!tx) return 0
    await db.transactions.update(id, { claimStatus: 'open', claimBatchId: null })
    await refreshBatchTotals([tx.claimBatchId])
    return 1
  })
}

/**
 * Het omgekeerde van closeBatchWithPayout, voor als je te vroeg of verkeerd hebt
 * afgerond: de uitbetaling wordt weer een gewone bijschrijving, alle items gaan
 * terug naar 'submitted' en de batch wacht opnieuw op een betaling. De categorie
 * van afgekeurde items blijft staan — die keuze was misschien juist.
 *
 * Het verwachte totaal wordt opnieuw uit de items afgeleid: wat bij het
 * afsluiten naar "Later" ging (of later uit de batch is gehaald) zit er niet
 * meer in, dus het oude totaal zou de volgende koppeling laten vastlopen.
 * @returns het aantal items dat terug naar 'submitted' ging
 */
export async function reopenClaimBatch(batchId) {
  return db.transaction('rw', db.transactions, db.claimBatches, async () => {
    const batch = await db.claimBatches.get(batchId)
    if (!batch) throw new Error('Deze declaratiebatch bestaat niet meer.')
    if (batch.status !== 'closed') return 0
    const items = await batchItemsQuery(batchId)
    if (items.length) {
      await db.transactions.where('id').anyOf(items.map(t => t.id)).modify({ claimStatus: 'submitted' })
    }
    await payoutsOfBatch(batchId).modify({ claimStatus: null, claimBatchId: null })
    await db.claimBatches.update(batchId, {
      status: 'submitted', paidTransactionId: null, paidAmount: null, paidAt: null,
    })
    await refreshBatchTotals([batchId])
    return items.length
  })
}

/* ------------------------------------------------------------------ *
 * Eenmalige actie: oude Voorschot-uitgaven worden declaraties.         *
 * ------------------------------------------------------------------ */

function convertibleVoorschot() {
  return db.transactions
    .where('category').equals(VOORSCHOT_KEY)
    .filter(tx => tx.type === 'debit' && claimStatusOf(tx) === null)
}

const EMPTY_SUMMARY = { count: 0, total: 0 }

/** Hoeveel (en voor hoeveel euro) staat er nog in Voorschot zonder status? */
export function useVoorschotSummary() {
  return useLiveQuery(
    () => convertibleVoorschot().toArray().then(txs => ({ count: txs.length, total: sumAmount(txs) })),
    [],
    EMPTY_SUMMARY,
  )
}

/**
 * Zet ze op 'open'. De categorie blijft bewust Voorschot: pas als je een item
 * afkeurt ("Niet declareren") komt de echte categorie aan bod — dan doet de app
 * een voorstel. Zo leert de app niets van de verlegenheidscategorie zelf.
 */
export async function convertVoorschotToClaims() {
  const ids = (await convertibleVoorschot().toArray()).map(tx => tx.id)
  if (!ids.length) return 0
  await db.transactions.where('id').anyOf(ids).modify({ claimStatus: 'open', claimBatchId: null })
  return ids.length
}
