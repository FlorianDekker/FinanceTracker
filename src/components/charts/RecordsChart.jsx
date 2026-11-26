import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../db/db'
import { euro, fmtDate } from '../../utils/formatters'
import { MONTHS_LONG } from '../../constants/categories'
import { useCategories } from '../../hooks/useCategories'
import { useToday } from '../../hooks/useToday'
import { berekenRecords } from '../../utils/chartMath'

function formatMonth(key) {
  const [y, m] = key.split('-')
  return `${MONTHS_LONG[parseInt(m) - 1]} ${y}`
}

export function RecordsChart() {
  const txs = useLiveQuery(() => db.transactions.toArray(), [])
  const { catMap, getByRole } = useCategories()
  const transferKey = getByRole('transfer')?.key ?? null
  const today = useToday()

  if (!txs) return <div className="flex items-center justify-center h-40 text-muted text-sm">Laden…</div>

  // Zelfde definitie van uitgave als het dashboard; maandrecords alleen over
  // afgesloten, volledige maanden (utils/chartMath.js).
  const r = berekenRecords(txs, catMap, transferKey, today.iso)
  if (!r) return <div className="text-center text-muted py-12 text-sm">Geen uitgaven</div>

  const biggestCat = catMap[r.grootste.category]
  const topCat = r.vaakst ? catMap[r.vaakst.key] : null
  const topSpendCat = r.meest ? catMap[r.meest.key] : null
  const geenMaand = { value: '—', sub: 'nog geen afgesloten maand' }

  const records = [
    { icon: '💸', label: 'Grootste transactie', value: euro(r.grootste.amount), sub: `${r.grootste.note || biggestCat?.label} · ${fmtDate(r.grootste.date)}` },
    { icon: '📅', label: 'Duurste dag', ...(r.duursteDag ? { value: euro(r.duursteDag.amount), sub: fmtDate(r.duursteDag.date) } : { value: '—', sub: '' }) },
    { icon: '🌱', label: 'Goedkoopste dag', ...(r.goedkoopsteDag ? { value: euro(r.goedkoopsteDag.amount), sub: fmtDate(r.goedkoopsteDag.date) } : { value: '—', sub: '' }) },
    { icon: '📈', label: 'Duurste maand', ...(r.duursteMaand ? { value: euro(r.duursteMaand.amount), sub: formatMonth(r.duursteMaand.key) } : geenMaand) },
    { icon: '📉', label: 'Goedkoopste maand', ...(r.goedkoopsteMaand ? { value: euro(r.goedkoopsteMaand.amount), sub: formatMonth(r.goedkoopsteMaand.key) } : geenMaand) },
    { icon: '🔄', label: 'Meeste transacties', value: `${r.vaakst?.count ?? 0}x`, sub: `${topCat?.icon ?? ''} ${topCat?.label ?? r.vaakst?.key ?? ''}` },
    { icon: '🏆', label: 'Meeste uitgegeven aan', value: euro(r.meest?.amount ?? 0), sub: `${topSpendCat?.icon ?? ''} ${topSpendCat?.label ?? r.meest?.key ?? ''}` },
    { icon: '📊', label: 'Totaal ooit uitgegeven', value: euro(r.totaal), sub: `${r.aantal} transacties` },
  ]

  return (
    <div>
      <div className="card p-5 mb-4">
        <div className="text-center">
          <div className="text-[10px] font-semibold uppercase tracking-widest mb-1" style={{ color: 'var(--color-muted)' }}>
            Jouw records
          </div>
          <div className="text-4xl font-extrabold leading-none" style={{ color: 'var(--color-text)' }}>
            🏆
          </div>
          <div className="text-sm font-bold mt-2" style={{ color: 'var(--color-muted)', opacity: 0.5 }}>
            {r.aantal} transacties geanalyseerd
          </div>
        </div>
      </div>

      <div className="space-y-2">
        {records.map((r, i) => (
          <div key={i} className="card px-4 py-3.5 flex items-center gap-3">
            <span className="text-2xl">{r.icon}</span>
            <div className="flex-1 min-w-0">
              <div className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--color-muted)' }}>{r.label}</div>
              <div className="text-lg font-extrabold tabular-nums mt-0.5" style={{ color: 'var(--color-text)' }}>{r.value}</div>
              <div className="text-[11px] truncate" style={{ color: 'var(--color-muted)' }}>{r.sub}</div>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
