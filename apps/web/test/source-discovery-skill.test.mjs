import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { URL } from 'node:url';
import { build } from 'esbuild';

test('standalone discovery bundle contains the current Skill body without its metadata or filesystem', async () => {
  const markdown = await readFile(
    new URL('../../../packages/content/skills/source-discovery/SKILL.md', import.meta.url),
    'utf8',
  );
  const { outputFiles } = await build({
    stdin: {
      contents: "export { discoveryRules } from '@hzense/content/source-discovery-skill';",
      resolveDir: import.meta.dirname,
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const encoded = Buffer.from(outputFiles[0].contents).toString('base64');
  const { discoveryRules } = await import(`data:text/javascript;base64,${encoded}`);
  const body = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
  assert.ok(body.length > 0 && !body.startsWith('---'));
  assert.equal(discoveryRules, body);
});
