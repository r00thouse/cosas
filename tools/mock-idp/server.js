// Mock Kanidm IdP — DEV/TEST ONLY. Never deploy this (SPEC.md §11).
// Mimics the parts of Kanidm's OIDC endpoints the app uses: per-client discovery,
// an auto-submitting authorization endpoint (no login form), an HTTP-Basic token
// endpoint that enforces PKCE S256, and an ES256 JWKS. Zero dependencies.
import { createServer } from "node:http";
import { createECDH, createHash, createPrivateKey, createPublicKey, randomBytes, sign } from "node:crypto";

const PORT = Number(process.env.PORT || 9010);
const CLIENT_ID = process.env.MOCK_CLIENT_ID || "cosas";
const CLIENT_SECRET = process.env.MOCK_CLIENT_SECRET || "dev-client-secret";
const APP_CLIENT_ID = process.env.MOCK_APP_CLIENT_ID || "r00thouse";
const APP_REDIRECT_URI = process.env.MOCK_APP_REDIRECT_URI || "r00thouse://oidc/callback";
const MOCK_PUBLIC_URL = (process.env.MOCK_PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const MODE = process.env.MOCK_MODE || "ok";
// What the app container uses server-to-server; defaults to the public URL for local runs.
const INTERNAL_URL = (process.env.MOCK_INTERNAL_URL || MOCK_PUBLIC_URL).replace(/\/+$/, "");
const PUBLIC_URL = MOCK_PUBLIC_URL;
// Kanidm puts the client id into the issuer path; the app compares `iss` to this.
const issuerFor = (clientId) => `${MOCK_PUBLIC_URL}/oauth2/openid/${clientId}`;
const ISSUER = issuerFor(CLIENT_ID);
const CLIENTS = new Map([
  [CLIENT_ID, { id: CLIENT_ID, secret: CLIENT_SECRET, public: false, issuer: ISSUER, scopes: ["openid", "profile", "groups_name"] }],
  [APP_CLIENT_ID, { id: APP_CLIENT_ID, secret: null, public: true, issuer: issuerFor(APP_CLIENT_ID), scopes: ["openid", "profile", "cosas_read"] }],
]);
// `?as=member` at the authorization step issues a token without the admin role, so
// the read-only path (SPEC.md §4.1) can be tried by hand.
const USERS = {
  admin: { sub: "mock-user-uuid-00001", name: "mockadmin", role: "admin" },
  member: { sub: "mock-user-uuid-00002", name: "mockmember", role: "member" },
};
const userFor = (q) => USERS[q.get("as") === "member" ? "member" : "admin"];
// The group a real deployment would put its admins in (set OIDC_ADMIN_GROUP to this to
// exercise the split locally).
const ADMIN_GROUP = process.env.MOCK_ADMIN_GROUP || "cosas_admin";

// Stable key: the app caches the JWKS for an hour (oidc.js), so a fresh key per restart
// would make every id_token fail signature checks until that cache expired. A fixed dev
// seed keeps the JWKS identical across restarts; production uses Kanidm's real keys.
const SEED = process.env.MOCK_KEY_SEED || "hacklab-cosas mock idp dev key";
const seed = createHash("sha256").update(SEED).digest();
const ecJwk = (() => {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(seed.slice(0, 32));
  const pub = ecdh.getPublicKey(); // 0x04 || X || Y
  return { kty: "EC", crv: "P-256", d: seed.slice(0, 32).toString("base64url"), x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33, 65).toString("base64url") };
})();
const privateKey = createPrivateKey({ key: ecJwk, format: "jwk" });
const publicKey = createPublicKey({ key: ecJwk, format: "jwk" });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "mock-1", alg: "ES256", use: "sig" };

/** code -> { challenge, redirect_uri, created, user } — in memory, single use, 60 s TTL */
const codes = new Map();
/** access_token -> { user, scopes, client, iat, exp }, so /userinfo and introspection work. */
const accessTokens = new Map();
/** refresh_token -> { user, scopes, client } */
const refreshTokens = new Map();

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};
const text = (res, status, type, body) => {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
};

function jwt(claims) {
  const header = b64url(JSON.stringify({ alg: "ES256", typ: "JWT", kid: jwk.kid }));
  const payload = b64url(JSON.stringify(claims));
  const input = `${header}.${payload}`;
  const sig = sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `${input}.${b64url(sig)}`;
}

