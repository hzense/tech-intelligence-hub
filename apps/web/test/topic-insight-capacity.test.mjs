import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseInsightModelCapacities,
  readInsightModelCapacity,
} from '../lib/topic-insight-capacity.ts';

const connectionId = '33333333-3333-4333-8333-333333333333';
const entry = {
  connectionId,
  connectionRevision: 2,
  modelId: 'vendor/model',
  maxOutputTokens: 65536,
};

test('capacity declaration matches only the exact connection, revision and model', () => {
  const raw = JSON.stringify([entry]);
  assert.deepEqual(parseInsightModelCapacities(raw), [entry]);
  assert.equal(readInsightModelCapacity(raw, connectionId, 2, 'vendor/model'), 65536);
  assert.equal(readInsightModelCapacity(raw, connectionId, 1, 'vendor/model'), undefined);
  assert.equal(readInsightModelCapacity(raw, connectionId, 2, 'vendor/other'), undefined);
  assert.equal(
    readInsightModelCapacity(raw, '44444444-4444-4444-8444-444444444444', 2, 'vendor/model'),
    undefined,
  );
  assert.equal(readInsightModelCapacity(undefined, connectionId, 2, 'vendor/model'), undefined);
  const large = { ...entry, maxOutputTokens: 3_000_000 };
  assert.equal(
    readInsightModelCapacity(JSON.stringify([large]), connectionId, 2, 'vendor/model'),
    3_000_000,
  );
});

test('malformed, ambiguous or non-capacity declarations fail closed', () => {
  for (const raw of [
    '{',
    '{}',
    JSON.stringify([entry, entry]),
    JSON.stringify([{ ...entry, connectionId: 'other' }]),
    JSON.stringify([{ ...entry, connectionRevision: 0 }]),
    JSON.stringify([{ ...entry, modelId: '../private' }]),
    JSON.stringify([{ ...entry, maxOutputTokens: 0 }]),
    JSON.stringify([{ ...entry, maxOutputTokens: 1.5 }]),
    JSON.stringify([{ ...entry, maxOutputTokens: Number.MAX_SAFE_INTEGER + 1 }]),
    JSON.stringify([{ ...entry, apiKey: 'must-not-be-accepted' }]),
  ]) {
    assert.throws(() => parseInsightModelCapacities(raw), /invalid_insight_configuration/);
  }
});
