import { db } from '../../db/db'
import { updateCategory } from '../../hooks/useCategories'

/** Sleutels van subcategorieën die in `nieuw` niet meer voorkomen. */
export function verwijderdeSubs(oud, nieuw) {
  const blijft = new Set((nieuw ?? []).filter(s => s?.key).map(s => s.key))
  return (oud ?? []).map(s => s?.key).filter(k => k && !blijft.has(k))
}

/**
 * Slaat een bestaande categorie op en haalt in dezelfde Dexie-transactie de
 * verwijderde subcategorieën weg bij de transacties. De bevestiging belooft
 * "transacties verliezen deze subcategorie"; zonder dit bleef `tx.subcategory`
 * naar een niet-bestaande sub wijzen.
 *
 * @param cat    de categorie zoals hij was (met de oude `subs`)
 * @param patch  de wijzigingen voor updateCategory
 * @returns aantal transacties waarvan de subcategorie is gewist
 */
export async function saveCategoryWithSubs(cat, patch) {
  const weg = patch.subs ? verwijderdeSubs(cat.subs, patch.subs) : []
  let gewist = 0
  await db.transaction('rw', db.categories, db.transactions, async () => {
    await updateCategory(cat.key, patch)
    if (!weg.length) return
    const set = new Set(weg)
    gewist = await db.transactions
      .where('category').equals(cat.key)
      .filter(t => set.has(t.subcategory))
      .modify({ subcategory: '' })
  })
  return gewist
}
