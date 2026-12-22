import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { claimStatusOf, isPartialClaim, isPayout } from '../utils/claims'
import { recordEvent } from '../utils/merchantLearning'
import { batchItemsQuery, refreshBatchTotals, reopenClaimBatch } from './useClaims'
import { forgetTripItemLinks, restoreTripItemLinks } from './useTrips'

export function useTransactions(year, month) {
  return useLiveQuery(async () => {
    if (!year || !month) return db.transactions.orderBy('date').reverse().toArray()
    const prefix = `${year}-${String(month).padStart(2, '0')}`
    return db.transactions
      .where('date')
      .startsWith(prefix)
      .reverse()
      .sortBy('date')
  }, [year, month])
}

export async function addTransaction(tx) {
  return db.transactions.add({ ...tx, importedAt: Date.now() })
}

export async function updateTransaction(id, changes) {
  return db.transactions.update(id, changes)
}

/* ------------------------------------------------------------------ *
 * Verwijderen + ongedaan maken                                         *
 *                                                                       *
 * Een verwijderde transactie kan een bon gekoppeld hebben (`receiptId`);*
 * die bon moet zijn koppeling kwijtraken, anders wijst hij naar een     *
 * transactie die niet meer bestaat. `claimBatchId`/`tripId` staan op de *
 * rij zelf en komen dus vanzelf terug zodra je de hele rij herstelt.    *
 *                                                                       *
 * Twee verwijzingen staan níet op de rij:                               *
 *  - Splitser-regels (`tripItems.matchedTxIds`) wijzen naar de          *
 *    transactie. Die id's halen we weg; welke regels het waren gaat mee *
 *    in het teruggegeven object (`TRIP_LINKS_FIELD`) zodat de undo ze   *
 *    terugzet. Dat veld komt nooit in de database.                      *
 *  - Een ingediende batch rekent zijn verwachte totaal opnieuw uit.     *
 *                                                                       *
 * Is het de uitbetaling van een afgehandelde declaratiebatch, dan is er *
 * geen betaling meer: de batch gaat weer open (items op Ingediend). Hoe *
 * hij was gaat mee in `PAYOUT_BATCH_FIELD`, zodat de undo hem weer sluit.*
 * ------------------------------------------------------------------ */

// Alleen in het undo-object, nooit in de database.
export const TRIP_LINKS_FIELD = 'tripItemLinks'
export const PAYOUT_BATCH_FIELD = 'payoutBatch'

const DELETE_SCOPE = () => [db.transactions, db.receipts, db.receiptItems, db.tripItems, db.claimBatches]

function withTripLinks(tx, links) {
  const ids = links.get(tx.id)
  return ids?.length ? { ...tx, [TRIP_LINKS_FIELD]: ids } : tx
}

function withoutUndoFields(tx) {
  const { [TRIP_LINKS_FIELD]: _links, [PAYOUT_BATCH_FIELD]: _batch, ...rij } = tx
  return rij
}

/**
 * Heropent de afgehandelde batch waarvan deze transactie de uitbetaling is.
 * Aanroepen vóór het verwijderen.
 * @returns { batch, statussen: [[id, claimStatus]] } hoe het was, of null
 */
async function reopenBatchOfPayout(tx) {
  if (!isPayout(tx) || tx.claimBatchId == null) return null
  const batch = await db.claimBatches.get(tx.claimBatchId)
  if (batch?.status !== 'closed' || batch.paidTransactionId !== tx.id) return null
  const statussen = (await batchItemsQuery(batch.id)).map(item => [item.id, item.claimStatus])
  await reopenClaimBatch(batch.id)
  return { batch, statussen }
}

/**
 * Het omgekeerde, na het terugzetten van de uitbetaling. Is de batch intussen
 * weg of anders afgehandeld, dan komt de uitbetaling terug als gewone
 * bijschrijving: anders zou hij nergens meetellen.
 */
