// Stand-in for PopAds, which opens windows behind the page. Its names exist, so the page does not try another way.
for (const name of ['PopAds', 'popns']) if (!(name in window)) Object.defineProperty(window, name, { value: {} });
