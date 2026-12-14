import { fixture } from "../test/analytics-fixture.ts";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { npubEncode, nsecEncode } from "nostr-tools/nip19";
import { createApp } from "../src/app.ts";
import { Client, newNstack } from "../test/helpers.ts";

import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser } from "@playwright/test";
import { setup } from "../test/helpers.ts";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome" }); });
afterAll(async () => { await browser?.close(); });
test("usage renders exact amounts, older entries and incomplete operator costs", async () => {
  const s = await setup();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: s.app.fetch });
  const context = await browser.newContext({ viewport: { width: 390, height: 830 } });
  try {
    await context.route("**/*", route => route.request().url().startsWith(server.url.origin + "/") ? route.continue() : route.abort());
    await context.routeWebSocket("**/*", socket => socket.close());
    const guest = await context.newPage();
    for (const path of ["/account", "/admin"]) {
      await guest.goto(server.url.origin + path);
      expect(await guest.locator("#ai-usage, #operator-usage").count()).toBe(0);
    }
    await guest.close();
    const [name, value] = s.admin.cookie.split("=");
    await context.addCookies([{ name, value, url: server.url.origin }]);
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    const point = { key: "2026-12-12", spend: "1", tokens: 12 };
    await page.route("**/api/ai/usage*", route => {
      const older = route.request().url().includes("before=45");
      return route.fulfill({ json: {
        owner: { kind: "person", npub: s.adminNpub },
        unlimited: true, available: "9007199254740993", held: "0", monthly: "0", purchased: "9007199254740993",
        trial: "0", adopted: "0", debt: "0", daily: [point], monthly_spend: [point], agents: [point], models: [point],
        history: [{ at: "2026-12-12T12:00:00Z", kind: older ? "adjustment" : "charge", delta: "-1", agent: "<i>test</i>", model: "Model", tokens: 12 }],
        next_before: older ? null : "45",
      } });
    });
    await page.goto(server.url.origin + "/account");
    const usage = page.locator("#ai-usage");
    await usage.getByText("Unlimited", { exact: true }).waitFor();
    await usage.getByText("Older entries").click();
    await usage.getByText("adjustment", { exact: true }).waitFor();
    expect(await usage.textContent()).toContain("$9007.199254740993");
    expect(await usage.textContent()).toContain("−$0.000000000001");
    expect(await usage.locator("i").count()).toBe(0);
    expect(await usage.locator("meter").count()).toBe(4);
    await page.reload();
    await usage.getByText("Older entries").waitFor();
    await page.route("**/api/ai/usage*", route => route.fulfill({ json: { owner: { kind: "person", npub: "other" } } }));
    await usage.getByText("Older entries").click();
    await usage.getByText(/Account changed/).waitFor();
    expect(await usage.locator("meter").count()).toBe(0);
    const paid = { retail: "54000000", wholesale: "40000000", margin: "14000000", pending: 1, missing: 0,
      written_off: 1, mismatches: 0, paid_calls: 1, paid_cost: "40000000", paid_retail: "54000000",
      paid_2x_variance: "-26000000", paid_off_ratio: 1, paid_missing: 0,
      waived_calls: 0, waived_cost: "0", waived_metered: "0", waived_missing: 0 };
    const total = { ...paid, wholesale: null, margin: null, missing: 1, waived_calls: 1,
      waived_cost: null, waived_metered: "54000000", waived_missing: 1 };
    await page.route("**/api/admin/ai/usage", route => route.fulfill({ json: { total, next_before: crypto.randomUUID(), customers: [
      { ...paid, kind: "person", owner: "Customer A" },
      { ...total, kind: "person", owner: "Missing", paid_cost: null, paid_2x_variance: null, paid_off_ratio: null },
      { kind: "person", owner: "Legacy", retail: "0", wholesale: "27000001", margin: "-27000001",
        pending: 0, missing: 0, written_off: 0, mismatches: 0 },
    ] } }));
    await page.goto(server.url.origin + "/admin");
    await page.locator("summary").filter({ hasText: "All customers" }).click();
    const admin = page.locator("#operator-usage");
    await admin.getByText("Customer summary · All time").click();
    await admin.getByText("person · Customer A").waitFor();
    const report = await admin.textContent();
    expect(report).toContain("Est. margin · Unavailable");
    expect(report).toContain("2× paid receipt cost · Unavailable");
    expect(report).toContain("Est. margin · −$0.000027000001");
    expect(report).toContain("comparison unavailable on this report version");
    expect(report).toContain("Metered for free · $0.000054");
    expect(report).toContain("Paid calls differing from 2× · Unavailable");
    expect(report).toContain("2× paid receipt cost · $0.00008");
    expect(report).toContain("Paid debits minus 2× cost · −$0.000026");
    expect(report).toContain("not been verified against invoices");
    expect(await page.locator('a[href="https://dash.tinfoil.sh"]').count()).toBe(1);
    await context.clearCookies();
    await admin.getByText("More customers").click();
    await admin.getByText(/Account changed/).waitFor();
    expect(await admin.textContent()).not.toContain("Customer A");
  } finally {
    await context.close();
    server.stop(true);
  }
}, 40000);

