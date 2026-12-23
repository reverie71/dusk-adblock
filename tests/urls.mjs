// Reads urls.txt.
import fs from 'node:fs';

export function readUrls() {
  const block = [];
  const allow = [];
  let list;
  for (const line of fs.readFileSync(new URL('urls.txt', import.meta.url), 'utf8').split('\n')) {
    if (line.startsWith('! BLOCK')) list = block;
    else if (line.startsWith('! ALLOW')) list = allow;
    else if (line && !line.startsWith('!')) {
      const [type, url, initiator = 'https://example.com'] = line.split(' ');
      list.push(type === 'main_frame' ? { type, url } : { type, url, initiator });
    }
  }
  return { block, allow };
}
