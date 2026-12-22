import 'server-only';
import { isDeepStrictEqual } from 'node:util';
import { unifiedSignalEnabled } from '../unified-signal-mode';
import {
  saveEditorialSignal,
  readEditorialSignal,
  previewEditorialResources,
} from '../../../../packages/database/src/editorial-signal-store.mjs';
import { createEditorialReviewService } from '../editorial-review-service';
import { withinEnrichmentSize } from '../material-enrichment';
import { generationRecord } from './signal-generation';
import { buildCandidateReview, buildEnrichedCandidateReview } from '../candidate-review';
import { listCandidateEnrichmentDtos } from './candidate-enrichment';
import { materialPublicationPreview } from './material-registration';
import { editorialCandidateDate, type EditorialContent } from '../editorial-review';
import {
  editorialPool,
  editorialPublicationEnabled,
  editorialResourcePublicationReady,
} from './editorial-database';
import { candidateReviewPool } from './candidate-review-database';
import { editorialTopicOptions } from './editorial-topics';
import { importPool } from './generation-import-reader';
import { readMaterialSupplement } from '../material-source-reader';
import { readEditorialSourceOptions } from '../editorial-source-options';
import { getResourceEntries } from '../seed-runtime';
import { localFixtureSourceOptions } from '../local-generation';
import {
  missingGenerationResources,
  normalizePrivateSource,
} from '../../../../packages/ingestion/src/signal-generation-contract.mjs';
import {
  createClaimSourceMatcher,
  sourcePublicationDateEvidence,
  publicationQuoteDate,
} from '../../../../packages/ingestion/src/source-publication-date.mjs';
import { completeGenerationResources } from '../../../../packages/ingestion/src/generation-resource-completion.mjs';
import {
  isNonOrganizationName,
  organizationNameKey,
  reviewedOrganizationType,
} from '../../../../packages/ingestion/src/organization-aliases.mjs';
import {
  automaticPublicationAvailable,
  automaticPublicationPolicy,
  automaticPublicationPreview,
  createAutomaticPublisher,
  verificationRequestId,
} from '../automatic-publication';

