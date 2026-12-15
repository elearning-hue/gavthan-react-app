// ============================================================================
// liquid-bar.js — "Liquid scroll split" bottom bar. No dependencies.
//
//   var bar = createLiquidBar(hostEl, { tabs, active: 0, search: true,
//                                       onChange: function (i) {}, onSearch: function () {} });
//   bar.select(2);                    // from code: moves the pill and calls onChange
//   bar.select(2, { silent: true });  // moves the pill only (the app already knows)
//   bar.setSearch(false);             // this page has no search field: no orb
//   bar.destroy();
//
// tabs: [{ label, icon: 'receipt' | 'history' | 'menu' | 'settings' }], two to four.
//
// At the top of the page the bar is a frosted pearl capsule (348 x 64) with labels.
// Scrolled past 34px, one damped spring (stiffness 300, damping 26) drives everything:
// the dock shrinks left to icons only (224 x 56) while a 56px search orb is left
// behind on the right. Dock and orb are one shape, a 2D signed distance field joined
// with a polynomial smooth-min, so the bridge between them stretches and snaps.
// The outline is traced from that field each frame (marching squares) and used both
// as the clip-path of a backdrop-filter layer and as the canvas path for the rim.
// ============================================================================

// Phosphor Icons 2.1.1 (MIT, (c) 2023 Phosphor Icons), 256 x 256: [regular, fill]
var ICONS = {
  receipt: [
    'M72,104a8,8,0,0,1,8-8h96a8,8,0,0,1,0,16H80A8,8,0,0,1,72,104Zm8,40h96a8,8,0,0,0,0-16H80a8,8,0,0,0,0,16ZM232,56V208a8,8,0,0,1-11.58,7.15L192,200.94l-28.42,14.21a8,8,0,0,1-7.16,0L128,200.94,99.58,215.15a8,8,0,0,1-7.16,0L64,200.94,35.58,215.15A8,8,0,0,1,24,208V56A16,16,0,0,1,40,40H216A16,16,0,0,1,232,56Zm-16,0H40V195.06l20.42-10.22a8,8,0,0,1,7.16,0L96,199.06l28.42-14.22a8,8,0,0,1,7.16,0L160,199.06l28.42-14.22a8,8,0,0,1,7.16,0L216,195.06Z',
    'M216,40H40A16,16,0,0,0,24,56V208a8,8,0,0,0,11.58,7.15L64,200.94l28.42,14.21a8,8,0,0,0,7.16,0L128,200.94l28.42,14.21a8,8,0,0,0,7.16,0L192,200.94l28.42,14.21A8,8,0,0,0,232,208V56A16,16,0,0,0,216,40ZM176,144H80a8,8,0,0,1,0-16h96a8,8,0,0,1,0,16Zm0-32H80a8,8,0,0,1,0-16h96a8,8,0,0,1,0,16Z'
  ],
  history: [ // clock-counter-clockwise
    'M136,80v43.47l36.12,21.67a8,8,0,0,1-8.24,13.72l-40-24A8,8,0,0,1,120,128V80a8,8,0,0,1,16,0Zm-8-48A95.44,95.44,0,0,0,60.08,60.15C52.81,67.51,46.35,74.59,40,82V64a8,8,0,0,0-16,0v40a8,8,0,0,0,8,8H72a8,8,0,0,0,0-16H49c7.15-8.42,14.27-16.35,22.39-24.57a80,80,0,1,1,1.66,114.75,8,8,0,1,0-11,11.64A96,96,0,1,0,128,32Z',
    'M224,128A96,96,0,0,1,62.11,197.82a8,8,0,1,1,11-11.64A80,80,0,1,0,71.43,71.43C67.9,75,64.58,78.51,61.35,82L77.66,98.34A8,8,0,0,1,72,112H32a8,8,0,0,1-8-8V64a8,8,0,0,1,13.66-5.66L50,70.7c3.22-3.49,6.54-7,10.06-10.55A96,96,0,0,1,224,128ZM128,72a8,8,0,0,0-8,8v48a8,8,0,0,0,3.88,6.86l40,24a8,8,0,1,0,8.24-13.72L136,123.47V80A8,8,0,0,0,128,72Z'
  ],
  menu: [ // fork-knife
    'M72,88V40a8,8,0,0,1,16,0V88a8,8,0,0,1-16,0ZM216,40V224a8,8,0,0,1-16,0V176H152a8,8,0,0,1-8-8,268.75,268.75,0,0,1,7.22-56.88c9.78-40.49,28.32-67.63,53.63-78.47A8,8,0,0,1,216,40ZM200,53.9c-32.17,24.57-38.47,84.42-39.7,106.1H200ZM119.89,38.69a8,8,0,1,0-15.78,2.63L112,88.63a32,32,0,0,1-64,0l7.88-47.31a8,8,0,1,0-15.78-2.63l-8,48A8.17,8.17,0,0,0,32,88a48.07,48.07,0,0,0,40,47.32V224a8,8,0,0,0,16,0V135.32A48.07,48.07,0,0,0,128,88a8.17,8.17,0,0,0-.11-1.31Z',
    'M216,40V224a8,8,0,0,1-16,0V176H152a8,8,0,0,1-8-8,268.75,268.75,0,0,1,7.22-56.88c9.78-40.49,28.32-67.63,53.63-78.47A8,8,0,0,1,216,40Zm-96.11-1.31a8,8,0,1,0-15.78,2.63L111.89,88H88V40a8,8,0,0,0-16,0V88H48.11l7.78-46.68a8,8,0,1,0-15.78-2.63l-8,48A8.17,8.17,0,0,0,32,88a48.07,48.07,0,0,0,40,47.32V224a8,8,0,0,0,16,0V135.32A48.07,48.07,0,0,0,128,88a8.17,8.17,0,0,0-.11-1.31Z'
  ],
  settings: [ // gear-six
    'M128,80a48,48,0,1,0,48,48A48.05,48.05,0,0,0,128,80Zm0,80a32,32,0,1,1,32-32A32,32,0,0,1,128,160Zm109.94-52.79a8,8,0,0,0-3.89-5.4l-29.83-17-.12-33.62a8,8,0,0,0-2.83-6.08,111.91,111.91,0,0,0-36.72-20.67,8,8,0,0,0-6.46.59L128,41.85,97.88,25a8,8,0,0,0-6.47-.6A112.1,112.1,0,0,0,54.73,45.15a8,8,0,0,0-2.83,6.07l-.15,33.65-29.83,17a8,8,0,0,0-3.89,5.4,106.47,106.47,0,0,0,0,41.56,8,8,0,0,0,3.89,5.4l29.83,17,.12,33.62a8,8,0,0,0,2.83,6.08,111.91,111.91,0,0,0,36.72,20.67,8,8,0,0,0,6.46-.59L128,214.15,158.12,231a7.91,7.91,0,0,0,3.9,1,8.09,8.09,0,0,0,2.57-.42,112.1,112.1,0,0,0,36.68-20.73,8,8,0,0,0,2.83-6.07l.15-33.65,29.83-17a8,8,0,0,0,3.89-5.4A106.47,106.47,0,0,0,237.94,107.21Zm-15,34.91-28.57,16.25a8,8,0,0,0-3,3c-.58,1-1.19,2.06-1.81,3.06a7.94,7.94,0,0,0-1.22,4.21l-.15,32.25a95.89,95.89,0,0,1-25.37,14.3L134,199.13a8,8,0,0,0-3.91-1h-.19c-1.21,0-2.43,0-3.64,0a8.08,8.08,0,0,0-4.1,1l-28.84,16.1A96,96,0,0,1,67.88,201l-.11-32.2a8,8,0,0,0-1.22-4.22c-.62-1-1.23-2-1.8-3.06a8.09,8.09,0,0,0-3-3.06l-28.6-16.29a90.49,90.49,0,0,1,0-28.26L61.67,97.63a8,8,0,0,0,3-3c.58-1,1.19-2.06,1.81-3.06a7.94,7.94,0,0,0,1.22-4.21l.15-32.25a95.89,95.89,0,0,1,25.37-14.3L122,56.87a8,8,0,0,0,4.1,1c1.21,0,2.43,0,3.64,0a8.08,8.08,0,0,0,4.1-1l28.84-16.1A96,96,0,0,1,188.12,55l.11,32.2a8,8,0,0,0,1.22,4.22c.62,1,1.23,2,1.8,3.06a8.09,8.09,0,0,0,3,3.06l28.6,16.29A90.49,90.49,0,0,1,222.9,142.12Z',
    'M237.94,107.21a8,8,0,0,0-3.89-5.4l-29.83-17-.12-33.62a8,8,0,0,0-2.83-6.08,111.91,111.91,0,0,0-36.72-20.67,8,8,0,0,0-6.46.59L128,41.85,97.88,25a8,8,0,0,0-6.47-.6A111.92,111.92,0,0,0,54.73,45.15a8,8,0,0,0-2.83,6.07l-.15,33.65-29.83,17a8,8,0,0,0-3.89,5.4,106.47,106.47,0,0,0,0,41.56,8,8,0,0,0,3.89,5.4l29.83,17,.12,33.63a8,8,0,0,0,2.83,6.08,111.91,111.91,0,0,0,36.72,20.67,8,8,0,0,0,6.46-.59L128,214.15,158.12,231a7.91,7.91,0,0,0,3.9,1,8.09,8.09,0,0,0,2.57-.42,112.1,112.1,0,0,0,36.68-20.73,8,8,0,0,0,2.83-6.07l.15-33.65,29.83-17a8,8,0,0,0,3.89-5.4A106.47,106.47,0,0,0,237.94,107.21ZM128,168a40,40,0,1,1,40-40A40,40,0,0,1,128,168Z'
  ],
  search: [ // magnifying-glass
    'M229.66,218.34l-50.07-50.06a88.11,88.11,0,1,0-11.31,11.31l50.06,50.07a8,8,0,0,0,11.32-11.32ZM40,112a72,72,0,1,1,72,72A72.08,72.08,0,0,1,40,112Z'
  ]
};

