import { describe, expect, it } from 'vitest';
import {
  normalizeEditorialContent,
  normalizeEditorialRequest,
  normalizeEditorialResources,
} from '../src/editorial-signal-contract.mjs';
import { previewEditorialResources } from '../src/editorial-signal-store.mjs';
import { registerEditorialResources } from '../src/editorial-resource-store.mjs';
import {
  editorialFixture,
  manualOrganizationFixture,
  resourceFixture,
} from './fixtures/editorial-signal.mjs';

describe('reviewed organization names at preview and commit', () => {
  const entry = (id, name, type = 'institution', status = 'active') => ({
    id,
    name,
    type,
    status,
    aliases: [],
  });
  const draft = (name, type = 'institution') => ({
    name,
    type,
    introduction: null,
    event_role: null,
    evidence: [{ fragment_id: 'fragment-1', quote: name }],
  });
  const preview = async (resource, rows, catalog = []) =>
    (
      await previewEditorialResources({
        pool: { connect: async () => ({ query: async () => ({ rows }), release() {} }) },
        resources: [resource],
        catalog,
        allowManual: true,
      })
    )[0];
  const agency = entry('institution-space', 'NASA');
  const company = entry('company-space', 'NASA', 'company');

  it('reuses reviewed vendor names without merging products or choosing among duplicate records', async () => {
    const cisco = entry('company-cisco', 'Cisco Systems', 'company');
    const microsoft = entry('company-microsoft', 'Microsoft', 'company');
    const rows = [cisco, microsoft];
    for (const [name, id] of [
      ['思科', cisco.id],
      ['微软公司', microsoft.id],
    ]) {
      expect(await preview(draft(name, 'company'), rows)).toMatchObject({
        status: 'reuse',
        matches: [{ id }],
      });
    }
    for (const name of ['Cisco ASA', 'Microsoft Exchange']) {
      expect((await preview(draft(name, 'company'), rows)).status).toBe('ambiguous');
    }
    expect(
      (await preview(draft('Cisco', 'company'), [...rows, entry('second', '思科', 'company')]))
        .status,
    ).toBe('ambiguous');
  });

  it('resolves reviewed whole names including seed entries without rewriting evidence or hiding other matches', async () => {
    const option = await preview(draft('美国国家航空航天局'), [company, agency]);
    expect(option.status).toBe('ambiguous');
    expect(option).not.toHaveProperty('preferredId');
    expect(option.matches.map((row) => row.id)).toEqual([company.id, agency.id]);
    const cisa = entry('institution-cisa', 'Cybersecurity and Infrastructure Security Agency');
    expect(await preview(draft('CISA', 'company'), [], [cisa])).toMatchObject({
      status: 'reuse',
      matches: [{ id: cisa.id, type: 'institution' }],
    });
    expect(
      (await preview(draft('ＭＩＴ'), [entry('mit', 'Massachusetts  Institute of Technology')]))
        .status,
    ).toBe('reuse');
    expect((await preview(draft('NASA Ames'), [agency])).status).toBe('new');
    expect((await preview(draft('NASA', 'person'), [agency])).status).toBe('ambiguous');
    expect(
      (await preview(draft('AWS', 'company'), [entry('parent', 'Amazon', 'company')])).status,
    ).toBe('new');
  });

  it('does not auto-select conflicting identities, inactive matches or an alias of an unrelated entity', async () => {
    for (const rows of [
      [agency, entry('other', '美国宇航局')],
      [company],
      [agency, entry('old', 'NASA', 'institution', 'inactive')],
      [company, { ...entry('someone-else', 'Other agency'), aliases: ['NASA'] }],
      [{ ...entry('someone-else', 'Other agency'), aliases: ['NASA'] }],
    ]) {
      expect((await preview(draft('NASA'), rows)).status).toBe('ambiguous');
    }
    const manual = { ...draft('NASA'), basis: 'manual_confirmation', evidence: [] };
    expect((await preview(manual, [agency, company])).status).toBe('ambiguous');
    expect(
      (
        await preview(draft('Unlisted'), [
          entry('one', 'Unlisted'),
          entry('two', 'Unlisted', 'company'),
        ])
      ).status,
    ).toBe('ambiguous');
  });

  it('resolves an approved name only when every match belongs to one active ID', async () => {
    const aws = entry('company-aws', 'Amazon Web Services (AWS)', 'company');
    const cisa = entry('agency-cisa', 'US Cybersecurity and Infrastructure Security Agency');
    for (const [resource, canonical] of [
      [draft('AWS', 'company'), aws],
      [draft('美国网络安全与基础设施安全局'), cisa],
      [draft('CISA', 'company'), cisa],
    ]) {
      const seed = { ...canonical, name: resource.name };
      expect(await preview(resource, [canonical], [seed])).toMatchObject({
        status: 'reuse',
        matches: [{ id: canonical.id, type: canonical.type }],
      });
      for (const type of ['company', 'institution', 'person', 'product']) {
        expect(
          (await preview(resource, [canonical], [{ ...seed, type, id: 'another-id' }])).status,
        ).toBe('ambiguous');
      }
    }
    expect((await preview(draft('CISA', 'company'), [])).status).toBe('ambiguous');
    expect(
      (await preview(draft('Amazon', 'company'), [{ ...aws, aliases: ['Amazon'] }])).status,
    ).toBe('ambiguous');
    const unquoted = { ...draft('CISA', 'company'), evidence: draft('CISAX').evidence };
    expect((await preview(unquoted, [cisa])).status).toBe('ambiguous');
  });

  it('blocks products and publications both as new organizations and as existing aliases', async () => {
    for (const name of ['Nature Energy', '《Nature Energy》', 'Google Kubernetes Engine（GKE）']) {
      const resource = draft(name, 'company');
      expect(await preview(resource, [])).toMatchObject({ status: 'ambiguous', matches: [] });
      const old = entry('old-company', name, 'company');
      expect((await preview(resource, [old])).status).toBe('ambiguous');
      for (const rows of [[], [old]]) {
        const client = {
          query: async (sql) => {
            if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
            if (sql.includes('FROM public.entities')) return { rows };
            throw Error('unexpected write');
          },
        };
        await expect(
          registerEditorialResources({
            client,
            automatic: true,
            resources: [{ ...resource, entity_id: rows.length ? old.id : '__new__' }],
          }),
        ).rejects.toThrow('resource_identity_ambiguous');
      }
    }
    const product = { ...entry('product-one', 'Product', 'product'), aliases: ['Example App'] };
    expect(await preview(draft('Example App', 'company'), [product])).toMatchObject({
      status: 'ambiguous',
      matches: [],
    });
  });

  it('re-resolves an existing ID under the catalog lock when an additional identity appeared', async () => {
    const resource = draft('NASA');
    const before = await preview(resource, [agency]);
    expect(before.status).toBe('reuse');
    const queries = [];
    const client = {
      query: async (sql) => {
        queries.push(sql);
        if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
        if (sql.includes('FROM public.entities')) return { rows: [agency, company] };
        throw Error('unexpected write');
      },
    };
    await expect(
      registerEditorialResources({
        client,
        automatic: true,
        resources: [{ ...resource, entity_id: before.matches[0].id }],
      }),
    ).rejects.toThrow('resource_identity_ambiguous');
    expect(queries).toHaveLength(2);
  });
});

