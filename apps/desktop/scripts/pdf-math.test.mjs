import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recoverPdfMath } from '../../../shared/pdf-math.ts';

const names = { text: 'Times', a: 'ZXWDOY+TeX-matha10', x: 'HBFBCO+TeX-mathx10', math: 'CMMI10', small: 'CMR7' };
function read(parts) {
  return recoverPdfMath(parts.map(([str, fontName = 'math', dy = 0, x = 0]) => ({
    str, fontName, transform: [10, 0, 0, 10, x, 267 + dy], width: 5, height: fontName === 'small' ? 7 : 10,
  })), key => names[key]);
}

test('font-specific TeX codes stay local to the math run', () => {
  assert.equal(read([['p q 8 “', 'text']]), null);
  assert.equal(read([['p 8 is ', 'text'], ['t'], ['Ñ 8','a']]), 'p 8 is t → ∞');
  assert.equal(read([['dx'], ['“','a'], ['f'], ['p','a'], ['x, t'], ['q','a'], ['dt'], ['`','a'], ['g'], ['p','a'], ['t'], ['q','a'], ['dw']]), 'dx = f(x, t)dt + g(t)dw');
});

test('Score SDE selections preserve scripts, fractions, roots and combining marks', () => {
  assert.equal(read([['g'],['p','a'],['t'],['q','a'],['2','small',4],['∇'],['x','small',-1.5],['log'],['p'],['t','small',-1.5]]), 'g(t)²∇_x log p_t');
  assert.equal(read([['dx'],['“ ´','a'],['1','math',7],['2','math',-6],['β'],['`','a'],['a','x',9],['β'],['p','a'],['t'],['q','a'],['d¯'],['w']]), 'dx = −1/2β + √(β(t))dw̅');
});
