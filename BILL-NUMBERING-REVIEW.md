# Bill numbering — review (NOT committed)

## Flow
- **Allocation:** `settle()` → `supa.rpc('next_bill_no')` (server, atomic
  `jsonb_set` increment of `mh_config.data.lastBillNo`, returns new int) →
  `update(...bill_no=n).eq('id',cid).eq('status','active')`. Unique index on
  `mh_customers.bill_no` blocks duplicates. (app.js:1051-1054)
- **lastBillNo:** the counter, lives in `mh_config.data`. Incremented only by the
  RPC; read by the preview effect and restore reconciliation.
- **previewBillNo:** client state = `lastBillNo+1`, fetched when the bill modal
  opens (app.js:1224-1233).
- **displayBillNo:** `cust.bill_no || null` — the number shown/printed. (app.js:2601)

## Findings
- L2601 / L689,1224-1233,1280,2593: nit `previewBillNo` is dead. `displayBillNo`
  is `cust.bill_no||null` and ignores it, yet the state + `[billId]` effect + the
  config fetch + the `BillModal`/thermal props are still wired. Remove the state,
  effect, and props.
- L942-946 (`saveSessionTimeout`), L962-966 (`saveUpiId`), `saveDriveInterval`,
  restore L931: risk full-blob `upsert({data:cfg})` re-writes `lastBillNo` from a
  value read earlier. If a `settle()` (RPC `jsonb_set`) lands between this read and
  write, the upsert **rewinds the counter** → next `next_bill_no()` returns an
  already-used number → the settle `update` hits the unique index and **errors**
  (or burns a number). Fix: never persist `lastBillNo` from the client — patch
  individual keys via an RPC (`jsonb_set`) or strip `lastBillNo` before upsert.
- L1051-1054: q cross-device concurrent settle: both pass the guards, both call
  `next_bill_no` → distinct numbers (42, 43). Winner stamps 42; loser's
  `.eq('status','active')` matches 0 rows → **43 is burned (gap)**. No duplicate
  (good), but a gap in the legal sequence and the `settlingRef` guard is
  device-local only.
- L1054-1056: bug (minor) 0-row update not detected. On the loser above,
  `r.error` is null so it's treated as success → `fetchAll()` runs, user sees no
  error, but the order carries the winner's number, not the one this device
  allocated. Fix: request the updated row / check affected count; if 0, re-read
  and inform.
- L1224-1233: risk (if preview is kept) `previewBillNo = lastBillNo+1` is a guess,
  not a reservation — two open modals show the same "next" number, and it can
  differ from the number `next_bill_no` finally assigns. Only safe because
  `displayBillNo` no longer uses it (see first finding).
- L2601: q unsettled bills print/share **no** INV number by design (anti-collision).
  Confirm that's intended — staff cannot see a bill number before settling.

## Net
Allocation itself is sound (atomic RPC + unique index). Main real risk is the
client config writers clobbering `lastBillNo`; main cleanup is the dead
`previewBillNo` path.
