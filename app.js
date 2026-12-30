/* =========================================================================
   ونسة — app.js
   واجهة التطبيق: تسجيل، بحث، شات فردي، رومات، ومكالمات صوتية.
   كل التخزين والتواصل بيمر من backend.js (طبقة واحدة صغيرة، سهلة الاستبدال
   بسيرفر حقيقي بعدين).
   ========================================================================= */

import { PeerBackend, usernamePeerId, roomPeerId, sha256Hex, normalizePhone, isValidPhone } from './backend.js';
import { VoiceKit } from './voice-kit.js';
import { ICE_SERVERS, NETWORK_HINT } from './ice.js';

/* ----------------------------------------------------------- helpers */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nowTime = (ts) => new Date(ts).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
const COLORS = ['#00c896', '#4f9cf9', '#b06ef5', '#f5a524', '#ff6b81', '#22c1c3', '#f472b6', '#a3e635', '#fb923c', '#38bdf8'];
const hashInt = (s) => { let h = 0; for (let i = 0; i < String(s).length; i++) h = (h * 31 + String(s).charCodeAt(i)) >>> 0; return h; };
const colorFor = (u) => COLORS[hashInt(u) % COLORS.length];
const initials = (name) => {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  return (parts[0] ? parts[0][0] : '?') + (parts[1] ? parts[1][0] : '');
};

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* full */ } },
};

/* ----------------------------------------------------------- state */
const S = {
  me: null,
  accounts: [],
  chats: {},
  rooms: {},
  contacts: {},
  backend: null,
  vk: null,
  active: null,
  call: null,
  speaking: new Set(),
  pidToUser: {},
  greeted: {},
  myPid: null,
  micOn: false,
  installEvent: null,
};

/* ----------------------------------------------------------- ui utils */
function toast(text, ms = 2600) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms);
}

function show(id) {
  $$('.screen').forEach((s) => s.classList.toggle('on', s.id === id));
}

function goBack() {
  if (S.call) return endCall();
  S.active = null;
  show('screen-main');
}

function avatarHTML(profile, cls = 'md') {
  const name = (profile && (profile.name || profile.u)) || '?';
  const color = (profile && profile.color) || colorFor((profile && profile.u) || name);
  return `<div class="avatar ${cls}" style="background:${esc(color)}">${esc(initials(name))}</div>`;
}

function paintAvatar(el, profile) {
  const name = (profile && (profile.name || profile.u)) || '?';
  el.textContent = initials(name);
  el.style.background = (profile && profile.color) || colorFor((profile && profile.u) || name);
}

/* ----------------------------------------------------------- auth */
function accountFor(username) {
  return S.accounts.find((a) => a.u === String(username).toLowerCase().trim());
}

async function hashPass(username, password) {
  return sha256Hex('wansa|' + String(username).toLowerCase().trim() + '|' + password);
}

function switchAuthTab(which) {
  $$('[data-authtab]').forEach((b) => b.classList.toggle('on', b.dataset.authtab === which));
  $('#form-login').hidden = which !== 'login';
  $('#form-signup').hidden = which !== 'signup';
}

function formError(id, msg) {
  const el = $(id);
  el.textContent = msg || '';
  el.hidden = !msg;
}

async function doSignup(ev) {
  ev.preventDefault();
  const name = $('#su-name').value.trim();
  const rawUser = $('#su-user').value.trim().toLowerCase();
  const phone = normalizePhone($('#su-phone').value);
  const pass = $('#su-pass').value;

  if (name.length < 2) return formError('#su-err', 'اكتب اسمك');
  if (!/^[a-z0-9_]{3,20}$/.test(rawUser)) return formError('#su-err', 'اسم المستخدم 3 حروف على الأقل، حروف انجليزي صغيرة أو أرقام أو _');
  if (!isValidPhone(phone)) return formError('#su-err', 'رقم الموبايل مش مظبوط');
  if (pass.length < 6) return formError('#su-err', 'كلمة السر 6 حروف على الأقل');
  formError('#su-err', '');

  const hash = await hashPass(rawUser, pass);
  const existing = accountFor(rawUser);
  const account = { u: rawUser, name, phone, color: colorFor(rawUser), hash, ts: Date.now(), phoneSearch: true };

  if (existing && existing.hash !== hash) {
    return formError('#su-err', 'اسم المستخدم ده محفوظ على الجهاز بكلمة سر تانية. جرّب اسم تاني أو ادخل بكلمة السر القديمة.');
  }
  if (existing) {
    // same credentials: refresh the details and log in
    Object.assign(existing, account);
  } else {
    S.accounts = S.accounts.filter((a) => a.u !== rawUser).concat(account);
  }
  store.set('wansa.accounts', S.accounts);
  enterApp(account);
}

async function doLogin(ev) {
  ev.preventDefault();
  const rawUser = $('#li-user').value.trim().toLowerCase();
  const pass = $('#li-pass').value;
  const acc = accountFor(rawUser);
  if (!acc) return formError('#li-err', 'مفيش حساب بالاسم ده على الجهاز. اعمل حساب جديد.');
  const hash = await hashPass(rawUser, pass);
  if (hash !== acc.hash) return formError('#li-err', 'كلمة السر غلط');
  formError('#li-err', '');
  enterApp(acc);
}

const SESSION_KEY = 'wansa.session';

function saveSession(account) {
  const token = uid() + uid();
  store.set(SESSION_KEY, { u: account.u, token, ts: Date.now() });
  try { sessionStorage.setItem('wansa.me', account.u); } catch (e) { /* ignore */ }
}

function readSession() {
  let tab = null;
  try { tab = sessionStorage.getItem('wansa.me'); } catch (e) { tab = null; }
  if (tab && accountFor(tab)) return accountFor(tab);
  const saved = store.get(SESSION_KEY, null);
  if (saved && saved.u && accountFor(saved.u)) return accountFor(saved.u);
  return null;
}

function clearSession() {
  try { sessionStorage.removeItem('wansa.me'); } catch (e) { /* ignore */ }
  try { localStorage.removeItem(SESSION_KEY); } catch (e) { /* ignore */ }
}

function logout() {
  try { S.backend && S.backend.disconnect(); } catch (e) { /* ignore */ }
  try { S.vk && S.vk.disable(); } catch (e) { /* ignore */ }
  clearSession();
  S.me = null;
  S.backend = null;
  S.vk = null;
  show('screen-auth');
}

