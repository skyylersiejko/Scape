/* The dusk landscape of the page's top and of its foot, as on the game's lobby banner: a night sky with a few stars and a
   moon, a far ridge, two rows of hills in the cards' sage greens, small trees, and a strip of grass and earth.
   It is drawn one art pixel at a time on a small canvas that CSS shows at a whole multiple (image-rendering: pixelated),
   so every pixel stays square, as on the cards.
   dusk(canvas, { cols, rows, px, seed, horizon, moon: {x, y, r}, stars, noStars, far, back, front, ground, trees, clear }) */
const SKY = ["#120c1e", "#160f25", "#1b122c", "#211634", "#281a3d", "#311f46", "#3c244f", "#4a2a57", "#5a315d", "#6b3a62", "#7b4466"];
const C = {
  stars: ["#f1e9d2", "#d6cdee", "#bddbee", "#f3e3a0"], starArm: "#7f72a8",
  moon: "#f3e3a0", moonShade: "#dcc683", crater: "#cbb36f", halo: "#2f2148",
  far: "#2a1f3f", farTop: "#34274b",
  back: "#415632", backTop: "#52703f", backDark: "#3a4d2d",
  front: "#66874e", frontTop: "#95c772", frontDark: "#5b7a45",
  dirt: "#4a3528", dirtDark: "#33241a", dirtLight: "#5e4636",
};
// Trees: O outline, H light, L leaf, D shade, T trunk. Back trees are darker, as if further away.
const TREES = {
  round: ["..OOO..", ".OHHLO.", "OHLLLLO", "OLLLLDO", "OLLLDDO", ".OLDDO.", "..OTO..", "...T...", "...T..."],
  big: ["...OOO...", ".OOHHLOO.", "OHHLLLLLO", "OHLLLLLLO", "OLLLLLLDO", "OLLLLLDDO", ".OLLLDDO.", "..OOOOO..", "....T....", "....T....", "...TTT..."],
  pine: ["...O...", "..OHO..", "..OLO..", ".OHLLO.", ".OLLDO.", "OHLLLDO", "OLLLDDO", "OOOTOOO", "...T...", "...T..."],
};
const LEAVES = {
  back: { O: "#141c10", H: "#415632", L: "#33452a", D: "#28361f", T: "#2e2118" },
  front: { O: "#16200f", H: "#7fa862", L: "#4f6b3c", D: "#36492a", T: "#4a3528" },
};

/** The same numbers from the same seed: the landscape stays the same picture from one visit to the next. */
function random(seed) {
  let s = (seed >>> 0) || 1;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
}

