import { createClient } from '@supabase/supabase-js';
import { createVoiceRecorder } from './voice.js';
import './icons.css';
import './style.css';
import './motion.css';

const $ = id => document.getElementById(id);
const show = (id, value) => { $(id).hidden = !value; };
const status = (message = '') => {
  $('status').textContent = message;
  show('status', Boolean(message));
};
const env = import.meta.env;
const redirect = new URL('./', location.href).href;
const pageSize = 50;
const dayFormat = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long', year: 'numeric' });
const clockFormat = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' });
let client;
let user;
let profile;
let chats = [];
let active;
let channel;
let chatChannel;
let recovery = false;
let sessionVersion = 0;
let registration;
let searchTimer;
let searchEpoch = 0;
let searchRows = null;
let initialHistory = false;
let installPrompt;
let lastSeen = {};
let voiceRecorder;
const drafts = new Map();
const loaded = new Map();
const objects = new Map();
const messageNodes = new Map();
const bucket = () => client.storage.from('messenger-photos');
const voiceBucket = () => client.storage.from('messenger-voice');

function check(result) {
  if (result.error) throw result.error;
  return result.data;
}

function report(error) {
  status(error?.message ?? 'Не удалось выполнить действие.');
}

function action(element, event, callback) {
  element.addEventListener(event, async e => {
    e.preventDefault();
    if (element.dataset.busy) return;
    element.dataset.busy = 'true';
    status();
    const buttons = element.matches('button') ? [element] : [...element.querySelectorAll('button')];
    const previous = buttons.map(button => button.disabled);
    buttons.forEach(button => { button.disabled = true; });
    try { await callback(e); }
    catch (error) { report(error); }
    finally {
      buttons.forEach((button, index) => { button.disabled = previous[index]; });
      delete element.dataset.busy;
      if (element.id === 'compose') updateComposer();
    }
  });
}

function screen(id) {
  for (const name of ['auth', 'profile', 'workspace', 'recovery']) show(name, name === id);
  show('signout', Boolean(user));
}

function peerName(chat) {
  return chat.first_user === user.id ? chat.second_name : chat.first_name;
}

function paintAvatar(element, name) {
  const hue = [...name].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 360, 0);
  element.className = 'avatar';
  element.setAttribute('aria-hidden', 'true');
  element.style.setProperty('--avatar-hue', hue);
  element.textContent = name.slice(0, 2).toUpperCase();
}

function readStore(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
  catch { return fallback; }
}

function writeStore(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

function displayDate(value) {
  const date = new Date(value);
  return date.toDateString() === new Date().toDateString()
    ? 'Сегодня'
    : dayFormat.format(date);
}

function markSeen(chatId, timestamp) {
  if (!user || !chatId || !timestamp || timestamp <= (lastSeen[chatId] ?? '')) return;
  lastSeen[chatId] = timestamp;
  writeStore('messenger:seen:' + user.id, lastSeen);
  renderChats();
}

function renderChats() {
  const list = $('chat-list');
  const focused = document.activeElement?.dataset.chatId;
  const term = $('chat-search').value.trim().toLowerCase().replace(/^@/, '');
  const matching = chats.filter(chat => peerName(chat).includes(term));
  const items = matching.map(chat => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    const avatar = document.createElement('span');
    const content = document.createElement('span');
    const heading = document.createElement('strong');
    const subtitle = document.createElement('small');
    const name = peerName(chat);
    paintAvatar(avatar, name);
    button.type = 'button';
    button.className = 'chat-entry';
    button.dataset.chatId = chat.id;
    button.setAttribute('aria-pressed', String(chat.id === active));
    heading.textContent = name;
    content.className = 'entry-text';
    subtitle.textContent = drafts.get(chat.id)?.trim() ? 'Черновик' : displayDate(chat.updated_at);
    content.append(heading, subtitle);
    button.append(avatar, content);
    if (chat.id !== active && chat.updated_at > (lastSeen[chat.id] ?? '')) {
      const dot = document.createElement('span');
      dot.className = 'activity-dot';
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', 'Новая активность');
      button.append(dot);
    }
    button.onclick = () => openChat(chat).catch(report);
    item.append(button);
    return item;
  });
  if (!matching.length) {
    const item = document.createElement('li');
    item.className = 'muted';
    item.textContent = term ? 'Чаты не найдены' : 'Здесь появятся твои чаты';
    items.push(item);
  }
  list.replaceChildren(...items);
  if (focused) [...list.querySelectorAll('button')].find(button => button.dataset.chatId === focused)?.focus();
}

