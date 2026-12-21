import { TextEncoder } from 'node:util';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { parseImportOutput } from './import-task-contract.mjs';
import { isExcludedPublicPerson } from './person-resource-policy.mjs';
import { completeResourceNameEvidence, resourceNameMention } from './resource-name-evidence.mjs';
import { isGenerationValidationDetail } from './signal-generation-validation-diagnostics.mjs';
import { LEGACY_SIGNAL_TYPES, SIGNAL_EVENT_TYPES } from './signal-types.mjs';
import { isChineseSignalText, SIGNAL_LANGUAGE_RULES } from './signal-language.mjs';
export { SIGNAL_TYPES } from './signal-types.mjs';

export const GENERATION_LIMITS = Object.freeze({
  inputTokens: 100000,
  // Independent storage/transport guards, not a token conversion ratio.
  sourceBytes: 1000000,
  outputBytes: 400000,
  candidates: 5,
  titleCharacters: 80,
  summaryCharacters: 500,
  references: 8,
  quoteCharacters: 500,
});
// Providers that ignore schema maxItems may still return usable drafts.
// Only the wire response gets this allowance. The saved batch always has five slots.
const providerCandidateLimit = 20;
/** Shared local estimate; other providers may tokenize differently. Treat special tokens as text. */
export function estimateGenerationTokens(text) {
  return countTokens(text, { disallowedSpecial: new Set() });
}

function sourceSize(source) {
  const json = JSON.stringify(source);
  const sourceBytes = new TextEncoder().encode(json).length;
  const sourceTokens = estimateGenerationTokens(json);
  return {
    ready:
      sourceBytes <= GENERATION_LIMITS.sourceBytes && sourceTokens <= GENERATION_LIMITS.inputTokens,
    sourceBytes,
    sourceTokens,
    limitBytes: GENERATION_LIMITS.sourceBytes,
    limitTokens: GENERATION_LIMITS.inputTokens,
    tokenEncoding: 'o200k_base',
  };
}
export const REJECTED_CANDIDATES_REASON = '候选校验未全部通过；请查看逐条校验记录。';

const referenceSchema = {
  type: 'object',
  description: '一条来自本次 untrusted_source 的逐字原文证据，必须同时填写片段编号和引文。',
  additionalProperties: false,
  required: ['fragment_id', 'quote'],
  properties: {
    fragment_id: {
      type: 'string',
      minLength: 1,
      maxLength: 30,
      description:
        '使用本次输入 fragments 中真实存在的 id，例如 fragment-1；不要填写网址或自编编号。',
    },
    quote: {
      type: 'string',
      minLength: 1,
      maxLength: GENERATION_LIMITS.quoteCharacters,
      description:
        '从对应片段 text 连续逐字复制的非空短引，保留原语言、大小写和标点；不要翻译、改写或加省略号。',
    },
  },
};
const referencesSchema = { type: 'array', maxItems: 8, items: referenceSchema };
export const generationCandidateJsonSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['candidates', 'reason'],
  properties: {
    candidates: {
      type: 'array',
      description:
        '仅保留有原文主张证据的技术事件；没有可支持的主张时返回 []，不要生成无证据候选。',
      maxItems: GENERATION_LIMITS.candidates,
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'title',
          'summary',
          'event_date',
          'event_date_evidence',
          'persons',
          'organizations',
          'claims',
        ],
        properties: {
          title: { type: 'string', minLength: 1, maxLength: GENERATION_LIMITS.titleCharacters },
          summary: { type: 'string', minLength: 1, maxLength: GENERATION_LIMITS.summaryCharacters },
          event_date: {
            description:
              '事件实际发生的 YYYY-MM-DD 日期，不是默认采用文章发布日期。需由原文及上下文支持完整年月日；无法确定则为 null。',
            anyOf: [
              // Provider regex engines reject lookaround. Calendar validity and
              // year zero remain enforced by eventDate() after generation.
              { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' },
              { type: 'null' },
            ],
          },
          event_date_evidence: {
            ...referencesSchema,
            description:
              'event_date 非 null 时必须至少 1 条逐字原文证据，支持事件日期的年月日；若年份来自另一处上下文，一并引用。只有 event_date 为 null 时才允许 []。',
          },
          persons: {
            type: 'array',
            description:
              '主动检查同一事件原文的论文作者、共同作者、研发者和研究团队；只列有证据的参与人物，不漏掉标题摘要之外的明确作者。报道记者、编辑或转载署名不等于研究作者。单位未知时保留人物并设 organization:null；没有证据则返回 []，不得保留 evidence 为空的人物。',
            maxItems: 12,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'role', 'organization', 'evidence'],
              properties: {
                name: { type: 'string', minLength: 1, maxLength: 150 },
                role: {
                  type: 'string',
                  minLength: 1,
                  maxLength: 200,
                  description:
                    '原文支持的事件角色，可为论文作者、共同作者或研发者；没有正式职称时不猜测负责人、第一作者或任职。',
                },
                organization: {
                  description:
                    '原文明示的该人物所属组织；作者与单位对应不清楚时为 null，仍保留有证据的人物，不把媒体或发表平台当作所属单位。',
                  anyOf: [{ type: 'string', minLength: 1, maxLength: 200 }, { type: 'null' }],
                },
                evidence: {
                  ...referencesSchema,
                  minItems: 1,
                  description:
                    '每个人物必须至少 1 条逐字原文证据，全部引用合起来支持姓名、角色以及填写的所属组织；可分别引用同一事件不同片段，每条 quote 仍连续逐字，不拼接或借用其他新闻。不得返回 []；无人物依据时从 persons 中省略该人物。',
                },
              },
            },
          },
          organizations: {
            type: 'array',
            description:
              '本次事件有原文依据的参与组织，包括研究团队所属大学、研究院、实验室或研发公司。主动检查单位署名；记者、媒体、期刊、会议或预印本平台只作为来源时不加入，不将其他新闻或背景实体移入当前候选。',
            maxItems: 12,
            // Enforce uniqueness in runtime validation; some providers reject uniqueItems.
            items: { type: 'string', minLength: 1, maxLength: 200 },
          },
          claims: {
            type: 'array',
            description:
              '每条候选必须至少 1 条有原文证据的核心事实主张；没有可支持主张时省略整条候选。',
            minItems: 1,
            maxItems: 12,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['text', 'evidence'],
              properties: {
                text: { type: 'string', minLength: 1, maxLength: 1200 },
                evidence: {
                  ...referencesSchema,
                  minItems: 1,
                  description:
                    '每条主张必须至少 1 条支持该主张的逐字原文证据；不得返回 []。无依据时省略该主张，全部主张无依据时省略整条候选。',
                },
              },
            },
          },
        },
      },
    },
    reason: { type: 'string', minLength: 1, maxLength: 1000 },
  },
});

