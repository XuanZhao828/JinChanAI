import { readFileSync } from 'node:fs';
import { join } from 'node:path';

try {
  const [modelDir, input] = process.argv.slice(2);
  const pcm = readFileSync(input);
  if (!pcm.length || pcm.length % 2 || pcm.length > 16000 * 60 * 2) throw new Error('Invalid PCM');
  const samples = new Float32Array(pcm.length / 2);
  let energy = 0;
  for (let i = 0; i < samples.length; i++) {
    samples[i] = pcm.readInt16LE(i * 2) / 32768;
    energy += samples[i] * samples[i];
  }
  let text = '';
  // Avoid invented transcripts for silence. Native model loading is unnecessary in this case.
  if (Math.sqrt(energy / samples.length) >= 0.001) {
    const { default: sherpa } = await import('sherpa-onnx-node');
    const recognizer = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        senseVoice: { model: join(modelDir, 'model.int8.onnx'), language: 'auto', useInverseTextNormalization: 1 },
        tokens: join(modelDir, 'tokens.txt'), numThreads: 2, provider: 'cpu', debug: false,
      },
      decodingMethod: 'greedy_search',
    });
    const stream = recognizer.createStream();
    stream.acceptWaveform({ samples, sampleRate: 16000 });
    recognizer.decode(stream);
    text = recognizer.getResult(stream).text;
  }
  process.stdout.write(JSON.stringify({ recognition_text: text }));
} catch {
  // Do not print transcripts, paths or native exception details into application logs.
  process.stderr.write('VOICE_LOCAL_UNAVAILABLE\n');
  process.exitCode = 1;
}
