import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../db/db'
import { useBudgetStats } from '../../hooks/useBudgetStats'
import { useRecurring } from '../../hooks/useRecurring'
import { useToday } from '../../hooks/useToday'
import { euro } from '../../utils/formatters'
import { useCategories } from '../../hooks/useCategories'
import { volledigeMaanden } from '../../utils/budgetDrift'
import { gemiddeldePerCategorie, voorspelMaand } from '../../utils/forecast'
import { StatCard } from '../ui/StatCard'

// Zoveel voorgaande maanden vormen het gemiddelde waarmee we de eerste dagen dempen.
const HISTORIE_MAANDEN = 3

export function ForecastChart({ year, month }) {
  const stats = useBudgetStats(year, month)
  const { colors, catMap, getByRole } = useCategories()
  const transferKey = getByRole('transfer')?.key ?? null
  const today = useToday()
  const maand = `${year}-${String(month).padStart(2, '0')}`
  const huidig = today.iso.slice(0, 7)
  const isCurrentMonth = maand === huidig
  const daysInMonth = new Date(year, month, 0).getDate()
  // Verstreken dagen: lopende maand t/m vandaag, verleden alles, toekomst niets.
  const todayDay = isCurrentMonth ? today.day : maand < huidig ? daysInMonth : 0

  // Vaste lasten die deze maand nog komen (zelfde detectie als het dashboard).
  const { open } = useRecurring(maand)

  const historie = volledigeMaanden(HISTORIE_MAANDEN, maand)
  const gemiddelden = useLiveQuery(
    async () => gemiddeldePerCategorie(
      await db.transactions.where('date').between(`${historie[0]}-01`, `${historie[historie.length - 1]}-31`, true, true).toArray(),
      catMap, transferKey, historie,
    ),
    [historie[0], catMap, transferKey],
  )

  const expenses = stats.filter(c => c.type === 'expense')
  const totalSpent = expenses.reduce((s, c) => s + c.spent, 0)
  const totalBudget = expenses.reduce((s, c) => s + c.budget, 0)
  const voorspelling = voorspelMaand(expenses, { dag: todayDay, dagenInMaand: daysInMonth, open, gemiddelden: gemiddelden ?? new Map() })
  const predicted = voorspelling.total
  const predictedDiff = predicted - totalBudget
  const cats = voorspelling.cats.sort((a, b) => b.forecast - a.forecast)

  const maxForecast = Math.max(...cats.map(c => c.forecast), 1)

  return (
    <div>
      <div className="card p-5 mb-4">
        <StatCard
          label="Verwachte uitgaven einde maand"
          value={predicted}
          tone={predictedDiff > 0 ? 'red' : 'green'}
          delta={`${predictedDiff > 0 ? '+' : ''}${euro(predictedDiff)} vs budget`}
          deltaTone={predictedDiff > 0 ? 'red' : 'green'}
        />
        <div className="flex justify-between mt-3">
          <span className="text-[11px] tabular-nums" style={{ color: 'var(--color-muted)' }}>
            Nu: {euro(totalSpent)} (dag {todayDay})
          </span>
          <span className="text-[11px] tabular-nums" style={{ color: 'var(--color-muted)' }}>
            Budget: {euro(totalBudget)}
          </span>
        </div>
      </div>

      <div data-chart-area className="card overflow-hidden">
        <div className="px-4 py-2.5" style={{ borderBottom: '1px solid var(--color-border)' }}>
          <span className="text-xs font-semibold" style={{ color: 'var(--color-muted)' }}>Voorspelling per categorie</span>
        </div>
        {cats.map((cat, i) => {
          const color = colors[cat.key] ?? '#8E8E93'
          const barPct = Math.max((cat.forecast / maxForecast) * 100, 2)
          const budgetPct = cat.budget > 0 ? Math.round((cat.forecast / cat.budget) * 100) : null

          return (
            <div
              key={cat.key}
              className="px-4 py-3 relative overflow-hidden"
              style={i < cats.length - 1 ? { borderBottom: '1px solid var(--color-border)' } : {}}
            >
              <div className="absolute inset-y-0 left-0" style={{ width: `${barPct}%`, backgroundColor: color, opacity: 0.06 }} />
              <div className="flex items-center justify-between relative mb-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-base">{cat.icon}</span>
                  <span className="text-sm font-medium" style={{ color: 'var(--color-text)' }}>{cat.label}</span>
                </div>
                <span className={`text-sm font-bold tabular-nums ${cat.overBudget ? 'text-red' : ''}`} style={!cat.overBudget ? { color: 'var(--color-text)' } : {}}>
                  {euro(cat.forecast)}
                </span>
              </div>
              <div className="flex items-center gap-2 relative">
                <div className="flex-1 h-[4px] rounded-full" style={{ background: 'var(--color-surface-2)' }}>
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${Math.min(budgetPct ?? 0, 100)}%`,
                      backgroundColor: cat.overBudget ? 'var(--color-red)' : 'var(--color-green)',
                    }}
                  />
                </div>
                <span className="text-[10px] tabular-nums w-12 text-right" style={{ color: 'var(--color-muted)' }}>
                  {cat.budget > 0 ? `${budgetPct}%` : `Nu: ${euro(cat.spent)}`}
                </span>
              </div>
            </div>
          )
        })}
      </div>

      <div className="text-center text-muted text-xs mt-3">
        {maand < huidig
          ? 'Voorspelling is exacte eindstand (maand is voorbij)'
          : 'Vaste lasten: betaald + nog verwacht. Overige: tempo van deze maand, gemengd met het gemiddelde van de vorige drie maanden.'}
      </div>
    </div>
  )
}
