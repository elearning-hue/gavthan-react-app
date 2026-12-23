import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore, forgetOrders, isNetworkFault } from '../src/store.js';
import { finalTotal, removalOf, kotSent, kotNew } from '../src/orders.js';
import { fakeDb, fakeDisk } from './fake-db.js';

const poha = { id: 'm1', name: 'Poha', cat: 'B', price: 60 };
const row = (id, extra) => ({ id, name: id, room: 'T1', phone: '', items: [], status: 'active', created_at: '2026-01-01T00:00:0' + id.length, date: '2026-01-01', updated_at: null, ...extra });
let n = 0;
const add = (item = poha) => ({ type: 'add', item, at: 'at' + n++ });
const settled = '2026-01-02T00:00:00.000Z';

async function open(rows, opt = {}) {
  const db = opt.db || fakeDb({ mh_customers: rows });
  const disk = opt.disk || fakeDisk();
  const notes = [], views = [];
  const st = createStore({ db, uid: 'u', signedIn: async () => !opt.expired, disk, onChange: (v) => views.push(v), onNotice: (x) => notes.push(x) });
  st.start(); await st.refresh();
  return { db, disk, st, notes, views, get: (id) => st.view.orders.find((o) => o.id === id), srv: (id) => db.tables.mh_customers.find((o) => o.id === id) };
}

