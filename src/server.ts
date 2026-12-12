import { createApp } from "./app.ts";
import { WEBSITE_BUILD } from "./version.ts";

const maintenance = process.env.AMBULANDO_WEB_MAINTENANCE ?? "false";
if (!["true", "false"].includes(maintenance)) throw new Error("Invalid AMBULANDO_WEB_MAINTENANCE");

// During migration no storage client, seed, credential setup or background cleanup starts.
// Stripe receives a retryable response instead of an acknowledgement.
const app = maintenance === "true" ? {
  fetch: (req: Request) => new URL(req.url).pathname === "/health"
    ? Response.json({ status: "maintenance", app: "ambulando-web", build: WEBSITE_BUILD })
    : new Response("Website temporarily unavailable for maintenance", { status: 503, headers: { "Retry-After": "60", "Cache-Control": "no-store" } }),
  close: async () => {},
} : await createApp().catch(error => {
  // Driver diagnostics may contain the connection URL or private row data.
  if (process.env.AMBULANDO_WEB_STORE === "postgres") {
    console.error("Website startup failed. Check PostgreSQL access, migration verification, source identity and sealing key.");
    process.exit(1);
  }
  throw error;
});
const port = Number(process.env.PORT ?? 3000);
const server = Bun.serve({ port, fetch: app.fetch });
console.log(`Ambulando web listening on http://localhost:${server.port}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, async () => { await server.stop(); await app.close(); process.exit(0); });
}
