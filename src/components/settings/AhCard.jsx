import { useEffect, useState } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { AH_LOGIN_URL, AhError, getAhConfig, loginMetCode, ontkoppelAh, setAhProxyUrl } from '../../utils/ah/client'
import { ahResultaatTekst, getAhSyncState, setAhVanaf, standaardVanaf, syncAhBonnen, wisAhFout } from '../../utils/ah/sync'
import { fmtDate, fmtTimestamp } from '../../utils/formatters'

const veld = { fontSize: '16px', background: 'var(--color-surface-2)', color: 'var(--color-text)' }

/**
 * Instellingen → Bonnetjes & AI → Albert Heijn: kassabonnen ophalen uit de AH-app via een eigen
 * doorgeefluik. De tokens staan onder de settings-key `ahTokens`, die `isSecretSettingKey` uit
 * elke back-up weert. Uitleg: docs/ah-koppeling.md.
 */
export function AhCard({ onStatus }) {
  const config = useLiveQuery(getAhConfig, [], null)
  const staat = useLiveQuery(getAhSyncState, [], {})
  const [proxy, setProxy] = useState('')
  const [proxyFout, setProxyFout] = useState(null)
  const [code, setCode] = useState('')
  const [vanaf, setVanaf] = useState('')
  const [bezig, setBezig] = useState(null)   // 'login' | 'sync' | null
  const [voortgang, setVoortgang] = useState(null)

  // Het opgeslagen adres en de begindatum in de velden zetten zodra ze geladen zijn.
  const opgeslagenProxy = config?.proxyUrl ?? ''
  useEffect(() => { setProxy(opgeslagenProxy) }, [opgeslagenProxy])
  const opgeslagenVanaf = staat?.vanaf ?? ''
  useEffect(() => {
    if (opgeslagenVanaf) setVanaf(opgeslagenVanaf)
    else standaardVanaf().then(setVanaf)
  }, [opgeslagenVanaf])

  if (config === null) return <div className="card p-4 text-sm text-muted">Laden…</div>

  const melding = err => onStatus?.({ error: err instanceof AhError ? err.message : 'Er ging iets mis. Probeer het opnieuw.' })

  async function bewaarProxy() {
    try {
      setProxyFout(null)
      setProxy(await setAhProxyUrl(proxy))
    } catch (err) {
      setProxyFout(err.message)
    }
  }

  async function login() {
    setBezig('login')
    try {
      await loginMetCode(code)
      await wisAhFout()
      setCode('')
      onStatus?.({ success: 'Ingelogd bij AH. Tik op “Nu ophalen” voor je bonnen.' })
    } catch (err) {
      melding(err)
    } finally {
      setBezig(null)
    }
  }

  async function haalOp() {
    setBezig('sync')
    setVoortgang(null)
    try {
      if (vanaf && vanaf !== opgeslagenVanaf) await setAhVanaf(vanaf)
      const r = await syncAhBonnen({ opnieuw: true, onVoortgang: (klaar, totaal) => setVoortgang({ klaar, totaal }) })
      onStatus?.({ success: ahResultaatTekst(r) })
    } catch (err) {
      melding(err)
    } finally {
      setBezig(null)
      setVoortgang(null)
    }
  }

  async function ontkoppel() {
    if (!window.confirm('AH ontkoppelen? De login verdwijnt van dit toestel; opgehaalde bonnen blijven staan.')) return
    await ontkoppelAh()
    onStatus?.({ success: 'AH is ontkoppeld.' })
  }

  const heeftProxy = Boolean(config.proxyUrl)
  // AH heeft de login ingetrokken: het inlogveld weer tonen, ook al staat er nog een oud token.
  const loginVerlopen = config.gekoppeld && staat?.lastErrorSoort === 'auth'
  const toonLogin = !config.gekoppeld || loginVerlopen

  return (
    <section className="px-4 pt-4 pb-2">
      <div className="flex items-baseline justify-between mb-2">
        <h2 className="text-sm font-semibold">Albert Heijn</h2>
        <span className={`text-xs font-semibold ${loginVerlopen ? 'text-red' : config.gekoppeld ? 'text-green' : 'text-muted'}`}>
          {loginVerlopen ? 'Opnieuw inloggen' : config.gekoppeld ? '✓ Gekoppeld' : 'Niet gekoppeld'}
        </span>
      </div>
      <div className="card divide-y divide-border overflow-hidden">
        <div className="px-4 py-3 text-xs text-muted">
          Haalt je kassabonnen uit de AH-app op, met het product per regel, en koppelt elke bon aan de uitgave bij Albert Heijn
          met hetzelfde gepinde bedrag, zodra die in de app staat. Werkt alleen voor aankopen met je bonuskaart. Dit is geen officiële koppeling: AH kan hem
          zonder aankondiging laten stoppen.
        </div>

        {/* Stap 1: doorgeefluik */}
        <div className="px-4 py-3">
          <div className="text-sm mb-1">1. Doorgeefluik</div>
          <div className="text-[11px] text-muted mb-2">
            AH weigert verzoeken vanuit een browser. Zet één keer je eigen doorgeefluik op (zie docs/ah-koppeling.md in
            de repo) en plak hier het adres.
          </div>
          <input
            type="url"
            value={proxy}
            onChange={e => setProxy(e.target.value)}
            onBlur={bewaarProxy}
            aria-invalid={proxyFout ? true : undefined}
            aria-label="Adres van het doorgeefluik"
            autoComplete="off"
            placeholder="https://ft-ah.jouwnaam.workers.dev"
            className="w-full rounded-lg px-3 py-2"
            style={veld}
          />
          {proxyFout && <div className="text-xs text-red mt-1.5">{proxyFout}</div>}
        </div>

        {/* Stap 2: inloggen */}
        {toonLogin && (
          <div className="px-4 py-3">
            <div className="text-sm mb-1">{loginVerlopen ? 'Opnieuw inloggen' : '2. Inloggen'}</div>
            <ol className="text-[11px] text-muted mb-2 list-decimal pl-4 space-y-0.5">
              <li>Open op een computer de inlogpagina van AH met DevTools open (F12 → Network) en log in.</li>
              <li>De pagina blijft hangen. Zoek het verzoek <span className="font-mono">ingelogd?_rsc=…</span> en kopieer uit het antwoord de regel met <span className="font-mono">appie://login-exit?code=…</span></li>
              <li>Plak die hier en tik op Inloggen. De code werkt één keer en maar kort.</li>
            </ol>
            <a href={AH_LOGIN_URL} target="_blank" rel="noreferrer" className="inline-flex items-center text-xs font-semibold" style={{ color: 'var(--color-accent)', minHeight: 44 }}>
              Inlogpagina van AH openen ↗
            </a>
            <div className="flex gap-2 mt-2">
              <input
                type="text"
                value={code}
                onChange={e => setCode(e.target.value)}
                aria-label="Inlogcode van AH"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder="appie://login-exit?code=…"
                className="flex-1 min-w-0 rounded-lg px-3 py-2"
                style={veld}
              />
              <button
                onClick={login}
                disabled={!heeftProxy || !code.trim() || bezig != null}
                className="btn-accent rounded-lg px-4 text-sm font-semibold disabled:opacity-50"
                style={{ minHeight: 44 }}
              >
                {bezig === 'login' ? 'Bezig…' : 'Inloggen'}
              </button>
            </div>
            <div className="text-[11px] text-muted mt-1.5">
              De login blijft op dit toestel staan en wordt nooit in backups opgenomen.
            </div>
          </div>
        )}

        {/* Ophalen */}
        {config.gekoppeld && (
          <div className="px-4 py-3">
            <label className="flex items-center justify-between gap-3 mb-3">
              <span className="text-sm">Bonnen vanaf</span>
              <input
                type="date"
                value={vanaf}
                onChange={e => setVanaf(e.target.value)}
                className="rounded-lg px-3 py-2"
                style={veld}
              />
            </label>
            <button
              onClick={haalOp}
              disabled={bezig != null}
              className="w-full rounded-xl py-2.5 text-sm font-semibold disabled:opacity-50"
              style={{ background: 'var(--color-surface-2)', minHeight: 44 }}
            >
              {bezig === 'sync'
                ? (voortgang ? `Ophalen… ${voortgang.klaar} van ${voortgang.totaal}` : 'Ophalen…')
                : 'Nu ophalen'}
            </button>
            <div className="text-[11px] text-muted mt-2">
              {staat?.lastSyncAt
                ? `Laatst opgehaald op ${fmtTimestamp(staat.lastSyncAt)}. ${ahResultaatTekst(staat.lastResult)}`
                : 'Nog niet opgehaald.'}
              {' '}Daarna gaat het vanzelf bij het openen van de app, hooguit eens per zes uur
              {staat?.vanaf ? `, vanaf ${fmtDate(staat.vanaf)}.` : '.'}
            </div>
            {staat?.lastError && <div className="text-xs text-red mt-1.5">Laatste poging mislukt: {staat.lastError}</div>}
          </div>
        )}

        {config.gekoppeld && (
          <button onClick={ontkoppel} className="w-full px-4 py-3 text-left text-sm text-red" style={{ minHeight: 44 }}>
            AH ontkoppelen
          </button>
        )}
      </div>
    </section>
  )
}
