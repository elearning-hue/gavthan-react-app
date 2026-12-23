// ============================================================================
// optical.js — smoked-optical-glass controls as Web Components. No dependencies.
//
//   <theme-switch value="light|dark">   'change' event, detail.value = 'light' | 'dark'
//   <lang-switch value="en|mr">         'change' event, detail.value = 'en' | 'mr'
//   (both switches take size="sm" for the compact header size)
//   <color-pipette value="amber">       'change' event, detail.value = pigment key
//
// They animate with requestAnimationFrame only while something is moving.
// ============================================================================

/** The four pigments the app offers. Amber is the default. */
export var PIGMENTS = [
  { k: 'sky', n: 'Sky', hex: '#0EA5E9' },
  { k: 'violet', n: 'Violet', hex: '#8B5CF6' },
  { k: 'coral', n: 'Coral', hex: '#F2665A' },
  { k: 'amber', n: 'Amber', hex: '#F59E0B' }
];

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function lerp(a, b, u) { return a + (b - a) * u; }
function easeInOut(u) { return u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2; }
function rgbOf(hex) { var n = parseInt(hex.slice(1), 16); return [n >> 16, n >> 8 & 255, n & 255]; }
function mix(a, b, u) {
  var x = rgbOf(a), y = rgbOf(b);
  return 'rgb(' + Math.round(lerp(x[0], y[0], u)) + ',' + Math.round(lerp(x[1], y[1], u)) + ',' + Math.round(lerp(x[2], y[2], u)) + ')';
}
function reducedMotion() { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }

// ── Optical switch (base) ──────────────────────────────────────────────────
// A smoked-glass capsule with a crystal thumb. Tap, drag or flick it; both stretch
// with spring velocity and squash at the ends. Subclasses supply the two states, the
// two internal caustics and the emblem. size="sm" gives the compact header size.
var SIZES = {
  md: { w: 84, h: 44, thumb: 36, pad: 4, icon: 24 },
  sm: { w: 60, h: 32, thumb: 26, pad: 3, icon: 18 }
};
var SW_K = 420, SW_C = 26; // spring: a little underdamped, so the thumb lands like mercury

/** Two circles A minus B as an SVG path (a crescent), or the whole A when they don't touch. */
export function crescentPath(ax, ay, ra, bx, by, rb) {
  var dx = bx - ax, dy = by - ay, d = Math.sqrt(dx * dx + dy * dy);
  var circle = 'M' + (ax - ra) + ' ' + ay + 'a' + ra + ' ' + ra + ' 0 1 0 ' + 2 * ra + ' 0a' + ra + ' ' + ra + ' 0 1 0 ' + -2 * ra + ' 0Z';
  if (d >= ra + rb - 1e-6) return circle;
  if (d + ra <= rb) return '';
  var th = Math.atan2(dy, dx);
  var al = Math.acos(clamp((d * d + ra * ra - rb * rb) / (2 * d * ra), -1, 1));
  var be = Math.acos(clamp((d * d + rb * rb - ra * ra) / (2 * d * rb), -1, 1));
  var p1 = [ax + ra * Math.cos(th + al), ay + ra * Math.sin(th + al)];
  var p2 = [ax + ra * Math.cos(th - al), ay + ra * Math.sin(th - al)];
  var f = function (v) { return v.toFixed(3); };
  return 'M' + f(p1[0]) + ' ' + f(p1[1])
    + 'A' + ra + ' ' + ra + ' 0 ' + (al < Math.PI / 2 ? 1 : 0) + ' 1 ' + f(p2[0]) + ' ' + f(p2[1])
    + 'A' + rb + ' ' + rb + ' 0 ' + (be > Math.PI / 2 ? 1 : 0) + ' 0 ' + f(p1[0]) + ' ' + f(p1[1]) + 'Z';
}

