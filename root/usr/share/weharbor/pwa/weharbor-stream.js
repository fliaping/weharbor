// WeHarbor stream guard and adaptive picture quality for the Selkies 2.0 client.
// Loaded (not deferred) before the Selkies core so it can fix persisted settings first.
//
// 1. JPEG is never sticky. Upstream pins `<prefix>_encoder=jpeg` in localStorage after
//    three fatal decoder errors (and keeps it forever, since the server lists jpeg as
//    allowed). Here a browser that can decode video gets the server's video encoder back:
//    right away for a stale pin, after a cool-down (15 min, doubling) for a fresh crash pin.
//    When JPEG is really needed (no WebCodecs, HTTP) a banner says why.
// 2. Picture quality follows the network: with "自动" a small controller reads the round
//    trip and throttle state Selkies reports and steps framerate / CRF / bitrate.
(() => {
  'use strict';
  const PREFIX = (location.origin + location.pathname).replace(/[^a-zA-Z0-9._-]/g, '_');
  const KEY = {
    encoder: PREFIX + '_encoder', crash: PREFIX + '_crash_count',
    hold: 'weharbor-jpeg-hold-until', strikes: 'weharbor-jpeg-strikes', mode: 'weharbor-stream-quality',
  };
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, String(v)); } catch {} },
    del: (k) => { try { localStorage.removeItem(k); } catch {} },
  };
  const HOLD_BASE_MS = 15 * 60 * 1000, HOLD_MAX_MS = 24 * 60 * 60 * 1000;

  // Pure: what to do with the persisted encoder before the core reads it.
  function encoderPolicy({secure, webcodecs, stored, crashCount, holdUntil, strikes, now}) {
    if (!secure) return {action: 'none', reason: 'insecure'};
    if (!webcodecs) return {action: 'none', reason: 'no-webcodecs'};
    if (stored !== 'jpeg') {
      // Upstream clears its crash count after a minute of healthy video: forgive old strikes.
      return {action: holdUntil || (strikes && crashCount == null) ? 'clear' : 'none', reason: 'video'};
    }
    if (holdUntil && now < holdUntil) return {action: 'keep', reason: 'decoder-crash', holdUntil};
    if (!holdUntil && crashCount === '0') {
      const n = (strikes || 0) + 1;
      const until = now + Math.min(HOLD_BASE_MS * 2 ** (n - 1), HOLD_MAX_MS);
      return {action: 'hold', reason: 'decoder-crash', holdUntil: until, strikes: n};
    }
    return {action: 'restore', reason: 'restored'};
  }

  // Quality ladder (index 0 = best). jpeg_quality covers a browser stuck on JPEG.
  const LEVELS = [
    {name: '超清', framerate: 60, video_crf: 20, video_bitrate: 12000, jpeg_quality: 80},
    {name: '高清', framerate: 60, video_crf: 24, video_bitrate: 8000, jpeg_quality: 65},
    {name: '均衡', framerate: 30, video_crf: 28, video_bitrate: 4000, jpeg_quality: 50},
    {name: '流畅', framerate: 24, video_crf: 33, video_bitrate: 2000, jpeg_quality: 40},
    {name: '省流', framerate: 15, video_crf: 38, video_bitrate: 1000, jpeg_quality: 30},
  ];
  const MODES = {
    auto: {label: '自动', hint: '按网络自动调整', level: null},
    high: {label: '高清', hint: '60 fps · 画质优先', level: 0},
    balanced: {label: '均衡', hint: '30 fps', level: 2},
    smooth: {label: '流畅', hint: '15 fps · 弱网省流', level: 4},
  };
  const AUTO_START = 1, BAD_SAMPLES = 3, GOOD_SAMPLES = 20, DOWN_GAP_MS = 6000, UP_GAP_MS = 30000;

  // Pure: one controller step. `sample` = {t, rtt, throttled, encodeMs}.
  // Selkies' rtt_ms is a smoothed round trip of frame acks: it only moves while frames flow,
  // so a value repeated for 3 s (idle desktop) counts as unknown, and 0 means no sample yet.
  function adapt(state, sample) {
    const s = {...state, rtts: [...(state.rtts || [])]};
    s.same = sample.rtt > 0 && sample.rtt === s.lastRtt ? (s.same || 0) + 1 : 0;
    s.lastRtt = sample.rtt;
    const rtt = sample.rtt > 0 && s.same < 3 ? sample.rtt : 0;
    if (rtt && s.same === 0) { s.rtts.push(rtt); if (s.rtts.length > 60) s.rtts.shift(); }
    const base = s.rtts.length ? Math.min(...s.rtts) : 0;
    const fps = LEVELS[s.level].framerate;
    const cpuBound = sample.encodeMs > 0 && sample.encodeMs > 0.85 * (1000 / fps);
    const congested = !!sample.throttled || (rtt > 0 && rtt > Math.max(250, base + 150));
    const upFps = LEVELS[Math.max(0, s.level - 1)].framerate;
    const calm = !sample.throttled && (!rtt || (rtt < 200 && rtt <= base + 50)) &&
      !(sample.encodeMs > 0.5 * (1000 / upFps));
    s.bad = congested || cpuBound ? (s.bad || 0) + 1 : 0;
    s.good = calm ? (s.good || 0) + 1 : 0;
    const since = sample.t - (s.changedAt || 0);
    const need = GOOD_SAMPLES * (s.backoff || 1);
    if (s.bad >= BAD_SAMPLES && since >= DOWN_GAP_MS && s.level < LEVELS.length - 1) {
      // A drop soon after a step up means that step was too much: wait longer next time.
      if (s.lastUp && sample.t - s.lastUp < 60000) s.backoff = Math.min((s.backoff || 1) * 2, 8);
      s.lastUp = 0; s.lastDown = sample.t;
      s.level += 1; s.changedAt = sample.t; s.bad = 0; s.good = 0;
      s.why = cpuBound && !congested ? 'encoder' : 'network';
    } else if (s.good >= need && since >= UP_GAP_MS && s.level > 0) {
      // Five quiet minutes since the last drop: the link is fine again, forget the back-off.
      if (s.lastDown && sample.t - s.lastDown > 300000) s.backoff = 1;
      s.level -= 1; s.changedAt = sample.t; s.lastUp = sample.t; s.good = 0; s.why = 'recovered';
    }
    return s;
  }

  const logic = {encoderPolicy, adapt, LEVELS, MODES, KEY, PREFIX};
  const api = globalThis.WeHarborStream = {logic, listeners: new Set()};

  // ---- 1. encoder guard (runs now, before the Selkies core) -------------------------------
  const secure = !!globalThis.isSecureContext;
  const webcodecs = typeof globalThis.VideoDecoder === 'function';
  const decision = encoderPolicy({
    secure, webcodecs, stored: store.get(KEY.encoder), crashCount: store.get(KEY.crash),
    holdUntil: Number(store.get(KEY.hold)) || 0, strikes: Number(store.get(KEY.strikes)) || 0, now: Date.now(),
  });
  if (decision.action === 'restore') {
    store.del(KEY.encoder); store.del(KEY.hold);
    store.set(KEY.crash, '0'); // unproven until upstream clears it after a healthy minute
    console.info('[WeHarbor] Persisted JPEG encoder dropped; using the server video encoder.');
  } else if (decision.action === 'hold') {
    store.set(KEY.hold, decision.holdUntil); store.set(KEY.strikes, decision.strikes);
    console.warn('[WeHarbor] Video decoding failed repeatedly; JPEG until', new Date(decision.holdUntil).toLocaleString());
  } else if (decision.action === 'clear') {
    store.del(KEY.hold);
    if (store.get(KEY.crash) == null) store.del(KEY.strikes);
  }
  api.guard = decision;

  const ctl = {mode: MODES[store.get(KEY.mode)] ? store.get(KEY.mode) : 'auto', level: AUTO_START, applied: null,
    state: {level: AUTO_START}, sample: null};

  const currentEncoder = () => store.get(KEY.encoder) || (globalThis.stream_client && globalThis.stream_client.codec) || '';
  const jpegReason = () => {
    if (!secure) return 'insecure';
    if (!webcodecs) return 'no-webcodecs';
    if (currentEncoder() !== 'jpeg') return '';
    return Number(store.get(KEY.hold)) > Date.now() ? 'decoder-crash' : 'no-decoder';
  };
  const status = () => {
    const info = globalThis.stream_info || null;
    const level = LEVELS[ctl.level];
    return {
      mode: ctl.mode, modeLabel: MODES[ctl.mode].label, level: ctl.level, levelName: level.name,
      framerate: level.framerate, encoder: currentEncoder() || 'h264enc', jpeg: jpegReason(),
      holdUntil: Number(store.get(KEY.hold)) || 0, why: ctl.state.why || '',
      rtt: ctl.sample ? ctl.sample.rtt : null, throttled: ctl.sample ? ctl.sample.throttled : false,
      codec: info && info.codec ? String(info.codec).toUpperCase() : '',
      engine: info ? info.encoder || '' : '', hardware: info ? !!info.hardware : null,
    };
  };
  const emit = () => { const s = status(); for (const fn of api.listeners) { try { fn(s); } catch {} } };

  const post = (data) => { try { globalThis.postMessage(data, location.origin); } catch {} };
  const coreReady = () => typeof globalThis.stream_stats === 'object' && globalThis.stream_stats !== null;
  const apply = (index, force = false) => {
    ctl.level = index;
    if (!force && ctl.applied === index) return;
    if (!coreReady()) return; // retried by the tick
    const {framerate, video_crf, video_bitrate, jpeg_quality} = LEVELS[index];
    post({type: 'settings', settings: {framerate, video_crf, video_bitrate, jpeg_quality}});
    ctl.applied = index;
    emit();
  };
  api.status = status;
  api.subscribe = (fn) => { api.listeners.add(fn); return () => api.listeners.delete(fn); };
  api.getMode = () => ctl.mode;
  api.setMode = (mode) => {
    if (!MODES[mode]) return;
    ctl.mode = mode; store.set(KEY.mode, mode);
    const target = mode === 'auto' ? AUTO_START : MODES[mode].level;
    ctl.state = {level: target, changedAt: Date.now()};
    apply(target, true);
    emit();
  };
  api.retryVideo = () => {
    store.del(KEY.hold); store.del(KEY.encoder); store.set(KEY.crash, '0');
    location.reload();
  };

  const tick = () => {
    if (!coreReady()) return;
    if (ctl.applied === null) apply(ctl.mode === 'auto' ? ctl.state.level : MODES[ctl.mode].level, true);
    if (document.visibilityState !== 'visible') return;
    // Ask Selkies for its per-second numbers (rtt_ms, throttled, encode_ms).
    if (ctl.mode === 'auto' && !globalThis.stream_stats.open) post({type: 'statsOpen', open: true});
    const latest = globalThis.stream_stats.latest;
    if (!latest || !latest.t || Date.now() - latest.t > 3000 || latest.t === ctl.lastT) { emit(); return; }
    ctl.lastT = latest.t;
    // The client sample is refreshed every second; the server half (rtt_ms, throttled) rides the
    // same WebSocket as the video and drops out when it is older than 3 s, i.e. the link is stalled.
    const serverPart = 'rtt_ms' in latest;
    if (serverPart) ctl.hadServer = true;
    const stalled = !serverPart && ctl.hadServer;
    ctl.sample = {t: Date.now(), rtt: Number(latest.rtt_ms) || 0, throttled: !!latest.throttled || stalled,
      encodeMs: Number(latest.encode_ms) || 0, stalled};
    if (ctl.mode === 'auto') {
      ctl.state = adapt({...ctl.state, level: ctl.level}, ctl.sample);
      if (ctl.state.level !== ctl.level) {
        console.info('[WeHarbor] Picture quality ->', LEVELS[ctl.state.level].name, '(' + ctl.state.why + ')', ctl.sample);
        apply(ctl.state.level);
      }
    }
    emit();
  };
  if (typeof setInterval === 'function' && typeof document !== 'undefined') setInterval(tick, 1000);

  // ---- banner when the stream is (or must be) on JPEG -------------------------------------
  const TEXT = {
    'insecure': '当前是 HTTP 连接，浏览器禁止视频解码（WebCodecs 需要安全连接）。请改用 HTTPS 地址（默认端口 3001）或 Tailscale / Cloudflare Tunnel 访问。',
    'no-webcodecs': '此浏览器不支持 WebCodecs 视频解码，只能使用 JPEG，画面会更卡。建议使用最新版 Chrome、Edge 或 Safari 16.4+。',
    'decoder-crash': '视频解码连续出错，已临时改用 JPEG。',
    'no-decoder': '此浏览器无法解码服务器提供的视频编码，已退回 JPEG。',
  };
  let banner = null, dismissed = '';
  const renderBanner = (s) => {
    const reason = s.jpeg;
    if (!reason || dismissed === reason) { if (banner) banner.hidden = true; return; }
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'weharbor-stream-hint';
      banner.setAttribute('role', 'status');
      banner.style.cssText = 'position:fixed;left:50%;top:calc(var(--wh-top,0px) + 10px);transform:translateX(-50%);z-index:2147483020;' +
        'max-width:min(640px,calc(100vw - 24px));display:flex;gap:10px;align-items:center;padding:9px 12px;border-radius:10px;' +
        'font:13px/1.45 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#3b2a00;background:#fff4d6;' +
        'border:1px solid #f0c75e;box-shadow:0 6px 24px rgba(0,0,0,.18)';
      banner.innerHTML = '<span data-text style="flex:1"></span>' +
        '<button type="button" data-retry style="border:0;border-radius:7px;padding:4px 10px;background:#c98a00;color:#fff;cursor:pointer;font:inherit">重试视频</button>' +
        '<button type="button" data-close aria-label="关闭" style="border:0;background:none;cursor:pointer;font:16px/1 inherit;color:inherit">×</button>';
      for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup', 'wheel', 'touchstart', 'touchend']) {
        banner.addEventListener(type, (event) => event.stopPropagation());
      }
      banner.addEventListener('click', (event) => {
        if (event.target.closest('[data-retry]')) api.retryVideo();
        else if (event.target.closest('[data-close]')) { dismissed = banner.dataset.reason; banner.hidden = true; }
      });
      document.body.appendChild(banner);
    }
    let text = TEXT[reason];
    if (reason === 'decoder-crash' && s.holdUntil) text += '约 ' + Math.max(1, Math.round((s.holdUntil - Date.now()) / 60000)) + ' 分钟后自动恢复视频编码。';
    banner.dataset.reason = reason;
    banner.querySelector('[data-text]').textContent = text;
    banner.querySelector('[data-retry]').hidden = reason === 'insecure' || reason === 'no-webcodecs';
    banner.hidden = false;
  };
  api.subscribe(renderBanner);
  if (typeof document !== 'undefined' && document.addEventListener) {
    const first = () => setTimeout(() => renderBanner(status()), 1500);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', first, {once: true});
    else first();
  }
})();
