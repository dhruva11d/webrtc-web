export type Timers = {
  after(ms: number, run: () => void): () => void;
  every(ms: number, run: () => void): () => void;
};

export const pageTimers: Timers = {
  after(ms, run) {
    const id = setTimeout(run, ms);
    return () => clearTimeout(id);
  },
  every(ms, run) {
    const id = setInterval(run, ms);
    return () => clearInterval(id);
  },
};

/**
 * Timers that keep time in a background tab. The browser slows a hidden page's own timers down to once a
 * minute, and the server closes a socket that is silent for 35 s: an idle tab would miss its calls.
 */
export function workerTimers(url = "/tick-worker.js"): Timers {
  if (typeof Worker === "undefined") return pageTimers;
  const worker = new Worker(url);
  const waiting = new Map<number, { run: () => void; once: boolean }>();
  let next = 0;
  worker.onmessage = (event: MessageEvent<number>) => {
    const timer = waiting.get(event.data);
    if (!timer) return;
    if (timer.once) waiting.delete(event.data);
    timer.run();
  };
  const add = (ms: number, run: () => void, once: boolean) => {
    const id = ++next;
    waiting.set(id, { run, once });
    worker.postMessage({ id, ms, once });
    return () => {
      waiting.delete(id);
      worker.postMessage({ id, stop: true });
    };
  };
  return {
    after: (ms, run) => add(ms, run, true),
    every: (ms, run) => add(ms, run, false),
  };
}
