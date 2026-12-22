import { resourceNameMention } from './resource-name-evidence.mjs';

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
    'Cybersecurity & Infrastructure Security Agency',
    'U.S. Cybersecurity and Infrastructure Security Agency',
    'US Cybersecurity and Infrastructure Security Agency',
    '美国网络安全和基础设施安全局',
    '美国网络安全与基础设施安全局',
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
// Exact source/product labels only. The catalog also guards against other
// registered product, technology and non-organization names at commit time.
const nonOrganizations = new Set([
  'nature energy',
  '自然·能源',
  'semianalysis',
  'arxiv',
  'google kubernetes engine',
  'gke',
  'kubernetes',
  'microsoft iis',
  'microsoft internet information services',
  'microsoft exchange',
  'cisco asa',
  'cisco ftd',
  'cisco asa/ftd',
  'bharat quantum os',
]);
const parenthetical = /^([^()]+)\(([^()]+)\)$/u;

export function isNonOrganizationName(name) {
  const label = normalize(name)
    .replace(/^《([^》]+)》$/u, '$1')
    .trim();
  const pair = parenthetical.exec(label);
  return (
    nonOrganizations.has(label) ||
    (pair !== null &&
      (nonOrganizations.has(pair[1].trim()) || nonOrganizations.has(pair[2].trim())))
  );
}

// For generated organization drafts only. The caller must additionally
// verify the source fragment, claim scope and a unique active catalog match.
export function organizationIdentityIssue({ name, type, evidence }) {
  if (isNonOrganizationName(name)) return 'not_organization';
  if (!evidence?.some(({ quote }) => resourceNameMention(name, quote))) return 'name_not_quoted';
  const reviewed = reviewedOrganizationType(name);
  if (reviewed && type !== reviewed) return 'type_conflict';
  return null;
}

const organizations = new Map();
for (const [type, ...names] of groups) {
  const entry = { type, key: normalize(names[0]), names: Object.freeze(names) };
  for (const name of names) {
    const alias = normalize(name);
    if (organizations.has(alias)) throw new Error('duplicate_organization_alias');
    organizations.set(alias, entry);
  }
}

// Directory entries may carry the full name and the acronym in one label.
// Both sides must independently belong to the same reviewed group. Never
// strip an arbitrary qualifier such as "(China)" or "(Research Lab)".
function reviewedEntry(label) {
  const exact = organizations.get(label);
  if (exact) return exact;
  const pair = parenthetical.exec(label);
  if (!pair) return;
  const first = organizations.get(pair[1].trim());
  return first && first === organizations.get(pair[2].trim()) ? first : undefined;
}

export function organizationNameKey(name) {
  const label = normalize(name);
  return reviewedEntry(label)?.key ?? label;
}

export function reviewedOrganizationType(name) {
  return reviewedEntry(normalize(name))?.type;
}

export function reviewedOrganizationNames(name) {
  return reviewedEntry(normalize(name))?.names;
}
