// Personal app tokens (§4.2/§8.12): a Kanidm access token is accepted only when
// introspection says it is active, belongs to our app client and carries a
// Cosas scope. There is deliberately no default-admin path here.
import assert from "node:assert/strict";
import test from "node:test";
import { createAppTokens, IntrospectionError } from "../../appTokens.js";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const cfg = {
  oidcAppClientId: "r00thouse",
  oidcAppIssuer: "https://idm.example.com/oauth2/openid/r00thouse",
  oidcAppReadScope: "cosas_read",
  oidcAppAdminScope: "cosas_admin",
};

function response(overrides = {}) {
  return {
    active: true,
    scope: "openid profile cosas_read",
    client_id: "r00thouse",
    username: "alice@idm.example.com",
    token_type: "Bearer",
    iat: Math.floor(NOW / 1000) - 30,
    exp: Math.floor(NOW / 1000) + 300,
    nbf: Math.floor(NOW / 1000) - 30,
    sub: "11111111-1111-4111-8111-111111111111",
    aud: "r00thouse",
    iss: cfg.oidcAppIssuer,
    jti: "session-1",
    ...overrides,
  };
}

function harness(info = response()) {
  let calls = 0;
  const logins = [];
  const tokens = createAppTokens(cfg, {
    introspect: async () => {
      calls += 1;
      if (info instanceof Error) throw info;
      return info;
    },
    now: () => NOW,
    log: () => {},
    onLogin: (p) => logins.push(p.sub),
  });
  return { tokens, logins, calls: () => calls };
}

test("a read scope maps to a member who may not write or lend", async () => {
  const { tokens } = harness();
  const p = await tokens.find("opaque-token");
  assert.deepEqual(
    { kind: p.kind, id: p.id, sub: p.sub, name: p.name, scope: p.scope, role: p.role },
    { kind: "oidc", id: "11111111-1111-4111-8111-111111111111", sub: "11111111-1111-4111-8111-111111111111", name: "alice@idm.example.com", scope: "read", role: "member" },
  );
  assert.equal(p.expiresAt, new Date((Math.floor(NOW / 1000) + 300) * 1000).toISOString());
});

test("the admin scope maps to write and wins when both are present", async () => {
  const { tokens } = harness(response({ scope: "openid profile cosas_read cosas_admin" }));
  const p = await tokens.find("opaque-token");
  assert.equal(p.role, "admin");
  assert.equal(p.scope, "write");
});

test("inactive, wrong client, wrong audience, wrong issuer and expiry are refused", async () => {
  for (const info of [
    response({ active: false }),
    response({ client_id: "someone-else" }),
    response({ aud: ["someone-else"] }),
    response({ iss: "https://idm.example.com/oauth2/openid/cosas" }),
    response({ exp: Math.floor(NOW / 1000) - 1 }),
  ]) {
    const { tokens } = harness(info);
    assert.equal(await tokens.find("opaque-token"), null);
  }
});

test("a token with no Cosas scope is refused, never defaulted to admin", async () => {
  const { tokens } = harness(response({ scope: "openid profile" }));
  assert.equal(await tokens.find("opaque-token"), null);
});

test("a valid token is cached for a minute and reports the member once", async () => {
  const h = harness();
  const first = await h.tokens.find("opaque-token");
  const second = await h.tokens.find("opaque-token");
  assert.equal(first, second);
  assert.equal(h.calls(), 1);
  assert.deepEqual(h.logins, ["11111111-1111-4111-8111-111111111111"]);
});

test("introspection failure is an error, not a silent anonymous request", async () => {
  const h = harness(new Error("connect ECONNREFUSED"));
  await assert.rejects(() => h.tokens.find("opaque-token"), IntrospectionError);
});
