import assert from 'node:assert/strict';
import test from 'node:test';
import { Buffer } from 'node:buffer';
import {
  assessGeneratedCandidates,
  GENERATION_LIMITS,
  GENERATION_RESOURCES_CONTRACT,
  missingGenerationResources,
} from '../src/signal-generation-contract.mjs';
import {
  completeGenerationResourceBatch,
  completeGenerationResources,
} from '../src/generation-resource-completion.mjs';

const ref = (quote, index = 1) => ({ fragment_id: `fragment-${index}`, quote });
const resource = (name, type, evidence, event_role = null) => ({
  name,
  type,
  introduction: null,
  event_role,
  evidence: [evidence],
});

function fixture(text, fields = {}, quote = text) {
  const source = {
    classification: 'private',
    fragments: [{ id: 'fragment-1', text, locator: { paragraph: 1 } }],
  };
  const raw = {
    title: '新技术成果',
    summary: '研究团队公布技术成果，详情待核实。',
    signal_type: 'research',
    event_date: null,
    event_date_evidence: [],
    topic_ids: [],
    persons: [],
    organizations: [],
    resources: [],
    claims: [{ text: '研究团队公布技术成果。', evidence: [ref(quote)] }],
    ...fields,
  };
  function assess(candidate) {
    const result = assessGeneratedCandidates(
      { candidates: [candidate], reason: '证据测试' },
      source,
      [],
      GENERATION_RESOURCES_CONTRACT,
    );
    assert.deepEqual(result.rejected, []);
    return result;
  }
  const result = assess(raw);
  const original = result.candidates[0];
  const before = JSON.stringify({ result, source });
  const completed = completeGenerationResources(original, source);
  assert.equal(JSON.stringify({ result, source }), before);
  assert.deepEqual(completeGenerationResources(completed, source), completed);
  assert.deepEqual(
    assess({ ...raw, organizations: completed.organizations, resources: completed.resources })
      .candidates[0],
    completed,
  );
  return { source, original, completed, result };
}

test('reuses a verified personal role and affiliation without fabricating a profile or overwriting saved resources', () => {
  const text = 'Sam Stanwyck, researcher at Example University, presented the results.';
  const evidence = [ref('Sam Stanwyck, researcher at Example University')];
  const persons = [
    { name: 'Sam Stanwyck', role: 'researcher', organization: 'Example University', evidence },
  ];
  const expected = [
    resource('Sam Stanwyck', 'person', ref(text), 'researcher'),
    resource('Example University', 'institution', ref(text)),
  ];
  const { completed, original } = fixture(text, { persons });
  assert.deepEqual(original.resources, []);
  assert.deepEqual(completed.organizations, ['Example University']);
  assert.deepEqual(completed.resources, expected);
  assert.deepEqual(completed.issues, ['needs_public_evidence', 'needs_event_time']);
  const existing = { ...expected[0], introduction: 'Example University 的研究员。' };
  const preserved = fixture(text, { persons, resources: [existing] });
  assert.deepEqual(preserved.completed.resources, [existing, expected[1]]);
});

test('completes named organizations from their actions, never inferring profiles or translating names', () => {
  const rows = [
    ['AWS', 'AWS launched a new service.', 'company'],
    ['Pony.ai', 'Pony.ai announced a new fleet.', 'company'],
    ['OHB', 'OHB signed a satellite contract.', 'company'],
    [
      'Wuhan University of Technology',
      'Researchers from Wuhan University of Technology developed a new sensor.',
      'institution',
    ],
    ['光明大学', '光明大学研究团队发现新的材料。', 'institution'],
    ['示例科技有限公司', '示例科技有限公司发布新芯片。', 'company'],
    ['Piper', 'Piper, a software company, introduced the new interface.', 'company'],
    ['Example Inc.', 'Example Inc. announced a new interface.', 'company'],
  ];
  for (const [name, text, type] of rows) {
    const { completed } = fixture(text, { organizations: [name] });
    assert.deepEqual(completed.resources, [resource(name, type, ref(text))], name);
    assert.deepEqual(completed.issues, [
      'needs_public_evidence',
      'needs_person_evidence',
      'needs_event_time',
    ]);
  }
});