// ── Sizes (CSS px) and motion ───────────────────────────────────────────────
export var FULL_W = 348, FULL_H = 64, MINI_H = 56, ORB = 56, TAB_MINI = 56;
var THRESHOLD = 34;       // scrollTop past which the bar splits
var STIFF = 300, DAMP = 26;
var BRIDGE = 50;          // smooth-min radius once split; the bridge snaps at about half this gap
var CELL = 1;             // contour sampling step
var ICON = 22;

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function lerp(a, b, u) { return a + (b - a) * u; }
function seg(v, a, b) { return clamp((v - a) / (b - a), 0, 1); }

/**
 * Damped spring step (mass 1), semi-implicit Euler in 1/240 s substeps.
 * st: { x, v }. Returns true while still moving.
 */
export function springStep(st, target, dt) {
  var n = Math.max(1, Math.ceil(dt * 240)), h = dt / n;
  for (var i = 0; i < n; i++) {
    st.v += (-STIFF * (st.x - target) - DAMP * st.v) * h;
    st.x += st.v * h;
  }
  if (Math.abs(st.x - target) < 1e-4 && Math.abs(st.v) < 1e-3) { st.x = target; st.v = 0; return false; }
  return true;
}

/**
 * Shape at split amount s (0 = capsule, 1 = split; the spring may overshoot past 1).
 * w: capsule width, n: tab count, orb: whether this page has a search orb.
 */
