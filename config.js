// All settings come from the environment (SPEC.md §10.1). No dotenv dependency:
// the containers get their values from Compose; local runs get them from the shell.
import { dirname, join, resolve } from "node:path";

// Optional S3 photo storage (§8.8). Presence of S3_BUCKET switches the backend;
// PHOTO_DIR is then only used by the migration tool and as the disk fallback.
function loadS3(env) {
  const bucket = (env.S3_BUCKET || "").trim();
  const publicUrl = (env.S3_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  if (!bucket) {
    if (publicUrl) throw new Error("S3_PUBLIC_URL is set but S3_BUCKET is not");
    return null;
  }
  const endpoint = (env.S3_ENDPOINT || "").trim().replace(/\/+$/, "");
  const accessKeyId = (env.S3_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (env.S3_SECRET_ACCESS_KEY || "").trim();
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("S3_BUCKET is set but S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY are missing");
  }
  if (endpoint) {
    let url;
    try {
      url = new URL(endpoint);
    } catch {
      throw new Error("S3_ENDPOINT must be an absolute http(s) URL");
    }
    if (!/^https?:$/.test(url.protocol)) throw new Error("S3_ENDPOINT must be an absolute http(s) URL");
  }
  if (publicUrl) {
    let url;
    try {
      url = new URL(publicUrl);
    } catch {
      throw new Error("S3_PUBLIC_URL must be an absolute http(s) URL");
    }
    if (!/^https?:$/.test(url.protocol)) throw new Error("S3_PUBLIC_URL must be an absolute http(s) URL");
  }
  const region = (env.S3_REGION || "us-east-1").trim() || "us-east-1";
  let prefix = (env.S3_PREFIX || "photos/").trim().replace(/^\/+/, "");
  if (prefix && !prefix.endsWith("/")) prefix += "/";
  // Self-hosted S3 (MinIO, Garage, Ceph) is path-style; AWS is virtual-hosted.
  const pathDefault = endpoint ? "1" : "0";
  const forcePathStyle = (env.S3_FORCE_PATH_STYLE === undefined ? pathDefault : env.S3_FORCE_PATH_STYLE) === "1";
  return {
    endpoint: endpoint || `https://s3.${region}.amazonaws.com`,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    sessionToken: (env.S3_SESSION_TOKEN || "").trim(),
    prefix,
    forcePathStyle,
    // Optional base URL that serves the bucket publicly (Garage's web endpoint,
    // or any bucket website/CDN). Empty means the app keeps streaming /photo.
    publicUrl,
  };
}

export function loadConfig(env = process.env) {
  const num = (key, dflt) => {
    const v = env[key] === undefined || env[key] === "" ? dflt : Number(env[key]);
    if (!Number.isInteger(v) || v < 0) throw new Error(`${key} must be a non-negative integer`);
    return v;
  };
  if (env.CODE_SECRET && Buffer.byteLength(env.CODE_SECRET) < 32) throw new Error("CODE_SECRET must be at least 32 bytes");
  if (env.SESSION_SECRET && Buffer.byteLength(env.SESSION_SECRET) < 32) {
    throw new Error("SESSION_SECRET must be at least 32 bytes");
  }
  return {
    port: num("PORT", 8080),
    publicOrigin: (env.PUBLIC_ORIGIN || "http://localhost:8080").replace(/\/+$/, ""),
    // Paths are absolute so logs and errors never leave the working directory implicit:
    // a relative PHOTO_DIR=./photos means /app/photos in the container, not /photos,
    // which silently writes image files outside the bind mount and loses them on the
    // next recreate. Boot logs both resolved paths (server.js, "storage").
    dbPath: resolve(env.DB_PATH || "data/cosas.db"),
    // Item photos live next to the database by default (§8.8); PHOTO_DIR overrides.
    photoDir: resolve(env.PHOTO_DIR || join(dirname(env.DB_PATH || "data/cosas.db"), "photos")),
    // Set only when S3_BUCKET is present; storage.js picks the backend from this.
    s3: loadS3(env),
    sessionSecret: env.SESSION_SECRET || "dev-session-secret-that-is-long-enough-000000",
    codeSecret: env.CODE_SECRET || "dev-code-secret-that-is-long-enough-0000000",
    oidcDiscoveryUrl:
      env.OIDC_DISCOVERY_URL || "http://localhost:9010/oauth2/openid/cosas/.well-known/openid-configuration",
    oidcClientId: env.OIDC_CLIENT_ID || "cosas",
    oidcClientSecret: env.OIDC_CLIENT_SECRET || "dev-client-secret",
    // `groups_name` must be requested or Kanidm never adds the `groups` claim, even when
    // the client's scope map allows it — that silently demoted real deployments (§4.2).
    oidcScopes: env.OIDC_SCOPES || "openid profile groups_name",
    // Optional (§4.1): the Kanidm group whose members may write. Unset means "anyone the
    // IdP lets in", the v1 default — set it to split admins from readers.
    oidcAdminGroup: (env.OIDC_ADMIN_GROUP || "").trim(),
    trustProxy: env.TRUST_PROXY === "1",
    logLevel: env.LOG_LEVEL || "info",
    skipDiscoveryCheck: env.SKIP_DISCOVERY_CHECK === "1",
    // Optional (§8.12): browser origins allowed to call the JSON API. Empty means no
    // CORS at all, which is right for server-to-server integrations; `*` allows any.
    apiCorsOrigins: (env.API_CORS_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    // Optional override; discovered at boot otherwise (§4.3 uses discovery's value).
    oidcIssuer: env.OIDC_ISSUER || "",
    // Personal-access OAuth2 client used by the Android app (§4.2). It is a
    // public client: no secret, PKCE, and tokens are validated by introspection.
    oidcAppClientId: env.OIDC_APP_CLIENT_ID || "r00thouse",
    oidcAppIssuer: (env.OIDC_APP_ISSUER || "").trim(),
    oidcAppReadScope: env.OIDC_APP_READ_SCOPE || "cosas_read",
    oidcAppAdminScope: env.OIDC_APP_ADMIN_SCOPE || "cosas_admin",
    oidcAppIntrospectionUrl: (env.OIDC_APP_INTROSPECTION_URL || "").trim(),
  };
}
