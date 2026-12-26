import { test, before } from "node:test";
import assert from "node:assert/strict";
import {
  createWorker,
  verifyAccessJwt,
  SECURITY_HEADERS,
  buildPreviewListCsp,
  PUBLIC_HEADERS,
} from "../index.mjs";

// A layout whose pages are several segments deep; the default pattern is one segment.
const worker = createWorker({ previewRoot: /^(\/.+?)\/pr-\d+(?:\/|$)/ });

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-site";
const b64u = (b) => Buffer.from(b).toString("base64url");
let pair, otherPair;

async function sign(privateKey, claims, header = { alg: "RS256", kid: "k1" }) {
  const head = b64u(JSON.stringify(header));
  const body = b64u(JSON.stringify(claims));
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    new TextEncoder().encode(`${head}.${body}`),
  );
  return `${head}.${body}.${b64u(sig)}`;
}
const good = () => ({
  iss: `https://${TEAM}`,
  aud: [AUD],
  exp: Date.now() / 1000 + 600,
});
const gen = () =>
  crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );

before(async () => {
  pair = await gen();
  otherPair = await gen();
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "k1",
  };
  globalThis.fetch = async () => new Response(JSON.stringify({ keys: [jwk] }));
});

const ok = (t) => verifyAccessJwt(t, { team: TEAM, aud: AUD });

test("accepts a valid token", async () =>
  assert.equal(await ok(await sign(pair.privateKey, good())), true));
test("rejects a token signed by another key", async () =>
  assert.equal(await ok(await sign(otherPair.privateKey, good())), false));
test("rejects an expired token", async () =>
  assert.equal(
    await ok(await sign(pair.privateKey, { ...good(), exp: 1 })),
    false,
  ));
test("rejects the wrong audience (another Access app)", async () =>
  assert.equal(
    await ok(await sign(pair.privateKey, { ...good(), aud: ["other"] })),
    false,
  ));
test("rejects the wrong issuer", async () =>
  assert.equal(
    await ok(
      await sign(pair.privateKey, { ...good(), iss: "https://evil.example" }),
    ),
    false,
  ));
test("rejects alg none", async () =>
  assert.equal(
    await ok(await sign(pair.privateKey, good(), { alg: "none", kid: "k1" })),
    false,
  ));
test("rejects garbage and missing tokens", async () => {
  assert.equal(await ok("a.b.c"), false);
  assert.equal(await ok(null), false);
});
test("accepts any audience in a comma-separated list", async () => {
  const token = await sign(pair.privateKey, good());
  assert.equal(
    await verifyAccessJwt(token, { team: TEAM, aud: `other, ${AUD}` }),
    true,
  );
});
test("fails closed when ACCESS_AUD is unset", async () => {
  const token = await sign(pair.privateKey, good());
  assert.equal(await verifyAccessJwt(token, { team: TEAM, aud: "" }), false);
});

test("worker serves assets only with a valid token", async () => {
  const env = {
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ASSETS: { fetch: async () => new Response("page") },
  };
  const token = await sign(pair.privateKey, good());
  const withToken = await worker.fetch(
    new Request("https://x/docs/2026/guide/", {
      headers: { "Cf-Access-Jwt-Assertion": token },
    }),
    env,
  );
  assert.equal(await withToken.text(), "page");
  const without = await worker.fetch(
    new Request("https://x/docs/2026/guide/"),
    env,
  );
  assert.equal(without.status, 403);
});

test("a missing PR preview redirects to the page; a missing file in a live one stays 404", async () => {
  const live = new Set(["/docs/2026/guide/", "/docs/2026/guide/pr-3/"]);
  const ASSETS = {
    fetch: async (r) =>
      live.has(new URL(r.url).pathname)
        ? new Response("page")
        : new Response("nope", { status: 404 }),
  };
  const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ASSETS };
  const headers = {
    "Cf-Access-Jwt-Assertion": await sign(pair.privateKey, good()),
  };
  const get = (p) =>
    worker.fetch(new Request(`https://x${p}`, { headers }), env);
  for (const p of [
    "/docs/2026/guide/pr-8/",
    "/docs/2026/guide/pr-8",
    "/docs/2026/guide/pr-8/assets/app.js",
  ]) {
    const r = await get(p);
    assert.equal(r.status, 302, p);
    assert.equal(r.headers.get("Location"), "/docs/2026/guide/", p);
  }
  assert.equal((await get("/docs/2026/guide/pr-3/")).status, 200);
  assert.equal((await get("/docs/2026/guide/pr-3/missing.js")).status, 404);
  assert.equal((await get("/docs/2026/guide/other")).status, 404);
  assert.equal(
    (await worker.fetch(new Request("https://x/docs/2026/guide/pr-8/"), env))
      .status,
    403,
  );
});

