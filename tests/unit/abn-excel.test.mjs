// ABN AMRO Excel-export: SheetJS laadt nu pas bij gebruik (dynamische import),
// dus parseABNExcelBuffer is async. Het resultaat moet gelijk blijven.
import assert from 'node:assert/strict'
import * as XLSX from 'xlsx'

const SRC = new URL('../../src', import.meta.url).href
const P = await import(`${SRC}/utils/parsers.js`)

let pass = 0, fail = 0
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ok  ', name) }
  catch (e) { fail++; console.log('  FOUT', name, '\n       ', e.stack ?? e.message) }
}

// Verzonnen rijen in de kolomvolgorde van de ABN-export.
const rijen = [
  ['Rekeningnummer', 'Muntsoort', 'Transactiedatum', 'Rentedatum', 'Beginsaldo', 'Eindsaldo', 'Transactiebedrag', 'Omschrijving'],
  [123456789, 'EUR', 20260901, 20260901, 1000, 950.25, -49.75, 'BEA, Apple Pay        Bakkerij Zon AB123456   01.09.26/12:04    AMSTERDAM'],
  [123456789, 'EUR', 20260903, 20260903, 950.25, 1150.25, 200, '/TRTP/SEPA OVERBOEKING/IBAN/NL01TEST0123456789/BIC/TESTNL2A/NAME/J. Voorbeeld/REMI/Pizza/EREF/NOTPROVIDED'],
]
const wb = XLSX.utils.book_new()
XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rijen), 'Blad1')
const buffer = XLSX.write(wb, { type: 'array', bookType: 'xlsx' })

await t('parseABNExcelBuffer is async en leest beide rijen', async () => {
  const uit = P.parseABNExcelBuffer(buffer)
  assert.ok(uit instanceof Promise, 'geeft een Promise terug')
  const rows = await uit
  assert.equal(rows.length, 2)
  assert.equal(rows[0].date, '2026-09-01')
  assert.equal(rows[0].type, 'debit')
  assert.equal(rows[0].amount, 49.75)
  assert.equal(rows[1].type, 'credit')
})

await t('parseBankFile wacht op de Excel-tak', async () => {
  const r = await P.parseBankFile({ name: 'export.xlsx', arrayBuffer: async () => buffer })
  assert.equal(r.bank, 'abn')
  assert.equal(r.transactions.length, 2)
  assert.deepEqual(r.warnings, [])
})

console.log(`\n${pass} ok, ${fail} fout`)
process.exit(fail ? 1 : 0)
