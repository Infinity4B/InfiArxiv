// node docs/icon-candidates/gen-B-ribbon.mjs <out.svg> [small]
// Generates concept B: an ∞ made of a strip of paper, the original on one loop
// and the translation on the other. Offsets along the strip are computed so the
// "text" rows run parallel to its edges.
import { writeFileSync } from "node:fs";
const out = process.argv[2];
const small = process.argv[3] === "small";
const W = 118; // strip width
const cub = (p0, p1, p2, p3, t) => {
  const u = 1 - t;
  return [0, 1].map((i) => u*u*u*p0[i] + 3*u*u*t*p1[i] + 3*u*t*t*p2[i] + t*t*t*p3[i]);
};
const dcub = (p0, p1, p2, p3, t) => {
  const u = 1 - t;
  return [0, 1].map((i) => 3*u*u*(p1[i]-p0[i]) + 6*u*t*(p2[i]-p1[i]) + 3*t*t*(p3[i]-p2[i]));
};
// left loop, drawn from the centre: up-left, round, back in from below
const L = [
  [[512,512],[450,432],[396,358],[324,358]],
  [[324,358],[238,358],[176,426],[176,512]],
  [[176,512],[176,598],[238,666],[324,666]],
  [[324,666],[396,666],[450,592],[512,512]],
];
const mirror = (segs) => segs.map((s) => s.map(([x, y]) => [1024 - x, y]));
const R = mirror(L);
const toD = (segs) => "M" + segs[0][0].join(" ") + segs.map((s) => "C" + s.slice(1).map((p) => p.join(" ")).join(" ")).join("");
const offset = (segs, d, n = 60) => {
  const pts = [];
  for (const s of segs) for (let i = 0; i <= n; i++) {
    const t = i / n, p = cub(...s, t), v = dcub(...s, t), len = Math.hypot(...v) || 1;
    pts.push([p[0] - (v[1] / len) * d, p[1] + (v[0] / len) * d]);
  }
  return "M" + pts.map((p) => p.map((c) => c.toFixed(1)).join(" ")).join("L");
};
const over = [L[3], R[0]]; // lower-left strand rising to upper-right passes on top
const rows = (segs, color, dash, w, clip) => [-24, 24].map((d, i) =>
  `<path d="${offset(segs, d)}" fill="none" stroke="${color}" stroke-width="${w}" stroke-linecap="${clip === "L" ? "round" : "butt"}" stroke-dasharray="${dash[i]}" clip-path="url(#${clip})"/>`).join("\n    ");
const latin = ["44 22 70 22 30 22 58 22", "60 22 36 22 82 22 40 22"];
const hanzi = ["18 10", "18 10"];
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <title>InfiArxiv · 纸带 ∞</title>
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#7c151a"/>
      <stop offset="1" stop-color="#3a070b"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.5" cy="0.05" r="0.8">
      <stop offset="0" stop-color="#ff8a7a" stop-opacity="0.22"/>
      <stop offset="1" stop-color="#ff8a7a" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="paper" gradientUnits="userSpaceOnUse" x1="0" y1="299" x2="0" y2="725">
      <stop offset="0" stop-color="#fffdf8"/>
      <stop offset="1" stop-color="#ebe1d2"/>
    </linearGradient>
    <linearGradient id="red" gradientUnits="userSpaceOnUse" x1="0" y1="299" x2="0" y2="725">
      <stop offset="0" stop-color="#f25d4d"/>
      <stop offset="1" stop-color="#c0242a"/>
    </linearGradient>
    <linearGradient id="twist" gradientUnits="userSpaceOnUse" x1="462" y1="0" x2="562" y2="0">
      <stop offset="0" stop-color="#000" stop-opacity="0"/>
      <stop offset="0.5" stop-color="#000" stop-opacity="0.28"/>
      <stop offset="1" stop-color="#000" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="sq"><rect x="100" y="100" width="824" height="824" rx="185"/></clipPath>
    <clipPath id="L"><rect x="0" y="0" width="512" height="1024"/></clipPath>
    <clipPath id="R"><rect x="512" y="0" width="512" height="1024"/></clipPath>
    <filter id="icon-shadow" filterUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
      <feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity="0.3"/>
    </filter>
    <filter id="band-shadow" filterUnits="userSpaceOnUse" x="100" y="100" width="824" height="824">
      <feDropShadow dx="0" dy="14" stdDeviation="14" flood-color="#1a0204" flood-opacity="0.5"/>
    </filter>
    <filter id="soft" filterUnits="userSpaceOnUse" x="300" y="300" width="424" height="424">
      <feGaussianBlur stdDeviation="8"/>
    </filter>
  </defs>
  <g filter="url(#icon-shadow)">
    <rect x="100" y="100" width="824" height="824" rx="185" fill="url(#bg)"/>
  </g>
  <g clip-path="url(#sq)"><rect x="100" y="100" width="824" height="824" fill="url(#glow)"/></g>
  <rect x="101.5" y="101.5" width="821" height="821" rx="183.5" fill="none" stroke="#fff" stroke-opacity="0.16" stroke-width="3"/>
  <g filter="url(#band-shadow)">
    <path d="${toD(R)}" fill="none" stroke="url(#red)" stroke-width="${W}"/>
    <path d="${toD(L)}" fill="none" stroke="url(#paper)" stroke-width="${W}"/>
  </g>
  ${small ? "" : `<g>
    ${rows(L, "#a7a3a0", latin, 13, "L")}
    ${rows(R, "#fff", hanzi, 18, "R")}
  </g>`}
  <!-- the strand on top at the crossing, where the strip turns over -->
  <path d="M452 590C472 566 492 540 512 512C532 484 552 458 572 434" fill="none" stroke="#000" stroke-opacity="0.45" stroke-width="${W}" filter="url(#soft)" transform="translate(0 8)"/>
  <path d="${toD(over)}" fill="none" stroke="url(#paper)" stroke-width="${W}" clip-path="url(#L)"/>
  <path d="${toD(over)}" fill="none" stroke="url(#red)" stroke-width="${W}" clip-path="url(#R)"/>
  ${small ? "" : `${rows([over[0]], "#a7a3a0", ["40 22 64 22", "56 22 30 22"], 13, "L")}
  ${rows([over[1]], "#fff", hanzi, 18, "R")}`}
  <path d="${toD(over)}" fill="none" stroke="url(#twist)" stroke-width="${W}"/>
</svg>
`;
writeFileSync(out, svg);
