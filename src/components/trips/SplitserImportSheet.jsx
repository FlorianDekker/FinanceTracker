import { useCallback, useMemo, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { Sheet } from '../ui/Sheet'
import { db } from '../../db/db'
import { useCategories } from '../../hooks/useCategories'
import { importSplitserRows, setSplitserName, useSplitserName, useTripItems } from '../../hooks/useTrips'
import { takeFile } from '../../utils/fileInput'
import { extractPdfText } from '../../utils/receipts/pdfText'
import { categorizeWithLearning } from '../../utils/categorizer'
import { checkMyShare, diffSplitserRows, parseSplitserPdf, totalShareOf } from '../../utils/trips/splitser'
import { matchedIdsOf } from '../../utils/trips/costs'
import { findTripCategory, pickTripCategory } from '../../utils/trips/subcategory'
import { euro, fmtDate } from '../../utils/formatters'

/**
 * Splitser-settlement (PDF) inlezen bij een vakantie.
 *
 * Drie stappen: bestand kiezen → controleren (naam, aantal regels, de twee
 * controlegetallen uit de PDF, en bij een tweede import wat er nieuw is, wat
 * blijft en wat verdwijnt) → importeren. Bestaande regels houden hun categorie
 * en hun koppeling met de bank, nieuwe komen erbij; verdwijnen er regels, dan
 * vraagt de app eerst bevestiging.
 */
export function SplitserImportSheet({ trip, onClose }) {
  const { catMap, allCategories, getByRole } = useCategories()
  const opgeslagenNaam = useSplitserName()
  const userRules = useLiveQuery(() => db.rules.toArray(), [], [])
  const bestaandeRegels = useTripItems(trip.id)

  const [bezig, setBezig] = useState(false)
  const [error, setError] = useState(null)
  const [parsed, setParsed] = useState(null)
  const [bestand, setBestand] = useState('')
  const [naam, setNaam] = useState(null)
  const [resultaat, setResultaat] = useState(null)

  const mijnNaam = naam ?? trip.splitser?.myName ?? opgeslagenNaam

  const vakantieCat = useMemo(() => findTripCategory(allCategories), [allCategories])

  const byRole = useMemo(() => ({
    uncategorized: getByRole('uncategorized'),
    transfer: getByRole('transfer'),
    income: getByRole('income'),
  }), [getByRole])

  const isActiveKey = useCallback(key => !!catMap[key] && !catMap[key].archived, [catMap])

  async function kiesBestand(e) {
    setError(null)
    let file
    try {
      file = await takeFile(e)
    } catch (err) {
      setError(err.message)
      return
    }
    if (!file) return
    setBezig(true)
    let fase = 'lezen'
    try {
      const buffer = await file.arrayBuffer()
      // Een .txt met dezelfde tekst mag ook: handig om een export te controleren.
      const tekst = /\.pdf$/i.test(file.name)
        ? (await extractPdfText(buffer)).text
        : new TextDecoder().decode(buffer)
      fase = 'verwerken'
      const uit = parseSplitserPdf(tekst)
      if (!uit.rows.length) {
        setError('Geen uitgaven gevonden. Is dit het "Settlement"-bestand uit Splitser?')
      } else {
        setParsed(uit)
        setBestand(file.name)
        if (!uit.members.includes(mijnNaam)) setNaam(uit.members[0] ?? mijnNaam)
      }
    } catch (err) {
      // Welke stap ging mis? Dat scheelt gokken als het op een telefoon gebeurt.
      const kop = fase === 'lezen' ? 'De PDF kon niet worden gelezen' : 'De tekst kon niet worden verwerkt'
      // De eerste regel van de stack wijst naar de plek in de (gebundelde) code;
      // op een telefoon is dat de enige manier om te zien wáár het misging.
      const waar = String(err?.stack ?? '').split('\n').find(r => /@|at /.test(r) && /\.m?js/.test(r))
      setError(`${kop}: ${err?.message ?? err}${waar ? ` — ${waar.trim().slice(0, 160)}` : ''}`)
    } finally {
      setBezig(false)
    }
  }

  // Wat doet deze import met wat er al staat? Pas na het lezen bekend.
  const diff = useMemo(() => {
    if (!parsed || !bestaandeRegels) return null
    const d = diffSplitserRows(bestaandeRegels, parsed.rows)
    const verdwijnt = bestaandeRegels.filter(r => d.toRemove.includes(r.id))
    return { ...d, verdwijnt }
  }, [parsed, bestaandeRegels])

  async function importeer() {
    const weg = diff?.verdwijnt ?? []
    if (weg.length) {
      const metWerk = weg.filter(r => matchedIdsOf(r).length > 0).length
      if (!window.confirm(
        `${weg.length} ${weg.length === 1 ? 'regel staat' : 'regels staan'} niet meer in dit bestand en ${weg.length === 1 ? 'verdwijnt' : 'verdwijnen'}, ` +
        `met hun categorie${metWerk ? ` en ${metWerk === 1 ? 'één bankkoppeling' : `${metWerk} bankkoppelingen`}` : ''}. Doorgaan?`
      )) return
    }
    setBezig(true)
    setError(null)
    try {
      await setSplitserName(mijnNaam)
      const uit = await importSplitserRows(trip.id, {
        confirmRemoval: weg.length > 0,
        rows: parsed.rows,
        myName: mijnNaam,
        fileName: bestand,
        categorize: async row => {
          const r = await categorizeWithLearning(row.description, row.amount, 'debit', '', byRole, {
            isActiveKey: Object.keys(catMap).length ? isActiveKey : undefined,
            rules: userRules ?? [],
          })
          // Op reis is alles Vakantie; de subcategorie doet het werk. Alleen
          // wat de app eerder van jóu leerde mag daarbuiten vallen.
          return pickTripCategory(r, { cat: vakantieCat, description: row.description })
        },
      })
      setResultaat(uit)
    } catch (err) {
      setError(err?.message ?? 'Importeren is niet gelukt.')
    } finally {
      setBezig(false)
    }
  }

  const controle = parsed ? checkMyShare(parsed, mijnNaam) : null
  const buitenPeriode = parsed && trip.from && trip.to && (parsed.from < trip.from || parsed.to > trip.to)

  return (
    <Sheet
      open
      onClose={onClose}
      title="Splitser importeren"
      subtitle={trip.name}
      maxHeight="85vh"
      bodyClassName="p-4"
      footer={resultaat ? (
        <button onClick={onClose} className="w-full btn-accent rounded-2xl py-3 text-base">Klaar</button>
      ) : parsed ? (
        <button
          onClick={importeer}
          disabled={bezig || !diff}
          className="w-full btn-accent rounded-2xl py-3 text-base disabled:opacity-40"
        >
          {bezig ? 'Importeren…'
            : diff?.verdwijnt.length ? `Importeren · ${diff.verdwijnt.length} verdwijnen`
            : `${parsed.rows.length} regels importeren`}
        </button>
      ) : null}
    >
      {error && <p className="text-xs text-red mb-3">{error}</p>}

      {resultaat ? (
        <div className="text-center py-6">
          <div className="text-4xl mb-2">✅</div>
          <p className="text-sm font-semibold mb-1">
            {resultaat.added} nieuw · {resultaat.kept} bijgewerkt
            {resultaat.removed > 0 && ` · ${resultaat.removed} verdwenen`}
          </p>
          <p className="text-xs text-muted px-6">
            Jouw aandeel: {euro(totalShareOf(parsed.rows, mijnNaam))}. Regels die jij voorschoot zijn
            automatisch aan je banktransacties gekoppeld; controleer ze bij Regels.
          </p>
        </div>
      ) : !parsed ? (
        <>
          {/* Label om de input heen (zelfde patroon als de bankimport): op iOS
              opent dat betrouwbaarder dan een input via een ref aanklikken. */}
          <label
            className={`w-full btn-accent rounded-2xl py-3.5 text-base flex items-center justify-center cursor-pointer ${bezig ? 'opacity-40' : ''}`}
          >
            {bezig ? 'Lezen…' : '📄 Kies het Splitser-bestand'}
            <input
              type="file"
              accept=".pdf,application/pdf,.txt,text/plain"
              onChange={kiesBestand}
              className="hidden"
            />
          </label>
          <p className="text-xs text-muted mt-3">
            In Splitser: open de groep → Settlement → deel als PDF. De app leest de uitgaven,
            de verdeling en de controlegetallen ("Total spent" en de balans per lid).
          </p>
          {!vakantieCat && (
            <p className="text-xs text-orange mt-2">
              Er is geen categorie Vakantie: de regels krijgen dan de categorie die de app herkent,
              zonder vakantie-subcategorie.
            </p>
          )}
          {Array.isArray(trip.splitser?.imported) && trip.splitser.imported.length > 0 && (
            <p className="text-xs text-muted mt-3">
              Eerder geïmporteerd: {trip.splitser.imported.map(i => i.fileName || 'bestand').join(', ')}.
              Opnieuw importeren werkt bij: je categorieën blijven staan.
            </p>
          )}
        </>
      ) : (
        <>
          <div className="card p-3 mb-3">
            <div className="text-sm font-semibold">{parsed.name ?? 'Splitser'}</div>
            <div className="text-xs text-muted">
              {parsed.rows.length} regels · {euro(parsed.sumAmounts)} totaal
              {parsed.from && ` · ${fmtDate(parsed.from)} – ${fmtDate(parsed.to)}`}
            </div>
          </div>

          <div className="text-[10px] font-semibold uppercase tracking-widest mb-1" style={{ color: 'var(--color-muted)' }}>
            Wie ben jij?
          </div>
          <div className="flex flex-wrap gap-2 mb-3">
            {parsed.members.map(lid => (
              <button
                key={lid}
                onClick={() => setNaam(lid)}
                className={`rounded-full px-3 py-1.5 text-xs font-semibold ${lid === mijnNaam ? 'btn-accent' : 'text-muted'}`}
                style={lid === mijnNaam ? undefined : { background: 'var(--color-surface-2)' }}
              >
                {lid}
              </button>
            ))}
          </div>

          <div className="card p-3 space-y-1 text-xs">
            <Regel
              ok={parsed.totalSpent == null || Math.abs(parsed.totalSpent - parsed.sumAmounts) <= 0.01}
              tekst={parsed.totalSpent == null
                ? 'Geen "Total spent" gevonden om tegen te controleren'
                : `Total spent ${euro(parsed.totalSpent)} klopt met de regels`}
            />
            <Regel
              ok={controle.ok}
              tekst={controle.expected == null
                ? `Jouw aandeel: ${euro(controle.actual)} (geen balans om tegen te controleren)`
                : `Jouw aandeel ${euro(controle.actual)} klopt met de balans (${euro(controle.expected)})`}
            />
            {buitenPeriode && (
              <Regel ok={false} tekst="Sommige regels vallen buiten de periode van deze vakantie" />
            )}
          </div>

          {diff && (bestaandeRegels?.length ?? 0) > 0 && (
            <div className="card p-3 mt-3 text-xs">
              <div className="font-semibold mb-1">Ten opzichte van wat er al staat</div>
              <div className="text-muted">
                {diff.toAdd.length} nieuw · {diff.kept.length} {diff.kept.length === 1 ? 'blijft' : 'blijven'}
                {diff.kept.some(k => k.changed) && ` (${diff.kept.filter(k => k.changed).length} met nieuwe omschrijving)`}
                {' · '}{diff.verdwijnt.length} {diff.verdwijnt.length === 1 ? 'verdwijnt' : 'verdwijnen'}
              </div>
              <div className="text-muted mt-1">Wat blijft houdt zijn categorie en bankkoppeling.</div>
              {diff.verdwijnt.length > 0 && (
                <ul className="mt-2 space-y-0.5 text-orange">
                  {diff.verdwijnt.map(r => (
                    <li key={r.id}>
                      − {fmtDate(r.date)} · {r.description} · {euro(r.amount)}
                      {matchedIdsOf(r).length > 0 && ' · gekoppeld aan de bank'}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {parsed.warnings.length > 0 && (
            <ul className="mt-3 space-y-1">
              {parsed.warnings.map((w, i) => (
                <li key={i} className="text-xs text-orange">⚠ {w}</li>
              ))}
            </ul>
          )}
        </>
      )}
    </Sheet>
  )
}

function Regel({ ok, tekst }) {
  return (
    <div className={`flex items-start gap-2 ${ok ? '' : 'text-orange'}`}>
      <span>{ok ? '✓' : '⚠'}</span>
      <span className="flex-1">{tekst}</span>
    </div>
  )
}