export default function dusk(canvas, o) {
  const W = o.cols, H = o.rows, rnd = random(o.seed || 7);
  canvas.width = W;
  canvas.height = H;
  canvas.style.width = W * o.px + "px";
  canvas.style.height = H * o.px + "px";
  const g = canvas.getContext("2d");
  if (!g) return canvas;
  const fill = (x, y, w, h, c) => { g.fillStyle = c; g.fillRect(x, y, w, h); };
  const dot = (x, y, c) => { if (x >= 0 && y >= 0 && x < W && y < H) fill(x, y, 1, 1, c); };

  // The sky: flat bands, each running into the next through three rows of checker dither.
  const n = SKY.length, edge = (k) => Math.round((k * o.horizon) / n);
  for (let y = 0; y < H; y++) {
    let i = 0;
    while (i < n - 1 && y >= edge(i + 1)) i++;
    fill(0, y, W, 1, SKY[i]);
    const left = i < n - 1 ? edge(i + 1) - y : 99;
    if (left <= 3) {
      const level = 4 - left; // 1: a quarter, 2: half, 3: three quarters of the next colour
      for (let x = 0; x < W; x++) {
        const on = level === 1 ? x % 2 === 0 && y % 2 === 0 : level === 2 ? (x + y) % 2 === 0 : !(x % 2 === 1 && y % 2 === 1);
        if (on) dot(x, y, SKY[i + 1]);
      }
    }
  }

  // The stars: single pixels, a few bigger ones with four short arms.
  const m = o.moon;
  for (let k = 0; k < (o.stars || 0); k++) {
    const x = Math.floor(rnd() * W), y = Math.floor(rnd() * o.horizon * 0.72);
    if (m && Math.hypot(x - m.x, y - m.y) < m.r + 5) continue;
    // No star behind words: noStars holds [x0, y0, x1, y1] boxes in art pixels.
    if (o.noStars && o.noStars.some(([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)) continue;
    const c = C.stars[Math.floor(rnd() * C.stars.length)];
    if (rnd() < 0.12 && y > 1) {
      dot(x, y, "#f1e9d2");
      dot(x - 1, y, C.starArm); dot(x + 1, y, C.starArm); dot(x, y - 1, C.starArm); dot(x, y + 1, C.starArm);
    } else dot(x, y, c);
  }

  // The moon: a pixel disc with a dithered halo, a shaded edge and three craters.
  if (m) {
    for (let y = m.y - m.r - 3; y <= m.y + m.r + 3; y++) {
      for (let x = m.x - m.r - 3; x <= m.x + m.r + 3; x++) {
        const d2 = (x - m.x) ** 2 + (y - m.y) ** 2;
        if (d2 <= m.r * m.r + m.r * 0.8) {
          const shade = x - m.x + (y - m.y) > m.r * 0.75;
          dot(x, y, shade ? C.moonShade : C.moon);
        } else if (d2 <= (m.r + 2) ** 2 + m.r && (x + y) % 2 === 0) dot(x, y, C.halo);
      }
    }
    for (const [dx, dy, s] of [[-0.5, -0.25, 0.4], [0.15, 0.3, 0.3], [0.2, -0.55, 0.2]]) {
      const size = Math.max(1, Math.round(s * m.r));
      fill(Math.round(m.x + dx * m.r), Math.round(m.y + dy * m.r), size, size, C.crater);
    }
  }

  // A hill line: the top row of each column, from three slow waves.
  const line = (h, seedShift) => {
    const p = [rnd() * 6.28, rnd() * 6.28, rnd() * 6.28];
    const tops = [];
    for (let x = 0; x < W; x++) {
      const v = 0.55 * (0.5 + 0.5 * Math.sin(x * h.f + p[0])) + 0.3 * (0.5 + 0.5 * Math.sin(x * h.f * 2.3 + p[1]))
        + 0.15 * (0.5 + 0.5 * Math.sin(x * h.f * 5.1 + p[2] + seedShift));
      tops.push(h.base - Math.round(v * h.amp));
    }
    return tops;
  };
  const hill = (tops, body, top, dark, speckle) => {
    tops.forEach((t, x) => {
      fill(x, t, 1, H - t, body);
      dot(x, t, top);
      if (speckle) for (let y = t + 2; y < H; y++) if (rnd() < speckle) dot(x, y, dark);
    });
  };
  const stamp = (shape, colors, x, bottom) => {
    shape.forEach((row, j) => {
      for (let i = 0; i < row.length; i++) if (row[i] !== ".") dot(x + i, bottom - shape.length + 1 + j, colors[row[i]]);
    });
  };
  const plant = (tops, count, kinds, colors, sink) => {
    const taken = [];
    for (let tries = 0, k = 0; k < count && tries < count * 30; tries++) {
      const x = 2 + Math.floor(rnd() * (W - 12));
      if (o.clear && x + 10 > o.clear[0] && x < o.clear[1]) continue;
      if (taken.some((t) => Math.abs(t - x) < 14)) continue;
      taken.push(x);
      k++;
      const shape = TREES[kinds[Math.floor(rnd() * kinds.length)]];
      const mid = x + Math.floor(shape[0].length / 2);
      stamp(shape, colors, x, tops[Math.min(W - 1, mid)] + sink);
    }
  };

  if (o.far) hill(line(o.far, 1), C.far, C.farTop, C.far, 0);
  if (o.back) {
    const tops = line(o.back, 2);
    hill(tops, C.back, C.backTop, C.backDark, 0.04);
    plant(tops, (o.trees && o.trees.back) || 0, ["round", "pine"], LEAVES.back, 1);
  }
  if (o.front) {
    const tops = line(o.front, 3);
    hill(tops, C.front, C.frontTop, C.frontDark, 0.05);
    // Tufts of grass on the crest.
    for (let x = 0; x < W; x++) if (rnd() < 0.18) dot(x, tops[x] - 1, C.frontTop);
    plant(tops, (o.trees && o.trees.front) || 0, ["round", "big", "pine"], LEAVES.front, 2);
  }
  // A strip of grass and earth along the bottom.
  if (o.ground) {
    const y0 = H - o.ground;
    for (let x = 0; x < W; x++) dot(x, y0, x % 3 === 0 ? C.front : C.frontTop);
    fill(0, y0 + 1, W, o.ground - 1, C.dirt);
    for (let y = y0 + 1; y < H; y++) for (let x = 0; x < W; x++) {
      const r = rnd();
      if (r < 0.08) dot(x, y, C.dirtDark); else if (r < 0.12) dot(x, y, C.dirtLight);
    }
  }
  return canvas;
}
