import { useCallback, useMemo, useRef, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { parseBankFile, parseGenericCsv, BANK_LABELS } from '../utils/parsers'
import { categorizeWithLearning, SALARY_THRESHOLD } from '../utils/categorizer'
import { getExistingTransactions, splitDuplicates, saveImport } from '../utils/importHelpers'
import { koppelLosseAhBonnen } from '../utils/ah/sync'
import { markOwnTransfers, collectKnownAccounts } from '../utils/ownTransfers'
import { addOwnName, useOwnNames } from '../components/settings/OwnNamesSheet'
import { withRecentHistory } from '../utils/merchantLearning'
import { euro, fmtDate, fmtTimestamp } from '../utils/formatters'
import { useCategories } from '../hooks/useCategories'
import { PageWrapper } from '../components/layout/PageWrapper'
import { CategoryPicker } from '../components/categories/CategoryPicker'
import { Sheet } from '../components/ui/Sheet'
import { SwipeToSkipRow } from '../components/ui/SwipeToSkipRow'
import { ColumnMapperSheet } from '../components/import/ColumnMapperSheet'
import { headerSignature, getMapping, saveMapping } from '../utils/csvMappings'
import { amountsMatch, claimStatusOf } from '../utils/claims'
import { closeBatchWithPayout, useSubmittedBatches } from '../hooks/useClaims'
import { db } from '../db/db'
import { Link } from 'react-router-dom'
import { balanceChains } from '../utils/balanceChain'
import { takeFile } from '../utils/fileInput'

// Velden die alleen in het reviewscherm leven en niet in de database horen.
// `balance` en `account` horen er juist wel in: daar bouwen we later de
// saldo-grafiek en het filter per rekening op.
const REVIEW_ONLY_FIELDS = [
  'merchant', 'confidence', 'confidencePct', 'needsManual',
  'remi', 'source', 'eventCount', 'isRecurring', '_originalCategory',
  'raw', 'counterparty', '_rid', 'isOwnTransfer', 'ownTransferReason', 'bankType',
]

// Eén of twee regels per bank; bewust kort, de rest doet de kolommapper.
const EXPORT_HINTS = [
  { bank: 'ABN AMRO', hoe: 'Internetbankieren → Zelf regelen → Transacties downloaden. Kies Excel (.xls) of TXT/TAB.' },
  { bank: 'ING', hoe: 'Mijn ING → Overzichten → Downloaden. Kies CSV (puntkomma).' },
  { bank: 'Rabobank', hoe: 'Lukt Transacties downloaden → CSV niet (vaak alleen via de zakelijke adviseur)? Download dan het rekeningafschrift als PDF — dat werkt ook.' },
  { bank: 'bunq', hoe: 'App → rekening → Statements/Afschriften → CSV over de gewenste periode.' },
  { bank: 'Revolut', hoe: 'App → Meer → Afschriften → Excel/CSV, taal Engels.' },
  { bank: 'N26', hoe: 'Web-app → Transacties → Download → CSV.' },
]

const bankLabel = bank => (bank === 'custom' ? 'Eigen indeling' : (BANK_LABELS[bank] ?? 'Onbekend formaat'))

function stripReviewFields(tx) {
  const out = { ...tx }
  for (const field of REVIEW_ONLY_FIELDS) delete out[field]
  return out
}

export function ImportPage() {
  const { catMap, getByRole } = useCategories()
  const [step, setStep] = useState('upload') // upload | review | done
  const [pending, setPending] = useState([])
  // Stack van rijen die met een veeg-naar-links zijn overgeslagen (niet
  // opgeslagen); "Herstel" pakt de laatste terug op zijn oude plek.
  const [skipped, setSkipped] = useState([])
  const [saved, setSaved] = useState(0)
  const [editIdx, setEditIdx] = useState(null)
  const [error, setError] = useState(null)
  const [payoutIdx, setPayoutIdx] = useState(null)   // rij waarvoor je een batch kiest
  const [payoutHint, setPayoutHint] = useState(null)
  const [bron, setBron] = useState(null)     // { bank, warnings, count, skipped, note }
  const [mapper, setMapper] = useState(null) // openstaande kolommapper
  const [helpOpen, setHelpOpen] = useState(false)
  // Rijen die als "al in de app" zijn overgeslagen; per rij kun je ze toch
  // importeren. { tx, _did } met een stabiel id voor de key.
  const [duplicates, setDuplicates] = useState([])
  // Na het opslaan: hoeveel bestaande regels een saldo kregen, en of de
  // banksaldi op elkaar aansluiten (zie utils/balanceChain.js).
  const [naOpslaan, setNaOpslaan] = useState(null)
  const [dupOpen, setDupOpen] = useState(false)
  // Dubbeltik op Opslaan: de state zet de knop uit, de ref vangt de tweede
  // tik op die binnenkomt voordat React opnieuw heeft gerenderd.
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const forcingRef = useRef(new Set())        // _did's die nu "toch" geïmporteerd worden
  const nextRidRef = useRef(0)
  const knownAccountsRef = useRef(new Set())  // eigen rekeningen van de lopende import
  const submittedBatches = useSubmittedBatches()
  const showConfidence = useLiveQuery(() => db.settings.get('showConfidence').then(r => r?.value ?? false), [])
  const userRules = useLiveQuery(() => db.rules.toArray(), [], [])
  const csvMappings = useLiveQuery(() => db.settings.get('csvMappings').then(r => r?.value ?? {}), [], {})
  const salaryThreshold = useLiveQuery(
    () => db.settings.get('salaryThreshold').then(r => Number(r?.value) || SALARY_THRESHOLD), [], SALARY_THRESHOLD)
  const ownNames = useOwnNames()

  // De classificatie loopt async over honderden rijen; stabiele referenties
  // voorkomen dat elke render een nieuwe context maakt en handleFile opnieuw
  // wordt opgebouwd (stale closures tijdens het verwerken van een bestand).
  const byRole = useMemo(() => ({
    uncategorized: getByRole('uncategorized'),
    transfer: getByRole('transfer'),
    income: getByRole('income'),
  }), [getByRole])

  const isActiveKey = useCallback(key => {
    const cat = catMap[key]
    return !!cat && !cat.archived
  }, [catMap])

  // catMap is tijdens het laden leeg; dan zou alles naar de restbak vallen.
  const classifyOptions = useMemo(
    () => ({ isActiveKey: Object.keys(catMap).length ? isActiveKey : undefined, rules: userRules, salaryThreshold }),
    [catMap, isActiveKey, userRules, salaryThreshold]
  )

  // Categoriseer rijen en herken eigen overboekingen. Gebruikt voor de nieuwe
  // rijen van een import en voor een overgeslagen rij die je toch importeert.
  const prepareRows = useCallback(async (rows, knownAccounts) => {
    const withCats = await Promise.all(rows.map(async raw => {
      // De eigen export van de app heeft geen merchant maar wel een note.
      const tx = raw.merchant ? raw : { ...raw, merchant: raw.note ?? '' }
      if (tx.category && catMap[tx.category]) {
        // Rijen die hun categorie al meebrengen (eigen export) blijven zoals ze zijn.
        return {
          ...tx, subcategory: tx.subcategory ?? '', note: tx.note ?? tx.merchant,
          confidence: 'high', confidencePct: 100, needsManual: false,
          source: 'file', eventCount: 0, isRecurring: false, _originalCategory: tx.category,
        }
      }
      const { cat, sub, confidence, confidencePct, needsManual, source, eventCount, isRecurring } =
        await categorizeWithLearning(tx.merchant, tx.amount, tx.type, tx.remi, byRole, classifyOptions)
      return { ...tx, category: cat, subcategory: sub, confidence, confidencePct, needsManual, source, eventCount, isRecurring, _originalCategory: cat, note: tx.merchant }
    }))

    // Overboeking tussen eigen rekeningen? Dan telt hij nergens als inkomen of
    // uitgave: categorie wordt de overboekingsrol. `_originalCategory` blijft
    // staan op wat de gewone categorisering zou kiezen, zodat uitzetten in de
    // review (zie toggleOwnTransfer) daar precies op teruggrijpt.
    const transferKey = byRole.transfer?.key
    return markOwnTransfers(withCats, { knownAccounts, ownNames }).map(tx => (
      tx.isOwnTransfer && transferKey
        ? { ...tx, category: transferKey, subcategory: '', confidence: 'high', confidencePct: 100, needsManual: false, source: 'own-transfer' }
        : tx
    ))
  }, [byRole, catMap, classifyOptions, ownNames])

  // Dedup, categoriseer en toon het reviewscherm. `info` beschrijft waar de
  // rijen vandaan komen (bank, waarschuwingen) en komt boven de lijst te staan.
  const toReview = useCallback(async (parsed, info) => {
    const existing = await getExistingTransactions()
    const { fresh, duplicates: dubbel, matches } = splitDuplicates(parsed, existing)
    // Eigen rekeningen: alles wat al in de app staat plus alle rekeningen uit
    // dit bestand (ook die van de overgeslagen rijen).
    const knownAccounts = collectKnownAccounts(existing, parsed)
    // De recente leerhistorie één keer laden voor alle rijen samen.
    const prepared = await withRecentHistory(() => prepareRows(fresh, knownAccounts))

    knownAccountsRef.current = knownAccounts
    nextRidRef.current = prepared.length
    forcingRef.current = new Set()
    // Stabiel per rij, ook als je er later een aantal wegveegt (idx schuift dan op).
    setPending(prepared.map((tx, i) => ({ ...tx, _rid: i })))
    setSkipped([])
    // `enrich`: deze rij staat al in de app maar zonder banksaldo; bij opslaan
    // neemt de bestaande rij het saldo en de rekening uit het bestand over.
    setDuplicates(dubbel.map((tx, i) => ({ tx, _did: i, enrich: matches[i]?.enrich ?? null })))
    setDupOpen(false)
    setBron({ ...info, count: fresh.length })
    setStep('review')
  }, [prepareRows])

  // "Toch importeren" bij een als duplicaat overgeslagen rij: categoriseren
  // en achteraan de reviewlijst zetten.
  async function forceImport(did) {
    const item = duplicates.find(d => d._did === did)
    if (!item || forcingRef.current.has(did)) return
    forcingRef.current.add(did)
    let row
    try {
      [row] = await prepareRows([item.tx], knownAccountsRef.current)
    } catch (err) {
      forcingRef.current.delete(did)
      setError(`Toch importeren mislukt: ${err.message}`)
      return
    }
    const rid = nextRidRef.current++
    setDuplicates(d => d.filter(x => x._did !== did))
    setPending(p => [...p, { ...row, _rid: rid }])
  }

  const handleFile = useCallback(async e => {
    setError(null)
    setBron(null)
    let file
    try {
      file = await takeFile(e)     // kopieert eerst, leegt dan het veld (iOS)
    } catch (err) {
      setError(err.message)
      return
    }
    if (!file) return
    try {
      const isExcel = /\.(xls|xlsx)$/i.test(file.name)
      const isPdf = /\.pdf$/i.test(file.name)
      // PDF/Excel zijn binair: tekst lezen levert rommel op en hoort niet in
      // de kolommapper-fallback terecht te komen.
      const text = isExcel || isPdf ? null : await file.text()
      const { bank, transactions, warnings, tenNameVan } = await parseBankFile(file)

      if (transactions.length > 0) {
        await toReview(transactions, { bank, warnings, tenNameVan })
        return
      }
      if (isExcel) {
        setError('Geen transacties gevonden in dit Excel-bestand. Is dit de export van je bank?')
        return
      }
      if (isPdf) {
        setError(warnings[0] ?? 'Geen transacties gevonden in dit PDF-bestand.')
        return
      }

      // Geen parser die dit bestand aankan: kennen we deze kopregel al?
      const signature = headerSignature(text)
      const known = getMapping(csvMappings, signature)
      if (known) {
        const eigen = parseGenericCsv(text, known)
        if (eigen.transactions.length > 0) {
          await toReview(eigen.transactions, { bank: 'custom', warnings: eigen.warnings, note: 'Eigen indeling herkend' })
          return
        }
      }
      setMapper({ text, fileName: file.name, signature, initial: known, key: `${file.name}:${file.size}:${Date.now()}` })
    } catch (err) {
      setError(`Fout bij lezen bestand: ${err.message}`)
    }
  }, [csvMappings, toReview])

  // De gebruiker heeft in de kolommapper een indeling gekozen: toepassen,
  // bewaren onder de handtekening van de kopregel en door naar de review.
  async function applyMapping(mapping) {
    const { text, signature } = mapper
    setMapper(null)
    const { transactions, warnings } = parseGenericCsv(text, mapping)
    if (transactions.length === 0) {
      setError('Met deze indeling komen er geen transacties uit het bestand.')
      return
    }
    await db.settings.put({ key: 'csvMappings', value: saveMapping(csvMappings, signature, mapping) })
    await toReview(transactions, { bank: 'custom', warnings, note: 'Eigen indeling opgeslagen' })
  }

  async function handleSave() {
    const aanvullen = duplicates.map(d => d.enrich).filter(Boolean)
    if (savingRef.current || (pending.length === 0 && aanvullen.length === 0)) return
    savingRef.current = true
    setSaving(true)
    setError(null)
    try {
      const txs = pending.map(stripReviewFields)
      // Transacties en leergeschiedenis samen, in één Dexie-transactie. Hier
      // pas leren: een categorie die je in de review aanpast telt zo één keer
      // (als correctie, via _originalCategory), en niet als je nooit opslaat.
      const ids = await saveImport(txs, pending, aanvullen)
      // AH-bonnen die op deze bankregels wachtten nu meteen koppelen; mislukt dat, dan bij het openen.
      koppelLosseAhBonnen().catch(() => {})

      // Gekoppelde bulkbetalingen: klopt het bedrag precies, dan sluiten we de
      // batch hier meteen af. Wijkt het af, dan blijft hij openstaan en maak je
      // hem op het declaratiescherm af (daar kies je welke zijn afgekeurd).
      let openstaand = 0
      let mislukt = 0
      for (let i = 0; i < txs.length; i++) {
        const tx = txs[i]
        if (claimStatusOf(tx) !== 'payout' || tx.claimBatchId == null) continue
        const batch = (submittedBatches ?? []).find(b => b.id === tx.claimBatchId)
        if (batch && amountsMatch(tx.amount, batch.expectedTotal)) {
          // De transacties staan er al: lukt afsluiten niet, dan blijft de
          // batch open (en niet "Opslaan mislukt", want dan sla je dubbel op).
          try {
            await closeBatchWithPayout({ batchId: batch.id, transactionId: ids[i] })
          } catch {
            mislukt += 1
          }
        } else {
          openstaand += 1
        }
      }

      const hints = []
      if (openstaand) hints.push(`${openstaand} ${openstaand === 1 ? 'uitbetaling wijkt' : 'uitbetalingen wijken'} af van het verwachte bedrag — rond ze af bij Declaraties.`)
      if (mislukt) hints.push(`${mislukt} ${mislukt === 1 ? 'uitbetaling kon' : 'uitbetalingen konden'} niet automatisch aan de batch gekoppeld worden — koppel ze bij Declaraties.`)
      setPayoutHint(hints.length ? hints.join(' ') : null)
      // Sluiten de banksaldi nu op elkaar aan? Alleen tonen; een fout hierin
      // mag het opslaan niet alsnog als mislukt laten ogen.
      let keten = null
      try { keten = balanceChains(await db.transactions.toArray()) } catch { /* alleen informatief */ }
      setNaOpslaan({ aangevuld: aanvullen.length, keten })
      setSaved(txs.length)
      setStep('done')
    } catch (err) {
      setError(`Opslaan mislukt: ${err.message}`)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  // Veeg-naar-links in de review: rij niet opslaan, gewoon uit de lijst halen.
  // editIdx/payoutIdx zijn index-gebaseerd en verwijzen na het verwijderen
  // naar de verkeerde rij, dus die sluiten we voor de zekerheid.
  function skipRow(idx) {
    const tx = pending[idx]
    if (!tx) return
    setSkipped(s => [...s, { tx, idx }])
    setPending(p => p.filter((_, i) => i !== idx))
    setEditIdx(null)
    setPayoutIdx(null)
  }

  // Herstel: de laatst overgeslagen rij terug op (ongeveer) zijn oude plek.
  function undoSkip() {
    if (skipped.length === 0) return
    const last = skipped[skipped.length - 1]
    setSkipped(s => s.slice(0, -1))
    setPending(p => {
      const at = Math.min(last.idx, p.length)
      return [...p.slice(0, at), last.tx, ...p.slice(at)]
    })
  }

  // "eigen rekening"-label uitzetten: terug naar de categorie die de gewone
  // categorisering zou kiezen (staat nog in _originalCategory).
  function toggleOwnTransfer(idx) {
    setPending(p => p.map((t, i) => (
      i === idx ? { ...t, isOwnTransfer: false, category: t._originalCategory, subcategory: '', source: 'own-transfer-off' } : t
    )))
  }

  // 💼 in de review: markeer de rij als declaratie voor werk. claimStatus staat
  // niet in REVIEW_ONLY_FIELDS en gaat dus gewoon mee naar de database.
  function toggleClaim(idx) {
    setPending(p => p.map((t, i) => (
      i === idx ? { ...t, claimStatus: claimStatusOf(t) === 'open' ? null : 'open', claimBatchId: null } : t
    )))
  }

  // 💼 op een bijschrijving: dit is de bulkbetaling van werk voor één batch.
  function choosePayout(idx, batch) {
    setPending(p => p.map((t, i) => (
      i === idx ? { ...t, claimStatus: batch ? 'payout' : null, claimBatchId: batch?.id ?? null } : t
    )))
    setPayoutIdx(null)
  }

  // Alleen de rij aanpassen; leren gebeurt bij Opslaan (handleSave), waar
  // _originalCategory er een correctie van maakt.
  function handleCategoryChange(idx, category, subcategory) {
    const tx = pending[idx]
    setPending(p => p.map((t, i) => i === idx
      ? { ...t, category, subcategory, confidence: 'high', _originalCategory: tx._originalCategory, source: 'learned', eventCount: (tx.eventCount ?? 0) + 1 }
      : t
    ))
    setEditIdx(null)
  }

  // Terug naar het kiezen van een bestand (ook vanuit de review).
  function opnieuw() {
    setStep('upload'); setPending([]); setSkipped([]); setDuplicates([]); setBron(null); setError(null); setNaOpslaan(null)
  }

  if (step === 'done') {
    return (
      <PageWrapper title="Importeer">
        <div className="flex flex-col items-center justify-center py-20 gap-4">
          <div style={{ filter: 'drop-shadow(0 0 20px rgba(48, 209, 88, 0.4))' }}><span className="text-5xl">✅</span></div>
          <p className="text-lg font-semibold">
            {saved === 0 && naOpslaan?.aangevuld > 0 ? 'Banksaldi bijgewerkt' : `${saved} ${saved === 1 ? 'transactie' : 'transacties'} opgeslagen!`}
          </p>
          {naOpslaan?.aangevuld > 0 && (
            <p className="text-xs text-muted text-center px-8">
              {naOpslaan.aangevuld} bestaande {naOpslaan.aangevuld === 1 ? 'regel heeft' : 'regels hebben'} het banksaldo uit dit bestand gekregen.
            </p>
          )}
          {naOpslaan?.keten && naOpslaan.keten.checkedRows > 0 && (
            <Link to="/settings/balance" className={`text-xs text-center px-8 ${naOpslaan.keten.ok ? 'text-green' : 'text-orange'}`}>
              {naOpslaan.keten.ok
                ? '✓ De banksaldi sluiten op elkaar aan: er ontbreekt niets en er staat niets dubbel.'
                : `⚠ De banksaldi sluiten niet overal aan (${naOpslaan.keten.openBreaks} ${naOpslaan.keten.openBreaks === 1 ? 'gat' : 'gaten'}, ${euro(naOpslaan.keten.unexplained)}). Bekijk waar ›`}
            </Link>
          )}
          {payoutHint && <p className="text-xs text-orange text-center px-8">{payoutHint}</p>}
          <button onClick={opnieuw} className="text-green text-sm">Nog een bestand importeren</button>
        </div>
      </PageWrapper>
    )
  }

  if (step === 'review') {
    return (
      <PageWrapper>
        <div className="safe-top px-4 py-3 flex justify-between items-center" style={{ background: 'var(--color-bg)', borderBottom: '1px solid var(--color-border)' }}>
          <div className="min-w-0 pr-2">
            <div className="font-bold" style={{ color: 'var(--color-text)' }}>{pending.length} nieuwe transacties</div>
            <div className="text-xs text-muted truncate">
              {bankLabel(bron?.bank)}
              {duplicates.length > 0 && ` · ${duplicates.length} al in de app`}
              {' · tik een rij voor de categorie · veeg naar links om over te slaan'}
            </div>
            {skipped.length > 0 && (
              <div className="text-xs text-muted">
                {skipped.length} overgeslagen · <button onClick={undoSkip} className="text-green font-medium">Herstel</button>
              </div>
            )}
            <button
              onClick={() => { if (pending.length === 0 || window.confirm('Deze import afbreken? Er wordt niets opgeslagen.')) opnieuw() }}
              disabled={saving}
              className="text-xs text-blue font-medium mt-0.5"
            >
              ‹ Ander bestand
            </button>
          </div>
          <button onClick={handleSave} disabled={saving || (pending.length === 0 && !duplicates.some(d => d.enrich))} className="btn-accent text-sm rounded-lg px-4 py-2 disabled:opacity-40">
            {saving ? 'Opslaan…' : 'Opslaan'}
          </button>
        </div>

        {error && (
          <div role="alert" className="mx-4 mt-3 bg-red/20 border border-red rounded-lg p-3 text-sm text-red">{error}</div>
        )}

        {(bron?.note || bron?.warnings?.length > 0 || bron?.tenNameVan) && (
          <div className="px-4 py-2 text-[11px] text-muted" style={{ background: 'var(--color-surface-2)' }}>
            {bron.note && <div className="text-green">✓ {bron.note}</div>}
            {(bron.warnings ?? []).map((w, i) => <div key={i}>ℹ️ {w}</div>)}
            {bron.tenNameVan && !ownNames.some(n => n.toLowerCase() === bron.tenNameVan.toLowerCase()) && (
              <button onClick={() => addOwnName(bron.tenNameVan)} className="text-blue font-medium">
                🙋 "{bron.tenNameVan}" toevoegen aan Mijn namen (voor eigen overboekingen)
              </button>
            )}
          </div>
        )}

        <div className="divide-y divide-border">
          {pending.length === 0 && (
            <div className="px-4 py-10 text-center text-sm text-muted">
              {skipped.length === 0 && duplicates.length > 0
                ? `Alle ${duplicates.length} transacties uit dit bestand staan al in je app. Klopt er een niet? Importeer hem hieronder toch.${duplicates.some(d => d.enrich) ? ` Tik op Opslaan om ${duplicates.filter(d => d.enrich).length} bestaande regels het banksaldo uit dit bestand te geven; dan kan de app narekenen of er iets ontbreekt.` : ''}`
                : 'Alles overgeslagen — herstel een rij of kies een ander bestand.'}
            </div>
          )}
          {pending.map((tx, idx) => {
            const cat = catMap[tx.category]
            const isLowConf = tx.confidence === 'low'
            const isClaim = claimStatusOf(tx) === 'open'
            // Bij banken die een aparte tegenpartij meegeven is die vaak
            // informatiever dan de omschrijving; alleen tonen als hij afwijkt.
            const tegenpartij = tx.counterparty && tx.counterparty !== tx.merchant ? tx.counterparty : null
            return (
              <SwipeToSkipRow key={tx._rid ?? idx} onSkip={() => skipRow(idx)}>
                <div className="w-full flex items-center gap-2 px-4 py-3">
                  <button
                    onClick={() => setEditIdx(idx)}
                    className="flex-1 min-w-0 flex items-center gap-3 text-left"
                  >
                    <div className="text-left w-20 shrink-0">
                      <div className="text-xs text-muted">{fmtDate(tx.date)}</div>
                      <div className={`text-sm font-semibold ${tx.type === 'credit' ? 'text-green' : ''}`} style={tx.type !== 'credit' ? { color: 'var(--color-text)' } : {}}>
                        {tx.type === 'credit' ? '+' : '-'}{euro(tx.amount)}
                      </div>
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className={`text-sm ${editIdx === idx ? '' : 'truncate'}`}>{tx.merchant}</div>
                      {tx.remi && (
                        <div className={`text-xs text-muted ${editIdx === idx ? '' : 'truncate'}`}>{tx.remi}</div>
                      )}
                      {tegenpartij && (
                        <div className={`text-[11px] text-muted ${editIdx === idx ? '' : 'truncate'}`}>{tegenpartij}</div>
                      )}
                      {tx.needsManual && (
                        <div className="text-xs text-orange">⚠️ Voeg handmatige transactie toe</div>
                      )}
                      {tx.isOwnTransfer && (
                        <div className="text-[11px] text-blue">🔁 eigen rekening</div>
                      )}
                    </div>
                    <div className="text-right shrink-0">
                      <div className={`flex items-center justify-end gap-1 text-xs ${isLowConf ? 'text-orange' : 'text-green'}`}>
                        {isLowConf && (
                          <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-orange text-white text-[9px] font-bold leading-none">?</span>
                        )}
                        {cat?.icon} {cat?.label}
                      </div>
                      {tx.subcategory && (
                        <div className="text-[10px] text-muted">
                          {cat?.subs?.find(s => s.key === tx.subcategory)?.label}
                        </div>
                      )}
                      {showConfidence && tx.source === 'recurring' && (
                        <div className="text-[9px] text-green mt-0.5">🔄 Terugkerend · {tx.confidencePct}%</div>
                      )}
                      {showConfidence && tx.source === 'learned' && tx.eventCount > 0 && (
                        <div className={`text-[9px] mt-0.5 ${tx.confidencePct >= 70 ? 'text-blue' : 'text-orange'}`}>🧠 Geleerd ({tx.eventCount}x) · {tx.confidencePct}%</div>
                      )}
                      {showConfidence && tx.source === 'similar' && (
                        <div className="text-[9px] text-orange mt-0.5">🧠 Vergelijkbaar · {tx.confidencePct}%</div>
                      )}
                      {showConfidence && tx.source === 'rules' && (
                        <div className="text-[9px] text-muted mt-0.5">📋 Regel · {tx.confidencePct}%</div>
                      )}
                      {showConfidence && tx.source === 'unknown' && (
                        <div className="text-[9px] text-orange mt-0.5">❓ Onbekend</div>
                      )}
                    </div>
                  </button>
                  {tx.isOwnTransfer && (
                    <button
                      onClick={() => toggleOwnTransfer(idx)}
                      title="Toch geen eigen overboeking — gewone categorie teruggeven"
                      className="shrink-0 w-9 h-9 rounded-full flex items-center justify-center text-base"
                      style={{ background: 'var(--color-surface-2)' }}
                    >
                      🔁
                    </button>
                  )}
                  {tx.type === 'credit' && submittedBatches?.length > 0 && (
                    <button
                      onClick={() => setPayoutIdx(idx)}
                      aria-pressed={claimStatusOf(tx) === 'payout'}
                      title="Uitbetaling van een declaratie-batch"
                      className="shrink-0 w-9 h-9 rounded-full flex items-center justify-center text-base"
                      style={claimStatusOf(tx) === 'payout'
                        ? { background: 'var(--color-accent)' }
                        : { background: 'var(--color-surface-2)', opacity: 0.45 }}
                    >
                      💼
                    </button>
                  )}
                  {tx.type === 'debit' && (
                    <button
                      onClick={() => toggleClaim(idx)}
                      aria-pressed={isClaim}
                      title="Declaratie voor werk"
                      className="shrink-0 w-9 h-9 rounded-full flex items-center justify-center text-base"
                      style={isClaim
                        ? { background: 'var(--color-accent)' }
                        : { background: 'var(--color-surface-2)', opacity: 0.45 }}
                    >
                      💼
                    </button>
                  )}
                </div>
              </SwipeToSkipRow>
            )
          })}
        </div>

        {duplicates.length > 0 && (
          <div className="card overflow-hidden mx-4 my-4">
            <button
              onClick={() => setDupOpen(o => !o)}
              aria-expanded={dupOpen}
              className="w-full flex items-center gap-3 px-4 py-3 text-left"
            >
              <span className="text-xl">🗂️</span>
              <div className="flex-1 min-w-0">
                <div className="text-sm">{duplicates.length} overgeslagen: al in de app</div>
                <div className="text-xs text-muted">
                  Zelfde datum, bedrag en richting (en rekening) als een bestaande transactie
                  {duplicates.some(d => d.enrich) && ` · ${duplicates.filter(d => d.enrich).length} krijgen bij opslaan het banksaldo`}
                </div>
              </div>
              <span className="text-sm text-muted">{dupOpen ? '⌃' : '⌄'}</span>
            </button>
            {dupOpen && (
              <div className="divide-y divide-border" style={{ borderTop: '1px solid var(--color-border)' }}>
                {duplicates.map(({ tx, _did }) => (
                  <div key={_did} className="flex items-center gap-3 px-4 py-3">
                    <div className="w-20 shrink-0">
                      <div className="text-xs text-muted">{fmtDate(tx.date)}</div>
                      <div className={`text-sm font-semibold ${tx.type === 'credit' ? 'text-green' : ''}`} style={tx.type !== 'credit' ? { color: 'var(--color-text)' } : {}}>
                        {tx.type === 'credit' ? '+' : '-'}{euro(tx.amount)}
                      </div>
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-sm truncate">{tx.merchant || tx.note}</div>
                      {tx.account && <div className="text-[11px] text-muted truncate">{tx.account}</div>}
                    </div>
                    <button
                      onClick={() => forceImport(_did)}
                      disabled={saving}
                      className="shrink-0 text-xs text-green font-medium disabled:opacity-40"
                    >
                      Toch importeren
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <Sheet
          open={payoutIdx !== null}
          onClose={() => setPayoutIdx(null)}
          title="Uitbetaling van welke batch?"
          subtitle={payoutIdx !== null ? `${euro(pending[payoutIdx].amount)} op ${fmtDate(pending[payoutIdx].date)}` : undefined}
        >
          <div className="divide-y divide-border">
            {(submittedBatches ?? []).map(batch => (
              <button
                key={batch.id}
                onClick={() => choosePayout(payoutIdx, batch)}
                className="w-full flex items-center gap-3 px-4 py-3 text-left"
              >
                <span className="text-xl shrink-0">💼</span>
                <div className="flex-1 min-w-0">
                  <div className="text-sm truncate">{batch.name}</div>
                  <div className="text-[11px] text-muted">Ingediend {fmtTimestamp(batch.submittedAt)}</div>
                </div>
                <span className="text-sm font-semibold tabular-nums">{euro(batch.expectedTotal ?? 0)}</span>
              </button>
            ))}
            {payoutIdx !== null && claimStatusOf(pending[payoutIdx]) === 'payout' && (
              <button
                onClick={() => choosePayout(payoutIdx, null)}
                className="w-full px-4 py-3 text-left text-sm text-red"
              >
                Koppeling weghalen
              </button>
            )}
          </div>
        </Sheet>

        <CategoryPicker
          open={editIdx !== null}
          title={editIdx !== null ? pending[editIdx].merchant : 'Kies categorie'}
          subtitle={editIdx !== null ? pending[editIdx].remi : undefined}
          value={editIdx !== null ? pending[editIdx] : undefined}
          onSelect={(cat, sub) => handleCategoryChange(editIdx, cat, sub)}
          onClose={() => setEditIdx(null)}
        />
      </PageWrapper>
    )
  }

  return (
    <PageWrapper title="Importeer">
      <div className="p-4">
        <p className="text-sm text-muted mb-4">
          Exporteer je transacties bij je bank als CSV of Excel en kies het bestand hier.
        </p>

        {error && (
          <div className="bg-red/20 border border-red rounded-lg p-3 mb-4 text-sm text-red">
            {error}
          </div>
        )}

        <label className="block card border-2 border-dashed p-8 text-center cursor-pointer">
          <div className="text-4xl mb-3">📤</div>
          <div className="font-medium">Kies je bankbestand</div>
          <div className="text-xs text-muted mt-1">.csv, .txt, .tab, .xls, .xlsx of .pdf (Rabobank-afschrift)</div>
          <input
            type="file"
            accept=".csv,.txt,.tab,.xls,.xlsx,.pdf"
            className="hidden"
            onChange={handleFile}
          />
        </label>

        <div className="card overflow-hidden mt-4">
          <button
            onClick={() => setHelpOpen(o => !o)}
            aria-expanded={helpOpen}
            className="w-full flex items-center gap-3 px-4 py-3 text-left"
          >
            <span className="text-xl">❓</span>
            <div className="flex-1">
              <div className="text-sm">Hoe exporteer ik?</div>
              <div className="text-xs text-muted">Per bank in het kort</div>
            </div>
            <span className="text-sm text-muted">{helpOpen ? '⌃' : '⌄'}</span>
          </button>
          {helpOpen && (
            <div className="divide-y divide-border" style={{ borderTop: '1px solid var(--color-border)' }}>
              {EXPORT_HINTS.map(hint => (
                <div key={hint.bank} className="px-4 py-3">
                  <div className="text-sm">{hint.bank}</div>
                  <div className="text-xs text-muted mt-0.5">{hint.hoe}</div>
                </div>
              ))}
              <div className="px-4 py-3 text-xs text-muted">
                Andere bank? Kies het CSV-bestand gewoon: we vragen dan eenmalig welke kolom wat is.
              </div>
            </div>
          )}
        </div>
      </div>

      {mapper && (
        <ColumnMapperSheet
          key={mapper.key}
          open
          text={mapper.text}
          fileName={mapper.fileName}
          initial={mapper.initial}
          onApply={applyMapping}
          onClose={() => setMapper(null)}
        />
      )}
    </PageWrapper>
  )
}
