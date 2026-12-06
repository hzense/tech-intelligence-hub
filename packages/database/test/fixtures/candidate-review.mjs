import { randomUUID } from 'node:crypto';
import { assessGeneratedCandidates } from '../../../ingestion/src/signal-generation-contract.mjs';
import { candidateReviewMaterialHash } from '../../src/candidate-review-contract.mjs';
import { signalGenerationSourceHash } from '../../src/signal-generation-store.mjs';

export function fixture() {
  const source = {
    classification: 'private',
    fragments: [
      { id: 'fragment-1', text: '张三于2026年9月20日宣布发布新产品。', locator: { paragraph: 1 } },
    ],
  };
  const evidence = [{ fragment_id: 'fragment-1', quote: source.fragments[0].text }];
  const result = assessGeneratedCandidates(
    {
      candidates: [
        {
          title: '新产品发布',
          summary: '张三宣布发布新产品。',
          event_date: '2026-09-20',
          event_date_evidence: evidence,
          persons: [{ name: '张三', role: '发布者', organization: null, evidence }],
          organizations: [],
          claims: [{ text: '宣布发布新产品', evidence }],
        },
      ],
      reason: 'test',
    },
    source,
  );
  const run = {
    id: randomUUID(),
    owner_id: 'owner',
    status: 'completed',
    deleted_at: null,
    source_hash: signalGenerationSourceHash(source),
    snapshot: { source },
    result,
  };
  const request = {
    requestId: randomUUID(),
    runId: run.id,
    candidateIndex: 0,
    materialHash: candidateReviewMaterialHash(run, 0),
    expectedRevision: 0,
    decision: 'draft',
    note: '审核',
    draft: {
      title: '标题',
      summary: '摘要',
      eventDate: null,
      sourceUrls: [],
      personIds: [],
      organizationIds: [],
      topicIds: [],
      eventKey: '',
      publicEvidenceIds: [],
      claims: [],
    },
  };
  return { run, request };
}
