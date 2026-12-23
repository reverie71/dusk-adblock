// lib/rules.js sends a wrapped link here with its own parameters, plus one that names the parameter holding the real address.
const params = new URLSearchParams(location.search);
const address = params.get(params.get('real-address-in')) ?? '';
if (/^https?:\/\//i.test(address)) location.replace(address);
else document.getElementById('message').textContent = 'Dusk Adblock could not read where this link goes. Go back to the previous page.';
