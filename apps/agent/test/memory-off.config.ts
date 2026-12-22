// cloudflare.config.ts reads the environment as it loads, so the first import sets it. The other
// project loads in the same process, so the value is put back.
import "./memory-off.env.ts";
import config from "../cloudflare.config.ts";

process.env.MEMORY_ENABLED = "true";

export default config;
