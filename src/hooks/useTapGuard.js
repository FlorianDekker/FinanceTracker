import { useCallback, useMemo, useRef } from 'react'

/** Pixels die een vinger mag bewegen voordat een tik een veeg/scroll is. */
export const TAP_SLOP = 8
/** Pixels die de pagina mag scrollen tijdens een tik. */
export const SCROLL_SLOP = 3
/** Zo lang na een veeg negeren we een (synthetische) klik. */
const BLOKKEER_MS = 350

/** Was dit een veeg of scroll in plaats van een tik? */
export function isBewogen(start, eind) {
  if (!start || !eind) return true
  return Math.abs(eind.x - start.x) >= TAP_SLOP ||
    Math.abs(eind.y - start.y) >= TAP_SLOP ||
    Math.abs((eind.scrollY ?? 0) - (start.scrollY ?? 0)) >= SCROLL_SLOP
}

/**
 * Tikken, klikken en toetsenbord met één handler, zonder dubbel afgaan.
 *
 * De actie zit gewoon in onClick: een tik op een telefoon levert precies één
 * klik op, een muis en Enter/Spatie op een <button> ook. De touch-handlers
 * beslissen alleen of een aanraking een veeg/scroll was (bijv. een maand-swipe);
 * dan wordt de klik die de browser daarna eventueel nog stuurt geblokkeerd.
 *
 * Gebruik: const { touchProps, guard } = useTapGuard()
 *          <button {...touchProps} onClick={guard(() => open(x))}>
 * `block()` blokkeert de volgende klik handmatig (bijv. na lang indrukken).
 */
export function useTapGuard() {
  const start = useRef(null)
  const geblokkeerdTot = useRef(0)

  const block = useCallback(() => { geblokkeerdTot.current = Date.now() + BLOKKEER_MS }, [])

  const touchProps = useMemo(() => ({
    onTouchStart: e => {
      const t = e.touches[0]
      start.current = { x: t.clientX, y: t.clientY, scrollY: window.scrollY }
    },
    onTouchEnd: e => {
      const s = start.current
      start.current = null
      const t = e.changedTouches[0]
      if (isBewogen(s, { x: t.clientX, y: t.clientY, scrollY: window.scrollY })) {
        geblokkeerdTot.current = Date.now() + BLOKKEER_MS
        if (e.cancelable) e.preventDefault()
      }
    },
    onTouchCancel: () => { start.current = null },
  }), [])

  const guard = useCallback(fn => e => {
    if (Date.now() < geblokkeerdTot.current) return
    fn(e)
  }, [])

  return { touchProps, guard, block }
}
