import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const worker = fileURLToPath(new URL('./voice-local-worker.js', import.meta.url));

export function createLocalRecognizer(modelDir) {
  return async (pcm, { directory, signal }) => {
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || pcm.length > 16000 * 60 * 2) throw new Error('VOICE_INVALID_AUDIO');
    signal.throwIfAborted();
    try {
      await Promise.all(['model.int8.onnx', 'tokens.txt'].map(name => access(join(modelDir, name))));
    } catch { throw new Error('VOICE_MODEL_MISSING'); }
    const input = join(directory, 'speech.pcm');
    await writeFile(input, pcm, { mode: 0o600, signal });
    try {
      // Isolate native inference from the bot. Timeout/abort kills the worker before its input is removed.
      const { stdout } = await run(process.execPath, [worker, modelDir, input], {
        signal, timeout: 60000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
        env: { ...process.env, OMP_NUM_THREADS: '2' },
      });
      const result = JSON.parse(stdout);
      if (typeof result.recognition_text !== 'string') throw new Error('Invalid recognizer result');
      return result.recognition_text;
    } catch { throw new Error('VOICE_LOCAL_UNAVAILABLE'); }
  };
}
