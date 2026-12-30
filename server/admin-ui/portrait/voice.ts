import { Envelope } from "../../src/visual/driver.ts";
let ctx: AudioContext | undefined;
const envelope = new Envelope();
let release = () => {};
let analyser: AnalyserNode | undefined,
  owner = "";
const samples = new Float32Array(512);
export function level(id: string, dt: number) {
  if (!analyser || owner !== id) return 0;
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (const v of samples) sum += v * v;
  return envelope.update(Math.sqrt(sum / samples.length), dt);
}
export function disconnect(id: string) {
  if (owner === id) release();
}
export async function audition(id: string, blob: Blob) {
  release();
  const url = URL.createObjectURL(blob),
    audio = new Audio(url);
  let node: MediaElementAudioSourceNode | undefined;
  try {
    ctx ??= new AudioContext();
    await ctx.resume();
    analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    node = ctx.createMediaElementSource(audio);
    node.connect(ctx.destination);
    node.connect(analyser);
    owner = id;
  } catch {
    /* audio playback still works without analysis */
  }
  const cleanup = () => {
    node?.disconnect();
    URL.revokeObjectURL(url);
    document.removeEventListener("visibilitychange", hide);
    if (release === cleanup) {
      analyser?.disconnect();
      analyser = undefined;
      owner = "";
      envelope.reset();
      release = () => {};
    }
  };
  function hide() {
    if (document.hidden) {
      audio.pause();
      cleanup();
    }
  }
  release = cleanup;
  audio.onended = cleanup;
  audio.onerror = cleanup;
  document.addEventListener("visibilitychange", hide);
  try {
    await audio.play();
  } catch (e) {
    cleanup();
    throw e;
  }
}
