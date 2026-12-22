import { Buffer } from 'node:buffer';
import {
  isNonOrganizationName,
  organizationNameKey,
  reviewedOrganizationNames,
  reviewedOrganizationType,
} from './organization-aliases.mjs';
import { isExcludedPublicPerson } from './person-resource-policy.mjs';
import { resourceNameMention } from './resource-name-evidence.mjs';
import { createClaimSourceMatcher } from './source-publication-date.mjs';
import {
  GENERATION_LIMITS,
  generationCandidateWithResourcesJsonSchema,
  missingGenerationResources,
} from './signal-generation-contract.mjs';

const limits = generationCandidateWithResourcesJsonSchema.properties.candidates.items.properties;
const key = (name) => name.normalize('NFKC').trim().toLocaleLowerCase('en-US');

// Do not turn a clipped conditional, byline, reported claim or question into an
// assertion. Only use the candidate's own verbatim references, never search the
// rest of an article for an unrelated occurrence of the name.
function supportedReference(ref, fragments) {
  const text = fragments.get(ref.fragment_id);
  const quote = ref.quote.trim();
  if (!text || !quote || [...ref.quote].length > GENERATION_LIMITS.quoteCharacters) return false;
  const start = text.indexOf(ref.quote);
  if (start < 0 || text.indexOf(ref.quote, start + 1) !== -1) return false;
  const prefix = text.slice(0, start);
  const before = prefix.trimEnd();
  if (
    before &&
    !/[。！？!?]$/u.test(before) &&
    !/\.\s+$/u.test(prefix) &&
    !/[\r\n]/u.test(prefix.slice(before.length))
  )
    return false;
  if (/[\r\n?!？！；;]|。.|\.\s+/u.test(quote.replace(/\b(?:Inc|Corp|Ltd|U\.S)\./gu, '')))
    return false;
  const suffix = text.slice(start + ref.quote.length, start + ref.quote.length + 500);
  if (/^[\p{Script=Latin}\p{N}_]/u.test(suffix) && /[\p{Script=Latin}\p{N}_]$/u.test(ref.quote))
    return false;
  const predicate = participantAction(quote);
  if (!predicate && /\p{Script=Han}$/u.test(ref.quote) && /^\p{Script=Han}/u.test(suffix))
    return false;
  const sentence = /[。.]$/u.test(quote)
    ? quote
    : ref.quote.trimStart() + suffix.split(/[。.!\r\n]/u, 1)[0];
  // The cut must not turn a noun into a verb, e.g. 发布会 → 发布. Check
  // the same predicate at the same offset without expanding stored evidence.
  if (predicate) {
    const full = participantAction(sentence);
    if (full?.index !== predicate.index || full[0] !== predicate[0]) return false;
  }
  if (
    /(?:发布|发表)了?(?:一篇|一则)?(?:新闻|快讯|文章|消息)|\bpublished (?:a |an |the )?(?:news|story|article|blog post)\b/iu.test(
      sentence,
    )
  )
    return false;
  return !/记者|编辑|报道|据悉|传闻|据称|如果|可能|否认|否定|并非|没有|未曾|未参与|[?？]|\b(?:journalist|reporter|editor|reported|reportedly|rumor|allegedly|if|might|could|denied|no|not|never|neither|nothing|none)\b/iu.test(
    sentence,
  );
}

// The predicate must immediately follow the participant. Mentions in the object
// of a sentence, a comparison or an attribution are not participation evidence.
const action =
  /\s+(?:(?:has|have|today|jointly)\s+)?(?:announce[ds]|introduce[ds]|present(?:ed|s)|develop(?:ed|s)|release[ds]|launch(?:ed|es)|built|created|designed|tested|demonstrated|unveiled|acquired|signed|completed|discovered|published|co-authored|led|joined|raised|secured)\b|\s*(?:已|正式|今日|共同|联合)?(?:宣布|推出|发布|公布|开源|研制|研发|开发|设计|建成|发现|完成|展示|揭晓|签署|收购|获得|获批|牵头|参与|发表)(?!会|者|师|部|处|组|中心|团队|人员|主管|负责人)/iu;

// A security advisory or a policy change need not use a launch verb.
// Only recognize these additional actions for a whole, reviewed subject.
// "Cisco ASA" is a product and must never establish Cisco as the actor.
const organizationAction =
  /\s+(?:(?:(?:has|have|today)\s+)?(?:add(?:ed|s)|disclose[ds]|warn(?:ed|s)|confirm(?:ed|s)|patch(?:ed|es)|fix(?:ed|es)|update[ds]|accelerate[ds]|extend(?:ed|s)|move[ds]|revise[ds]|fast-track(?:ed|s)|issued|brought forward|pushed back|urged|acknowledged)|is (?:warning|urging|moving|accelerating|bringing forward|pushing back))\b(?!\s+(?:are|were|have|will)\b)|\s*(?:已|正式|今日)?(?:修复|披露|通报|确认|警告|更新|调整|提前|延长|推迟|新增|纳入|(?:将|把)(?=[^，。！？\r\n]{1,70}(?:提前|推迟|延长|列入|加入|纳入|调整)))(?!者|团队|人员|公告|通知|中心|工具|方案|程序)/iu;

