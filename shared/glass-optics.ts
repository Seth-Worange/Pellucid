/**
 * A rounded optical surface sampled from above. Distances and lateral travel
 * are in units of the bevel width. The same profile drives sides and corners.
 */
const INDEX = 1.5;
// Keep the slope and height coupled. The ray landing point d + offset(d)
// must keep moving inward at every depth to avoid folded or repeated detail.
const EDGE_SLOPE = 1.7;
const EDGE_HEIGHT = 0.83;

export function refractedOffset(depth: number): number {
  if (depth >= 1) return 0;
  const u = 1 - Math.max(0, depth);
  // Integrate a quadratic slope. Both slope and curvature go to zero where
  // the bevel meets the interior, so its image joins with unit magnification.
  const slope = EDGE_SLOPE * u * u;
  const height = EDGE_HEIGHT + EDGE_SLOPE / 3 * (1 - u * u * u);

  // Snell at the upper surface, with incident angle atan(slope).
  // tan(incident - transmitted), evaluated without trigonometric functions.
  const square = slope * slope;
  const transmitted = Math.sqrt(INDEX * INDEX + (INDEX * INDEX - 1) * square);
  return height * slope * (transmitted - 1) / (transmitted + square);
}

export function lensLayout(width: number, height: number, size: number, bleed = 1): [number, number, number, number][] {
  const s = Math.min(size, Math.floor(width / 2), Math.floor(height / 2));
  // On a fractional display scale two touching feImages can each cover
  // half a pixel. Paint the constant strips one CSS pixel under the corners
  // first, so no part of the neutral map can leak through the join.
  const start = s - bleed;
  const across = width - start * 2;
  const down = height - start * 2;
  return [
    [start, 0, across, s],
    [start, height - s, across, s],
    [0, start, s, down],
    [width - s, start, s, down],
    [0, 0, s, s],
    [width - s, 0, s, s],
    [0, height - s, s, s],
    [width - s, height - s, s, s],
  ];
}

/** Emit only the four corner patches and four one-pixel edge strips. */
export function lensTiles(radius: number, bevel: number) {
  const probe = radius * 2 + 1;
  return lensLayout(probe, probe, radius, 0).map(([left, top, width, height]) => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        // The vector to the closest point on the inner rectangle is normal
        // to the round edge. Limit the bevel to the radius so the offset
        // has vanished before opposite corner normals can meet.
        const px = left + x + 0.5;
        const py = top + y + 0.5;
        const nx = Math.min(probe - radius, Math.max(radius, px)) - px;
        const ny = Math.min(probe - radius, Math.max(radius, py)) - py;
        const length = Math.hypot(nx, ny);
        const depth = Math.max(0, Math.min(1, (radius - length) / bevel));
        const travel = length ? refractedOffset(depth) / length : 0;
        const i = (y * width + x) * 4;
        // SVG samples at x + scale * (R/255 - 0.5), likewise for G.
        data[i] = Math.round(127.5 + nx * travel * 255);
        data[i + 1] = Math.round(127.5 + ny * travel * 255);
        // Weight the sharper sample by distance to the actual perimeter.
        // The ramp is tangent to both endpoints, independent of ray travel.
        data[i + 2] = Math.round(255 * (1 - depth * depth * (3 - 2 * depth)));
        data[i + 3] = 255;
      }
    }
    return { width, height, data };
  });
}