test("a path that would make a protocol-relative redirect is not redirected", async () => {
  const env = {
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ASSETS: { fetch: async () => new Response("nope", { status: 404 }) },
  };
  const headers = {
    "Cf-Access-Jwt-Assertion": await sign(pair.privateKey, good()),
  };
  for (const p of ["//evil.example/pr-1/", "//evil.example/pr-1"]) {
    const r = await worker.fetch(
      new Request(`https://x${p}`, { headers }),
      env,
    );
    assert.equal(r.status, 404, p);
    assert.equal(r.headers.get("Location"), null, p);
  }
});

// The preview fallback builds its Location from a path segment the visitor controls, so it must never be able to
// turn into an off-origin redirect. URL parsing gives us two of the three defences, and this test pins them:
//   - a literal backslash in a request URL is read as "/", so "\host" arrives as "//host" and the guard rejects it;
//   - URL.pathname keeps %2f and %5c percent-encoded, so an encoded separator stays path text in the header and
//     cannot become a leading "//" (a conforming client does not decode reserved delimiters, RFC 3986 2.2/6.2.2);
//   - a bare host-like segment ("evil.example", "evil.example:8080", "https://evil.example") is one path segment,
//     so the Location is rooted at a single "/" and resolves back onto this origin.
test("a preview redirect always stays on this origin, including encoded and host-like paths", async () => {
  const env = {
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ASSETS: { fetch: async () => new Response("nope", { status: 404 }) },
  };
  const headers = {
    "Cf-Access-Jwt-Assertion": await sign(pair.privateKey, good()),
  };
  const redirects = [
    ["/%2f%2fevil.example/pr-1/", "/%2f%2fevil.example/"], // encoded "//host"
    ["/%2F%2Fevil.example/pr-1/", "/%2F%2Fevil.example/"], // same, upper-case hex
    ["/%5cevil.example/pr-1/", "/%5cevil.example/"], // encoded backslash
    ["/%5Cevil.example/pr-1/", "/%5Cevil.example/"],
    ["/evil.example/pr-1/", "/evil.example/"], // a bare host name is one path segment
    ["/evil.example:8080/pr-1/", "/evil.example:8080/"], // ...even with a port
    ["/https://evil.example/pr-1/", "/https://evil.example/"], // a whole URL in the path
    ["/%2f%2fevil.example/pr-1", "/%2f%2fevil.example/"], // no trailing slash on the preview
  ];
  for (const [p, expected] of redirects) {
    const url = `https://x${p}`;
    const r = await worker.fetch(new Request(url, { headers }), env);
    const loc = r.headers.get("Location");
    assert.equal(r.status, 302, p);
    assert.equal(loc, expected, p);
    assert.ok(!loc.startsWith("//"), `${p} -> ${loc}`);
    assert.ok(!loc.includes("\\"), `${p} -> ${loc}`);
    assert.equal(new URL(loc, url).origin, "https://x", `${p} -> ${loc}`);
  }
  // A literal backslash never reaches the header: the URL parser has already turned it into "/",
  // so this is the "//host" case and the request is answered without a redirect.
  for (const p of ["/\\evil.example/pr-1/", "/\\evil.example/pr-1"]) {
    const r = await worker.fetch(
      new Request(`https://x${p}`, { headers }),
      env,
    );
    assert.equal(new URL(`https://x${p}`).pathname.startsWith("//"), true, p);
    assert.equal(r.status, 404, p);
    assert.equal(r.headers.get("Location"), null, p);
  }
});

