import { Bar } from 'react-chartjs-2'
import {
  Chart as ChartJS,
  BarElement,
  LinearScale,
  CategoryScale,
  Tooltip,
} from 'chart.js'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../db/db'
import { isSpending } from '../../utils/spending'
import { weekdagTotalen } from '../../utils/chartMath'
import { useCategories } from '../../hooks/useCategories'
import { euro, euroCompact } from '../../utils/formatters'
import { tooltipTheme, tickTheme, gridTheme } from '../../utils/theme'
import { StatCard } from '../ui/StatCard'
import { DAYS_NL } from '../../constants/categories'

ChartJS.register(BarElement, LinearScale, CategoryScale, Tooltip)

export function WeekdayChart({ year, month }) {
  const prefix = `${year}-${String(month).padStart(2, '0')}`
  const { catMap, getByRole } = useCategories()
  const transferKey = getByRole('transfer')?.key ?? null

  const txs = useLiveQuery(
    () => db.transactions
      .where('date').startsWith(prefix)
      .filter(t => isSpending(t, catMap, transferKey))
      .toArray(),
    [prefix, catMap, transferKey]
  )

  if (!txs) return <div className="flex items-center justify-center h-40 text-muted text-sm">Laden…</div>

  // Netto per weekdag (retouren verlagen), datum lokaal geparset.
  const { totals: dayTotals, counts: dayCounts, duurste: maxDay, goedkoopste: minDay } = weekdagTotalen(txs, catMap, transferKey)
  const total = dayTotals.reduce((s, v) => s + v, 0)

  const accentColor = getComputedStyle(document.documentElement).getPropertyValue('--color-accent').trim() || '#1E3A5F'

  const chartData = {
    labels: DAYS_NL,
    datasets: [{
      data: dayTotals,
      backgroundColor: dayTotals.map((_, i) => i === maxDay ? accentColor : accentColor + '40'),
      borderRadius: 8,
      borderSkipped: false,
    }],
  }

  const options = {
    responsive: true,
    maintainAspectRatio: true,
    aspectRatio: 1.8,
    animation: false,
    plugins: {
      legend: { display: false },
      tooltip: {
        ...tooltipTheme(),
        callbacks: {
          title: items => DAYS_NL[items[0].dataIndex],
          label: ctx => `${euro(ctx.parsed.y)} (${dayCounts[ctx.dataIndex]} transacties)`,
        },
      },
    },
    scales: {
      x: {
        ticks: tickTheme(),
        grid: { display: false },
        border: { display: false },
      },
      y: {
        ticks: {
          ...tickTheme(),
          callback: v => euroCompact(v),
          maxTicksLimit: 5,
        },
        grid: gridTheme(),
        border: { display: false },
      },
    },
  }

  return (
    <div>
      <div className="card p-5 mb-4">
        <StatCard label="Totaal uitgegeven" value={total} delta={maxDay == null ? 'Nog geen uitgaven' : `Duurste dag: ${DAYS_NL[maxDay]}`} />
        <div className="flex justify-between mt-3">
          <span className="text-[11px] tabular-nums" style={{ color: 'var(--color-muted)' }}>
            {txs.length} transacties
          </span>
          <span className="text-[11px] tabular-nums" style={{ color: 'var(--color-muted)' }}>
            Goedkoopste: {minDay == null ? '—' : DAYS_NL[minDay]}
          </span>
        </div>
      </div>

      <div data-chart-area className="card p-4 mb-4">
        <Bar data={chartData} options={options} />
      </div>

      {/* Day breakdown */}
      <div className="card overflow-hidden">
        {DAYS_NL.map((day, i) => {
          const pct = total > 0 ? (dayTotals[i] / total) * 100 : 0
          return (
            <div
              key={day}
              className="flex items-center gap-3 px-4 py-2.5 relative overflow-hidden"
              style={i < 6 ? { borderBottom: '1px solid var(--color-border)' } : {}}
            >
              <div className="absolute inset-y-0 left-0" style={{ width: `${Math.max(pct, 1)}%`, backgroundColor: accentColor, opacity: 0.06 }} />
              <span className="text-sm font-semibold w-6 relative" style={{ color: i === maxDay ? accentColor : 'var(--color-text)' }}>{day}</span>
              <div className="flex-1 relative">
                <div className="h-[4px] rounded-full" style={{ background: 'var(--color-surface-2)' }}>
                  <div className="h-full rounded-full" style={{ width: `${pct}%`, backgroundColor: accentColor, opacity: i === maxDay ? 1 : 0.4 }} />
                </div>
              </div>
              <span className="text-sm font-bold tabular-nums relative" style={{ color: 'var(--color-text)' }}>{euro(dayTotals[i])}</span>
              <span className="text-[10px] tabular-nums w-8 text-right relative" style={{ color: 'var(--color-muted)' }}>{Math.round(pct)}%</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
