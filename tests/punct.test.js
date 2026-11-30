'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../src/style');

test('tidyPunctuation keeps commas and full stops that have the shape of one, and leaves a pool alone when too few would be left', () => {
  const u = (minX, maxX, minY, maxY, iso) => ({ box: { minX, maxX, minY, maxY }, iso: !!iso });
  const good = [u(0, 0.12, -0.3, 0.15), u(0, 0.1, -0.25, 0.2), u(0, 0.15, -0.4, 0.1)];
  const speck = u(0, 0.18, 0.63, 0.72); // a scrap floating at the height of a letter's middle
  const long = u(0, 0.16, -0.94, 0.21); // a stroke longer than a letter
  const dots = [u(0, 0.1, 0, 0.1), u(0, 0.08, 0.02, 0.1), u(0, 0.42, 0.31, 1.47)];
  const byChar = new Map([[',', good.concat([speck, long])], ['.', dots], ['a', [speck]]]);
  const dropped = S.tidyPunctuation(byChar);
  assert.deepEqual(dropped, { ',': 2, '.': 1 });
  assert.deepEqual(byChar.get(','), good);
  assert.equal(byChar.get('.').length, 2);
  assert.equal(byChar.get('a').length, 1, 'letters are not touched');
  const few = new Map([[',', [good[0], speck, long]]]);
  assert.deepEqual(S.tidyPunctuation(few), {}, 'one good comma is not enough to throw the others away');
  const iso = new Map([[',', [good[0], good[1], u(0, 0.3, -1, 0.5, true)]]]);
  S.tidyPunctuation(iso);
  assert.equal(iso.get(',').length, 3, 'a comma written on its own is kept whatever its size');
});