test('a tap shows before the server answers', async (t) => {
  const s = await open([row('a')]); t.after(s.st.stop);
  s.db.delay = 20;
  const p = s.st.change('a', add());
  assert.equal(s.get('a').items[0].qty, 1);
  assert.equal(s.srv('a').items.length, 0);
  await p;
  assert.equal(s.srv('a').items[0].qty, 1);
  assert.deepEqual(s.st.view.unsent, []);
});
test('a fast burst loses nothing, even with a refresh in the middle', async (t) => {
  const s = await open([row('a')]); t.after(s.st.stop);
  s.db.delay = 3;
  const ps = [];
  for (let i = 0; i < 20; i++) { ps.push(s.st.change('a', add())); if (i === 8) s.st.refresh(); assert.equal(s.get('a').items[0].qty, i + 1); }
  await Promise.all(ps); await s.st.refresh();
  assert.equal(s.srv('a').items[0].qty, 20);
  assert.equal(s.get('a').items[0].qty, 20);
});
test('two devices adding to one order both count', async (t) => {
  const s = await open([row('a')]); const z = await open(null, { db: s.db });
  t.after(() => { s.st.stop(); z.st.stop(); });
  s.db.delay = 1;
  const ps = [];
  for (let i = 0; i < 6; i++) ps.push(s.st.change('a', add()), z.st.change('a', add({ ...poha, id: 'm2' })));
  await Promise.all(ps);
  await s.st.flush(); await z.st.flush();
  assert.deepEqual(s.srv('a').items.map((i) => i.qty).sort(), [6, 6]);
});
test('offline work survives a reload and is sent later', async (t) => {
  const s = await open([row('a')]);
  s.db.down = true;
  s.st.change('a', add()); await s.st.change('a', { type: 'patch', fields: { discount_on: true, discount_pct: 10 } });
  await s.st.change('n', { type: 'create', row: row('n') }); await s.st.change('n', add());
  assert.equal(s.st.view.online, false);
  await new Promise((r) => setTimeout(r, 350)); // the open orders are saved shortly after a change
  s.st.stop();
  const z = await open(null, { db: s.db, disk: s.disk }); t.after(z.st.stop);
  assert.equal(z.get('a').items[0].qty, 1);
  assert.equal(z.get('n').items[0].qty, 1);
  s.db.down = false;
  await z.st.refresh(); await z.st.flush();
  assert.equal(z.srv('a').items[0].qty, 1);
  assert.equal(z.srv('a').discount_pct, 10);
  assert.equal(z.srv('n').items[0].qty, 1);
  assert.equal(z.st.view.changes, 0);
  assert.equal([...Array(z.disk.length)].filter((_, i) => z.disk.key(i).startsWith('gv-ch:')).length, 0);
});
test('a lost reply does not add the plate twice', async (t) => {
  const s = await open([row('a')]); t.after(s.st.stop);
  s.db.loseReply = true;
  await s.st.change('a', add());
  assert.equal(s.st.view.changes, 1);
  await s.st.flush();
  assert.equal(s.srv('a').items[0].qty, 1);
  assert.equal(s.st.view.changes, 0);
});
test('a lost reply to a new order does not make two', async (t) => {
  const s = await open([]); t.after(s.st.stop);
  s.db.loseReply = true;
  await s.st.change('n', { type: 'create', row: row('n') });
  await s.st.flush();
  assert.equal(s.db.tables.mh_customers.length, 1);
  assert.equal(s.st.view.changes, 0);
});
test('a late tap cannot alter a settled bill, and staff are told', async (t) => {
  const s = await open([row('a', { items: [{ ...poha, qty: 1, times: ['x'] }] })]); t.after(s.st.stop);
  Object.assign(s.srv('a'), { status: 'settled', bill_no: 9, settled_at: settled });
  await s.st.change('a', add());
  assert.equal(s.srv('a').items[0].qty, 1);
  assert.equal(s.notes[0].type, 'closed');
  await s.st.refresh();
  assert.equal(s.get('a').status, 'settled');
});
test('settle sends waiting taps first, and gives one number', async (t) => {
  const s = await open([row('a')]); t.after(s.st.stop);
  s.st.change('a', add()); s.st.change('a', add());
  const r = await s.st.settle('a', settled, 120);
  assert.equal(r.bill_no, 401);
  assert.equal(s.srv('a').status, 'settled');
  assert.equal(finalTotal(s.srv('a')), 120);
  await assert.rejects(s.st.settle('a', settled, 120), { code: 'closed' });
  assert.equal(s.db.nextBill, 402);
});
test('settle stops when the amount is not the one agreed to', async (t) => {
  const s = await open([row('a', { items: [{ ...poha, qty: 1, times: ['x'] }] })]); t.after(s.st.stop);
  s.srv('a').items[0].qty = 3;
  await assert.rejects(s.st.settle('a', settled, 60), { code: 'changed' });
  assert.equal(s.db.nextBill, 401);
  assert.equal(finalTotal(s.get('a')), 180);
});
test('settle offline changes nothing', async (t) => {
  const s = await open([row('a', { items: [{ ...poha, qty: 1, times: ['x'] }] })]); t.after(s.st.stop);
  s.db.down = true;
  await assert.rejects(s.st.settle('a', settled, 60), { code: 'offline' });
  assert.equal(s.get('a').status, 'active');
});
test('settle with a lost reply finds its own bill', async (t) => {
  const s = await open([row('a', { items: [{ ...poha, qty: 1, times: ['x'] }] })]); t.after(s.st.stop);
  s.db.loseReply = true;
  assert.equal((await s.st.settle('a', settled, 60)).bill_no, 401);
  assert.equal(s.db.nextBill, 402);
});
test('orders settled or deleted elsewhere leave the open list', async (t) => {
  const s = await open([row('a'), row('bb')]); t.after(s.st.stop);
  Object.assign(s.srv('a'), { status: 'settled', settled_at: settled, bill_no: 5 });
  s.db.tables.mh_customers = s.db.tables.mh_customers.filter((r) => r.id !== 'bb');
  await s.st.refresh();
  assert.equal(s.get('a').bill_no, 5);
  assert.equal(s.get('bb'), undefined);
});
test('a delete stays deleted, and a refused delete is reported', async (t) => {
  const s = await open([row('a'), row('bb')]); t.after(s.st.stop);
  await s.st.remove('a'); await s.st.refresh(true);
  assert.equal(s.get('a'), undefined);
  const keep = s.db.tables.mh_customers;
  const from = s.db.from;
  s.db.from = (name) => { const q = from(name); q.delete = () => q.in('id', []); return q; }; // row security: 0 rows
  await assert.rejects(s.st.remove('bb'), { code: 'refused' });
  assert.equal(keep.length, 1);
});
test('an unchanged refresh does not redraw', async (t) => {
  const s = await open([row('a')]); t.after(s.st.stop);
  const before = s.views.length;
  await s.st.refresh(); await s.st.refresh();
  assert.equal(s.views.length, before);
});
test('a refresh does not download the history again', async (t) => {
  const s = await open([row('a'), ...Array.from({ length: 30 }, (_, i) => row('s' + i, { status: 'settled', settled_at: settled }))]); t.after(s.st.stop);
  const from = s.db.from; let got = 0;
  s.db.from = (name) => { const q = from(name), th = q.then; q.then = (a, b) => th((r) => { got += [].concat(r.data || []).length; return r; }).then(a, b); return q; };
  await s.st.refresh();
  assert.equal(got, 1);
});
test('removing goes through too', async (t) => {
  const s = await open([row('a', { items: [{ ...poha, qty: 2, times: ['x', 'y'] }] })]); t.after(s.st.stop);
  await s.st.change('a', removalOf(s.get('a'), 'm1'));
  assert.deepEqual(s.srv('a').items[0].times, ['x']);
});
test('signing out clears names but not unsent work', async () => {
  const d = fakeDisk(); d.setItem('gv-open:u', '[]'); d.setItem('gv-ch:u:1', '{}'); d.setItem('gh-theme', 'dark');
  forgetOrders(d);
  assert.deepEqual([d.key(0), d.key(1), d.length], ['gv-ch:u:1', 'gh-theme', 2]);
});
test('faults: no connection is not the same as refused', () => {
  assert.equal(isNetworkFault({ error: { message: 'TypeError: Failed to fetch' }, status: 0 }), true);
  assert.equal(isNetworkFault({ error: { message: 'x' }, status: 503 }), true);
  assert.equal(isNetworkFault({ error: { code: '42501', message: 'row-level security' }, status: 403 }), false);
});
test('an expired sign-in never looks like "all orders are gone"', async (t) => {
  const opt = {};
  const s = await open([row('a')], opt); t.after(s.st.stop);
  opt.expired = true;
  s.db.tables.mh_customers = []; // what row security shows a stranger
  await s.st.refresh(); await s.st.change('a', add());
  assert.equal(s.get('a').items[0].qty, 1);
  assert.equal(s.st.view.changes, 1);
  assert.equal(s.st.view.online, false);
  assert.equal(s.notes.length, 0);
});
test('a change the database does not allow is reported, not retried for ever', async (t) => {
  const s = await open([row('a')]); t.after(s.st.stop);
  const from = s.db.from;
  s.db.from = (name) => { const q = from(name), up = q.update; q.update = (v) => { up(v); return q.in('id', []); }; return q; };
  await s.st.change('a', add());
  assert.equal(s.notes[0].type, 'error');
  assert.equal(s.st.view.changes, 0);
  assert.equal(s.st.view.online, true);
  assert.equal(s.get('a').items.length, 0);
});
test('a KOT printed on one device is known on the other', async (t) => {
  const s = await open([row('a')]); const z = await open(null, { db: s.db });
  t.after(() => { s.st.stop(); z.st.stop(); });
  await s.st.change('a', add()); await z.st.refresh();
  z.st.change('a', add()); // not on the ticket printed next by the first device
  await s.st.change('a', kotSent(s.get('a'))); await z.st.flush(); await z.st.refresh();
  assert.equal(z.get('a').items[0].qty, 2);
  assert.equal(kotNew(z.get('a'))[0].qty, 1);
});
test('a KOT mark that arrives after settling is dropped quietly', async (t) => {
  const s = await open([row('a')]); t.after(s.st.stop);
  await s.st.change('a', add());
  Object.assign(s.srv('a'), { status: 'settled', bill_no: 9, settled_at: settled });
  await s.st.change('a', kotSent(s.get('a')));
  assert.equal(s.notes.length, 0);
  assert.equal(s.st.view.changes, 0);
  assert.equal(s.srv('a').items[0].kot, undefined);
});
