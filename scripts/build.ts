import { build } from 'esbuild';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';

const files = (await readdir('boards')).filter(file => file.endsWith('.json')).sort();
const inputs = await Promise.all(files.map(async file => JSON.parse(await readFile('boards/' + file, 'utf8'))));
const boards = inputs.filter(board => Array.isArray(board?.parts));
if (!boards.length) throw new Error('No placement boards found in boards/.');
const { outputFiles } = await build({
  entryPoints: ['src/ui/main.ts'], bundle: true, write: false, minify: true,
  target: 'es2022', define: { BOARDS: JSON.stringify(boards) },
});
const css = await readFile('src/ui/style.css', 'utf8');
const js = outputFiles[0].text.replace(/<\/script/gi, match => '<\\/' + match.slice(2));
const html = (await readFile('src/ui/index.html', 'utf8'))
  .replace('/* styles */', () => css).replace('/* bundle */', () => js);
await mkdir('dist', { recursive: true });
await writeFile('dist/index.html', html);

