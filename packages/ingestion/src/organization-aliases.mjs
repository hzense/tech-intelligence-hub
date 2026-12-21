// Only reviewed, whole organization names. Never infer acronyms, collapse a
// subsidiary into its parent, or use these aliases to manufacture evidence.
const groups = [
  [
    'institution',
    'NASA',
    'National Aeronautics and Space Administration',
    '美国国家航空航天局',
    '美国宇航局',
  ],
  ['institution', 'MIT', 'Massachusetts Institute of Technology', '麻省理工学院'],
  [
    'institution',
    'CISA',
    'Cybersecurity and Infrastructure Security Agency',
    'U.S. Cybersecurity and Infrastructure Security Agency',
    '美国网络安全和基础设施安全局',
  ],
  ['institution', 'QuTech'],
  ['institution', 'Huazhong University of Science and Technology', '华中科技大学'],
  ['institution', 'Wuhan University of Technology', '武汉理工大学'],
  ['institution', 'U.S. Department of Energy', 'US Department of Energy', '美国能源部'],
  ['company', 'AWS', 'Amazon Web Services', '亚马逊云科技'],
  ['company', 'Cisco', 'Cisco Systems', 'Cisco Systems, Inc.', '思科', '思科公司'],
  ['company', 'Microsoft', 'Microsoft Corporation', '微软', '微软公司'],
  ['company', 'Pony.ai', '小马智行'],
  ['company', 'OHB', 'OHB SE'],
  ['company', 'IQM Quantum Computers'],
];

const normalize = (name) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const organizations = new Map();
for (const [type, ...names] of groups) {
  const entry = { type, key: normalize(names[0]), names: Object.freeze(names) };
  for (const name of names) {
    const alias = normalize(name);
    if (organizations.has(alias)) throw new Error('duplicate_organization_alias');
    organizations.set(alias, entry);
  }
}

export function organizationNameKey(name) {
  const normalized = normalize(name);
  return organizations.get(normalized)?.key ?? normalized;
}

export function reviewedOrganizationType(name) {
  return organizations.get(normalize(name))?.type;
}

export function reviewedOrganizationNames(name) {
  return organizations.get(normalize(name))?.names;
}
