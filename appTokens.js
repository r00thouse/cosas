// Personal access tokens for native apps (SPEC.md §4.2/§8.12).
//
// The Android app is a public OAuth2 client: it cannot keep a secret, so Cosas
// validates the Kanidm access token by introspection. Kanidm's introspection
// endpoint is unauthenticated (possession of the token is the proof), and the
// response carries the client, issuer, subject and granted scopes we need.
import { createHash } from "node:crypto";

const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 1000;

export class IntrospectionError extends Error {
  constructor(message) {
    super(message);
    this.name = "IntrospectionError";
  }
}

function scopeSet(raw) {
  if (Array.isArray(raw)) return new Set(raw.map(String));
  return new Set(String(raw || "").split(/\s+/).filter(Boolean));
}

function audience(value) {
  if (Array.isArray(value)) return value.map(String);
  return value ? [String(value)] : [];
}

export function createAppTokens(cfg, { introspect, log = () => {}, now = () => Date.now(), onLogin = () => {} }) {
  const cache = new Map();

  function remember(key, principal, until) {
    if (cache.size >= CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { principal, until });
  }

  function mapped(scopes) {
    if (scopes.has(cfg.oidcAppAdminScope)) return { role: "admin", scope: "write" };
    if (scopes.has(cfg.oidcAppReadScope)) return { role: "member", scope: "read" };
    return null;
  }

  async function find(raw) {
    const key = createHash("sha256").update(raw).digest("hex");
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.principal;

    let info;
    try {
      info = await introspect(raw);
    } catch (e) {
      throw new IntrospectionError(e && e.message ? e.message : "introspection failed");
    }

    if (!info || info.active !== true) return null;
    if (cfg.oidcAppClientId && String(info.client_id || "") !== cfg.oidcAppClientId) return null;
    if (!audience(info.aud).includes(cfg.oidcAppClientId)) return null;
    if (cfg.oidcAppIssuer && String(info.iss || "") !== cfg.oidcAppIssuer) return null;

    const sub = String(info.sub || "").trim();
    if (!sub) return null;
    const exp = Number(info.exp);
    if (!Number.isFinite(exp) || exp * 1000 <= now()) return null;

    const scopes = scopeSet(info.scope);
    const grant = mapped(scopes);
    if (!grant) return null;

    const username = String(info.username || sub).trim() || sub;
    const principal = {
      kind: "oidc",
      id: sub,
      sub,
      name: username,
      scope: grant.scope,
      role: grant.role,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
    const until = Math.min(now() + CACHE_TTL_MS, exp * 1000);
    remember(key, principal, until);
    try {
      onLogin(principal);
    } catch (e) {
      log("warn", "auth.member_touch_failed", { sub, message: e && e.message ? e.message : String(e) });
    }
    return principal;
  }

  return { find };
}
