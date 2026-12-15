import { fixture } from "../test/analytics-fixture.ts";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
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
    for (const path of ["/account", "/admin", "/admin/usage"]) {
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
        available: "9007199254740993", held: "0", monthly: "0", purchased: "9007199254740993",
        trial: "0", adopted: "0", debt: "0", daily: [point], monthly_spend: [point], agents: [point], models: [point],
        history: [{ at:"2026-12-14T08:45:14Z", kind:"charge", delta:"0", standard_price:"11336000000", tokens:1229, model:"Kimi", agent:"A" }, { at: "2026-12-12T12:00:00Z", kind: older ? "adjustment" : "charge", delta: "-1", agent: "<i>test</i>", model: "Model", tokens: 12 }],
        next_before: older ? null : "45",
      } });
    });
    await page.goto(server.url.origin + "/account");
    const usage = page.locator("#ai-usage");
    await usage.locator(".stat b").first().waitFor();
    await usage.getByText("Older entries").click();
    await usage.getByText("adjustment", { exact: true }).waitFor();
    expect(await usage.textContent()).toContain("$9007.199254740993");
    expect(await usage.textContent()).toContain("−$0.000000000001");
    expect(await usage.textContent()).toContain("Standard price · $0.011336");
    expect(await usage.textContent()).toContain("Actual debit · $0.00");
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
    await page.getByText(/All customers/).click();
    const admin = page.locator("#operator-usage");
    await admin.getByText("Customer summary · All time").click();
    await admin.getByText("person · Customer A").waitFor();
    const report = await admin.textContent();
    expect(report).toContain("Est. margin · Unavailable");
    expect(report).toContain("2× paid receipt cost · Unavailable");
    expect(report).toContain("Est. margin · −$0.000027000001");
    expect(report).toContain("comparison unavailable on this report version");
    expect(report).toContain("Standard price · Unavailable");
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
      await page.locator(selector).first().evaluate(el=>window.scrollTo(0,el.getBoundingClientRect().top+scrollY-(el.matches(".calls")?134:87)));
      await page.waitForTimeout(450);
      if(process.env.USAGE_EVIDENCE)await page.screenshot({path:"tmp/docs/handoffs/"+label+"-"+width+".png"});
      await checkWidth();
    };
    expect(page.url()).toEndWith("/admin/usage");
    expect(await ui.locator("[data-detail]").count()).toBe(25);
    await capture(".usage-page","calls");
    expect(await ui.innerText()).toContain("Historical · No charge");
    expect(await ui.innerText()).not.toMatch(/waived/i);
    expect(await ui.innerText()).toContain("Standard price");
    expect(await ui.locator(".calls tbody td").nth(2).textContent()).toContain("$0.00010502604");
    const costBox=await ui.locator(".calls tbody td").nth(2).boundingBox();
    expect(costBox!.x+costBox!.width).toBeLessThan(width);
    await first.press("Enter");
    expect(await ui.locator(".bill-detail:visible").textContent()).toContain("Provider cost · $0.00010502604");
    await capture(".calls","expanded");
    expect(await ui.locator(".bill-detail:visible").textContent()).toContain("Debits minus 2× cost · $0.00");
    await ui.locator("[data-order=input]").click();
    await first.waitFor();
    expect(await ui.locator(".calls tbody td").nth(6).textContent()).toBe("5,475");
    await ui.locator("[data-next]").click();
    await first.waitFor();
    expect(calls.at(-1)?.cursor).toBe("25+/=");
    await ui.locator("[data-prev]").click();
    await first.waitFor();
    expect(calls.at(-1)?.cursor).toBeNull();
    await ui.locator("[data-order=input]").click();
    await first.waitFor();
    expect(calls.at(-1)?.dir).toBe("asc");
    await ui.getByLabel("Search calls").fill("scOUT &");
    await ui.getByLabel("From",{exact:true}).fill("2026-12-14");
    await ui.getByLabel("To",{exact:true}).fill("2026-12-14");
    await ui.getByText("Apply",{exact:true}).click();
    await first.waitFor();
    expect(calls.at(-1)).toMatchObject({days:0,from:"2026-12-14",to:"2026-12-14",q:"scOUT &"});
    await ui.locator("[type=reset]").click();
    await first.waitFor();
    await ui.locator("[data-view=Daily]").click();
    await ui.getByRole("table",{name:"Daily"}).waitFor();
    await ui.locator("[data-view=Summary]").click();
    await ui.locator(".bill-bars button").last().click();
    expect(await ui.locator("output").textContent()).toContain("2026-12-14");
    await ui.locator("[data-view=Calls]").click();
    await ui.locator("[data-filter=agent]").first().click();
    await first.waitFor();
    expect(calls.at(-1)?.agent).toBe("Scout & Co");
    expect(calls.at(-1)?.cursor).toBeNull();
    await first.click();
    await ui.locator("[data-filter=owner]").first().click();
    await first.waitFor();
    expect(calls.at(-1)?.owner).toBe(fixture({}).requests[0].owner);
    await ui.locator("[data-clear=owner]").click();
    await first.waitFor();
    await ui.locator("[data-clear=agent]").click();
    await first.waitFor();
    await ui.locator("[data-view=Models]").click();
    await ui.getByLabel("Model metric").selectOption("input");
    await ui.getByLabel("Model metric").selectOption("cost");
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

    expect(await ui.locator(".calls tbody td").nth(2).textContent()).toContain("Unavailable");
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

