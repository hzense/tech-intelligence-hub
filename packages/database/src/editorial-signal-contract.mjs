import { URL } from 'node:url';
import { isExcludedPublicPerson } from '@hzense/ingestion/person-resource-policy';
import { SIGNAL_TYPES, isSignalEventType } from '../../ingestion/src/signal-types.mjs';
import { isChineseSignalText } from '../../ingestion/src/signal-language.mjs';

export class EditorialSignalError extends Error {
  constructor(code = 'invalid_request') {
    super(code);
    this.name = 'EditorialSignalError';
    this.code = code;
  }
}
export const editorialFail = (code) => {
  throw new EditorialSignalError(code);
};
export function editorialObject(value, keys) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !keys.includes(key))
  )
    editorialFail();
}
export function editorialText(value, max) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    [...value].length > max ||
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return (code < 32 && ![9, 10, 13].includes(code)) || code === 127;
    })
  )
    editorialFail();
  return value.trim();
}
export function editorialUuid(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value))
    editorialFail();
  return value;
}
function list(value, max, normalize, key = (item) => item) {
  if (!Array.isArray(value) || value.length > max) editorialFail();
  const result = value.map(normalize);
  if (new Set(result.map(key)).size !== result.length) editorialFail();
  return result;
}
export const editorialResourceName = (name) =>
  name.normalize('NFKC').trim().toLocaleLowerCase('en-US');
