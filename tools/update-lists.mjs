// Downloads fresh copies of the lists named in lists/sources.json and notes their version there.
// Run it with: npm run update-lists    and then: npm run build
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LISTS = fileURLToPath(new URL('../lists', import.meta.url));

export async function updateLists({ folder = LISTS, download = fetch, log = console.log } = {}) {
  const sourcesFile = path.join(folder, 'sources.json');
  const sources = JSON.parse(fs.readFileSync(sourcesFile, 'utf8'));

  // Get and check everything first, so a failed download changes nothing.
  const texts = [];
  for (const source of sources) {
    const response = await download(source.url);
    if (!response.ok) throw new Error(`${source.name}: the server answered ${response.status}`);
    const text = await response.text();
    const header = (name) => new RegExp(`^! ${name}: (.+)$`, 'm').exec(text.slice(0, 2000))?.[1].trim();
    if (header('Title') !== source.name) throw new Error(`${source.name}: this is not the list`);
    const oldSize = fs.statSync(path.join(folder, source.file)).size;
    if (text.length < oldSize / 2) throw new Error(`${source.name}: less than half its old size, probably cut off`);
    source.version = header('Version') ?? '';
    source.lastModified = header('Last modified') ?? '';
    texts.push(text);
  }

  sources.forEach((source, i) => {
    fs.writeFileSync(path.join(folder, source.file), texts[i]);
    log(`${source.name}: version ${source.version}, last modified ${source.lastModified}`);
  });
  fs.writeFileSync(sourcesFile, `${JSON.stringify(sources, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await updateLists();
