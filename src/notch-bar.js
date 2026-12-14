// ============================================================================
// notch-bar.js — "Floating Notch" animated bottom tab bar. No dependencies.
//
//   var bar = createNotchBar(hostEl, { tabs, active: 0, onChange: function (i) {} });
//   bar.select(2);                    // from code: animates and calls onChange
//   bar.select(2, { silent: true });  // animates only (the app already knows)
//   bar.active();                     // current index
//   bar.destroy();
//
// tabs: [{ label, icon: 'receipt' }], two to four of them.
// Colours are read from CSS on the host (see .notchbar) and follow the app's theme live:
//   --nb-accent, --nb-on-accent, --nb-lit (#rrggbb), and --accent-grad when a gradient is set.
//
// Every moving value comes from frame(p, start, to), a pure function of the tap's
// progress p (0 to 1). Nothing is left to CSS transitions, so any p can be drawn on
// its own and a tap that lands mid-flight simply starts from the values on screen.
//
//   Press   0.00 - 0.15  the tapped icon dips and takes the accent colour
//   Travel  0.10 - 0.60  circle sinks behind the bar, notch slides, the icon switches
//                        while the circle is down
//   Settle  0.56 - 1.00  circle pops out with an overshoot, notch wobbles once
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
  ]
};

// ── Measurements, in CSS px. y = 0 is the bar's top edge. ───────────────────
export var BAR_H = 64;            // bar height above the home-indicator area
export var RISE = 56;             // room above the bar for the circle, overshoot and shadow
var PAD = 16;                     // side inset, keeps the outer notches off the screen edge
var ICON = Math.round(BAR_H * 0.44);
var ICON_Y = 23;                  // centre of a resting icon (its label sits below)
var CIRCLE_R = 26;
var CIRCLE_Y = -2;                // centre of the floating circle at rest
var SINK = 37;                    // how far it drops behind the bar
var NOTCH_R = 33;                 // circle radius + a 7px gap
var NOTCH_D = NOTCH_R + CIRCLE_Y; // depth that keeps that gap even all round
var LIP = 16;                     // radius of the soft shoulders either side of the notch

// ── Timeline (pure) ─────────────────────────────────────────────────────────
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function lerp(a, b, u) { return a + (b - a) * u; }
function seg(p, a, b) { return clamp((p - a) / (b - a), 0, 1); } // local progress of an act
function ease(u) { return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2; }

/** Length of a trip in ms: 1.05 s to the next tab, 100 ms more per extra tab. */
export function tripMs(fromX, to) {
  return 1050 + 100 * clamp(Math.abs(to - fromX) - 1, 0, 3);
}

/**
 * Everything that moves, at progress [p] of a tap.
 *   start: { x, lift, depth, tab }  what was on screen when the tap landed
 *   to:    index of the tapped tab
 * x is the notch position in tab units, lift the circle's height (0 sunk, 1 at rest),
 * depth the notch depth (1 at rest), tab whose icon the circle carries,
 * press how far the tapped icon is pushed in (0 to 1).
 */
export function frame(p, start, to) {
  p = clamp(p, 0, 1);
  var travel = ease(seg(p, 0.2, 0.6));
  var sink = seg(p, 0.1, 0.32);
  var pop = seg(p, 0.56, 1);
  var wobble = seg(p, 0.6, 1);

  var lift = pop > 0
    ? 1 - Math.exp(-3.2 * pop) * Math.cos(2 * Math.PI * 1.4 * pop) * (1 - pop) // rings out to exactly 1
    : start.lift * (1 - sink * sink);

  var depth = lerp(start.depth, 1, travel)
    * (1 - 0.28 * Math.sin(Math.PI * travel))                                  // shallower mid-way
    * (1 + 0.2 * Math.sin(2 * Math.PI * wobble) * Math.pow(1 - wobble, 1.5));  // one wobble

  return {
    x: lerp(start.x, to, travel),
    lift: lift,
    depth: depth,
    tab: p < 0.4 ? start.tab : to,                                             // hard switch while sunk
    press: p < 0.15 ? Math.sin(Math.PI * p / 0.15) : 0
  };
}

