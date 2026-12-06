import { writeFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/** Dev only: the rig editor's Save button POSTs the rig here and it is written to src/art/rig.json. */
const rigSave = (): Plugin => ({
  name: "ormythia-rig-save",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use("/__rig", (req, res) => {
      if (req.method !== "POST") return void (res.statusCode = 405, res.end());
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const rig = JSON.parse(body);
          if (typeof rig !== "object" || !rig.parts || !rig.bodies) throw new Error("not a rig");
          writeFileSync(new URL("./src/art/rig.json", import.meta.url), JSON.stringify(rig, null, 1) + "\n");
          res.end("ok");
        } catch (e) {
          res.statusCode = 400;
          res.end(String(e));
        }
      });
    });
  },
});

export default defineConfig({
  plugins: [react(), rigSave()],
  define: { "process.env": {} },
  resolve: { alias: { buffer: "buffer" } },
});