test('requires a single corroborated subject for an empty organization list and never discovers people', () => {
  for (const [name, text, type] of [
    ['AWS', 'AWS launched a new service.', 'company'],
    ['光明大学', '光明大学研究团队发现新的材料。', 'institution'],
  ]) {
    const { completed } = fixture(text, { title: `${name} 宣布新进展` });
    assert.deepEqual(completed.organizations, [name]);
    assert.deepEqual(completed.resources, [resource(name, type, ref(text))]);
    assert.deepEqual(completed.persons, []);
    assert.deepEqual(fixture(text).completed.organizations, []);
  }
  const first = 'AWS launched a new service.';
  const second = 'OHB signed a contract.';
  const ambiguous = fixture(first + ' ' + second, {
    title: 'AWS 和 OHB 分别公布新项目',
    claims: [{ text: '多家企业公布进展。', evidence: [ref(first), ref(second)] }],
  });
  assert.deepEqual(ambiguous.completed.organizations, []);
});

test('links a security action to its verified actor using the spelling in the source', () => {
  for (const [name, text, title, type] of [
    [
      'CISA',
      'CISA has added four vulnerabilities to its KEV catalog.',
      'CISA 将四项漏洞列入目录',
      'institution',
    ],
    [
      'U.S. Cybersecurity and Infrastructure Security Agency',
      'The U.S. Cybersecurity and Infrastructure Security Agency (CISA) added two new entries.',
      'CISA 更新漏洞目录',
      'institution',
    ],
    [
      'Cisco',
      'Cisco warned of active exploitation of a vulnerability.',
      '思科警告漏洞正被利用',
      'company',
    ],
    [
      'Microsoft',
      'Microsoft moved its PQC migration deadline forward.',
      '微软提前迁移截止日期',
      'company',
    ],
    [
      'Microsoft',
      'On Friday, Microsoft revised its migration deadline.',
      '微软调整迁移截止日期',
      'company',
    ],
    ['思科', '近日，思科已修复产品漏洞。', 'Cisco 更新产品版本', 'company'],
    ['微软', '微软将迁移截止日期提前至明年。', 'Microsoft 调整迁移期限', 'company'],
    ['思科', '思科已修复产品漏洞。', 'Cisco 更新产品版本', 'company'],
    [
      'Cisco Systems',
      'Cisco Systems disclosed a new vulnerability.',
      'Cisco 披露一项漏洞',
      'company',
    ],
    [
      'Cisco',
      'Cisco confirmed the vulnerability and released a fix.',
      'Cisco 确认并修复漏洞',
      'company',
    ],
  ]) {
    const { completed } = fixture(text, { title });
    assert.deepEqual(completed.organizations, [name], text);
    assert.deepEqual(completed.resources, [resource(name, type, ref(text))], text);
    assert.deepEqual(fixture(text).completed.organizations, [], text);
  }
  const text = 'CISA added two entries to its catalog.';
  const { completed } = fixture(text, { summary: '美国网络安全和基础设施安全局更新目录。' });
  assert.deepEqual(completed.organizations, ['CISA']);
});

test('only restores a uniquely anchored, adjacent reviewed actor for a quoted action', () => {
  for (const [name, predicate, title] of [
    ['Microsoft', 'has brought forward its PQC migration deadline.', '微软提前迁移截止日期'],
    ['Cisco', 'is warning about an issue in its VPN software.', '思科警告产品漏洞'],
    ['微软', '将迁移计划提前至明年。', 'Microsoft 调整迁移期限'],
  ]) {
    const text = name === '微软' ? name + predicate : name + ' ' + predicate;
    const { completed } = fixture('研发动态。' + text, { title }, predicate);
    assert.deepEqual(completed.organizations, [name]);
    assert.deepEqual(completed.resources, [resource(name, 'company', ref(text))]);
    assert.deepEqual(completed.claims[0].evidence, [ref(predicate)]);
  }
  const phrase = 'is warning about a vulnerability';
  for (const text of [
    'Cisco ASA ' + phrase,
    'If Cisco ' + phrase,
    'According to a reporter, Cisco ' + phrase,
    'Cisco ' + phrase + '?',
    'Cisco ' + phrase + ' and ' + phrase,
    'Cisco ' + phrase + ' in a rumor.',
    'Cisco\n' + phrase,
    'Cisco. ' + phrase,
    'Other ' + phrase,
  ]) {
    const { completed } = fixture(text, { title: 'Cisco 发出警告' }, phrase);
    assert.deepEqual(completed.resources, [], text);
  }
});

