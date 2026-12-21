import { useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../db/db'
import { TransactionListSheet } from '../transactions/TransactionListSheet'
import { euro, fmtDate } from '../../utils/formatters'
import { looseRows } from '../../utils/balanceChain'
import { useBalanceChain, useHealthCheck } from '../../hooks/useBalanceChain'

function maskAccount(iban) {
  const s = String(iban ?? '')
  return s.length > 8 ? `…${s.slice(-4)}` : s || 'onbekende rekening'
}

const plusMin = n => `${n >= 0 ? '+' : '−'}${euro(Math.abs(n))}`

/**
 * Ketencontrole: sluiten de banksaldi uit de import op elkaar aan? Per
 * rekening de periode die gecontroleerd is en, als er een gat zit, tussen
 * welke twee dagen en voor welk bedrag. Zie utils/balanceChain.js.
 */
export function BalanceChainCard() {
  const data = useBalanceChain()
  const [gat, setGat] = useState(null)   // { account, breuk } waarvan de losse regels openstaan
  // Regels zonder saldo in de periode van het gekozen gat.
  const losInGat = useLiveQuery(async () => {
    if (!gat) return []
    const txs = await db.transactions.where('date').between(gat.breuk.from, gat.breuk.to, true, true).toArray()
    return looseRows(txs).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (b.id ?? 0) - (a.id ?? 0)))
  }, [gat?.breuk.from, gat?.breuk.to], [])

  if (data === null) return <div className="card p-4 text-sm text-muted">Laden…</div>

  if (!data.accounts.length) {
    return (
      <div className="card p-4">
        <p className="text-sm font-semibold">Ketencontrole</p>
        <p className="text-xs text-muted mt-1">
          Nog niets om na te rekenen. Importeer een bankbestand met saldo per regel (ABN AMRO, ING, Rabobank of Revolut);
          dan controleert de app of elk saldo volgt uit het vorige.
        </p>
      </div>
    )
  }

  return (
    <>
      <div className="card overflow-hidden">
        <div className="px-4 pt-3 pb-2">
          <p className="text-sm font-semibold">Ketencontrole</p>
          <p className="text-xs text-muted mt-0.5">
            Elke bankregel draagt het saldo ná die boeking. Volgt elk saldo uit het vorige, dan ontbreekt er niets en staat er niets dubbel.
          </p>
        </div>
        <div className="divide-y divide-border" style={{ borderTop: '1px solid var(--color-border)' }}>
          {data.accounts.map(a => {
            const open = a.breaks.filter(b => !b.explained)
            const verklaard = a.breaks.length - open.length
            return (
              <div key={a.account} className="px-4 py-3">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-sm">{maskAccount(a.account)}</span>
                  <span className={`text-xs font-semibold ${a.ok ? 'text-green' : 'text-orange'}`}>
                    {a.ok ? '✓ sluit' : `${open.length} ${open.length === 1 ? 'gat' : 'gaten'}`}
                  </span>
                </div>
                <div className="text-[11px] text-muted mt-0.5">
                  {a.count} bankregels · {fmtDate(a.firstDate)} t/m {fmtDate(a.lastDate)} · eindsaldo {euro(a.endBalance)}
                </div>
                {!a.ok && (
                  <div className="text-[11px] text-muted mt-0.5">
                    Sluit zonder gaten vanaf {fmtDate(a.closedSince)}.
                  </div>
                )}
                {verklaard > 0 && (
                  <div className="text-[11px] text-muted mt-0.5">
                    {verklaard} {verklaard === 1 ? 'onderbreking is' : 'onderbrekingen zijn'} verklaard door regels zonder saldo.
                  </div>
                )}
                {open.map(b => (
                  <button
                    key={`${b.from}-${b.to}-${b.expected}`}
                    onClick={() => setGat({ account: a.account, breuk: b })}
                    className="w-full text-left mt-2 rounded-xl px-3 py-2"
                    style={{ background: 'var(--color-surface-2)' }}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="text-xs" style={{ color: 'var(--color-text)' }}>
                        {b.from === b.to ? fmtDate(b.to) : `${fmtDate(b.from)} → ${fmtDate(b.to)}`}
                      </span>
                      <span className="text-sm font-semibold tabular-nums text-orange">{plusMin(b.unexplained)}</span>
                    </div>
                    <div className="text-[11px] text-muted mt-0.5">
                      Bank {plusMin(b.diff)}
                      {b.looseCount > 0 && ` · app ${plusMin(b.looseNet)} in ${b.looseCount} ${b.looseCount === 1 ? 'regel' : 'regels'} zonder saldo`}
                      {' ›'}
                    </div>
                    <div className="text-[11px] text-muted">
                      {b.unexplained > 0
                        ? 'Bij de bank kwam er meer bij (of ging er minder af) dan in de app staat: er ontbreekt een bijschrijving, of een uitgave staat dubbel.'
                        : 'Bij de bank ging er meer af (of kwam er minder bij) dan in de app staat: er ontbreekt een uitgave, of een bijschrijving staat dubbel.'}
                    </div>
                  </button>
                ))}
              </div>
            )
          })}
        </div>
        {!data.ok && (
          <p className="px-4 py-3 text-[11px] text-muted" style={{ borderTop: '1px solid var(--color-border)' }}>
            Oplossen: importeer het bankbestand van die periode opnieuw. Wat al in de app staat wordt niet dubbel toegevoegd,
            maar krijgt het banksaldo erbij; wat ontbrak komt als nieuwe regel in de review.
          </p>
        )}
      </div>

      {gat && (
        <TransactionListSheet
          onClose={() => setGat(null)}
          title="Regels zonder saldo in deze periode"
          subtitle={`${fmtDate(gat.breuk.from)} t/m ${fmtDate(gat.breuk.to)} · nog ${plusMin(gat.breuk.unexplained)} te verklaren`}
          transactions={losInGat}
          emptyText="Geen regels zonder saldo in deze periode"
        />
      )}
    </>
  )
}