async function refreshChats() {
  const version = sessionVersion;
  const data = check(await client.from('chats').select('*').order('updated_at', { ascending: false }));
  if (version !== sessionVersion || !profile) return;
  chats = data;
  renderChats();
}

async function activate(session) {
  const incoming = session?.user ?? null;
  if (user?.id !== incoming?.id || !incoming || recovery) {
    closeChat();
    drafts.clear();
    lastSeen = incoming ? readStore('messenger:seen:' + incoming.id, {}) : {};
    $('chat-search').value = '';
    if (channel) {
      void client.removeChannel(channel);
      channel = null;
    }
    profile = null;
    chats = [];
    $('chat-list').replaceChildren();
  }
  const version = ++sessionVersion;
  user = incoming;
  if (!user || recovery) {
    screen(user && recovery ? 'recovery' : 'auth');
    return;
  }
  if (profile) return;
  const result = await client.from('profiles').select('username').eq('id', user.id).maybeSingle();
  if (version !== sessionVersion) return;
  const row = check(result);
  profile = row?.username;
  if (!profile) {
    screen('profile');
    return;
  }
  $('my-name').textContent = '@' + profile;
  screen('workspace');
  if (!channel) {
    channel = client.channel('chat-list-' + user.id).on('postgres_changes',
      { event: '*', schema: 'public', table: 'chats' }, () => refreshChats().catch(report))
      .subscribe(state => { if (state === 'SUBSCRIBED') refreshChats().catch(report); });
  }
  await refreshChats();
}

function clearPhotos() {
  for (const url of objects.values()) URL.revokeObjectURL(url);
  objects.clear();
}

function closeChat() {
  active = undefined;
  voiceRecorder?.reset();
  messageNodes.clear();
  toggleSearch(false);
  toggleEmoji(false);
  if ($('photo-dialog').open) $('photo-dialog').close();
  $('photo-large').removeAttribute('src');
  initialHistory = false;
  if (chatChannel) {
    void client.removeChannel(chatChannel);
    chatChannel = null;
  }
  loaded.clear();
  for (const audio of $('messages').querySelectorAll('audio')) audio.pause();
  clearPhotos();
  $('message').value = '';
  updateComposer();
  $('photo').value = '';
  $('messages').replaceChildren();
  $('workspace').classList.remove('active');
  show('chat', false);
  show('welcome-chat', true);
  show('older', false);
  show('empty-history', false);
  show('jump-latest', false);
}

async function openChat(chat) {
  closeChat();
  const id = chat.id;
  active = id;
  const name = peerName(chat);
  $('peer-name').textContent = name;
  paintAvatar($('peer-avatar'), name);
  $('message').value = drafts.get(chat.id) ?? '';
  updateComposer();
  $('workspace').classList.add('active');
  show('welcome-chat', false);
  show('chat', true);
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    $('chat').animate?.([
      { opacity: .55, transform: 'translateX(7px)' },
      { opacity: 1, transform: 'translateX(0)' },
    ], { duration: 210, easing: 'cubic-bezier(.2,.75,.25,1)' });
  }
  markSeen(chat.id, chat.updated_at);
  renderChats();
  chatChannel = client.channel('chat-' + id + '-' + crypto.randomUUID()).on('postgres_changes', {
    event: 'INSERT', schema: 'public', table: 'messages', filter: 'chat_id=eq.' + id,
  }, payload => {
    if (active !== id || loaded.has(payload.new.id)) return;
    remember(payload.new);
  }).subscribe(state => {
    if (state === 'SUBSCRIBED' && active === id) loadMessages().catch(report);
  });
  await loadMessages();
}

