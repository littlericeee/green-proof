import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCookieHeaderForUrl, runRegisteredRecipe } from "../../../src/runner/recipes.js";
import { PolicyError } from "../../../src/types.js";
import { runPlan } from "./fixtures.js";

const hostCookie = { name: "session", value: "synthetic", domain: "app.example.test", path: "/api" };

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