function sizeCss(name, d) {
  var sel = name === 'md' ? ':host' : ':host([size="' + name + '"])';
  return sel + '{width:' + d.w + 'px;height:' + d.h + 'px;border-radius:' + d.h / 2 + 'px}'
    + sel + ' .cap{border-radius:' + d.h / 2 + 'px}'
    + sel + ' .thumb svg{width:' + d.icon + 'px;height:' + d.icon + 'px;margin:' + -d.icon / 2 + 'px 0 0 ' + -d.icon / 2 + 'px}';
}
var SWITCH_CSS = ':host{display:inline-block;position:relative;cursor:pointer;'
  + 'touch-action:pan-y;-webkit-tap-highlight-color:transparent;outline:none;vertical-align:middle;flex-shrink:0}'
  + sizeCss('md', SIZES.md) + sizeCss('sm', SIZES.sm)
  + ':host(:focus-visible){box-shadow:0 0 0 3px var(--ring-color,rgba(120,140,255,.55))}'
  // Smoked optical glass body
  + '.cap{position:absolute;inset:0;overflow:hidden;background:rgba(14,16,22,.78);'
  + 'box-shadow:inset 0 1px 0 rgba(255,255,255,.16),inset 0 -1px 0 rgba(0,0,0,.55),inset 0 0 0 1px rgba(255,255,255,.07),0 1px 2px rgba(0,0,0,.25),0 6px 16px rgba(0,0,0,.18);will-change:transform}'
  // Internal caustics: light pooling inside the glass (one per state)
  + '.ca{position:absolute;inset:-30%;pointer-events:none;mix-blend-mode:screen}'
  // Crystal thumb (one tint per state)
  + '.thumb{position:absolute;left:0;top:0;overflow:hidden;will-change:transform,width,height;'
  + 'box-shadow:inset 0 1px 1px rgba(255,255,255,.95),inset 0 -2px 4px rgba(0,0,0,.22),0 2px 3px rgba(0,0,0,.3),0 6px 12px rgba(0,0,0,.25)}'
  + '.tl{position:absolute;inset:0}'
  + '.thumb svg{position:absolute;left:50%;top:50%;overflow:visible}';

class OpticalSwitch extends HTMLElement {
  static get observedAttributes() { return ['value']; }
  constructor() {
    super();
    var spec = this.constructor.spec;
    var root = this.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>' + SWITCH_CSS + spec.css + '</style>'
      + '<div class="cap"><div class="ca a"></div><div class="ca b"></div></div>'
      + '<div class="thumb"><div class="tl ta"></div><div class="tl tb"></div>' + spec.emblem + '</div>';
    this._spec = spec;
    this._cap = root.querySelector('.cap');
    this._caA = root.querySelector('.ca.a'); this._caB = root.querySelector('.ca.b');
    this._thumb = root.querySelector('.thumb');
    this._tA = root.querySelector('.ta'); this._tB = root.querySelector('.tb');
    this._em = spec.bind(root);
    this._x = 0; this._v = 0; this._to = 0; this._raf = 0; this._last = 0; this._drag = null; this._dragged = false;
    this._tick = this._tick.bind(this);
    this._onDown = this._onDown.bind(this); this._onMove = this._onMove.bind(this); this._onUp = this._onUp.bind(this);
    this._onKey = this._onKey.bind(this); this._onClick = this._onClick.bind(this);
  }
  get _d() { return SIZES[this.getAttribute('size')] || SIZES.md; }
  connectedCallback() {
    this.setAttribute('role', 'switch');
    if (!this.hasAttribute('tabindex')) this.tabIndex = 0;
    this._to = this.getAttribute('value') === this._spec.states[1] ? 1 : 0;
    this._x = this._to; this._v = 0;
    this.setAttribute('aria-checked', String(!!this._to));
    this.addEventListener('pointerdown', this._onDown);
    this.addEventListener('keydown', this._onKey);
    this.addEventListener('click', this._onClick);
    this._render();
  }
  disconnectedCallback() {
    cancelAnimationFrame(this._raf); this._raf = 0;
    this.removeEventListener('pointerdown', this._onDown);
    this.removeEventListener('keydown', this._onKey);
    this.removeEventListener('click', this._onClick);
  }
  attributeChangedCallback(name, old, val) {
    var to = val === this._spec.states[1] ? 1 : 0;
    if (to !== this._to && !this._drag) { this._to = to; this.setAttribute('aria-checked', String(!!to)); this._kick(); }
  }
  get value() { return this._spec.states[this._to]; }
  set value(v) { this.setAttribute('value', v === this._spec.states[1] ? v : this._spec.states[0]); }

