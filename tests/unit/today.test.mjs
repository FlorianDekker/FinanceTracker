// Pure kern van useToday: lokale datum, tijd tot middernacht en lokaal parsen.
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const T = await import(`${SRC}/utils/today.js`)

let pass = 0, fail = 0
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.message) }
}

t('lokale ISO-datum', () => {
  assert.equal(T.isoDag(new Date(2026, 10, 30, 23, 59)), '2026-11-30')
  assert.equal(T.isoDag(new Date(2026, 11, 1, 0, 0)), '2026-12-01')
})

t('tijd tot middernacht', () => {
  assert.equal(T.msTotMiddernacht(new Date(2026, 10, 30, 23, 59, 0)), 60_000)
  assert.equal(T.msTotMiddernacht(new Date(2026, 10, 30, 0, 0, 0)), 24 * 3600_000)
  assert.ok(T.msTotMiddernacht(new Date(2026, 10, 30, 23, 59, 59, 999)) >= 1)
})

t('ontleden en lokaal parsen (weekdag schuift niet)', () => {
  assert.deepEqual(T.ontleedDag('2026-12-01'), { iso: '2026-12-01', year: 2026, month: 12, day: 1 })
  const d = T.lokaleDatum('2026-11-02')   // maandag
  assert.equal(d.getDay(), 1)
  assert.equal(d.getDate(), 2)
})

console.log(`\n${pass} ok, ${fail} fout`)
process.exit(fail ? 1 : 0)