test('keeps the quoted participant spelling and resolves only reviewed, explicit parenthetical names', () => {
  const audited = 'Amazon Web Services (AWS) launched a service.';
  const { completed } = fixture(audited, { organizations: ['AWS'] });
  assert.deepEqual(completed.resources, [resource('AWS', 'company', ref(audited))]);
  const second = 'AWS launched a service.';
  const same = fixture(audited + ' ' + second, {
    title: 'AWS 推出新服务',
    claims: [{ text: 'AWS 发布新服务。', evidence: [ref(audited), ref(second)] }],
  });
  assert.deepEqual(same.completed.resources, [
    resource('Amazon Web Services', 'company', ref(audited)),
  ]);
  for (const name of ['Amazon (AWS)', 'Amazon Web Services (Europe)', 'Other Group (AWS)']) {
    const { completed } = fixture(name + ' launched a service.', { organizations: ['AWS'] });
    assert.deepEqual(completed.resources, []);
  }
});

test('a vendor mention, unsupported action or ambiguous identity cannot fill the organization', () => {
  for (const [text, quote = text] of [
    ['A bug affects Cisco ASA.'],
    ['Cisco ASA has added a new feature.'],
    ['Microsoft Exchange was targeted by a worm.'],
    ['Microsoft Advanced Threat Protection was updated.'],
    ['Microsoft updates are available.'],
    ['Cybersecurity and Infrastructure Security Agency (CIA) added two entries.'],
    ['Cisco News reported the announcement.'],
    ['According to Cisco, a company patched the product.'],
    ['CISA did not add the vulnerability.'],
    ['CISA added no new entries.', 'CISA added'],
    ['If Cisco confirmed the issue, customers would respond.', 'Cisco confirmed the issue'],
    ['Cisco and Microsoft jointly patched the software.'],
    ['思科修复团队发布公告。'],
    ['思科修复团队发布公告。', '思科修复'],
  ]) {
    const { completed } = fixture(text, { title: 'Cisco、Microsoft 与 CISA 更新安全信息' }, quote);
    assert.deepEqual(completed.resources, [], text);
    assert.deepEqual(completed.organizations, [], text);
  }
  const text = 'Cisco patched a vulnerability.';
  assert.deepEqual(fixture(text, { title: 'CiscoX 修复新漏洞' }).completed.organizations, []);
  const { original, source } = fixture(text, { title: 'Cisco 修复新漏洞' });
  assert.equal(
    completeGenerationResources(original, source, () => null),
    original,
  );
  assert.equal(
    completeGenerationResources(original, source, () => 'institution'),
    original,
  );
  assert.deepEqual(fixture(text, { organizations: ['思科'] }).completed.resources, []);
});

test('a repeated description of an organization never establishes a proper name', () => {
  for (const name of [
    '初创公司',
    '美国公司',
    '本土公司',
    '科技初创公司',
    '本地大学',
    '知名大学',
    '民营公司',
    '海外公司',
    '多家海外初创公司',
    '美国知名科技公司',
    '国内公立大学',
    '一家大型公司',
  ]) {
    const text = `${name}发布了新的人工智能芯片。`;
    for (const organizations of [[], [name]]) {
      const { original, completed } = fixture(text, {
        title: text,
        summary: text,
        claims: [{ text, evidence: [ref(text)] }],
        organizations,
      });
      assert.equal(completed, original, name);
      assert.deepEqual(completed.resources, []);
      if (organizations.length) assert.ok(completed.issues.includes('needs_resource_details'));
    }
  }
  for (const name of ['华中科技大学', '中国科学院', '星图科技有限公司']) {
    const text = `${name}发布了新的人工智能芯片。`;
    assert.deepEqual(fixture(text, { title: text }).completed.organizations, [name]);
  }
});

