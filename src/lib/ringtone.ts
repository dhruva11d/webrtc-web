/** A two-tone ring, made in the browser so there is no sound file. Returns how to stop it. */
export function ring(): () => void {
  let context: AudioContext;
  try {
    context = new AudioContext();
  } catch {
    return () => {};
  }
  const beep = () => {
    for (const [at, frequency] of [
      [0, 660],
      [0.25, 880],
    ]) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.frequency.value = frequency;
      gain.gain.value = 0.08;
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(context.currentTime + at);
      oscillator.stop(context.currentTime + at + 0.2);
    }
  };
  beep();
  const timer = setInterval(beep, 1500);
  return () => {
    clearInterval(timer);
    void context.close();
  };
}