async function recloseBatchOfPayout(tx) {
  const vorige = tx[PAYOUT_BATCH_FIELD]
  if (!vorige) return
  const { batch, statussen } = vorige
  const nu = await db.claimBatches.get(batch.id)
  const andere = await db.transactions.where('claimStatus').equals('payout')
    .filter(p => p.claimBatchId === batch.id && p.id !== tx.id).first()
  if (nu?.status !== 'submitted' || andere) {
    await db.transactions.update(tx.id, { claimStatus: null, claimBatchId: null })
    return
  }
  for (const [id, claimStatus] of statussen) {
    const item = await db.transactions.get(id)
    if (item?.claimBatchId === batch.id) await db.transactions.update(id, { claimStatus })
  }
  await db.claimBatches.update(batch.id, {
    status: 'closed',
    expectedTotal: batch.expectedTotal,
    paidTransactionId: tx.id,
    paidAmount: batch.paidAmount,
    paidAt: batch.paidAt,
  })
}

/** Tekst voor de undo-toast als er een declaratie weer openging. */
export function reopenedBatchLabel(txs) {
  const namen = (txs ?? []).map(tx => tx?.[PAYOUT_BATCH_FIELD]?.batch.name).filter(Boolean)
  if (!namen.length) return ''
  return namen.length === 1 ? ` · "${namen[0]}" wacht weer op betaling` : ` · ${namen.length} declaraties wachten weer op betaling`
}

// Zelfde statusbepaling als (niet-geëxporteerd) statusVoor() in useReceipts.js:
// zonder gekoppelde transactie is een bon 'new' (nog niet uitgelezen), 'review'
// (uitgelezen maar niet kloppend) of 'extracted'.
function statusZonderTransactie(receipt) {
  // `editedAt`: een met de hand ingevulde bon geldt ook als uitgelezen (zie statusVoor in useReceipts.js).
  if (receipt.extractedAt == null && receipt.editedAt == null) return 'new'
  return receipt.validation?.ok === false ? 'review' : 'extracted'
}

async function unlinkReceiptFor(tx) {
  if (tx?.receiptId == null) return
  const bon = await db.receipts.get(tx.receiptId)
  if (!bon) return
  await db.receipts.update(bon.id, { transactionId: null, status: statusZonderTransactie(bon) })
  await db.receiptItems.where('receiptId').equals(bon.id).modify({ transactionId: null })
}

async function relinkReceiptFor(tx) {
  if (tx?.receiptId == null) return
  const bon = await db.receipts.get(tx.receiptId)
  if (!bon) return
  await db.receipts.update(bon.id, { transactionId: tx.id, status: 'linked' })
  await db.receiptItems.where('receiptId').equals(bon.id).modify({ transactionId: tx.id })
}

/** Verwijdert de transactie en geeft de volledige rij terug (voor de undo-toast). */
export async function deleteTransaction(id) {
  return db.transaction('rw', DELETE_SCOPE(), async () => {
    const tx = await db.transactions.get(id)
    if (!tx) return null
    await unlinkReceiptFor(tx)
    const links = await forgetTripItemLinks([id])
    const payoutBatch = await reopenBatchOfPayout(tx)
    await db.transactions.delete(id)
    await refreshBatchTotals([tx.claimBatchId])
    const rij = withTripLinks(tx, links)
    return payoutBatch ? { ...rij, [PAYOUT_BATCH_FIELD]: payoutBatch } : rij
  })
}

/** Zet een eerder verwijderde transactie terug, met hetzelfde id en dezelfde koppelingen. */
export async function restoreTransaction(tx) {
  if (!tx) return
  await restoreTransactions([tx])
}

/** Verwijdert meerdere transacties in één keer; geeft de volledige rijen terug. */
export async function bulkDeleteTransactions(ids) {
  return db.transaction('rw', DELETE_SCOPE(), async () => {
    const txs = (await db.transactions.bulkGet(ids)).filter(Boolean)
    for (const tx of txs) await unlinkReceiptFor(tx)
    const links = await forgetTripItemLinks(txs.map(tx => tx.id))
    const batches = new Map()
    for (const tx of txs) {
      const payoutBatch = await reopenBatchOfPayout(tx)
      if (payoutBatch) batches.set(tx.id, payoutBatch)
    }
    if (txs.length) await db.transactions.bulkDelete(txs.map(tx => tx.id))
    await refreshBatchTotals(txs.map(tx => tx.claimBatchId))
    return txs.map(tx => {
      const rij = withTripLinks(tx, links)
      return batches.has(tx.id) ? { ...rij, [PAYOUT_BATCH_FIELD]: batches.get(tx.id) } : rij
    })
  })
}