function reviewedSubject(actor, declared) {
  const label = actor
    .trim()
    .replace(
      /^(?:(?:on )?(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)|today|yesterday|本周[一二三四五六日]|今日|昨日|近日)[,，]\s*/iu,
      '',
    )
    .replace(/^the\s+/iu, '');
  if (!reviewedOrganizationType(label)) return;
  const pair = /^(.+?)\s*[(（]([^()（）]+)[)）]$/u.exec(label);
  if (!pair || declared?.has(key(label))) return label;
  // Use only a spelling actually present in this evidence. A declared
  // acronym may appear second in the original's full subject.
  return declared?.has(key(pair[2])) ? pair[2].trim() : pair[1];
}

function participantAction(quote) {
  const match = organizationAction.exec(quote);
  return match && reviewedSubject(quote.slice(0, match.index)) ? match : action.exec(quote);
}

function subject(quote, match = action.exec(quote)) {
  return match ? quote.slice(0, match.index).trim() : null;
}

// A model may quote only the action ("has moved its ..."). Restore just its
// immediately preceding reviewed subject within the same sentence. Never
// replace a quote with an unrelated reference or borrow a name from the title.
function organizationReference(ref, fragments, supports) {
  if (supports(ref)) return ref;
  const text = fragments.get(ref.fragment_id);
  if (!text || ref.quote.trim().length < 8) return;
  const start = text.indexOf(ref.quote);
  if (start <= 0 || text.indexOf(ref.quote, start + 1) !== -1) return;
  // Only inspect a short prefix. supportedReference revalidates the true
  // sentence boundary in the original fragment, including any earlier text.
  const offset = Math.max(0, start - 240);
  const prefix = text.slice(offset, start).trimEnd();
  const actor = prefix
    .split(/(?:\.\s+|[。！？!?\r\n])/u)
    .at(-1)
    .trim();
  if (!reviewedSubject(actor)) return;
  const quote = text
    .slice(offset + prefix.length - actor.length, start + ref.quote.length)
    .trimEnd();
  if (participantAction(quote)?.index !== actor.length) return;
  const expanded = { fragment_id: ref.fragment_id, quote };
  if (supports(expanded)) return expanded;
}

function personBinding(person, reference) {
  const { name, role, organization } = person;
  const actor = subject(reference.quote);
  if (actor === name) return { event_role: null, affiliation: null };
  // A job title alone is not evidence that the person took part in the event.
  if (
    !actor &&
    !/^(?:研究作者|论文作者|共同作者|第一作者|通讯作者|co-author|lead author)$/iu.test(role)
  )
    return null;
  // Only copy an actual role attached to the exact name. A generated role
  // (including a translation) is not itself a quotation or biography.
  if (
    !/^(?:研究作者|论文作者|共同作者|第一作者|通讯作者|研究员|研究人员|研究者|教授|工程师|首席科学家|开发者|研发者|创始人|联合创始人|首席执行官|researcher|professor|engineer|scientist|co-author|lead author|developer|founder|co-founder|CEO|CTO)$/iu.test(
      role,
    )
  )
    return null;
  const label = (actor ?? reference.quote.trim()).replace(/[，,。.]$/u, '').trimEnd();
  const named = [`${role}${name}`, `${role} ${name}`, `${name}, ${role}`, `${name}是${role}`];
  if (named.includes(label)) return { event_role: role, affiliation: null };
  if (
    organization &&
    [
      `${organization}${role}${name}`,
      `${organization}的${role}${name}`,
      `${organization} ${role} ${name}`,
      `${name}, ${role} at ${organization}`,
      `${name}, a ${role} at ${organization}`,
      `${name}, ${role} of ${organization}`,
      `${name}是${organization}${role}`,
    ].includes(label)
  )
    return { event_role: role, affiliation: organization };
  return null;
}

function namedOrganizationType(name) {
  if (/(?:公司|\s(?:Inc\.?|Corporation|Corp\.?|Company|Ltd\.?|LLC|GmbH|plc))$/iu.test(name))
    return 'company';
  if (
    /(?:大学|研究所|科学院|研究院|基金会|协会|\s(?:University|College|Research Institute|Academy of Sciences))$|(?:^|\s)(?:University|Institute|College) of [A-Z][\p{L} -]*$/u.test(
      name,
    )
  )
    return 'institution';
  return undefined;
}