describe('manual organization publication contract', () => {
  it('records administrator assertions with no fabricated evidence and requires explicit consent', () => {
    const { request, material } = manualOrganizationFixture();
    expect(normalizeEditorialRequest(request, material)).toEqual(request);
    expect(() => normalizeEditorialRequest({ ...request, consent: false }, material)).toThrow(
      'confirmation_required',
    );
    expect(
      normalizeEditorialRequest({ ...request, action: 'draft', consent: false }, material).action,
    ).toBe('draft');
    expect(() =>
      normalizeEditorialRequest({ ...request, consent: false }, material, { automatic: true }),
    ).toThrow('automatic_publication_invalid');
    expect(() => normalizeEditorialRequest(request, { ...material, resources: undefined })).toThrow(
      'material_changed',
    );
    const original = resourceFixture();
    expect(normalizeEditorialRequest(original.request, original.material)).toEqual(
      original.request,
    );
    expect(normalizeEditorialContent(original.content).resources[0]).not.toHaveProperty('basis');
  });
  it('does not permit manual people, fake quotations, generated basis markers or duplicate organizations', () => {
    const { request, material } = manualOrganizationFixture();
    const resource = request.content.resources[0];
    for (const patch of [
      { type: 'person' },
      { basis: 'automatic_checks' },
      { evidence: [{ fragment_id: 'fragment-1', quote: 'An invented quote' }] },
      { basis: undefined },
    ])
      expect(() => normalizeEditorialResources([{ ...resource, ...patch }])).toThrow();
    expect(() =>
      normalizeEditorialResources(
        [
          {
            ...material.resources[0],
            ...resource,
          },
        ],
        { generated: true },
      ),
    ).toThrow();
    const { entity_id: id, ...draft } = resource;
    expect(id).toBe(null);
    expect(() => normalizeEditorialResources([draft], { generated: true })).toThrow();
    expect(normalizeEditorialResources([draft], { generated: true, allowManual: true })).toEqual([
      draft,
    ]);
    expect(() =>
      normalizeEditorialContent({
        ...request.content,
        resources: [resource, { ...resource, name: resource.name.toUpperCase() }],
        organizations: [resource.name, resource.name.toUpperCase()],
      }),
    ).toThrow();
  });
  it('allows only exact organization gap completion and cannot replace a generated resource', () => {
    const manual = manualOrganizationFixture();
    manual.material.missingResourceDetails = [
      { type: 'organization', name: manual.content.organizations[0] },
    ];
    expect(normalizeEditorialRequest(manual.request, manual.material)).toEqual(manual.request);
    for (const gap of [
      { type: 'person', name: manual.content.organizations[0] },
      { type: 'organization', name: 'Other organization' },
    ]) {
      expect(() =>
        normalizeEditorialRequest(manual.request, {
          ...manual.material,
          missingResourceDetails: [gap],
        }),
      ).toThrow('resource_details_incomplete');
    }
    const generated = resourceFixture();
    generated.content.resources[0] = {
      ...generated.content.resources[0],
      evidence: [],
      basis: 'manual_confirmation',
    };
    expect(() => normalizeEditorialRequest(generated.request, generated.material)).toThrow(
      'material_changed',
    );
    const extra = manual.content.resources[0];
    const intact = resourceFixture();
    intact.content.resources.push(extra);
    intact.content.organizations.push(extra.name);
    expect(normalizeEditorialRequest(intact.request, intact.material)).toEqual(intact.request);
  });
  it('previews manual organizations only through the explicit server option', async () => {
    const { content } = manualOrganizationFixture();
    const { entity_id: id, ...resource } = content.resources[0];
    expect(id).toBe(null);
    const pool = {
      connect: async () => ({
        query: async () => ({
          rows: [
            {
              id: 'institution-existing',
              type: 'institution',
              name: resource.name,
              status: 'active',
              aliases: [],
            },
          ],
        }),
        release() {},
      }),
    };
    await expect(previewEditorialResources({ pool, resources: [resource] })).rejects.toThrow();
    await expect(
      previewEditorialResources({ pool, resources: [resource], allowManual: true }),
    ).resolves.toEqual([
      {
        name: resource.name,
        type: 'institution',
        status: 'reuse',
        matches: [{ id: 'institution-existing', name: resource.name, type: 'institution' }],
      },
    ]);
  });
});