// Legacy tasks keep their original schema and candidate material. New tasks pin
// the selectable catalog in their snapshot and require an explicit selection.
const legacyCandidateSchema = generationCandidateJsonSchema.properties.candidates.items;
export const generationCandidateWithTopicsJsonSchema = Object.freeze({
  ...generationCandidateJsonSchema,
  properties: {
    ...generationCandidateJsonSchema.properties,
    candidates: {
      ...generationCandidateJsonSchema.properties.candidates,
      items: {
        ...legacyCandidateSchema,
        required: [...legacyCandidateSchema.required, 'topic_ids'],
        properties: {
          ...legacyCandidateSchema.properties,
          topic_ids: {
            type: 'array',
            description:
              '从本次已启用领域目录中选择最相关的领域 ID，最多 5 项且不得重复；无合适领域时返回 []。不得自行创造领域或填写领域名称。',
            maxItems: 5,
            items: { type: 'string', minLength: 1, maxLength: 100 },
          },
        },
      },
    },
  },
});

export const GENERATION_METADATA_CONTRACT = 'signal-metadata-v1';
const topicCandidateSchema = generationCandidateWithTopicsJsonSchema.properties.candidates.items;
export const generationCandidateWithMetadataJsonSchema = Object.freeze({
  ...generationCandidateWithTopicsJsonSchema,
  properties: {
    ...generationCandidateWithTopicsJsonSchema.properties,
    candidates: {
      ...generationCandidateWithTopicsJsonSchema.properties.candidates,
      items: {
        ...topicCandidateSchema,
        required: [...topicCandidateSchema.required, 'signal_type'],
        properties: {
          ...topicCandidateSchema.properties,
          signal_type: {
            type: 'string',
            enum: LEGACY_SIGNAL_TYPES,
            description: '选择最能描述事件本身的一种事件类型；与 topic_ids 技术领域分别填写。',
          },
        },
      },
    },
  },
});

