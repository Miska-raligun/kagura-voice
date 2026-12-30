import { Core } from "./Core.tsx";
import { useState, useRef } from "preact/hooks";
import { Btn, ask } from "../ui.tsx";
import { bind } from "./rig.ts";
import { validateRig, type Point, type Rig } from "../../src/visual/rig.ts";
import type { Skin } from "../../src/appearance.ts";
import { Stage } from "./Stage.tsx";
const keys = ["left", "right", "mouth", "neck"] as const;
const names = ["左眼", "右眼", "嘴", "颈部"];
const poses = {
  中性: { eyeOpenL: 1, eyeOpenR: 1 },
  闭眼: { eyeOpenL: 0, eyeOpenR: 0 },
  开口: { mouthOpen: 1 },
  左转: { headX: -1, gazeX: -1 },
  右转: { headX: 1, gazeX: 1 },
  播放: {},
};
export function Calibrate({
  skin: s,
  patch,
  src,
  id,
  onBake,
}: {
  onBake: (f: Record<string, string>) => void;
  skin: Skin;
  patch: (a: Partial<Skin>) => void;
  src: (s: string) => string;
  id: string;
}) {
  const [brush, tool] = useState("锚点"),
    [radius, size] = useState(0.012);
  const pen = useRef<Point[]>([]);
  const [selected, select] = useState<(typeof keys)[number]>("left");
  const [history, record] = useState<Rig[]>([]),
    [redo, forward] = useState<Rig[]>([]);
  const [manual, edit] = useState(false),
    [zoom, scale] = useState(1);
  const [pose, setPose] = useState<keyof typeof poses>("播放");
  const r = s.rig,
    url = src(s.portrait);
  const update = (rig: Rig) => {
    if (r) record([...history.slice(-24), r]);
    forward([]);
    patch({ rig, motion: "rig2d" });
  };
  return (
    <div class="calibrate">
      <div class="actions">
        <Btn
          disabled={!url}
          onClick={async () => {
            if (r && !(await ask("重新检测会覆盖未锁定锚点、局部开关和裁切，保留笔画与独立图层，可撤销。继续？"))) return;
            const next = await bind(url);
            if (r) {
              next.locked = r.locked;
              next.planes = r.planes;
              next.feather = r.feather;
              next.strokes = r.strokes;
              for (const k of keys)
                if (r.locked?.includes(k)) {
                  next[k] = r[k];
                  next.disabled = next.disabled.filter((x) => x !== k);
                  if (r.disabled.includes(k)) next.disabled.push(k);
                }
            }
            update(next);
            edit(false);
          }}
        >
          自动拆层与绑定
        </Btn>
        <Btn
          disabled={!url}
          onClick={() => {
            if (!r)
              update({
                version: 1,
                left: [0.4, 0.3],
                right: [0.6, 0.3],
                mouth: [0.5, 0.38],
                neck: [0.5, 0.47],
                width: 0.45,
                turn: 0.5,
                confidence: 0,
                crop: [0.5, 0.32, 1],
                disabled: [],
              });
            edit(!manual);
          }}
        >
          {manual ? "预览绑定" : "手工校准"}
        </Btn>
        {r && (
          <>
            检测评分 {Math.round(100 * r.confidence)}%
            <Btn
              disabled={!history.length}
              onClick={() => {
                forward([r, ...redo]);
                patch({ rig: history.at(-1) });
                record(history.slice(0, -1));
              }}
            >
              撤销
            </Btn>
            <Btn
              disabled={!redo.length}
              onClick={() => {
                record([...history, r]);
                patch({ rig: redo[0] });
                forward(redo.slice(1));
              }}
            >
              重做
            </Btn>
          </>
        )}
      </div>
      {r && (
        <>
          {manual && (
            <div class="actions">
              <label>
                <input
                  type="checkbox"
                  checked={r.locked?.includes(selected) ?? false}
                  onChange={() =>
                    update({
                      ...r,
                      locked: r.locked?.includes(selected)
                        ? r.locked.filter((x) => x !== selected)
                        : [...(r.locked ?? []), selected],
                    })
                  }
                />
                锁定当前部位
              </label>
              {selected !== "neck" && (
                <>
                  {["锚点", "画笔", "擦除"].map((k) => (
                    <Btn small kind={brush === k ? "primary" : "ghost"} onClick={() => tool(k)}>
                      {k}
                    </Btn>
                  ))}
                  <label>
                    笔径
                    <input
                      type="range"
                      min=".003"
                      max=".04"
                      step=".001"
                      value={radius}
                      onInput={(e) => size(+e.currentTarget.value)}
                    />
                  </label>
                  <label>
                    遮罩羽化
                    <input
                      type="range"
                      min="0"
                      max=".6"
                      step=".01"
                      value={r.feather ?? 0.1667}
                      onChange={(e) => update({ ...r, feather: +e.currentTarget.value })}
                    />
                  </label>
                  <Btn onClick={() => update({ ...r, strokes: r.strokes?.filter((s) => s.part !== selected) })}>
                    清除本层笔画
                  </Btn>
                  <small>笔画仅作用于当前五官局部，切换预览检查边缘</small>
                </>
              )}
            </div>
          )}
          <div class="rig-grid">
            <div>
              {keys.map((k, i) => (
                <div>
                  <Btn
                    kind={k === selected ? "primary" : "ghost"}
                    onClick={() => {
                      select(k);
                      edit(true);
                    }}
                  >
                    {names[i]}
                  </Btn>
                  {k !== "neck" && (
                    <input
                      type="checkbox"
                      checked={!r.disabled.includes(k)}
                      onChange={() =>
                        update({
                          ...r,
                          disabled: r.disabled.includes(k) ? r.disabled.filter((x) => x !== k) : [...r.disabled, k],
                        })
                      }
                    />
                  )}
                </div>
              ))}
            </div>
            <div style={{ maxHeight: 410, overflow: "auto" }}>
              <div class="rig-view" style={{ width: manual ? zoom * 100 + "%" : "100%" }}>
                {manual ? (
                  <div
                    style={{ position: "relative", touchAction: brush === "锚点" ? "pan-y" : "none" }}
                    onPointerDown={(e) => {
                      if (selected === "neck" || brush === "锚点" || r.locked?.includes(selected)) return;
                      e.currentTarget.setPointerCapture(e.pointerId);
                      const b = e.currentTarget.getBoundingClientRect();
                      pen.current = [[(e.clientX - b.left) / b.width, (e.clientY - b.top) / b.height]];
                    }}
                    onPointerMove={(e) => {
                      if (!pen.current.length || pen.current.length >= 96) return;
                      const b = e.currentTarget.getBoundingClientRect(),
                        x = (e.clientX - b.left) / b.width,
                        y = (e.clientY - b.top) / b.height;
                      if (x >= 0 && x <= 1 && y >= 0 && y <= 1) pen.current.push([x, y]);
                    }}
                    onPointerCancel={() => {
                      pen.current = [];
                    }}
                    onPointerUp={() => {
                      if (pen.current.length > 1)
                        update({
                          ...r,
                          strokes: [
                            ...(r.strokes ?? []).slice(-47),
                            { part: selected, radius, erase: brush === "擦除", points: pen.current },
                          ],
                        });
                      pen.current = [];
                    }}
                    onClick={(e) => {
                      if ((brush !== "锚点" && selected !== "neck") || r.locked?.includes(selected)) return;
                      const b = e.currentTarget.getBoundingClientRect();
                      update({ ...r, [selected]: [(e.clientX - b.left) / b.width, (e.clientY - b.top) / b.height] });
                    }}
                  >
                    <img draggable={false} src={url} style={{ display: "block", width: "100%" }} />
                    <svg
                      style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none" }}
                      viewBox="0 0 100 150"
                      preserveAspectRatio="none"
                    >
                      {r.strokes
                        ?.filter((s) => s.part === selected)
                        .map((s) => (
                          <polyline
                            fill="none"
                            stroke={s.erase ? "#ff6940aa" : "#36af9aaa"}
                            stroke-width={200 * s.radius}
                            stroke-linecap="round"
                            points={s.points.map(([x, y]) => x * 100 + "," + y * 150).join(" ")}
                          />
                        ))}
                    </svg>
                    {keys.map((k, i) => (
                      <i style={{ left: r[k][0] * 100 + "%", top: r[k][1] * 100 + "%" }}>{i + 1}</i>
                    ))}
                  </div>
                ) : (
                  <Stage id={id} skin={s} src={src} state="idle" name={s.name} override={poses[pose]} />
                )}
              </div>
            </div>
            <div>
              <label>
                放大
                <input type="range" min="1" max="4" step=".2" value={zoom} onInput={(e) => scale(+e.currentTarget.value)} />
              </label>
              <label>
                嘴宽
                <input
                  type="range"
                  min=".1"
                  max=".9"
                  step=".01"
                  value={r.width}
                  onChange={(e) => update({ ...r, width: +e.currentTarget.value })}
                />
              </label>
              <label>
                转头幅度
                <input
                  type="range"
                  min="0"
                  max="1"
                  step=".05"
                  value={r.turn}
                  onChange={(e) => update({ ...r, turn: +e.currentTarget.value })}
                />
              </label>
              <Btn onClick={() => update({ ...r, right: [2 * r.mouth[0] - r.left[0], r.left[1]] })}>镜像左眼</Btn>
              <Btn
                onClick={() => {
                  validateRig(r);
                  edit(false);
                }}
              >
                检查锚点
              </Btn>
            </div>
          </div>
          <div class="actions">
            {Object.keys(poses).map((k) => (
              <Btn
                small
                onClick={() => {
                  setPose(k as keyof typeof poses);
                  edit(false);
                }}
              >
                {k}
              </Btn>
            ))}
          </div>
          <Core onBake={onBake} key={JSON.stringify([r, s.scene])} s={s} src={src} update={update} />
        </>
      )}
    </div>
  );
}