function organizationActor(actor, declared) {
  const name =
    reviewedSubject(actor, declared) ??
    actor
      .replace(/^(?:[Rr]esearchers|[Ss]cientists|[Aa] team) (?:from|at) /u, '')
      .replace(/(?:的)?(?:研究人员|研究团队|团队)$/u, '');
  const company =
    /^(?:(?:人工智能|自动驾驶|航天|芯片|软件|科技|云计算)公司\s*|(?:AI|self-driving|technology|satellite|software|cloud) (?:company|firm) )(.+)$/iu.exec(
      name,
    ) ??
    /^(.+), (?:a|an) (?:(?:AI|self-driving|technology|satellite|software|cloud) )?(?:company|firm),$/iu.exec(
      name,
    );
  return company
    ? { name: company[1], type: 'company' }
    : { name, type: namedOrganizationType(name) ?? reviewedOrganizationType(name) };
}

function corroboratedName(name, candidate, claim) {
  const fields = [candidate.title, candidate.summary, claim.text];
  // A translation may corroborate who the draft is about. The source must
  // still contain the actor's exact original name, which is the one we save.
  const aliases = reviewedOrganizationNames(name);
  if (aliases)
    return aliases.some((alias) => fields.some((text) => resourceNameMention(alias, text)));
  if (
    !/^(?:[A-Z][a-zA-Z0-9.-]*(?: (?:of|for|[A-Z][a-zA-Z0-9.-]*))*|[\p{Script=Han}]{4,32})$/u.test(
      name,
    )
  )
    return false;
  if (
    /^(?:据|该|某|这|由|一家|媒体|本次|今年|去年|近日)|[在向为对和与或及的]|\b(?:According|If|The|From|Former|In|At|On|By|And)\b/u.test(
      name,
    )
  )
    return false;
  return fields.some((text) => resourceNameMention(name, text));
}

// A location, industry or other description can be repeated verbatim in every
// generated field. Require a distinctive name beyond the generic qualifiers.
function genericOrganization(name) {
  if (isNonOrganizationName(name)) return true;
  const label = name.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (
    /^(?:某|该|这家|若干|[一二三四五六七八九十两几多各数\d]+[家所个]|(?:A|An|The) )/iu.test(label)
  )
    return true;
  const stem = label.replace(/(?:(?:股份)?(?:有限)?公司|大学|研究院|研究所|协会|基金会)$/u, '');
  if (stem === label) return false;
  return /^(?:美国|中国|日本|英国|德国|法国|韩国|欧洲|国内|国外|海外|本地|当地|本土|全球|国际|民营|国有|私营|私立|公立|外资|上市|子|母|知名|著名|领先|顶尖|头部|大型|中小型|小型|初创|新创|创业|科技|技术|人工智能|互联网|软件|芯片|半导体|云计算|自动驾驶|航天|AI| )*$/iu.test(
    stem,
  );
}