  _set(to) {
    if (to === this._to) { this._kick(); return; }
    this._to = to;
    this.setAttribute('aria-checked', String(!!to));
    this.setAttribute('value', this._spec.states[to]);
    this._kick();
    this.dispatchEvent(new CustomEvent('change', { bubbles: true, composed: true, detail: { value: this.value } }));
  }
  _kick() {
    if (reducedMotion()) { this._x = this._to; this._v = 0; this._render(); return; }
    if (!this._raf) { this._last = 0; this._raf = requestAnimationFrame(this._tick); }
  }
  _tick(ts) {
    var dt = this._last ? Math.min(0.05, (ts - this._last) / 1000) : 1 / 60; this._last = ts;
    if (!this._drag) {
      var n = Math.max(1, Math.ceil(dt * 240)), h = dt / n;
      for (var i = 0; i < n; i++) { this._v += (-SW_K * (this._x - this._to) - SW_C * this._v) * h; this._x += this._v * h; }
      if (Math.abs(this._x - this._to) < 1e-4 && Math.abs(this._v) < 1e-3) { this._x = this._to; this._v = 0; }
    }
    this._render();
    this._raf = (this._drag || this._x !== this._to || this._v) ? requestAnimationFrame(this._tick) : 0;
  }
  // Taps arrive as clicks (so do screen-reader activations); a drag swallows the click it ends with.
  _onClick() {
    if (this._dragged) { this._dragged = false; return; }
    this._set(this._to ? 0 : 1);
  }
  _onKey(e) {
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); this._set(this._to ? 0 : 1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); this._set(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); this._set(0); }
  }
  _onDown(e) {
    if (e.button && e.button !== 0) return;
    this.setPointerCapture(e.pointerId);
    this._drag = { id: e.pointerId, x0: e.clientX, v0: this._x, moved: false, t: performance.now(), lx: this._x };
    this.addEventListener('pointermove', this._onMove);
    this.addEventListener('pointerup', this._onUp);
    this.addEventListener('pointercancel', this._onUp);
    this._kick();
  }
  _onMove(e) {
    var d = this._drag; if (!d || e.pointerId !== d.id) return;
    var dx = e.clientX - d.x0;
    if (Math.abs(dx) > 4) d.moved = true;
    if (!d.moved) return;
    var s = this._d, travel = s.w - 2 * s.pad - s.thumb, now = performance.now();
    var x = clamp(d.v0 + dx / travel, -0.08, 1.08); // a little give past the ends
    var dt = Math.max(1, now - d.t) / 1000;
    this._v = lerp(this._v, (x - d.lx) / dt, 0.5); // smoothed finger velocity drives the stretch
    this._x = x; d.lx = x; d.t = now;
    this._kick();
  }
  _onUp(e) {
    var d = this._drag; if (!d || e.pointerId !== d.id) return;
    this._drag = null;
    this.removeEventListener('pointermove', this._onMove);
    this.removeEventListener('pointerup', this._onUp);
    this.removeEventListener('pointercancel', this._onUp);
    if (!d.moved) { this._kick(); return; } // a plain tap: the click that follows toggles
    this._dragged = true;
    this._set(this._x + this._v * 0.08 > 0.5 ? 1 : 0); // a flick carries
  }

  // Everything below is a function of position x and velocity v.
  _render() {
    var s = this._d, x = this._x, v = this._v, e = clamp(x, 0, 1);
    var over = x < 0 ? -x : x > 1 ? x - 1 : 0;              // pressing past an end
    var st = clamp(Math.abs(v) / 9, 0, 1);                    // stretch from speed
    var squash = clamp(over * 5, 0, 0.3);
    var travel = s.w - 2 * s.pad - s.thumb;
    var tw = s.thumb * (1 + 0.5 * st) * (1 - squash), th = s.thumb * (1 - 0.16 * st) * (1 + 0.5 * squash);
    var cx = s.pad + s.thumb / 2 + e * travel;
    var left = clamp(cx - tw / 2, s.pad - 1, s.w - s.pad + 1 - tw);
    this._thumb.style.width = tw + 'px'; this._thumb.style.height = th + 'px';
    this._thumb.style.borderRadius = th / 2 + 'px';
    this._thumb.style.transform = 'translate(' + left + 'px,' + (s.h - th) / 2 + 'px)';
    // The capsule stretches with the same speed, like liquid metal pulled along.
    this._cap.style.transform = 'scale(' + (1 + 0.07 * st + 0.03 * squash) + ',' + (1 - 0.06 * st) + ')';
    this._caA.style.opacity = 1 - e; this._caB.style.opacity = e;
    var drift = (e - 0.5) * s.w * 0.19;
    this._caA.style.transform = 'translateX(' + drift + 'px)'; this._caB.style.transform = 'translateX(' + drift + 'px)';
    this._tA.style.opacity = 1 - e; this._tB.style.opacity = e;
    this._spec.paint(this._em, e, easeInOut(e));
  }
}

