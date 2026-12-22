import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";
import shared from "../../vite.config.ts";

export default defineConfig({ ...shared, plugins: [cloudflare()] });