export const GENERATION_RESOURCES_CONTRACT = 'signal-resources-v1';
// Pin date semantics with the task. Never reinterpret saved event-date candidates.
export const GENERATION_SOURCE_PUBLICATION_CONTRACT = 'signal-source-publication-v1';
export const GENERATION_EVENT_TYPES_CONTRACT = 'signal-event-types-v1';
export const GENERATION_CHINESE_CONTRACT = 'signal-chinese-v1';
export function hasGenerationEventTypes(contract) {
  return [GENERATION_EVENT_TYPES_CONTRACT, GENERATION_CHINESE_CONTRACT].includes(contract);
}
export function hasSourcePublicationDate(contract) {
  return contract === GENERATION_SOURCE_PUBLICATION_CONTRACT || hasGenerationEventTypes(contract);
}
export function hasGenerationResources(contract) {
  return contract === GENERATION_RESOURCES_CONTRACT || hasSourcePublicationDate(contract);
}
export const generatedResourceJsonSchema = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['type', 'name', 'introduction', 'event_role', 'evidence'],
  properties: {
    type: {
      type: 'string',
      enum: ['person', 'company', 'institution'],
      description:
        'persons.name 中的人物用 person；organizations 或 persons.organization 中的组织按原文用 company 或 institution，不混淆人物与组织身份。',
    },
    name: {
      type: 'string',
      minLength: 1,
      maxLength: 200,
      description:
        '与当前候选 persons.name、organizations 或非 null 的 persons.organization 完全一致的原文名称。必须在本资源自己的至少一条 evidence.quote 中完整出现；不翻译名称、不扩展缩写或补全别名，Ann 不能用 Anna 作为名称证据。',
    },
    introduction: {
      description:
        '只根据本次原文概括资源身份或业务；无法支持则为 null。不得把单次事件角色写成长期任职。',
      anyOf: [{ type: 'string', minLength: 1, maxLength: 500 }, { type: 'null' }],
    },
    event_role: {
      description: '本资源在当前事件中的角色；无原文依据则为 null，不猜测负责人或作者。',
      anyOf: [{ type: 'string', minLength: 1, maxLength: 200 }, { type: 'null' }],
    },
    evidence: {
      ...referencesSchema,
      minItems: 1,
      description:
        '本资源自己的原文证据，至少一条 quote 包含完整 name 字面串；quote 须从对应 fragment_id 连续逐字复制并支持类型及所填简介、事件角色，不借用其他资源的引用。',
    },
  },
});
const metadataCandidateSchema =
  generationCandidateWithMetadataJsonSchema.properties.candidates.items;
export const generationCandidateWithResourcesJsonSchema = Object.freeze({
  ...generationCandidateWithMetadataJsonSchema,
  properties: {
    ...generationCandidateWithMetadataJsonSchema.properties,
    candidates: {
      ...generationCandidateWithMetadataJsonSchema.properties.candidates,
      items: {
        ...metadataCandidateSchema,
        required: [...metadataCandidateSchema.required, 'resources'],
        properties: {
          ...metadataCandidateSchema.properties,
          resources: {
            type: 'array',
            description:
              '与信号同一次生成的资源草稿；只能且必须精确覆盖当前候选的 persons.name 以及 organizations 与非 null 的 persons.organization 的并集，禁止集合外的额外资源。按身份去重，关联字段名称和人物/组织类型一致，不推断无原文依据的身份，不填实体 ID 或来源 URL。',
            maxItems: 36,
            items: generatedResourceJsonSchema,
          },
        },
      },
    },
  },
});

const publicationCandidateSchema =
  generationCandidateWithResourcesJsonSchema.properties.candidates.items;
export const generationCandidateWithPublicationDateJsonSchema = Object.freeze({
  ...generationCandidateWithResourcesJsonSchema,
  properties: {
    ...generationCandidateWithResourcesJsonSchema.properties,
    candidates: {
      ...generationCandidateWithResourcesJsonSchema.properties.candidates,
      items: {
        ...publicationCandidateSchema,
        required: [...publicationCandidateSchema.required, 'date_basis'],
        properties: {
          ...publicationCandidateSchema.properties,
          date_basis: { type: 'string', enum: ['source_published'] },
          event_date: {
            ...publicationCandidateSchema.properties.event_date,
            description:
              '原始新闻或文章的首次发布日期 YYYY-MM-DD，不是事件发生日、更新时间、采集日或本站发布日。同一篇原文的候选共用该日期；原文未明确支持完整年月日则为 null。',
          },
          event_date_evidence: {
            ...publicationCandidateSchema.properties.event_date_evidence,
            description:
              '逐字引用本篇原文的发布日期依据。非空日期至少一条引用；缺失完整年月日返回 null 和 []，不猜年份、不使用更新时间或正文事件日期代替。',
          },
        },
      },
    },
  },
});