/* ----------------------------------------------------------- app entry */
async function enterApp(account) {
  S.me = {
    u: account.u,
    name: account.name,
    phone: account.phone,
    color: account.color || colorFor(account.u),
    phoneSearch: account.phoneSearch !== false,
  };
  saveSession(account);
  S.accounts = store.get('wansa.accounts', []);
  S.chats = store.get('wansa.chats', {});
  S.rooms = store.get('wansa.rooms', {});
  S.contacts = store.get('wansa.contacts', {});

  paintAvatar($('#btn-me'), S.me);
  paintAvatar($('#me-avatar'), S.me);
  $('#me-name').textContent = S.me.name;
  $('#me-user').textContent = '@' + S.me.u;
  $('#me-phone').textContent = S.me.phone;

  show('screen-main');
  setTab('chats');
  renderChats();
  renderRooms();

  S.myPid = await usernamePeerId(S.me.u);
  S.pidToUser[S.myPid] = S.me.u;
  renderPhoneSearch();
  startBackend();
  maybeJoinFromHash();
}

function startBackend() {
  if (S.backend) return;
  S.backend = new PeerBackend({
    profile: S.me,
    onData: onNetData,
    onStatus: onNetStatus,
  });
  S.backend.phoneSearchEnabled = S.me.phoneSearch !== false;
  S.backend.start();
}

const STATUS_TEXT = {
  online: 'متصل',
  connecting: 'بيوصل…',
  reconnecting: 'بيعيد الاتصال…',
  offline: 'مش متصل',
  unavailable: 'مفيش نت',
  taken: 'الحساب مفتوح في جهاز تاني',
  error: 'مشكلة في الاتصال',
};

function onNetStatus(status, info) {
  const dot = $('#net-status');
  const txt = $('#profile-status');
  const online = status === 'online';
  S.netOnline = online;
  if (online) clearTimeout(onNetStatus._t);
  dot.className = 'net-dot' + (online ? ' online' : status === 'taken' || status === 'error' ? ' bad' : ' off');
  if (txt) txt.textContent = STATUS_TEXT[status] || status;
  if (status === 'taken') toast('الحساب ده مفتوح في جهاز تاني. اقفل التطبيق هناك وافتحه هنا.');
  if (status === 'unavailable') toast('مفيش اتصال بالإنترنت — التطبيق مش هيقدر يبعت دلوقتي');
  if (status === 'reconnecting') {
    clearTimeout(onNetStatus._t);
    onNetStatus._t = setTimeout(() => {
      if (!S.netOnline) toast(NETWORK_HINT);
    }, 12000);
  }
  if (status === 'online') {
    retryPending();
    reopenMyRoomHubs();
  }
}

/* ----------------------------------------------------------- networking events */
async function onNetData(fromPid, data) {
  if (!data || typeof data !== 'object') return;
  const k = data.k;

  if (k === 'hello' && data.profile) {
    const p = data.profile;
    S.pidToUser[fromPid] = p.u;
    if (!S.greeted[fromPid]) {
      S.greeted[fromPid] = true;
      S.backend.sendRaw(fromPid, { k: 'hello', profile: S.me });
    }
    rememberProfile(p);
    if (S.active && S.active.type === 'chat' && S.active.id === p.u) {
      $('#chat-sub').textContent = 'متصل دلوقتي';
      $('#chat-sub').classList.add('online');
    }
    if (S.active && S.active.type === 'room') {
      if (S.micOn) ensureVoiceCall(fromPid);
      renderRoomMembers();
    }
    return;
  }

  if (k === 'm') {
    const from = data.from || S.pidToUser[fromPid];
    if (!from) return;
    receiveMessage(from, data);
    S.backend.sendRaw(fromPid, { k: 'a', ids: [data.id] });
    if (S.active && S.active.type === 'chat' && S.active.id === from) {
      S.backend.sendRaw(fromPid, { k: 'r', ids: [data.id] });
      const chat = ensureChat(from);
      chat.unread = 0;
      saveChats();
      renderChats();
    }
    return;
  }

  if (k === 'a' || k === 'r') {
    const peer = S.pidToUser[fromPid];
    if (!peer) return;
    const chat = ensureChat(peer);
    let changed = false;
    for (const id of data.ids || []) {
      const m = chat.msgs.find((x) => x.id === id);
      if (!m) continue;
      if (k === 'a' && m.state === 'sent') { m.state = 'delivered'; changed = true; }
      if (k === 'r' && m.state !== 'read') { m.state = 'read'; changed = true; }
      updateBubble(m);
    }
    if (changed) saveChats();
    return;
  }

  if (k === 'callreq') {
    onIncomingCall(data);
    return;
  }
  if (k === 'callacc') {
    if (S.call && S.call.dir === 'out') setCallLive();
    return;
  }
  if (k === 'calldecline' || k === 'callend') {
    if (S.call) {
      S.call.state = k === 'calldecline' ? 'declined' : 'ended';
      renderCall();
      setTimeout(() => { if (S.call && S.call.state !== 'live') closeCall(); }, 900);
    }
    return;
  }

  if (k === 'rjoin') { hostAcceptJoin(fromPid, data); return; }
  if (k === 'roster') { applyRoster(data); return; }
  if (k === 'rerr') { toast('الروم مش موجود — اتأكد من الكود'); return; }
  if (k === 'rm') {
    receiveRoomMessage(data);
    if (S.micOn) ensureVoiceCall(fromPid);
    return;
  }
  if (k === 'rleave') {
    const room = S.rooms[data.code];
    if (room) { room.members = room.members.filter((m) => m.u !== data.u); saveRooms(); renderRoomMembers(); }
    return;
  }

  // voice-kit بيبعت رسايل الإشارة بالمفتاح t (مش k)، فبنقبل الاتنين
  const kind = typeof data.k === 'string' ? data.k : (typeof data.t === 'string' ? data.t : '');
  if (kind.indexOf('voice-') === 0) {
    ensureVoice().handle(fromPid, data);
  }
}

function rememberProfile(p) {
  if (!p || !p.u) return;
  const clean = { u: p.u, name: p.name || p.u, color: p.color || colorFor(p.u) };
  S.contacts[clean.u] = clean;
  const chat = S.chats[clean.u];
  if (chat) { chat.profile = clean; saveChats(); }
  store.set('wansa.contacts', S.contacts);
}