// ── Theme switch: sun with rays ⇄ eclipsed crescent moon with stars ─────────
var STAR = 'M0 -2.4Q0.3 -0.3 2.4 0Q0.3 0.3 0 2.4Q-0.3 0.3 -2.4 0Q-0.3 -0.3 0 -2.4Z';
function sunRays() {
  var rays = '';
  for (var i = 0; i < 8; i++) {
    var a = i * Math.PI / 4;
    rays += '<line x1="' + (12 + 7.6 * Math.cos(a)).toFixed(2) + '" y1="' + (12 + 7.6 * Math.sin(a)).toFixed(2)
      + '" x2="' + (12 + 10.4 * Math.cos(a)).toFixed(2) + '" y2="' + (12 + 10.4 * Math.sin(a)).toFixed(2) + '"/>';
  }
  return rays;
}
class ThemeSwitch extends OpticalSwitch {}
ThemeSwitch.spec = {
  states: ['light', 'dark'],
  css: '.ca.a{background:radial-gradient(circle at 34% 40%,rgba(255,214,128,.9),transparent 26%),radial-gradient(ellipse 60% 30% at 58% 64%,rgba(255,150,54,.6),transparent 70%),'
    + 'radial-gradient(ellipse 40% 18% at 46% 30%,rgba(255,244,210,.7),transparent 70%),linear-gradient(115deg,#4a2508,#a8561a 55%,#e3a03c)}'
    // avoid-ai-design-ignore: C1 — the night half of the requested day/night switch
    + '.ca.b{background:radial-gradient(circle at 66% 38%,rgba(110,150,255,.75),transparent 28%),radial-gradient(ellipse 60% 30% at 40% 66%,rgba(40,72,210,.7),transparent 70%),'
    + 'radial-gradient(circle at 30% 30%,rgba(200,220,255,.5) 0 1px,transparent 2px),radial-gradient(circle at 78% 72%,rgba(200,220,255,.45) 0 1px,transparent 2px),linear-gradient(135deg,#050a2a,#12267a 60%,#2a4bd0)}'
    + '.ta{background:radial-gradient(circle at 36% 28%,#fff 0%,#fff6e2 32%,#ffd98f 78%,#f0b44a 100%)}'
    // avoid-ai-design-ignore: C1
    + '.tb{background:radial-gradient(circle at 36% 28%,#e9efff 0%,#9fb4ff 30%,#3f5be0 78%,#22349c 100%)}'
    + '@keyframes tw{0%,100%{opacity:.25}50%{opacity:1}}'
    + '.star{animation:tw 2.6s ease-in-out infinite}.star:nth-child(2){animation-delay:.9s}.star:nth-child(3){animation-delay:1.7s}'
    + '@media (prefers-reduced-motion:reduce){.star{animation:none}}',
  emblem: '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<g class="rays" stroke="#d9780a" stroke-width="1.7" stroke-linecap="round">' + sunRays() + '</g>'
    + '<path class="core"/>'
    + '<g class="stars" fill="#fff">'
    + '<path class="star" transform="translate(2.6 4.2) scale(.8)" d="' + STAR + '"/>'
    + '<path class="star" transform="translate(21 17.5) scale(.62)" d="' + STAR + '"/>'
    + '<path class="star" transform="translate(4.4 19) scale(.5)" d="' + STAR + '"/>'
    + '</g></svg>',
  bind: function (root) { return { rays: root.querySelector('.rays'), core: root.querySelector('.core'), stars: root.querySelector('.stars') }; },
  // Rays turn and retract, the disc is eclipsed into a crescent, stars come out.
  paint: function (em, e, m) {
    em.rays.setAttribute('transform', 'rotate(' + (e * 150).toFixed(2) + ' 12 12) translate(12 12) scale(' + (1 - m).toFixed(3) + ') translate(-12 -12)');
    em.rays.style.opacity = 1 - m;
    em.core.setAttribute('d', crescentPath(12, 12, lerp(5.2, 7.2, m), 12 + lerp(14, 3.7, m), 12 + lerp(-9, -2.7, m), lerp(5, 6.4, m)));
    em.core.setAttribute('fill', mix('#e8870a', '#f3f6ff', m));
    var s = clamp((e - 0.45) / 0.55, 0, 1);
    em.stars.style.opacity = s * s;
    em.stars.setAttribute('transform', 'translate(12 12) scale(' + (0.6 + 0.4 * s).toFixed(3) + ') translate(-12 -12)');
  }
};

