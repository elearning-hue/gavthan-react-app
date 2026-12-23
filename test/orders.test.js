import test from 'node:test';
import assert from 'node:assert/strict';
import { applyChange, applyChanges, removalOf, kotNew, kotSent, kotStarted, finalTotal, discountAmt, itemTimes, stamp } from '../src/orders.js';

const poha = { id: 'm1', name: 'Poha', cat: 'Breakfast', price: 60 };
const base = () => ({ id: 'a', status: 'active', items: [] });
const add = (at) => ({ type: 'add', item: poha, at });

test('adding twice with the same stamp adds one plate', () => {
  const o = applyChanges(base(), [add('t1'), add('t1'), add('t2')]);
  assert.equal(o.items[0].qty, 2);
  assert.deepEqual(o.items[0].times, ['t1', 't2']);
});
test('removing takes the newest unit, and only once', () => {
  let o = applyChanges(base(), [add('t1'), add('t2')]);
  const off = removalOf(o, 'm1');
  assert.equal(off.at, 't2');
  o = applyChanges(o, [off, off]);
  assert.equal(o.items[0].qty, 1);
  o = applyChange(o, removalOf(o, 'm1'));
  assert.equal(o.items.length, 0);
  assert.equal(removalOf(o, 'm1'), null);
});
test('old rows with addedAt keep their quantity', () => {
  const o = { id: 'a', items: [{ ...poha, qty: 3, addedAt: 't0' }] };
  const n = applyChange(o, add('t1'));
  assert.equal(n.items[0].qty, 4);
  assert.deepEqual(itemTimes(n.items[0]), ['t0', 't1']);
  assert.equal('addedAt' in n.items[0], false);
});
test('a price change in the menu does not alter plates already on the order', () => {
  const o = applyChanges(base(), [add('t1'), { type: 'add', item: { ...poha, price: 90 }, at: 't2' }]);
  assert.equal(finalTotal(o), 120);
});
test('totals: discount rounds to a rupee, adjustment is added', () => {
  const o = { items: [{ price: 85, qty: 1 }], discount_on: true, discount_pct: 10, adjustment_on: true, adjustment: -5 };
  assert.equal(discountAmt(o), 9);
  assert.equal(finalTotal(o), 71);
  assert.equal(finalTotal({ ...o, discount_on: false, adjustment_on: false }), 85);
});
test('stamps never repeat', () => {
  const s = Array.from({ length: 50 }, () => stamp(1000));
  assert.equal(new Set(s).size, 50);
});

const count = (o) => kotNew(o).map((i) => [i.name, i.qty, i.times]);
test('KOT: only units added since the last ticket', () => {
  let o = applyChanges(base(), [add('t1'), add('t2')]);
  assert.deepEqual(count(o), [['Poha', 2, ['t1', 't2']]]);
  assert.equal(kotStarted(o), false);
  o = applyChange(o, kotSent(o));
  assert.deepEqual(count(o), []);
  assert.equal(kotStarted(o), true);
  o = applyChanges(o, [add('t3'), { type: 'add', item: { ...poha, id: 'm2', name: 'Tea' }, at: 't4' }]);
  assert.deepEqual(count(o), [['Poha', 1, ['t3']], ['Tea', 1, ['t4']]]);
  assert.equal(finalTotal(o), 240); // the mark changes no money
});
test('KOT: marking twice is the same as once, and misses nothing added meanwhile', () => {
  const o = applyChanges(base(), [add('t1')]);
  const mark = kotSent(o);
  const later = applyChanges(o, [add('t2'), mark, mark]);
  assert.deepEqual(count(later), [['Poha', 1, ['t2']]]);
  const once = applyChange(o, mark);
  assert.equal(applyChange(once, mark), once);
});
test('KOT: taking one off removes an unsent unit first', () => {
  let o = applyChanges(base(), [add('t1')]);
  o = applyChanges(o, [kotSent(o), add('t2')]);
  o = applyChange(o, removalOf(o, 'm1'));
  assert.deepEqual(count(o), []);
  o = applyChanges(o, [removalOf(o, 'm1'), add('t3')]); // sent unit cancelled, dish ordered again
  assert.deepEqual(count(o), [['Poha', 1, ['t3']]]);
});
test('KOT: old units without a time, and two units with the same time', () => {
  let o = { id: 'a', items: [{ ...poha, qty: 3 }, { ...poha, id: 'm2', name: 'Tea', qty: 2, times: ['x', 'x'] }] };
  assert.deepEqual(count(o), [['Poha', 3, []], ['Tea', 2, ['x', 'x']]]);
  o = applyChanges(o, [kotSent(o), add('t1')]);
  assert.deepEqual(count(o), [['Poha', 1, ['t1']]]);
});