function nearBottom() {
  const history = $('history');
  return history.scrollHeight - history.scrollTop - history.clientHeight < 120;
}

function scrollLatest() {
  $('history').scrollTop = $('history').scrollHeight;
  show('jump-latest', false);
}

function remember(row) {
  const follow = nearBottom() || row.sender === user?.id;
  loaded.set(row.id, row);
  if (document.visibilityState === 'visible' || row.sender === user?.id) markSeen(row.chat_id, row.created_at);
  if (searchRows !== null) {
    scheduleSearch();
    return;
  }
  renderMessages(follow, row.id);
  if (!follow) show('jump-latest', true);
}

const chronological = (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);

async function loadMessages(older = false) {
  const id = active;
  if (!id) return;
  let query = client.from('messages').select('*').eq('chat_id', id)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(pageSize);
  if (older) {
    const first = [...loaded.values()].sort(chronological)[0];
    if (!first) return;
    query = query.or('created_at.lt.' + first.created_at +
      ',and(created_at.eq.' + first.created_at + ',id.lt.' + first.id + ')');
  }
  const list = check(await query);
  if (active !== id) return;
  const history = $('history');
  const previous = history.scrollHeight;
  const follow = !initialHistory || nearBottom();
  for (const row of list) loaded.set(row.id, row);
  if (older || !initialHistory) show('older', list.length === pageSize);
  initialHistory = true;
  if (list.length && document.visibilityState === 'visible') markSeen(id, list[0].created_at);
  if (searchRows !== null) return;
  renderMessages(!older && follow);
  if (older) history.scrollTop += history.scrollHeight - previous;
}

function toggleSearch(enabled) {
  show('message-search-panel', enabled);
  $('find-message').setAttribute('aria-expanded', String(enabled));
  if (enabled) {
    $('message-search').focus();
    return;
  }
  clearTimeout(searchTimer);
  searchEpoch++;
  const wasSearching = searchRows !== null;
  searchRows = null;
  $('message-search').value = '';
  $('search-summary').textContent = '';
  if (active && wasSearching) renderMessages(true);
}

function scheduleSearch() {
  clearTimeout(searchTimer);
  const version = ++searchEpoch;
  const term = $('message-search').value.trim();
  const id = active;
  if (!term || !id) {
    searchRows = null;
    $('search-summary').textContent = '';
    if (id) renderMessages(true);
    return;
  }
  $('search-summary').textContent = 'Поиск…';
  show('jump-latest', false);
  searchTimer = setTimeout(async () => {
    try {
      const pattern = '%' + term.replace(/[\\%_*]/g, character => '\\' + character) + '%';
      const rows = check(await client.from('messages').select('*').eq('chat_id', id)
        .ilike('body', pattern).order('created_at', { ascending: false }).limit(pageSize + 1));
      if (version !== searchEpoch || active !== id) return;
      searchRows = rows.slice(0, pageSize);
      $('search-summary').textContent = rows.length > pageSize ? 'Первые 50 совпадений' : 'Найдено: ' + rows.length;
      renderMessages(false);
      $('history').scrollTop = 0;
    } catch (error) {
      if (version === searchEpoch && active === id) {
        $('search-summary').textContent = 'Поиск не удался';
        report(error);
      }
    }
  }, 250);
}

function toggleEmoji(enabled) {
  show('emoji-menu', enabled);
  $('emoji-toggle').setAttribute('aria-expanded', String(enabled));
}

function updateComposer() {
  const field = $('message');
  $('send').disabled = Boolean($('compose').dataset.busy) || !field.value.trim();
  field.style.height = '';
  if (field.clientHeight && field.scrollHeight > field.clientHeight) {
    field.style.height = Math.min(field.scrollHeight + 2, 112) + 'px';
  }
}

