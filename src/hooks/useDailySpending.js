import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { countsInTotals } from '../utils/claims'
import { useCategories } from './useCategories'
import { useToday } from './useToday'
import { dagStatistiek } from '../utils/chartMath'

export async function setDailyIncludeVoorschot(value) {
  await db.settings.put({ key: 'dailyIncludeVoorschot', value })
}

export function useDailySpending(year, month) {
  const { catMap, loading } = useCategories()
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

    const daily = Array(daysInMonth + 1).fill(0)
    for (const tx of txs) {
      if (tx.type !== 'debit') continue
      const catType = catMap[tx.category]?.type
      if (catType !== 'expense' && !(includeVoorschot && tx.category === 'voorschot')) continue
      const day = parseInt(tx.date.slice(8, 10), 10)
      if (day >= 1 && day <= daysInMonth) daily[day] += tx.amount
    }

    // Gemiddelde per KALENDERdag (ook dagen zonder uitgave): dat is ook wat
    // de stippellijn in de grafiek toont. Piekdag is null in een lege maand.
    const { total, average, piekDag, piekBedrag } = dagStatistiek(daily.slice(1), todayDay)
    const totalTransactions = txs.filter(t => t.type === 'debit' && (catMap[t.category]?.type === 'expense' || (includeVoorschot && t.category === 'voorschot'))).length

    return { daily: daily.slice(1), daysInMonth, todayDay, average, total, piekDag, piekBedrag, includeVoorschot, totalTransactions }
  }, [year, month, catMap, loading, today.iso])
}
