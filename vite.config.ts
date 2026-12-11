import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { crx } from "@crxjs/vite-plugin";
import { viteStaticCopy } from "vite-plugin-static-copy";
import manifest from "./src/manifest";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  define: {
    __JUSTWORK_WEB_APP__: JSON.stringify(false),
    // 仅商店包固定生产 API，开发和隔离测试仍可连接本地后端。
    __JUSTWORK_CHROME_STORE__: JSON.stringify(process.env.JUSTWORK_CHROME_STORE === "1"),
  },
  resolve: {
    alias: {
      "@": path.resolve(rootDir, "src"),
    },
  },
  plugins: [
    viteStaticCopy({
      targets: [
        {
          src: "node_modules/vditor/dist",
          dest: "vendor/vditor",
        },
      ],
    }),
    crx({ manifest }),
  ],
});