test("the JWT is not forwarded to the asset layer", async () => {
  let seen = "unset";
  const env = {
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ASSETS: {
      fetch: async (r) => {
        seen = r.headers.get("Cf-Access-Jwt-Assertion");
        return new Response("page");
      },
    },
  };
  const headers = {
    "Cf-Access-Jwt-Assertion": await sign(pair.privateKey, good()),
  };
  await worker.fetch(
    new Request("https://x/docs/2026/guide/", { headers }),
    env,
  );
  assert.equal(seen, null);
});

test("the JWT is not forwarded on the preview fallback lookup either", async () => {
  const seen = [];
  const env = {
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ASSETS: {
      fetch: async (r) => {
        seen.push(r.headers.get("Cf-Access-Jwt-Assertion"));
        return new Response("nope", { status: 404 });
      },
    },
  };
  const headers = {
    "Cf-Access-Jwt-Assertion": await sign(pair.privateKey, good()),
  };
  const r = await worker.fetch(
    new Request("https://x/docs/2026/guide/pr-3/", { headers }),
    env,
  );
  assert.equal(r.status, 302);
  assert.deepEqual(seen, [null, null]);
});

test("an unknown kid refetches the signing keys", async () => {
  const rotated = await gen();
  const jwk1 = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "k1",
  };
  const jwk2 = {
    ...(await crypto.subtle.exportKey("jwk", rotated.publicKey)),
    kid: "k2",
  };
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(
      JSON.stringify({ keys: calls === 1 ? [jwk1] : [jwk1, jwk2] }),
    );
  };
  try {
    const team = "rotate.cloudflareaccess.com";
    const claims = { ...good(), iss: `https://${team}` };
    const opts = { team, aud: AUD };
    assert.equal(
      await verifyAccessJwt(await sign(pair.privateKey, claims), opts),
      true,
    );
    const t2 = await sign(rotated.privateKey, claims, {
      alg: "RS256",
      kid: "k2",
    });
    assert.equal(
      await verifyAccessJwt(t2, opts),
      false,
      "throttled: no second fetch inside a minute",
    );
    assert.equal(calls, 1);
    const real = Date.now;
    Date.now = () => real() + 61_000;
    try {
      assert.equal(await verifyAccessJwt(t2, opts), true);
    } finally {
      Date.now = real;
    }
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the default preview pattern is one path segment", async () => {
  const single = createWorker();
  const live = new Set(["/app/"]);
  const env = {
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    ASSETS: {
      fetch: async (r) =>
        live.has(new URL(r.url).pathname)
          ? new Response("page")
          : new Response("nope", { status: 404 }),
    },
  };
  const headers = {
    "Cf-Access-Jwt-Assertion": await sign(pair.privateKey, good()),
  };
  const r = await single.fetch(
    new Request("https://x/app/pr-9/", { headers }),
    env,
  );
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("Location"), "/app/");
  assert.equal(
    (await single.fetch(new Request("https://x/a/b/pr-9/", { headers }), env))
      .status,
    404,
  );
});

test("a failed signing-keys fetch backs off for 10 seconds", async () => {
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "k1",
  };
  const realFetch = globalThis.fetch;
  const real = Date.now;
  let calls = 0;
  let up = false;
  globalThis.fetch = async () => {
    calls++;
    if (!up) return new Response("down", { status: 503 });
    return new Response(JSON.stringify({ keys: [jwk] }));
  };
  try {
    const team = "down.cloudflareaccess.com";
    const opts = { team, aud: AUD };
    const token = await sign(pair.privateKey, {
      ...good(),
      iss: `https://${team}`,
    });
    for (let i = 0; i < 5; i++)
      assert.equal(await verifyAccessJwt(token, opts), false);
    assert.equal(calls, 1, "one fetch while backing off");
    up = true;
    assert.equal(
      await verifyAccessJwt(token, opts),
      false,
      "still inside the backoff",
    );
    assert.equal(calls, 1);
    Date.now = () => real() + 11_000;
    assert.equal(
      await verifyAccessJwt(token, opts),
      true,
      "retried after the backoff",
    );
    assert.equal(calls, 2);
  } finally {
    Date.now = real;
    globalThis.fetch = realFetch;
  }
});

