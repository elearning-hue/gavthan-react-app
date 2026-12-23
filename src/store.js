// ============================================================================
// store.js — keeps orders in step with the database.
//
// What it is for:
//   • A tap shows at once. The change is saved on this device, then sent.
//   • Losing Wi-Fi loses nothing. Unsent changes survive a reload and go out later.
//   • Open orders are checked every few seconds; the long bill history is not
//     downloaded again each time.
//   • A bill that is settled on one device cannot be altered by a late tap on another.
//
// The screen shows `server rows + unsent changes` (see orders.js), so a refresh that
// arrives in the middle of typing never makes a number jump back.
//
// No React in here. `db` is a supabase-js client, `disk` a localStorage-like object, `lock`
// lets one browser tab send at a time (tabs share the disk, so they share unsent changes).
// ============================================================================
import { applyChanges, finalTotal, kotOverlap } from './orders.js';

const TABLE = 'mh_customers';
const PAGE = 1000;               // PostgREST returns at most this many rows per request
export const OPEN_EVERY = 5000;  // open orders
export const TODAY_EVERY = 60000;    // bills settled today, on any device
export const ALL_EVERY = 15 * 60000; // whole history, to catch edits and deletions
const RETRY_MIN = 2000, RETRY_MAX = 30000;

export class SyncError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}
// Did the request fail to get through, as opposed to being refused?
export function isNetworkFault(r) {
  const e = (r && r.error) || r || {};
  const status = Number(r && r.status) || Number(e.status) || 0;
  if (status === 401 || status === 408 || status === 429 || status >= 500) return true;
  return /fetch|network|load failed|timed? ?out|abort|jwt expired/i.test(String(e.message || ''));
}
function fail(r) {
  if (isNetworkFault(r)) return new SyncError('offline', 'No connection to the server.');
  const e = r.error || r;
  return new SyncError('refused', e.message || e.details || JSON.stringify(e));
}
const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
const tidy = (row) => (row.items ? row : Object.assign({}, row, { items: [] }));
const newest = (a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0);

