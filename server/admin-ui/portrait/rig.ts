import { separateScene } from "./silhouette.ts";
import { clamp, type Pose } from "../../src/visual/driver.ts";
import { weights, deform, detect, Spring, type Rig, type Point } from "../../src/visual/rig.ts";

export async function picture(url: string) {
  const im = new Image();
  im.src = url;
  await im.decode();
  if (im.naturalWidth * im.naturalHeight > 20000000) throw Error("原画超过 2000 万像素");
  return im;
}
export function surface(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c.getContext("2d")!;
}
export async function bind(url: string) {
  const c = surface(320, 480);
  c.drawImage(await picture(url), 0, 0, 320, 480);
  return detect(c.getImageData(0, 0, 320, 480).data);
}
// Local face layers use the eye line as their X axis. Repair the skin under
// each feature before animating it. Only the small feature textures change.
function split(im: HTMLImageElement, r: Rig) {
  const scale = Math.min(1, 1536 / Math.max(im.width, im.height));
  const w = Math.round(im.width * scale),
    h = Math.round(im.height * scale);
  const base = surface(w, h);
  base.drawImage(im, 0, 0, w, h);
  const dx = (r.right[0] - r.left[0]) * w,
    dy = (r.right[1] - r.left[1]) * h;
  const angle = Math.atan2(dy, dx),
    span = Math.hypot(dx, dy);
  const parts = [];
  for (const key of ["left", "right", "mouth"] as const) {
    if (r.disabled.includes(key)) continue;
    const mouth = key === "mouth",
      x = r[key][0] * w,
      y = r[key][1] * h;
    const a = Math.round(span * (mouth ? r.width * 0.57 : 0.325)),
      b = Math.round(span * (mouth ? 0.2 : 0.285));
    const layer = surface(a * 2, b * 2),
      raw = surface(a * 2, b * 2);
    raw.translate(a, b);
    raw.rotate(-angle);
    raw.drawImage(base.canvas, -x, -y);
    const pixels = raw.getImageData(0, 0, 2 * a, 2 * b);
    const mask = surface(2 * a, 2 * b),
      repair = surface(2 * a, 2 * b);
    const data = repair.createImageData(2 * a, 2 * b);
    let covered = 0;
    const skin: number[][] = [];
    for (let n = 0; n < pixels.data.length; n += 4) {
      const [red, g, blue, alpha] = pixels.data.subarray(n, n + 4);
      if (red > 195 && red >= g && g > 130 && blue > 110 && red - g < 90 && alpha > 220) skin.push([red, g, blue]);
    }
    skin.sort((a, b) => a[1] - b[1]);
    const fill = skin[Math.floor(skin.length * 0.6)];
    if (!fill) continue;
    for (let i = 0; i < 2 * a; i++) {
      // Sample under the eye and above the lips, outside the moving region.

      for (let j = 0; j < 2 * b; j++) {
        const off = 4 * (j * 2 * a + i),
          dist = Math.hypot(i / a - 1, (j / b - 1) * (mouth ? 1.12 : 1));
        const alpha = clamp((1 - dist) / Math.max(0.01, r.feather ?? 0.1667), 0, 1);
        if (alpha > 0.5 && pixels.data[off + 3] > 128) covered++;
        for (let c = 0; c < 3; c++) data.data[off + c] = fill[c];
        data.data[off + 3] = Math.round(alpha * pixels.data[off + 3]);
      }
    }
    if (covered < 1.7 * a * b) continue;
    repair.putImageData(data, 0, 0);
    repair.save();
    repair.translate(a, b);
    repair.rotate(-angle);
    repair.translate(-x, -y);
    for (const stroke of r.strokes ?? []) {
      if (stroke.part !== key) continue;
      repair.globalCompositeOperation = stroke.erase ? "destination-out" : "source-over";
      repair.strokeStyle = "rgb(" + fill.join(",") + ")";
      repair.lineCap = "round";
      repair.lineJoin = "round";
      repair.lineWidth = stroke.radius * w * 2;
      repair.beginPath();
      for (const [u, v] of stroke.points) repair.lineTo(u * w, v * h);
      repair.stroke();
    }
    repair.restore();
    base.save();
    base.translate(x, y);
    base.rotate(angle);
    base.drawImage(repair.canvas, -a, -b);
    base.restore();
    mask.drawImage(raw.canvas, 0, 0);
    mask.globalCompositeOperation = "destination-in";
    mask.drawImage(repair.canvas, 0, 0);
    let previous = "";
    const draw = (p: Pose) => {
      const keyframe = mouth
        ? [Math.round(p.mouthOpen * 32), Math.round(p.smile * 16)]
        : [Math.round((key === "left" ? p.eyeOpenL : p.eyeOpenR) * 24), Math.round(p.gazeX * a * .24), Math.round(p.gazeY * b * .16), Math.round(p.blush * 12)];
      const signature = keyframe.join("/");
      if (signature === previous) return false;
      previous = signature;
      const c = layer;
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.clearRect(0, 0, 2 * a, 2 * b);
      c.translate(a, b);
      if (mouth) {
        const k = p.mouthOpen;
        if (k < 0.055) {
          // Bend the original lip line around its centre without opening it for text streams.
          for (let i = 0; i < 2 * a; i += 2) {
            const u = i / a - 1;
            const lift = p.smile * b * (0.28 * u * u - 0.06);
            c.drawImage(mask.canvas, i, 0, 2, 2 * b, i - a, -b - lift, 2, 2 * b);
          }
        }
        else {
          // Keep the corners in place. Retain the original upper lip instead
          // of replacing the whole mouth with a floating oval.
          const half = a * 0.73, depth = b * k * 0.81;
          c.drawImage(mask.canvas, -a, -b);
          c.beginPath();
          c.moveTo(-half, 0);
          c.quadraticCurveTo(0, -depth * 0.35, half, 0);
          c.bezierCurveTo(half * 0.52, depth, -half * 0.52, depth, -half, 0);
          c.fillStyle = "#783544";
          c.fill();
          c.save();
          c.clip();
          c.fillStyle = "#e98c89";
          c.beginPath();
          c.ellipse(0, depth * 0.78, half * 0.7, depth * 0.37, 0, 0, Math.PI * 2);
          c.fill();
          c.restore();
        }
      } else {
        const k = key === "left" ? p.eyeOpenL : p.eyeOpenR;
        if (p.blush > 0) {
          const cheek = c.createRadialGradient(0, b * 0.68, 0, 0, b * 0.68, b * 0.62);
          cheek.addColorStop(0, "rgba(247,70,94," + p.blush * 0.5 + ")");
          cheek.addColorStop(1, "rgba(247,70,94,0)");
          c.fillStyle = cheek;
          c.fillRect(-a, 0, 2 * a, b);
        }
        c.translate(0, b * (1 - k) * 0.18);
        if (k < 0.13) {
          c.strokeStyle = "#522632";
          c.lineWidth = Math.max(1, span * 0.027);
          c.beginPath();
          c.moveTo(-a * 0.72, 0);
          c.quadraticCurveTo(0, b * 0.42, a * 0.72, 0);
          c.stroke();
        } else {
          c.scale(1, k);
          c.drawImage(mask.canvas, -a, -b);
          // Keep lashes fixed. Clip the moving iris and highlights inside the eye.
          c.beginPath();
          c.ellipse(0, b * 0.11, a * 0.48, b * 0.45, 0, 0, Math.PI * 2);
          c.save();
          c.clip();
          c.drawImage(mask.canvas, -a + p.gazeX * a * 0.12, -b + p.gazeY * b * 0.08);
          c.restore();
        }
      }
      return true;
    };
    parts.push({ key, x, y, a, b, angle, layer, draw });
  }
  return { base, parts, w, h };
}

