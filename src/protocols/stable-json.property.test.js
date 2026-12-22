import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'

import { stableJsonStringify } from './stable-json.js'

const PROPERTY_SEED = 211504202
const PROPERTY_RUNS = 500
const OBJECT_KEY_CHARACTERS = [
  ...'abcdefghijklmnopqrstuvwxyz',
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  ...'0123456789_',
]

const jsonValueArbitrary = fc.jsonValue()
const objectKeyArbitrary = fc
  .array(fc.constantFrom(...OBJECT_KEY_CHARACTERS), { maxLength: 12 })
  .map(characters => `key_${characters.join('')}`)
const objectEntriesArbitrary = fc.uniqueArray(
  fc.tuple(objectKeyArbitrary, jsonValueArbitrary),
  {
    minLength: 2,
    maxLength: 12,
    selector: ([key]) => key,
  },
)
const jsonArrayArbitrary = fc.array(jsonValueArbitrary, { maxLength: 20 })

function parsedJsonSemantics(value) {
  return JSON.parse(JSON.stringify(value))
}

// Feature: anthropic-messages-protocol, Property 21: Stable Anthropic JSON serialization round-trips
// **Validates: Requirements 15.4**
test(`Property 21: stable Anthropic JSON serialization round-trips (seed=${PROPERTY_SEED}, numRuns=${PROPERTY_RUNS})`, () => {
  fc.assert(
    fc.property(
      jsonValueArbitrary,
      objectEntriesArbitrary,
      jsonArrayArbitrary,
      (value, entries, array) => {
        const serializedValue = stableJsonStringify(value)
        assert.equal(typeof serializedValue, 'string')
        assert.deepStrictEqual(
          JSON.parse(serializedValue),
          parsedJsonSemantics(value),
        )

        const forwardObject = Object.fromEntries(entries)
        const reverseObject = Object.fromEntries([...entries].reverse())
        assert.deepStrictEqual(forwardObject, reverseObject)
        assert.notDeepStrictEqual(
          Object.keys(forwardObject),
          Object.keys(reverseObject),
        )
        assert.equal(
          stableJsonStringify(forwardObject),
          stableJsonStringify(reverseObject),
        )

        assert.deepStrictEqual(
          JSON.parse(stableJsonStringify(array)),
          parsedJsonSemantics(array),
        )
      },
    ),
    { seed: PROPERTY_SEED, numRuns: PROPERTY_RUNS },
  )
})
