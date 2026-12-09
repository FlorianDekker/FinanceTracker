/**
 * Nieuwe versie van de app netjes oppakken.
 *
 * De pagina's en grafieken laden als losse codeblokken (chunks) met een hash
 * in de naam. Na een deploy neemt de nieuwe service worker het direct over
 * (autoUpdate), maar een tab die nog openstaat draait de oude code en vraagt
 * dan blokken op die niet meer bestaan. Twee vangnetten:
 *
 *  1. zodra een nieuwe service worker de pagina overneemt, herladen we op het
 *     eerstvolgende moment dat de app naar de achtergrond gaat — nooit terwijl
 *     je ergens middenin zit;
 *  2. mislukt een codeblok toch, dan herladen we één keer meteen.
 *
 * Bewust zonder React, zodat main.jsx en de ErrorBoundary het allebei kunnen
 * gebruiken.
 */

const SLEUTEL = 'ft:herladen-op'
const WACHT_MS = 30_000

export function isChunkFout(error) {
  return /dynamically imported module|Loading chunk|Importing a module script failed|error loading dynamically imported|Unable to preload CSS/i
    .test(String(error?.message ?? error ?? ''))
}

/**
 * Mag er nu (nog) een automatische herlaadactie? Niet zonder internet (dan
 * helpt het niet) en niet vaker dan eens per halve minuut (geen lus).
 */
export function magHerladen({ nu = Date.now(), laatste = null, online = true } = {}) {
  if (!online) return false
  return !(Number.isFinite(laatste) && nu - laatste < WACHT_MS)
}

/** Herlaadt de pagina, hooguit één keer per halve minuut. @returns of er herladen wordt */
export function herlaadEenmalig() {
  if (typeof window === 'undefined') return false
  let laatste = null
  try { laatste = Number(window.sessionStorage.getItem(SLEUTEL)) || null } catch { /* privémodus */ }
  if (!magHerladen({ laatste, online: window.navigator?.onLine !== false })) return false
  try { window.sessionStorage.setItem(SLEUTEL, String(Date.now())) } catch { /* privémodus */ }
  window.location.reload()
  return true
}

/** Eén keer aanroepen bij het opstarten. */
export function bewaakNieuweVersie() {
  if (typeof window === 'undefined') return
  // Vite meldt een mislukte dynamische import met dit event.
  window.addEventListener('vite:preloadError', () => { herlaadEenmalig() })

  const sw = window.navigator?.serviceWorker
  if (!sw) return
  // Bij de allereerste installatie is er nog geen controller: dan is er niets
  // verouderd en hoeft er ook niets herladen te worden.
  let hadController = !!sw.controller
  let verouderd = false
  sw.addEventListener('controllerchange', () => {
    if (hadController) verouderd = true
    hadController = true
  })
  document.addEventListener('visibilitychange', () => {
    if (verouderd && document.visibilityState === 'hidden') herlaadEenmalig()
  })
}