async function material(owner: string, runId: string, index: number, automaticWrite = false) {
  const run = await generationRecord(owner, runId);
  const original = buildCandidateReview(run, index);
  // buildCandidateReview has validated the full snapshot and its hash. The
  // excerpts shown to reviewers deliberately omit unreferenced metadata.
  const source =
    original.candidate.date_basis === 'source_published'
      ? normalizePrivateSource(run.snapshot.source)
      : undefined;
  const publicationDateSuggestion = source
    ? sourcePublicationDateEvidence(original.candidate, source)
    : undefined;
  let candidate = original.candidate;
  let onlineProposal = false;
  let verificationStatus;
  let verificationBlocked;
  const verificationId = verificationRequestId(runId, index, original.materialHash);
  const warnings: string[] = [];
  try {
    const enrichments = await listCandidateEnrichmentDtos(
      owner,
      runId,
      index,
      original.materialHash,
    );
    const verification = enrichments.find((row) => row.id === verificationId);
    if (verification)
      verificationStatus =
        verification.error_code === 'outcome_unknown' ||
        verification.error_code === 'enrichment_unknown'
          ? ('unknown' as const)
          : verification.status;
    if (enrichments.some((row) => row.id !== verificationId))
      verificationBlocked = '已有补全记录，请先核对该任务，不会重复计费。';
    const latest = enrichments.find(
      (row) => row.status === 'completed' && row.material_hash === original.materialHash,
    );
    if (latest?.result?.candidate) {
      onlineProposal = latest.id === verificationId;
      candidate = buildEnrichedCandidateReview(
        run,
        index,
        latest.result.candidate as Record<string, unknown>,
      ).candidate;
    }
  } catch {
    warnings.push('历史 AI 补全暂不可读取，当前按原候选展示；可直接手动补充并确认。');
  }
  let prefill;
  try {
    prefill = (await materialPublicationPreview(owner, runId, index, original))?.editorialPrefill;
  } catch {
    warnings.push('历史补证提案暂不可读取；不影响手动补充发布信息。');
  }
  if (source && !verificationBlocked) {
    if (prefill) verificationBlocked = '已有独立补证材料，请人工确认。';
    else if (candidate.organizations.some(isNonOrganizationName))
      verificationBlocked = '候选把产品或出版物列为组织，请人工核对。';
    else if (!withinEnrichmentSize(source))
      verificationBlocked = '原始资料超出补全模型的输入限制（48,000 字节），请人工核对。';
  }
  const resourceCatalog =
    candidate.resources === undefined && prefill?.resources === undefined
      ? []
      : // A product or publication can collide with an organization name.
        // Keep those entries for collision detection, never as selectable identities.
        await getResourceEntries();
  // Derive a proposal from the original's own citations only. Supplemental
  // sources have independent provenance and may not borrow the original URL.
  let loadedRevision: Awaited<ReturnType<typeof readEditorialSignal>> | undefined;
  const originalOnly = !prefill && source && candidate === original.candidate;
  if (originalOnly && candidate.resources !== undefined) {
    const completed = completeGenerationResources(
      candidate,
      source,
      (name) => {
        const key = organizationNameKey(name);
        const matches = resourceCatalog.filter(
          (entry) => entry.type !== 'person' && organizationNameKey(entry.name) === key,
        );
        const reviewed = reviewedOrganizationType(name);
        if (!matches.length) return reviewed;
        const type = matches[0]?.type;
        if (matches.length !== 1 || (reviewed && reviewed !== type)) return null;
        return type === 'company' || type === 'institution' ? type : null;
      },
      { publication: true },
    );
    if (completed !== candidate) {
      // Older drafts can already have an administrator's assertion for this
      // name. Never replace that choice, or silently extend a saved revision.
      loadedRevision = editorialPublicationEnabled()
        ? await readEditorialSignal({ pool: editorialPool, owner, runId, candidateIndex: index })
        : null;
      const saved = loadedRevision;
      const unchanged = completed.resources
        ?.slice(candidate.resources.length)
        .every((addition) =>
          saved?.content.resources?.some(
            (row) =>
              !row.basis &&
              row.name === addition.name &&
              (row.type === 'person') === (addition.type === 'person') &&
              row.introduction === addition.introduction &&
              row.event_role === addition.event_role &&
              isDeepStrictEqual(row.evidence, addition.evidence),
          ),
        );
      if (saved ? unchanged : !warnings.length) candidate = completed;
    }
  }
  const content: EditorialContent = {
    title: original.candidate.title,
    summary: original.candidate.summary,
    // Historical supplementary plans describe event dates, not source publication.
    // Never let one overwrite the new task's pinned source-publication date.
    ...editorialCandidateDate(
      original.candidate.date_basis,
      candidate.event_date,
      prefill?.eventDate,
      prefill?.dateBasis,
    ),
    signalType: original.candidate.signal_type ?? null,
    organizations: prefill?.organizations ?? [
      ...new Set([
        ...candidate.organizations,
        ...candidate.persons.flatMap((person) =>
          person.organization ? [person.organization] : [],
        ),
      ]),
    ],
    persons: prefill?.persons ?? candidate.persons.map((person) => person.name),
    topics: prefill?.topics ?? [],
    // Private import URLs are offered separately and require explicit public selection.
    sourceUrls: [],
  };
  const resources = prefill?.resources ?? candidate.resources ?? original.candidate.resources;
  // Verify previously generated references as well as additions. Supplemental
  // resources have their own source URLs and are not indexed against this page.
  let automaticEvidenceIssue: string | undefined;
  if (source) {
    const sameArticle = createClaimSourceMatcher(original.candidate, source);
    if (
      candidate.event_date &&
      !original.candidate.event_date &&
      publicationDateSuggestion?.date !== candidate.event_date &&
      (!candidate.event_date_evidence.length ||
        candidate.event_date_evidence.some(
          (ref) => publicationQuoteDate(ref.quote) !== candidate.event_date,
        ))
    )
      automaticEvidenceIssue = '补全日期缺少明确的原文发布日期证据，请人工核对。';
    else if (candidate.event_date_evidence.some((ref) => !sameArticle(ref, 'date')))
      automaticEvidenceIssue = '发布日期证据与主张无法定位到同一篇原文，请人工核对。';
    else if (
      prefill?.resources === undefined &&
      (candidate.persons.some((person) => person.evidence.some((ref) => !sameArticle(ref))) ||
        resources?.some((resource) => resource.evidence.some((ref) => !sameArticle(ref))))
    )
      automaticEvidenceIssue = '人物或组织证据与主张无法定位到同一篇原文，请人工核对。';
  }
  // Recompute against both the immutable candidate and the current enrichment.
  // A short resource list must never silently erase a declared participant.
  const missingResourceDetails =
    resources === undefined
      ? []
      : missingGenerationResources({
          persons: [...original.candidate.persons, ...candidate.persons],
          organizations: [
            ...original.candidate.organizations,
            ...candidate.organizations,
            ...content.organizations,
          ],
          resources,
        }).filter(({ type, name }) => {
          // A single quoted, reviewed organization can cover both its full
          // name and acronym. Keep the source spelling and the catalog's own
          // identity check. Never do this for people or supplementary data.
          if (!originalOnly || type === 'person' || !reviewedOrganizationType(name)) return true;
          const matches = resources.filter(
            (row) =>
              row.type !== 'person' && organizationNameKey(row.name) === organizationNameKey(name),
          );
          return matches.length !== 1 || matches[0]?.type !== reviewedOrganizationType(name);
        });
  if (resources !== undefined) {
    content.resources = resources.map((resource) => ({ ...resource, entity_id: null }));
    content.organizations = resources
      .filter((resource) => resource.type !== 'person')
      .map((resource) => resource.name);
    content.persons = resources
      .filter((resource) => resource.type === 'person')
      .map((resource) => resource.name);
  }
  const fixtureSources = localFixtureSourceOptions(run);
  if (fixtureSources.length)
    warnings.push(
      '本地虚构资料：example.invalid 仅为模拟来源，非互联网证据、未经事实核验；发布仅写入本机测试库。',
    );
  const originalSourceOptions = fixtureSources.length
    ? fixtureSources
    : await readEditorialSourceOptions(owner, run, (o, b, i) =>
        readMaterialSupplement(importPool, o, b, i),
      );
  // Never perform HTTP requests on dashboard reads. Repeat this check on
  // every automatic write path, including subsequent free reconciliation.
  if (automaticWrite && onlineProposal && !automaticEvidenceIssue) {
    const policy = automaticPublicationPolicy(run.snapshot.publication);
    const url = policy?.collection?.sourceUrl;
    if (
      !source ||
      !url ||
      !originalSourceOptions.includes(url) ||
      policy?.sourceUrls.length !== 1 ||
      prefill
    )
      automaticEvidenceIssue = '补全提案的原文绑定已变化，请人工核对。';
    else {
      const references = [
        ...candidate.persons
          .filter((person) => !original.candidate.persons.some((old) => old.name === person.name))
          .flatMap((person) => person.evidence),
        ...(candidate.resources ?? [])
          .filter(
            (resource) => !original.candidate.resources?.some((old) => old.name === resource.name),
          )
          .flatMap((resource) => resource.evidence),
        ...(original.candidate.event_date === null ? candidate.event_date_evidence : []),
      ];
      const { verifyOnlineSource } = await import('../online-verification-source');
      const status = await verifyOnlineSource(url, source, candidate, undefined, [
        ...new Set(references.map((ref) => ref.quote)),
      ]);
      if (status !== 'verified') {
        const code = 'online_' + status;
        throw Object.assign(new Error(code), { code });
      }
    }
  }
  const resourceSourceOptions =
    resources === undefined
      ? undefined
      : prefill?.resources !== undefined
        ? (prefill.resourceSourceOptions ?? [])
        : resources.map((resource) => ({
            name: resource.name,
            type: resource.type,
            sourceUrls: originalSourceOptions,
          }));
  return {
    materialHash: original.materialHash,
    ...(loadedRevision === undefined ? {} : { loadedRevision }),
    content,
    warnings,
    ...(verificationBlocked ? { verificationBlocked } : {}),
    ...(verificationStatus ? { verificationStatus } : {}),
    ...(automaticEvidenceIssue ? { automaticEvidenceIssue } : {}),
    ...(publicationDateSuggestion ? { publicationDateSuggestion } : {}),
    sourceOptions: [...new Set([...originalSourceOptions, ...(prefill?.sourceOptions ?? [])])],
    ...(resources === undefined
      ? {}
      : {
          resources,
          missingResourceDetails,
          resourceSourceOptions: resourceSourceOptions ?? [],
          resourceCatalog,
        }),
    // Supplemental selections (including an intentional empty list) take precedence.
    ...(prefill?.topics === undefined && original.candidate.topic_ids !== undefined
      ? { generatedTopicIds: original.candidate.topic_ids }
      : {}),
  };
}
const service = createEditorialReviewService({
  enabled: editorialPublicationEnabled,
  material,
  topics: editorialTopicOptions,
  read: (owner, runId, candidateIndex) =>
    readEditorialSignal({ pool: editorialPool, owner, runId, candidateIndex }),
  save: (owner, request, bound, options) =>
    saveEditorialSignal({
      pool: editorialPool,
      owner,
      request,
      material: bound,
      unified: unifiedSignalEnabled(process.env),
      ...(options?.automatic ? { automatic: true } : {}),
    }),
  resources: (resources, catalog) =>
    previewEditorialResources({ pool: candidateReviewPool, resources, catalog, allowManual: true }),
  resourcePublicationReady: editorialResourcePublicationReady,
});
export async function editorialDashboard(owner: string, runId: string, index: number) {
  const [dashboard, run] = await Promise.all([
    service.read(owner, runId, index),
    generationRecord(owner, runId),
  ]);
  return {
    ...dashboard,
    automaticPublication: automaticPublicationPreview(
      dashboard,
      automaticPublicationPolicy(run.snapshot.publication),
      automaticPublicationAvailable(process.env),
    ).state,
  };
}
// The HTTP adapter cannot select the trusted automatic write path.
export const writeEditorialReview = (owner: string, value: unknown) => service.write(owner, value);
export const previewEditorialOrganization = (owner: string, value: unknown) =>
  service.previewOrganization(owner, value);
export const publishGeneratedSignals = createAutomaticPublisher({
  enabled: () => automaticPublicationAvailable(process.env),
  run: generationRecord,
  read: service.read,
  publish: (owner, request) => service.write(owner, request, { automatic: true }),
});
