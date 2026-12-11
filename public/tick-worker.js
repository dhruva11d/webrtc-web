// A worker's timers are not slowed down when the tab is hidden. See src/lib/timers.ts.
const timers = new Map();

onmessage = ({ data: { id, ms, once, stop } }) => {
  if (stop) {
    clearTimeout(timers.get(id));
    clearInterval(timers.get(id));
    timers.delete(id);
    return;
  }
  const tick = () => {
    if (once) timers.delete(id);
    postMessage(id);
  };
  timers.set(id, once ? setTimeout(tick, ms) : setInterval(tick, ms));
};
