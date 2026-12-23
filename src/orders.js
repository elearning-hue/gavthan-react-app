// ============================================================================
// orders.js — the money and item rules for one order. Pure functions, no React and
// no network, so they can be tested (npm test) and shared by the screen, the bill,
// the exports and the sync layer.
// ============================================================================

// ── Totals ──────────────────────────────────────────────────────────────────
export function rawTotal(order) {
  return (order.items || []).reduce(function (s, i) { return s + i.price * i.qty; }, 0);
}
// Discount is a percentage of the raw total, rounded to whole rupees.
export function discountAmt(order) {
  return order.discount_on && Number(order.discount_pct) > 0
    ? Math.round(rawTotal(order) * Number(order.discount_pct) / 100) : 0;
}
export function adjustAmt(order) {
  return order.adjustment_on ? (Number(order.adjustment) || 0) : 0;
}
export function finalTotal(order) {
  return rawTotal(order) - discountAmt(order) + adjustAmt(order);
}

// ── Item times ──────────────────────────────────────────────────────────────
// Every unit on an order carries the moment it was added. Old rows have only addedAt.
export function itemTimes(it) {
  if (Array.isArray(it.times)) return it.times;
  return it.addedAt ? [it.addedAt] : [];
}

// ── Kitchen ─────────────────────────────────────────────────────────────────
// `kot` on an item lists the units already printed for the kitchen, by their times. It is
// part of the order, so every device knows what went out. Units of old rows that have no
// time count as ''.
function units(it) {
  var out = itemTimes(it).slice();
  while (out.length < (Number(it.qty) || 0)) out.push('');
  return out;
}
// What is in `a` beyond what is in `b`; two equal times are two units.
function beyond(a, b) {
  var left = b.slice();
  return a.filter(function (x) {
    var k = left.indexOf(x);
    if (k === -1) return true;
    left.splice(k, 1);
    return false;
  });
}
// The items the kitchen has not had yet, each with only its new units.
export function kotNew(order) {
  return (order.items || []).map(function (it) {
    var u = beyond(units(it), it.kot || []);
    return Object.assign({}, it, { qty: u.length, times: u.filter(Boolean) });
  }).filter(function (it) { return it.qty > 0; });
}
export function kotStarted(order) {
  return (order.items || []).some(function (it) { return (it.kot || []).length > 0; });
}
// The change that records everything now on this order as sent to the kitchen.
export function kotSent(order) {
  var sent = {}, fresh = {};
  (order.items || []).forEach(function (it) { sent[it.id] = units(it); });
  kotNew(order).forEach(function (it) { fresh[it.id] = it.times; });
  return { type: 'kot', sent: sent, fresh: fresh };
}
// Units this ticket carried as new that `order` already lists as sent: printed twice.
export function kotOverlap(order, ch) {
  return (order.items || []).reduce(function (out, it) {
    var had = it.kot || [];
    return out.concat(((ch.fresh || {})[it.id] || []).filter(function (x) { return had.indexOf(x) !== -1; }));
  }, []);
}

// A time no other unit from this device has. The time doubles as the unit's identity:
// sending the same "add" twice must add one plate, not two.
var last = 0;
export function stamp(now) {
  last = Math.max(now === undefined ? Date.now() : now, last + 1);
  return new Date(last).toISOString();
}

// ── Changes ─────────────────────────────────────────────────────────────────
// {type:'create', row}                 a new order
// {type:'add',    item, at}            one more of an item
// {type:'remove', mid, at}             one fewer; `at` is the unit taken off
// {type:'patch',  fields}              name, phone, discount, adjustment, reason
// {type:'kot',    sent, fresh}         units printed for the kitchen, by item id; `fresh` are
//                                      those the ticket carried as new
//
// Applying a change twice in a row is the same as once, which is what makes resending after
// a lost reply safe. It is not safe once someone has corrected the order in between; store.js
// watches for that.
export function applyChange(order, ch) {
  if (ch.type === 'create') return order || Object.assign({}, ch.row);
  if (!order) return order;
  if (ch.type === 'patch') return Object.assign({}, order, ch.fields);

  var items = order.items || [];
  if (ch.type === 'kot') {
    var changed = false;
    var marked = items.map(function (i) {
      var more = beyond(ch.sent[i.id] || [], i.kot || []);
      if (!more.length) return i;
      changed = true;
      return Object.assign({}, i, { kot: (i.kot || []).concat(more) });
    });
    return changed ? Object.assign({}, order, { items: marked }) : order;
  }
  var id = ch.type === 'add' ? ch.item.id : ch.mid;
  var at = items.findIndex(function (i) { return i.id === id; });
  var it = items[at];
  var next;
  if (ch.type === 'add') {
    if (!it) {
      next = items.concat([{ id: id, name: ch.item.name, cat: ch.item.cat, price: ch.item.price, qty: 1, times: [ch.at] }]);
    } else {
      if (itemTimes(it).indexOf(ch.at) !== -1) return order;
      next = items.slice();
      next[at] = withUnits(it, (Number(it.qty) || 0) + 1, itemTimes(it).concat([ch.at]));
    }
  } else {
    if (!it) return order;
    var times = itemTimes(it).slice();
    if (ch.at) {
      var k = times.indexOf(ch.at);
      if (k === -1) return order; // someone already took this unit off
      times.splice(k, 1);
    }
    var qty = (Number(it.qty) || 0) - 1;
    next = items.slice();
    if (qty > 0) next[at] = withUnits(it, qty, times);
    else next.splice(at, 1);
  }
  return Object.assign({}, order, { items: next });
}
export function applyChanges(order, list) {
  return list.reduce(applyChange, order);
}
function withUnits(it, qty, times) {
  var o = Object.assign({}, it, { qty: qty, times: times });
  delete o.addedAt; // folded into times
  return o;
}
// The change that takes one unit of `mid` off this order: one the kitchen has not had if
// there is one, and the newest first.
export function removalOf(order, mid) {
  var it = (order.items || []).find(function (i) { return i.id === mid; });
  if (!it) return null;
  var times = itemTimes(it);
  var fresh = beyond(times, it.kot || []);
  return { type: 'remove', mid: mid, at: fresh.pop() || times[times.length - 1] || null };
}
