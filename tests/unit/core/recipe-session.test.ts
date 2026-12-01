import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCookieHeaderForUrl, runRegisteredRecipe } from "../../../src/runner/recipes.js";
import { PolicyError } from "../../../src/types.js";
import { runPlan } from "./fixtures.js";

const hostCookie = { name: "session", value: "synthetic", domain: "app.example.test", path: "/api" };

const seed = "http.seed_json_post", cleanup = "http.cleanup_delete";
function tenant() {
  const plan = runPlan();
  const baseUrl = "https://app.example.test/tenant/a";
  plan.target.base_url = baseUrl;
  plan.allowed_writes = ["POST ^/tenant/a/items$", "DELETE ^/tenant/a/items/[^/]+$"];
  plan.allowed_recipes = [seed, cleanup];
  plan.cleanup_authorized = true;
  return { plan, baseUrl, runMarker: "fixture-mark", vars: { run_marker: "stale", item_id: "item 1" },
    sameFlowVarName: "item_id", sameFlowKey: "item 1", authCookies: [{ ...hostCookie, path: "/tenant/a" },
      { ...hostCookie, path: "/", partitionKey: "https://example.test" }] };
}

test("generic seed interpolates JSON leaves, extracts declared fields and carries only eligible cookies", async t => {
  const ctx = tenant();
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, ctx.baseUrl + "/items");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("cookie"), "session=synthetic");
    assert.deepEqual(JSON.parse(String(init.body)), { nested: [{ text: "new fixture-mark" }, 0, false, null] });
    return Response.json({ item: { id: 0 }, _extracted_vars: { injected: 1 }, record_key: "stale" });
  });
  const out = await runRegisteredRecipe(seed, ctx, { path: "items", body: { nested: [{ text: "new ${run_marker}" }, 0, false, null] },
    record_key_field: "item.id", extract_vars: JSON.parse('{"item_id":"item.id","run_marker":"item.id","__proto__":"item.id","constructor":"item.id","prototype":"item.id"}') });
  assert.equal(out.ok, true);
  assert.equal(out.data?.record_key, 0);
  assert.deepEqual(Object.entries(out.data!._extracted_vars as object), [["item_id", 0]]);
  assert.equal(fetch.mock.callCount(), 1);
});

for (const recipe of [seed, cleanup]) {
  test(recipe + " blocks out-of-scope paths and unauthorized writes before fetch", async t => {
    const ctx = tenant();
    const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected request"); });
    const suffix = recipe === cleanup ? "/${record_key}" : "";
    const run = (path: string) => runRegisteredRecipe(recipe, ctx, { path: path + suffix, body: {} });
    ctx.plan.allowed_writes = ["POST .*", "DELETE .*"];
    await assert.rejects(runRegisteredRecipe(recipe, { ...ctx, baseUrl: "https://other.example.test/tenant/a" },
      { path: "items" + suffix, body: {} }), PolicyError);
    for (const path of ["https://other.example.test/items", "//other.example.test/items", "/tenant/ab/items",
      "/tenant/a/../a/items", "folder/%252e%252e/items", "folder\\items", ""]) await assert.rejects(run(path), PolicyError);
    ctx.plan.allowed_writes = [];
    await assert.rejects(run("items"), /allowed_writes/);
    ctx.plan.allowed_recipes = [];
    await assert.rejects(run("items"), /allowed_recipes/);
    assert.equal(fetch.mock.callCount(), 0);
  });
}

test("cleanup requires a nonempty identifier in the pathname and explicit authorization", async t => {
  const ctx = tenant();
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected request"); });
  ctx.plan.allowed_writes = ["DELETE .*"];
  for (const path of ["items", "items?id=${item_id}", "items#${item_id}", "items/${unrelated}"]) {
    await assert.rejects(runRegisteredRecipe(cleanup, ctx, { path }), PolicyError);
  }
  for (const sameFlowKey of ["", "  ", "..", "../other", "%2e%2e"]) {
    await assert.rejects(runRegisteredRecipe(cleanup, { ...ctx, sameFlowKey }, { path: "items/${record_key}" }), PolicyError);
  }
  ctx.plan.cleanup_authorized = false;
  await assert.rejects(runRegisteredRecipe(cleanup, ctx, { path: "items/${record_key}" }), PolicyError);
  assert.equal(fetch.mock.callCount(), 0);
});

