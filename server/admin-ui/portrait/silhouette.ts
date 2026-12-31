// Traced in a 360 × 640 viewport against the shipping illustrations. Only use
// these silhouettes for those assets. Uploaded pictures keep their own masks.
const outlines = new Map([
  ["kagura-sunset.png", `M20 645 Q22 618 36 599 Q24 570 34 545 L31 523
    L51 377 Q58 316 78 308 L143 294 L150 288
    Q92 293 80 263 Q54 260 66 225 L47 224 Q62 213 58 202
    Q39 186 77 142 Q101 80 151 64
    C121 24 175 -4 208 23 C222 35 219 54 203 56
    C219 52 215 36 199 24 C169 5 143 36 158 62
    Q231 45 270 123 Q310 175 310 217
    Q309 273 259 275 L239 286 L225 286 L245 295 L300 312
    Q320 324 323 417 L329 562 L317 601 Q337 623 338 645 Z`],
  ["rin.png", `M-5 519 L24 508 L47 486 Q42 454 66 431
    Q31 390 78 366 Q61 347 92 327 Q69 300 83 285
    Q20 264 40 200 Q48 150 84 116 Q88 69 148 79
    Q200 90 243 138 Q274 161 282 187 Q314 156 365 167 L365 644
    L318 644 Q317 617 277 613 L338 434 Q338 420 296 427
    L274 466 L245 610 L260 645 L-5 645 Z`],
]);

export function separateScene(base: CanvasRenderingContext2D, asset: string) {
  const outline = outlines.get(asset);
  if (!outline) return;
  const {width, height} = base.canvas;
  const make = () => {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    return c.getContext("2d")!;
  };
  const mask = make(), scene = make();
  mask.scale(width / 360, height / 640);
  mask.fill(new Path2D(outline));
  if (asset === "kagura-sunset.png") {
    // Keep the narrow lock separate from the mullion visible through its loop.
    mask.lineWidth = 1.1;
    mask.stroke(new Path2D("M151 64 C121 24 175 -4 208 23 C222 35 219 54 203 56 C219 52 215 36 199 24 C169 5 143 36 158 62"));
  }
  scene.drawImage(base.canvas, 0, 0);
  scene.globalCompositeOperation = "destination-out";
  scene.drawImage(mask.canvas, 0, 0);
  base.globalCompositeOperation = "destination-in";
  base.drawImage(mask.canvas, 0, 0);
  base.globalCompositeOperation = "source-over";
  // Extend the set behind the contour once. No per-frame readback, and no
  // duplicate face behind a moving head. Only a narrow strip can be exposed.
  mask.resetTransform();
  mask.clearRect(0, 0, width, height);
  mask.drawImage(scene.canvas, 0, 0);
  scene.globalCompositeOperation = "destination-over";
  if (asset === "kagura-sunset.png") {
    scene.save();
    scene.scale(width / 360, height / 640);
    const sky = scene.createLinearGradient(150, 10, 190, 65);
    sky.addColorStop(0, "#bd7c87");
    sky.addColorStop(1, "#e68e88");
    // Paint the entire revealed area, including antialiased edge pixels.
    scene.globalCompositeOperation = "source-over";
    scene.fillStyle = sky;
    scene.fillRect(141, 10, 79, 56);
    scene.fillStyle = "#573733";
    scene.fill(new Path2D("M141 35 L220 19 L220 26 L141 42 Z"));

    scene.restore();
  }
  for (const d of [2, 5, 11, 22, 44, 88]) {
    for (const [x,y] of [[-d,0],[d,0],[0,-d],[0,d]])
      scene.drawImage(mask.canvas, x, y);
  }
  return scene.canvas;
}
