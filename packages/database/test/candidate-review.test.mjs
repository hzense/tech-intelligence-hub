import { describe, it, expect } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import {
  normalizeCandidateReviewRequest,
  candidateReviewMaterialHash,
} from '../src/candidate-review-contract.mjs';
import { saveCandidateReview, readCandidateReviews } from '../src/candidate-review-store.mjs';
import { fixture } from './fixtures/candidate-review.mjs';

describe('private review contract', () => {
  it('binds new candidate topic suggestions to their catalog while preserving legacy material hashes', () => {
    const { run } = fixture();
    const candidate = run.result.candidates[0];
    const legacyHash = createHash('sha256')
      .update(JSON.stringify({ runId: run.id, sourceHash: run.source_hash, candidate }))
      .digest('hex');
    expect(candidateReviewMaterialHash(run, 0)).toBe(legacyHash);
    run.snapshot.topics = [{ id: 'topic-ai', title: 'Artificial Intelligence' }];
    expect(() => candidateReviewMaterialHash(run, 0)).toThrow('material_changed');
    candidate.topic_ids = ['topic-ai'];
    expect(candidateReviewMaterialHash(run, 0)).not.toBe(legacyHash);
    candidate.topic_ids = ['topic-unknown'];
    expect(() => candidateReviewMaterialHash(run, 0)).toThrow('material_changed');
    candidate.topic_ids = [];
    expect(candidateReviewMaterialHash(run, 0)).toMatch(/^[a-f0-9]{64}$/);
    delete candidate.topic_ids;
    delete run.snapshot.topics;
    expect(candidateReviewMaterialHash(run, 0)).toBe(legacyHash);
  });
  it('counts Chinese and astral Unicode code points at exact 80/500 boundaries', () => {
    const { request } = fixture();
    const draft = { ...request.draft, title: '😀'.repeat(80), summary: '汉'.repeat(500) };
    expect(normalizeCandidateReviewRequest({ ...request, draft }).draft).toEqual(draft);
    expect(() =>
      normalizeCandidateReviewRequest({ ...request, draft: { ...draft, title: '😀'.repeat(81) } }),
    ).toThrow();
    for (const invalid of [
      { ...request, owner: 'intruder' },
      { ...request, draft: { ...draft, verified: true } },
      {
        ...request,
        draft: { ...draft, claims: [{ text: 'x', evidenceId: 'ev-1', verified: true }] },
      },
    ])
      expect(() => normalizeCandidateReviewRequest(invalid)).toThrow();
  });
  it('normalizes a bounded editable draft, never elevates it to verification', () => {
    const { request } = fixture();
    expect(normalizeCandidateReviewRequest(request)).toEqual(request);
    expect(() => normalizeCandidateReviewRequest({ ...request, decision: 'verified' })).toThrow();
  });
  it('checks Unicode lengths and real event dates', () => {
    const { request } = fixture();
    for (const draft of [
      { ...request.draft, title: '字'.repeat(81) },
      { ...request.draft, summary: '字'.repeat(501) },
      { ...request.draft, eventDate: '2026-02-30' },
    ])
      expect(() => normalizeCandidateReviewRequest({ ...request, draft })).toThrow();
  });
  it('requires explicit public evidence and person binding before submission', () => {
    const { request } = fixture();
    expect(() =>
      normalizeCandidateReviewRequest({ ...request, decision: 'submit_verification' }),
    ).toThrow('review_incomplete');
  });
  it('rejects deleted, changed and cross-candidate material', () => {
    const { run, request } = fixture();
    expect(candidateReviewMaterialHash(run, 0)).toBe(request.materialHash);
    expect(() => candidateReviewMaterialHash({ ...run, deleted_at: 'now' }, 0)).toThrow();
    expect(() => candidateReviewMaterialHash(run, 1)).toThrow();
    expect(() => candidateReviewMaterialHash({ ...run, source_hash: 'a'.repeat(64) }, 0)).toThrow();
  });
  it('CAS failure rolls back and releases without altering generation results', async () => {
    const { run, request } = fixture();
    const queries = [];
    const client = {
      query: async (sql) => {
        queries.push(sql);
        if (sql.includes('FROM public.signal_generation_runs')) return { rows: [run] };
        if (sql.includes('SELECT revision')) return { rows: [{ revision: 2 }] };
        return { rows: [] };
      },
      release: () => queries.push('release'),
    };
    await expect(
      saveCandidateReview({
        pool: { connect: async () => client },
        owner: 'owner',
        request,
        materialHash: request.materialHash,
      }),
    ).rejects.toThrow('revision_conflict');
    expect(queries).toContain('ROLLBACK');
    expect(queries.at(-1)).toBe('release');
    expect(queries.some((s) => s.startsWith('UPDATE'))).toBe(false);
  });
  it('owner-scopes history and hides deleted generation tasks', async () => {
    let query;
    await readCandidateReviews({
      pool: {
        connect: async () => ({
          query: async (sql, args) => {
            if (sql.includes('SELECT')) query = { sql, args };
            return { rows: [] };
          },
          release: () => {},
        }),
      },
      owner: 'owner',
      runId: randomUUID(),
      candidateIndex: 0,
    });
    expect(query.sql).toContain('g.deleted_at IS NULL');
    expect(query.sql).toContain('r.owner_id=$1');
    expect(query.args[0]).toBe('owner');
  });
});
