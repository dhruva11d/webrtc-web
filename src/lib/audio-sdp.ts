/**
 * Adds "please resend lost packets" to the voice codecs of an offer. Browsers leave it out for audio, and
 * the server can only agree to what an offer asks for.
 */
export function askForAudioResends(sdp: string): string {
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(eol);
  const asked = new Set(lines);
  return lines
    .flatMap((line) => {
      const voice = /^a=rtpmap:(\d+) (?:opus|red)\/48000/i.exec(line);
      const wanted = voice && `a=rtcp-fb:${voice[1]} nack`;
      return wanted && !asked.has(wanted) ? [line, wanted] : [line];
    })
    .join(eol);
}