export function createStore({ db, signedIn, uid, disk, onChange, onNotice, now = Date.now, lock = (name, fn) => fn() }) {
  const CH = 'gv-ch:' + uid + ':', CACHE = 'gv-open:' + uid;
  let rows = new Map();     // id → row as last seen on the server
  let queue = [];           // unsent changes, oldest first: {key, cid, ...change}
  let touched = new Map();  // id → tick of our last write or delete, to ignore older replies
  let tick = 0, seq = 0;
  let sending = new Map();  // id → promise
  let retry = 0, retryT = 0, online = true, ready = false, whole = false, stopped = false;
  let timers = [], lastToday = 0, lastAll = 0, view = null, saveT = 0;

  // ── Disk: every call may throw (private mode, full), and none is essential ──
  const put = (k, v) => { try { disk.setItem(k, JSON.stringify(v)); return true; } catch { return false; /* memory only */ } };
  const del = (k) => { try { disk.removeItem(k); } catch { /* nothing to do */ } };
  const get = (k) => { try { return JSON.parse(disk.getItem(k)); } catch { return null; } };
  function restore() {
    const cached = get(CACHE);
    if (cached) { cached.forEach((r) => rows.set(r.id, tidy(r))); ready = true; }
    try {
      for (let i = 0; i < disk.length; i++) {
        const k = disk.key(i);
        if (k && k.indexOf(CH) === 0) { const c = get(k); if (c) queue.push(Object.assign(c, { key: k, kept: true })); }
      }
    } catch { /* memory only */ }
    queue.sort((a, b) => (a.key < b.key ? -1 : 1));
  }
  // Another tab has sent what is gone from the disk. Sending it again here would undo
  // whatever was corrected since.
  function dropSent() {
    const gone = (c) => { try { return c.kept && disk.getItem(c.key) === null; } catch { return false; } };
    if (queue.some(gone)) { queue = queue.filter((c) => !gone(c)); return true; }
    return false;
  }

  // ── What the screen sees ──
  function emit() {
    if (stopped) return;
    const by = new Map();
    queue.forEach((c) => { if (!by.has(c.cid)) by.set(c.cid, []); by.get(c.cid).push(c); });
    const old = new Map(((view && view.orders) || []).map((o) => [o.id, o]));
    const orders = [];
    const add = (id, row) => {
      const o = by.has(id) ? applyChanges(row, by.get(id)) : row;
      if (o) orders.push(old.has(id) && same(old.get(id), o) ? old.get(id) : o);
    };
    rows.forEach((row, id) => add(id, row));
    by.forEach((_, id) => { if (!rows.has(id)) add(id, null); });
    orders.sort(newest);
    const keep = view && orders.length === view.orders.length && orders.every((o, i) => o === view.orders[i]);
    const unsent = [...by.keys()];
    const next = {
      orders: keep ? view.orders : orders,
      unsent: view && same(view.unsent, unsent) ? view.unsent : unsent,
      changes: queue.length, online, ready, whole,
    };
    if (view && Object.keys(next).every((k) => next[k] === view[k])) return;
    view = next;
    onChange(view);
    clearTimeout(saveT);
    saveT = setTimeout(() => put(CACHE, [...rows.values()].filter((r) => r.status === 'active')), 300);
  }
  function setOnline(v) { if (online !== v) { online = v; emit(); } }

  // With an expired sign-in the database answers "no rows", not an error. Taken at face
  // value that would throw away unsent work, so every round checks first.
  async function session() {
    if (signedIn && !(await signedIn())) throw new SyncError('offline', 'No connection to the server.');
  }

  // ── Reading ──
  async function read(shape) {
    const out = [];
    for (let from = 0; ; from += PAGE) {
      await session();
      const r = await shape(db.from(TABLE).select('*')).range(from, from + PAGE - 1);
      if (r.error) throw fail(r);
      out.push(...(r.data || []));
      if ((r.data || []).length < PAGE) return out.map(tidy);
    }
  }
  // Take a reply into account, except for rows we wrote or deleted after asking.
  function take(list, asked) {
    list.forEach((r) => {
      if ((touched.get(r.id) || 0) > asked) return;
      if (!same(rows.get(r.id), r)) rows.set(r.id, r);
      if (!sending.has(r.id)) arrived(r);
    });
  }
  // A change whose answer was lost, but which the server shows: it did arrive. Forget it now,
  // or a later retry would undo what others did to the order in the meantime.
  function arrived(row) {
    const tried = queue.filter((c) => c.cid === row.id && c.tried);
    if (!tried.length) return;
    if (same(applyChanges(row, tried), row)) settleQueue(tried);
    else if (tried[0].type === 'create') settleQueue([tried[0]]);
  }
  function dropMissing(list, asked, test) {
    const ids = new Set(list.map((r) => r.id));
    const lost = [];
    rows.forEach((r, id) => { if (test(r) && !ids.has(id) && (touched.get(id) || 0) <= asked) lost.push(id); });
    return lost;
  }
  async function readOpen() {
    const asked = ++tick;
    const list = await read((q) => q.eq('status', 'active').order('created_at', { ascending: false }));
    take(list, asked);
    // Open here but not on the server: settled or deleted on another device.
    const lost = dropMissing(list, asked, (r) => r.status === 'active');
    if (lost.length) {
      const back = await read((q) => q.in('id', lost).order('id'));
      take(back, asked);
      const found = new Set(back.map((r) => r.id));
      lost.forEach((id) => { if (!found.has(id)) rows.delete(id); });
    }
    ready = true;
  }
  async function readToday() {
    const asked = ++tick;
    const start = new Date(now()); start.setHours(0, 0, 0, 0);
    const iso = start.toISOString();
    const isToday = (r) => r.status === 'settled' && r.settled_at && new Date(r.settled_at) >= start;
    const list = await read((q) => q.eq('status', 'settled').gte('settled_at', iso).order('settled_at', { ascending: false }).order('id'));
    take(list, asked);
    dropMissing(list, asked, isToday).forEach((id) => rows.delete(id));
    lastToday = now();
  }
  async function readAll() {
    const asked = ++tick;
    const list = await read((q) => q.order('created_at', { ascending: false }).order('id'));
    take(list, asked);
    dropMissing(list, asked, () => true).forEach((id) => rows.delete(id));
    ready = whole = true; lastAll = lastToday = now();
  }

  // One order, now. For a moment when a few seconds old is too old, such as a kitchen ticket.
  async function pull(cid) {
    const asked = ++tick;
    try {
      const list = await read((q) => q.eq('id', cid));
      take(list, asked); emit();
      return true;
    } catch (e) { if (e.code === 'offline') setOnline(false); return false; }
  }

  let busy = null;
  function refresh(all) {
    if (busy) return all ? busy.then(() => refresh(true)) : busy;
    busy = (async () => {
      try {
        dropSent();
        if (!ready) { await readOpen(); emit(); } // tables first, history after
        if (all || !whole || now() - lastAll > ALL_EVERY) await readAll();
        else { await readOpen(); if (now() - lastToday > TODAY_EVERY) await readToday(); }
        setOnline(true); emit();
        if (queue.length) flush();
        return true;
      } catch (e) {
        if (e.code === 'offline') setOnline(false); else onNotice({ type: 'error', message: e.message });
        emit();
        return false;
      } finally { busy = null; }
    })();
    return busy;
  }

  // ── Writing ──
  function change(cid, ch) {
    const key = CH + String(now()).padStart(14, '0') + '-' + String(seq++).padStart(6, '0') + '-' + cid;
    const c = Object.assign({ cid, key }, ch);
    c.kept = put(key, c);
    queue.push(c); emit();
    return send(cid);
  }
  function settleQueue(list) {
    const keys = new Set(list.map((c) => c.key));
    keys.forEach(del);
    queue = queue.filter((c) => !keys.has(c.key));
  }
  // One sender per order, so changes to an order go out in the order they were made.
  function send(cid) {
    if (sending.has(cid)) return sending.get(cid);
    const p = (async () => {
      const lost = [];
      let fault = null, seen = null, single = false;
      try {
        for (;;) {
          let list = [];
          try {
            const more = await lock('gv-send:' + uid + ':' + cid, async () => {
              if (dropSent()) emit();
              list = queue.filter((c) => c.cid === cid);
              if (stopped || !list.length) return false;
              if (single) list = list.slice(0, 1);
              await write(cid, list);
              return true;
            });
            if (!more) break;
          } catch (e) {
            if (e.code === 'offline' || !list.length) { setOnline(false); later(); return false; }
            // One bad change must not take the good ones with it: send them one at a time.
            if (e.code === 'refused' && list.length > 1) { single = true; continue; }
            // Nothing more can be saved on a closed order, or on one that was never made.
            if (e.code === 'closed' || list[0].type === 'create') list = queue.filter((c) => c.cid === cid);
            fault = e; seen = rows.get(cid) || applyChanges(null, list);
            lost.push(...list); settleQueue(list); emit();
          }
        }
        retry = 0; setOnline(true);
        return !fault;
      } finally {
        sending.delete(cid);
        if (fault) {
          onNotice({ type: fault.code === 'closed' ? 'closed' : 'error', message: fault.message, order: seen, lost });
          refresh();
        }
      }
    })();
    sending.set(cid, p);
    return p;
  }
  async function one(q) { const r = await q; if (r.error) throw fail(r); return r.data; }

  function done(cid, row, list) {
    rows.set(cid, tidy(row)); touched.set(cid, ++tick);
    settleQueue(list); emit();
  }
  // The version of a row that this write replaces, and the one it makes. Always later than
  // the last, so two writes in the same millisecond, or a device whose clock is behind,
  // cannot pass for the same version.
  const at = (q, row) => (row.updated_at ? q.eq('updated_at', row.updated_at) : q.is('updated_at', null));
  const nextStamp = (row) => new Date(Math.max(now(), (Date.parse(row.updated_at) || 0) + 1)).toISOString();
  // Remember that these went out, on what version, in case the answer never comes.
  function trying(list, base, stamp) {
    list.forEach((c) => { c.tried = { base, stamp }; if (c.kept) put(c.key, c); });
  }
  const sameTime = (a, b) => (a || null) === (b || null) || (!!a && !!b && Date.parse(a) === Date.parse(b));

  async function write(cid, list) {
    let before = null, checked = false, told = false;
    for (let tries = 0; tries < 8; tries++) {
      await session();
      const cur = await one(db.from(TABLE).select('*').eq('id', cid).maybeSingle());
      let saved;
      // A kitchen mark means nothing once the order is closed: drop it without a message.
      if ((!cur || cur.status !== 'active') && list.every((c) => c.type === 'kot')) {
        if (cur) done(cid, cur, list); else { rows.delete(cid); touched.set(cid, ++tick); settleQueue(list); emit(); }
        return;
      }
      if (!cur) {
        const first = list[0];
        if (first.type !== 'create') throw new SyncError('closed', 'deleted');
        const row = applyChanges(null, list);
        row.updated_at = nextStamp(row);
        trying(list, null, row.updated_at);
        const r = await db.from(TABLE).insert(row).select('*');
        if (r.error && String(r.error.code) === '23505') continue; // our first try did arrive
        if (r.error) throw fail(r);
        saved = (r.data && r.data[0]) || row;
      } else {
        // Our own unanswered write is the version we see now: it did arrive.
        const mine = list.filter((c) => c.tried && c.tried.stamp && sameTime(c.tried.stamp, cur.updated_at));
        if (mine.length) {
          done(cid, cur, mine);
          list = list.filter((c) => !mine.includes(c));
          if (!list.length) return;
        }
        // The kitchen mark lists what this device's ticket carried. Already marked means that
        // another device printed the same units.
        if (!told && list.some((c) => c.type === 'kot' && !(c.tried && c.tried.stamp) && kotOverlap(cur, c).length)) {
          told = true; onNotice({ type: 'twice', order: cur });
        }
        const next = applyChanges(cur, list);
        // Nothing left to do: an earlier try arrived and only its reply was lost.
        if (same(next, cur)) { done(cid, cur, list); return; }
        if (cur.status !== 'active') throw new SyncError('closed', 'settled');
        // Sent before without an answer, and someone else has written since. If ours did arrive,
        // they may have changed it back, and this would redo it. Only a person can tell.
        const old = list.find((c) => c.tried && c.type !== 'create' && c.type !== 'kot');
        if (!checked && old && old.tried.stamp && !sameTime(cur.updated_at, old.tried.base)) onNotice({ type: 'check', order: cur });
        checked = true;
        const fields = {};
        list.forEach((c) => {
          if (c.type === 'patch') Object.keys(c.fields).forEach((k) => { fields[k] = next[k]; });
          else fields.items = next.items || [];
        });
        // Write only if nobody else wrote since we read; otherwise read again and redo.
        fields.updated_at = nextStamp(cur);
        trying(list, cur.updated_at || null, fields.updated_at);
        const data = await one(at(db.from(TABLE).update(fields).eq('id', cid).eq('status', 'active'), cur).select('*'));
        if (!data || !data.length) {
          // Nothing written though nobody touched the row: the database does not allow it.
          if (before && same(before, cur)) throw new SyncError('refused', 'You are not allowed to change this order.');
          before = cur;
          trying(list, null, null); // answered: not written
          continue;
        }
        saved = data[0];
      }
      done(cid, saved, list);
      return;
    }
    throw new SyncError('offline', 'The order is busy on another device.');
  }
  function flush() {
    clearTimeout(retryT); retryT = 0;
    return Promise.all([...new Set(queue.map((c) => c.cid))].map(send));
  }
  function later() {
    if (retryT || stopped) return;
    retryT = setTimeout(flush, Math.min(RETRY_MAX, RETRY_MIN * Math.pow(2, retry++)));
  }

  // Settle once, with one bill number, for the amount the cashier agreed to. A number that was
  // drawn but not used is kept for the next try on the same order, so none goes missing.
  const drawn = new Map();
  async function settle(cid, settledAt, expected) {
    await send(cid);
    if (queue.some((c) => c.cid === cid)) throw new SyncError('offline', 'No connection to the server.');
    await session();
    const readRow = () => one(db.from(TABLE).select('*').eq('id', cid).maybeSingle());
    const keep = (r) => { rows.set(cid, tidy(r)); touched.set(cid, ++tick); emit(); return rows.get(cid); };
    let cur = await readRow();
    if (!cur) { rows.delete(cid); emit(); throw new SyncError('closed', 'deleted'); }
    cur = keep(cur);
    if (cur.status !== 'active') throw new SyncError('closed', 'settled');
    if (finalTotal(cur) !== expected) throw new SyncError('changed', 'The order changed on another device.');

    const no = drawn.get(cid) || await one(db.rpc('next_bill_no'));
    drawn.set(cid, no);
    let fault;
    for (let tries = 0; tries < 3; tries++) {
      const r = await at(db.from(TABLE).update({ status: 'settled', settled_at: settledAt, bill_no: no, updated_at: nextStamp(cur) })
        .eq('id', cid).eq('status', 'active'), cur).select('*');
      if (!r.error && r.data && r.data.length) { drawn.delete(cid); return keep(r.data[0]); }
      if (r.error && !isNetworkFault(r)) { drawn.delete(cid); throw fail(r); }
      // No row, or no reply: ask what the bill looks like now.
      const chk = await db.from(TABLE).select('*').eq('id', cid).maybeSingle();
      if (!chk.error && chk.data && chk.data.status === 'settled') {
        const row = keep(chk.data);
        drawn.delete(cid);
        if (String(row.bill_no) === String(no)) return row; // it did arrive
        throw new SyncError('closed', 'settled');
      }
      if (!chk.error && !chk.data) { rows.delete(cid); emit(); throw new SyncError('closed', 'deleted'); }
      if (!chk.error) {
        // Still open, and changed under us: only go on if the amount is the one agreed to.
        const was = cur;
        cur = keep(chk.data);
        if (finalTotal(cur) !== expected) throw new SyncError('changed', 'The order changed on another device.');
        if (!r.error && same(was, cur)) throw new SyncError('refused', 'You are not allowed to settle this order.');
      }
      fault = r.error ? r : { error: { message: 'network' } };
      await new Promise((ok) => setTimeout(ok, 400 * (tries + 1)));
    }
    setOnline(false);
    throw fail(fault);
  }
  // Delete what the person was looking at: `seen` is the order as it was on their screen. An
  // order that was settled, or whose amount changed, since then is left alone.
  async function remove(cid, seen) {
    if (sending.has(cid)) await sending.get(cid);
    const waiting = queue.filter((c) => c.cid === cid);
    // Made here and never sent: there is nothing on the server to ask about.
    const local = !rows.has(cid) && waiting.length && waiting[0].type === 'create' && !waiting[0].tried;
    if (!local) {
      await session();
      const readRow = () => one(db.from(TABLE).select('*').eq('id', cid).maybeSingle());
      const check = (cur) => {
        rows.set(cid, tidy(cur)); touched.set(cid, ++tick); emit();
        if (cur.status !== seen.status) throw new SyncError('closed', 'settled');
        if (finalTotal(applyChanges(cur, waiting)) !== finalTotal(seen)) throw new SyncError('changed', 'The order changed on another device.');
      };
      let cur = await readRow();
      for (let tries = 0; cur; tries++) {
        check(cur);
        const r = await at(db.from(TABLE).delete().eq('id', cid).eq('status', cur.status), cur).select('id');
        if (r.error) { if (isNetworkFault(r)) setOnline(false); throw fail(r); }
        if (r.data && r.data.length) break;
        // The database hides a refused delete: it answers "0 rows", not an error.
        const was = cur;
        cur = await readRow();
        if (cur && (same(was, cur) || tries > 4)) throw new SyncError('refused', 'You are not allowed to delete this order.');
      }
    }
    drawn.delete(cid);
    settleQueue(queue.filter((c) => c.cid === cid));
    touched.set(cid, ++tick); rows.delete(cid); emit();
  }
  // Name or phone on a bill that is already settled. Not queued: it needs an answer now.
  async function amend(cid, fields) {
    await session();
    const data = await one(db.from(TABLE).update(fields).eq('id', cid).select('*'));
    if (!data || !data.length) throw new SyncError('refused', 'This bill could not be changed.');
    rows.set(cid, tidy(data[0])); touched.set(cid, ++tick); emit();
  }

  return {
    start() {
      restore(); emit(); refresh(true);
      timers.push(setInterval(() => { if (typeof document === 'undefined' || !document.hidden) refresh(); }, OPEN_EVERY));
    },
    stop() { stopped = true; timers.forEach(clearInterval); clearTimeout(retryT); clearTimeout(saveT); },
    refresh, flush, change, settle, remove, amend, pull,
    get view() { return view; },
  };
}

// Signing out takes the customers' names off this device. Unsent changes stay.
export function forgetOrders(disk) {
  try {
    const keys = [];
    for (let i = 0; i < disk.length; i++) keys.push(disk.key(i));
    keys.forEach((k) => { if (k && k.indexOf('gv-open:') === 0) disk.removeItem(k); });
  } catch { /* storage is off: nothing was saved */ }
}
