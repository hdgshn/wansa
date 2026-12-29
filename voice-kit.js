/*!
 * voice-kit.js — drop-in WebRTC voice chat for games and small apps.
 * One file, no dependencies, no build step. MIT.
 *
 * What it does: asks for the microphone, calls every peer you tell it about,
 * plays what comes back, mutes and unmutes without dropping the call, and shows
 * a small banner when the browser refuses the mic.
 *
 * What it does not do: signalling. You bring a channel that can carry a small
 * JSON object to a named peer (a WebSocket, a data channel, a server, PeerJS).
 * The kit hands you messages to send and you hand back the ones you receive.
 */

const STUN = [{ urls: 'stun:stun.l.google.com:19302' }];

// SDP and ICE objects are class instances, and most signalling transports (JSON,
// PeerJS binary packing, structured clone over a socket) will either mangle them or
// refuse them outright, so everything leaves this module as plain JSON.
const sdpOut = (d) => ({ type: d.type, sdp: d.sdp });
const sessionId = (sdp) => {
  if (!sdp) return null;
  const line = sdp.split(/\r?\n/).find((l) => l.indexOf('o=') === 0);
  return line ? line.split(' ')[1] : null;
};
const iceOut = (c) => ({
  candidate: c.candidate,
  sdpMid: c.sdpMid,
  sdpMLineIndex: c.sdpMLineIndex,
  usernameFragment: c.usernameFragment,
});

export class VoiceKit {
  /**
   * @param {object} opts
   * @param {(to: string, data: object) => void} opts.send  required: deliver a signalling message to a peer
   * @param {RTCIceServer[]} [opts.iceServers]              default: one public STUN server
   * @param {HTMLElement} [opts.audioRoot]                  where the hidden <audio> elements go (default document.body)
   * @param {HTMLElement} [opts.bannerRoot]                 where the fallback banner goes (default document.body)
   * @param {string} [opts.selfId]                         this peer's own id; makes simultaneous offers resolve cleanly
   * @param {boolean} [opts.banner=true]                    set false to handle failures yourself
   * @param {(state: object) => void} [opts.onChange]        called whenever mic/mute/peer state changes
   */
  constructor(opts = {}) {
    if (typeof opts.send !== 'function') throw new Error('VoiceKit: opts.send(to, data) is required');
    this.send = opts.send;
    this.iceServers = opts.iceServers || STUN;
    this.audioRoot = opts.audioRoot || document.body;
    this.bannerRoot = opts.bannerRoot || document.body;
    this.showBanner = opts.banner !== false;
    this.selfId = opts.selfId == null ? null : opts.selfId; // string, or a function returning it
    this.onChange = opts.onChange || null;
    this.stream = null;
    this.enabled = false;
    this.muted = false;
    this.error = null;
    this.peers = new Map(); // peerId -> { pc, audio }
    this._bannerEl = null;
    this._bannerTimer = 0;
  }

