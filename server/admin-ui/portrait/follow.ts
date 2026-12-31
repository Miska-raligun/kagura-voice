import { api, enc } from "../api.ts";
import { toastErr, toast } from "../ui.tsx";
const controlled = new Set<string>();
let token = "";
export const windowId = () => (token ||= crypto.randomUUID());
export const route = (device: string) => "/devices/" + enc(device) + "/visual";
export function control(device: string, on: boolean) {
  if (on) controlled.add(device);
  else controlled.delete(device);
}
const requests = new Map<string, Promise<void>>();
export function foreground(agent: string) {
  for (const d of controlled) {
    requests.set(
      d,
      (requests.get(d) ?? Promise.resolve())
        .then(async () => {
          if (!controlled.has(d)) return;
          const r = await api(route(d) + "/select", { body: { owner: windowId(), agent } });
          if (r.error) toast(d + " · " + r.error);
        })
        .catch((e) => {
          if (/控制权|其他窗口/.test(String(e))) controlled.delete(d);
          toastErr(e);
        }),
    );
  }
}