// Keep historical output schemas intact; only new tasks use event-only categories.
const eventTypeCandidateSchema =
  generationCandidateWithPublicationDateJsonSchema.properties.candidates.items;
export const generationCandidateWithEventTypesJsonSchema = Object.freeze({
  ...generationCandidateWithPublicationDateJsonSchema,
  properties: {
    ...generationCandidateWithPublicationDateJsonSchema.properties,
    candidates: {
      ...generationCandidateWithPublicationDateJsonSchema.properties.candidates,
      items: {
        ...eventTypeCandidateSchema,
        properties: {
          ...eventTypeCandidateSchema.properties,
          signal_type: {
            ...eventTypeCandidateSchema.properties.signal_type,
            enum: SIGNAL_EVENT_TYPES,
            description:
              '只选择最贴近核心事件的一种事件类型；技术领域、安全、市场、供应链及开源属性不能作为事件类型。',
          },
        },
      },
    },
  },
});

// Language policy is pinned to new tasks; historical snapshots keep their contract.
const chineseCandidateSchema =
  generationCandidateWithEventTypesJsonSchema.properties.candidates.items;
export const generationCandidateWithChineseJsonSchema = Object.freeze({
  ...generationCandidateWithEventTypesJsonSchema,
  properties: {
    ...generationCandidateWithEventTypesJsonSchema.properties,
    candidates: {
      ...generationCandidateWithEventTypesJsonSchema.properties.candidates,
      items: {
        ...chineseCandidateSchema,
        properties: {
          ...chineseCandidateSchema.properties,
          title: { ...chineseCandidateSchema.properties.title, description: SIGNAL_LANGUAGE_RULES },
          summary: {
            ...chineseCandidateSchema.properties.summary,
            description: SIGNAL_LANGUAGE_RULES,
          },
        },
      },
    },
  },
});

export class SignalGenerationError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function fail(code = 'invalid_generation_output', path, reason) {
  const error = new SignalGenerationError(code);
  if (path) error.diagnostic = { path, reason };
  throw error;
}

function record(value, keys, code, path) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
    Reflect.ownKeys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key)) ||
    Reflect.ownKeys(value).some(
      (key) => !keys.includes(key) || !('value' in Object.getOwnPropertyDescriptor(value, key)),
    )
  )
    fail(code, path, 'invalid_shape');
  return value;
}

function list(value, max, min = 0, code, path, missingReason = 'missing_items') {
  if (!Array.isArray(value)) fail(code, path, 'invalid_type');
  if (value.length < min) fail(code, path, missingReason);
  if (value.length > max) fail(code, path, 'too_many_items');
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) fail(code, path, 'invalid_shape');
  }
  return value;
}

function string(value, max, code, path) {
  if (typeof value !== 'string') fail(code, path, 'invalid_type');
  if (!value.trim()) fail(code, path, 'missing_value');
  if ([...value].length > max) fail(code, path, 'text_too_long');
  if (
    [...value].some((char) => {
      const point = char.codePointAt(0);
      return (
        (point < 32 && ![9, 10, 13].includes(point)) ||
        point === 127 ||
        (point >= 0xd800 && point <= 0xdfff)
      );
    })
  )
    fail(code, path, 'invalid_characters');
  return value;
}

function boundedBytes(value, maximum, code) {
  if (new TextEncoder().encode(JSON.stringify(value)).length > maximum) fail(code);
}

/** A server-owned catalog, pinned with the request; never silently truncate it. */
export function normalizeGenerationTopics(value) {
  const code = 'invalid_generation_topics';
  const seen = new Set();
  return list(value, 1000, 0, code).map((topic) => {
    record(topic, ['id', 'title'], code);
    const id = string(topic.id, 100, code);
    const title = string(topic.title, 200, code);
    if (id !== id.trim() || title !== title.trim() || seen.has(id)) fail(code);
    seen.add(id);
    return { id, title };
  });
}

/** Source IDs and classification are server-owned; no filenames or URLs are added. */
function normalizeGenerationSource(importOutput) {
  const code = 'invalid_generation_source';
  record(importOutput, ['classification', 'fragments', 'warnings'], code);
  if (importOutput.classification !== 'private') fail(code);
  const rawFragments = list(importOutput.fragments, 10000, 1, code).map((fragment, index) => {
    record(fragment, ['index', 'text', 'locator'], code);
    if (fragment.index !== index) fail(code);
    return { text: fragment.text, locator: fragment.locator };
  });
  let validated;
  try {
    validated = parseImportOutput({ fragments: rawFragments, warnings: importOutput.warnings });
  } catch {
    fail(code);
  }
  const source = {
    classification: 'private',
    fragments: validated.fragments.map(({ text, locator }, index) => ({
      id: `fragment-${index + 1}`,
      text: string(text, 20000, code),
      locator,
    })),
  };
  return source;
}

