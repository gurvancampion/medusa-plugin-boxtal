import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const { answerCotation } = createRequire(import.meta.url)('../.medusa/server/src/stand-in/quotes.js')

/** The dates of Chrono18 (one day) in the stand-in's quotation for a collection day. */
function dates(collecte) {
  const { xml } = answerCotation(new URLSearchParams({
    'expediteur.pays': 'FR',
    'expediteur.code_postal': '75011',
    'destinataire.pays': 'FR',
    'destinataire.code_postal': '75001',
    'colis_1.poids': '0.8',
    'code_contenu': '10150',
    collecte,
  }))
  return xml.match(/<code>Chrono18<\/code>.*?<collection><date>(.*?)<\/date><\/collection><delivery><date>(.*?)<\/date>/).slice(1)
}

describe('the stand-in\'s quotation dates', () => {
  it('start at the day asked, across a month and a leap day', () => {
    assert.deepEqual(dates('2026-02-28'), ['2026-02-28', '2026-03-01'])
    assert.deepEqual(dates('2028-02-28'), ['2028-02-28', '2028-02-29'])
  })

  it('never repeat a day the calendar does not have', () => {
    const [collected, delivered] = dates('2026-02-31')
    assert.notEqual(collected, '2026-02-31')
    assert.equal(Date.parse(delivered) - Date.parse(collected), 86_400_000)
  })
})