// ── Drawing ─────────────────────────────────────────────────────────────────
// Circular arc as cubic curves (a quarter turn at most per curve).
function arc(c, cx, cy, r, a0, a1) {
  var n = Math.max(1, Math.ceil(Math.abs(a1 - a0) / (Math.PI / 2) - 1e-6));
  var d = (a1 - a0) / n, k = 4 / 3 * Math.tan(d / 4) * r;
  for (var i = 0; i < n; i++) {
    var a = a0 + d * i, b = a + d;
    c.bezierCurveTo(
      cx + r * Math.cos(a) - k * Math.sin(a), cy + r * Math.sin(a) + k * Math.cos(a),
      cx + r * Math.cos(b) + k * Math.sin(b), cy + r * Math.sin(b) - k * Math.cos(b),
      cx + r * Math.cos(b), cy + r * Math.sin(b));
  }
}

// The top edge, left to right. Shoulders and notch are tangent arcs, so there is no kink.
function edge(c, w, corner, cx, depth) {
  var cy = depth * NOTCH_D - NOTCH_R;
  var reach = Math.sqrt(Math.pow(NOTCH_R + LIP, 2) - Math.pow(LIP - cy, 2));
  var th = Math.atan2(cy - LIP, reach), H = Math.PI / 2;
  c.moveTo(0, corner);
  if (corner) arc(c, corner, corner, corner, Math.PI, Math.PI + H);
  c.lineTo(cx - reach, 0);
  arc(c, cx - reach, LIP, LIP, -H, th);
  arc(c, cx, cy, NOTCH_R, Math.PI + th, -th);
  arc(c, cx + reach, LIP, LIP, Math.PI - th, Math.PI + H);
  c.lineTo(w - corner, 0);
  if (corner) arc(c, w - corner, corner, corner, -H, 0);
}

function rgba(hex, a) {
  var n = parseInt(hex.slice(1), 16);
  return 'rgba(' + (n >> 16) + ',' + (n >> 8 & 255) + ',' + (n & 255) + ',' + a + ')';
}

function drawIcon(c, path, x, y, scale, color) {
  var k = ICON / 256 * scale;
  c.save();
  c.translate(x, y); c.scale(k, k); c.translate(-128, -128);
  c.fillStyle = color; c.fill(path);
  c.restore();
}