test("a network error counts as a failed fetch, and only for that team", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new TypeError("network down");
  };
  try {
    const team = "offline.cloudflareaccess.com";
    const token = await sign(pair.privateKey, {
      ...good(),
      iss: `https://${team}`,
    });
    assert.equal(await verifyAccessJwt(token, { team, aud: AUD }), false);
    assert.equal(await verifyAccessJwt(token, { team, aud: AUD }), false);
    assert.equal(calls, 1);
    const other = "other.cloudflareaccess.com";
    await verifyAccessJwt(
      await sign(pair.privateKey, { ...good(), iss: `https://${other}` }),
      { team: other, aud: AUD },
    );
    assert.equal(calls, 2, "another team is not held back");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("rejects a token without a usable key id", async () => {
  assert.equal(
    await ok(await sign(pair.privateKey, good(), { alg: "RS256" })),
    false,
  );
  assert.equal(
    await ok(await sign(pair.privateKey, good(), { alg: "RS256", kid: "" })),
    false,
  );
});

// Node only: on Workers jose starts one fetch per request, since a Worker may not await another request's I/O.
test("concurrent requests on a cold cache share one signing-keys fetch", async () => {
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "k1",
  };
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 10));
    return new Response(JSON.stringify({ keys: [jwk] }));
  };
  try {
    const team = "burst.cloudflareaccess.com";
    const opts = { team, aud: AUD };
    const token = await sign(pair.privateKey, {
      ...good(),
      iss: `https://${team}`,
    });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => verifyAccessJwt(token, opts)),
    );
    assert.deepEqual(results, Array(8).fill(true));
    assert.equal(calls, 1, "one fetch shared by the whole burst");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a certs body without keys counts as a failed fetch", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ nope: true }));
  };
  try {
    const team = "nokeys.cloudflareaccess.com";
    const token = await sign(pair.privateKey, {
      ...good(),
      iss: `https://${team}`,
    });
    assert.equal(await verifyAccessJwt(token, { team, aud: AUD }), false);
    assert.equal(await verifyAccessJwt(token, { team, aud: AUD }), false);
    assert.equal(calls, 1, "backed off after the bad body");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a missing pull/<n> preview redirects to the preview list, or to the page without one", async () => {
  const live = new Set(["/37/", "/37/pulls/", "/37/pull/3/", "/app/"]);
  const ASSETS = {
    fetch: async (r) =>
      live.has(new URL(r.url).pathname)
        ? new Response("page")
        : new Response("nope", { status: 404 }),
  };
  const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ASSETS };
  const headers = {
    "Cf-Access-Jwt-Assertion": await sign(pair.privateKey, good()),
  };
  const get = (p) =>
    createWorker().fetch(new Request(`https://x${p}`, { headers }), env);
  for (const [p, to] of [
    ["/37/pull/263/", "/37/pulls/"],
    ["/37/pull/263", "/37/pulls/"],
    ["/37/pull/263/a.js?q=1", "/37/pulls/"],
    ["/app/pull/9/", "/app/"],
  ]) {
    const r = await get(p);
    assert.equal(r.status, 302, p);
    assert.equal(r.headers.get("Location"), to, p);
  }
  assert.equal((await get("/37/pull/3/missing.js")).status, 404);
});

test("asset responses get the shared headers; only the preview list of a site with a theme gets a CSP from the Worker", async () => {
  const ASSETS = {
    fetch: async (r) =>
      new Response("page", {
        status: new URL(r.url).pathname.endsWith(".gone") ? 404 : 200,
        headers: {
          "Cache-Control": "public, max-age=0",
          "Content-Security-Policy": "default-src 'self'",
        },
      }),
  };
  const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ASSETS };
  const headers = {
    "Cf-Access-Jwt-Assertion": await sign(pair.privateKey, good()),
  };
  const get = (p, options = { themeOrigin: "https://theme.example" }) =>
    createWorker(options).fetch(new Request(`https://x${p}`, { headers }), env);
  for (const p of [
    "/app/",
    "/app/a.gone",
    "/app/pull/3/a.gone",
    "/app/pulls/",
  ]) {
    const r = await get(p);
    for (const [name, value] of Object.entries(SECURITY_HEADERS))
      assert.equal(r.headers.get(name), value, `${p} ${name}`);
  }
  assert.equal(
    (await get("/app/")).headers.get("Content-Security-Policy"),
    "default-src 'self'",
  );
  const csp = (await get("/app/pulls/")).headers.get("Content-Security-Policy");
  assert.equal(csp, buildPreviewListCsp("https://theme.example"));
  assert.match(
    csp,
    /script-src 'self' https:\/\/cdn\.jsdelivr\.net https:\/\/theme\.example;/,
  );
  // No theme named: no host is assumed, and the site's own policy stays.
  assert.equal(
    (await get("/app/pulls/", {})).headers.get("Content-Security-Policy"),
    "default-src 'self'",
  );
});

