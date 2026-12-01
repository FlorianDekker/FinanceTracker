import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { balanceChains } from '../utils/balanceChain'
import { healthCheck } from '../utils/healthCheck'

/**
 * Ketencontrole over alle bankregels (zie utils/balanceChain.js). `null`
 * tijdens het laden. Leest de hele transactietabel; er is geen index op
 * `balance` en de tabel is klein genoeg om één keer door te lopen.
 */
export function useBalanceChain() {
  return useLiveQuery(async () => balanceChains(await db.transactions.toArray()), [], null)
}

/** Gezondheidscheck over de hele administratie (zie utils/healthCheck.js). */
export function useHealthCheck() {
  return useLiveQuery(async () => {
    const [transactions, categories, receipts, trips, tripItems, claimBatches] = await Promise.all([
      db.transactions.toArray(),
      db.categories.toArray(),
      // Alleen de verwijzingen: de bon-afbeeldingen hoeven hiervoor niet uit de database.
      db.receipts.toArray().then(rijen => rijen.map(r => ({ id: r.id, transactionId: r.transactionId ?? null }))),
      db.trips.toArray(),
      db.tripItems.toArray(),
      db.claimBatches.toArray(),
    ])
    const bevindingen = healthCheck({ transactions, categories, receipts, trips, tripItems, claimBatches })
    const perId = new Map(transactions.map(tx => [tx.id, tx]))
    return bevindingen.map(b => ({ ...b, transactions: b.txIds.map(id => perId.get(id)).filter(Boolean) }))
  }, [], null)
}