export function buildGenerationSource(importOutput) {
  const source = normalizeGenerationSource(importOutput);
  if (!sourceSize(source).ready) fail('generation_source_too_large');
  return source;
}

/** Read-only readiness metadata. Never returns source text or bypasses generation limits. */
export function inspectGenerationSource(importOutput) {
  const source = normalizeGenerationSource(importOutput);
  return {
    ...sourceSize(source),
    fragmentCount: source.fragments.length,
    locators: source.fragments.slice(0, 3).map(({ id, locator }) => ({ id, locator })),
  };
}

/** Structural validation only; each caller must enforce its own byte budget. */
export function normalizePrivateSource(source) {
  const code = 'invalid_generation_source';
  record(source, ['classification', 'fragments'], code);
  if (source.classification !== 'private') fail(code);
  const fragments = list(source.fragments, 10000, 1, code).map((fragment, index) => {
    record(fragment, ['id', 'text', 'locator'], code);
    if (fragment.id !== `fragment-${index + 1}`) fail(code);
    return { index, text: fragment.text, locator: fragment.locator };
  });
  return normalizeGenerationSource({ classification: 'private', fragments, warnings: [] });
}

export function validateGenerationSource(source) {
  const normalized = normalizePrivateSource(source);
  if (!sourceSize(normalized).ready) fail('generation_source_too_large');
  return normalized;
}

function references(value, fragments, min = 1, path) {
  const seen = new Set();
  return list(value, GENERATION_LIMITS.references, min, undefined, path, 'missing_evidence').map(
    (reference, index) => {
      const referencePath = `${path}[${index}]`;
      record(reference, ['fragment_id', 'quote'], undefined, referencePath);
      const id = string(reference.fragment_id, 30, undefined, `${referencePath}.fragment_id`);
      const quote = string(
        reference.quote,
        GENERATION_LIMITS.quoteCharacters,
        undefined,
        `${referencePath}.quote`,
      );
      const fragment = fragments.get(id);
      if (!fragment) fail(undefined, `${referencePath}.fragment_id`, 'unknown_fragment');
      if (!fragment.text.includes(quote))
        fail(undefined, `${referencePath}.quote`, 'quote_mismatch');
      const key = JSON.stringify([id, quote]);
      if (seen.has(key)) fail(undefined, referencePath, 'duplicate_reference');
      seen.add(key);
      return { fragment_id: id, quote };
    },
  );
}

function eventDate(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value))
    fail(undefined, 'event_date', 'invalid_date');
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value)
    fail(undefined, 'event_date', 'invalid_date');
  return value;
}

const resourceNameKey = (name) => name.normalize('NFKC').trim().toLocaleLowerCase('en-US');

/** Coverage only; callers must separately validate candidate and resource structure/evidence. */
export function missingGenerationResources({ persons, organizations, resources }) {
  const covered = new Set(
    resources.map(({ type, name }) =>
      JSON.stringify([type === 'person' ? 'person' : 'organization', resourceNameKey(name)]),
    ),
  );
  const identities = [
    ...persons.map(({ name }) => ({ type: 'person', name })),
    ...organizations.map((name) => ({ type: 'organization', name })),
    ...persons.flatMap(({ organization }) =>
      organization === null ? [] : [{ type: 'organization', name: organization }],
    ),
  ];
  const missing = [];
  const seen = new Set();
  for (const identity of identities) {
    const key = JSON.stringify([identity.type, resourceNameKey(identity.name)]);
    if (!covered.has(key) && !seen.has(key)) missing.push(identity);
    seen.add(key);
  }
  return missing;
}

