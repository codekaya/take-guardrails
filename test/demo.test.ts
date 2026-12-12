import assert from 'node:assert/strict';
import { it } from 'node:test';
import { runDemo } from '../src/demo.js';

it('demo runs all five scenarios deterministically', async () => {
  const a: string[] = [];
  const b: string[] = [];
  await runDemo((l) => a.push(l));
  await runDemo((l) => b.push(l));
  assert.deepEqual(a, b, 'same output every run');
  assert.equal(a.filter((l) => l.startsWith('SCENARIO ')).length, 5);
  const text = a.join('\n');
  assert.match(text, /status=BLOCKED/);
  assert.match(text, /after calls 2\+3: 5/);
  assert.match(text, /CRWD held: 48 \(planned 48\)/);
  assert.match(text, /NOW held: 23/);
});