// ── Language switch: English "A" ⇄ Marathi "अ", turned like a coin ──────────
// Plain liquid glass, no tint: a clear frosted capsule and a clear thumb. The page
// sets --lg-fill, --lg-thumb, --lg-ink and --lg-rim for light and dark.
class LangSwitch extends OpticalSwitch {}
LangSwitch.spec = {
  states: ['en', 'mr'],
  // avoid-ai-design-ignore: K3 — plain liquid glass was asked for
  css: '.cap{background:var(--lg-fill,rgba(255,255,255,.28));-webkit-backdrop-filter:blur(12px) saturate(1.8);backdrop-filter:blur(12px) saturate(1.8);'
    + 'box-shadow:inset 0 1px 0 var(--lg-rim,rgba(255,255,255,.85)),inset 0 -1px 0 rgba(0,0,0,.06),inset 0 0 0 1px var(--lg-edge,rgba(0,0,0,.08)),0 1px 2px rgba(0,0,0,.06),0 4px 12px rgba(0,0,0,.06)}'
    + '.ca{display:none}'
    + '.ta,.tb{background:var(--lg-thumb,linear-gradient(180deg,rgba(255,255,255,.98),rgba(255,255,255,.78)))}'
    + '.thumb{box-shadow:inset 0 1px 0 rgba(255,255,255,.9),inset 0 0 0 .5px rgba(0,0,0,.06),0 1px 2px rgba(0,0,0,.14),0 3px 8px rgba(0,0,0,.12)}'
    + '.g{font:600 15px/1 var(--font-ui,system-ui,sans-serif);text-anchor:middle;dominant-baseline:central;fill:var(--lg-ink,#1f2430)}'
    + '.g.mr{font-family:"Kohinoor Devanagari","Noto Sans Devanagari","Mangal","Anek A",var(--font-ui,system-ui),sans-serif;font-size:16px}',
  emblem: '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<g class="en"><text class="g" x="12" y="12.5">A</text></g>'
    + '<g class="mr"><text class="g mr" x="12" y="13">अ</text></g>'
    + '</svg>',
  bind: function (root) { return { en: root.querySelector('g.en'), mr: root.querySelector('g.mr') }; },
  // The glyph turns edge-on, swaps script at the half-way point and turns back.
  paint: function (em, e, m) {
    var k = Math.cos(Math.PI * m), sx = Math.max(0.02, Math.abs(k));
    var showMr = k < 0;
    em.en.style.opacity = showMr ? 0 : 1; em.mr.style.opacity = showMr ? 1 : 0;
    var t = 'translate(12 12) scale(' + sx.toFixed(3) + ' 1) translate(-12 -12)';
    em.en.setAttribute('transform', t); em.mr.setAttribute('transform', t);
  }
};

// ── Color pipette ──────────────────────────────────────────────────────────
var PP = { h: 128, dropY: 28, dropR: 13, barTop: 68, barH: 52, barR: 16, info: 18 };
var FLY = 520, ABSORB = 200, SPLASH = 760, REGROW = 360;
var MERGE = 20; // smooth-min radius between the bar and the arriving droplet

function sdRoundRect(x, y, x0, y0, x1, y1, r) {
  var qx = Math.abs(x - (x0 + x1) / 2) - (x1 - x0) / 2 + r, qy = Math.abs(y - (y0 + y1) / 2) - (y1 - y0) / 2 + r;
  var ox = Math.max(qx, 0), oy = Math.max(qy, 0);
  return Math.sqrt(ox * ox + oy * oy) + Math.min(Math.max(qx, qy), 0) - r;
}
function smin(a, b, k) { var h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; }

/** Closed outlines where f(x, y) < 0, traced by marching squares. Loops of [x, y]. */
export function traceField(f, x0, y0, w, h, cell) {
  var cols = Math.ceil(w / cell), rows = Math.ceil(h / cell), W = cols + 1;
  var v = new Float32Array(W * (rows + 1));
  for (var j = 0; j <= rows; j++) for (var i = 0; i <= cols; i++) v[j * W + i] = f(x0 + i * cell, y0 + j * cell);
  var pts = {}, next = {};
  function at(id) {
    if (pts[id]) return pts[id];
    var c = id.slice(1).split(','), i = +c[0], j = +c[1], a = v[j * W + i];
    var b = id[0] === 'h' ? v[j * W + i + 1] : v[(j + 1) * W + i], t = a / (a - b);
    return (pts[id] = id[0] === 'h' ? [x0 + (i + t) * cell, y0 + j * cell] : [x0 + i * cell, y0 + (j + t) * cell]);
  }
  for (var j2 = 0; j2 < rows; j2++) for (var i2 = 0; i2 < cols; i2++) {
    var tl = v[j2 * W + i2], tr = v[j2 * W + i2 + 1], br = v[(j2 + 1) * W + i2 + 1], bl = v[(j2 + 1) * W + i2];
    var c = (tl < 0 ? 8 : 0) | (tr < 0 ? 4 : 0) | (br < 0 ? 2 : 0) | (bl < 0 ? 1 : 0);
    if (c === 0 || c === 15) continue;
    var T = 'h' + i2 + ',' + j2, B = 'h' + i2 + ',' + (j2 + 1), L = 'v' + i2 + ',' + j2, R = 'v' + (i2 + 1) + ',' + j2;
    var mid = (tl + tr + br + bl) / 4;
    switch (c) {
      case 1: next[L] = B; break; case 2: next[B] = R; break; case 3: next[L] = R; break;
      case 4: next[R] = T; break;
      case 5: if (mid < 0) { next[L] = T; next[R] = B; } else { next[L] = B; next[R] = T; } break;
      case 6: next[B] = T; break; case 7: next[L] = T; break; case 8: next[T] = L; break;
      case 9: next[T] = B; break;
      case 10: if (mid < 0) { next[T] = R; next[B] = L; } else { next[T] = L; next[B] = R; } break;
      case 11: next[T] = R; break; case 12: next[R] = L; break; case 13: next[R] = B; break; case 14: next[B] = L; break;
    }
  }
  var loops = [], seen = {};
  Object.keys(next).forEach(function (s) {
    if (seen[s]) return;
    var loop = [], id = s;
    while (id && !seen[id]) { seen[id] = 1; loop.push(at(id)); id = next[id]; }
    if (loop.length > 2) loops.push(loop);
  });
  return loops;
}