function updateDraft() {
  if (active) {
    const value = $('message').value;
    if (value) drafts.set(active, value);
    else drafts.delete(active);
  }
  updateComposer();
}

function viewPhoto(url) {
  $('photo-large').src = url;
  $('photo-dialog').showModal();
}

function photoElement(path) {
  const container = document.createElement('div');
  const button = document.createElement('button');
  const img = document.createElement('img');
  img.alt = 'Фото в сообщении';
  button.type = 'button';
  button.textContent = 'Загрузка фото…';
  container.append(button);
  const id = active;
  const display = url => {
    img.src = url;
    button.className = 'open-photo';
    button.setAttribute('aria-label', 'Открыть фото');
    button.replaceChildren(img);
    button.disabled = false;
    button.onclick = () => viewPhoto(url);
  };
  if (objects.has(path)) {
    display(objects.get(path));
    return container;
  }
  const download = async () => {
    button.disabled = true;
    try {
      const data = check(await bucket().download(path));
      if (active !== id) return;
      if (!objects.has(path)) objects.set(path, URL.createObjectURL(data));
      display(objects.get(path));
    } catch {
      button.textContent = 'Загрузить фото';
      button.disabled = false;
    }
  };
  button.onclick = download;
  queueMicrotask(download);
  return container;
}

function icon(name) {
  const element = document.createElement('span');
  element.className = 'icon';
  element.dataset.icon = name;
  element.setAttribute('aria-hidden', 'true');
  return element;
}

function voiceElement(path) {
  const container = document.createElement('div');
  container.className = 'voice-bubble';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'quiet';
  button.append(icon('play'), 'Прослушать запись');
  container.append(button);
  button.onclick = async () => {
    button.disabled = true;
    button.replaceChildren(icon('microphone'), 'Загрузка…');
    const id = active;
    try {
      if (!objects.has(path)) {
        const data = check(await voiceBucket().download(path));
        if (active !== id) return;
        if (!container.isConnected) {
          button.disabled = false;
          button.replaceChildren(icon('play'), 'Прослушать запись');
          return;
        }
        const type = data.type.split(';')[0];
        if (!['audio/mp4', 'audio/webm', 'audio/ogg'].includes(type)) {
          throw Error('Не удалось открыть аудиозапись.');
        }
        objects.set(path, URL.createObjectURL(data));
      }
      const audio = document.createElement('audio');
      audio.src = objects.get(path);
      audio.controls = true;
      audio.preload = 'metadata';
      audio.setAttribute('aria-label', 'Голосовое сообщение');
      container.replaceChildren(audio);
      void audio.play().catch(() => {});
    } catch {
      button.disabled = false;
      button.replaceChildren(icon('play'), 'Загрузить запись');
    }
  };
  return container;
}

function makeBubble(row, animate) {
  const item = document.createElement('li');
  item.className = 'bubble' + (row.sender === user.id ? ' mine' : '') + (animate ? ' bubble-fresh' : '');
  if (row.audio_path) item.append(voiceElement(row.audio_path));
  else if (row.photo_path) item.append(photoElement(row.photo_path));
  else {
    const text = document.createElement('p');
    text.textContent = row.body;
    item.append(text);
  }
  const footer = document.createElement('div');
  footer.className = 'bubble-footer';
  if (row.body && navigator.clipboard) {
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'quiet icon-button';
    copy.setAttribute('aria-label', 'Копировать сообщение');
    copy.append(icon('copy'));
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(row.body);
        status('Сообщение скопировано.');
      } catch { status('Не удалось скопировать сообщение.'); }
    };
    footer.append(copy);
  }
  const time = document.createElement('time');
  time.dateTime = row.created_at;
  time.textContent = clockFormat.format(new Date(row.created_at));
  footer.append(time);
  item.append(footer);
  return item;
}

