import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../db/db'
import { euro } from '../../utils/formatters'
import { useCategories } from '../../hooks/useCategories'
import { useToday } from '../../hooks/useToday'
import { gemiddeldPerMaand } from '../../utils/chartMath'
import { StatCard } from '../ui/StatCard'

export function AverageChart() {
  const txs = useLiveQuery(() => db.transactions.toArray(), [])
  // Jaaroverzicht: gearchiveerde categorieen moeten zichtbaar blijven.
  const { allCategories, colors, catMap, getByRole } = useCategories()
  const transferKey = getByRole('transfer')?.key ?? null
  const today = useToday()

  if (!txs) return <div className="flex items-center justify-center h-40 text-muted text-sm">Laden…</div>

  // Alleen afgesloten, volledige maanden: de lopende maand (en een half
  // geïmporteerde eerste maand) zou elk gemiddelde omlaag trekken.
  const { jaar, maanden: monthCount, perCat } = gemiddeldPerMaand(txs, catMap, transferKey, today.iso, today.year)
  const expenseCats = allCategories.filter(c => c.type === 'expense')
  const cats = expenseCats
    .map(cat => ({ ...cat, total: perCat.get(cat.key)?.total ?? 0, avg: Math.round(perCat.get(cat.key)?.avg ?? 0) }))
    .filter(c => c.total > 0)
    .sort((a, b) => b.avg - a.avg)

  const totalAvg = cats.reduce((s, c) => s + c.avg, 0)
  const maxAvg = cats[0]?.avg ?? 1

  return (
    <div>
      <div className="card p-5 mb-4">
        <StatCard label="Gemiddeld per maand" value={totalAvg} delta={monthCount ? `${monthCount} afgesloten ${monthCount === 1 ? 'maand' : 'maanden'} in ${jaar}` : 'nog geen afgesloten maand'} />
      </div>

      <div className="card overflow-hidden">
        {cats.map((cat, i) => {
          const color = colors[cat.key] ?? '#8E8E93'
          const barPct = Math.max((cat.avg / maxAvg) * 100, 2)
          return (
            <div
              key={cat.key}
              className="flex items-center gap-3 px-4 py-3 relative overflow-hidden"
              style={i < cats.length - 1 ? { borderBottom: '1px solid var(--color-border)' } : {}}
            >
              <div className="absolute inset-y-0 left-0" style={{ width: `${barPct}%`, backgroundColor: color, opacity: 0.08 }} />
              <span className="text-base relative">{cat.icon}</span>
              <div className="flex-1 min-w-0 relative">
                <div className="text-sm font-medium truncate" style={{ color: 'var(--color-text)' }}>{cat.label}</div>
                <div className="text-[10px]" style={{ color: 'var(--color-muted)' }}>Totaal: {euro(cat.total)}</div>
              </div>
              <div className="text-right relative">
                <div className="text-sm font-bold tabular-nums" style={{ color: 'var(--color-text)' }}>{euro(cat.avg)}</div>
                <div className="text-[10px] tabular-nums" style={{ color: 'var(--color-muted)' }}>/mnd</div>
              </div>
            </div>
          )
        })}
      </div>

      {cats.length === 0 && (
        <div className="text-center text-muted py-12 text-sm">Nog geen afgesloten maand met uitgaven</div>
      )}
    </div>
  )
}