const vs = `#version 300 es
layout(location=0) in vec2 pos; layout(location=1) in vec2 uv;
layout(location=2) in vec4 wx;
layout(location=3) in vec3 wy;
layout(location=4) in vec2 brow;
uniform vec4 motionX;
uniform vec3 motionY;
uniform vec2 brows;
out vec2 tex;
void main(){
  tex=uv;
  vec2 q=pos+vec2(dot(wx,motionX),dot(wy,motionY)+dot(brow,brows));
  gl_Position=vec4(q.x*2.-1.,1.-q.y*2.,0.,1.);
}`;
const fs = `#version 300 es
precision highp float;in vec2 tex;uniform sampler2D img;out vec4 color;
void main(){color=texture(img,tex);}`;
export async function loadPlanes(r: Rig, src: (k: string) => string) {
  const loaded: Record<string, HTMLImageElement> = {};
  for (const [key, h] of Object.entries(r.planes ?? {})) loaded[key] = await picture(src(h));
  return loaded;
}
export class RigRenderer {
  private clean: (() => void)[] = [];
  private draws: ((p: Pose) => void)[] = [];
  readonly spring = new Spring();
  private last: Pose | null = null;
  readonly gl: WebGL2RenderingContext;
  readonly ratio: number;
  readonly missing: string[];
  readonly bytes: number;
  private separated: boolean;
  constructor(
    public canvas: HTMLCanvasElement,
    im: HTMLImageElement,
    public rig: Rig,
    overlays: Record<string, HTMLImageElement> = {},
    asset = "",
  ) {
    const gl = canvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      preserveDrawingBuffer: true,
    });
    if (!gl) throw Error("WebGL2 不可用");
    this.gl = gl;
    const { w, h, base, parts } = split(im, rig);
    const scene = separateScene(base, asset);
    this.separated = !!scene;
    this.ratio = w / h;
    this.bytes = (w * h * (1 + Number(!!scene) + Object.keys(overlays).length) + parts.reduce((n, p) => n + 4 * p.a * p.b, 0)) * 4;
    this.missing = ["left", "right", "mouth"].filter((k) => !parts.some((p) => p.key === k));
    try {
      const program = gl.createProgram()!;
      this.clean.push(() => gl.deleteProgram(program));
      for (const [type, src] of [
        [gl.VERTEX_SHADER, vs],
        [gl.FRAGMENT_SHADER, fs],
      ] as const) {
        const shader = gl.createShader(type)!;
        gl.shaderSource(shader, src);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error("着色器初始化失败");
      gl.useProgram(program);
      const mx = gl.getUniformLocation(program, "motionX"),
        my = gl.getUniformLocation(program, "motionY"),
        brows = gl.getUniformLocation(program, "brows");
      this.draws.push(p => {
        gl.uniform4f(mx, p.headRoll, p.headX, p.hairSwing, p.bodyLean);
        gl.uniform3f(my, p.headRoll, p.headY, p.breath);
        gl.uniform2f(brows, p.browL, p.browR);
      });
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      const mesh = (
        image: HTMLCanvasElement,
        n: number,
        map: (u: number, v: number) => Point,
        redraw?: (p: Pose) => boolean,
        fringe = false,
      ) => {
        const tex = gl.createTexture(),
          vbo = gl.createBuffer(),
          ibo = gl.createBuffer();
        this.clean.push(() => {
          gl.deleteTexture(tex);
          gl.deleteBuffer(vbo);
          gl.deleteBuffer(ibo);
        });
        gl.bindTexture(gl.TEXTURE_2D, tex);
        for (const t of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, t, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
        const stride = 13;
        const v = new Float32Array((n + 1) ** 2 * stride), indices: number[] = [];
        for (let j = 0; j <= n; j++)
          for (let i = 0; i <= n; i++) {
            const k = j * (n + 1) + i;
            const [x, y] = map(i / n, j / n);
            v.set([x, y, i / n, j / n], k * stride);
            if (image !== scene) v.set(weights(rig, x, y, fringe, this.ratio, this.separated), k * stride + 4);
            if (i < n && j < n) indices.push(k, k + 1, k + n + 1, k + 1, k + n + 2, k + n + 1);
          }
        const vao = gl.createVertexArray();
        if (!vao) throw Error("无法创建立绘网格");
        this.clean.push(() => gl.deleteVertexArray(vao));
        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW);
        let offset = 0;
        [2, 2, 4, 3, 2].forEach((size, i) => {
          gl.enableVertexAttribArray(i);
          gl.vertexAttribPointer(i, size, gl.FLOAT, false, stride * 4, offset * 4);
          offset += size;
        });
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
        this.draws.push((p) => {
          gl.bindTexture(gl.TEXTURE_2D, tex);
          if (redraw?.(p)) {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
          }
          gl.bindVertexArray(vao);
          gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
        });
      };
      const plane = (key: string) => {
        const image = overlays[key];
        if (!image) return;
        if (Math.abs(image.width / image.height - w / h) > 0.02) throw Error("请使用与母版同构图的透明 PNG");
        const c = surface(w, h);
        c.drawImage(image, 0, 0, w, h);
        mesh(c.canvas, 32, (x, y) => [x, y], undefined, key === "fringe");
      };
      if (scene) mesh(scene, 1, (u,v) => [u,v]);
      plane("back");
      mesh(base.canvas, 56, (u, v) => [u, v]);
      for (const { layer, x, y, a, b, angle, draw } of parts)
        mesh(
          layer.canvas,
          6,
          (u, v) => {
            const i = (2 * u - 1) * a,
              j = (2 * v - 1) * b;
            return [
              (x + i * Math.cos(angle) - j * Math.sin(angle)) / w,
              (y + j * Math.cos(angle) + i * Math.sin(angle)) / h,
            ];
          },
          draw,
        );
      plane("fringe");
      plane("ornament");
    } catch (e) {
      this.dispose();
      throw e;
    }
  }
  render(p: Pose, t: number) {
    this.last = p = { ...p, hairSwing: this.spring.advance(t, p.headRoll + p.headX) };
    const gl = this.gl;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    for (const draw of this.draws) draw(p);
  }
  hit(x: number, y: number) {
    if (!this.last) return false;
    const r = this.rig,
      span = r.right[0] - r.left[0];
    const [cx, cy] = deform(r, this.last, (r.left[0] + r.right[0]) / 2, r.left[1] - span * 0.55, this.ratio, this.separated);
    return Math.hypot((x - cx) / span, (y - cy) / (span * 0.69)) < 1.25;
  }
  dispose() {
    for (const f of this.clean.splice(0)) f();
    this.draws = [];
  }
}
