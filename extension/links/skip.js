// lib/rules.js sends a wrapped link here. Either with its own parameters, plus one that names the parameter holding the real address,
// or with the real address itself, as it was written in the path of the link.
const params = new URLSearchParams(location.search);
const [, inPath] = /^\?real-address=(.+)$/.exec(location.search) ?? [];
let address = params.get(params.get('real-address-in')) ?? '';
if (inPath) {
  address = /^https?(:|%3a)(%2f)/i.test(inPath) ? decodeURIComponent(inPath) : inPath;
  if (!/^https?:/i.test(address)) address = `https://${address}`;
}
if (/^https?:\/\//i.test(address)) location.replace(address + location.hash);
else document.getElementById('message').textContent = 'Dusk Adblock could not read where this link goes. Go back to the previous page.';
