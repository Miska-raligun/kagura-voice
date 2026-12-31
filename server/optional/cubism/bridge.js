import { CubismFramework } from "@framework/live2dcubismframework";
import { CubismUserModel } from "@framework/model/cubismusermodel";
import { CubismModelSettingJson } from "@framework/cubismmodelsettingjson";
import { CubismMatrix44 } from "@framework/math/cubismmatrix44";

class Actor extends CubismUserModel {
  async init(canvas, meta, load, map) {
    const gl = (this.gl = canvas.getContext("webgl2", { premultipliedAlpha: true }));
    if (!gl) throw Error("WebGL2");
    this.textures = [];
    const data = await load(meta.entry),
      settings = (this.settings = new CubismModelSettingJson(data, data.byteLength));
    const moc = await load(settings.getModelFileName());
    this.loadModel(moc, true);
    if (!this._model) throw Error("MOC3");
    this._modelMatrix.setHeight(2);
    this._modelMatrix.centerX(0);
    this._modelMatrix.centerY(0);
    this.createRenderer(canvas.width, canvas.height);
    const renderer = this.getRenderer();
    renderer.startUp(gl);
    renderer.setIsPremultipliedAlpha(true);
    for (let i = 0; i < settings.getTextureCount(); i++) {
      const bitmap = await createImageBitmap(new Blob([await load(settings.getTextureFileName(i))], { type: "image/png" }), {
        premultiplyAlpha: "premultiply",
      });
      const texture = gl.createTexture();
      this.textures.push(texture);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      bitmap.close();
      renderer.bindTexture(i, texture);
    }
    if (settings.getPhysicsFileName()) {
      const f = await load(settings.getPhysicsFileName());
      this.loadPhysics(f, f.byteLength);
    }
    if (settings.getPoseFileName()) {
      const f = await load(settings.getPoseFileName());
      this.loadPose(f, f.byteLength);
    }
    this.motion = new Map();
    this.expr = new Map();
    for (const [name, group] of Object.entries(map)) {
      if (name.startsWith("motion.") && meta.motions.includes(group)) {
        const f = await load(settings.getMotionFileName(group, 0));
        this.motion.set(name.slice(7), this.loadMotion(f, f.byteLength, group));
      }
      if (name.startsWith("expression.") && meta.expressions.includes(group)) {
        const f = await load(settings.getExpressionFileName(meta.expressions.indexOf(group)));
        this.expr.set(name.slice(11), this.loadExpression(f, f.byteLength, group));
      }
    }
    this.channels = [];
    const ids = Array.from(this._model.getModel().parameters.ids);
    this.params = ids;
    for (const [name, id] of Object.entries(map)) {
      if (name.startsWith("param.") && ids.includes(id)) this.channels.push([name.slice(6), ids.indexOf(id)]);
    }
    this._model.saveParameters();
    this.ratio = 2 / 3;
  }
  render(p, t, state) {
    const dt = Math.min(0.1, (t - (this.last ?? t)) / 1000);
    this.last = t;
    const m = this._model,
      g = this.gl;
    if (this.state !== state) {
      this.state = state;
      this._motionManager.stopAllMotions();
      this._expressionManager.stopAllMotions();
      if (this.motion.has(state)) this._motionManager.startMotionPriority(this.motion.get(state), false, 2);
      if (this.expr.has(state)) this._expressionManager.startMotion(this.expr.get(state), false);
    }
    m.loadParameters();
    this._motionManager.updateMotion(m, dt);
    this._expressionManager.updateMotion(m, dt);
    for (const [key, i] of this.channels) {
      const v = p[key];
      if (!Number.isFinite(v)) continue;
      const max = m.getParameterMaximumValue(i),
        min = m.getParameterMinimumValue(i);
      m.setParameterValueByIndex(i, v < 0 ? -v * min : v * max);
    }
    this._physics?.evaluate(m, dt);
    this._pose?.updateParameters(m, dt);
    m.update();
    const vp = [0, 0, g.canvas.width, g.canvas.height];
    g.viewport(...vp);
    g.clearColor(0, 0, 0, 0);
    g.clear(g.COLOR_BUFFER_BIT);
    const matrix = new CubismMatrix44();
    matrix.scale(vp[3] / vp[2], 1);
    matrix.multiplyByMatrix(this._modelMatrix);
    const renderer = this.getRenderer();
    renderer.setMvpMatrix(matrix);
    renderer.setRenderState(null, vp);
    renderer.drawModel();
  }
  hit(x, y) {
    return (
      this.settings.getHitAreasCount() > 0 && this.isHit(this.settings.getHitAreaId(0), (2 * x - 1) * this.ratio, 1 - y * 2)
    );
  }
  dispose() {
    for (const tex of this.textures ?? []) this.gl.deleteTexture(tex);
    for (const item of [...(this.expr?.values() ?? []), ...(this.motion?.values() ?? [])]) item?.release();
    this.settings?.release();
    this.release();
  }
}
window.KaguraCubism = {
  api: 1,
  async mount(...args) {
    if (!CubismFramework.isStarted()) CubismFramework.startUp();
    if (!CubismFramework.isInitialized()) CubismFramework.initialize();
    const a = new Actor();
    try {
      await a.init(...args);
      return a;
    } catch (e) {
      a.dispose();
      throw e;
    }
  },
};
