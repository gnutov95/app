const formats = {
  'audio/mp4': 'm4a',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
};
const maxBytes = 5 * 1024 * 1024;
const maxSeconds = 90;

function stopTracks(stream) {
  stream?.getTracks().forEach(track => track.stop());
}

function recordingError(error) {
  if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
    return Error('Разреши доступ к микрофону в настройках браузера.');
  }
  if (error?.name === 'NotFoundError') return Error('Микрофон не найден.');
  return Error('Не удалось записать голосовое сообщение.');
}

export function createVoiceRecorder({ $, show, getChat, send, report, updateComposer }) {
  const supported = Boolean(window.MediaRecorder && navigator.mediaDevices?.getUserMedia);
  let current = null;

  function reset() {
    const state = current;
    current = null;
    if (state) {
      clearInterval(state.timer);
      if (state.recorder?.state === 'recording') state.recorder.stop();
      stopTracks(state.stream);
      if (state.url) URL.revokeObjectURL(state.url);
    }
    $('voice-preview').pause();
    $('voice-preview').removeAttribute('src');
    show('voice-compose', false);
    show('compose', true);
    $('voice-start').disabled = false;
    $('voice-send').disabled = false;
    $('voice-send').removeAttribute('aria-busy');
    $('voice-discard').disabled = false;
    updateComposer();
  }

  async function start() {
    if (!supported || current || !getChat() || $('compose').dataset.busy || $('photo').dataset.busy) return;
    if ($('emoji-toggle').getAttribute('aria-expanded') === 'true') $('emoji-toggle').click();
    const state = { chat: getChat(), chunks: [] };
    current = state;
    $('voice-start').disabled = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (current !== state || state.chat !== getChat()) {
        stopTracks(stream);
        return;
      }
      state.stream = stream;
      const mimeType = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/ogg;codecs=opus']
        .find(type => window.MediaRecorder.isTypeSupported?.(type));
      const recorder = new window.MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      state.recorder = recorder;
      recorder.addEventListener('dataavailable', event => {
        if (current === state && event.data.size) state.chunks.push(event.data);
      });
      recorder.addEventListener('error', () => {
        if (current !== state) return;
        reset();
        report(recordingError());
      });
      recorder.addEventListener('stop', () => {
        clearInterval(state.timer);
        stopTracks(stream);
        if (current !== state) return;
        const type = (recorder.mimeType || state.chunks[0]?.type || '').split(';')[0];
        const extension = formats[type];
        const blob = new Blob(state.chunks, { type });
        state.chunks.length = 0;
        if (!extension || !blob.size || blob.size > maxBytes) {
          reset();
          report(Error(blob.size > maxBytes ? 'Голосовое сообщение должно весить не больше 5 МБ.' : 'Запись не получилась. Попробуй ещё раз.'));
          return;
        }
        state.file = { blob, type, extension };
        state.url = URL.createObjectURL(blob);
        $('voice-preview').src = state.url;
        show('voice-state', false);
        show('voice-stop', false);
        show('voice-preview', true);
        show('voice-send', true);
        $('voice-send').focus();
      });
      recorder.start();
      const started = Date.now();
      $('voice-timer').textContent = '0:00';
      show('compose', false);
      show('voice-compose', true);
      show('voice-state', true);
      show('voice-stop', true);
      show('voice-preview', false);
      show('voice-send', false);
      $('voice-stop').focus();
      state.timer = setInterval(() => {
        const elapsed = Math.floor((Date.now() - started) / 1000);
        const shown = Math.min(elapsed, maxSeconds);
        $('voice-timer').textContent = Math.floor(shown / 60) + ':' + String(shown % 60).padStart(2, '0');
        if (elapsed >= maxSeconds && recorder.state === 'recording') recorder.stop();
      }, 250);
    } catch (error) {
      if (current !== state) return;
      reset();
      report(recordingError(error));
    }
  }

  show('voice-start', supported);
  $('voice-start').onclick = start;
  $('voice-stop').onclick = () => {
    if (current?.recorder?.state === 'recording') current.recorder.stop();
  };
  $('voice-discard').onclick = () => {
    reset();
    $('voice-start').focus();
  };
  $('voice-send').onclick = async () => {
    const state = current;
    if (!state?.file || $('voice-send').disabled) return;
    $('voice-send').disabled = true;
    $('voice-send').setAttribute('aria-busy', 'true');
    $('voice-discard').disabled = true;
    try {
      await send(state.file);
      if (current === state) {
        reset();
        $('message').focus();
      }
    } catch (error) {
      if (current !== state) return;
      $('voice-send').disabled = false;
      $('voice-send').removeAttribute('aria-busy');
      $('voice-discard').disabled = false;
      report(error);
    }
  };
  return { reset };
}
