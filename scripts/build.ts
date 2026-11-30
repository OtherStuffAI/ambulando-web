import { mkdir } from "node:fs/promises";
import { clientBundle } from "../src/assets.ts";
import { WEBSITE_BUILD } from "../src/version.ts";
await mkdir(new URL("../tmp/build/", import.meta.url), { recursive: true });
const bundle = await clientBundle();
await Bun.write(new URL("../tmp/build/client.js", import.meta.url), bundle);
console.log(`Ambulando ${WEBSITE_BUILD}: production browser bundle built (${Buffer.byteLength(bundle)} bytes).`);