/** Zet meerdere eerder verwijderde transacties terug, met hun oorspronkelijke id's. */
export async function restoreTransactions(txs) {
  if (!txs?.length) return
  await db.transaction('rw', DELETE_SCOPE(), async () => {
    await db.transactions.bulkPut(txs.map(withoutUndoFields))
    for (const tx of txs) await relinkReceiptFor(tx)
    await restoreTripItemLinks(txs.map(tx => ({ txId: tx.id, itemIds: tx[TRIP_LINKS_FIELD] ?? [] })))
    for (const tx of txs) await recloseBatchOfPayout(tx)
    await refreshBatchTotals(txs.map(tx => tx.claimBatchId))
  })
}

// `allKeys` zodat de aanroeper de nieuwe id's kan gebruiken (de import koppelt
// er bijvoorbeeld meteen een declaratie-uitbetaling aan).
export async function bulkAddTransactions(txs) {
  return db.transactions.bulkAdd(txs.map(t => ({ ...t, importedAt: Date.now() })), { allKeys: true })
}

/* ------------------------------------------------------------------ *
 * Bulk-bewerken (selectiemodus op het Transacties-scherm)              *
 * ------------------------------------------------------------------ */

/**
 * Zet de gekozen categorie/subcategorie op alle geselecteerde transacties.
 * Leert per transactie van de wijziging, met correctie-tracking zoals
 * TransactionForm dat ook doet bij een handmatige categoriewijziging.
 * @returns {Promise<number>} aantal bijgewerkte transacties
 */
export async function bulkSetCategory(ids, category, subcategory = '') {
  const txs = (await db.transactions.bulkGet(ids)).filter(Boolean)
  if (!txs.length) return 0
  await db.transactions.where('id').anyOf(txs.map(tx => tx.id)).modify({ category, subcategory })
  for (const tx of txs) {
    // Een deeldeclaratie heeft een synthetische notitie, geen merchant — die
    // hoort niet in de learning (zie TransactionForm.handleSave).
    if (!tx.note || isPartialClaim(tx)) continue
    const catChanged = tx.category !== category
    await recordEvent(tx.note, category, subcategory, tx.amount, tx.type, null,
      catChanged ? { was: true, from: tx.category } : null)
  }
  return txs.length
}

/** Zet alle geselecteerde transacties op deze vakantie (of `null` voor "geen"). */
export async function bulkSetTrip(ids, tripId) {
  if (!ids?.length) return 0
  const doel = tripId ?? null
  await db.transaction('rw', db.transactions, db.tripItems, async () => {
    const txs = (await db.transactions.bulkGet(ids)).filter(Boolean)
    // Alleen wat echt van vakantie wisselt: die raakt zijn rol in de oude reis
    // kwijt (verrekening/terugbetaling) en verdwijnt uit de Splitser-regels daar.
    const verhuizers = txs.filter(tx => (tx.tripId ?? null) !== doel).map(tx => tx.id)
    if (!verhuizers.length) return
    await db.transactions.where('id').anyOf(verhuizers).modify({ tripId: doel, tripRole: null })
    await forgetTripItemLinks(verhuizers, { exceptTripId: doel })
  })
  return ids.length
}

/**
 * Markeert de geselecteerde afschrijvingen als open declaratie. Alleen
 * transacties zonder claimStatus of met 'open' komen in aanmerking; de rest
 * (al ingediend/uitbetaald, of een bijschrijving) slaan we over.
 * @returns {Promise<{updated: number, skipped: number}>}
 */
export async function bulkMarkClaim(ids) {
  const txs = (await db.transactions.bulkGet(ids)).filter(Boolean)
  const eligible = txs.filter(tx => {
    const status = claimStatusOf(tx)
    return tx.type === 'debit' && (status === null || status === 'open')
  })
  if (eligible.length) {
    await db.transactions.where('id').anyOf(eligible.map(tx => tx.id)).modify({ claimStatus: 'open' })
  }
  return { updated: eligible.length, skipped: txs.length - eligible.length }
}
