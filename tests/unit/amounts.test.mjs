// Bedragen uit tekst: parseAmount (bankbestanden, auto-modus) en
// parseAmountInput (wat je zelf intypt in het transactieformulier).
import assert from 'node:assert/strict'
const SRC = new URL('../../src', import.meta.url).href
const { parseAmount, parseAmountInput } = await import(`${SRC}/utils/parsers/common.js`)
const P = await import(`${SRC}/utils/parsers.js`)

let n = 0
const t = (name, fn) => { fn(); n++; console.log('  ok', name) }

t('parseAmount: punt met precies drie cijfers is een duizendtal (was 1)', () => {
  assert.equal(parseAmount('1.000'), 1000)
  assert.equal(parseAmount('-1.000'), -1000)
  assert.equal(parseAmount('12.345'), 12345)
})

t('parseAmount: komma met drie cijfers achter een nul is een decimaal (was 125)', () => {
  assert.equal(parseAmount('0,125'), 0.125)
  assert.equal(parseAmount('0.125'), 0.125)
  assert.equal(parseAmount(',125'), 0.125)
  assert.equal(parseAmount('-0,125'), -0.125)
})

t('parseAmount: punt en komma gedragen zich gelijk', () => {
  assert.equal(parseAmount('1,000'), 1000)
  assert.equal(parseAmount('1.000.000'), 1000000)
  assert.equal(parseAmount('1,000,000'), 1000000)
  assert.equal(parseAmount('12,5'), 12.5)
  assert.equal(parseAmount('12.5'), 12.5)
  assert.equal(parseAmount('12,50'), 12.5)
  assert.equal(parseAmount('12.50'), 12.5)
})

t('parseAmount: bestaande gevallen blijven gelijk', () => {
  assert.equal(parseAmount('1.234,56'), 1234.56)
  assert.equal(parseAmount('1,234.56'), 1234.56)
  assert.equal(parseAmount('-12,50'), -12.5)
  assert.equal(parseAmount('12,50-'), -12.5)
  assert.equal(parseAmount('(12,50)'), -12.5)
  assert.equal(parseAmount('€ 7,99'), 7.99)
  assert.equal(parseAmount('1.250', ','), 1250)
  assert.equal(parseAmount('1.250', '.'), 1.25, 'een afgedwongen decimaalteken wint')
  assert.equal(parseAmount(''), 0)
  assert.equal(parseAmount(42.5), 42.5)
})

t('parseAmount: Revolut-notatie (punt als decimaal)', () => {
  assert.equal(parseAmount('1000.00'), 1000)
  assert.equal(parseAmount('-1000.00'), -1000)
  assert.equal(parseAmount('12.5'), 12.5)
  assert.equal(parseAmount('-4.50'), -4.5)
  assert.equal(parseAmount('0.00'), 0)
})

t('Revolut-bestand met 1000.00 en 12.5 komt goed binnen', () => {
  const csv = [
    'Type,Product,Started Date,Completed Date,Description,Amount,Fee,Currency,State,Balance',
    'TOPUP,Current,2026-09-01 09:00:00,2026-09-01 09:00:05,Payment from J. Voorbeeld,1000.00,0.00,EUR,COMPLETED,1000.00',
    'CARD_PAYMENT,Current,2026-09-02 08:11:02,2026-09-02 10:02:11,Koffiehuis Fictief,-12.5,0.00,EUR,COMPLETED,987.5',
  ].join('\n')
  const { transactions } = P.parseRevolut(csv)
  assert.equal(transactions.length, 2)
  assert.equal(transactions[0].amount, 1000)
  assert.equal(transactions[0].balance, 1000)
  assert.equal(transactions[1].amount, 12.5)
  assert.equal(transactions[1].balance, 987.5)
})

t('parseAmountInput: formulierinvoer', () => {
  assert.equal(parseAmountInput('1.250,00'), 1250, 'was 1,25 met parseFloat')
  assert.equal(parseAmountInput('1.250'), 1250)
  assert.equal(parseAmountInput('12,50'), 12.5)
  assert.equal(parseAmountInput('12.50'), 12.5)
  assert.equal(parseAmountInput('€ 7,99'), 7.99)
  assert.equal(parseAmountInput(' 3 '), 3)
  assert.equal(parseAmountInput(',5'), 0.5)
})

t('parseAmountInput: teken blijft staan, onzin wordt null', () => {
  assert.equal(parseAmountInput('-5'), -5, 'het formulier weigert dit zelf (≤ 0)')
  assert.equal(parseAmountInput('0'), 0)
  assert.equal(parseAmountInput(''), null)
  assert.equal(parseAmountInput('abc'), null)
  assert.equal(parseAmountInput('12abc'), null)
  assert.equal(parseAmountInput('1-2'), null)
})

t('parseAmountInput: dubbelzinnige invoer wordt geweigerd in plaats van stil ×1000', () => {
  for (const [invoer, uit] of [['1250', 1250], ['12,5', 12.5], ['1.250', 1250], ['1.250,00', 1250], ['1,250.00', 1250], ['.5', 0.5], ['1.000.000,00', 1000000]]) {
    assert.equal(parseAmountInput(invoer), uit, invoer)
  }
  for (const invoer of ['1,2,3', '12.5.3', '12,345', '1,250', '12.3456', '12,']) {
    assert.equal(parseAmountInput(invoer), null, invoer)
  }
})

console.log(`\n${n} bedrag-tests geslaagd`)
process.exit(0)