async function reopenMyRoomHubs() {
  if (!S.backend || !S.me) return;
  for (const room of Object.values(S.rooms)) {
    if (room.host !== S.me.u) continue;
    const pid = await roomPeerId(room.code);
    S.backend.openRoomHub(pid);
  }
}

function retryPending() {
  for (const [username, chat] of Object.entries(S.chats)) {
    const pending = chat.msgs.filter((m) => m.state === 'pending' || m.state === 'failed');
    if (!pending.length) continue;
    for (const m of pending) {
      S.backend.send(username, { k: 'm', id: m.id, from: S.me.u, text: m.text, ts: m.ts }).then((ok) => {
        m.state = ok ? 'sent' : 'failed';
        updateBubble(m);
        saveChats();
      });
    }
  }
}

function sendTo(username, obj) {
  usernamePeerId(username).then((pid) => { S.pidToUser[pid] = username; }).catch(() => {});
  return S.backend ? S.backend.send(username, obj) : Promise.resolve(false);
}

/* ----------------------------------------------------------- chats */
function ensureChat(username) {
  if (!S.chats[username]) {
    S.chats[username] = {
      profile: S.contacts[username] || { u: username, name: username, color: colorFor(username) },
      msgs: [],
      unread: 0,
    };
  }
  return S.chats[username];
}

function saveChats() { store.set('wansa.chats', S.chats); }
function saveRooms() { store.set('wansa.rooms', S.rooms); }

function lastMsg(chat) { return chat.msgs.length ? chat.msgs[chat.msgs.length - 1] : null; }

function renderChats() {
  const list = $('#chats-list');
  const items = Object.entries(S.chats)
    .filter(([, c]) => c.msgs.length)
    .sort((a, b) => (lastMsg(b[1]).ts || 0) - (lastMsg(a[1]).ts || 0));

  $('#chats-empty').hidden = items.length > 0;
  list.innerHTML = items.map(([u, c]) => {
    const m = lastMsg(c);
    const preview = m.from === S.me.u ? 'أنت: ' + m.text : m.text;
    return `<button class="row" data-open-chat="${esc(u)}">
      ${avatarHTML(c.profile, 'md')}
      <div class="row-main">
        <div class="row-top">
          <div class="row-name">${esc(c.profile.name || u)}</div>
          <div class="row-time">${esc(nowTime(m.ts))}</div>
        </div>
        <div class="row-sub ${c.unread ? 'unread' : ''}">${esc(preview.slice(0, 60))}</div>
      </div>
      ${c.unread ? `<i class="badge">${c.unread}</i>` : ''}
    </button>`;
  }).join('');

  const total = Object.values(S.chats).reduce((n, c) => n + (c.unread || 0), 0);
  const badge = $('#badge-chats');
  badge.hidden = !total;
  badge.textContent = total > 99 ? '99+' : total;
}

function openChat(username) {
  const chat = ensureChat(username);
  chat.unread = 0;
  saveChats();
  renderChats();
  S.active = { type: 'chat', id: username };

  paintAvatar($('#chat-avatar'), chat.profile);
  $('#chat-name').textContent = chat.profile.name || username;
  $('#chat-sub').textContent = '@' + username;
  $('#chat-sub').classList.remove('online');

  const body = $('#chat-body');
  body.innerHTML = chat.msgs.length ? '' : '<div class="chat-empty">قول أهلا 👋</div>';
  for (const m of chat.msgs) body.appendChild(bubbleEl(m));

  show('screen-chat');
  requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });

  // tell the peer we've seen their messages
  const readIds = chat.msgs.filter((m) => m.from !== S.me.u).map((m) => m.id);
  if (readIds.length) S.backend && sendTo(username, { k: 'r', ids: readIds });
  // try to refresh their presence
  S.backend && sendTo(username, { k: 'hello', profile: S.me });
}

function bubbleEl(m) {
  const out = m.from === S.me.u;
  const el = document.createElement('div');
  el.className = 'msg ' + (out ? 'out' : 'in');
  el.dataset.id = m.id;
  el.innerHTML = `<div class="bubble">${esc(m.text)}</div>
    <div class="msg-meta"><span>${esc(nowTime(m.ts))}</span>${out ? `<span class="tick">${tickFor(m.state)}</span>` : ''}</div>`;
  return el;
}

function tickFor(state) {
  if (state === 'read') return '✓✓';
  if (state === 'delivered') return '✓✓';
  if (state === 'sent') return '✓';
  if (state === 'failed') return '⚠';
  return '🕘';
}

function updateBubble(m) {
  const el = $(`.msg[data-id="${m.id}"]`);
  if (!el) return;
  const tick = $('.tick', el);
  if (tick) {
    tick.textContent = tickFor(m.state);
    tick.classList.toggle('read', m.state === 'read');
  }
}

function appendBubble(m) {
  const body = $('#chat-body');
  const empty = $('.chat-empty', body);
  if (empty) empty.remove();
  body.appendChild(bubbleEl(m));
  body.scrollTop = body.scrollHeight;
}

async function sendMessage(text) {
  const to = S.active && S.active.id;
  if (!to || !text.trim()) return;
  const chat = ensureChat(to);
  const m = { id: uid(), from: S.me.u, to, text: text.trim(), ts: Date.now(), state: 'pending' };
  chat.msgs.push(m);
  saveChats();
  appendBubble(m);
  renderChats();
  if (!S.backend) { m.state = 'failed'; updateBubble(m); return; }
  const ok = await sendTo(to, { k: 'm', id: m.id, from: S.me.u, text: m.text, ts: m.ts });
  m.state = ok ? 'sent' : 'failed';
  updateBubble(m);
  saveChats();
  if (!ok) toast(NETWORK_HINT + ' — الرسالة محفوظة وهتتبعت أول ما يفتح');
}

function receiveMessage(from, data) {
  const chat = ensureChat(from);
  if (!chat.msgs.some((m) => m.id === data.id)) {
    chat.msgs.push({ id: data.id, from, to: S.me.u, text: data.text, ts: data.ts || Date.now(), state: 'read' });
  }
  const isOpen = S.active && S.active.type === 'chat' && S.active.id === from;
  if (isOpen) {
    appendBubble(chat.msgs[chat.msgs.length - 1]);
  } else {
    chat.unread = (chat.unread || 0) + 1;
  }
  saveChats();
  renderChats();
}