// ── Component ───────────────────────────────────────────────────────────────
export function createNotchBar(host, opts) {
  var tabs = opts.tabs, n = tabs.length;
  var onChange = opts.onChange || function () {};
  var target = clamp(opts.active || 0, 0, n - 1);
  var now = { x: target, lift: 1, depth: 1, tab: target, press: 0 };
  var trip = null, raf = 0, w = 0, h = 0, dpr = 1, look = {};
  var still = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };

  var glyphs = tabs.map(function (tb) {
    var d = ICONS[tb.icon] || ICONS.receipt;
    return [new Path2D(d[0]), new Path2D(d[1])];
  });

  host.classList.add('notchbar');
  var canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  var ctx = canvas.getContext('2d');
  var row = document.createElement('div');
  row.className = 'notchbar-row';
  var buttons = tabs.map(function (tb, i) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = tb.label;
    b.addEventListener('click', function () { select(i); });
    row.appendChild(b);
    return b;
  });
  host.appendChild(canvas);
  host.appendChild(row);

  function mark() {
    buttons.forEach(function (b, i) {
      if (i === target) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
  }

  function draw() {
    if (!w || !h) return; // hidden (desktop)
    var cell = (w - 2 * PAD) / n;
    var at = function (i) { return PAD + cell * (i + 0.5); };
    var nx = at(now.x), c = ctx;
    var corner = clamp(at(0) - 48, 0, 22);
    var bar = new Path2D();
    edge(bar, w, corner, nx, now.depth);
    bar.lineTo(w, h - RISE + 2); bar.lineTo(0, h - RISE + 2); bar.closePath();

    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    c.translate(0, RISE);

    // Layered shadows: contact, mid, ambient. Canvas shadows ignore the transform, so scale by dpr.
    c.fillStyle = look.bar;
    [[1, 0, 1], [6, -2, 0.8], [22, -6, 1]].forEach(function (s) {
      c.shadowColor = 'rgba(15,18,28,' + look.shade * s[2] + ')';
      c.shadowBlur = s[0] * 2 * dpr; c.shadowOffsetY = s[1] * dpr;
      c.fill(bar);
    });
    c.shadowColor = 'transparent'; c.shadowBlur = 0; c.shadowOffsetY = 0;

    // Circle, behind the bar so that sinking hides it.
    var accent = look.accent;
    var up = clamp(now.lift, 0, 1);
    var scale = now.lift < 1 ? lerp(0.25, 1, up) : 1 + (now.lift - 1) * 0.35;
    var cy = CIRCLE_Y + (1 - now.lift) * SINK, r = CIRCLE_R * scale;
    if (now.lift > 0.02) {
      c.save();
      c.shadowColor = rgba(accent, 0.5 * up); c.shadowBlur = 18 * dpr; c.shadowOffsetY = 8 * dpr;
      // Same fill as the app's primary button: the gradient if the theme has one, else solid.
      var fill = c.createLinearGradient(nx - r * 0.7, cy - r * 0.7, nx + r * 0.7, cy + r * 0.7);
      fill.addColorStop(0, look.fill[0]); fill.addColorStop(1, look.fill[1]);
      c.fillStyle = fill;
      c.beginPath(); c.arc(nx, cy, r, 0, 2 * Math.PI); c.fill();
      c.restore();
      c.strokeStyle = 'rgba(255,255,255,.34)'; c.lineWidth = 1;
      c.beginPath(); c.arc(nx, cy, r - 0.5, Math.PI * 1.15, Math.PI * 1.85); c.stroke();
      drawIcon(c, glyphs[now.tab][1], nx, cy, scale, look.on);
    }

    c.fillStyle = look.bar; c.fill(bar);
    c.save();
    c.clip(bar);
    // The circle's light falling on the bar below it.
    var glow = c.createRadialGradient(nx, cy + r, 4, nx, cy + r, 46);
    glow.addColorStop(0, rgba(accent, 0.24 * up)); glow.addColorStop(1, rgba(accent, 0));
    c.fillStyle = glow; c.fillRect(nx - 50, -2, 100, 80);
    // Hairline highlight along the top edge (clipped to its inner half).
    c.strokeStyle = look.line; c.lineWidth = 2;
    c.beginPath(); edge(c, w, corner, nx, now.depth); c.stroke();
    c.restore();

    // Resting icons make way for the notch, purely by distance from it.
    tabs.forEach(function (tb, i) {
      var v = seg(Math.abs(at(i) - nx), 26, 60);
      if (v <= 0) return;
      var pressed = trip && i === target;
      c.globalAlpha = v;
      drawIcon(c, glyphs[i][0], at(i), ICON_Y + 8 * (1 - v),
        (0.6 + 0.4 * v) * (pressed ? 1 - 0.22 * now.press : 1), pressed ? look.lit : look.ink);
      c.globalAlpha = 1;
    });
  }

  function tick(ts) {
    if (!trip) return;
    if (trip.t0 == null) trip.t0 = ts; // count from the first frame: the app may be busy rendering the new page
    var p = clamp((ts - trip.t0) / trip.ms, 0, 1);
    now = frame(p, trip.start, target);
    if (p >= 1) trip = null;
    draw();
    raf = trip ? requestAnimationFrame(tick) : 0;
  }

  function select(i, o) {
    i = clamp(i | 0, 0, n - 1);
    if (i !== target) {
      target = i;
      mark();
      cancelAnimationFrame(raf);
      if (still.matches || !w) {
        trip = null; now = frame(1, now, i); draw();
      } else {
        trip = { start: now, ms: tripMs(now.x, i), t0: null };
        raf = requestAnimationFrame(tick);
      }
    }
    // Tapping the current tab still reports, so the app can return to that tab's first screen.
    if (!(o && o.silent)) onChange(i);
  }

  function readLook() {
    var cs = getComputedStyle(host);
    var v = function (k, d) { return cs.getPropertyValue(k).trim() || d; };
    var accent = v('--nb-accent', '#c2591b');
    var grad = v('--accent-grad', '').match(/#[0-9a-f]{6}/gi) || [];
    look = {
      bar: v('--nb-bar', '#fff'), ink: v('--nb-ink', '#6b7280'), line: v('--nb-line', '#fff'),
      shade: parseFloat(v('--nb-shade', '.07')),
      accent: accent, on: v('--nb-on-accent', '#fff'), lit: v('--nb-lit', accent),
      fill: grad.length > 1 ? [grad[0], grad[grad.length - 1]] : [accent, accent]
    };
  }
  function measure() {
    w = host.clientWidth; h = host.clientHeight;
    dpr = Math.max(1, window.devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    draw();
  }

  readLook(); mark(); measure();
  var ro = window.ResizeObserver ? new ResizeObserver(measure) : null;
  if (ro) ro.observe(host); else window.addEventListener('resize', measure);
  var mo = new MutationObserver(function () { readLook(); draw(); });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });

  return {
    select: select,
    active: function () { return target; },
    destroy: function () {
      cancelAnimationFrame(raf); trip = null;
      if (ro) ro.disconnect(); else window.removeEventListener('resize', measure);
      mo.disconnect();
      host.removeChild(canvas); host.removeChild(row);
    }
  };
}
