import { test } from 'node:test';
import assert from 'node:assert';
import { evaluate } from 'mathjs';

test('mathjs: basic arithmetic', () => {
  assert.equal(evaluate('2+2'), 4);
  assert.equal(evaluate('(10 * 5) / 2'), 25);
});

test('mathjs: rejects non-numeric input', () => {
  assert.throws(() => evaluate('process.exit()'));
  assert.throws(() => evaluate('alert("x")'));
});

test('mathjs: handles decimals', () => {
  assert.equal(evaluate('1.5 + 2.5'), 4);
});