function renderMessages(scroll, newId) {
  const rows = [...(searchRows ?? loaded.values())].sort(chronological);
  const items = [];
  let previousDate = '';
  for (const row of rows) {
    const day = displayDate(row.created_at);
    if (day !== previousDate) {
      const key = 'day:' + day;
      let divider = messageNodes.get(key);
      if (!divider) {
        divider = document.createElement('li');
        divider.className = 'day-label';
        divider.textContent = day;
        messageNodes.set(key, divider);
      }
      items.push(divider);
      previousDate = day;
    }
    let item = messageNodes.get(row.id);
    if (!item) {
      item = makeBubble(row, row.id === newId);
      messageNodes.set(row.id, item);
    }
    items.push(item);
  }
  const list = $('messages');
  const visible = new Set(items);
  for (const old of [...list.children]) {
    if (visible.has(old)) continue;
    const audio = old.querySelector('audio');
    if (audio) audio.pause();
    old.remove();
  }
  for (let i = 0; i < items.length; i++) {
    if (items[i] !== list.children[i]) list.insertBefore(items[i], list.children[i] ?? null);
  }
  $('empty-history').textContent = searchRows !== null ? 'По этому запросу ничего не нашлось' : 'Напиши первое сообщение';
  show('empty-history', !rows.length && initialHistory);
  $('older').classList.toggle('searching', searchRows !== null);
  if (scroll) scrollLatest();
}

async function jpeg(file) {
  if (file.size > 25 * 1024 * 1024) throw Error('Выбери фото размером до 25 МБ.');
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d', { alpha: false });
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve, reject) => canvas.toBlob(
      data => data ? resolve(data) : reject(Error('Не удалось подготовить фото.')), 'image/jpeg', 0.83));
  } finally { URL.revokeObjectURL(url); }
}

async function send(body, file, voice) {
  const chatId = active;
  if (!chatId || !user || (!body && !file && !voice)) return;
  const sender = user.id;
  const id = crypto.randomUUID();
  const mediaPrefix = sender + '/' + chatId + '/' + id;
  const photoPath = file ? mediaPrefix + '.jpg' : null;
  const audioPath = voice ? mediaPrefix + '.' + voice.extension : null;
  if (file) {
    const blob = await jpeg(file);
    if (user?.id !== sender) return;
    check(await bucket().upload(photoPath, blob, { contentType: 'image/jpeg', cacheControl: '0' }));
  }
  if (voice) check(await voiceBucket().upload(audioPath, voice.blob, { contentType: voice.type, cacheControl: '0' }));
  if (user?.id !== sender) return;
  const result = await client.from('messages').insert({
    id, chat_id: chatId, sender, body: body || null, photo_path: photoPath,
    ...(audioPath ? { audio_path: audioPath } : {}),
  }).select().single();
  if (result.error && audioPath) {
    void voiceBucket().remove([audioPath]).catch(() => {});
  }
  const row = check(result);
  if (user?.id === sender) {
    markSeen(chatId, row.created_at);
    if (active === chatId) remember(row);
  }
  if (env.VITE_VAPID_PUBLIC_KEY) {
    void client.functions.invoke('notify', { body: { id } }).then(({ error }) => {
      if (error && active === chatId) status('Сообщение отправлено. Push не удалось доставить.');
    }).catch(() => {
      if (active === chatId) status('Сообщение отправлено. Push не удалось доставить.');
    });
  }
}

function applicationKey(value) {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), character => character.charCodeAt(0));
}

async function enablePush() {
  if (!registration || !env.VITE_VAPID_PUBLIC_KEY || !('PushManager' in window)) {
    throw Error('Push недоступен. На iPhone открой Safari, добавь сайт на экран «Домой» и запусти его оттуда.');
  }
  const currentUser = user.id;
  const reg = await registration;
  let subscription = await reg.pushManager.getSubscription();
  if (!subscription) {
    subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true, applicationServerKey: applicationKey(env.VITE_VAPID_PUBLIC_KEY),
    });
  }
  if (currentUser !== user?.id) return;
  const { endpoint, keys } = subscription.toJSON();
  const own = check(await client.from('push_devices').select('endpoint').eq('endpoint', endpoint).maybeSingle());
  if (!own) {
    const device = { user_id: currentUser, endpoint, p256dh: keys.p256dh, auth: keys.auth };
    const result = await client.from('push_devices').insert(device);
    if (result.error?.code === '23505') {
      await subscription.unsubscribe();
      throw Error('Обнови подписку, нажав «Включить уведомления» ещё раз.');
    }
    check(result);
  }
  status('Уведомления включены.');
}

