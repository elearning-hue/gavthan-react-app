// An in-memory stand-in for the part of supabase-js this app uses. For tests only.
//   db.down      every request fails, as with no Wi-Fi
//   db.loseReply the next write reaches the table, but its answer is lost
const copy = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const NET = { data: null, error: { message: 'TypeError: Failed to fetch' }, status: 0 };

export function fakeDb(tables) {
  const db = { tables, down: false, loseReply: false, log: [], nextBill: 401, delay: 0 };
  const val = (r, k) => {
    const m = /^(\w+)->>(\w+)$/.exec(k);
    const v = m ? (r[m[1]] || {})[m[2]] : r[k];
    return v === undefined ? null : m && v !== null ? String(v) : v;
  };
  const wait = () => new Promise((ok) => (db.delay ? setTimeout(ok, db.delay) : ok()));

  db.from = (name) => {
    const tests = []; const sorts = [];
    let act = 'select', body = null, one = false, from = 0, to = Infinity, back = false;
    const q = {};
    const where = (f) => { tests.push(f); return q; };
    Object.assign(q, {
      select() { back = true; return q; },
      insert(v) { act = 'insert'; body = v; return q; },
      update(v) { act = 'update'; body = v; return q; },
      upsert(v) { act = 'upsert'; body = v; return q; },
      delete() { act = 'delete'; return q; },
      eq: (k, v) => where((r) => val(r, k) === v),
      is: (k, v) => where((r) => val(r, k) === v),
      in: (k, vs) => where((r) => vs.includes(val(r, k))),
      gte: (k, v) => where((r) => val(r, k) !== null && val(r, k) >= v),
      not: (k, op, v) => where((r) => val(r, k) !== v),
      order(k, o) { sorts.push([k, o && o.ascending === false ? -1 : 1]); return q; },
      range(a, b) { from = a; to = b; return q; },
      limit(n) { to = from + n - 1; return q; },
      maybeSingle() { one = true; return q; },
      then: (a, b) => run().then(a, b),
    });
    async function run() {
      await wait();
      db.log.push(act + ' ' + name);
      if (db.down) return copy(NET);
      const all = (tables[name] = tables[name] || []);
      let hit = all.filter((r) => tests.every((f) => f(r)));
      if (act === 'insert' || act === 'upsert') {
        const list = [].concat(copy(body)); hit = [];
        for (const r of list) {
          const old = all.find((x) => x.id === r.id);
          if (old && act === 'insert') return { data: null, error: { code: '23505', message: 'duplicate key' }, status: 409 };
          if (old) hit.push(Object.assign(old, r)); else { all.push(r); hit.push(r); }
        }
      } else if (act === 'update') hit.forEach((r) => Object.assign(r, copy(body)));
      else if (act === 'delete') tables[name] = all.filter((r) => !hit.includes(r));
      if (act !== 'select' && db.loseReply) { db.loseReply = false; return copy(NET); }
      sorts.slice().reverse().forEach(([k, d]) => { hit = hit.slice().sort((x, y) => (val(x, k) < val(y, k) ? -d : val(x, k) > val(y, k) ? d : 0)); });
      hit = copy(hit.slice(from, to + 1));
      return { data: one ? hit[0] || null : act === 'select' || back ? hit : null, error: null, status: 200 };
    }
    return q;
  };
  db.rpc = async (fn) => {
    await wait();
    db.log.push('rpc ' + fn);
    if (db.down) return copy(NET);
    return { data: fn === 'next_bill_no' ? db.nextBill++ : null, error: null, status: 200 };
  };
  return db;
}

export function fakeDisk() {
  const m = new Map();
  return {
    get length() { return m.size; }, key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); }, removeItem: (k) => { m.delete(k); },
  };
}
