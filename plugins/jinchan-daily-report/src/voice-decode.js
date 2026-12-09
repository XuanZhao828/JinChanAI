import { parentPort, workerData } from 'node:worker_threads';
import { OggOpusDecoder } from 'ogg-opus-decoder';

// Decode in an isolated worker; the caller bounds memory, time and compressed input size.
async function decode(data) {
  const decoder = new OggOpusDecoder({ sampleRate: 16000 });
  const parts = []; let samples = 0;
  const append = result => {
    if (result.errors.length) throw new Error('VOICE_INVALID_AUDIO');
    if (!result.samplesDecoded) return;
    const channels = result.channelData;
    if (result.sampleRate !== 16000 || !channels.length || channels.length > 2) throw new Error('VOICE_INVALID_AUDIO');
    samples += result.samplesDecoded;
    if (samples > 16000 * 60) throw new Error('VOICE_TOO_LONG');
    const pcm = Buffer.alloc(result.samplesDecoded * 2);
    for (let i = 0; i < result.samplesDecoded; i++) {
      const sample = channels.reduce((sum, channel) => sum + channel[i], 0) / channels.length;
      if (!Number.isFinite(sample)) throw new Error('VOICE_INVALID_AUDIO');
      const bounded = Math.max(-1, Math.min(1, sample));
      pcm.writeInt16LE(Math.round(bounded * (bounded < 0 ? 32768 : 32767)), i * 2);
    }
    parts.push(pcm);
  };
  try {
    await decoder.ready;
    for (let at = 0; at < data.length; at += 4096) append(await decoder.decode(data.subarray(at, at + 4096)));
    append(await decoder.flush());
    if (!samples) throw new Error('VOICE_INVALID_AUDIO');
    return Buffer.concat(parts);
  } finally { await decoder.free(); }
}

try {
  const pcm = await decode(workerData);
  parentPort.postMessage({ pcm });
} catch (e) {
  parentPort.postMessage({ error: e.message === 'VOICE_TOO_LONG' ? e.message : 'VOICE_INVALID_AUDIO' });
}
