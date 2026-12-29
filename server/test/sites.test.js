import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCKED_SITES, ALLOWED_BROWSERS, isDomain, isBundleId } from "../lib/sites.js";

test("every blocked site is a plain lowercase domain the Mac will accept", () => {
  for (const d of BLOCKED_SITES) assert.ok(isDomain(d), d);
  assert.equal(new Set(BLOCKED_SITES).size, BLOCKED_SITES.length, "no duplicates");
});

test("Reddit is blocked, old Reddit by name because the hosts file has no wildcards", () => {
  for (const d of ["reddit.com", "old.reddit.com", "redd.it"]) assert.ok(BLOCKED_SITES.includes(d), d);
});

test("the food delivery sites are blocked, and Keeta's namesakes aren't", () => {
  for (const d of ["99app.com", "99food.com", "99food.com.br", "keeta-global.com", "aiqfome.com", "ze.delivery"]) assert.ok(BLOCKED_SITES.includes(d), d);
  for (const d of ["keeta.com", "keeta.com.br"]) assert.ok(!BLOCKED_SITES.includes(d), d);
});

test("the domain check rejects what the Mac would drop", () => {
  for (const d of ["X.com", "x", "*.x.com", "x.com/path", "http://x.com", "-x.com", "x..com", "x.com ", ""]) assert.ok(!isDomain(d), d);
  for (const d of ["x.com", "ifood.com.br", "www.uber.com", "99app.com"]) assert.ok(isDomain(d), d);
});

test("allowed browsers are bundle IDs the Mac will accept, Chrome and Safari included", () => {
  for (const b of ALLOWED_BROWSERS) assert.ok(isBundleId(b), b);
  assert.ok(ALLOWED_BROWSERS.includes("com.google.Chrome") && ALLOWED_BROWSERS.includes("com.apple.Safari"));
  for (const b of ["Chrome", "com.google.Chrome ", "com..x", "a b.c", ""]) assert.ok(!isBundleId(b), b);
});
