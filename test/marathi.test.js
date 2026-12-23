// Every fixed text the app shows has a Marathi version. The dictionary lives in app.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const from = src.indexOf('var MR={'), to = src.indexOf('\n};', from);
const MR = new Function(src.slice(from, to + 3) + 'return MR;')();
const code = (src.slice(0, from) + src.slice(to)).replace(/^\s*\/\/.*$/gm, '');
const str = String.raw`'((?:[^'\\\n]|\\.)+)'|"((?:[^"\\\n]|\\.)+)"`;

export function texts() {
  const out = new Set();
  const add = (re) => { for (const m of code.matchAll(re)) out.add((m[1] || m[2]).replace(/\\n/g, '\n').replace(/\\(.)/g, '$1')); };
  add(new RegExp(String.raw`(?<![\w.])(?:t|tr|tf|say|oops|setErr|setConfirmMsg)\((?:${str})(?=[,)])`, 'g'));
  add(new RegExp(String.raw`(?<![\w.])(?:btn|ib|act)\('[\w-]+',(?:${str})`, 'g'));
  add(new RegExp(String.raw`(?<![\w.])(?:title|body|ok|label):(?:${str})(?=[,})])`, 'g'));
  // t(a?'x':b?'y':'z')
  for (const m of code.matchAll(/(?<![\w.])(?:t|tf|say|oops)\(([^()\n]*\?[^\n]*?)\)/g)) for (const k of m[1].matchAll(/[?:]\s*'((?:[^'\\]|\\.)+)'/g)) out.add(k[1].replace(/\\n/g, '\n'));
  const same = ['PDF', 'JPEG', 'KOT', 'SMS', 'Bluetooth']; // the same word in both
  return [...out].filter((s) => /[a-z]{2}/i.test(s) && !s.startsWith(',') && !same.includes(s));
}
test('every text has a Marathi version', () => {
  assert.deepEqual(texts().filter((s) => MR[s] === undefined), []);
});
test('values like {n} survive translation', () => {
  const holes = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  assert.deepEqual(Object.keys(MR).filter((k) => holes(k) !== holes(MR[k])), []);
});