export function geometry(s, w, n, orb) {
  var mini = orb ? Math.min(TAB_MINI * n, w - ORB - 36) : TAB_MINI * n;
  // Overshoot back past the capsule is capped so the outline stays inside the traced area.
  var dockW = Math.min(lerp(w, mini, s), w + 2), dockH = lerp(FULL_H, MINI_H, clamp(s, 0, 1));
  return {
    w: w, n: n, s: s,
    dock: { x0: 0, x1: dockW, cy: FULL_H / 2, hh: dockH / 2 },
    // The orb waits small and deep inside the capsule's right end (so the capsule keeps its
    // exact 348 x 64 outline at rest) and is left behind as the dock pulls away. The bridge's
    // reach grows with the split, which lets it stretch before it snaps.
    orb: orb ? {
      cx: lerp(w - 32, w - ORB / 2, seg(s, 0, 0.5)), cy: FULL_H / 2,
      r: lerp(14, ORB / 2, seg(s, 0, 0.6)), k: lerp(4, BRIDGE, seg(s, 0, 0.3))
    } : null
  };
}

// Signed distance to the dock (a capsule) smoothly unioned with the orb.
export function sdf(x, y, g) {
  var d = g.dock, r = d.hh;
  var cx = clamp(x, d.x0 + r, d.x1 - r);
  var a = Math.sqrt((x - cx) * (x - cx) + (y - d.cy) * (y - d.cy)) - r;
  if (!g.orb) return a;
  var o = g.orb, dx = x - o.cx, dy = y - o.cy;
  var b = Math.sqrt(dx * dx + dy * dy) - o.r;
  var k = o.k, hh = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - hh * hh * k * 0.25;
}