/* ----------------------------------------------------------- search */
let searchTimer = 0;
async function runSearch(q) {
  const query = q.trim();
  const results = $('#search-results');
  const empty = $('#search-empty');
  if (query.length < 2) {
    results.innerHTML = '';
    empty.hidden = false;
    return;
  }
  empty.hidden = true;

  const local = Object.values(S.contacts).filter((p) =>
    p.name.includes(query) || p.u.includes(query.toLowerCase())
  );
  results.innerHTML = local.map(foundRow).join('');
  results.insertAdjacentHTML('beforeend', `<div class="row-static" id="search-status"><span>بيدوّر على «${esc(query)}»…</span></div>`);

  if (!S.backend) return;
  const res = await S.backend.findUser(query);
  const statusEl = $('#search-status');
  if (res.status === 'found') {
    rememberProfile(res.profile);
    if (statusEl) statusEl.remove();
    if (!local.some((p) => p.u === res.profile.u)) {
      results.insertAdjacentHTML('afterbegin', foundRow(res.profile));
    }
  } else {
    if (statusEl) {
      statusEl.innerHTML = `<span>${digitsOnly(query).length >= 8 ? 'مفيش حد بالرقم ده متصل دلوقتي' : 'مفيش حد بالاسم ده متصل دلوقتي'} — ${NETWORK_HINT}</span>`;
    }
  }
}

const digitsOnly = (s) => String(s).replace(/\D/g, '');

function foundRow(p) {
  return `<div class="row" data-found="${esc(p.u)}">
    ${avatarHTML(p, 'md')}
    <div class="row-main">
      <div class="row-name">${esc(p.name)}</div>
      <div class="row-sub">@${esc(p.u)} · متصل دلوقتي</div>
    </div>
    <button class="btn tiny" data-open-chat="${esc(p.u)}">شات</button>
  </div>`;
}

/* ----------------------------------------------------------- rooms */
function roomCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 4; i++) out += abc[Math.floor(Math.random() * abc.length)];
  return out;
}

async function createRoom(name) {
  if (!S.backend) return toast('مفيش اتصال دلوقتي — جرّب تاني بعد شوية');
  for (let attempt = 0; attempt < 4; attempt++) {
    const code = roomCode();
    const pid = await roomPeerId(code);
    const hub = S.backend.openRoomHub(pid);
    if (!hub) break;
    const free = await new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      hub.on('open', () => finish(true));
      hub.on('error', (err) => { if (err && err.type === 'unavailable-id') finish(false); });
      setTimeout(() => finish(true), 6000);
    });
    if (!free) { S.backend.closeRoomHub(pid); continue; }

    const room = {
      code,
      name,
      host: S.me.u,
      members: [{ u: S.me.u, name: S.me.name, color: S.me.color }],
      msgs: [],
      joined: true,
    };
    S.rooms[code] = room;
    saveRooms();
    renderRooms();
    openRoom(code);
    toast('الروم اتعمل — ابعت الكود ' + code + ' أو اللينك لأصحابك');
    return;
  }
  toast('مش قادر أعمل روم دلوقتي — جرّب تاني');
}