function normalizeResources(
  value,
  persons,
  organizations,
  fragments,
  allowMissingCoverage = false,
) {
  const seen = new Set();
  const resources = list(value, 36, 0, undefined, 'resources')
    .map((resource, index) => {
      const path = `resources[${index}]`;
      record(resource, ['type', 'name', 'introduction', 'event_role', 'evidence'], undefined, path);
      if (!['person', 'company', 'institution'].includes(resource.type))
        fail(undefined, `${path}.type`, 'invalid_type');
      const name = string(
        resource.name,
        resource.type === 'person' ? 150 : 200,
        undefined,
        `${path}.name`,
      );
      if (name !== name.trim()) fail(undefined, `${path}.name`, 'invalid_characters');
      let evidence = references(resource.evidence, fragments, 1, `${path}.evidence`);
      const identities =
        resource.type === 'person'
          ? (persons ?? []).map((person) => person.name)
          : [
              ...(organizations ?? []),
              ...(persons ?? []).flatMap(({ organization }) =>
                organization === null ? [] : [organization],
              ),
            ];
      // Only new private assessment may complete a name omitted from an otherwise
      // exact quote. Historical/strict validation never rewrites saved evidence.
      if (
        allowMissingCoverage &&
        identities.some((identity) => resourceNameKey(identity) === resourceNameKey(name)) &&
        !evidence.some(({ quote }) => resourceNameMention(name, quote))
      )
        evidence = completeResourceNameEvidence(
          name,
          evidence,
          fragments,
          identities.filter((identity) => resourceNameKey(identity) !== resourceNameKey(name)),
          GENERATION_LIMITS.quoteCharacters,
        );
      if (!evidence.some(({ quote }) => resourceNameMention(name, quote)))
        fail(undefined, `${path}.name`, 'missing_evidence');
      return {
        type: resource.type,
        name,
        introduction:
          resource.introduction === null
            ? null
            : string(resource.introduction, 500, undefined, `${path}.introduction`),
        event_role:
          resource.event_role === null
            ? null
            : string(resource.event_role, 200, undefined, `${path}.event_role`),
        evidence,
      };
    })
    .filter((resource) => resource.type !== 'person' || !isExcludedPublicPerson(resource));
  for (const [index, resource] of resources.entries()) {
    const key = resourceNameKey(resource.name);
    if (seen.has(key)) fail(undefined, `resources[${index}].name`, 'duplicate_item');
    seen.add(key);
  }
  // If another candidate field failed, do not manufacture a secondary coverage error.
  if (!persons || !organizations) return resources;
  const people = new Set(persons.map(({ name }) => resourceNameKey(name)));
  const orgs = new Set(
    [
      ...organizations,
      ...persons.flatMap(({ organization }) => (organization === null ? [] : [organization])),
    ].map(resourceNameKey),
  );
  for (const [index, resource] of resources.entries()) {
    const expected = resource.type === 'person' ? people : orgs;
    if (!expected.has(resourceNameKey(resource.name)))
      fail(undefined, `resources[${index}].name`, 'unexpected_resource');
  }
  if (
    !allowMissingCoverage &&
    missingGenerationResources({ persons, organizations, resources }).length
  )
    fail(undefined, 'resources', 'missing_resource');
  return resources;
}