var PIPETTE_CSS = ':host{display:block;position:relative;height:' + PP.h + 'px;-webkit-tap-highlight-color:transparent}'
  + 'canvas{position:absolute;left:-24px;top:-24px;width:calc(100% + 48px);height:calc(100% + 48px);pointer-events:none}' // overhang so shadows aren't cut
  + '.info{position:absolute;left:0;right:0;top:' + PP.barTop + 'px;height:' + PP.barH + 'px;display:flex;align-items:center;gap:10px;'
  + 'padding:0 ' + PP.info + 'px;pointer-events:none;color:#f1f1f4;font:500 13px/1 var(--font-ui,system-ui,sans-serif)}'
  + '.dot{width:14px;height:14px;border-radius:7px;flex-shrink:0;box-shadow:0 0 0 2px rgba(255,255,255,.2),inset 0 1px 1px rgba(255,255,255,.45)}'
  + '.hex{font-family:var(--font-ui,system-ui,sans-serif);font-size:13px;font-variant-numeric:tabular-nums;color:rgba(241,241,244,.82);font-variant-numeric:tabular-nums}'
  + '.lab{margin-left:auto;font-weight:600}'
  + '.drops{position:absolute;inset:0}'
  + 'button{position:absolute;width:40px;height:40px;margin:-20px 0 0 -20px;border:none;border-radius:20px;background:transparent;cursor:pointer;padding:0;touch-action:manipulation;-webkit-tap-highlight-color:transparent}'
  + 'button:focus-visible{outline:2px solid var(--ring-color,rgba(120,140,255,.7));outline-offset:2px}';

class ColorPipette extends HTMLElement {
  static get observedAttributes() { return ['value']; }
  constructor() {
    super();
    var root = this.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>' + PIPETTE_CSS + '</style><canvas></canvas>'
      + '<div class="info"><span class="dot"></span><span class="hex"></span><span class="lab"></span></div>'
      + '<div class="drops" role="radiogroup"></div>';
    this._cv = root.querySelector('canvas'); this._ctx = this._cv.getContext('2d');
    this._dot = root.querySelector('.dot'); this._hex = root.querySelector('.hex'); this._lab = root.querySelector('.lab');
    this._names = PIGMENTS.map(function (p) { return p.n; });
    var self = this, group = root.querySelector('.drops');
    this._btns = PIGMENTS.map(function (p, i) {
      var b = document.createElement('button');
      b.type = 'button'; b.setAttribute('role', 'radio');
      b.addEventListener('click', function () { self._pick(i); });
      b.addEventListener('keydown', function (e) {
        var d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
        if (d) { e.preventDefault(); var j = (i + d + PIGMENTS.length) % PIGMENTS.length; self._btns[j].focus(); self._pick(j); }
      });
      group.appendChild(b);
      return b;
    });
    this._cur = 3; this._anim = null; this._raf = 0; this._w = 0; this._dpr = 1;
    this._tick = this._tick.bind(this);
  }
  connectedCallback() {
    this._cur = this._index(this.getAttribute('value'));
    this._apply();
    var self = this;
    this._ro = window.ResizeObserver ? new ResizeObserver(function () { self._measure(); }) : null;
    if (this._ro) this._ro.observe(this); else window.addEventListener('resize', this._m = function () { self._measure(); });
    this._measure();
  }
  disconnectedCallback() {
    cancelAnimationFrame(this._raf); this._raf = 0;
    if (this._ro) this._ro.disconnect(); else window.removeEventListener('resize', this._m);
  }
  attributeChangedCallback(name, old, val) {
    var i = this._index(val);
    if (i !== this._cur && !this._anim) { this._cur = i; this._apply(); this._draw(performance.now()); }
  }
  get value() { return PIGMENTS[this._cur].k; }
  set value(k) { this.setAttribute('value', k); }
  /** Display names in the page's language, in PIGMENTS order. */
  set names(list) { if (list && list.length === PIGMENTS.length) { this._names = list.slice(); this._apply(); } }