describe('generated resource publication contract', () => {
  it('blocks new publication of incomplete server-bound resources, but permits drafts and withdrawal', () => {
    const { request, material } = resourceFixture();
    // The displayed resources and participant list have already been narrowed:
    // a client cannot make the server's missing identity disappear by omitting it.
    material.missingResourceDetails = [{ type: 'organization', name: 'Missing organization' }];
    expect(() => normalizeEditorialRequest(request, material)).toThrow(
      'resource_details_incomplete',
    );
    expect(
      normalizeEditorialRequest({ ...request, action: 'draft', consent: false }, material).action,
    ).toBe('draft');
    expect(normalizeEditorialRequest({ ...request, action: 'withdraw' }, material).action).toBe(
      'withdraw',
    );
    // Receipt replay validation intentionally precedes today's publication policy.
    expect(normalizeEditorialRequest(request, material, { checkPublication: false }).action).toBe(
      'publish',
    );
    material.missingResourceDetails = [];
    expect(normalizeEditorialRequest(request, material).action).toBe('publish');
  });
  it('binds every generated resource field and participant name while preserving the old shape', () => {
    const { request, material } = resourceFixture();
    expect(normalizeEditorialRequest(request, material)).toEqual(request);
    for (const patch of [
      { introduction: 'Forged biography' },
      { event_role: 'Owner' },
      { name: 'Forged' },
      { evidence: [{ fragment_id: 'fragment-1', quote: 'Forged quote' }] },
    ])
      expect(() =>
        normalizeEditorialRequest(
          {
            ...request,
            content: {
              ...request.content,
              resources: [
                { ...request.content.resources[0], ...patch },
                request.content.resources[1],
              ],
            },
          },
          material,
        ),
      ).toThrow();
    for (const patch of [{ resources: undefined }, { organizations: ['Other'] }, { persons: [] }])
      expect(() =>
        normalizeEditorialRequest(
          { ...request, content: { ...request.content, ...patch } },
          material,
        ),
      ).toThrow();
    const old = editorialFixture();
    expect(normalizeEditorialContent(old.content)).not.toHaveProperty('resources');
  });
  it('requires a selected public source and only permits organization type correction with an explicit ID', () => {
    const { request, material } = resourceFixture();
    expect(() =>
      normalizeEditorialRequest(
        { ...request, content: { ...request.content, sourceUrls: [] } },
        { ...material, sourceOptions: [] },
      ),
    ).toThrow('resource_source_required');
    const correction = {
      ...request.content,
      resources: request.content.resources.map((row, i) =>
        i ? row : { ...row, type: 'institution', entity_id: 'institution-known' },
      ),
    };
    expect(
      normalizeEditorialRequest({ ...request, content: correction }, material).content.resources[0]
        .type,
    ).toBe('institution');
    correction.resources[0].entity_id = null;
    expect(() => normalizeEditorialRequest({ ...request, content: correction }, material)).toThrow(
      'material_changed',
    );
    const duplicate = {
      ...request.content,
      resources: request.content.resources.map((row) => ({ ...row, entity_id: 'same-id' })),
    };
    expect(() => normalizeEditorialContent(duplicate)).toThrow('entity_reference_invalid');
  });
  it('previews typed names and aliases across the seed and database without writing', async () => {
    const { material } = resourceFixture();
    const sql = [];
    const pool = {
      connect: async () => ({
        query: async (query) => {
          sql.push(query);
          return {
            rows: [
              {
                id: 'company-one',
                type: 'company',
                name: 'Existing',
                aliases: ['Organization'],
                status: 'active',
              },
              {
                id: 'company-other-person',
                type: 'company',
                name: 'Person',
                aliases: [],
                status: 'active',
              },
            ],
          };
        },
        release() {},
      }),
    };
    const preview = await previewEditorialResources({
      pool,
      resources: material.resources,
      catalog: [{ id: 'person-one', type: 'person', name: 'Person', status: 'active' }],
    });
    expect(preview.map((row) => [row.status, row.matches[0]?.id])).toEqual([
      ['reuse', 'company-one'],
      ['ambiguous', 'person-one'],
    ]);
    expect(sql.every((query) => query.startsWith('SELECT'))).toBe(true);
    const ambiguous = await previewEditorialResources({
      pool,
      resources: material.resources,
      catalog: [
        { id: 'institution-other', type: 'institution', name: 'Organization', status: 'active' },
      ],
    });
    expect(ambiguous[0].status).toBe('ambiguous');
    expect(ambiguous[0].matches).toHaveLength(2);
    expect(ambiguous[1].status).toBe('ambiguous');
  });
});