function wireInterface() {
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    const light = theme === 'light';
    $('theme').setAttribute('aria-label', light ? 'Включить тёмную тему' : 'Включить светлую тему');
    $('theme').setAttribute('aria-pressed', String(light));
    $('theme').querySelector('.icon').dataset.icon = light ? 'moon' : 'sun';
    document.querySelector('meta[name="theme-color"]').content = light ? '#eeeff7' : '#0e1018';
  }

  applyTheme(readStore('messenger:theme', 'dark'));
  $('theme').onclick = () => {
    const theme = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    applyTheme(theme);
    writeStore('messenger:theme', theme);
  };
  $('password-visibility').onclick = () => {
    const input = $('password');
    const shown = input.type === 'password';
    input.type = shown ? 'text' : 'password';
    $('password-visibility').setAttribute('aria-label', shown ? 'Скрыть пароль' : 'Показать пароль');
    $('password-visibility').querySelector('.icon').dataset.icon = shown ? 'eye-slash' : 'eye';
  };
  voiceRecorder = createVoiceRecorder({
    $, show, getChat: () => active, send: voice => send(null, null, voice), report, updateComposer,
  });
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event;
  });
  action($('install'), 'click', async () => {
    if (!installPrompt) {
      $('install-dialog').showModal();
      return;
    }
    const prompt = installPrompt;
    installPrompt = undefined;
    await prompt.prompt();
  });
  $('new-chat').onclick = () => {
    show('find-error', false);
    $('new-chat-dialog').showModal();
    $('peer').focus();
  };
  $('chat-search').oninput = renderChats;
  $('find-message').onclick = () => toggleSearch($('message-search-panel').hidden);
  $('message-search').oninput = scheduleSearch;
  $('message-search').onkeydown = event => {
    if (event.key === 'Escape') {
      toggleSearch(false);
      $('find-message').focus();
    }
  };
  $('message').oninput = updateDraft;
  $('message').onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229 &&
        matchMedia('(pointer: fine)').matches) {
      event.preventDefault();
      if (!$('send').disabled) $('compose').requestSubmit();
    }
  };
  $('jump-latest').onclick = scrollLatest;
  $('history').addEventListener('scroll', () => {
    if (nearBottom()) show('jump-latest', false);
  }, { passive: true });
  $('emoji-toggle').onclick = () => toggleEmoji($('emoji-menu').hidden);
  for (const emoji of ['😀', '🙂', '😂', '😊', '😍', '❤️', '👍', '🙌', '🔥', '🎉', '😮', '🙏']) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'quiet';
    button.textContent = emoji;
    button.onclick = () => {
      const field = $('message');
      const start = field.selectionStart;
      const end = field.selectionEnd;
      if (field.value.length - (end - start) + emoji.length <= field.maxLength) {
        field.setRangeText(emoji, start, end, 'end');
        updateDraft();
      }
      toggleEmoji(false);
      field.focus();
    };
    $('emoji-menu').append(button);
  }
  $('photo-dialog').addEventListener('close', () => $('photo-large').removeAttribute('src'));
  for (const id of ['new-chat-dialog', 'photo-dialog', 'install-dialog']) {
    $(id).onclick = event => { if (event.target === $(id)) $(id).close(); };
  }
}