/** Closed outlines of the shape, as loops of [x, y], traced by marching squares. */
export function outline(g) {
  var x0 = -4, y0 = -4, cols = Math.ceil((g.w + 8) / CELL), rows = Math.ceil((FULL_H + 8) / CELL);
  var f = new Float32Array((cols + 1) * (rows + 1)), W = cols + 1;
  for (var j = 0; j <= rows; j++) for (var i = 0; i <= cols; i++) f[j * W + i] = sdf(x0 + i * CELL, y0 + j * CELL, g);
  var pts = {}, next = {};
  function hEdge(i, j) { return 'h' + i + ',' + j; } // node (i,j) to (i+1,j)
  function vEdge(i, j) { return 'v' + i + ',' + j; } // node (i,j) to (i,j+1)
  function at(id) {
    if (pts[id]) return pts[id];
    var c = id.slice(1).split(','), i = +c[0], j = +c[1], fa = f[j * W + i];
    var fb = id[0] === 'h' ? f[j * W + i + 1] : f[(j + 1) * W + i], t = fa / (fa - fb);
    return (pts[id] = id[0] === 'h' ? [x0 + (i + t) * CELL, y0 + j * CELL] : [x0 + i * CELL, y0 + (j + t) * CELL]);
  }
  function link(a, b) { next[a] = b; }
  for (var j2 = 0; j2 < rows; j2++) for (var i2 = 0; i2 < cols; i2++) {
    var tl = f[j2 * W + i2], tr = f[j2 * W + i2 + 1], br = f[(j2 + 1) * W + i2 + 1], bl = f[(j2 + 1) * W + i2];
    var c = (tl < 0 ? 8 : 0) | (tr < 0 ? 4 : 0) | (br < 0 ? 2 : 0) | (bl < 0 ? 1 : 0);
    if (c === 0 || c === 15) continue;
    var T = hEdge(i2, j2), B = hEdge(i2, j2 + 1), L = vEdge(i2, j2), R = vEdge(i2 + 1, j2);
    var mid = (tl + tr + br + bl) / 4;
    // Directed so that the inside stays on the same side; ambiguous saddles use the centre.
    switch (c) {
      case 1: link(L, B); break;
      case 2: link(B, R); break;
      case 3: link(L, R); break;
      case 4: link(R, T); break;
      case 5: if (mid < 0) { link(L, T); link(R, B); } else { link(L, B); link(R, T); } break;
      case 6: link(B, T); break;
      case 7: link(L, T); break;
      case 8: link(T, L); break;
      case 9: link(T, B); break;
      case 10: if (mid < 0) { link(T, R); link(B, L); } else { link(T, L); link(B, R); } break;
      case 11: link(T, R); break;
      case 12: link(R, L); break;
      case 13: link(R, B); break;
      case 14: link(B, L); break;
    }
  }
  var loops = [], seen = {};
  Object.keys(next).forEach(function (start) {
    if (seen[start]) return;
    var loop = [], id = start;
    while (id && !seen[id]) { seen[id] = 1; loop.push(at(id)); id = next[id]; }
    if (loop.length > 2) loops.push(loop);
  });
  return loops;
}

function pathString(loops) {
  return loops.map(function (l) {
    return 'M' + l.map(function (p) { return p[0].toFixed(2) + ' ' + p[1].toFixed(2); }).join('L') + 'Z';
  }).join('');
}

function svgIcon(d) {
  var s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 256 256'); s.setAttribute('width', ICON); s.setAttribute('height', ICON);
  s.setAttribute('aria-hidden', 'true'); s.setAttribute('fill', 'currentColor');
  var p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d); s.appendChild(p);
  return s;
}

