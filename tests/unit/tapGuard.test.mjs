// Tik of veeg? De beslisregel achter useTapGuard (transactierijen, dashboardlijst).
import assert from 'node:assert/strict'

const SRC = new URL('../../src', import.meta.url).href
const { isBewogen } = await import(`${SRC}/hooks/useTapGuard.js`)

let pass = 0, fail = 0
function t(name, fn) {
  try { fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.message) }
}

t('een tik trilt een paar pixels en blijft een tik', () => {
  assert.equal(isBewogen({ x: 100, y: 200, scrollY: 0 }, { x: 103, y: 205, scrollY: 0 }), false)
})

t('een maand-swipe, verticale veeg of scroll is geen tik', () => {
  assert.equal(isBewogen({ x: 100, y: 200, scrollY: 0 }, { x: 160, y: 202, scrollY: 0 }), true)
  assert.equal(isBewogen({ x: 100, y: 200, scrollY: 0 }, { x: 100, y: 230, scrollY: 0 }), true)
  assert.equal(isBewogen({ x: 100, y: 200, scrollY: 0 }, { x: 100, y: 200, scrollY: 40 }), true)
  assert.equal(isBewogen(null, { x: 1, y: 1 }), true, 'zonder touchstart: niets doen')
})

console.log(`\n${pass} ok, ${fail} fout`)
process.exit(fail ? 1 : 0)