async function boot() {
  wireInterface();
  if (!env.VITE_SUPABASE_URL || !env.VITE_SUPABASE_PUBLISHABLE_KEY) {
    status('Сервер пока не подключён. Добавь данные проекта Supabase и собери сайт заново.');
    return;
  }
  client = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_PUBLISHABLE_KEY);
  if ('serviceWorker' in navigator) {
    registration = navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready);
    void registration.catch(() => {});
  }

  const githubEnabled = env.VITE_GITHUB_LOGIN === 'true';
  show('github-login', githubEnabled);
  action($('github-login'), 'click', async () => {
    check(await client.auth.signInWithOAuth({ provider: 'github', options: { redirectTo: redirect } }));
  });
  action($('auth-form'), 'submit', async e => {
    const email = $('email').value.trim();
    const password = $('password').value;
    if (e.submitter?.id === 'reset') {
      check(await client.auth.resetPasswordForEmail(email, { redirectTo: redirect }));
      status('Проверь почту.');
    } else if (e.submitter?.id === 'signup') {
      if (password.length < 12) throw Error('Используй пароль длиной от 12 символов.');
      check(await client.auth.signUp({ email, password, options: { emailRedirectTo: redirect } }));
      $('password').value = '';
      status('Подтверди адрес по ссылке из письма.');
    } else {
      check(await client.auth.signInWithPassword({ email, password }));
      $('password').value = '';
    }
  });
  action($('recovery-form'), 'submit', async () => {
    check(await client.auth.updateUser({ password: $('new-password').value }));
    $('new-password').value = '';
    recovery = false;
    await activate(check(await client.auth.getSession()).session);
  });
  action($('profile-form'), 'submit', async () => {
    check(await client.rpc('claim_username', { chosen: $('username').value.trim().toLowerCase() }));
    await activate(check(await client.auth.getSession()).session);
  });
  action($('find-form'), 'submit', async () => {
    show('find-error', false);
    try {
      const name = $('peer').value.trim().toLowerCase().replace(/^@/, '');
      if (!/^[a-z0-9_]{3,24}$/.test(name)) throw Error('Проверь имя собеседника.');
      const id = check(await client.rpc('open_chat', { chosen: name }));
      await refreshChats();
      const chat = chats.find(row => row.id === id);
      if (!chat) throw Error('Чат пока недоступен. Попробуй ещё раз.');
      $('peer').value = '';
      $('new-chat-dialog').close();
      await openChat(chat);
    } catch (error) {
      if (!$('new-chat-dialog').open) throw error;
      $('find-error').textContent = error.message || 'Не удалось открыть чат.';
      show('find-error', true);
    }
  });
  action($('compose'), 'submit', async () => {
    const field = $('message');
    const original = field.value;
    const chatId = active;
    const sender = user?.id;
    if ($('photo').dataset.busy || !original.trim()) return;
    await send(original.trim(), null);
    if (user?.id !== sender) return;
    if (drafts.get(chatId) === original) {
      drafts.delete(chatId);
      renderChats();
    }
    if (active === chatId && field.value === original) field.value = '';
    updateComposer();
  });
  action($('photo'), 'change', async () => {
    const file = $('photo').files[0];
    try { if (file) await send(null, file); }
    finally { $('photo').value = ''; }
  });
  action($('older'), 'click', () => loadMessages(true));
  action($('push'), 'click', enablePush);
  action($('signout'), 'click', async () => {
    const reg = await registration?.catch(() => null);
    const subscription = await reg?.pushManager?.getSubscription();
    if (subscription) {
      const result = await client.from('push_devices').delete().eq('endpoint', subscription.endpoint);
      if (result.error && !await subscription.unsubscribe()) throw result.error;
    }
    check(await client.auth.signOut({ scope: 'local' }));
    recovery = false;
    await activate(null);
  });
  $('back').onclick = () => { closeChat(); renderChats(); $('chat-search').focus(); };
  client.auth.onAuthStateChange((event, session) => {
    if (event === 'PASSWORD_RECOVERY') recovery = true;
    if (event === 'TOKEN_REFRESHED' && profile && user?.id === session?.user?.id) return;
    setTimeout(() => activate(session).catch(report), 0);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && profile) {
      refreshChats().catch(report);
      loadMessages().catch(report);
    }
  });
}

boot().catch(report);
