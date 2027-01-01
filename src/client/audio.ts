import {
  ALL_FORMATS, BlobSource, BufferTarget, Conversion, Input, Mp3OutputFormat, Mp4OutputFormat, Output, WavOutputFormat, WebMOutputFormat,
  type ConversionAudioOptions, type OutputFormat,
} from "mediabunny";

export type Extracted = { ext: "m4a" | "webm" | "mp3" | "wav"; data: ArrayBuffer } | { ext: "none" };

/**
 * Pulls the sound out of a video in the browser. The usual codecs are copied without re-encoding, so it is
 * fast and lossless. Only sound that would be too big to transcribe is re-encoded, as small mono speech audio.
 */
export async function extractAudio(file: Blob, maxBytes: number): Promise<Extracted> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  const track = await input.getPrimaryAudioTrack();
  if (!track) return { ext: "none" };

  const convert = async (format: OutputFormat, audio: ConversionAudioOptions = {}) => {
    const output = new Output({ format, target: new BufferTarget() });
    const conversion = await Conversion.init({ input, output, video: { discard: true }, audio, showWarnings: false });
    if (!conversion.isValid) throw new Error("This browser cannot convert the audio");
    await conversion.execute();
    return (output.target as BufferTarget).buffer!;
  };
  const speech = { numberOfChannels: 1, sampleRate: 16000, forceTranscode: true };

  const codec = (await track.getCodec()) ?? "";
  let ext: "m4a" | "webm" | "mp3" | "wav" = "m4a";
  let data: ArrayBuffer;
  if (codec === "opus" || codec === "vorbis") [ext, data] = ["webm", await convert(new WebMOutputFormat())];
  else if (codec === "mp3") [ext, data] = ["mp3", await convert(new Mp3OutputFormat())];
  else if (codec.startsWith("pcm") || codec === "ulaw" || codec === "alaw") [ext, data] = ["wav", await convert(new WavOutputFormat(), speech)];
  else data = await convert(new Mp4OutputFormat());

  if (data.byteLength > maxBytes) {
    [ext, data] = ["webm", await convert(new WebMOutputFormat(), { ...speech, sampleRate: 48000, codec: "opus", bitrate: 32000 })];
    if (data.byteLength > maxBytes) throw new Error("The audio is too long");
  }
  return { ext, data };
}