for (const width of [360, 1280]) test("human-signed self-credit survives an uncertain response at " + width, async () => {
  const key = generateSecretKey(), pubkey = getPublicKey(key), owner = npubEncode(pubkey);
  const settlements: string[] = [];
  const grants = new Set<string>(), nonces = new Set<string>();
  const amount = "1000000000000000";
  const ledger = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.text();
    if (req.url.endsWith("/admin/v1/usage")) return Response.json(fixture(JSON.parse(body)));
    if (req.url.endsWith("/internal/v1/usage")) return Response.json({
      owner: {kind:"person", npub:owner}, available: String(BigInt(amount)*BigInt(grants.size)),
      trial: String(BigInt(amount)*BigInt(grants.size)), held: "0", monthly: "0", purchased: "0", adopted: "0", debt: "0", unlimited: false,
      daily: [], monthly_spend: [], agents: [], models: [],
      history: Array.from(grants, () => ({kind:"allocation", at:new Date().toISOString(), delta:amount})),
    });
    const event = JSON.parse(atob(req.headers.get("authorization")!.slice(6)));
    const tags = Object.fromEntries(event.tags);
    if (req.url.endsWith("/admin/v1/historical")) {
      const { batch } = JSON.parse(body);
      if (!verifyEvent(event) || event.pubkey !== pubkey || tags.u !== req.url || nonces.has(tags.nonce) ||
          tags.payload !== new Bun.CryptoHasher("sha256").update(body).digest("hex")) return new Response(null,{status:403});
      nonces.add(tags.nonce);
      settlements.push(batch);
      return Response.json({owner, batch:"a".repeat(64), cutoff:"2026-12-15T05:26:58Z", count:1, cost:"27000000",
        debit:"54000000", available:amount, missing:2, ambiguous:0, applied:batch!=="preview", replayed:false});
    }
    const {request_id} = JSON.parse(body);
    if (!req.url.endsWith("/admin/v1/self-credit") || !verifyEvent(event) || event.pubkey !== pubkey ||
        tags.u !== req.url || tags.method !== req.method || nonces.has(tags.nonce) ||
        tags.payload !== new Bun.CryptoHasher("sha256").update(body).digest("hex") ||
        body !== JSON.stringify({request_id})) return new Response(null, {status:403});
    nonces.add(tags.nonce);
    if (nonces.size === 4) return new Response(null, {status:403});
    const replayed = grants.has(request_id);
    grants.add(request_id);
    if (nonces.size === 1) return new Response(null, {status:503});
    return Response.json({request_id, owner, amount, replayed});
  } });
  const app = await createApp({ nstack:newNstack().nstack, config:{
    adminNpubs:[owner], secretKey:"test", aiReportUrl:ledger.url.origin, aiReportSecret:nsecEncode(generateSecretKey()),
  } });
  const admin = new Client(app);
  await admin.nostrLogin(key);
  const server = Bun.serve({ hostname:"127.0.0.1", port:0, fetch:app.fetch });
  const page = await browser.newPage({viewport:{width,height:840}});
  try {
    page.setDefaultTimeout(6000);
    await page.route("**/*", route => route.request().url().startsWith(server.url.origin+"/") ? route.continue() : route.abort());
    await page.routeWebSocket("**/*", socket => socket.close());
    const [name,value] = admin.cookie.split("=");
    await page.context().addCookies([{name,value,url:server.url.origin}]);
    let signatures = 0;
    await page.exposeFunction("fixtureSign", (template:any) => { signatures++; return finalizeEvent(template,key); });
    await page.addInitScript(pubkey => {
      (window as any).nostr = { getPublicKey:async () => pubkey, signEvent:(window as any).fixtureSign };
    },pubkey);
    await page.goto(server.url.origin+"/admin/usage");
    const panel = page.locator("#personal-credit"), button = panel.locator("button").first();
    await panel.locator("summary").click();
    await panel.getByText("$0.00",{exact:true}).first().waitFor();
    page.once("dialog", d => d.dismiss());
    await button.click();
    expect(signatures).toBe(0);
    page.on("dialog", d => d.message().includes(owner) && d.message().includes("USD 1,000") ? d.accept() : d.dismiss());
    await button.evaluate(b => { b.click(); b.click(); });
    await panel.getByText(/Credit unconfirmed/).waitFor();
    expect(signatures).toBe(1);
    await page.reload();
    await panel.locator("summary").click();
    await panel.getByText(/Retry USD/).click();
    await panel.getByText(/already credited/).waitFor();
    expect(grants.size).toBe(1);
    await button.click();
    await panel.getByText("USD 1,000 credited.",{exact:true}).waitFor();
    await panel.getByText("$2000.00",{exact:true}).first().waitFor();
    expect(await panel.getByText("$2000.00",{exact:true}).count()).toBe(2);
    expect(await panel.getByText("allocation",{exact:true}).count()).toBe(2);
    expect(nonces.size).toBe(3);
    await button.click();
    await panel.getByText(/Access denied/).waitFor();
    expect(await button.textContent()).toContain("Retry");
    expect(await page.evaluate(owner => localStorage.getItem("ai-self-credit:"+owner), owner)).toBeTruthy();
    expect(grants.size).toBe(2);
    await panel.getByText("Preview historical debits").click();
    await panel.getByText(/Debit \$0\.000054/).waitFor();
    await panel.getByText("Confirm historical debit").click();
    expect(settlements).toEqual(["preview"]);
    page.removeAllListeners("dialog");
    page.once("dialog", d => d.message().includes(owner) && d.message().includes("$0.000054") ? d.accept() : d.dismiss());
    await Promise.all([page.waitForEvent("load"),panel.getByText("Confirm historical debit").click()]);
    expect(settlements).toEqual(["preview","a".repeat(64)]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  } finally {
    await page.close();
    server.stop(true);
    ledger.stop(true);
  }
}, 30000);
