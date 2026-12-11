declare global {
  interface ImportMeta {
    readonly env: {
      readonly VITE_JUSTWORK_BACKEND_URL?: string;
    };
  }
}

export const DEFAULT_BACKEND_URL = "https://justworkapi.txzy.net";
declare const __JUSTWORK_CHROME_STORE__: boolean;

function backendUrlFromLocation(): string {
  if (typeof globalThis.location === "undefined") return "";
  try {
    const params = new URLSearchParams(globalThis.location.search);
    return params.get("backendUrl")?.trim() ?? "";
  } catch {
    return "";
  }
}

export function getJustWorkBackendUrl(): string {
  // 商店包不接受链接中的后端覆盖，防止旧协议将工作区口令发往非生产站点。
  if (typeof __JUSTWORK_CHROME_STORE__ !== "undefined" && __JUSTWORK_CHROME_STORE__) {
    return DEFAULT_BACKEND_URL;
  }
  // 托管网页也固定生产域名，以免 URL 参数把成员会话或 V1 口令发送到其他站点。
  if (globalThis.location?.origin === "https://justwork.txzy.net") return DEFAULT_BACKEND_URL;
  const fromQuery = backendUrlFromLocation();
  const fromEnv = import.meta.env.VITE_JUSTWORK_BACKEND_URL?.trim();
  return (fromQuery || fromEnv || DEFAULT_BACKEND_URL).replace(/\/+$/, "");
}

export const JUSTWORK_BACKEND_URL = getJustWorkBackendUrl();