test("cleanup encodes the recovered identifier, supports an explicit marker slot and treats 404 as opt-in", async t => {
  const ctx = tenant(), paths: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    paths.push(url.pathname);
    assert.equal(init.method, "DELETE");
    assert.equal(init.redirect, "error");
    return new Response(null, { status: 404 });
  });
  for (const name of ["record_key", "item_id", "same_flow_key", "run_marker"]) {
    const params = { path: "items/" + "${" + name + "}" };
    assert.equal((await runRegisteredRecipe(cleanup, ctx, params)).ok, false);
    assert.equal((await runRegisteredRecipe(cleanup, ctx, { ...params, allow_404: true })).ok, true);
  }
  assert.deepEqual(paths, [...Array(6).fill("/tenant/a/items/item%201"), ...Array(2).fill("/tenant/a/items/fixture-mark")]);
});

test("a marker probe rejects a different same-flow condition and a stale run marker", async t => {
  const plan = runPlan();
  const id = "rule_builder.probe_by_marker";
  plan.allowed_recipes = [id];
  const ctx = { plan, baseUrl: plan.target.base_url, runMarker: "current", vars: { rule_id: "one" } };
  t.mock.method(globalThis, "fetch", async () => Response.json({ ruleId: "one", version: 1,
    conditions: [{ conditionId: "first", runMarker: "current" }, { conditionId: "second", runMarker: "previous" }] }));
  assert.equal((await runRegisteredRecipe(id, { ...ctx, sameFlowKey: "first" })).ok, true);
  assert.equal((await runRegisteredRecipe(id, { ...ctx, sameFlowKey: "second" })).ok, false);
  assert.equal((await runRegisteredRecipe(id, { ...ctx, sameFlowKey: "second" }, { runMarker: "previous" })).ok, false);
});

test("HTTP cookie selection respects host, domain, path boundaries, secure and expiry", () => {
  const cookies = [hostCookie, { ...hostCookie, name: "shared", domain: ".example.test", secure: true, path: "/" },
    { ...hostCookie, expires: 0 }, { ...hostCookie, expires: 1 }, { ...hostCookie, path: "/apis" }];
  const header = (url: string) => buildCookieHeaderForUrl(cookies, new URL(url));
  assert.equal(header("https://app.example.test/api/rules"), "session=synthetic; shared=synthetic");
  assert.equal(header("http://app.example.test/api"), "session=synthetic");
  assert.equal(header("https://sub.app.example.test/api"), "shared=synthetic");
  assert.equal(header("https://app.example.test/apiv2"), "shared=synthetic");
  assert.equal(header("https://otherexample.test/api"), "");
});

test("generic probe binds the captured variable or checks a matching identity field before accepting data", async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    calls.push(url.href);
    assert.equal(new Headers(init.headers).get("cookie"), "session=synthetic");
    assert.equal(init.redirect, "error");
    return Response.json({ row: { id: 42 } });
  });
  const id = "http.readonly_json_probe";
  const plan = runPlan();
  plan.target.base_url = "https://app.example.test";
  plan.allowed_recipes = [id];
  const ctx = { baseUrl: plan.target.base_url, plan, runMarker: "marker", vars: { current: "stale" },
    authCookies: [hostCookie, { ...hostCookie, value: "partition-only", partitionKey: "https://other.example.test" }],
    sameFlowKey: 42, sameFlowVarName: "current" };
  const probe = (path: string, identity_field?: unknown) => runRegisteredRecipe(id, ctx, { path, identity_field });
  for (const path of ["/api/${other}", "/api", "/api#${current}"]) {
    assert.match((await probe(path)).error!, /requires path interpolation/);
  }
  for (const key of ["   ", undefined]) assert.equal((await runRegisteredRecipe(id, { ...ctx, sameFlowKey: key }, { path: "/api/${current}" })).ok, false);
  assert.equal(calls.length, 0);
  assert.equal((await probe("/api/${current}", "row.id")).ok, true);
  assert.equal((await probe("/api/${same_flow_key}")).ok, true);
  assert.equal((await probe("/api", "row.id")).ok, true);
  assert.equal((await probe("/api/${current}", "row.missing")).ok, false);
  assert.deepEqual(calls.map(url => new URL(url).pathname), ["/api/42", "/api/42", "/api", "/api/42"]);
  await assert.rejects(probe("https://other.example.test/api/${current}"), PolicyError);
  await assert.rejects(runRegisteredRecipe(id, { ...ctx, baseUrl: "https://other.example.test" }, { path: "/api/${current}" }), PolicyError);
  assert.equal(calls.length, 4);
});