test('a publisher or product cannot become a participant through a mistaken catalog entry', () => {
  for (const name of ['Nature Energy', 'Google Kubernetes Engine', 'SemiAnalysis']) {
    const text = name + ' announced new research.';
    const { original, source } = fixture(text, { title: name + ' 发布新研究' });
    expectNoOrganization(original, source);
    const declared = fixture(text, { organizations: [name] });
    expectNoOrganization(declared.original, source);
  }
  function expectNoOrganization(value, source) {
    assert.equal(
      completeGenerationResources(value, source, () => 'company'),
      value,
    );
  }
});

test('derived references use trimmed, independently locatable quotes without changing the claim', () => {
  const sentence = 'NASA launched a new mission.';
  const quote = `  ${sentence}\n`;
  const fields = { organizations: ['NASA'] };
  const { completed } = fixture(`${quote}More details.`, fields, quote);
  assert.deepEqual(completed.resources, [resource('NASA', 'institution', ref(sentence))]);
  assert.deepEqual(completed.claims[0].evidence, [ref(quote)]);
  const repeated = fixture(`${quote}More details. ${sentence}`, fields, quote);
  assert.deepEqual(repeated.completed.resources, []);
});

test('only separates co-participants at an unambiguous boundary of declared names', () => {
  const organizations = [
    'Wuhan University of Technology',
    'Huazhong University of Science and Technology',
  ];
  const text = `Researchers from ${organizations.join(' and ')} jointly developed a new sensor.`;
  const { completed } = fixture(text, { organizations });
  assert.deepEqual(
    completed.resources,
    organizations.map((name) => resource(name, 'institution', ref(text))),
  );
  assert.deepEqual(fixture(text, { organizations: [organizations[0]] }).completed.resources, []);
  const joint = 'Cisco and Amazon Web Services jointly launched a service.';
  const { original, source } = fixture(joint, { organizations: ['Cisco', 'AWS'] });
  assert.deepEqual(completeGenerationResources(original, source).resources, []);
  const proposal = completeGenerationResources(original, source, undefined, { publication: true });
  assert.deepEqual(proposal.resources, [
    resource('Cisco', 'company', ref(joint)),
    resource('Amazon Web Services', 'company', ref(joint)),
  ]);
  const unrelated = { ...original, organizations: ['Cisco', 'Amazon'] };
  assert.equal(
    completeGenerationResources(unrelated, source, undefined, { publication: true }),
    unrelated,
  );
});

test('does not turn a facility, product, media attribution, background entity or clipped conditional into an organization', () => {
  for (const [text, quote = text] of [
    ['中国空间站完成实验。'],
    ['科技公司推出新品。'],
    ['张明在光明大学发布成果。'],
    ['记者从光明大学发布的文章中获悉消息。'],
    ['小马智行与光明大学宣布合作。'],
    ['Example Cloud 推出新版本。'],
    ['据光明大学报道，科研团队完成了测试。'],
    ['Example Media reported that AWS launched a service.'],
    ['Example University reported the news.'],
    ['Example News Corp. published an article about the results.'],
    ['The service was compared with AWS.'],
    ['AWS did not launch the service.'],
    ['If AWS launched the service, costs would rise.', 'AWS launched the service'],
    ['AWS launched a new service?', 'AWS launched a new service'],
    ['AWS launched a service. AWS launched another.', 'AWS launched'],
    ['AWS launched a service. OHB signed a contract.'],
    ['AWS News published the story.'],
    ['A service was launched.', 'A service was launched.'],
  ]) {
    const { completed } = fixture(text, { title: text }, quote);
    assert.deepEqual(completed.organizations, [], text);
    assert.deepEqual(completed.resources, [], text);
    const declared = fixture(text, { organizations: ['AWS'] }, quote);
    assert.deepEqual(declared.completed.resources, [], text);
    assert.ok(declared.completed.issues.includes('needs_resource_details'));
  }
});