/**
 * Gezondheidscheck: gegevens die niet kunnen kloppen en verwijzingen die
 * nergens meer heen wijzen. Zie utils/healthCheck.js.
 */
export function HealthCheckCard() {
  const bevindingen = useHealthCheck()
  const [open, setOpen] = useState(null)

  if (bevindingen === null) return <div className="card p-4 text-sm text-muted">Laden…</div>

  return (
    <>
      <div className="card overflow-hidden">
        <div className="px-4 pt-3 pb-2">
          <p className="text-sm font-semibold">Gezondheidscheck</p>
          <p className="text-xs text-muted mt-0.5">
            Zoekt naar bedragen en datums die niet kunnen, transacties zonder bestaande categorie, losse verwijzingen en mogelijke dubbelen.
          </p>
        </div>
        {bevindingen.length === 0 ? (
          <div className="px-4 py-3 text-sm text-green font-semibold" style={{ borderTop: '1px solid var(--color-border)' }}>
            ✓ Niets gevonden
          </div>
        ) : (
          <div className="divide-y divide-border" style={{ borderTop: '1px solid var(--color-border)' }}>
            {bevindingen.map(b => {
              const tikbaar = b.transactions.length > 0
              const Rij = tikbaar ? 'button' : 'div'
              return (
                <Rij key={b.key} {...(tikbaar ? { onClick: () => setOpen(b) } : {})} className="w-full text-left px-4 py-3 flex items-start gap-3">
                  <span className="text-base leading-5">{b.severity === 'fout' ? '⛔' : '⚠️'}</span>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm">{b.label}</div>
                    <div className="text-[11px] text-muted mt-0.5">{b.detail}</div>
                  </div>
                  <span className="text-sm font-semibold tabular-nums shrink-0">{b.count}{tikbaar ? ' ›' : ''}</span>
                </Rij>
              )
            })}
          </div>
        )}
      </div>

      {open && (
        <TransactionListSheet
          onClose={() => setOpen(null)}
          title={open.label}
          subtitle={open.detail}
          transactions={[...open.transactions].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))}
          emptyText="Niets meer gevonden"
        />
      )}
    </>
  )
}
