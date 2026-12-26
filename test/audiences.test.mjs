import { test } from "node:test";
import assert from "node:assert/strict";
import { audiencesFor } from "../index.mjs";

const H = "projects.example.com";
const VALUE = `full@${H}/app,guest@${H}/app/outside,trip@${H}/app/2026/a,trip@${H}/app/2026/b`;
const of = (path, value = VALUE) => audiencesFor(value, `https://${H}${path}`);

test("bare entries are accepted on any path", () =>
  assert.equal(of("/anything", "a, b"), "a,b"));
test("the parent app covers its own paths", () => {
  for (const p of ["/app", "/app/", "/app/assets/x.js", "/app/outsider"])
    assert.equal(of(p), "full", p);
});
test("the more specific app wins and inherits nothing", () => {
  for (const p of ["/app/outside", "/app/outside/", "/app/outside/x.js"])
    assert.equal(of(p), "guest", p);
});
test("each destination of one app is matched", () => {
  assert.equal(of("/app/2026/a/"), "trip");
  assert.equal(of("/app/2026/b/"), "trip");
  assert.equal(of("/app/2026/"), "full");
});
test("apps sharing a destination are all accepted", () =>
  assert.equal(of("/x/y", `a@${H}/x,b@${H}/x/`), "a,b"));
test("a host without a path covers the host", () =>
  assert.equal(of("/q", `all@${H},full@${H}/app`), "all"));
test("an uncovered path or host is refused", () => {
  assert.equal(of("/application"), "");
  assert.equal(audiencesFor(VALUE, "https://other.example.com/app"), "");
});
test("a bare entry loses to a destination that covers the path", () => {
  assert.equal(of("/app", `any,full@${H}/app`), "full");
  assert.equal(of("/q", `any,full@${H}/app`), "any");
});
test("paths the asset layer could read differently are refused", () => {
  for (const p of [
    "/app/outside/..%2Fassets/x.js",
    "/app/outside/%5c..%5cx",
    "/app/outside//x",
  ])
    assert.equal(of(p), "", p);
});
test("dot segments are resolved before matching", () => {
  assert.equal(of("/app/outside/../secret"), "full");
  assert.equal(of("/app/outside/%2e%2e/secret"), "full");
});
test("an unset value is refused", () =>
  assert.equal(audiencesFor(undefined, `https://${H}/app`), ""));
