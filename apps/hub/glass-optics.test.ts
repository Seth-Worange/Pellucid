import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lensLayout, lensTiles, refractedOffset } from '../../shared/glass-optics.ts';

test('rays stay in order and meet the flat interior at unit magnification', () => {
  const step = 1 / 2048;
  let previous = refractedOffset(0);
  assert.ok(previous > 0);
  for (let i = 1; i <= 2048; i++) {
    const depth = i * step;
    const offset = refractedOffset(depth);
    assert.ok(offset >= 0 && offset < 0.5, 'the map must fit the signed SVG range');
    const source = depth + offset;
    assert.ok(source > previous, `fold at depth ${depth}`);
    previous = source;
  }
  assert.equal(refractedOffset(1), 0);
  assert.ok(refractedOffset(1 - step) / step < 0.001);
});

test('the encoded map preserves gradients and fades detail evenly on opposing edges', () => {
  for (const [radius, bevel] of [[10, 7], [19, 11], [24, 24], [26, 26], [48, 44]]) {
    const [top, bottom, left, right] = lensTiles(radius, bevel);
    let previous = -1;
    let clarity = 255;
    for (let y = 0; y < radius; y++) {
      const i = y * 4;
      const mirrored = (radius - y - 1) * 4;
      const sample = y + bevel * (top.data[i + 1] / 255 - 0.5);
      assert.ok(sample > previous);
      assert.ok(top.data[i + 2] <= clarity);
      assert.equal(top.data[i + 2], bottom.data[mirrored + 2]);
      assert.equal(top.data[i + 1], left.data[i]);
      assert.equal(bottom.data[mirrored + 1], right.data[mirrored]);
      assert.ok(Math.abs(top.data[i + 1] + bottom.data[mirrored + 1] - 255) <= 1);
      previous = sample;
      clarity = top.data[i + 2];
    }
    assert.ok(clarity <= 4);
  }
});

test('corners follow the radial normal and straight strips underlap fractional joins', () => {
  const radius = 24;
  const [top, , , , corner] = lensTiles(radius, radius);
  for (let y = 0; y < radius; y++) {
    const diagonal = (y * radius + y) * 4;
    assert.equal(corner.data[diagonal], corner.data[diagonal + 1]);
    const tangent = (y * radius + radius - 1) * 4;
    assert.ok(Math.abs(corner.data[tangent + 1] - top.data[y * 4 + 1]) <= 1);
    assert.ok(Math.abs(corner.data[tangent + 2] - top.data[y * 4 + 2]) <= 1);
  }
  for (const [width, height] of [[48, 48], [238, 48], [239, 49], [345, 150]]) {
    const [strip, , side] = lensLayout(width, height, radius);
    assert.ok(strip[0] < radius && strip[0] + strip[2] > width - radius);
    assert.ok(side[1] < radius && side[1] + side[3] > height - radius);
  }
});
