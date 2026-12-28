// Bundles the proxy, then embeds it in the single-file CLI.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const common = {
  bundle: true,
  platform: 'node',
  target: 'node20',
  legalComments: 'none', // the full license texts are appended instead
  metafile: true,
  write: false,
};

rmSync('dist', { recursive: true, force: true });

const proxy = await build({ ...common, entryPoints: ['src/proxy.ts'], outfile: 'dist/proxy.js', format: 'cjs' });
const proxySource = proxy.outputFiles[0].text + licenses([proxy]);

const cli = await build({
  ...common,
  entryPoints: ['src/cli.ts'],
  outfile: 'dist/claude-desktop-wrapper.mjs',
  format: 'esm',
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);",
  },
  define: { PROXY_SOURCE: JSON.stringify(proxySource), CLI_VERSION: JSON.stringify(version) },
});
mkdirSync('dist', { recursive: true });
writeFileSync('dist/claude-desktop-wrapper.mjs', cli.outputFiles[0].text + licenses([cli]));
chmodSync('dist/claude-desktop-wrapper.mjs', 0o755);

/** License texts of every bundled package, as a comment. */
function licenses(results) {
  const packages = new Set();
  for (const { metafile } of results) {
    for (const input of Object.keys(metafile.inputs)) {
      const match = input.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/);
      if (match) packages.add(match[0]);
    }
  }
  let text = '\n/*\nThird-party licenses\n';
  for (const dir of [...packages].sort()) {
    const { name, version, license } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const file = existsSync(dir) && readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
    const body = file ? readFileSync(join(dir, file), 'utf8').trim() : `License: ${license}`;
    text += `\n--- ${name} ${version}\n${body.replaceAll('*/', '* /')}\n`;
  }
  return text + '*/\n';
}
