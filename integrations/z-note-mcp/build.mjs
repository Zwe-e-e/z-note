import { build } from 'esbuild';
import { readFile, writeFile, mkdir, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, 'dist');
await mkdir(dist, { recursive: true });
const result = await build({ absWorkingDir: root, entryPoints: ['server.mjs'], outfile: 'dist/server.mjs', bundle: true,
  platform: 'node', target: 'node22', format: 'esm', metafile: true, packages: 'bundle',
  banner: { js: "import { createRequire as __znCreateRequire } from 'node:module'; const require = __znCreateRequire(import.meta.url);" },
  legalComments: 'inline', logLevel: 'warning' });
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  if (!input.includes('node_modules')) continue;
  let dir = path.dirname(await realpath(path.join(root, input)));
  while (dir !== path.dirname(dir)) {
    try {
      const meta = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
      if (meta.name && meta.version) { packages.set(meta.name, { dir, meta }); break; }
    } catch {}
    dir = path.dirname(dir);
  }
}
let notices = 'Z Note MCP bundled third-party notices\n\nThe Z Note integration code is MIT licensed. Bundled dependencies retain their own licenses.\n';
for (const [name, { dir, meta }] of [...packages].sort((a,b) => a[0].localeCompare(b[0]))) {
  notices += `\n${'='.repeat(72)}\n${name} ${meta.version}\nLicense: ${meta.license}\n`;
  const files = (await readdir(dir)).filter(n => /^(license|copying|notice)(\.|$)/i.test(n));
  if (!files.length) throw new Error('Missing third-party license file: ' + name);
  for (const name of files) notices += `\n--- ${name} ---\n${await readFile(path.join(dir, name), 'utf8')}\n`;
}
await writeFile(path.join(dist, 'THIRD_PARTY_NOTICES.txt'), notices);
console.log(`Built dist/server.mjs with notices for ${packages.size} bundled packages.`);