// ── Component ───────────────────────────────────────────────────────────────
export function createLiquidBar(host, opts) {
  var tabs = opts.tabs, n = tabs.length;
  var onChange = opts.onChange || function () {}, onSearch = opts.onSearch || function () {};
  var active = clamp(opts.active || 0, 0, n - 1), hasOrb = !!opts.search;
  var split = { x: 0, v: 0 }, splitTo = 0;           // the scroll spring
  var pill = { x: active, v: 0 };                    // the active pill, in tab units
  var raf = 0, last = 0, w = 0, dpr = 1;
  var still = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  host.classList.add('lbar');
  var shadow = document.createElement('canvas'), rim = document.createElement('canvas');
  shadow.className = 'lbar-shadow'; rim.className = 'lbar-rim';
  shadow.setAttribute('aria-hidden', 'true'); rim.setAttribute('aria-hidden', 'true');
  var glass = document.createElement('div'); glass.className = 'lbar-glass';
  var pillEl = document.createElement('div'); pillEl.className = 'lbar-pill';
  var dot = document.createElement('div'); dot.className = 'lbar-dot';
  host.append(shadow, glass, pillEl, rim);

  var buttons = tabs.map(function (tb, i) {
    var b = document.createElement('button');
    b.type = 'button'; b.className = 'lbar-tab'; b.setAttribute('aria-label', tb.label);
    var d = ICONS[tb.icon] || ICONS.receipt;
    var ic = svgIcon(d[0]), lb = document.createElement('span');
    lb.className = 'lbar-label'; lb.textContent = tb.label; lb.setAttribute('aria-hidden', 'true');
    b.append(ic, lb);
    b.addEventListener('click', function () { select(i); });
    host.appendChild(b);
    return { el: b, icon: ic, path: ic.firstChild, label: lb, d: d };
  });
  host.appendChild(dot);
  var orbBtn = document.createElement('button');
  orbBtn.type = 'button'; orbBtn.className = 'lbar-orb'; orbBtn.setAttribute('aria-label', opts.searchLabel || 'Search');
  orbBtn.appendChild(svgIcon(ICONS.search[0]));
  orbBtn.addEventListener('click', function () { onSearch(); });
  host.appendChild(orbBtn);

  function mark() {
    buttons.forEach(function (b, i) {
      var on = i === active;
      if (on) b.el.setAttribute('aria-current', 'page'); else b.el.removeAttribute('aria-current');
      b.path.setAttribute('d', b.d[on ? 1 : 0]);
    });
  }

  function draw() {
    if (!w) return; // hidden (desktop)
    var s = split.x, g = geometry(s, w, n, hasOrb), d = g.dock;
    var loops = outline(g), path = pathString(loops);
    glass.style.clipPath = glass.style.webkitClipPath = 'path("' + path + '")';

    // Shadow and rim share the traced outline. Canvases overhang the bar by 24px.
    var P = new Path2D(path), H = FULL_H + 48;
    [shadow, rim].forEach(function (cv) {
      var c = cv.getContext('2d');
      c.setTransform(dpr, 0, 0, dpr, 0, 0); c.clearRect(0, 0, w + 48, H); c.translate(24, 24);
    });
    var cs = getComputedStyle(host), v = function (k, f) { return cs.getPropertyValue(k).trim() || f; };
    var c1 = shadow.getContext('2d');
    // Shadow only: the shape is drawn far off-canvas and only its offset shadow lands here,
    // so nothing opaque sits behind the frosted layer.
    [[2, 1, v('--lb-shadow-1', 'rgba(60,40,20,.10)')], [24, 10, v('--lb-shadow-2', 'rgba(60,40,20,.16)')]].forEach(function (sh) {
      c1.save();
      c1.shadowColor = sh[2]; c1.shadowBlur = sh[0] * dpr; c1.shadowOffsetX = 4000 * dpr; c1.shadowOffsetY = sh[1] * dpr;
      c1.translate(-4000, 0); c1.fillStyle = '#000'; c1.fill(P);
      c1.restore();
    });
    var c2 = rim.getContext('2d');
    // Pearl sheen on the upper half, then the specular rim: bright on top, faint below.
    var sheen = c2.createLinearGradient(0, 0, 0, FULL_H);
    sheen.addColorStop(0, v('--lb-sheen', 'rgba(255,255,255,.42)')); sheen.addColorStop(0.5, 'rgba(255,255,255,0)');
    c2.fillStyle = sheen; c2.fill(P);
    c2.lineWidth = 1; c2.strokeStyle = v('--lb-edge', 'rgba(70,50,30,.10)'); c2.stroke(P);
    c2.save(); c2.clip(P);
    var spec = c2.createLinearGradient(0, 0, 0, FULL_H);
    spec.addColorStop(0, v('--lb-rim', 'rgba(255,255,255,.95)'));
    spec.addColorStop(0.45, 'rgba(255,255,255,.18)'); spec.addColorStop(1, 'rgba(255,255,255,.42)');
    c2.lineWidth = 2; c2.strokeStyle = spec; c2.stroke(P);
    c2.restore();

    // Tabs follow the dock: labels blur and fold away, icons close up to the left.
    // Open: icon, label, dot. Folded: icon and dot, centred in the smaller dock.
    var tabW = (d.x1 - d.x0) / n, open = clamp(1 - s, 0, 1), top = d.cy - d.hh;
    var iconY = lerp(top + (2 * d.hh - ICON - 8) / 2, 8, open);
    buttons.forEach(function (b, i) {
      var x = d.x0 + tabW * i;
      b.el.style.left = x + 'px'; b.el.style.width = tabW + 'px';
      b.el.style.top = top + 'px'; b.el.style.height = 2 * d.hh + 'px';
      b.icon.style.transform = 'translate(' + (tabW / 2 - ICON / 2) + 'px,' + (iconY - top) + 'px)';
      b.label.style.top = (iconY + ICON + 2 - top) + 'px';
      b.label.style.opacity = seg(open, 0.35, 1);
      b.label.style.filter = 'blur(' + ((1 - open) * 6).toFixed(2) + 'px)';
      b.label.style.transform = 'translate(-50%,' + ((1 - open) * -8) + 'px) scale(' + lerp(0.7, 1, open) + ')';
    });
    var pw = Math.min(tabW - 8, lerp(48, 72, open)), ph = lerp(48, 56, open);
    var px = d.x0 + tabW * (pill.x + 0.5) - pw / 2;
    pillEl.style.width = pw + 'px'; pillEl.style.height = ph + 'px';
    pillEl.style.borderRadius = ph / 2 + 'px';
    pillEl.style.transform = 'translate(' + px + 'px,' + (d.cy - ph / 2) + 'px)';
    // Terracotta dot: under the label at rest, right under the icon once labels fold.
    var dotY = lerp(iconY + ICON + 4, FULL_H - 14, open);
    dot.style.transform = 'translate(' + (d.x0 + tabW * (pill.x + 0.5) - 2) + 'px,' + dotY + 'px)';

    if (g.orb) {
      var vis = seg(s, 0.45, 0.85);
      orbBtn.style.display = '';
      orbBtn.style.transform = 'translate(' + (g.orb.cx - ORB / 2) + 'px,' + (g.orb.cy - ORB / 2) + 'px)';
      orbBtn.firstChild.style.opacity = vis;
      orbBtn.firstChild.style.transform = 'scale(' + lerp(0.6, 1, vis) + ')';
      orbBtn.style.pointerEvents = vis > 0.6 ? 'auto' : 'none';
      orbBtn.tabIndex = vis > 0.6 ? 0 : -1;
    } else orbBtn.style.display = 'none';
  }

  function tick(ts) {
    var dt = last ? Math.min(0.05, (ts - last) / 1000) : 1 / 60; last = ts;
    var a = springStep(split, splitTo, dt), b = springStep(pill, active, dt);
    draw();
    raf = a || b ? requestAnimationFrame(tick) : 0;
    if (!raf) last = 0;
  }
  function kick() {
    if (still.matches) { split.x = splitTo; split.v = 0; pill.x = active; pill.v = 0; draw(); return; }
    if (!raf) raf = requestAnimationFrame(tick);
  }

  function onScroll() {
    var to = (window.scrollY || document.documentElement.scrollTop || 0) > THRESHOLD ? 1 : 0;
    if (to !== splitTo) { splitTo = to; kick(); }
  }

  function select(i, o) {
    i = clamp(i | 0, 0, n - 1);
    if (i !== active) { active = i; mark(); kick(); }
    if (!(o && o.silent)) onChange(i); // a tap on the current tab still reports
  }

  function measure() {
    w = host.clientWidth; dpr = Math.max(1, window.devicePixelRatio || 1);
    [shadow, rim].forEach(function (cv) { cv.width = Math.round((w + 48) * dpr); cv.height = Math.round((FULL_H + 48) * dpr); });
    draw();
  }

  mark(); measure(); onScroll(); split.x = splitTo; draw();
  window.addEventListener('scroll', onScroll, { passive: true });
  var ro = window.ResizeObserver ? new ResizeObserver(measure) : null;
  if (ro) ro.observe(host); else window.addEventListener('resize', measure);
  var mo = new MutationObserver(draw); // theme changes recolour the rim
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  return {
    select: select,
    setSearch: function (on) { on = !!on; if (on !== hasOrb) { hasOrb = on; draw(); } },
    active: function () { return active; },
    destroy: function () {
      cancelAnimationFrame(raf); window.removeEventListener('scroll', onScroll);
      if (ro) ro.disconnect(); else window.removeEventListener('resize', measure);
      mo.disconnect(); host.replaceChildren(); host.classList.remove('lbar');
    }
  };
}
