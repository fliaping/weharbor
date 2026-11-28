// Behavior checks for the JPEG guard and the adaptive-quality controller (weharbor-stream.js).
const fs = require("node:fs");
const vm = require("node:vm");
const assert = require("node:assert/strict");

const load = ({secure = true, webcodecs = true, store = {}} = {}) => {
  const context = {
    isSecureContext: secure, location: {origin: "https://nas:3001", pathname: "/", reload: () => {}},
    localStorage: {getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; }},
    console: {info() {}, warn() {}, log() {}},
  };
  if (webcodecs) context.VideoDecoder = function VideoDecoder() {};
  context.globalThis = context;
  vm.runInNewContext(fs.readFileSync(process.argv[2], "utf8"), context);
  return {api: context.WeHarborStream, store};
};
const P = "https___nas_3001_";
const enc = P + "_encoder", crash = P + "_crash_count";

// Prefix matches Selkies' ge(): origin+pathname with non [A-Za-z0-9._-] replaced by "_".
assert.equal(load().api.logic.PREFIX, P);

// Stale sticky JPEG (old crash fallback, since healed) -> dropped before the core reads it.
let r = load({store: {[enc]: "jpeg"}});
assert.equal(r.api.guard.action, "restore");
assert.equal(r.store[enc], undefined);
assert.equal(r.store[crash], "0");

// Fresh crash fallback (upstream writes crash_count "0" with jpeg) -> hold 15 min, then retry.
r = load({store: {[enc]: "jpeg", [crash]: "0"}});
assert.equal(r.api.guard.action, "hold");
assert.equal(r.store[enc], "jpeg");
const until = Number(r.store["weharbor-jpeg-hold-until"]);
assert.ok(until - Date.now() > 14 * 60e3 && until - Date.now() <= 15 * 60e3);
assert.equal(r.store["weharbor-jpeg-strikes"], "1");
// Reload during the hold keeps JPEG.
r = load({store: r.store});
assert.equal(r.api.guard.action, "keep");
// Hold expired -> video again.
r.store["weharbor-jpeg-hold-until"] = String(Date.now() - 1);
r = load({store: r.store});
assert.equal(r.api.guard.action, "restore");
assert.equal(r.store[enc], undefined);

// Second crash doubles the hold; a healthy run (upstream removes crash_count) forgives strikes.
const {encoderPolicy} = r.api.logic;
const second = encoderPolicy({secure: true, webcodecs: true, stored: "jpeg", crashCount: "0", holdUntil: 0, strikes: 1, now: 0});
assert.equal(second.holdUntil, 30 * 60e3);
assert.equal(encoderPolicy({secure: true, webcodecs: true, stored: "jpeg", crashCount: "0", holdUntil: 0, strikes: 20, now: 0}).holdUntil, 24 * 3600e3);
r = load({store: {"weharbor-jpeg-strikes": "2", [enc]: "h264enc"}});
assert.equal(r.api.guard.action, "clear");
assert.equal(r.store["weharbor-jpeg-strikes"], undefined);
assert.equal(r.store[enc], "h264enc", "a video encoder choice is never touched");

// No WebCodecs / HTTP: JPEG is genuinely needed, nothing is changed.
assert.equal(load({webcodecs: false, store: {[enc]: "jpeg"}}).api.guard.reason, "no-webcodecs");
assert.equal(load({secure: false, store: {[enc]: "jpeg"}}).api.guard.reason, "insecure");
assert.equal(load({webcodecs: false, store: {[enc]: "jpeg"}}).store[enc], "jpeg");

// Adaptive controller.
const {adapt, LEVELS, MODES} = r.api.logic;
assert.deepEqual(Object.keys(MODES), ["auto", "high", "balanced", "smooth"]);
for (let i = 1; i < LEVELS.length; i++) {
  assert.ok(LEVELS[i].framerate <= LEVELS[i - 1].framerate && LEVELS[i].video_crf > LEVELS[i - 1].video_crf);
  assert.ok(LEVELS[i].video_bitrate < LEVELS[i - 1].video_bitrate);
}
let s = {level: 1};
let t = 100000;
const feed = (n, sample, jitter = true) => { for (let i = 0; i < n; i++) { t += 1000;
  s = adapt(s, {t, ...sample, rtt: sample.rtt && jitter ? sample.rtt + (i % 3) * 0.1 : sample.rtt}); } };
feed(30, {rtt: 20});                          // calm LAN: 20 ms
assert.equal(s.level, 0, "steps up after a calm stretch");
feed(2, {rtt: 400});
assert.equal(s.level, 0, "two bad seconds are not enough");
feed(1, {rtt: 400});
assert.equal(s.level, 1, "three bad seconds step down");
assert.equal(s.why, "network");
feed(3, {rtt: 400});
assert.equal(s.level, 1, "at least 6 s between downgrades");
feed(3, {rtt: 400});
assert.equal(s.level, 2);
feed(10, {rtt: 20, throttled: true});
assert.ok(s.level >= 3, "server backpressure counts as congestion");
const worst = s.level;
assert.equal(s.backoff, 2, "a drop right after stepping up doubles the next wait");
feed(39, {rtt: 20});
assert.equal(s.level, worst, "backed-off controller waits 40 calm seconds");
feed(1, {rtt: 20});
assert.equal(s.level, worst - 1, "recovers when the link is calm again");
// High but stable base latency (e.g. 180 ms over a relay) is not congestion.
s = {level: 1}; feed(40, {rtt: 180});
assert.ok(s.level <= 1, "stable relay latency never steps down");
// Encoder that cannot keep up at 60 fps (software x264 on a weak CPU).
s = {level: 0}; feed(4, {rtt: 10, encodeMs: 25});
assert.equal(s.level, 1); assert.equal(s.why, "encoder");
// A frozen rtt (idle desktop: no frames, no new acks) is not evidence of congestion:
// after a drop, an idle link recovers instead of staying on the lowest rung forever.
s = {level: 2}; feed(5, {rtt: 20}); feed(10, {rtt: 480});
const dropped = s.level;
assert.ok(dropped >= 3, "dropped to " + dropped);
feed(80, {rtt: 461.3}, false);
assert.ok(s.level < dropped, "stale rtt lets the controller climb back");
// Never leaves the ladder.
s = {level: LEVELS.length - 1}; feed(30, {rtt: 900});
assert.equal(s.level, LEVELS.length - 1);
console.log("stream logic ok");
