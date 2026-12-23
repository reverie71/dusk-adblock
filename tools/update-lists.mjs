// Downloads fresh copies of the lists named in lists/sources.json and notes their version there.
// Run it with: npm run update-lists    then: npm run check-regexes (it also builds)    and: npm test
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LISTS = fileURLToPath(new URL('../lists', import.meta.url));

export async function updateLists({ folder = LISTS, download = fetch, log = console.log } = {}) {
  const sourcesFile = path.join(folder, 'sources.json');
  const sources = JSON.parse(fs.readFileSync(sourcesFile, 'utf8'));

  async function get(source, url) {
    const response = await download(url);
    if (!response.ok) throw new Error(`${source.name}: the server answered ${response.status} for ${url}`);
    return response.text();
  }

  // Some lists are in parts: a line "!#include more.txt" stands for another file next to this one. Those lines are filled in.
  async function getWhole(source, url, inside = []) {
    const lines = [];
    for (const line of (await get(source, url)).split(/\r?\n/)) {
      const [, name] = /^!#include\s+(\S+)\s*$/.exec(line) ?? [];
      if (!name) { lines.push(line); continue; }
      const part = new URL(name, url).href;
      if (!part.startsWith(new URL('.', source.url).href) || inside.includes(part)) throw new Error(`${source.name}: a strange part, ${name}`);
      lines.push(await getWhole(source, part, [...inside, url, part]));
    }
    return lines.join('\n');
  }

  // Letters only: the same list is called "EasyList Cookie List" here and "Easylist Cookie List" there.
  const plain = (name) => name.toLowerCase().replace(/[^a-z]/g, '');

  // Get and check everything first, so a failed download changes nothing.
  const texts = [];
  for (const source of sources) {
    const text = await getWhole(source, source.url);
    const header = (name) => new RegExp(`^! ?${name}: (.+)$`, 'mi').exec(text.slice(0, 2500))?.[1].trim();
    if (plain(header('Title') ?? '') !== plain(source.name)) throw new Error(`${source.name}: this is not the list, its title is ${header('Title')}`);
    const oldSize = fs.statSync(path.join(folder, source.file)).size;
    if (text.length < oldSize / 2) throw new Error(`${source.name}: less than half its old size, probably cut off`);
    source.version = header('Version') ?? '';
    source.lastModified = header('Last modified') ?? header('TimeUpdated') ?? '';
    texts.push(text);
  }

  sources.forEach((source, i) => {
    fs.writeFileSync(path.join(folder, source.file), texts[i]);
    log(`${source.name}: ${source.version ? `version ${source.version}, ` : ''}last modified ${source.lastModified}`);
  });
  fs.writeFileSync(sourcesFile, `${JSON.stringify(sources, null, 2)}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await updateLists();
