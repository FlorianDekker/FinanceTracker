/**
 * Gezondheidscheck: klopt de administratie intern?
 *
 * Los van de bank: zoekt naar gegevens die niet kunnen kloppen (een bedrag
 * van nul, een transactie in een categorie die niet bestaat) en naar
 * verwijzingen die nergens meer heen wijzen (een bon bij een verwijderde
 * transactie). Elke bevinding draagt de id's van de transacties waar het om
 * gaat, zodat de UI ze kan laten zien.
 *
 * Bewust zonder Dexie/React, zodat het testbaar is.
 */
import { batchExpectedTotal, claimStatusOf, isPayout, isSyntheticPartialClaim } from './claims'
import { normalizeAccount } from './ownTransfers'

const cent = n => Math.round((Number(n) || 0) * 100)
const heeftSaldo = tx => tx?.balance != null && Number.isFinite(Number(tx.balance))

/**
 * @param data { transactions, categories, receipts, trips, tripItems, claimBatches }
 * @returns Array<{ key, label, detail, severity: 'fout'|'let-op', count, txIds: number[] }>
 *          alleen bevindingen met count > 0, zwaarste eerst
 */
export function healthCheck({ transactions = [], categories = [], receipts = [], trips = [], tripItems = [], claimBatches = [] } = {}) {
  const txs = (transactions ?? []).filter(Boolean)
  const txById = new Map(txs.map(tx => [tx.id, tx]))
  const catKeys = new Set((categories ?? []).map(c => c.key))
  const receiptById = new Map((receipts ?? []).map(r => [r.id, r]))
  const tripIds = new Set((trips ?? []).map(t => t.id))
  const batchById = new Map((claimBatches ?? []).map(b => [b.id, b]))
  const uit = []
  const meld = (key, severity, label, detail, ids, count = ids.length) => {
    if (count > 0) uit.push({ key, severity, label, detail, count, txIds: [...new Set(ids)].filter(id => id != null) })
  }

  // 1. Bedragen die niet kunnen.
  const fouteBedragen = txs.filter(tx => {
    const a = Number(tx.amount)
    return !(a > 0) || Math.abs(a * 100 - Math.round(a * 100)) > 1e-6
  })
  meld('bedrag', 'fout', 'Bedrag van nul, negatief of met meer dan twee decimalen',
    'Een bedrag hoort positief te zijn; de richting (af/bij) bepaalt het teken.', fouteBedragen.map(tx => tx.id))

  const fouteDatums = txs.filter(tx => !/^\d{4}-\d{2}-\d{2}$/.test(String(tx.date ?? '')) || Number.isNaN(Date.parse(`${tx.date}T00:00:00Z`)))
  meld('datum', 'fout', 'Ongeldige datum', 'Zo\'n transactie valt in geen enkele maand en telt nergens mee.', fouteDatums.map(tx => tx.id))

  // 2. Categorie die niet (meer) bestaat.
  if (catKeys.size) {
    const zonderCat = txs.filter(tx => !catKeys.has(tx.category))
    meld('categorie', 'fout', 'Transactie in een categorie die niet bestaat',
      'Die telt in geen enkel budget mee. Open de transactie en kies een categorie.', zonderCat.map(tx => tx.id))
  }

  // 3. Bonnen: de verwijzing hoort aan beide kanten te kloppen.
  const bonWees = txs.filter(tx => tx.receiptId != null && receiptById.get(tx.receiptId)?.transactionId !== tx.id)
  const bonZonderTx = (receipts ?? []).filter(r => r.transactionId != null && txById.get(r.transactionId)?.receiptId !== r.id)
  meld('bon', 'let-op', 'Koppeling tussen bon en transactie klopt niet aan beide kanten',
    'De transactie wijst naar een bon die er niet (meer) bij hoort, of andersom. Koppel de bon opnieuw.',
    [...bonWees.map(tx => tx.id), ...bonZonderTx.map(r => r.transactionId).filter(id => txById.has(id))],
    bonWees.length + bonZonderTx.length)

  // 4. Vakanties.
  const reisWees = txs.filter(tx => tx.tripId != null && !tripIds.has(tx.tripId))
  meld('vakantie', 'let-op', 'Transactie hoort bij een vakantie die niet meer bestaat',
    'Open de transactie en kies een andere vakantie of geen.', reisWees.map(tx => tx.id))
  const regelWees = (tripItems ?? []).filter(i => (Array.isArray(i.matchedTxIds) ? i.matchedTxIds : [])
    .some(id => !txById.has(id) || txById.get(id).tripId !== i.tripId))
  meld('splitser', 'let-op', 'Splitser-regel gekoppeld aan een banktransactie die niet (meer) bij die vakantie hoort',
    'Open de vakantie en koppel de regel opnieuw.', [], regelWees.length)

  // 5. Declaraties.
  const batchWees = txs.filter(tx => tx.claimBatchId != null && !batchById.has(tx.claimBatchId))
  meld('batch-wees', 'let-op', 'Declaratie of uitbetaling in een batch die niet meer bestaat',
    'Een uitbetaling zonder batch telt niet als inkomen. Open de transactie en koppel hem los.', batchWees.map(tx => tx.id))
  const uitbetaald = new Set(txs.filter(isPayout).map(tx => tx.claimBatchId))
  const zonderBetaling = (claimBatches ?? []).filter(b => b.status === 'closed' && !uitbetaald.has(b.id))
  const zonderBetalingIds = new Set(zonderBetaling.map(b => b.id))
  meld('batch-betaling', 'let-op', 'Afgehandelde declaratie zonder uitbetaling',
    'De bijschrijving van werk is verdwenen. Heropen de batch bij Declaraties en koppel de juiste uitbetaling.',
    txs.filter(tx => zonderBetalingIds.has(tx.claimBatchId)).map(tx => tx.id), zonderBetaling.length)
  meld('uitbetaling-af', 'fout', 'Declaratie-uitbetaling die als afschrijving staat',
    'Die telt nergens mee. Open de transactie en zet hem op Bij.',
    txs.filter(tx => isPayout(tx) && tx.type !== 'credit').map(tx => tx.id))
  const scheveBatches = []
  for (const batch of claimBatches ?? []) {
    if (batch.status !== 'submitted') continue
    const items = txs.filter(tx => tx.claimBatchId === batch.id && claimStatusOf(tx) !== 'payout')
    if (cent(batchExpectedTotal(items)) !== cent(batch.expectedTotal)) scheveBatches.push(...items.map(tx => tx.id))
  }
  meld('batch-totaal', 'let-op', 'Ingediende batch waarvan het verwachte bedrag niet bij de inhoud past',
    'Open de batch bij Declaraties; heropenen of een item wijzigen rekent het bedrag opnieuw uit.',
    scheveBatches, new Set(txs.filter(tx => scheveBatches.includes(tx.id)).map(tx => tx.claimBatchId)).size)

  // 6. Mogelijk dubbel: zelfde dag, bedrag, richting, omschrijving en rekening.
  // Twee regels die allebei een banksaldo dragen zijn twee echte boekingen
  // (de ketencontrole bewaakt die); alleen groepen met een regel zónder saldo
  // zijn verdacht.
  const groepen = new Map()
  for (const tx of txs) {
    if (isSyntheticPartialClaim(tx)) continue
    const k = `${tx.date}|${cent(tx.amount)}|${tx.type}|${String(tx.note ?? '').trim().toLowerCase()}`
    if (!groepen.has(k)) groepen.set(k, [])
    groepen.get(k).push(tx)
  }
  const dubbel = []
  let dubbelGroepen = 0
  for (const groep of groepen.values()) {
    if (groep.length < 2) continue
    const zonder = groep.filter(tx => !heeftSaldo(tx))
    if (!zonder.length) continue
    // Verschillende rekeningen (allebei bekend) zijn geen dubbelen.
    const rekeningen = new Set(groep.map(tx => normalizeAccount(tx.account)).filter(Boolean))
    if (rekeningen.size > 1 && zonder.length < 2) continue
    dubbelGroepen++
    dubbel.push(...groep.map(tx => tx.id))
  }
  meld('dubbel', 'let-op', 'Mogelijk dubbel: zelfde dag, bedrag en omschrijving',
    'Dat kan kloppen (twee keer dezelfde koffie), of een dubbele invoer zijn. Kijk ze na en verwijder wat dubbel is.',
    dubbel, dubbelGroepen)

  const zwaarte = { fout: 0, 'let-op': 1 }
  return uit.sort((a, b) => zwaarte[a.severity] - zwaarte[b.severity])
}