/** Structural/quotation validation only: this does not establish factual or public eligibility. */
function normalizeCandidates(
  value,
  source,
  partial,
  topics,
  outputContract,
  candidateLimit = GENERATION_LIMITS.candidates,
) {
  if (
    outputContract !== undefined &&
    ![
      GENERATION_METADATA_CONTRACT,
      GENERATION_RESOURCES_CONTRACT,
      GENERATION_SOURCE_PUBLICATION_CONTRACT,
      GENERATION_EVENT_TYPES_CONTRACT,
      GENERATION_CHINESE_CONTRACT,
    ].includes(outputContract)
  )
    fail('invalid_generation_output');
  const topicIds =
    topics === undefined
      ? undefined
      : new Set(normalizeGenerationTopics(topics).map(({ id }) => id));
  const validatedSource = validateGenerationSource(source);
  const fragments = new Map(validatedSource.fragments.map((fragment) => [fragment.id, fragment]));
  record(value, ['candidates', 'reason']);
  boundedBytes(value, GENERATION_LIMITS.outputBytes, 'generation_output_too_large');
  const reason = string(value.reason, 1000);
  const rejected = [];
  const candidates = list(value.candidates, candidateLimit, 0, undefined, 'candidates').map(
    (candidate, index) => {
      const errors = [];
      const check = (field, work, code = 'invalid_field') => {
        try {
          return work();
        } catch (error) {
          if (!partial || !(error instanceof SignalGenerationError)) throw error;
          const diagnostic = error.diagnostic;
          errors.push({
            field,
            code,
            ...(isGenerationValidationDetail(field, diagnostic?.path, diagnostic?.reason)
              ? diagnostic
              : {}),
          });
          return undefined;
        }
      };
      const reject = () => {
        rejected.push({ index, classification: 'private', status: 'rejected', errors });
        return null;
      };
      const publicationDate = hasSourcePublicationDate(outputContract);
      const shape = check(
        'candidate',
        () => {
          const value = record(
            candidate,
            [
              'title',
              'summary',
              'event_date',
              'event_date_evidence',
              'persons',
              'organizations',
              'claims',
              ...(outputContract !== undefined ? ['signal_type'] : []),
              ...(hasGenerationResources(outputContract) ? ['resources'] : []),
              ...(publicationDate ? ['date_basis'] : []),
              ...(topicIds !== undefined || (candidate && Object.hasOwn(candidate, 'topic_ids'))
                ? ['topic_ids']
                : []),
            ],
            undefined,
            'candidate',
          );
          if (publicationDate && value.date_basis !== 'source_published')
            fail(undefined, 'candidate', 'invalid_shape');
          return value;
        },
        'invalid_candidate_shape',
      );
      if (!shape) return reject();
      const title = check(
        'title',
        () => {
          const title = string(
            candidate.title,
            GENERATION_LIMITS.titleCharacters,
            undefined,
            'title',
          );
          if (outputContract === GENERATION_CHINESE_CONTRACT && !isChineseSignalText(title))
            fail(undefined, 'title', 'language_not_chinese');
          return title;
        },
        typeof candidate.title === 'string' &&
          [...candidate.title].length > GENERATION_LIMITS.titleCharacters
          ? 'title_too_long'
          : 'invalid_field',
      );
      const summary = check(
        'summary',
        () => {
          const summary = string(
            candidate.summary,
            GENERATION_LIMITS.summaryCharacters,
            undefined,
            'summary',
          );
          if (outputContract === GENERATION_CHINESE_CONTRACT && !isChineseSignalText(summary))
            fail(undefined, 'summary', 'language_not_chinese');
          return summary;
        },
        typeof candidate.summary === 'string' &&
          [...candidate.summary].length > GENERATION_LIMITS.summaryCharacters
          ? 'summary_too_long'
          : 'invalid_field',
      );
      const event_date = check(
        'event_date',
        () => eventDate(candidate.event_date),
        'invalid_event_date',
      );
      const event_date_evidence = check(
        'event_date_evidence',
        () => {
          if (
            !partial &&
            candidate.event_date === null &&
            Array.isArray(candidate.event_date_evidence) &&
            candidate.event_date_evidence.length
          )
            fail(undefined, 'event_date_evidence', 'unknown_date_has_evidence');
          // Private drafts may retain genuine date-related excerpts without a
          // resolved event date. Never infer the date or skip quotation checks;
          // needs_event_time below keeps this distinct from a complete candidate.
          return references(
            candidate.event_date_evidence,
            fragments,
            event_date === null ? 0 : 1,
            'event_date_evidence',
          );
        },
        'invalid_evidence',
      );
      const persons = check('persons', () =>
        list(candidate.persons, 12, 0, undefined, 'persons')
          .map((person, index) => {
            const path = `persons[${index}]`;
            record(person, ['name', 'role', 'organization', 'evidence'], undefined, path);
            return {
              name: string(person.name, 150, undefined, `${path}.name`),
              role: string(person.role, 200, undefined, `${path}.role`),
              organization:
                person.organization === null
                  ? null
                  : string(person.organization, 200, undefined, `${path}.organization`),
              evidence: references(person.evidence, fragments, 1, `${path}.evidence`),
            };
          })
          .filter((person) => !isExcludedPublicPerson(person)),
      );
      const organizations = check('organizations', () => {
        const names = list(candidate.organizations, 12, 0, undefined, 'organizations').map(
          (name, index) => string(name, 200, undefined, `organizations[${index}]`),
        );
        const duplicateIndex = names.findIndex((name, index) => names.indexOf(name) !== index);
        if (duplicateIndex !== -1)
          fail(undefined, `organizations[${duplicateIndex}]`, 'duplicate_item');
        return names;
      });
      const claims = check('claims', () =>
        list(candidate.claims, 12, 1, undefined, 'claims').map((claim, index) => {
          const path = `claims[${index}]`;
          record(claim, ['text', 'evidence'], undefined, path);
          return {
            text: string(claim.text, 1200, undefined, `${path}.text`),
            evidence: references(claim.evidence, fragments, 1, `${path}.evidence`),
          };
        }),
      );
      const signal_type =
        outputContract !== undefined
          ? check('signal_type', () => {
              if (
                !(
                  hasGenerationEventTypes(outputContract) ? SIGNAL_EVENT_TYPES : LEGACY_SIGNAL_TYPES
                ).includes(candidate.signal_type)
              )
                fail(undefined, 'signal_type', 'invalid_type');
              return candidate.signal_type;
            })
          : undefined;
      const hasTopics = Object.hasOwn(candidate, 'topic_ids');
      const topic_ids = hasTopics
        ? check('topic_ids', () => {
            const ids = list(candidate.topic_ids, 5, 0, undefined, 'topic_ids').map((id, index) => {
              const path = `topic_ids[${index}]`;
              const normalized = string(id, 100, undefined, path);
              if (normalized !== normalized.trim()) fail(undefined, path, 'invalid_characters');
              if (topicIds !== undefined && !topicIds.has(normalized))
                fail(undefined, path, 'unknown_topic');
              return normalized;
            });
            const duplicateIndex = ids.findIndex((id, index) => ids.indexOf(id) !== index);
            if (duplicateIndex !== -1)
              fail(undefined, `topic_ids[${duplicateIndex}]`, 'duplicate_item');
            return ids;
          })
        : undefined;
      const resources = hasGenerationResources(outputContract)
        ? check('resources', () =>
            normalizeResources(candidate.resources, persons, organizations, fragments, partial),
          )
        : undefined;
      if (errors.length) return reject();
      const issues = ['needs_public_evidence'];
      if (!persons.length) issues.push('needs_person_evidence');
      if (event_date === null) issues.push('needs_event_time');
      if (
        hasGenerationResources(outputContract) &&
        missingGenerationResources({ persons, organizations, resources }).length
      )
        issues.push('needs_resource_details');
      return {
        index,
        title,
        summary,
        event_date,
        event_date_evidence,
        ...(publicationDate ? { date_basis: 'source_published' } : {}),
        persons,
        organizations,
        claims,
        ...(outputContract !== undefined ? { signal_type } : {}),
        ...(hasGenerationResources(outputContract) ? { resources } : {}),
        ...(hasTopics ? { topic_ids } : {}),
        classification: 'private',
        status: 'needs_review',
        issues,
      };
    },
  );
  let accepted = candidates.filter(Boolean);
  if (candidates.length > GENERATION_LIMITS.candidates) {
    // Validate before selecting. A malformed row or duplicate title must not
    // displace a later valid draft. Never reindex an existing saved batch.
    const titles = new Set();
    accepted = accepted.filter(({ title }) => {
      const key = title.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
      if (titles.has(key) || titles.size === GENERATION_LIMITS.candidates) return false;
      titles.add(key);
      return true;
    });
    // v1 shares contiguous slots between private drafts and safe diagnostics.
    rejected.splice(GENERATION_LIMITS.candidates - accepted.length);
    for (const [index, row] of [...accepted, ...rejected].entries()) row.index = index;
  }
  const result = {
    classification: 'private',
    candidates: accepted,
    reason: partial && rejected.length ? REJECTED_CANDIDATES_REASON : reason,
    ...(partial ? { validation_version: 1, rejected } : {}),
  };
  boundedBytes(result, GENERATION_LIMITS.outputBytes, 'generation_output_too_large');
  return result;
}

