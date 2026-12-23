// Stand-in for FuckAdBlock and BlockAdBlock, scripts that sites use to find ad blockers. This one never finds any.
(() => {
  const run = (task) => { if (typeof task === 'function') setTimeout(task, 0); return checker; };
  const same = () => checker;
  const checker = {
    check: same, clearEvent: same, emitEvent: same, setOption: same, onDetected: same,
    onNotDetected: run,
    on: (detected, task) => (detected ? checker : run(task)),
  };
  const Checker = function () { return checker; };
  for (const name of ['FuckAdBlock', 'BlockAdBlock', 'SniffAdBlock']) window[name] = Checker;
  for (const name of ['fuckAdBlock', 'blockAdBlock', 'sniffAdBlock']) window[name] = checker;
})();
