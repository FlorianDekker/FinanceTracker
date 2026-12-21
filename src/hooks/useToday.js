import { useMemo, useSyncExternalStore } from 'react'
import { isoDag, msTotMiddernacht, ontleedDag } from '../utils/today'

/*
 * Eén gedeelde "vandaag" voor de hele app. Een PWA kan dagen in het geheugen
 * blijven; een `new Date()` bij het laden van een module blijft dan op de dag
 * van het opstarten staan. Deze store ververst:
 *  - bij het passeren van middernacht (timer),
 *  - zodra de app weer zichtbaar wordt of focus krijgt (timers lopen niet
 *    door terwijl de app op de achtergrond staat).
 */
let huidig = isoDag()
const luisteraars = new Set()
let timer = null

function controleer() {
  const nu = isoDag()
  if (nu !== huidig) {
    huidig = nu
    for (const l of luisteraars) l()
  }
  plan()
}

function plan() {
  clearTimeout(timer)
  // Een seconde na middernacht, zodat afronding ons niet net te vroeg laat kijken.
  timer = setTimeout(controleer, msTotMiddernacht() + 1000)
}

function opZichtbaar() {
  if (document.visibilityState === 'visible') controleer()
}

function subscribe(cb) {
  luisteraars.add(cb)
  if (luisteraars.size === 1) {
    document.addEventListener('visibilitychange', opZichtbaar)
    window.addEventListener('focus', controleer)
    window.addEventListener('pageshow', controleer)
    controleer()
  }
  return () => {
    luisteraars.delete(cb)
    if (luisteraars.size === 0) {
      document.removeEventListener('visibilitychange', opZichtbaar)
      window.removeEventListener('focus', controleer)
      window.removeEventListener('pageshow', controleer)
      clearTimeout(timer)
      timer = null
    }
  }
}

const snapshot = () => huidig

/**
 * Vandaag als { iso: 'YYYY-MM-DD', year, month (1-12), day }. Componenten
 * renderen opnieuw zodra de datum verspringt.
 */
export function useToday() {
  const iso = useSyncExternalStore(subscribe, snapshot, snapshot)
  return useMemo(() => ontleedDag(iso), [iso])
}