export function normalizeGeneratedCandidates(value, source, topics, outputContract) {
  return normalizeCandidates(value, source, false, topics, outputContract);
}

/**
 * Reject invalid candidates independently; retain structurally valid private drafts whose
 * resource coverage or event date still needs completion. Unknown-date excerpts
 * remain auxiliary references, not a resolved date. All quotations are checked;
 * diagnostics contain only server-owned codes.
 */
export function assessGeneratedCandidates(value, source, topics, outputContract) {
  return normalizeCandidates(value, source, true, topics, outputContract);
}

/** Only for newly received provider outputs, never for historical reads or edits. */
export function assessProviderCandidates(value, source, topics, outputContract) {
  return normalizeCandidates(value, source, true, topics, outputContract, providerCandidateLimit);
}

/** Validate only the bounded envelope in the SDK; business validation runs after usage is captured. */
export function validateGenerationEnvelope(value) {
  // Fixed paths only: never put unexpected model keys or values into diagnostics.
  record(value, ['candidates', 'reason'], undefined, 'envelope');
  string(value.reason, 1000, undefined, 'reason');
  list(value.candidates, providerCandidateLimit, 0, undefined, 'candidates');
  boundedBytes(value, GENERATION_LIMITS.outputBytes, 'generation_output_too_large');
  return value;
}
