import { useEffect } from 'react'
import { useToast } from '../hooks/useToast'

/**
 * Haalt AH-bonnen vanzelf op bij het openen van de app en bij terugkomen (hooguit eens per zes
 * uur, zie utils/ah/sync.js). De code laadt pas na de start; zonder koppeling gebeurt er niets.
 */
export function AhAutoSync() {
  const showToast = useToast()
  useEffect(() => {
    const haalOp = () => {
      if (document.visibilityState !== 'visible') return
      import('../utils/ah/sync')
        .then(async sync => {
          const r = await sync.autoSyncAh()
          if (r?.nieuw) showToast(sync.ahResultaatTekst(r))
        })
        .catch(() => {})
    }
    const timer = setTimeout(haalOp, 3000)
    document.addEventListener('visibilitychange', haalOp)
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', haalOp) }
  }, [showToast])
  return null
}