  _index(k) { for (var i = 0; i < PIGMENTS.length; i++) if (PIGMENTS[i].k === k) return i; return 3; }
  _apply() {
    var p = PIGMENTS[this._cur], self = this;
    this._dot.style.background = p.hex; this._hex.textContent = p.hex; this._lab.textContent = this._names[this._cur];
    this._btns.forEach(function (b, i) {
      b.setAttribute('aria-checked', String(i === self._cur));
      b.setAttribute('aria-label', self._names[i] + ' ' + PIGMENTS[i].hex);
      b.tabIndex = i === self._cur ? 0 : -1;
    });
  }
  _slotX(i) { return this._w * (0.5 + i) / PIGMENTS.length; }
  _measure() {
    this._w = this.clientWidth; this._dpr = Math.max(1, window.devicePixelRatio || 1);
    this._cv.width = Math.round((this._w + 48) * this._dpr); this._cv.height = Math.round((PP.h + 48) * this._dpr);
    var self = this;
    this._btns.forEach(function (b, i) { b.style.left = self._slotX(i) + 'px'; b.style.top = PP.dropY + 'px'; });
    this._draw(performance.now());
  }
  _pick(i) {
    if (this._anim) return; // one droplet in flight at a time
    if (i === this._cur) return;
    if (reducedMotion()) { this._land(i); this._draw(performance.now()); return; }
    this._anim = { i: i, t0: null, landed: false };
    if (!this._raf) this._raf = requestAnimationFrame(this._tick);
  }
  _land(i) {
    this._cur = i; this._apply();
    this.setAttribute('value', PIGMENTS[i].k);
    this.dispatchEvent(new CustomEvent('change', { bubbles: true, composed: true, detail: { value: PIGMENTS[i].k } }));
  }
  _tick(ts) {
    var a = this._anim;
    if (a && a.t0 == null) a.t0 = ts;
    this._draw(ts);
    if (a && ts - a.t0 >= FLY + Math.max(SPLASH, ABSORB + REGROW)) this._anim = null;
    this._raf = this._anim ? requestAnimationFrame(this._tick) : 0;
    if (!this._raf) this._draw(ts);
  }

