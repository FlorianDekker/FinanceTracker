import { Component } from 'react'
import { isChunkFout, herlaadEenmalig } from '../../utils/herladen'

/**
 * Vangt een renderfout zodat niet de hele app wit wordt. `resetKey` wisselen
 * (bijv. een andere route of grafiek) maakt de fout weer ongedaan; de knop
 * "Opnieuw proberen" doet hetzelfde voor dezelfde inhoud.
 *
 * @prop label     waar het misging, voor in de melding ("deze pagina")
 * @prop compact   kleinere kaart, voor binnen een pagina
 * @prop resetKey  wisselt deze waarde, dan begint de boundary opnieuw
 */
export class ErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
    this.reset = this.reset.bind(this)
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    console.error('[ErrorBoundary]', error, info?.componentStack)
    // Een codeblok van de vorige versie bestaat niet meer: herladen haalt de
    // nieuwe versie op. Eén keer, zodat het offline geen lus wordt.
    if (isChunkFout(error)) herlaadEenmalig()
  }

  componentDidUpdate(prev) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.reset()
  }

  reset() {
    this.setState({ error: null })
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    const { label = 'dit scherm', compact = false } = this.props
    // Na een nieuwe versie kan een oud codeblok (chunk) ontbreken; dan helpt
    // alleen herladen.
    const chunkFout = isChunkFout(error)
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false
    return (
      <div className={compact ? 'card p-5 text-center' : 'px-5 py-16 text-center'} role="alert">
        <div className="text-2xl mb-2">⚠️</div>
        <div className="text-sm font-semibold" style={{ color: 'var(--color-text)' }}>
          Er ging iets mis bij het tonen van {label}.
        </div>
        <div className="text-xs mt-1 break-words" style={{ color: 'var(--color-muted)' }}>
          {chunkFout
            ? (offline
              ? 'Dit onderdeel is nog niet opgeslagen voor gebruik zonder internet. Maak verbinding en herlaad de app.'
              : 'Er is een nieuwe versie van de app; herlaad de app.')
            : String(error?.message ?? error)}
        </div>
        <div className="flex justify-center gap-2 mt-4">
          {/* Een mislukt codeblok onthoudt React; opnieuw proberen helpt dan niet. */}
          {!chunkFout && (
            <button onClick={this.reset} className="px-4 py-2 rounded-full text-sm font-semibold btn-accent">
              Opnieuw proberen
            </button>
          )}
          <button
            onClick={() => window.location.reload()}
            className="px-4 py-2 rounded-full text-sm font-semibold"
            style={{ background: 'var(--color-surface-2)', color: 'var(--color-text)' }}
          >
            App herladen
          </button>
        </div>
      </div>
    )
  }
}
