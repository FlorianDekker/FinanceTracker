/**
 * Pure helpers achter `useToday`: wat is vandaag (lokale tijd) en hoe lang
 * duurt het nog tot middernacht.
 */

const pad = n => String(n).padStart(2, '0')

/** 'YYYY-MM-DD' in lokale tijd. */
export function isoDag(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Milliseconden tot de volgende lokale middernacht (altijd > 0). */
export function msTotMiddernacht(d = new Date()) {
  const morgen = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)
  return Math.max(1, morgen - d)
}

/** { iso, year, month (1-12), day } uit een 'YYYY-MM-DD'. */
export function ontleedDag(iso) {
  const [year, month, day] = String(iso).split('-').map(Number)
  return { iso, year, month, day }
}

/**
 * Een 'YYYY-MM-DD' als lokale Date op het middaguur. `new Date('YYYY-MM-DD')`
 * is UTC-middernacht en valt in westelijke tijdzones op de dag ervoor.
 */
export function lokaleDatum(iso) {
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number)
  return new Date(y, (m || 1) - 1, d || 1, 12)
}