test('a clipped predicate cannot hide a nominalization, negation, or generic subject', () => {
  for (const [name, text, quote = text] of [
    ['NASA', 'NASA发布会推迟。', 'NASA发布'],
    ['NASA', 'NASA研发部主管否定了这一说法。'],
    ['NASA', 'NASA研发部门公布了新数据。', 'NASA研发'],
    ['NASA', 'NASA研发团队正在参会。'],
    ['NASA', 'NASA设计师出席会议。'],
    ['AWS', 'AWS launched no new service.'],
    ['AWS', 'AWS launched no new service.', 'AWS launched'],
    ['多所大学', '多所大学研究团队发现新的材料。'],
    ['两所大学', '两所大学研究团队发现新的材料。'],
  ]) {
    const discovered = fixture(text, { title: text }, quote);
    assert.deepEqual(discovered.completed.organizations, [], text);
    const declared = fixture(text, { organizations: [name] }, quote);
    assert.deepEqual(declared.completed.resources, [], text);
    assert.ok(declared.completed.issues.includes('needs_resource_details'));
  }
  const person = { name: '李明', role: '工程师', organization: null, evidence: [ref('李明发布')] };
  assert.deepEqual(fixture('李明发布会推迟。', { persons: [person] }).completed.resources, []);
  const verified = fixture('NASA发布了新数据。', { organizations: ['NASA'] }, 'NASA发布');
  assert.deepEqual(verified.completed.resources, [
    resource('NASA', 'institution', ref('NASA发布')),
  ]);
});

test('requires a personal credit and affiliation to come from the claim’s own article or news card', () => {
  const mission = 'NASA launched a new mission.';
  const presentation = 'Sam Example, researcher at Other University, presented the drug results.';
  const card = (body, day) => `Research news\n\n${body}\n\n3 min read\n\nOct ${day}, 2026`;
  const fields = {
    organizations: ['NASA'],
    persons: [
      {
        name: 'Sam Example',
        role: 'researcher',
        organization: 'Other University',
        evidence: [ref(presentation)],
      },
    ],
  };
  for (const day of [22, 24]) {
    const text = `${card(mission, 22)}\n\n${card(presentation, day)}`;
    const { completed } = fixture(text, fields, mission);
    assert.deepEqual(completed.resources, [resource('NASA', 'institution', ref(mission))]);
    assert.deepEqual(missingGenerationResources(completed), [
      { type: 'person', name: 'Sam Example' },
      { type: 'organization', name: 'Other University' },
    ]);
    assert.ok(completed.issues.includes('needs_resource_details'));
    const mixed = fixture(text, {
      ...fields,
      claims: [{ text: '两项研究。', evidence: [ref(mission), ref(presentation)] }],
    });
    assert.deepEqual(mixed.completed.resources, []);
    const saved = fixture(
      text,
      {
        persons: fields.persons,
        resources: [resource('Other University', 'institution', ref(presentation))],
      },
      mission,
    );
    assert.deepEqual(saved.completed.organizations, []);
    assert.deepEqual(saved.completed.resources, saved.original.resources);
  }
  const relevant = presentation.replace('drug', 'mission');
  const article = `${mission} ${relevant}`;
  for (const text of [article, card(article, 22)]) {
    const { completed } = fixture(
      text,
      {
        ...fields,
        persons: [{ ...fields.persons[0], evidence: [ref(relevant)] }],
      },
      mission,
    );
    assert.equal(completed.resources.length, 3);
    assert.deepEqual(missingGenerationResources(completed), []);
  }
});

test('does not borrow evidence, infer a type from a product name, or override conflicting organization types', () => {
  const text = 'Nova introduced the chip. AWS launched a service.';
  const { original, source, completed } = fixture(
    text,
    { organizations: ['Nova', 'AWS'] },
    'Nova introduced the chip.',
  );
  assert.deepEqual(completed.resources, []);
  const resolved = completeGenerationResources(original, source, () => 'company');
  assert.deepEqual(resolved.resources, [
    resource('Nova', 'company', ref('Nova introduced the chip.')),
  ]);
  assert.deepEqual(missingGenerationResources(resolved), [{ type: 'organization', name: 'AWS' }]);
  assert.ok(resolved.issues.includes('needs_resource_details'));
  assert.equal(
    completeGenerationResources(original, { ...source, fragments: [] }, () => 'company'),
    original,
  );
  assert.equal(
    completeGenerationResources(
      original,
      {
        ...source,
        fragments: [{ ...source.fragments[0], text: 'Another article.' }],
      },
      () => 'company',
    ),
    original,
  );
  const university = fixture('Example University developed a prototype.', {
    organizations: ['Example University'],
  });
  assert.equal(
    completeGenerationResources(university.original, university.source, () => 'company'),
    university.original,
  );
  assert.equal(
    completeGenerationResources(university.original, university.source, () => null),
    university.original,
  );
});

