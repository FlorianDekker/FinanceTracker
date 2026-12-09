/**
 * Voorspelling van de uitgaven aan het einde van de maand, los van Dexie en
 * React zodat het testbaar is.
 *
 *  - Vaste categorieën (isFixed): wat al betaald is plus de vaste lasten die
 *    deze maand nog verwacht worden (useRecurring). Huur van €1.000 op de 2e
 *    wordt dus geen €15.000.
 *  - Variabele categorieën: het tempo van deze maand voor de resterende dagen,
 *    gemengd met het gemiddelde van de voorgaande maanden. Het gewicht van
 *    deze maand groeit met het verstreken deel van de maand, zodat de eerste
 *    dagen niet alles bepalen.
 */
import { sumSpending } from './spending'

/**
 * @param spent         al uitgegeven deze maand
 * @param dag           verstreken dagen (0 = maand nog niet begonnen)
 * @param dagenInMaand
 * @param gemiddeld     gemiddelde maanduitgave in de voorgaande maanden, of null
 * @param isFixed       vaste categorie
 * @param nogVerwacht   vaste lasten die deze maand nog komen. Bij een vaste
 *                      categorie is dat de hele rest van de maand; bij een
 *                      variabele categorie is het de ondergrens (de huur komt
 *                      ook als het tempo tot nu toe laag was).
 */
export function voorspelCategorie({ spent = 0, dag, dagenInMaand, gemiddeld = null, isFixed = false, nogVerwacht = 0 }) {
  if (dag >= dagenInMaand) return spent
  if (isFixed) return spent + nogVerwacht
  const restDagen = dagenInMaand - dag
  const tempoNu = dag > 0 ? Math.max(0, spent) / dag : 0
  const ondergrens = spent + Math.max(0, nogVerwacht)
  if (gemiddeld == null) return Math.max(ondergrens, spent + restDagen * tempoNu)
  const tempoEerder = Math.max(0, gemiddeld) / dagenInMaand
  const gewicht = dag / dagenInMaand
  return Math.max(ondergrens, spent + restDagen * (gewicht * tempoNu + (1 - gewicht) * tempoEerder))
}

/**
 * Gemiddelde uitgave per categorie over de voorgaande maanden. Alleen
 * maanden waarin überhaupt transacties staan tellen mee (een maand van vóór
 * de eerste import is geen maand zonder uitgaven); daarbinnen telt een maand
 * zonder uitgave in een categorie als 0.
 *
 * @param maanden  ['YYYY-MM', ...]
 * @returns Map categorie -> gemiddelde, of een lege Map zonder historie
 */
export function gemiddeldePerCategorie(txs, catMap, transferKey, maanden) {
  const venster = new Set(maanden)
  const metData = new Set()
  const binnen = []
  for (const tx of txs ?? []) {
    const ym = String(tx?.date ?? '').slice(0, 7)
    if (!venster.has(ym)) continue
    metData.add(ym)
    binnen.push(tx)
  }
  const uit = new Map()
  if (!metData.size) return uit
  for (const [key, totaal] of sumSpending(binnen, catMap, transferKey)) uit.set(key, totaal / metData.size)
  return uit
}

/**
 * Voorspelling voor alle uitgavencategorieën.
 * @param cats     [{ key, spent, budget, isFixed, ... }] (uit useBudgetStats)
 * @param open     openstaande vaste lasten [{ category, amount }]
 * @param gemiddelden Map uit gemiddeldePerCategorie
 * @returns { cats: [...cats met forecast], total }
 */
export function voorspelMaand(cats, { dag, dagenInMaand, open = [], gemiddelden = new Map() }) {
  const nogPerCat = new Map()
  for (const p of open) nogPerCat.set(p.category, (nogPerCat.get(p.category) ?? 0) + p.amount)
  const uit = (cats ?? []).map(c => {
    const forecast = Math.round(voorspelCategorie({
      spent: c.spent,
      dag,
      dagenInMaand,
      gemiddeld: gemiddelden.has(c.key) ? gemiddelden.get(c.key) : (gemiddelden.size ? 0 : null),
      isFixed: !!c.isFixed,
      nogVerwacht: nogPerCat.get(c.key) ?? 0,
    }))
    return { ...c, forecast, overBudget: c.budget > 0 && forecast > c.budget }
  })
  return { cats: uit, total: uit.reduce((s, c) => s + c.forecast, 0) }
}
