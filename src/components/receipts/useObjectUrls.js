// Object-URL's voor bon-afbeeldingen die niet bij elke databasewijziging
// opnieuw worden aangemaakt. Dexie levert na elke wijziging aan een bon nieuwe
// Blob-objecten; met de Blob als sleutel zou elke correctie alle foto's
// opnieuw laden. De aanroeper geeft daarom een stabiele sleutel mee (bon-id +
// extractedAt + grootte), en zolang die gelijk blijft, blijven de URL's gelijk.
//
// Een kleine cache met referentietelling: twee componenten met dezelfde
// sleutel delen de URL's, en in React StrictMode (effect → cleanup → effect)
// wordt een URL niet ingetrokken terwijl hij nog in beeld is.

import { useEffect, useMemo } from 'react'

const cache = new Map()   // sleutel → { urls, refs, timer }
const NA_LOSLATEN_MS = 2000

function haal(sleutel, blobs) {
  let e = cache.get(sleutel)
  if (!e) {
    e = { urls: (blobs ?? []).filter(Boolean).map(b => URL.createObjectURL(b)), refs: 0, timer: null }
    cache.set(sleutel, e)
    // Wordt de render nooit vastgelegd (geen effect), ruim dan toch op.
    planOpruimen(sleutel, e)
  }
  return e
}

function planOpruimen(sleutel, e) {
  clearTimeout(e.timer)
  e.timer = setTimeout(() => {
    if (e.refs > 0 || cache.get(sleutel) !== e) return
    e.urls.forEach(u => URL.revokeObjectURL(u))
    cache.delete(sleutel)
  }, NA_LOSLATEN_MS)
}

/**
 * @param {Blob[]} blobs
 * @param {string|null} sleutel  verandert alleen als de afbeeldingen echt veranderen; null = geen URL's
 * @returns {string[]}
 */
export function useObjectUrls(blobs, sleutel) {
  // Bewust alleen `sleutel` als afhankelijkheid: nieuwe Blob-objecten met
  // dezelfde inhoud mogen geen nieuwe URL's opleveren.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const urls = useMemo(() => (sleutel == null ? [] : haal(sleutel, blobs).urls), [sleutel])
  useEffect(() => {
    if (sleutel == null) return undefined
    const e = cache.get(sleutel)
    if (!e) return undefined
    e.refs += 1
    clearTimeout(e.timer)
    return () => {
      e.refs -= 1
      if (e.refs <= 0) planOpruimen(sleutel, e)
    }
  }, [sleutel])
  return urls
}

/** Sleutel voor een set afbeeldingen van één bon. */
export function beeldSleutel(bon, blobs, soort) {
  const lijst = (blobs ?? []).filter(Boolean)
  if (bon?.id == null || !lijst.length) return null
  return `${soort}:${bon.id}:${bon.extractedAt ?? 0}:${lijst.map(b => b.size ?? 0).join(',')}`
}
