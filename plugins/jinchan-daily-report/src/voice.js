import { mkdtemp, chmod, realpath, stat, readFile, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';

export const MAX_VOICE_BYTES = 5 * 1024 * 1024;
export const MAX_TRANSCRIPT_CHARS = 8000;
const error = code => new Error(code);

export async function decodeVoice(data, lifetime) {
  if (!Buffer.isBuffer(data) || !data.length || data.length > MAX_VOICE_BYTES) throw error('VOICE_INVALID_AUDIO');
  if (data.toString('ascii', 0, 4) !== 'OggS' || !data.subarray(0, 4096).includes(Buffer.from('OpusHead'))) throw error('VOICE_INVALID_AUDIO');
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(15000)]);
  signal.throwIfAborted();
  const worker = new Worker(new URL('./voice-decode.js', import.meta.url), {
    workerData: data, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  let abort;
  try {
    const pcm = await new Promise((resolve, reject) => {
      abort = () => reject(error('VOICE_DECODE_TIMEOUT'));
      signal.addEventListener('abort', abort, { once: true });
      worker.once('message', result => result.error ? reject(error(result.error)) : resolve(Buffer.from(result.pcm)));
      worker.once('error', () => reject(error('VOICE_INVALID_AUDIO')));
      worker.once('exit', () => reject(error('VOICE_INVALID_AUDIO')));
    });
    if (!pcm.length || pcm.length > 16000 * 60 * 2 || pcm.length % 2) throw error('VOICE_INVALID_AUDIO');
    return pcm;
  } finally {
    signal.removeEventListener('abort', abort);
    await worker.terminate();
  }
}

export function voiceFailure(e) {
  if (Number(e?.code) === 99991672) return 'VOICE_PERMISSION_REQUIRED';
  if (Number(e?.code) === 99991400) return 'VOICE_RATE_LIMITED';
  if (/^VOICE_[A-Z_]+$/.test(e?.message || '')) return e.message;
  return 'VOICE_UNAVAILABLE';
}

export function voiceFailureReply(code) {
  const reason = {
    VOICE_PERMISSION_REQUIRED: '机器人还未获得飞书语音识别权限，请联系管理员开通并发布应用。',
    VOICE_DISABLED: '语音识别暂未启用，请先用文字提交日报，或联系管理员启用。',
    VOICE_MODEL_MISSING: '本机语音模型尚未安装完整，请联系管理员检查；暂时可以用文字提交日报。',
    VOICE_LOCAL_UNAVAILABLE: '本机语音转写暂时失败，请稍后回复“重试语音”，或先用文字提交日报。',
    VOICE_RATE_LIMITED: '飞书语音识别接口暂时限流，请稍后回复“重试语音”；持续失败时请联系管理员检查接口可用额度。',
    VOICE_TOO_LONG: '单条语音请控制在60秒以内，请缩短后重新发送。',
    VOICE_TOO_LARGE: '这条语音超过5MB，请缩短后重新发送。',
    VOICE_INVALID_AUDIO: '这条语音无法解码，请重新录制并发送飞书语音消息。',
    VOICE_EMPTY: '没有识别到清晰的讲话内容，请重新录制。',
    VOICE_TEXT_TOO_LONG: '识别出的内容过长，请分成更短的语音重新发送。',
    VOICE_SOURCE_MISMATCH: '无法核对这条语音的来源，请重新发送。',
  }[code] || '语音转文字暂时失败，请稍后回复“重试语音”，或重新发送语音。';
  return `尚未生成日报草稿，也没有入库。${reason}${code === 'VOICE_PERMISSION_REQUIRED' ? '开通后可回复“重试语音”。' : ''}`;
}

export function createTranscriber(commands, stateDir, lifetime, { decode = decodeVoice, recognize } = {}) {
  return async t => {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(90000)]);
    const cli = commands.withSignal(signal);
    let directory;
    try {
      if (!/^om_[a-z0-9]+$/i.test(t.meta.messageId)) throw error('VOICE_SOURCE_MISMATCH');
      // Re-read the accepted message: never download a file key supplied by a model or by another message.
      const source = await cli.lark(['api', 'GET', `/open-apis/im/v1/messages/${t.meta.messageId}`]);
      const message = source.items?.find(m => m.message_id === t.meta.messageId);
      if (!message || message.deleted || message.msg_type !== 'audio' || message.chat_id !== t.meta.chatId
        || message.sender?.id !== t.actor.id || message.sender?.sender_type !== 'user') throw error('VOICE_SOURCE_MISMATCH');
      let content;
      try { content = JSON.parse(message.body.content); } catch { throw error('VOICE_INVALID_AUDIO'); }
      if (!/^file_[a-z0-9_-]{1,200}$/i.test(content.file_key)) throw error('VOICE_INVALID_AUDIO');
      if (content.duration !== undefined && (!Number.isFinite(content.duration) || content.duration < 0)) throw error('VOICE_INVALID_AUDIO');
      if (content.duration > 60000) throw error('VOICE_TOO_LONG');
      directory = await mkdtemp(join(stateDir, 'voice-'));
      await chmod(directory, 0o700);
      const downloaded = await cli.lark(['im', '+messages-resources-download', '--message-id', t.meta.messageId,
        '--file-key', content.file_key, '--type', 'file', '--output', './voice.opus'], directory);
      if (typeof downloaded.saved_path !== 'string') throw error('VOICE_INVALID_AUDIO');
      const path = await realpath(resolve(directory, downloaded.saved_path));
      if (dirname(path) !== await realpath(directory)) throw error('VOICE_SOURCE_MISMATCH');
      const file = await stat(path);
      if (!file.isFile() || !file.size) throw error('VOICE_INVALID_AUDIO');
      if (file.size > MAX_VOICE_BYTES) throw error('VOICE_TOO_LARGE');
      await chmod(path, 0o600);
      const pcm = await decode(await readFile(path, { signal }), signal);
      signal.throwIfAborted();
      let transcript;
      if (recognize) {
        transcript = await recognize(pcm, { directory, signal });
      } else {
        // Keep base64 audio out of process arguments and logs; the CLI reads a private temporary JSON file.
        await writeFile(join(directory, 'request.json'), JSON.stringify({ speech: { speech: pcm.toString('base64') },
          config: { file_id: createHash('sha256').update(t.id).digest('hex').slice(0, 16), format: 'pcm', engine_type: '16k_auto' } }), { mode: 0o600 });
        const result = await cli.lark(['api', 'POST', '/open-apis/speech_to_text/v1/speech/file_recognize', '--data', '@request.json'], directory);
        transcript = result.recognition_text;
      }
      signal.throwIfAborted();
      if (typeof transcript !== 'string' || !transcript.trim()) throw error('VOICE_EMPTY');
      const text = transcript.trim();
      if (text.length > MAX_TRANSCRIPT_CHARS) throw error('VOICE_TEXT_TOO_LONG');
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) throw error('VOICE_INVALID_AUDIO');
      return text;
    } catch (e) {
      if (lifetime.aborted) throw error('VOICE_STOPPED');
      throw error(voiceFailure(e));
    } finally { if (directory) await rm(directory, { recursive: true, force: true }); }
  };
}
