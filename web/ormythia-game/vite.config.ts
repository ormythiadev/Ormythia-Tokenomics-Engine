import { mkdirSync, writeFileSync } from "node:fs";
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

/** Dev only: receive a generated image (from the AI tool's page) into art/raw/<name>. Name must be a known asset id. */
const rawUpload = (): Plugin => ({
  name: "ormythia-raw-upload",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use("/__raw", (req, res) => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Private-Network", "true");
      res.setHeader("Access-Control-Allow-Headers", "content-type");
      if (req.method === "OPTIONS") return void res.end();
      if (req.method !== "POST") return void (res.statusCode = 405, res.end());
      const name = new URL(req.url ?? "", "http://x").searchParams.get("name") ?? "";
      if (!/^(body|wings|horns|eyes|tail|runes|aura)-[a-z]+(-[0-4])?\.(png|jpg|webp)$/.test(name)) return void (res.statusCode = 400, res.end("bad name"));
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const buf = Buffer.concat(chunks);
        if (buf.length < 1000 || buf.length > 30_000_000) return void (res.statusCode = 400, res.end("bad size"));
        mkdirSync(new URL("./art/raw/", import.meta.url), { recursive: true });
        writeFileSync(new URL(`./art/raw/${name}`, import.meta.url), buf);
        res.end(`saved ${name} (${buf.length} bytes)`);
      });
    });
  },
});

/** Dev only: save a PNG/video posted by the page (promo stills and clips) into art/promo/<name>. */
const snapSave = (): Plugin => ({
  name: "ormythia-snap",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use("/__snap", (req, res) => {
      if (req.method !== "POST") return void (res.statusCode = 405, res.end());
      const name = new URL(req.url ?? "", "http://x").searchParams.get("name") ?? "";
      if (!/^[a-z0-9-]+\.(png|jpg|mp4|webm)$/.test(name)) return void (res.statusCode = 400, res.end("bad name"));
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        mkdirSync(new URL("./art/promo/", import.meta.url), { recursive: true });
        writeFileSync(new URL(`./art/promo/${name}`, import.meta.url), Buffer.concat(chunks));
        res.end("ok");
      });
    });
  },
});

export default defineConfig({
  plugins: [react(), rigSave(), rawUpload(), snapSave()],
  define: { "process.env": {} },
  resolve: { alias: { buffer: "buffer" } },
});