  _sphere(c, x, y, r, hex, ring) {
    if (r < 0.5) return;
    c.save();
    c.shadowColor = 'rgba(0,0,0,.28)'; c.shadowBlur = 8 * this._dpr; c.shadowOffsetY = 4 * this._dpr;
    var g = c.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.1, x, y, r);
    g.addColorStop(0, mix(hex, '#ffffff', 0.55)); g.addColorStop(0.5, hex); g.addColorStop(1, mix(hex, '#000000', 0.35));
    c.fillStyle = g; c.beginPath(); c.arc(x, y, r, 0, 2 * Math.PI); c.fill();
    c.restore();
    c.fillStyle = 'rgba(255,255,255,.85)';
    c.beginPath(); c.ellipse(x - r * 0.34, y - r * 0.42, r * 0.26, r * 0.16, -0.5, 0, 2 * Math.PI); c.fill();
    c.strokeStyle = 'rgba(255,255,255,.28)'; c.lineWidth = 1;
    c.beginPath(); c.arc(x, y, r - 0.5, 0.15 * Math.PI, 0.85 * Math.PI); c.stroke();
    if (ring) { c.strokeStyle = 'rgba(120,120,130,.55)'; c.lineWidth = 1.5; c.beginPath(); c.arc(x, y, r + 4, 0, 2 * Math.PI); c.stroke(); }
  }

  _draw(now) {
    var w = this._w; if (!w) return;
    var c = this._ctx, dpr = this._dpr, a = this._anim, el = a && a.t0 != null ? now - a.t0 : 0;
    c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w + 48, PP.h + 48); c.translate(24, 24);
    var x0 = 0, y0 = PP.barTop, x1 = w, y1 = PP.barTop + PP.barH;
    var ix = PP.info + 7, iy = PP.barTop + 4; // impact: the rim above the swatch dot

    // Flight: a magnetic arc that speeds up as it nears the rim, then the droplet is absorbed.
    var drop = null;
    if (a) {
      var u = clamp(el / FLY, 0, 1), m = Math.pow(u, 2.4);
      var sx = this._slotX(a.i), sy = PP.dropY, cx = (sx + ix) / 2, cy = -8;
      var px = (1 - m) * (1 - m) * sx + 2 * (1 - m) * m * cx + m * m * ix;
      var py = (1 - m) * (1 - m) * sy + 2 * (1 - m) * m * cy + m * m * iy;
      var ab = clamp((el - FLY) / ABSORB, 0, 1);
      drop = { x: px, y: py + ab * 10, r: PP.dropR * (1 - ab * ab) };
      if (u >= 1 && !a.landed) { a.landed = true; this._land(a.i); }
    }

    var field = function (x, y) {
      var b = sdRoundRect(x, y, x0, y0, x1, y1, PP.barR);
      if (!drop || drop.r < 0.5) return b;
      var dx = x - drop.x, dy = y - drop.y;
      return smin(b, Math.sqrt(dx * dx + dy * dy) - drop.r, MERGE);
    };
    var loops = traceField(field, -2, PP.barTop - 40, w + 4, PP.barH + 46, 1.5);
    var P = new Path2D();
    loops.forEach(function (l) { P.moveTo(l[0][0], l[0][1]); for (var k = 1; k < l.length; k++) P.lineTo(l[k][0], l[k][1]); P.closePath(); });

    // Dark smoked glass with a lit top rim.
    c.save();
    c.shadowColor = 'rgba(0,0,0,.28)'; c.shadowBlur = 18 * dpr; c.shadowOffsetY = 6 * dpr;
    var body = c.createLinearGradient(0, y0 - 20, 0, y1);
    body.addColorStop(0, 'rgba(58,58,66,.94)'); body.addColorStop(1, 'rgba(20,20,26,.96)');
    c.fillStyle = body; c.fill(P);
    c.restore();
    c.save(); c.clip(P);
    var spec = c.createLinearGradient(0, y0 - 20, 0, y1);
    spec.addColorStop(0, 'rgba(255,255,255,.38)'); spec.addColorStop(0.4, 'rgba(255,255,255,.06)'); spec.addColorStop(1, 'rgba(255,255,255,.16)');
    c.lineWidth = 2; c.strokeStyle = spec; c.stroke(P);

    // Chromatic splash: an expanding ring split into three hues, plus a fading pigment wash.
    if (a && el >= FLY) {
      var sp = clamp((el - FLY) / SPLASH, 0, 1), ease = 1 - Math.pow(1 - sp, 3);
      var R = ease * (w + 40), hex = PIGMENTS[a.i].hex, fade = Math.pow(1 - sp, 1.4);
      var wash = c.createRadialGradient(ix, iy, 0, ix, iy, Math.max(1, R));
      wash.addColorStop(0, 'rgba(0,0,0,0)'); wash.addColorStop(0.85, mix(hex, '#000000', 0.2).replace('rgb', 'rgba').replace(')', ',' + 0.35 * fade + ')'));
      wash.addColorStop(1, 'rgba(0,0,0,0)');
      c.fillStyle = wash; c.fillRect(0, y0 - 30, w, PP.barH + 40);
      c.globalCompositeOperation = 'lighter';
      c.lineWidth = 2 + 5 * (1 - sp);
      [[-3, 'rgba(255,70,90,'], [0, 'rgba(90,255,150,'], [3, 'rgba(80,140,255,']].forEach(function (ch) {
        c.strokeStyle = ch[1] + (0.42 * fade) + ')';
        c.beginPath(); c.arc(ix, iy, Math.max(0.5, R + ch[0]), 0, 2 * Math.PI); c.stroke();
      });
      c.globalCompositeOperation = 'source-over';
    }
    c.restore();
    c.lineWidth = 1; c.strokeStyle = 'rgba(0,0,0,.5)'; c.stroke(P);

    // Droplets: the flying one, and the slot it left regrowing.
    for (var i = 0; i < PIGMENTS.length; i++) {
      var sc = 1;
      if (a && i === a.i) {
        var rg = clamp((el - FLY - ABSORB) / REGROW, 0, 1);
        sc = rg <= 0 ? 0 : 1 + 2.2 * Math.pow(rg - 1, 3) + 1.2 * Math.pow(rg - 1, 2); // ease-out with a small overshoot
      }
      this._sphere(c, this._slotX(i), PP.dropY, PP.dropR * sc, PIGMENTS[i].hex, i === this._cur && !(a && i === a.i && sc < 1));
    }
    if (drop && drop.r >= 0.5) this._sphere(c, drop.x, drop.y, drop.r, PIGMENTS[a.i].hex, false);
  }
}

if (typeof customElements !== 'undefined') {
  if (!customElements.get('theme-switch')) customElements.define('theme-switch', ThemeSwitch);
  if (!customElements.get('lang-switch')) customElements.define('lang-switch', LangSwitch);
  if (!customElements.get('color-pipette')) customElements.define('color-pipette', ColorPipette);
}