  get supported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.RTCPeerConnection);
  }

  state() {
    const peers = [];
    for (const [id, c] of this.peers) peers.push({ id, state: c.pc.connectionState });
    return { enabled: this.enabled, muted: this.muted, supported: this.supported, error: this.error, peers };
  }

  _emit() {
    if (this.onChange) this.onChange(this.state());
  }

  // ---------------------------------------------------------------- microphone

  /** Ask for the mic (browser prompt on first use). Safe to call again: it unmutes. */
  async enable() {
    if (!this.supported) {
      this._fail('unsupported');
      return { ok: false, reason: 'unsupported' };
    }
    if (this.stream) {
      this._tracks(true);
      this.enabled = true;
      this.muted = false;
      this.error = null;
      this._hideBanner();
      this._emit();
      return { ok: true };
    }
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (err) {
      const name = (err && err.name) || '';
      const denied = name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError';
      this._fail(denied ? 'denied' : 'unavailable');
      return { ok: false, reason: denied ? 'denied' : 'unavailable', error: err };
    }
    this.enabled = true;
    this.muted = false;
    this.error = null;
    this._hideBanner();
    this._emit();
    // peers that were already connected get a call now
    for (const id of this.peers.keys()) this.call(id);
    return { ok: true };
  }

  mute() {
    this._tracks(false);
    this.muted = true;
    this._emit();
  }

  unmute() {
    if (!this.stream) return this.enable();
    this._tracks(true);
    this.muted = false;
    this._emit();
    return Promise.resolve({ ok: true });
  }

  toggle() {
    return this.muted || !this.stream ? this.unmute() : (this.mute(), Promise.resolve({ ok: true }));
  }

  /** Release the mic and hang up on everyone. The kit is reusable afterwards. */
  disable() {
    for (const id of [...this.peers.keys()]) this.drop(id);
    if (this.stream) for (const t of this.stream.getTracks()) t.stop();
    this.stream = null;
    this.enabled = false;
    this.muted = false;
    this._emit();
  }

  _tracks(on) {
    if (!this.stream) return;
    for (const t of this.stream.getAudioTracks()) t.enabled = on;
  }

  // ------------------------------------------------------------------ calling

  // Two peers can offer at the same instant (both just turned the mic on). One of
  // them has to give way, and both sides must agree on which: the one with the
  // smaller id. Without a selfId we cannot break the tie, so both give way and the
  // call never connects.
  _polite(c, from, theirSdp) {
    const me = typeof this.selfId === 'function' ? this.selfId() : this.selfId;
    if (me != null) {
      const polite = String(me) >= String(from);
      console.log('[voice-kit] glare: me=' + me + ' them=' + from + ' role=' + (polite ? 'polite' : 'impolite'));
      return polite;
    }
    // no selfId: break the tie on the SDP session ids, which both sides can see and
    // which are unique, so the two peers always reach the same verdict
    const mine = sessionId(c.pc.localDescription && c.pc.localDescription.sdp);
    const theirs = sessionId(theirSdp && theirSdp.sdp);
    if (!mine || !theirs) return true;
    const polite = mine >= theirs;
    console.log('[voice-kit] glare (no selfId): me=' + mine + ' them=' + theirs + ' role=' + (polite ? 'polite' : 'impolite'));
    return polite;
  }

  _conn(id) {
    let c = this.peers.get(id);
    if (c) return c;
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const audio = document.createElement('audio');
    audio.autoplay = true;
    audio.setAttribute('playsinline', '');
    audio.style.display = 'none';
    this.audioRoot.appendChild(audio);
    c = { pc, audio, makingOffer: false, pending: [] };
    this.peers.set(id, c);
    pc.onicecandidate = (e) => {
      if (e.candidate) this.send(id, { t: 'voice-ice', candidate: iceOut(e.candidate) });
    };
    pc.ontrack = (e) => {
      const stream = e.streams && e.streams[0];
      if (!stream) return;
      c.audio.srcObject = stream;
      c.audio.play().catch(() => {});
      this._emit();
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        // keep the entry so a later call can reuse the same peer id
        this._emit();
      }
    };
    if (this.stream) for (const t of this.stream.getAudioTracks()) pc.addTrack(t, this.stream);
    this._emit();
    return c;
  }

  /** Offer a call to one peer. Call this when a peer joins, or when you enable the mic. */
  async call(id) {
    try {
      await this._call(id);
    } catch (err) {
      console.warn('[voice-kit] call', err && err.message);
    }
  }

  async _call(id) {
    const c = this._conn(id);
    if (c.makingOffer || c.pc.signalingState !== 'stable') return; // an offer is already in flight
    c.makingOffer = true;
    try {
      const offer = await c.pc.createOffer();
      // the other side's offer may have landed while we were building ours, in which
      // case ours is stale and setting it would throw
      if (c.pc.signalingState !== 'stable') return;
      await c.pc.setLocalDescription(offer);
      this.send(id, { t: 'voice-offer', sdp: sdpOut(c.pc.localDescription) });
    } finally {
      c.makingOffer = false;
    }
  }

  /** Hand every signalling message you receive to this. Unknown messages are ignored. */
  async handle(from, msg) {
    if (!msg || typeof msg.t !== 'string' || msg.t.indexOf('voice-') !== 0) return;
    try {
      if (msg.t === 'voice-offer') {
        const c = this._conn(from);
        const collision = c.makingOffer || c.pc.signalingState !== 'stable';
        if (collision && !this._polite(c, from, msg.sdp)) return; // our offer wins; theirs is ignored
        if (collision) await c.pc.setLocalDescription({ type: 'rollback' });
        await c.pc.setRemoteDescription(msg.sdp);
        if (this.stream) {
          const senders = c.pc.getSenders();
          for (const t of this.stream.getAudioTracks()) {
            if (!senders.some((s) => s.track === t)) c.pc.addTrack(t, this.stream);
          }
        }
        await this._flushIce(c);
        const answer = await c.pc.createAnswer();
        await c.pc.setLocalDescription(answer);
        this.send(from, { t: 'voice-answer', sdp: sdpOut(c.pc.localDescription) });
      } else if (msg.t === 'voice-answer') {
        const c = this.peers.get(from);
        if (c && c.pc.signalingState === 'have-local-offer') {
          await c.pc.setRemoteDescription(msg.sdp);
          await this._flushIce(c);
        }
      } else if (msg.t === 'voice-ice') {
        // candidates can arrive before the description they belong to; hold them
        const c = this._conn(from);
        if (!c.pc.remoteDescription) c.pending.push(msg.candidate);
        else await c.pc.addIceCandidate(msg.candidate);
      } else if (msg.t === 'voice-bye') {
        this.drop(from);
      }
    } catch (err) {
      // a late or duplicate candidate, or a peer that vanished mid-handshake
      console.warn('[voice-kit] signal', msg.t, err && err.message);
    }
  }

  async _flushIce(c) {
    const queued = c.pending.splice(0);
    for (const cand of queued) {
      try {
        await c.pc.addIceCandidate(cand);
      } catch (e) {
        /* a candidate for a description that never arrived */
      }
    }
  }

  /** Hang up on one peer and tell them. */
  drop(id) {
    const c = this.peers.get(id);
    if (!c) return;
    try {
      this.send(id, { t: 'voice-bye' });
    } catch (e) {
      /* channel already gone */
    }
    try {
      c.pc.close();
    } catch (e) {
      /* already closed */
    }
    c.audio.srcObject = null;
    c.audio.remove();
    this.peers.delete(id);
    this._emit();
  }

  // ------------------------------------------------------------------ banner

  /** Small fixed banner, no CSS needed. Returns the element. */
  banner(text, ms = 6000) {
    if (!this.showBanner) return null;
    if (!this._bannerEl) {
      const el = document.createElement('div');
      el.setAttribute('role', 'status');
      el.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:18px', 'transform:translateX(-50%)',
        'max-width:min(90vw,420px)', 'padding:10px 14px', 'border-radius:12px',
        'background:rgba(24,24,26,.92)', 'color:#f2f2f4', 'font:14px/1.35 system-ui,sans-serif',
        'box-shadow:0 6px 24px rgba(0,0,0,.35)', 'z-index:2147483000', 'text-align:center',
        'pointer-events:none', 'opacity:0', 'transition:opacity .18s ease',
      ].join(';');
      this.bannerRoot.appendChild(el);
      this._bannerEl = el;
    }
    this._bannerEl.textContent = text;
    this._bannerEl.style.opacity = '1';
    clearTimeout(this._bannerTimer);
    if (ms > 0) this._bannerTimer = setTimeout(() => this._hideBanner(), ms);
    return this._bannerEl;
  }

  _hideBanner() {
    clearTimeout(this._bannerTimer);
    if (this._bannerEl) this._bannerEl.style.opacity = '0';
  }

  _fail(reason) {
    this.error = reason;
    const text =
      reason === 'denied'
        ? 'Microphone blocked. Allow it in the address bar, then press the mic again.'
        : reason === 'unsupported'
        ? 'Voice chat is not available in this browser.'
        : 'No microphone found. Voice chat is off.';
    this.banner(text, 8000);
    this._emit();
  }

  /**
   * Optional: wire an existing button to the mic. Click toggles mute; the button
   * gets data-state="off" | "on" | "muted" and aria-pressed.
   */
  bindButton(el) {
    if (!el) return;
    const paint = (s) => {
      const st = !s.enabled ? 'off' : s.muted ? 'muted' : 'on';
      el.setAttribute('data-state', st);
      el.setAttribute('aria-pressed', st === 'on' ? 'true' : 'false');
    };
    paint(this.state());
    el.addEventListener('click', async () => {
      if (!this.enabled) {
        const r = await this.enable();
        paint(this.state());
        if (!r.ok) return;
      } else {
        await this.toggle();
        paint(this.state());
      }
    });
    this.onChange = ((prev) => (s) => {
      paint(s);
      if (prev) prev(s);
    })(this.onChange);
  }
}

export default VoiceKit;
