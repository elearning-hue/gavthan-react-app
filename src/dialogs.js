// ============================================================================
// dialogs.js — questions and short messages, in the app's own look.
//
//   ask({title, body, ok, danger})        → Promise<boolean>
//   askFor({title, body, label, check…})  → Promise<string|null>   (null = cancelled)
//   say(text, {kind, action, ms})         a message that goes away by itself
//
// These replace alert/confirm/prompt, which freeze the whole app (sync included), can
// not hide a password, and are switched off in some installed-app windows.
// Built on <dialog>, so focus stays inside, Escape closes, and the page behind is inert.
// ============================================================================
let t = (s) => s;
export function setTranslate(fn) { t = fn; }

const el = (tag, props, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter(Boolean));
  return n;
};
export function openModal(d) { if (d.showModal) d.showModal(); else d.setAttribute('open', ''); }

let ids = 0;
function sheet(o, input) {
  return new Promise((resolve) => {
    const from = document.activeElement;
    const titleId = 'dlg-' + ++ids, bodyId = titleId + 'b';
    const no = el('button', { type: 'button', className: 'btn', textContent: t(o.cancel || 'Cancel') });
    const yes = el('button', { type: 'submit', className: 'btn ' + (o.danger ? 'btn-d' : 'btn-a'), textContent: t(o.ok || 'OK') });
    const bad = el('div', { className: 'say bad', role: 'alert' });
    const form = el('form', { className: 'modal dlg', noValidate: true },
      el('h2', { id: titleId, className: 'dlg-t', textContent: t(o.title) }),
      o.body && el('p', { id: bodyId, className: 'dlg-b', textContent: t(o.body) }),
      input && el('label', { className: 'dlg-f' }, el('span', { className: 'lbl', textContent: t(o.label) }), input),
      input && bad,
      el('div', { className: 'two' }, no, yes));
    const d = el('dialog', { className: 'ovl' }, form);
    d.setAttribute('aria-labelledby', titleId);
    if (o.body) d.setAttribute('aria-describedby', bodyId);
    let over = false;
    const end = (v) => {
      if (over) return; over = true;
      d.remove(); resolve(v);
      if (from && from.isConnected) from.focus({ preventScroll: true });
    };
    const none = input ? null : false;
    no.onclick = () => end(none);
    d.addEventListener('cancel', (e) => { e.preventDefault(); end(none); });
    d.addEventListener('close', () => end(none));
    d.addEventListener('mousedown', (e) => { if (e.target === d) end(none); });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!input) return end(true);
      const err = o.check && o.check(input.value);
      if (err) { bad.textContent = t(err); input.setAttribute('aria-invalid', 'true'); input.focus(); return; }
      end(input.value);
    });
    document.body.append(d);
    openModal(d);
    // A destructive question starts on Cancel, so a stray Enter does no harm.
    (input || (o.danger ? no : yes)).focus();
    if (input) input.select();
  });
}
export const ask = (o) => sheet(o);
export const askFor = (o) => sheet(o, el('input', {
  type: o.type || 'text', value: o.value || '', inputMode: o.type === 'tel' ? 'numeric' : '', autocomplete: o.type === 'password' ? 'new-password' : 'off',
}));

let host = null;
export function say(text, o = {}) {
  if (!host) host = el('div', { className: 'toasts' });
  // Everything outside an open dialog is inert, so the message has to sit inside it.
  const open = [...document.querySelectorAll('dialog[open]')].pop() || document.body;
  if (host.parentNode !== open) { host.replaceChildren(); open.append(host); }
  const bad = o.kind === 'bad';
  const n = el('div', { className: 'toast' + (bad ? ' bad' : '') }, el('span', { textContent: t(text) }));
  n.setAttribute('role', bad ? 'alert' : 'status');
  const gone = () => { clearTimeout(timer); n.remove(); };
  if (o.action) n.append(el('button', { type: 'button', className: 'btn xs', textContent: t(o.action.label), onclick: () => { gone(); o.action.fn(); } }));
  const x = el('button', { type: 'button', className: 'toast-x', textContent: '×', onclick: gone });
  x.setAttribute('aria-label', t('Close'));
  n.append(x);
  while (host.children.length > 2) host.firstChild.remove();
  host.append(n);
  let timer = setTimeout(gone, o.ms || (bad || o.action ? 8000 : 3500));
  n.onmouseenter = () => clearTimeout(timer);
  n.onmouseleave = () => { timer = setTimeout(gone, 3000); };
}
export const oops = (text) => say(text, { kind: 'bad' });