function parseRoomInput(input) {
  const raw = String(input || '').trim();
  if (!raw) return null;
  const link = raw.match(/#\/r\/([a-z0-9_]+)\/([A-Za-z0-9]{4,8})/i);
  if (link) return { host: link[1].toLowerCase(), code: link[2].toUpperCase() };
  const pair = raw.match(/^@?([a-z0-9_]+)[\s\/-]([A-Za-z0-9]{4,8})$/i);
  if (pair) return { host: pair[1].toLowerCase(), code: pair[2].toUpperCase() };
  const bare = raw.replace(/[^A-Za-z0-9]/g, '');
  if (/^[A-Za-z0-9]{4,8}$/.test(bare)) return { host: null, code: bare.toUpperCase() };
  return null;
}

function roomLink(room) {
  const base = location.origin + location.pathname;
  return `${base}#/r/${room.host}/${room.code}`;
}

function renderRooms() {
  const list = $('#rooms-list');
  const items = Object.values(S.rooms).sort((a, b) => (b.msgs.length ? b.msgs[b.msgs.length - 1].ts : 0) - (a.msgs.length ? a.msgs[a.msgs.length - 1].ts : 0));
  $('#rooms-empty').hidden = items.length > 0;
  list.innerHTML = items.map((r) => {
    const last = r.msgs[r.msgs.length - 1];
    return `<button class="row" data-open-room="${esc(r.code)}">
      <div class="avatar md" style="background:${esc(colorFor(r.code))}">${esc(r.name.slice(0, 1))}</div>
      <div class="row-main">
        <div class="row-top">
          <div class="row-name">${esc(r.name)}</div>
          <div class="row-time">${esc(last ? nowTime(last.ts) : '')}</div>
        </div>
        <div class="row-sub">${r.members.length} أعضاء · كود ${esc(r.code)}</div>
      </div>
    </button>`;
  }).join('');

  const joinRow = `<div class="search-box" style="margin-top:10px">
      <input id="quick-join" type="text" placeholder="عندك كود روم؟ اكتبه هنا" maxlength="24" autocapitalize="characters">
      <button class="btn tiny" id="quick-join-btn">دخول</button>
    </div>`;
  if (!$('#quick-join')) list.insertAdjacentHTML('afterend', joinRow);
}

function openRoom(code) {
  const room = S.rooms[code];
  if (!room) return;
  S.active = { type: 'room', id: code };
  $('#room-name').textContent = room.name;
  $('#room-sub').textContent = `كود ${room.code} · ${room.members.length} أعضاء`;
  const body = $('#room-body');
  body.innerHTML = '';
  for (const m of room.msgs) body.appendChild(roomBubbleEl(m));
  renderRoomMembers();
  show('screen-room');
  requestAnimationFrame(() => { body.scrollTop = body.scrollHeight; });

  // greet every known member so presence and voice can start
  for (const mem of room.members) {
    if (mem.u === S.me.u) continue;
    S.backend && sendTo(mem.u, { k: 'hello', profile: S.me });
    S.backend && sendTo(mem.u, { k: 'rjoin', code, profile: S.me, name: room.name });
  }
  if (S.micOn) room.members.forEach((m) => { if (m.u !== S.me.u) callMember(m.u); });
}

function renderRoomMembers() {
  const room = S.active && S.rooms[S.active.id];
  const strip = $('#room-members');
  if (!room) { strip.innerHTML = ''; return; }
  strip.innerHTML = room.members.map((m) => {
    const speaking = S.speaking.has(m.u);
    const isMe = m.u === S.me.u;
    return `<div class="member ${speaking ? 'speaking' : ''}" data-member="${esc(m.u)}">
      <div class="wave"></div>
      ${avatarHTML(m, 'md')}
      <div class="member-name">${esc(isMe ? 'أنت' : m.name)}</div>
    </div>`;
  }).join('');
}

function roomBubbleEl(m) {
  const out = m.from === S.me.u;
  const el = document.createElement('div');
  el.className = 'msg ' + (out ? 'out' : 'in');
  el.innerHTML = `${!out ? `<div class="msg-name">${esc(m.name || m.from)}</div>` : ''}
    <div class="bubble">${esc(m.text)}</div>
    <div class="msg-meta"><span>${esc(nowTime(m.ts))}</span></div>`;
  return el;
}

async function sendRoomMessage(text) {
  const room = S.active && S.rooms[S.active.id];
  if (!room || !text.trim()) return;
  const m = { id: uid(), from: S.me.u, name: S.me.name, text: text.trim(), ts: Date.now() };
  room.msgs.push(m);
  saveRooms();
  $('#room-body').appendChild(roomBubbleEl(m));
  $('#room-body').scrollTop = $('#room-body').scrollHeight;
  for (const mem of room.members) {
    if (mem.u === S.me.u) continue;
    S.backend && sendTo(mem.u, { k: 'rm', code: room.code, ...m });
  }
}

function receiveRoomMessage(d) {
  const room = S.rooms[d.code];
  if (!room) return;
  if (room.msgs.some((m) => m.id === d.id)) return;
  room.msgs.push({ id: d.id, from: d.from, name: d.name, text: d.text, ts: d.ts });
  if (!room.members.some((m) => m.u === d.from)) {
    room.members.push({ u: d.from, name: d.name || d.from, color: colorFor(d.from) });
  }
  saveRooms();
  if (S.active && S.active.type === 'room' && S.active.id === d.code) {
    $('#room-body').appendChild(roomBubbleEl(room.msgs[room.msgs.length - 1]));
    $('#room-body').scrollTop = $('#room-body').scrollHeight;
    renderRoomMembers();
  }
}

/* room membership over peer connections */
function hostAcceptJoin(fromPid, d) {
  const room = S.rooms[d.code];
  if (!room) { S.backend.sendRaw(fromPid, { k: 'rerr' }); return; }
  const who = (d.profile && d.profile.u) || S.pidToUser[fromPid];
  if (!who) return;
  if (!room.members.some((m) => m.u === who)) {
    room.members.push({ u: who, name: (d.profile && d.profile.name) || who, color: (d.profile && d.profile.color) || colorFor(who) });
    saveRooms();
  }
  const roster = { k: 'roster', code: room.code, name: room.name, host: room.host, members: room.members };
  S.backend.sendRaw(fromPid, roster);
  for (const mem of room.members) {
    if (mem.u === S.me.u || mem.u === who) continue;
    sendTo(mem.u, roster);
    sendTo(mem.u, { k: 'hello', profile: S.me });
  }
  if (S.active && S.active.type === 'room' && S.active.id === room.code) renderRoomMembers();
}

function applyRoster(d) {
  const room = S.rooms[d.code] || {
    code: d.code, name: d.name, host: d.host, members: [], msgs: [], joined: true,
  };
  room.name = d.name || room.name;
  room.host = d.host || room.host;
  const seen = new Set(room.members.map((m) => m.u));
  for (const m of d.members || []) if (!seen.has(m.u)) room.members.push(m);
  if (!room.members.some((m) => m.u === S.me.u)) room.members.push({ u: S.me.u, name: S.me.name, color: S.me.color });
  S.rooms[room.code] = room;
  saveRooms();
  renderRooms();
  if (S.active && S.active.type === 'room' && S.active.id === room.code) {
    $('#room-sub').textContent = `كود ${room.code} · ${room.members.length} أعضاء`;
    renderRoomMembers();
  }
  // connect to everyone in the room
  for (const m of room.members) {
    if (m.u === S.me.u) continue;
    sendTo(m.u, { k: 'hello', profile: S.me });
    if (S.micOn) callMember(m.u);
  }
}

async function joinRoom(host, code) {
  if (!S.backend) return toast('مفيش اتصال دلوقتي');
  toast('بيدخل الروم…');
  const hubPid = await roomPeerId(code);
  const attempt = async () => {
    let ok = await S.backend.sendRaw(hubPid, { k: 'rjoin', code, profile: S.me });
    if (!ok && host) ok = await sendTo(host, { k: 'rjoin', code, profile: S.me });
    return ok;
  };
  let ok = await attempt();
  if (!ok) {
    await new Promise((r) => setTimeout(r, 1500));
    ok = await attempt();
  }
  if (!ok) {
    toast('الروم مش مفتوح دلوقتي — صاحب الروم لازم يكون فاتح التطبيق، أو ' + NETWORK_HINT);
    return;
  }
  if (!S.rooms[code]) {
    S.rooms[code] = { code, name: 'روم ' + code, host: host || '', members: [{ u: S.me.u, name: S.me.name, color: S.me.color }], msgs: [], joined: true };
    saveRooms();
    renderRooms();
  }
  setTimeout(() => { if (S.rooms[code]) openRoom(code); }, 700);
}

async function maybeJoinFromHash() {
  const m = location.hash.match(/^#\/r\/([a-z0-9_]+)\/([A-Z0-9]{4,8})$/i);
  if (!m) return;
  history.replaceState(null, '', location.pathname);
  const host = m[1] && m[1].toLowerCase() !== '-' ? m[1].toLowerCase() : null;
  const code = m[2].toUpperCase();
  // استنى لحد ما نبقى متصلين قبل ما نحاول ندخل
  for (let i = 0; i < 20; i++) {
    if (S.netOnline) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  joinRoom(host, code);
}

/* ----------------------------------------------------------- voice */
const remoteStreams = new Map(); // peerId -> MediaStream القادم من الطرف التاني

/* عناصر الصوت بتاعت voice-kit: بنسيبها تشغّل الصوت بنفسها (مش بنحطها في WebAudio)
   وبنحاول نشغّلها أكتر من مرة، لأن الموبايل بيمنع التشغيل التلقائي. */
function hardenAudioEl(a) {
  a.autoplay = true;
  a.setAttribute('playsinline', '');
  a.muted = false;
  a.volume = 1;
  a.style.display = 'none';
  const tryPlay = () => { const p = a.play(); if (p && p.catch) p.catch(() => {}); };
  tryPlay();
  setTimeout(tryPlay, 300);
  setTimeout(tryPlay, 1200);
  setTimeout(tryPlay, 3000);
}

/* أي لمسة في الصفحة بتفكّ قفل الصوت على الموبايل */
function unlockAudio() {
  for (const a of $$('#audio-root audio')) {
    if (a.paused) { const p = a.play(); if (p && p.catch) p.catch(() => {}); }
  }
  if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
}
['pointerdown', 'touchstart', 'click'].forEach((ev) =>
  document.addEventListener(ev, unlockAudio, { passive: true })
);

class TaggedVoiceKit extends VoiceKit {
  _conn(id) {
    const root = $('#audio-root');
    const before = new Set(root.querySelectorAll('audio'));
    const c = super._conn(id);
    for (const a of root.querySelectorAll('audio')) {
      if (!before.has(a)) { a.dataset.peer = id; hardenAudioEl(a); }
    }
    // ontrack بتاعت voice-kit بتظبط عنصر الصوت؛ بنلفّها كمان عشان نقيس مستوى
    // الصوت من الـ stream نفسه بدل ما ناخد الصوت من العنصر
    const prevTrack = c.pc.ontrack;
    c.pc.ontrack = (e) => {
      try { prevTrack && prevTrack.call(c.pc, e); } catch (_) { /* ignore */ }
      const st = e.streams && e.streams[0];
      if (st) { remoteStreams.set(id, st); watchRemote(id, st); }
    };
    return c;
  }
}

function ensureVoice() {
  if (S.vk) return S.vk;
  S.vk = new TaggedVoiceKit({
    selfId: S.myPid,
    send: (to, data) => { S.backend && S.backend.sendRaw(to, data); },
    audioRoot: $('#audio-root'),
    bannerRoot: document.body,
    iceServers: ICE_SERVERS,
    onChange: () => { renderCall(); },
  });
  return S.vk;
}

async function enableMic() {
  const vk = ensureVoice();
  const r = await vk.enable();
  if (!r.ok) {
    toast(r.reason === 'denied' ? 'المايك مرفوض — اسمح بالمايك من المتصفح' : 'مفيش مايك متاح على الجهاز ده');
    return false;
  }
  return true;
}

async function callMember(username) {
  if (!S.micOn) return;
  const vk = ensureVoice();
  if (!vk.stream) return;
  const pid = await usernamePeerId(username);
  S.pidToUser[pid] = username;
  vk.call(pid);
}

/* --- 1:1 call --- */
async function startCall(profile) {
  if (!S.backend) return toast('مفيش اتصال بالإنترنت');
  if (S.call) return;
  S.call = { user: profile, dir: 'out', state: 'calling', started: Date.now(), pid: null };
  showCallScreen();
  const ok = await enableMic();
  const pid = await usernamePeerId(profile.u);
  S.pidToUser[pid] = profile.u;
  S.call.pid = pid;
  if (ok) ensureVoice().call(pid);
  sendTo(profile.u, { k: 'callreq', from: S.me.u, name: S.me.name });
  S.call.hintTimer = setTimeout(() => {
    if (S.call && (S.call.state === 'calling' || S.call.state === 'connecting')) {
      S.call.hint = true;
      renderCall();
    }
  }, 12000);
  S.call.timer = setTimeout(() => {
    if (S.call && S.call.state !== 'live') {
      S.call.state = 'noanswer';
      S.call.hint = true;
      renderCall();
      setTimeout(closeCall, 1600);
    }
  }, 35000);
}

function onIncomingCall(d) {
  if (S.call) {
    sendTo(d.from, { k: 'calldecline' });
    return;
  }
  const profile = S.contacts[d.from] || { u: d.from, name: d.name || d.from, color: colorFor(d.from) };
  S.call = { user: profile, dir: 'in', state: 'ringing', started: Date.now() };
  paintAvatar($('#in-avatar'), profile);
  $('#in-name').textContent = profile.name;
  $('#modal-call').hidden = false;
}

async function acceptCall() {
  $('#modal-call').hidden = true;
  if (!S.call) return;
  S.call.state = 'connecting';
  showCallScreen();
  const ok = await enableMic();
  const pid = await usernamePeerId(S.call.user.u);
  S.pidToUser[pid] = S.call.user.u;
  S.call.pid = pid;
  if (ok) ensureVoice().call(pid);
  sendTo(S.call.user.u, { k: 'callacc' });
  setCallLive();
}

function declineCall() {
  $('#modal-call').hidden = true;
  if (S.call && S.call.dir === 'in') {
    sendTo(S.call.user.u, { k: 'calldecline' });
    closeCall();
  }
}

function setCallLive() {
  if (!S.call) return;
  clearTimeout(S.call.timer);
  if (S.call.state === 'live') return;
  S.call.state = 'live';
  S.call.liveAt = Date.now();
  renderCall();
}

function showCallScreen() {
  $('#modal-call').hidden = true;
  paintAvatar($('#call-avatar'), S.call.user);
  $('#call-name').textContent = S.call.user.name || S.call.user.u;
  show('screen-call');
  renderCall();
  clearInterval(S.call.tick);
  S.call.tick = setInterval(renderCall, 1000);
}

function renderCall() {
  if (!S.call) return;
  const st = $('#call-state');
  const tm = $('#call-timer');
  const map = { calling: 'بيتصل…', ringing: 'مكالمة واردة', connecting: 'بيكوّن المكالمة…', live: 'المكالمة شغالة', noanswer: 'محدش رد', declined: 'المكالمة اترفضت', ended: 'المكالمة قفلت' };
  if (st) {
    if (S.call.hint && S.call.state !== 'live') st.textContent = NETWORK_HINT;
    else if (S.call.state === 'live' && !S.call.remoteAudio && S.call.liveAt && Date.now() - S.call.liveAt > 8000) {
      st.textContent = 'مفيش صوت واصل — دوس على الشاشة، أو اقفل وجرّب تاني';
    } else if (S.call.state === 'live' && S.call.remoteAudio && !S.call.remoteSpeaking) {
      st.textContent = 'المكالمة شغالة';
    } else {
      st.textContent = map[S.call.state] || '';
    }
  }
  if (tm) tm.textContent = S.call.state === 'live' && S.call.liveAt
    ? new Date(Date.now() - S.call.liveAt).toISOString().slice(14, 19)
    : '';
  const mute = $('#btn-call-mute');
  if (mute && S.vk) mute.classList.toggle('on', !!S.vk.state().muted);
  if (S.call.state === 'live' && S.call.dir === 'out') setCallLiveIfNeeded();
}

function setCallLiveIfNeeded() { /* placeholder for future states */ }

function endCall() {
  if (!S.call) return;
  const { user } = S.call;
  try { S.backend && sendTo(user.u, { k: 'callend' }); } catch (e) { /* ignore */ }
  if (S.vk) {
    usernamePeerId(user.u).then((pid) => S.vk.drop(pid)).catch(() => {});
  }
  closeCall();
}

function closeCall() {
  if (!S.call) return;
  clearTimeout(S.call.timer);
  clearTimeout(S.call.hintTimer);
  clearInterval(S.call.tick);
  S.call = null;
  $('#modal-call').hidden = true;
  show(S.active ? (S.active.type === 'room' ? 'screen-room' : 'screen-chat') : 'screen-main');
}

/* ----------------------------------------------------------- speaking levels */
let audioCtx = null;
const analysed = new WeakMap();
const levelMap = new Map(); // peerId -> analyser
let micAnalyser = null;
let micSourceStream = null;

function ensureCtx() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    audioCtx = new AC();
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

/* بنقيس صوت الطرف التاني من الـ stream: source → analyser → gain(0) → destination.
   الـ gain صفر عشان مفيش صوت بيتضاعف، والعنصر <audio> بيفضل هو اللي بيطلّع الصوت. */
function watchRemote(pid, stream) {
  const ctx = ensureCtx();
  if (!ctx) return;
  if (levelMap.has(pid)) return;
  try {
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    const sink = ctx.createGain();
    sink.gain.value = 0;
    src.connect(an);
    an.connect(sink);
    sink.connect(ctx.destination);
    levelMap.set(pid, an);
    if (S.call && S.call.pid === pid) { S.call.remoteAudio = true; renderCall(); }
    if (S.active && S.active.type === 'room') renderRoomMembers();
  } catch (e) { /* ignore */ }
}

function scanMic() {
  const vk = S.vk;
  if (!vk || !vk.stream || vk.stream === micSourceStream) return;
  const ctx = ensureCtx();
  if (!ctx) return;
  try {
    micSourceStream = vk.stream;
    const src = ctx.createMediaStreamSource(vk.stream);
    micAnalyser = ctx.createAnalyser();
    micAnalyser.fftSize = 512;
    src.connect(micAnalyser);
  } catch (e) { /* ignore */ }
}

const buf = new Uint8Array(512);
function rms(analyser) {
  if (!analyser) return 0;
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = (buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buf.length);
}

function speakingLoop() {
  scanMic();
  const remote = new Set();
  for (const [pid, an] of levelMap) {
    const user = S.pidToUser[pid];
    if (user && rms(an) > 0.035) remote.add(user);
  }
  const meSpeaking = !!(S.vk && S.vk.enabled && !S.vk.muted && rms(micAnalyser) > 0.035);
  // في الروم اسمك بينوّر لما تتكلم إنت كمان؛ في المكالمة المؤشر للطرف التاني بس
  const uiSet = new Set(remote);
  if (meSpeaking && S.me) uiSet.add(S.me.u);

  let changed = uiSet.size !== S.speaking.size;
  if (!changed) for (const u of uiSet) if (!S.speaking.has(u)) { changed = true; break; }
  if (changed) {
    S.speaking = uiSet;
    if (S.active && S.active.type === 'room') renderRoomMembers();
  }
  if (S.call) {
    const st = $('#call-state');
    if (st && S.call.state === 'live') {
      st.textContent = remote.size ? 'بيتكلم…' : (S.call.remoteAudio ? 'المكالمة شغالة' : 'مستني الصوت…');
    }
  }
}
setInterval(speakingLoop, 130);

/* ----------------------------------------------------------- mic button in room */
async function toggleRoomMic() {
  const btn = $('#btn-room-mic');
  if (!S.micOn) {
    const ok = await enableMic();
    if (!ok) return;
    S.micOn = true;
    btn.classList.add('on');
    btn.style.background = 'var(--accent)';
    btn.style.color = '#04231d';
    const room = S.active && S.rooms[S.active.id];
    if (room) for (const m of room.members) if (m.u !== S.me.u) callMember(m.u);
    toast('المايك شغال — اسمك بينوّر لما تتكلم');
  } else {
    S.micOn = false;
    btn.classList.remove('on');
    btn.style.background = '';
    btn.style.color = '';
    if (S.vk) { S.vk.mute(); }
    toast('المايك مقفول');
  }
}

/* ----------------------------------------------------------- wiring */
function setTab(tab) {
  $$('.tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  $$('.tab-panel').forEach((p) => p.classList.toggle('on', p.id === 'tab-' + tab));
  if (tab === 'chats') renderChats();
  if (tab === 'rooms') renderRooms();
}

function renderPhoneSearch() {
  const on = !!(S.me && S.me.phoneSearch !== false);
  const sw = $('#phone-search-switch');
  const btn = $('#btn-phone-search');
  if (sw) sw.classList.toggle('on', on);
  if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
}

function setPhoneSearch(enabled) {
  if (!S.me) return;
  S.me.phoneSearch = !!enabled;
  const acc = accountFor(S.me.u);
  if (acc) { acc.phoneSearch = S.me.phoneSearch; store.set('wansa.accounts', S.accounts); }
  renderPhoneSearch();
  if (S.backend) S.backend.setPhoneSearch(S.me.phoneSearch);
  toast(S.me.phoneSearch
    ? 'تمام — أي حد عنده رقمك يقدر يلاقيك'
    : 'تمام — محدش هيلاقيك برقم الموبايل، بس باسم المستخدم عادي');
}

function wire() {
  $$('[data-authtab]').forEach((b) => b.addEventListener('click', () => switchAuthTab(b.dataset.authtab)));
  $('#form-login').addEventListener('submit', doLogin);
  $('#form-signup').addEventListener('submit', doSignup);

  $$('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
  $('#btn-me').addEventListener('click', () => setTab('profile'));
  $('#btn-settings').addEventListener('click', () => setTab('profile'));
  $('#btn-find').addEventListener('click', () => setTab('search'));
  $('#btn-empty-search').addEventListener('click', () => setTab('search'));
  $('#btn-new-room').addEventListener('click', () => { $('#modal-room').hidden = false; $('#new-room-name').focus(); });
  $('#btn-empty-room').addEventListener('click', () => { $('#modal-room').hidden = false; $('#new-room-name').focus(); });
  $('#btn-phone-search').addEventListener('click', () => setPhoneSearch(!(S.me && S.me.phoneSearch !== false)));
  $('#btn-logout').addEventListener('click', logout);
  $$('[data-close-modal]').forEach((b) => b.addEventListener('click', () => { $('#modal-room').hidden = true; $('#modal-join').hidden = true; }));

  $('#btn-create-room').addEventListener('click', () => {
    const name = $('#new-room-name').value.trim();
    if (name.length < 2) { formError('#room-err', 'اكتب اسم للروم'); return; }
    formError('#room-err', '');
    $('#modal-room').hidden = true;
    $('#new-room-name').value = '';
    createRoom(name);
  });

  $('#btn-join-room').addEventListener('click', () => {
    const parsed = parseRoomInput($('#join-code').value);
    if (!parsed) return formError('#join-err', 'اكتب كود الروم (4 حروف) أو الصق اللينك');
    formError('#join-err', '');
    $('#modal-join').hidden = true;
    $('#join-code').value = '';
    joinRoom(parsed.host, parsed.code);
  });

  document.addEventListener('click', (ev) => {
    const chatBtn = ev.target.closest('[data-open-chat]');
    if (chatBtn) { openChat(chatBtn.dataset.openChat); return; }
    const roomBtn = ev.target.closest('[data-open-room]');
    if (roomBtn) { openRoom(roomBtn.dataset.openRoom); return; }
    const back = ev.target.closest('[data-back]');
    if (back) { goBack(); return; }
    if (ev.target.closest('#quick-join-btn')) {
      const parsed = parseRoomInput($('#quick-join') ? $('#quick-join').value : '');
      if (parsed) { $('#quick-join').value = ''; joinRoom(parsed.host, parsed.code); }
      else toast('اكتب كود الروم (4 حروف) أو الصق اللينك');
    }
  });

  $('#search-input').addEventListener('input', (ev) => {
    const v = ev.target.value;
    $('#search-clear').hidden = !v;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(v), 450);
  });
  $('#search-clear').addEventListener('click', () => {
    $('#search-input').value = '';
    $('#search-clear').hidden = true;
    runSearch('');
  });

  $('#form-send').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const input = $('#msg-input');
    const v = input.value;
    input.value = '';
    sendMessage(v);
    input.focus();
  });

  $('#form-room-send').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const input = $('#room-input');
    const v = input.value;
    input.value = '';
    sendRoomMessage(v);
  });

  $('#btn-call').addEventListener('click', () => {
    if (!S.active) return;
    startCall(S.contacts[S.active.id] || S.chats[S.active.id].profile);
  });
  $('#btn-call-end').addEventListener('click', endCall);
  $('#btn-call-mute').addEventListener('click', async () => {
    if (!S.vk) return;
    await S.vk.toggle();
    renderCall();
  });
  $('#btn-accept').addEventListener('click', acceptCall);
  $('#btn-decline').addEventListener('click', declineCall);
  $('#btn-room-mic').addEventListener('click', toggleRoomMic);

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    S.installEvent = e;
    $('#btn-install').hidden = false;
  });
  $('#btn-install').addEventListener('click', async () => {
    if (!S.installEvent) return toast('التثبيت من قائمة المتصفح: «إضافة إلى الشاشة الرئيسية»');
    S.installEvent.prompt();
    await S.installEvent.userChoice.catch(() => {});
    S.installEvent = null;
    $('#btn-install').hidden = true;
  });

  window.addEventListener('hashchange', maybeJoinFromHash);
}

