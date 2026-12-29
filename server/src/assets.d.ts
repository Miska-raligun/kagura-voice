// esbuild 以 text loader 内联的静态资源
declare module "*.html" {
  const content: string;
  export default content;
}
declare module "virtual:admin-ui" {
  export const js: string;
  export const css: string;
  export const images: Record<string,string>;
}
declare module "virtual:device-fw" {
  /** { "src/app.py": base64 } */
  export const files: Record<string, string>;
  /** device/main.py（base64）：首次接入只传它，它自己从服务端装代码 */
  export const boot: string;
}
