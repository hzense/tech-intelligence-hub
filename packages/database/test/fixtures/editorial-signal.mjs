export function editorialFixture() {
  const content = {
    title: '机构发布新产品',
    summary: '管理员确认该机构发布的新产品与相关资料。',
    eventDate: '2026-09-25',
    signalType: 'product',
    organizations: ['Organization'],
    persons: ['Person'],
    topics: [{ id: 'ai', title: 'AI' }],
    sourceUrls: ['https://example.com/event'],
  };
  const material = {
    materialHash: 'a'.repeat(64),
    title: content.title,
    summary: content.summary,
    sourceUrls: content.sourceUrls,
  };
  return {
    content,
    material,
    request: {
      requestId: '11111111-1111-1111-1111-111111111111',
      runId: '22222222-2222-2222-2222-222222222222',
      candidateIndex: 0,
      expectedRevision: 0,
      materialHash: material.materialHash,
      action: 'publish',
      content,
      consent: true,
    },
  };
}

export function resourceFixture(suffix = '') {
  const fixture = editorialFixture();
  const resources = [
    {
      type: 'company',
      name: `Organization${suffix}`,
      introduction: 'Builds a platform.',
      event_role: 'Released the platform',
      evidence: [
        { fragment_id: 'fragment-1', quote: `Organization${suffix} released the platform.` },
      ],
    },
    {
      type: 'person',
      name: `Person${suffix}`,
      introduction: null,
      event_role: 'Announced the platform',
      evidence: [{ fragment_id: 'fragment-1', quote: `Person${suffix} announced the platform.` }],
    },
  ];
  fixture.content.organizations = [resources[0].name];
  fixture.content.persons = [resources[1].name];
  fixture.content.resources = resources.map((resource) => ({ ...resource, entity_id: null }));
  fixture.material.resources = resources;
  fixture.material.resourceSourceOptions = resources.map(({ name, type }) => ({
    name,
    type,
    sourceUrls: fixture.content.sourceUrls,
  }));
  return fixture;
}

export function manualOrganizationFixture(suffix = '') {
  const fixture = resourceFixture(suffix);
  fixture.material.resources = [];
  fixture.material.resourceSourceOptions = [];
  fixture.material.sourceOptions = [...fixture.content.sourceUrls];
  fixture.content.persons = [];
  fixture.content.resources = [
    {
      type: 'institution',
      name: `Manual organization${suffix}`,
      introduction: null,
      event_role: null,
      evidence: [],
      basis: 'manual_confirmation',
      entity_id: null,
    },
  ];
  fixture.content.organizations = [fixture.content.resources[0].name];
  return fixture;
}
