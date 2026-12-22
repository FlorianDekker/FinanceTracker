import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { countsInTotals } from '../utils/claims'
import { useCategories } from './useCategories'
import { useToday } from './useToday'
import { dagBijdrage, dagStatistiek, uitgavenPerDag } from '../utils/chartMath'

export async function setDailyIncludeVoorschot(value) {
  await db.settings.put({ key: 'dailyIncludeVoorschot', value })
}

export function useDailySpending(year, month) {
  const { catMap, loading, getByRole } = useCategories()
  const transferKey = getByRole('transfer')?.key ?? null
  const today = useToday()

  return useLiveQuery(async () => {
    if (!year || !month || loading) return null
    const prefix = `${year}-${String(month).padStart(2, '0')}`
    const [txs, setting] = await Promise.all([
      db.transactions.where('date').startsWith(prefix).filter(countsInTotals).toArray(),
      db.settings.get('dailyIncludeVoorschot'),
    ])
    const includeVoorschot = setting?.value ?? false

    const daysInMonth = new Date(year, month, 0).getDate()
    const todayDay = (year === today.year && month === today.month)
      ? today.day
      : daysInMonth

    // Netto: een retour of deeldeclaratie gaat eraf, net als op het dashboard.
    const opties = { metVoorschot: includeVoorschot }
    const daily = uitgavenPerDag(txs, daysInMonth, catMap, transferKey, opties)

    // Gemiddelde per KALENDERdag (ook dagen zonder uitgave): dat is ook wat
    // de stippellijn in de grafiek toont. Piekdag is null in een lege maand.
    const { total, average, piekDag, piekBedrag } = dagStatistiek(daily, todayDay)
    const totalTransactions = txs.filter(t => dagBijdrage(t, catMap, transferKey, opties) != null).length

    return { daily, daysInMonth, todayDay, average, total, piekDag, piekBedrag, includeVoorschot, totalTransactions }
  }, [year, month, catMap, transferKey, loading, today.iso])
}