function discovery(client) {
  // Kanidm publishes one issuer per client; the app verifies `iss` against it.
  //
  // Two base URLs on purpose (dev only): the browser reaches us at :9010 through the
  // published port, while the app container reaches us as mock-idp:9010. Endpoints the
  // browser calls use MOCK_PUBLIC_URL; endpoints the app calls use MOCK_INTERNAL_URL.
  const base = PUBLIC_URL;
  const internal = INTERNAL_URL;
  return {
    issuer: client.issuer,
    authorization_endpoint: `${base}/oauth2/openid/${client.id}/ui/oauth2`,
    token_endpoint: `${internal}/oauth2/token`,
    userinfo_endpoint: `${internal}/oauth2/openid/${client.id}/userinfo`,
    jwks_uri: `${internal}/oauth2/openid/${client.id}/public_key.jwk`,
    introspection_endpoint: `${internal}/oauth2/token/introspect`,
    revocation_endpoint: `${internal}/oauth2/token/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: client.public ? ["none"] : ["client_secret_basic", "client_secret_post"],
    introspection_endpoint_auth_methods_supported: ["none"],
    id_token_signing_alg_values_supported: ["ES256"],
    scopes_supported: client.scopes,
  };
}

/** Kanidm adds supplemental scopes by group; the mock does the same for the app client. */
function grantedScopes(client, user, requested) {
  const scopes = requested.filter((scope) => client.scopes.includes(scope) || scope === "openid" || scope === "profile");
  if (client.id === APP_CLIENT_ID && user.role === "admin" && !scopes.includes("cosas_admin")) {
    scopes.push("cosas_admin");
  }
  return scopes;
}

function authorize(res, q) {
  const mode = q.get("as");
  const user = userFor(q);
  const client = CLIENTS.get(q.get("client_id") || "");
  const state = q.get("state") || "";
  const redirect = q.get("redirect_uri") || "";
  if (!client) return text(res, 400, "text/plain", "mock idp: unknown client_id");
  if (client.public ? redirect !== APP_REDIRECT_URI : !/^https?:\/\//.test(redirect)) {
    return text(res, 400, "text/plain", "mock idp: redirect_uri required");
  }

  if (mode === "error") return text(res, 400, "text/html; charset=utf-8", "<p>mock idp: simulated error</p>");
  if (mode === "denied") {
    res.writeHead(302, {
      location: `${redirect}?error=access_denied&error_description=user+denied&state=${encodeURIComponent(state)}`,
    });
    return res.end();
  }
  if (q.get("response_type") !== "code") return text(res, 400, "text/plain", "mock idp: response_type must be code");
  if (!q.get("code_challenge")) return text(res, 400, "text/plain", "mock idp: PKCE code_challenge required");
  if (q.get("code_challenge_method") !== "S256") return text(res, 400, "text/plain", "mock idp: PKCE method must be S256");

  const code = randomBytes(24).toString("base64url");
  const requested = (q.get("scope") || "").split(/\s+/).filter(Boolean);
  codes.set(code, {
    challenge: q.get("code_challenge"),
    redirect_uri: redirect,
    created: Date.now(),
    user,
    client,
    scopes: grantedScopes(client, user, requested),
  });
  const loc = `${redirect}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
  // Stands in for Kanidm's login + consent page, which a human completes with their
  // Kanidm password in a real deployment: no dialog, straight back to the app, so
  // `curl -L` (and ./dev.sh test) can complete the whole login without JavaScript.
  res.writeHead(302, { location: loc, "cache-control": "no-store" });
  res.end();
}

function issueTokens(res, client, user, scopes) {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + 300;
  const accessToken = randomBytes(24).toString("base64url");
  const refreshToken = randomBytes(24).toString("base64url");
  accessTokens.set(accessToken, { user, scopes, client, iat: now, exp });
  refreshTokens.set(refreshToken, { user, scopes, client });
  json(res, 200, {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: "Bearer",
    expires_in: 300,
    scope: scopes.join(" "),
    // Protocol claims only: profile and group claims live in /userinfo, which is where
    // Kanidm may put them (the app merges both, SPEC.md §5.3).
    id_token: jwt({ iss: client.issuer, sub: user.sub, aud: client.id, iat: now, exp }),
  });
}

async function tokenBody(req, res, body) {
  const form = new URLSearchParams(body);
  const auth = req.headers.authorization || "";
  let id = form.get("client_id") || "";
  let secret = form.get("client_secret") || "";
  if (auth.startsWith("Basic ")) {
    const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep < 0) return json(res, 401, { error: "invalid_client" });
    id = decodeURIComponent(decoded.slice(0, sep));
    secret = decodeURIComponent(decoded.slice(sep + 1));
  }
  const client = CLIENTS.get(id);
  if (!client) return json(res, 401, { error: "invalid_client" });
  if (!client.public) {
    if (MODE === "wrong-secret" || secret !== client.secret) {
      return json(res, 401, { error: "invalid_client" });
    }
  }

  const grant = form.get("grant_type");
  if (grant === "refresh_token") {
    const refresh = form.get("refresh_token") || "";
    const tx = refreshTokens.get(refresh);
    refreshTokens.delete(refresh);
    if (!tx || tx.client.id !== client.id) {
      return json(res, 400, { error: "invalid_grant", error_description: "unknown refresh token" });
    }
    return issueTokens(res, client, tx.user, tx.scopes);
  }
  if (grant !== "authorization_code") return json(res, 400, { error: "unsupported_grant_type" });

  const code = form.get("code") || "";
  const tx = codes.get(code);
  codes.delete(code); // single use
  if (!tx || tx.client.id !== client.id) {
    return json(res, 400, { error: "invalid_grant", error_description: "unknown code" });
  }
  if (Date.now() - tx.created > 60_000) return json(res, 400, { error: "invalid_grant", error_description: "expired" });
  if ((form.get("redirect_uri") || "") !== tx.redirect_uri) {
    return json(res, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch" });
  }
  const challenge = b64url(createHash("sha256").update(form.get("code_verifier") || "").digest());
  if (challenge !== tx.challenge) {
    return json(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
  }

  issueTokens(res, client, tx.user, tx.scopes || []);
}

createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const p = url.pathname;

  if (req.method === "GET" && p === "/healthz") return text(res, 200, "text/plain", "ok");
  let m = p.match(/^\/oauth2\/openid\/([^/]+)\/(.+)$/);
  if (req.method === "GET" && m && CLIENTS.has(m[1])) {
    const client = CLIENTS.get(m[1]);
    const rest = m[2];
    if (rest === ".well-known/openid-configuration") return json(res, 200, discovery(client));
    if (rest === "public_key.jwk") return json(res, 200, { keys: [jwk] });
    if (rest === "ui/oauth2") return authorize(res, url.searchParams);
    if (rest === "userinfo") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      const entry = accessTokens.get(token);
      if (!entry) return json(res, 401, { error: "invalid_token" });
      const { user, scopes } = entry;
      // Kanidm only adds the group claim when the client *requested* a group scope, so the
      // mock does the same: forgetting OIDC_SCOPES=...groups_name fails here, not in prod.
      const wantsGroups = scopes.some((s) => s === "groups" || s === "groups_name" || s === "groups_spn");
      return json(res, 200, {
        sub: user.sub,
        preferred_username: user.name,
        name: user.name,
        scopes: scopes.join(" "),
        ...(wantsGroups ? { groups: [user.role === "admin" ? ADMIN_GROUP : "inventory_users"] } : {}),
        ...(user.role === "admin" ? {} : { roles: ["member"] }),
      });
    }
  }
  if (req.method === "POST" && p === "/oauth2/token") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => tokenBody(req, res, body));
    return;
  }
  if (req.method === "POST" && p === "/oauth2/token/introspect") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const token = new URLSearchParams(body).get("token") || "";
      const entry = accessTokens.get(token);
      if (!entry) return json(res, 200, { active: false });
      const { user, scopes, client, iat, exp } = entry;
      const username = user.name;
      return json(res, 200, {
        active: true,
        scope: scopes.join(" "),
        client_id: client.id,
        username,
        token_type: "Bearer",
        iat,
        exp,
        nbf: iat,
        sub: user.sub,
        aud: client.id,
        iss: client.issuer,
        jti: randomBytes(8).toString("base64url"),
      });
    });
    return;
  }
  if (req.method === "POST" && p === "/oauth2/token/revoke") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const token = new URLSearchParams(body).get("token") || "";
      refreshTokens.delete(token);
      json(res, 200, {});
    });
    return;
  }
  json(res, 404, { error: "not_found", path: p });
}).listen(PORT, "0.0.0.0", () => {
  console.log(`mock idp listening on :${PORT} issuer=${ISSUER} mode=${MODE}`);
});
