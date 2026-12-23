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
//
// Applying a change that has already been applied leaves the order as it was. That is
// what makes it safe to resend after a lost reply.
export function applyChange(order, ch) {
  if (ch.type === 'create') return order || Object.assign({}, ch.row);
  if (!order) return order;
  if (ch.type === 'patch') return Object.assign({}, order, ch.fields);

  var items = order.items || [];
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
// The change that takes one unit of `mid` off this order: the newest one first.
export function removalOf(order, mid) {
  var it = (order.items || []).find(function (i) { return i.id === mid; });
  if (!it) return null;
  var times = itemTimes(it);
  return { type: 'remove', mid: mid, at: times.length ? times[times.length - 1] : null };
}
