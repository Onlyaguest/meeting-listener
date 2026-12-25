import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';

const notices = [
  '@neta-art/cohub/NOTICE', '@neta-art/cohub/LICENSE', 'pixi.js/LICENSE',
  '@pixi/3d/LICENSE', 'meshoptimizer/LICENSE.md', 'perfect-freehand/LICENSE',
  '@chenglou/pretext/LICENSE', 'es-module-lexer/LICENSE',
].map(name => readFileSync('node_modules/' + name, 'utf8'));
const fromSdk = createRequire(import.meta.resolve('@neta-art/cohub/board'));
notices.push(readFileSync(join(dirname(fromSdk.resolve('zod/package.json')), 'LICENSE'), 'utf8'));

await build({
  entryPoints: ['scripts/cohub-stage.mjs'],
  outfile: 'public/vendor/cohub-board.mjs',
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  bundle: true,
  minify: true,
  legalComments: 'eof',
  banner: {js: '/*!\n' + notices.join('\n') + '\n*/'},
});
