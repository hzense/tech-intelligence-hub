import type { GenerationSignalType } from '../../../packages/ingestion/src/signal-types.mjs';
import { isSignalEventType } from '../../../packages/ingestion/src/signal-types.mjs';
import { isChineseSignalText } from '../../../packages/ingestion/src/signal-language.mjs';
export type EditorialResource = {
  /** Explicit administrator assertion, never an AI or verified quotation. */
  basis?: 'manual_confirmation';
  type: 'person' | 'company' | 'institution';
  name: string;
  introduction: string | null;
  event_role: string | null;
  evidence: Array<{ fragment_id: string; quote: string }>;
  entity_id: string | null;
  source_urls?: string[];
};
export type EditorialResourceOption = {
  name: string;
  preferredId?: string;
  type: EditorialResource['type'];
  matches: Array<{ id: string; name: string; type: EditorialResource['type'] }>;
  status: 'new' | 'reuse' | 'ambiguous';
};
export type EditorialResourceSourceOption = {
  name: string;
  type: EditorialResource['type'];
  sourceUrls: string[];
};
export const editorialResourceSameKind = (
  left: Pick<EditorialResource, 'type'>,
  right: Pick<EditorialResource, 'type'>,
) => (left.type === 'person') === (right.type === 'person');
export type EditorialContent = {
  title: string;
  summary: string;
  eventDate: string | null;
  /** Original news/article publication date; absent on legacy event-date records. */
  dateBasis?: 'source_published';
  organizations: string[];
  persons: string[];
  topics: Array<{ id: string; title: string }>;
  sourceUrls: string[];
  signalType?: GenerationSignalType | null;
  resources?: EditorialResource[];
};
/** Supplementary verification plans historically describe event dates only. */
export function editorialCandidateDate(
  dateBasis: EditorialContent['dateBasis'],
  candidateDate: string | null,
  historicalPrefill?: string | null,
  prefillDateBasis?: EditorialContent['dateBasis'],
): Pick<EditorialContent, 'eventDate' | 'dateBasis'> {
  return dateBasis === 'source_published'
    ? {
        eventDate:
          candidateDate ?? (prefillDateBasis === dateBasis ? (historicalPrefill ?? null) : null),
        dateBasis,
      }
    : { eventDate: historicalPrefill ?? candidateDate };
}
export type EditorialDashboard = {
  publicationBasis?: 'manual_confirmation' | 'automatic_checks';
  automaticPublication?: {
    eligible: boolean;
    status: 'disabled' | 'pending' | 'published' | 'needs_attention' | 'skipped';
    reasons: string[];
    canVerify?: true;
  };
  configured: boolean;
  materialHash: string;
  revision: number;
  action: 'draft' | 'publish' | 'withdraw' | null;
  content: EditorialContent;
  topicOptions: Array<{ id: string; title: string }>;
  sourceOptions?: string[];
  resourceOptions?: EditorialResourceOption[];
  resourceSourceOptions?: EditorialResourceSourceOption[];
  resourcePublicationReady?: boolean;
  automaticEvidenceIssue?: string;
  verificationBlocked?: string;
  verificationStatus?: 'pending' | 'running' | 'failed' | 'completed' | 'unknown';
  publicationDateSuggestion?: {
    date: string;
    evidence: Array<{ fragment_id: string; quote: string }>;
  };
  missingResourceDetails?: { type: 'person' | 'organization'; name: string }[];
  warnings: string[];
  requestId: string | null;
  publicId: string | null;
};

export function editorialMissing(
  content: EditorialContent,
  resourceOptions: EditorialResourceOption[] = [],
  resourceSourceOptions: EditorialResourceSourceOption[] = [],
  missingResourceDetails: NonNullable<EditorialDashboard['missingResourceDetails']> = [],
): string[] {
  const missing: string[] = [];
  if (!isChineseSignalText(content.title)) missing.push('以中文为主的标题');
  if (!isChineseSignalText(content.summary)) missing.push('以中文为主的摘要');
  if (!isSignalEventType(content.signalType)) missing.push('事件类型');
  const date = content.eventDate;
  if (
    !date ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  )
    missing.push(content.dateBasis === 'source_published' ? '原文发布日期' : '事件日期');
  if (!content.organizations.length || content.organizations.some((name) => !name.trim()))
    missing.push('组织');
  if (
    (content.resources === undefined && !content.persons.length) ||
    content.persons.some((name) => !name.trim())
  )
    missing.push('人物');
  if (!content.topics.length) missing.push('领域');
  if (content.resources?.length && !content.sourceUrls.length) missing.push('公开来源');
  for (const resource of content.resources ?? []) {
    const source = resourceSourceOptions.find(
      (entry) => entry.name === resource.name && editorialResourceSameKind(entry, resource),
    );
    if (!source?.sourceUrls.some((url) => content.sourceUrls.includes(url)))
      missing.push(`${resource.name} 的公开来源`);
  }
  for (const option of resourceOptions) {
    const resource = content.resources?.find(
      (entry) => entry.name === option.name && editorialResourceSameKind(entry, option),
    );
    if (
      (option.status === 'ambiguous' || option.matches.length > 0) &&
      resource?.entity_id !== '__new__' &&
      !option.matches.some(
        (match) =>
          resource && match.id === resource.entity_id && editorialResourceSameKind(match, resource),
      )
    )
      missing.push(`${option.name} 的资源身份`);
  }
  for (const resource of missingResourceDetails) {
    const covered =
      resource.type === 'organization' &&
      content.resources?.some(
        (entry) =>
          entry.basis === 'manual_confirmation' &&
          entry.type !== 'person' &&
          entry.name.normalize('NFKC').trim().toLocaleLowerCase('en-US') ===
            resource.name.normalize('NFKC').trim().toLocaleLowerCase('en-US'),
      );
    if (!covered)
      missing.push(`${resource.name} 的${resource.type === 'person' ? '人物' : '组织'}资源资料`);
  }
  return missing;
}

export function editorialNames(value: string) {
  return [
    ...new Set(
      value
        .split(/[\n,，、;；]+/u)
        .map((name) => name.trim())
        .filter(Boolean),
    ),
  ];
}
