import assert from 'node:assert/strict';
import test from 'node:test';
import { importParserPredecessor } from '../src/import-parser-transition.mjs';
const a = `isolated-v1/${'a'.repeat(32)}`;
const b = `isolated-v1/${'b'.repeat(32)}`;
const c = `isolated-v1/${'c'.repeat(32)}`;
test('accepts one exact predecessor only for the bound target version', () => {
  for (const empty of [null, undefined, '']) assert.equal(importParserPredecessor(empty, b), null);
  assert.equal(importParserPredecessor(`${a}->${b}`, b), a);
  assert.equal(importParserPredecessor(`${a}->${b}`, c), null);
  for (const malformed of [
    `${a}->${a}`,
    `${a}->${b}\n`,
    `${a}->*`,
    `${a.toUpperCase()}->${b}`,
    `${a}->${b}->${c}`,
    {},
  ])
    assert.throws(() => importParserPredecessor(malformed, b), /invalid_parser_transition/);
});