/** For validated drafts only. Never change assessment or hash inputs on historical reads. */
export function completeGenerationResources(
  candidate,
  source,
  resolveOrganizationType = reviewedOrganizationType,
  { publication = false } = {},
) {
  if (
    candidate.resources === undefined ||
    (candidate.organizations.length && !missingGenerationResources(candidate).length)
  )
    return candidate;
  const fragments = new Map(source.fragments.map(({ id, text }) => [id, text]));
  const sameArticle = createClaimSourceMatcher(candidate, source);
  const supports = (ref) => sameArticle(ref) && supportedReference(ref, fragments);
  const resources = [...candidate.resources];
  const organizations = [...candidate.organizations];
  const used = new Set(resources.map(({ name }) => key(name)));
  const represented = new Set(
    resources.filter(({ type }) => type !== 'person').map(({ name }) => organizationNameKey(name)),
  );
  const people = new Set(candidate.persons.map(({ name }) => key(name)));
  const declared = new Set(
    [
      ...organizations,
      ...candidate.persons.flatMap(({ organization }) => (organization ? [organization] : [])),
    ].map(key),
  );
  // Generated payloads require literal spellings. Only a separate publication
  // proposal may reconcile the pinned declarations with a reviewed alternate
  // spelling quoted verbatim from the source.
  const declaredOrganizations = new Set([...declared].map(organizationNameKey));
  const isDeclared = (name) =>
    declared.has(key(name)) ||
    (publication &&
      reviewedOrganizationType(name) &&
      declaredOrganizations.has(organizationNameKey(name)));
  const claims = candidate.claims.flatMap((claim) =>
    claim.evidence.flatMap((ref) => {
      const evidence = organizationReference(ref, fragments, supports);
      if (!evidence) return [];
      const actor = subject(evidence.quote, participantAction(evidence.quote));
      return actor ? [{ claim, evidence, actor }] : [];
    }),
  );
  const proposals = new Map();
  function add(name, type, evidence, event_role = null) {
    if (
      used.has(key(name)) ||
      name !== name.trim() ||
      resources.length >= limits.resources.maxItems ||
      !resourceNameMention(name, evidence.quote)
    )
      return;
    // The editorial store trims quotes. Reject a reference if that would
    // make its location ambiguous, without changing the saved claim itself.
    const quote = evidence.quote.trim();
    const reference = quote === evidence.quote ? evidence : { ...evidence, quote };
    if (reference !== evidence && !supports(reference)) return;
    resources.push({ name, type, introduction: null, event_role, evidence: [reference] });
    used.add(key(name));
  }
  function propose(name, type, evidence) {
    if (!name || [...name].length > 200 || people.has(key(name)) || used.has(key(name))) return;
    if (genericOrganization(name)) return;
    const identity = organizationNameKey(name);
    if (represented.has(identity)) return;
    const known = resolveOrganizationType(name);
    if (known === null || (known && type && known !== type)) {
      proposals.set(identity, { type: 'ambiguous' });
      return;
    }
    const resolved = type ?? known;
    if (resolved !== 'company' && resolved !== 'institution') return;
    const previous = proposals.get(identity);
    proposals.set(
      identity,
      previous && previous.type !== resolved
        ? { type: 'ambiguous' }
        : (previous ?? { name, type: resolved, evidence }),
    );
  }
  for (const person of candidate.persons) {
    if (
      isExcludedPublicPerson(person) ||
      namedOrganizationType(person.name) ||
      resolveOrganizationType(person.name) !== undefined ||
      declared.has(key(person.name)) ||
      candidate.persons.some((other) => other !== person && key(other.name) === key(person.name)) ||
      /记者|编辑|\b(?:journalist|reporter|editor)\b/iu.test(person.role)
    )
      continue;
    for (const ref of person.evidence) {
      if (!supports(ref)) continue;
      // The person's quote may stop at the job title. Only extend it to an
      // already quoted action starting at the same unique source location.
      const evidence = subject(ref.quote)
        ? ref
        : (claims.find(
            ({ evidence }) =>
              evidence.fragment_id === ref.fragment_id &&
              evidence.quote.trim().startsWith(ref.quote.trim()),
          )?.evidence ?? ref);
      const binding = personBinding(person, evidence);
      if (!binding) continue;
      add(person.name, 'person', evidence, binding.event_role);
      if (binding.affiliation)
        propose(binding.affiliation, namedOrganizationType(binding.affiliation), evidence);
    }
  }
  for (const { claim, evidence, actor } of claims) {
    const { name, type } = organizationActor(actor, declared);
    if (declared.size && !isDeclared(name)) {
      // Only a unique split into two pre-declared names is safe. "and" can be
      // part of a name such as "University of Science and Technology".
      const pairs = [...name.matchAll(/ and | 与 |[与和]/gu)]
        .map((match) => [name.slice(0, match.index), name.slice(match.index + match[0].length)])
        .filter((pair) => pair.every(isDeclared));
      if (pairs.length === 1)
        for (const part of pairs[0]) propose(part, namedOrganizationType(part), evidence);
      continue;
    }
    // Discover only a single unambiguous, named subject corroborated by
    // the candidate itself, never a new participant from a background list.
    if (!declared.size && !corroboratedName(name, candidate, claim)) continue;
    propose(name, type, evidence);
  }
  for (const { name, type, evidence } of proposals.values()) {
    if (type === 'ambiguous' || (!declared.size && proposals.size !== 1)) continue;
    add(name, type, evidence);
  }
  if (!organizations.length) {
    for (const resource of resources) {
      if (
        resource.type !== 'person' &&
        organizations.length < limits.organizations.maxItems &&
        !genericOrganization(resource.name) &&
        resource.evidence.every(sameArticle)
      )
        organizations.push(resource.name);
    }
  }
  if (
    organizations.length === candidate.organizations.length &&
    resources.length === candidate.resources.length
  )
    return candidate;
  const issues = candidate.issues.filter((issue) => issue !== 'needs_resource_details');
  if (missingGenerationResources({ persons: candidate.persons, organizations, resources }).length)
    issues.push('needs_resource_details');
  return { ...candidate, organizations, resources, issues };
}

export function completeGenerationResourceBatch(result, source) {
  const completed = {
    ...result,
    candidates: result.candidates.map((candidate) =>
      completeGenerationResources(candidate, source),
    ),
  };
  return Buffer.byteLength(JSON.stringify(completed)) <= GENERATION_LIMITS.outputBytes
    ? completed
    : result;
}
