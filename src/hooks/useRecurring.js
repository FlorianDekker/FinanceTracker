import { useMemo } from 'react'
import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../db/db'
import { useCategories } from './useCategories'
import { useToday } from './useToday'
import { detecteerVasteLasten, leesVenster, vasteLastenTotalen } from '../utils/recurring'

/**
 * Terugkerende posten (vaste lasten) rond een maand.
 *
 * Eén plek voor wat het dashboard, de Forecast en de grafiek "Vaste lasten"
 * nodig hebben. De categorieën die meedoen komen uit de "vaste last"-vlag op
 * de categorie zelf; staat er geen enkele aan, dan kijken we naar alle
 * categorieën.
 *
 * Leest via de datum-index alleen de ~25 maanden t/m de gevraagde maand: genoeg
 * om een jaarpost twee keer te zien, zonder de hele tabel te laden.
 *
 * @param maand 'YYYY-MM' waarvoor betaald/verwacht/gemist bepaald wordt
 *              (standaard de huidige maand)
 * @returns { loading, afgesloten, posten, open, betaald, openTotaal, maandTotaal, jaarTotaal }
 *   afgesloten  de maand is voorbij
 *   openTotaal  wat er deze maand nog verwacht wordt (bedrag per betaling);
 *               0 als de maand voorbij is
 *   maandTotaal wat de vaste lasten structureel per maand kosten
 */
export function useRecurring(maand = null) {
  const { catMap, fixedKeys, getByRole } = useCategories()
  const today = useToday()
  const doelMaand = maand ?? today.iso.slice(0, 7)
  const transferKey = getByRole('transfer')?.key ?? null
  const { van, tot } = leesVenster(doelMaand)
  const txs = useLiveQuery(
    () => db.transactions.where('date').between(van, tot, true, true).toArray(),
    [van, tot],
  )

  return useMemo(() => {
    const loading = txs === undefined
    const posten = loading ? [] : detecteerVasteLasten(txs, {
      categoryKeys: fixedKeys,
      transferKey,
      maand: doelMaand,
      today: today.iso,
      catMap,
    })
    const afgesloten = doelMaand < today.iso.slice(0, 7)
    return { loading, afgesloten, posten, ...vasteLastenTotalen(posten, { afgesloten }) }
  }, [txs, fixedKeys, transferKey, doelMaand, today.iso, catMap])
}