for (const width of [360,1280]) test("admin spend through local ledger at "+width, async()=>{
  const calls:Record<string,unknown>[]=[];
  const ledger=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    const q=await req.json() as Record<string,unknown>;
    calls.push(q);
    return Response.json(fixture(q));
  }});
  const key=generateSecretKey();
  const app=await createApp({nstack:newNstack().nstack,config:{adminNpubs:[npubEncode(getPublicKey(key))],secretKey:"test",aiReportUrl:ledger.url.origin,aiReportSecret:nsecEncode(generateSecretKey())}});
  const admin=new Client(app);
  await admin.nostrLogin(key);
  const server=Bun.serve({hostname:"127.0.0.1",port:0,fetch:app.fetch});
  const page=await browser.newPage({viewport:{width,height:width===360?800:920}});
  try{
    page.setDefaultTimeout(4000);
    await page.route("**/*",route=>route.request().url().startsWith(server.url.origin+"/")?route.continue():route.abort());
    await page.routeWebSocket("**/*",socket=>socket.close());
    const [name,value]=admin.cookie.split("=");
    await page.context().addCookies([{name,value,url:server.url.origin}]);
    await page.goto(server.url.origin+"/admin");
    await page.getByText(/All customers/).first().click();
    const ui=page.locator(".billing");
    const models=ui.locator("[data-model]");
    const first=ui.locator("[data-detail]").first();
    await first.waitFor();
    const checkWidth=async()=>{
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(width);
    };
    const capture=async(selector:string,label:string)=>{
      await page.locator(selector).first().evaluate(el=>window.scrollTo(0,el.getBoundingClientRect().top+scrollY-(el.matches(".bill-requests")?134:87)));
      await page.waitForTimeout(450);
      if(process.env.USAGE_EVIDENCE)await page.screenshot({path:"tmp/docs/handoffs/"+label+"-"+width+".png"});
      await checkWidth();
    };
    await capture("details.card>summary","dashboard");
    expect(await ui.locator(".bill-metrics strong").evaluateAll(items=>items.every(el=>el.clientHeight<=Math.ceil(parseFloat(getComputedStyle(el).lineHeight))))).toBe(true);
    await ui.locator(".bill-bars button").last().click();
    expect(await ui.locator("output").textContent()).toContain("2026-12-14");
    expect(await first.textContent()).toContain("DeepSeek");
    expect(await ui.locator(".bill-requests tbody td").nth(1).textContent()).toContain("$0.00010502604");
    await first.click();
    await capture(".bill-requests","request");
    expect((await first.boundingBox())!.width).toBeGreaterThan(90);
    await ui.getByLabel("Model metric").selectOption("input");
    await ui.locator("[data-sort=input]").waitFor();
    await ui.getByLabel("Model metric").selectOption("cost");
    expect(await ui.locator(".bill-detail:visible").textContent()).toContain("Debits minus 2× cost · $0.00");
    await ui.locator("[data-more]").click();
    await ui.locator('[data-detail="25"]').waitFor();
    expect(calls.at(-1)?.cursor).toBe("25+/=");
    await ui.locator("[data-agent]").first().click();
    await first.waitFor();
    expect(calls.at(-1)?.agent).toBe("Scout & Co");
    expect(calls.at(-1)?.cursor).toBeNull();
    await first.click();
    await ui.locator("[data-owner]").first().click();
    await first.waitFor();
    expect(calls.at(-1)?.owner).toBe(fixture({}).requests[0].owner);
    await ui.locator("[data-clear=owner]").click();
    await first.waitFor();
    await ui.locator("[data-clear=agent]").click();
    await first.waitFor();
    const top=await models.first().textContent();
    await ui.locator("[data-sort=cost]").click();
    expect(await models.first().textContent()).not.toBe(top);
    const model=await models.first().textContent();
    await models.first().click();
    await first.waitFor();
    expect(calls.at(-1)?.model).toBe(model);
    await ui.locator("[data-clear=model]").click();
    await first.waitFor();
    await ui.getByLabel("Rolling period").selectOption("0");
    await first.waitFor();
    await ui.getByLabel("Status",{exact:true}).selectOption("pending");
    await first.waitFor();
    expect(calls.at(-1)?.days).toBe(0);
    expect(await ui.textContent()).toContain("No settled spend");
    expect(await ui.locator(".bill-requests tbody td").nth(1).textContent()).toContain("Unavailable");
    await ui.getByText("Refresh").click();
    await first.waitFor();
    await checkWidth();
    await page.context().clearCookies();
    await ui.getByText("Refresh").click();
    await page.getByText(/Account changed/).waitFor();
    expect(await ui.count()).toBe(0);
  }finally{
    await page.context().close();
    server.stop(true);
    ledger.stop(true);
  }
},30000);
