/*!
 * backend.js — the one small layer the UI talks to.
 *
 * v1 (this file): identity lives on the device. The peer id is derived from a
 * hash of the username, so "finding" someone is just trying to reach that id.
 * Nothing about a user (name, phone, or any hash) is ever published anywhere;
 * the only thing that leaves the device is the peer id that PeerJS needs in
 * order to route a connection, and a phone number only becomes an id the
 * person holding that number can answer on.
 *
 * A real server can replace this file later: the UI only uses
 *   start(), findUser(), send(), sendRaw(), disconnect()
 * and receives events through the callbacks given to the constructor.
 */

import { ICE_SERVERS } from './ice.js';

const PEER_PREFIX = 'wn1';
const SALT = 'wansa/v1';

/* ------------------------------------------------------------------ crypto */

export async function sha256Hex(str) {
  const buf = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function normalizePhone(input) {
  let d = String(input || '').replace(/\D/g, '');
  if (d.startsWith('0020')) d = d.slice(4);
  else if (d.startsWith('20') && d.length >= 12) d = d.slice(2);
  if (d.length === 9 && d.startsWith('1')) d = '0' + d;
  return d;
}

export function isValidPhone(input) {
  const d = normalizePhone(input);
  return /^0\d{9,11}$/.test(d) || /^\d{8,15}$/.test(d);
}

export async function usernamePeerId(username) {
  const h = await sha256Hex(SALT + '|u|' + String(username).toLowerCase().trim());
  return PEER_PREFIX + '-u-' + h.slice(0, 24);
}

/* كود الروم نفسه بقى عنوان: أي حد عنده الكود يقدر يوصل لصاحب الروم من غير
   ما يعرف اسم المستخدم بتاعه. */
export async function roomPeerId(code) {
  const h = await sha256Hex(SALT + '|r|' + String(code).toUpperCase().trim());
  return PEER_PREFIX + '-r-' + h.slice(0, 24);
}

export async function phonePeerId(phone) {
  const h = await sha256Hex(SALT + '|p|' + normalizePhone(phone));
  return PEER_PREFIX + '-p-' + h.slice(0, 24);
}

/* ------------------------------------------------------------------ backend */

export class PeerBackend {
  /**
   * @param {object} opts
   * @param {{u:string,name:string,phone:string,color?:string}} opts.profile
   * @param {(fromPeerId:string, data:any)=>void} opts.onData
   * @param {(status:string, info?:any)=>void} opts.onStatus
   */
  constructor({ profile, onData, onStatus }) {
    this.profile = profile;
    this.onData = onData || (() => {});
    this.onStatus = onStatus || (() => {});
    this.peer = null;
    this.claimPeer = null;
    this.phoneSearchEnabled = true;
    this.userPeerId = null;
    this.phonePid = null;
    this.conns = new Map(); // peerId -> DataConnection
    this.hubs = new Map(); // roomPeerId -> Peer (الروم اللي أنا صاحبه)
    this._restartCount = 0;
    this._restartT = 0;
    this.pending = new Map(); // peerId -> [{resolve,reject}]
    this.ready = false;
  }

  get available() {
    return typeof window.Peer !== 'undefined';
  }

  async start() {
    if (!this.available) {
      this.onStatus('unavailable');
      return;
    }
    this.userPeerId = await usernamePeerId(this.profile.u);
    this.phonePid = await phonePeerId(this.profile.phone);
    this._openMain();
    this._openClaim();
  }

  /* إعادة بناء الاتصال من الأول: أنضف من reconnect لما العنوان يبقى مشغول
     أو السوكيت يفضل واقع. */
  _restartMain(delayMs) {
    clearTimeout(this._restartT);
    this._restartT = setTimeout(() => {
      if (this._restartCount > 30) return;
      this._restartCount += 1;
      try { this.peer && this.peer.destroy(); } catch (e) { /* ignore */ }
      this._openMain();
    }, delayMs);
  }

  _openMain() {
    this.onStatus(this._restartCount ? 'reconnecting' : 'connecting');
    const peer = new Peer(this.userPeerId, { debug: 1, config: { iceServers: ICE_SERVERS } });
    this.peer = peer;

    peer.on('open', () => {
      this.ready = true;
      this._restartCount = 0;
      this.onStatus('online');
    });
    peer.on('connection', (conn) => this._attach(conn));
    peer.on('disconnected', () => {
      this.onStatus('reconnecting');
      try { peer.reconnect(); } catch (e) { /* ignore */ }
      this._restartMain(6000);
    });
    peer.on('error', (err) => {
      const type = err && err.type;
      if (type === 'unavailable-id') {
        this.onStatus('taken');
        this._restartMain(5000);
      } else if (type === 'peer-unavailable') {
        const m = String((err && err.message) || '');
        const pid = m.split(' ').pop();
        this._settle(pid, null, new Error('offline'));
        this.onStatus('peer-offline', pid);
      } else if (type === 'network' || type === 'server-error' || type === 'socket-error') {
        this.onStatus('reconnecting');
        this._restartMain(4000);
      } else {
        this.onStatus('error', type);
      }
    });
  }

  /* The phone claim: an id only the person holding that phone can answer on.
     It says which username owns it, then hangs up. Nothing else is revealed. */
  _openClaim() {
    if (!this.phonePid) return;
    if (!this.phoneSearchEnabled) return; // المستخدم قافل البحث بالرقم: العنوان مش بيتفتح
    try {
      const cp = new Peer(this.phonePid, { debug: 0, config: { iceServers: ICE_SERVERS } });
      this.claimPeer = cp;
      cp.on('connection', (conn) => {
        conn.on('open', () => {
          try { conn.send({ k: 'claim', u: this.profile.u }); } catch (e) { /* ignore */ }
          setTimeout(() => { try { conn.close(); } catch (e) { /* ignore */ } }, 1500);
        });
      });
      cp.on('error', () => { /* a duplicate claim just means another tab has it */ });
    } catch (e) { /* ignore */ }
  }

  /** يسمح أو يمنع إن حد يلاقيه برقم موبايله.
      لما يبقى مقفول، العنوان المشتق من الرقم بيتقفل تمامًا، فالبحث بالرقم
      مش هيلاقي حد — مش مجرد إخفاء زرار. */
  setPhoneSearch(enabled) {
    const want = !!enabled;
    if (this.phoneSearchEnabled === want && (want ? !!this.claimPeer : !this.claimPeer)) return;
    this.phoneSearchEnabled = want;
    if (!want) {
      if (this.claimPeer) {
        try { this.claimPeer.destroy(); } catch (e) { /* ignore */ }
        this.claimPeer = null;
      }
      return;
    }
    if (!this.claimPeer) this._openClaim();
  }

  /** افتح عنوان الروم ده باسمي (صاحب الروم). يرجع الـ Peer أو null. */
  openRoomHub(pid) {
    if (!this.ready || !pid) return null;
    if (this.hubs.has(pid)) return this.hubs.get(pid);
    const p = new Peer(pid, { debug: 1, config: { iceServers: ICE_SERVERS } });
    p.on('connection', (conn) => this._attach(conn));
    p.on('error', (err) => {
      if (err && err.type === 'unavailable-id') this.onStatus('room-code-taken', pid);
    });
    this.hubs.set(pid, p);
    return p;
  }

  closeRoomHub(pid) {
    const p = this.hubs.get(pid);
    if (!p) return;
    try { p.destroy(); } catch (e) { /* ignore */ }
    this.hubs.delete(pid);
  }

  _settle(pid, conn, err) {
    const waiters = this.pending.get(pid);
    if (!waiters) return;
    this.pending.delete(pid);
    for (const w of waiters) {
      if (err) w.reject(err);
      else w.resolve(conn);
    }
  }

  _attach(conn) {
    this.conns.set(conn.peer, conn);
    conn.on('data', (data) => this.onData(conn.peer, data));
    conn.on('close', () => {
      if (this.conns.get(conn.peer) === conn) this.conns.delete(conn.peer);
    });
    conn.on('error', () => { /* ignore */ });
    try { conn.send({ k: 'hello', profile: this.profile }); } catch (e) { /* ignore */ }
  }

  /** Connect to a peer id. Resolves with an open DataConnection or rejects. */
  _connect(pid, timeoutMs = 9000) {
    const existing = this.conns.get(pid);
    if (existing && existing.open) return Promise.resolve(existing);
    if (this.pending.has(pid)) {
      return new Promise((resolve, reject) => this.pending.get(pid).push({ resolve, reject }));
    }
    return new Promise((resolve, reject) => {
      this.pending.set(pid, [{ resolve, reject }]);
      let conn;
      try {
        conn = this.peer.connect(pid, { reliable: true, serialization: 'json' });
      } catch (e) {
        this._settle(pid, null, e);
        return;
      }
      const timer = setTimeout(() => {
        try { conn.close(); } catch (e) { /* ignore */ }
        this._settle(pid, null, new Error('timeout'));
      }, timeoutMs);
      conn.on('open', () => {
        clearTimeout(timer);
        this._attach(conn);
        this._settle(pid, conn);
      });
      conn.on('error', (e) => {
        clearTimeout(timer);
        this._settle(pid, null, e || new Error('conn-error'));
      });
    });
  }

  /** Send to a known peer id. Returns true when it went out now. */
  async sendRaw(pid, obj) {
    const conn = this.conns.get(pid);
    if (conn && conn.open) {
      try { conn.send(obj); return true; } catch (e) { /* fall through */ }
    }
    try {
      const c = await this._connect(pid, 7000);
      c.send(obj);
      return true;
    } catch (e) {
      return false;
    }
  }

  /** Send to a username. Returns true when it went out now. */
  async send(username, obj) {
    const pid = await usernamePeerId(username);
    return this.sendRaw(pid, obj);
  }

  /**
   * Find a user by username or phone number.
   * Resolves {status:'found', profile} | {status:'offline'} | {status:'error'}.
   */
  async findUser(query) {
    const raw = String(query || '').trim();
    if (!raw) return { status: 'error', reason: 'empty' };
    const digits = raw.replace(/\D/g, '');
    const looksPhone = digits.length >= 8 && digits.length >= raw.replace(/\s+/g, '').length - 3;

    try {
      if (looksPhone) {
        const pid = await phonePeerId(raw);
        const conn = await this._connect(pid, 9000);
        const username = await this._waitClaim(conn, 4000);
        if (!username) return { status: 'offline' };
        const profile = await this._profileOf(username);
        return profile ? { status: 'found', profile } : { status: 'offline' };
      }
      const profile = await this._profileOf(raw.replace(/^@/, ''));
      return profile ? { status: 'found', profile } : { status: 'offline' };
    } catch (e) {
      return { status: 'offline', reason: (e && e.message) || 'error' };
    }
  }

  _waitClaim(conn, ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const onData = (data) => {
        if (data && data.k === 'claim' && data.u) { conn.off('data', onData); finish(data.u); }
      };
      conn.on('data', onData);
      setTimeout(() => finish(null), ms);
    });
  }

  async _profileOf(username) {
    const pid = await usernamePeerId(username);
    const cached = this.knownProfiles && this.knownProfiles.get(pid);
    try {
      const conn = await this._connect(pid, 9000);
      const p = await this._waitHello(conn, 4000);
      if (p) return p;
      return cached || null;
    } catch (e) {
      return cached || null;
    }
  }

  _waitHello(conn, ms) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const onData = (data) => {
        if (data && data.k === 'hello' && data.profile && data.profile.u) {
          conn.off('data', onData);
          finish(data.profile);
        }
      };
      conn.on('data', onData);
      setTimeout(() => finish(null), ms);
    });
  }

  disconnect() {
    clearTimeout(this._restartT);
    for (const p of this.hubs.values()) { try { p.destroy(); } catch (e) { /* ignore */ } }
    this.hubs.clear();
    for (const conn of this.conns.values()) { try { conn.close(); } catch (e) { /* ignore */ } }
    this.conns.clear();
    try { this.peer && this.peer.destroy(); } catch (e) { /* ignore */ }
    try { this.claimPeer && this.claimPeer.destroy(); } catch (e) { /* ignore */ }
  }
}