export function normalizeEditorialResources(
  value,
  { generated = false, allowManual = !generated } = {},
) {
  return list(
    value,
    36,
    (item) => {
      editorialObject(item, [
        'type',
        'name',
        'introduction',
        'event_role',
        'evidence',
        ...(allowManual && Object.hasOwn(item ?? {}, 'basis') ? ['basis'] : []),
        ...(generated
          ? []
          : ['entity_id', ...(Object.hasOwn(item ?? {}, 'source_urls') ? ['source_urls'] : [])]),
      ]);
      if (!['person', 'company', 'institution'].includes(item.type)) editorialFail();
      const manual = Object.hasOwn(item, 'basis');
      if (
        manual &&
        (item.basis !== 'manual_confirmation' || !['company', 'institution'].includes(item.type))
      )
        editorialFail();
      const evidence = list(
        item.evidence,
        8,
        (entry) => {
          editorialObject(entry, ['fragment_id', 'quote']);
          return {
            fragment_id: editorialText(entry.fragment_id, 30),
            quote: editorialText(entry.quote, 500),
          };
        },
        (entry) => `${entry.fragment_id}\0${entry.quote}`,
      );
      // Manual organizations are administrator assertions, not manufactured AI
      // quotations. Generated resources keep their original evidence contract.
      if (manual ? evidence.length !== 0 : !evidence.length) editorialFail();
      const entityId = generated ? undefined : item.entity_id;
      if (
        !generated &&
        entityId !== null &&
        entityId !== '__new__' &&
        (typeof entityId !== 'string' ||
          entityId.length > 200 ||
          !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entityId))
      )
        editorialFail();
      return {
        type: item.type,
        name: editorialText(item.name, item.type === 'person' ? 150 : 200),
        introduction: item.introduction === null ? null : editorialText(item.introduction, 500),
        event_role: item.event_role === null ? null : editorialText(item.event_role, 200),
        evidence,
        ...(manual ? { basis: 'manual_confirmation' } : {}),
        ...(generated ? {} : { entity_id: entityId }),
        ...(!generated && Object.hasOwn(item, 'source_urls')
          ? {
              source_urls: list(item.source_urls, 8, (url) => {
                const value = editorialText(url, 2048);
                let parsed;
                try {
                  parsed = new URL(value);
                } catch {
                  editorialFail();
                }
                if (
                  parsed.protocol !== 'https:' ||
                  parsed.username ||
                  parsed.password ||
                  parsed.hash
                )
                  editorialFail();
                return value;
              }),
            }
          : {}),
      };
    },
    (item) =>
      `${item.type === 'person' ? 'person' : 'organization'}:${editorialResourceName(item.name)}`,
  );
}
export function normalizeEditorialContent(value) {
  editorialObject(value, [
    'title',
    'summary',
    'eventDate',
    'organizations',
    'persons',
    'topics',
    'sourceUrls',
    ...(Object.hasOwn(value ?? {}, 'dateBasis') ? ['dateBasis'] : []),
    ...(Object.hasOwn(value ?? {}, 'signalType') ? ['signalType'] : []),
    ...(Object.hasOwn(value ?? {}, 'resources') ? ['resources'] : []),
  ]);
  if (
    value.signalType !== undefined &&
    value.signalType !== null &&
    !SIGNAL_TYPES.includes(value.signalType)
  )
    editorialFail();
  const eventDate = value.eventDate;
  if (Object.hasOwn(value, 'dateBasis') && value.dateBasis !== 'source_published') editorialFail();
  if (
    eventDate !== null &&
    (typeof eventDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(eventDate) ||
      !Number.isFinite(Date.parse(eventDate)) ||
      new Date(eventDate).toISOString().slice(0, 10) !== eventDate)
  )
    editorialFail();
  const content = {
    title: editorialText(value.title, 80),
    summary: editorialText(value.summary, 500),
    eventDate,
    ...(Object.hasOwn(value, 'dateBasis') ? { dateBasis: value.dateBasis } : {}),
    organizations: list(value.organizations, 24, (item) => editorialText(item, 200)),
    persons: list(value.persons, 12, (item) => editorialText(item, 200)),
    topics: list(
      value.topics,
      5,
      (item) => {
        editorialObject(item, ['id', 'title']);
        return { id: editorialText(item.id, 100), title: editorialText(item.title, 200) };
      },
      (item) => item.id,
    ),
    sourceUrls: list(value.sourceUrls, 8, (item) => {
      const value = editorialText(item, 2048);
      let url;
      try {
        url = new URL(value);
      } catch {
        editorialFail();
      }
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) editorialFail();
      return value;
    }),
    ...(Object.hasOwn(value, 'signalType') ? { signalType: value.signalType } : {}),
    ...(Object.hasOwn(value, 'resources')
      ? { resources: normalizeEditorialResources(value.resources) }
      : {}),
  };
  if (content.resources) {
    const names = (items) => items.map(editorialResourceName).sort();
    for (const [type, declared] of [
      ['person', content.persons],
      ['organization', content.organizations],
    ]) {
      const covered = content.resources
        .filter((resource) => (resource.type === 'person' ? 'person' : 'organization') === type)
        .map((resource) => resource.name);
      if (JSON.stringify(names(covered)) !== JSON.stringify(names(declared)))
        editorialFail('material_changed');
    }
    const ids = content.resources
      .map((resource) => resource.entity_id)
      .filter((id) => id && id !== '__new__');
    if (new Set(ids).size !== ids.length) editorialFail('entity_reference_invalid');
  }
  return content;
}
export function contentReadiness(content) {
  const missing = ['eventDate', 'organizations', 'persons', 'topics'].filter((key) =>
    key === 'eventDate'
      ? !content.eventDate
      : key === 'persons' && content.resources !== undefined
        ? false
        : !content[key]?.length,
  );
  if (!isSignalEventType(content.signalType)) missing.push('signalType');
  if (!isChineseSignalText(content.title)) missing.push('titleLanguage');
  if (!isChineseSignalText(content.summary)) missing.push('summaryLanguage');
  return { ready: missing.length === 0, missing };
}
export function normalizeEditorialRequest(
  request,
  material,
  { checkPublication = true, automatic = false } = {},
) {
  editorialObject(request, [
    'requestId',
    'runId',
    'candidateIndex',
    'expectedRevision',
    'materialHash',
    'action',
    'content',
    'consent',
  ]);
  editorialUuid(request.requestId);
  editorialUuid(request.runId);
  if (
    !Number.isInteger(request.candidateIndex) ||
    request.candidateIndex < 0 ||
    request.candidateIndex > 4 ||
    !Number.isSafeInteger(request.expectedRevision) ||
    request.expectedRevision < 0 ||
    typeof request.materialHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(request.materialHash) ||
    !['draft', 'publish', 'withdraw'].includes(request.action) ||
    typeof request.consent !== 'boolean'
  )
    editorialFail();
  const content = normalizeEditorialContent(request.content);
  if (
    request.materialHash !== material?.materialHash ||
    (automatic &&
      (content.title !== editorialText(material.title, 80) ||
        content.summary !== editorialText(material.summary, 500)))
  )
    editorialFail('material_changed');
  // Publication policy can change after a successful write. Keep normalization
  // and the historical request hash stable, then check current policy only when
  // the store has established that this is a new request, not a committed replay.
  if (checkPublication) {
    // Preserve historical request hashes, while preventing new writes from
    // dropping or inventing the date policy pinned to the original candidate.
    if (content.dateBasis !== material.dateBasis) editorialFail('material_changed');
    if (
      automatic &&
      Object.hasOwn(material, 'automaticEventDate') &&
      content.eventDate !== material.automaticEventDate
    )
      editorialFail('material_changed');
    // Retired domain/attribute categories remain valid in immutable historical
    // content and committed request hashes. Only a new editable revision must
    // replace them with an event type; withdrawal preserves the original record.
    if (
      request.action !== 'withdraw' &&
      content.signalType != null &&
      !isSignalEventType(content.signalType)
    )
      editorialFail('confirmation_required');
    const manualResources = (content.resources ?? []).filter(
      (resource) => resource.basis === 'manual_confirmation',
    );
    if (automatic && manualResources.length) editorialFail('automatic_publication_invalid');
    if (manualResources.length && material.resources === undefined)
      editorialFail('material_changed');
    const manuallyCompletedOrganizations = new Set(
      manualResources.map((resource) => editorialResourceName(resource.name)),
    );
    if (
      request.action === 'publish' &&
      material.missingResourceDetails?.some(
        (resource) =>
          resource.type !== 'organization' ||
          !manuallyCompletedOrganizations.has(editorialResourceName(resource.name)),
      )
    )
      editorialFail('resource_details_incomplete');
    if (request.action !== 'withdraw' && content.persons.some(isExcludedPublicPerson))
      editorialFail('excluded_person');
    if (request.action !== 'withdraw') {
      const expected =
        material.resources === undefined
          ? undefined
          : normalizeEditorialResources(material.resources, { generated: true });
      const actual = content.resources
        ?.filter((resource) => resource.basis !== 'manual_confirmation')
        .map(({ entity_id: entityId, ...resource }, index) => {
          delete resource.source_urls;
          const original = expected?.[index];
          // An explicit canonical organization selection can correct company vs
          // institution. The store verifies that ID and its type under the lock.
          return !automatic &&
            entityId &&
            entityId !== '__new__' &&
            ['company', 'institution'].includes(resource.type) &&
            ['company', 'institution'].includes(original?.type)
            ? { ...resource, type: original.type }
            : resource;
        });
      if (JSON.stringify(actual) !== JSON.stringify(expected)) editorialFail('material_changed');
      if (content.resources) {
        if (request.action === 'publish' && content.resources.length && !content.sourceUrls.length)
          editorialFail('resource_source_required');
      }
    }
    if (
      request.action !== 'withdraw' &&
      (material.sourceOptions
        ? content.sourceUrls.some((url) => !material.sourceOptions.includes(url))
        : JSON.stringify(content.sourceUrls) !==
          JSON.stringify(material.sourceUrls.map((url) => editorialText(url, 2048))))
    )
      editorialFail('material_changed');
    if (automatic) {
      if (
        request.action !== 'publish' ||
        request.expectedRevision !== 0 ||
        request.consent !== false
      )
        editorialFail('automatic_publication_invalid');
    } else if (request.action !== 'draft' && !request.consent)
      editorialFail('confirmation_required');
    if (request.action === 'publish') {
      if (!isChineseSignalText(content.title) || !isChineseSignalText(content.summary))
        editorialFail('chinese_content_required');
      if (!contentReadiness(content).ready) editorialFail('confirmation_required');
    }
  }
  return {
    requestId: request.requestId,
    runId: request.runId,
    candidateIndex: request.candidateIndex,
    expectedRevision: request.expectedRevision,
    materialHash: request.materialHash,
    action: request.action,
    content,
    consent: request.consent,
  };
}