test('name fragments, excluded people, role-only mentions and type collisions never create a personal resource', () => {
  for (const [name, text, role, organizations = []] of [
    ['Ann', 'Anna presented the results.', 'presenter'],
    ['李明', '李明明发布成果。', '研究员'],
    ['李明', '研究员参与了发布。', '研究员'],
    ['习近平', '习近平宣布新政策。', '发言人'],
    ['Avery', 'Avery announced the plan.', 'Prime Minister'],
    ['Ada', 'Ada presented the results.', 'reporter'],
    ['AWS', 'AWS presented the results.', 'presenter'],
    ['Example University', 'Example University presented the results.', 'presenter'],
    ['Ada', 'Ada, researcher', 'researcher'],
    ['Ada', 'Ada presented the results.', 'presenter', ['Ada']],
    ['张明', '张明', '研究员'],
  ]) {
    const person = { name, role, organization: null, evidence: [ref(text)] };
    const { completed } = fixture(text, { persons: [person], organizations });
    assert.deepEqual(completed.resources, [], text);
  }
  // An exact action does not attest a title invented in a different field.
  const text = 'Sam Stanwyck presented the results.';
  const { completed } = fixture(text, {
    persons: [{ name: 'Sam Stanwyck', role: 'CEO', organization: null, evidence: [ref(text)] }],
  });
  assert.deepEqual(completed.resources, [resource('Sam Stanwyck', 'person', ref(text))]);
  const duplicate = fixture(text, {
    persons: [completed.persons[0], { ...completed.persons[0], role: 'engineer' }],
  });
  assert.deepEqual(duplicate.completed.resources, []);
  assert.ok(duplicate.completed.issues.includes('needs_resource_details'));
});

test('requires a complete name before using an explicit research credit', () => {
  const credit = '论文作者李明';
  const persons = [{ name: '李明', role: '论文作者', organization: null, evidence: [ref(credit)] }];
  const exact = fixture(credit, { persons });
  assert.deepEqual(exact.completed.resources, [
    resource('李明', 'person', ref(credit), '论文作者'),
  ]);
  const clipped = fixture('论文作者李明明参与研究。', { persons }, '参与研究');
  assert.deepEqual(clipped.completed.resources, []);
});

test('fills the contract limits without exceeding them or removing any participants', () => {
  const organizations = Array.from({ length: 12 }, (_, i) => `Lab${i} Inc.`);
  const persons = organizations.map((_, i) => ({
    name: `Person${i}`,
    role: 'researcher',
    organization: `Example${i} University`,
    evidence: [ref(`Person${i}, researcher at Example${i} University, presented the study.`)],
  }));
  const claims = organizations.map((name) => ({
    text: `${name} 参与研发`,
    evidence: [ref(`${name} developed a prototype.`)],
  }));
  const text = [...persons, ...claims].map(({ evidence }) => evidence[0].quote).join(' ');
  const { completed } = fixture(text, { organizations, persons, claims });
  assert.deepEqual(completed.persons, persons);
  assert.deepEqual(completed.organizations, organizations);
  assert.equal(completed.resources.length, 36);
  assert.deepEqual(missingGenerationResources(completed), []);
});

test('keeps legacy contracts unchanged and never enlarges a response beyond the transport budget', () => {
  const { original, result, source } = fixture('AWS developed a prototype.', {
    organizations: ['AWS'],
  });
  const legacy = { ...original, resources: undefined };
  assert.equal(completeGenerationResources(legacy, source), legacy);
  assert.equal(completeGenerationResourceBatch(result, source).candidates[0].resources.length, 1);
  result.reason += 'X'.repeat(
    GENERATION_LIMITS.outputBytes - Buffer.byteLength(JSON.stringify(result)),
  );
  assert.equal(completeGenerationResourceBatch(result, source), result);
});