test("a site can add, replace or drop headers and the preview list CSP", async () => {
  const ASSETS = {
    fetch: async () =>
      new Response("page", { headers: { "Cache-Control": "public" } }),
  };
  const env = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ASSETS };
  const headers = {
    "Cf-Access-Jwt-Assertion": await sign(pair.privateKey, good()),
  };
  const get = async (options) =>
    (
      await createWorker(options).fetch(
        new Request("https://x/app/pulls/", { headers }),
        env,
      )
    ).headers;
  const changed = await get({
    headers: {
      "X-Frame-Options": "SAMEORIGIN",
      "Cache-Control": null,
      "X-Extra": "1",
    },
    previewListCsp: "default-src 'self'",
  });
  assert.equal(changed.get("X-Frame-Options"), "SAMEORIGIN");
  assert.equal(changed.get("Cache-Control"), "public");
  assert.equal(changed.get("X-Extra"), "1");
  assert.equal(changed.get("X-Content-Type-Options"), "nosniff");
  assert.equal(changed.get("Content-Security-Policy"), "default-src 'self'");
  assert.equal(
    (await get({ previewListCsp: null })).get("Content-Security-Policy"),
    null,
  );
});

test("a public site serves without a token, indexed except its previews", async () => {
  const env = { ASSETS: { fetch: async () => new Response("page") } };
  const worker = createWorker({ publicSite: true });
  const get = (p) => worker.fetch(new Request(`https://x${p}`), env);
  const page = await get("/app/");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("X-Robots-Tag"), null);
  assert.equal(page.headers.get("Cache-Control"), null);
  for (const [name, value] of Object.entries(PUBLIC_HEADERS))
    assert.equal(page.headers.get(name), value, name);
  for (const p of ["/app/pull/3/", "/app/pr-3/a.js", "/app/pulls/"])
    assert.equal(
      (await get(p)).headers.get("X-Robots-Tag"),
      "noindex, nofollow",
      p,
    );
});

test("only publicSite: true opens a site, and never one that has ACCESS_AUD", async () => {
  const ASSETS = { fetch: async () => new Response("page") };
  const status = async (options, env) =>
    (
      await createWorker(options).fetch(new Request("https://x/app/"), {
        ASSETS,
        ...env,
      })
    ).status;
  for (const publicSite of [undefined, false, "true", "false", 1])
    assert.equal(await status({ publicSite }, {}), 403, String(publicSite));
  assert.equal(await status({ publicSite: true }, { ACCESS_AUD: AUD }), 403);
});

test("the list policy built without a theme allows no theme host", () => {
  assert.match(
    buildPreviewListCsp(),
    /script-src 'self' https:\/\/cdn\.jsdelivr\.net; style-src 'self' 'unsafe-inline';/,
  );
});

test("the Worker refuses a token on a path its Access app does not cover", async () => {
  const token = await sign(pair.privateKey, { ...good(), aud: ["guest"] });
  const env = {
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: "full@h.example/app,guest@h.example/app/outside",
    ASSETS: { fetch: async () => new Response("page") },
  };
  const get = async (path) =>
    (
      await createWorker().fetch(
        new Request(`https://h.example${path}`, {
          headers: { "Cf-Access-Jwt-Assertion": token },
        }),
        env,
      )
    ).status;
  assert.equal(await get("/app/outside/"), 200);
  assert.equal(await get("/app/"), 403);
});
