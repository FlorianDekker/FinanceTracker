import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../db/db'
import { euro } from '../../utils/formatters'
import { MONTHS_LONG } from '../../constants/categories'
import { useCategories } from '../../hooks/useCategories'
import { useToday } from '../../hooks/useToday'
import { vergelijkMaanden, vorigeMaand } from '../../utils/chartMath'
import { StatCard } from '../ui/StatCard'

export function CompareChart({ year, month }) {
  const { allCategories, colors, catMap, getByRole } = useCategories()
  const transferKey = getByRole('transfer')?.key ?? null
  const today = useToday()
  const huidig = `${year}-${String(month).padStart(2, '0')}`
  const vorig = vorigeMaand(huidig)
  const prevMonth = Number(vorig.slice(5, 7))
  // Lopende maand: vergelijk dezelfde periode (dag 1 t/m vandaag) in beide
  // maanden, anders staat er op dag 5 "−80%" in het groen.
  const totDag = huidig === today.iso.slice(0, 7) ? today.day : null

  const txs = useLiveQuery(
    () => db.transactions.where('date').between(`${vorig}-01`, `${huidig}-31`, true, true).toArray(),
    [vorig, huidig],
  )

  if (!txs) return <div className="flex items-center justify-center h-40 text-muted text-sm">Laden…</div>

  const sommen = vergelijkMaanden(txs, catMap, transferKey, { huidig, vorig, totDag })
  const expenseCats = allCategories.filter(c => c.type === 'expense')
  const rows = expenseCats.map(c => ({ ...c, currentSpent: sommen.huidig.get(c.key) ?? 0, prevSpent: sommen.vorig.get(c.key) ?? 0 }))

  const currentTotal = rows.reduce((s, c) => s + c.currentSpent, 0)
  const prevTotal = rows.reduce((s, c) => s + c.prevSpent, 0)
  const diff = currentTotal - prevTotal
  const diffPct = prevTotal > 0 ? Math.round((diff / prevTotal) * 100) : 0
  const periode = totDag ? ` · t/m de ${totDag}e` : ''

  const maxSpent = Math.max(currentTotal, prevTotal, 1)

  const compared = rows
    .filter(c => c.currentSpent !== 0 || c.prevSpent !== 0)
    .sort((a, b) => b.currentSpent - a.currentSpent)

  return (
    <div>
      {/* Summary */}
      <div data-chart-area className="card p-5 mb-4">
        <StatCard
          label={`${MONTHS_LONG[month - 1]} vs ${MONTHS_LONG[prevMonth - 1]}${periode}`}
          value={currentTotal}
          delta={`${diff > 0 ? '+' : ''}${euro(diff)} (${diff > 0 ? '+' : ''}${diffPct}%)`}
          deltaTone={diff > 0 ? 'red' : 'green'}
          deltaOpacity={0.7}
          deltaMargin="mt-1"
        />

        {/* Comparison bars */}
        <div className="mt-4 space-y-2">
          <div className="flex items-center gap-3">
            <span className="text-[11px] w-12 text-right" style={{ color: 'var(--color-muted)' }}>{MONTHS_LONG[month - 1].slice(0, 3)}</span>
            <div className="flex-1 h-[8px] rounded-full" style={{ background: 'var(--color-surface-2)' }}>
              <div className="h-full rounded-full transition-all duration-500" style={{ width: `${(currentTotal / maxSpent) * 100}%`, background: 'var(--color-accent)' }} />
            </div>
            <span className="text-[11px] font-bold tabular-nums w-16 text-right" style={{ color: 'var(--color-text)' }}>{euro(currentTotal)}</span>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-[11px] w-12 text-right" style={{ color: 'var(--color-muted)' }}>{MONTHS_LONG[prevMonth - 1].slice(0, 3)}</span>
            <div className="flex-1 h-[8px] rounded-full" style={{ background: 'var(--color-surface-2)' }}>
              <div className="h-full rounded-full transition-all duration-500" style={{ width: `${(prevTotal / maxSpent) * 100}%`, background: 'var(--color-muted)' }} />
            </div>
            <span className="text-[11px] font-bold tabular-nums w-16 text-right" style={{ color: 'var(--color-muted)' }}>{euro(prevTotal)}</span>
          </div>
        </div>
      </div>

      {/* Per-category comparison */}
      <div className="card overflow-hidden">
        {compared.map((cat, i) => {
          const color = colors[cat.key] ?? '#8E8E93'
          const catDiff = cat.currentSpent - cat.prevSpent
          const catMax = Math.max(cat.currentSpent, cat.prevSpent, 1)

          return (
            <div
              key={cat.key}
              className="px-4 py-3"
              style={i < compared.length - 1 ? { borderBottom: '1px solid var(--color-border)' } : {}}
            >
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2">
                  <span className="text-base">{cat.icon}</span>
                  <span className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>{cat.label}</span>
                </div>
                <span className={`text-xs font-bold tabular-nums ${catDiff > 0 ? 'text-red' : catDiff < 0 ? 'text-green' : 'text-muted'}`}>
                  {catDiff > 0 ? '+' : ''}{euro(catDiff)}
                </span>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <div className="flex-1 h-[5px] rounded-full" style={{ background: 'var(--color-surface-2)' }}>
                    <div className="h-full rounded-full" style={{ width: `${(cat.currentSpent / catMax) * 100}%`, backgroundColor: color }} />
                  </div>
                  <span className="text-[10px] font-semibold tabular-nums w-14 text-right" style={{ color: 'var(--color-text)' }}>{euro(cat.currentSpent)}</span>
                </div>
                <div className="flex items-center gap-2">
                  <div className="flex-1 h-[5px] rounded-full" style={{ background: 'var(--color-surface-2)' }}>
                    <div className="h-full rounded-full" style={{ width: `${(cat.prevSpent / catMax) * 100}%`, backgroundColor: color, opacity: 0.35 }} />
                  </div>
                  <span className="text-[10px] tabular-nums w-14 text-right" style={{ color: 'var(--color-muted)' }}>{euro(cat.prevSpent)}</span>
                </div>
              </div>
            </div>
          )
        })}
      </div>

      {compared.length === 0 && (
        <div className="text-center text-muted py-12 text-sm">Geen uitgaven om te vergelijken</div>
      )}
    </div>
  )
}
