import { createClient } from '@supabase/supabase-js';
import './style.css';

const $ = id => document.getElementById(id);
const show = (id, value) => { $(id).hidden = !value; };
const status = (message = '') => {
  $('status').textContent = message;
  show('status', Boolean(message));
};
const env = import.meta.env;
const redirect = new URL('./', location.href).href;
const pageSize = 50;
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
const loaded = new Map();
const objects = new Map();
const bucket = () => client.storage.from('messenger-photos');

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
    buttons.forEach(button => { button.disabled = true; });
    try { await callback(e); }
    catch (error) { report(error); }
    finally {
      buttons.forEach(button => { button.disabled = false; });
      delete element.dataset.busy;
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

function renderChats() {
  $('chat-list').replaceChildren();
  if (!chats.length) {
    const item = document.createElement('li');
    item.textContent = 'Чатов пока нет';
    $('chat-list').append(item);
  }
  for (const chat of chats) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = peerName(chat);
    button.setAttribute('aria-pressed', String(chat.id === active));
    button.onclick = () => openChat(chat).catch(report);
    item.append(button);
    $('chat-list').append(item);
  }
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
  if (chatChannel) {
    void client.removeChannel(chatChannel);
    chatChannel = null;
  }
  loaded.clear();
  clearPhotos();
  $('message').value = '';
  $('photo').value = '';
  $('messages').replaceChildren();
  $('workspace').classList.remove('active');
  show('chat', false);
  show('older', false);
}

async function openChat(chat) {
  closeChat();
  const id = chat.id;
  active = id;
  $('peer-name').textContent = peerName(chat);
  $('workspace').classList.add('active');
  show('chat', true);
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

function remember(row) {
  loaded.set(row.id, row);
  renderMessages(true);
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
  const atBottom = previous - history.scrollTop - history.clientHeight < 120;
  const hadPrevious = loaded.size > 0;
  for (const row of list) loaded.set(row.id, row);
  if (older || !hadPrevious) show('older', list.length === pageSize);
  renderMessages(!older && (!hadPrevious || atBottom));
  if (older) history.scrollTop += history.scrollHeight - previous;
}

function photoElement(path) {
  const img = document.createElement('img');
  img.alt = 'Фото в сообщении';
  if (objects.has(path)) {
    img.src = objects.get(path);
    return img;
  }
  const container = document.createElement('div');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = 'Загрузка фото…';
  container.append(retry);
  const id = active;
  const download = async () => {
    retry.disabled = true;
    try {
      const data = check(await bucket().download(path));
      if (active !== id || !container.isConnected) return;
      if (!objects.has(path)) objects.set(path, URL.createObjectURL(data));
      img.src = objects.get(path);
      container.replaceChildren(img);
    } catch {
      retry.textContent = 'Загрузить фото';
      retry.disabled = false;
    }
  };
  retry.onclick = download;
  queueMicrotask(download);
  return container;
}

function renderMessages(scroll) {
  const items = [...loaded.values()].sort(chronological).map(row => {
    const item = document.createElement('li');
    item.className = 'bubble' + (row.sender === user.id ? ' mine' : '');
    if (row.photo_path) item.append(photoElement(row.photo_path));
    else {
      const text = document.createElement('p');
      text.textContent = row.body;
      item.append(text);
    }
    const time = document.createElement('time');
    time.dateTime = row.created_at;
    time.textContent = new Date(row.created_at).toLocaleString('ru', {
      day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    });
    item.append(time);
    return item;
  });
  $('messages').replaceChildren(...items);
  if (scroll) $('history').scrollTop = $('history').scrollHeight;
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

async function send(body, file) {
  const chatId = active;
  if (!chatId || !user || (!body && !file)) return;
  const sender = user.id;
  const id = crypto.randomUUID();
  const photoPath = file ? sender + '/' + chatId + '/' + id + '.jpg' : null;
  if (file) {
    const blob = await jpeg(file);
    if (user?.id !== sender) return;
    check(await bucket().upload(photoPath, blob, { contentType: 'image/jpeg', cacheControl: '0' }));
  }
  if (user?.id !== sender) return;
  const row = check(await client.from('messages').insert({
    id, chat_id: chatId, sender, body: body || null, photo_path: photoPath,
  }).select().single());
  if (active === chatId) remember(row);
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

async function boot() {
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
    const name = $('peer').value.trim().toLowerCase();
    if (!/^[a-z0-9_]{3,24}$/.test(name)) throw Error('Проверь имя собеседника.');
    const id = check(await client.rpc('open_chat', { chosen: name }));
    await refreshChats();
    const chat = chats.find(row => row.id === id);
    if (chat) {
      $('peer').value = '';
      await openChat(chat);
    }
  });
  action($('compose'), 'submit', async () => {
    const field = $('message');
    const original = field.value;
    if ($('photo').dataset.busy) return;
    await send(original.trim(), null);
    if (field.value === original) field.value = '';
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
  $('back').onclick = () => { closeChat(); renderChats(); };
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