/* ----------------------------------------------------------- test hooks (dev) */
/* تستخدم بس في التجربة على متصفح من غير مايك. المفتاح بيغذّي نفس مسار
   قياس الصوت الحقيقي، فاللي بيتغيّر هو مصدر الصوت مش منطق المؤشر. */
window.__wansa = {
  state: () => ({ me: S.me, speaking: [...S.speaking], room: S.active, contacts: S.contacts, rooms: S.rooms }),
  simulateSpeaking(user, ms = 3000) {
    S.speaking.add(user);
    if (S.active && S.active.type === 'room') renderRoomMembers();
    setTimeout(() => { S.speaking.delete(user); if (S.active && S.active.type === 'room') renderRoomMembers(); }, ms);
  },
  callDiag: () => ({
    state: S.call && S.call.state,
    remoteAudio: !!(S.call && S.call.remoteAudio),
    speaking: [...S.speaking],
    audioEls: [...document.querySelectorAll('#audio-root audio')].map((a) => ({
      peer: a.dataset.peer,
      hasStream: !!a.srcObject,
      tracks: a.srcObject ? a.srcObject.getAudioTracks().map((t) => ({ enabled: t.enabled, muted: t.muted, readyState: t.readyState })) : [],
      paused: a.paused,
      muted: a.muted,
      volume: a.volume,
    })),
    remoteStreams: [...remoteStreams.keys()],
    levels: [...levelMap.entries()].map(([pid, an]) => ({ pid, rms: Math.round(rms(an) * 1000) / 1000 })),
    micRms: Math.round(rms(micAnalyser) * 1000) / 1000,
    ctx: audioCtx && audioCtx.state,
  }),
  shareLink: () => {
    const room = S.active && S.rooms[S.active.id];
    return room ? roomLink(room) : null;
  },
};

/* ----------------------------------------------------------- boot */
async function boot() {
  S.accounts = store.get('wansa.accounts', []);
  S.chats = store.get('wansa.chats', {});
  S.rooms = store.get('wansa.rooms', {});
  S.contacts = store.get('wansa.contacts', {});
  wire();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  const acc = readSession();
  if (acc) {
    await enterApp(acc);
  } else {
    switchAuthTab(S.accounts.length ? 'login' : 'signup');
    show('screen-auth');
  }
  const splash = $('#splash');
  if (splash) { splash.style.opacity = '0'; setTimeout(() => splash.remove(), 260); }
}

boot();
