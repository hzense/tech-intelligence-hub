import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { URL } from 'node:url';
import matter from 'gray-matter';

// Ship the same instructions in Next.js and Workflow bundles without runtime file lookup.
const source = new URL('../skills/source-discovery/SKILL.md', import.meta.url);
const { data, content } = matter(await readFile(source, 'utf8'));
const body = content.trim();
if (data.name !== 'source-discovery' || !data.description || !body) {
  throw new Error('Invalid source-discovery SKILL.md');
}
await writeFile(
  new URL('../dist/source-discovery-skill.js', import.meta.url),
  `export const discoveryRules = ${JSON.stringify(body)};\nexport const discoverySkillVersion = "${createHash('sha256').update(body).digest('hex')}";\n`,
);
