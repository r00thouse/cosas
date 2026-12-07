// Minimal S3 client (SPEC.md §8.8 storage backend). SigV4 by hand over fetch:
// the project has no room for the AWS SDK, and photo storage needs only five
// operations (PUT/GET/HEAD/DELETE/ListObjectsV2). Works with AWS and with
// self-hosted S3 (MinIO, Garage, Ceph RGW) through a custom endpoint.
//
// Everything is signed with the payload hash in `x-amz-content-sha256`, so no
// chunked/streaming upload and no `UNSIGNED-PAYLOAD`: photos are at most 8 MB and
// already buffered in memory by the upload path.
import { createHash, createHmac } from "node:crypto";

const SERVICE = "s3";
const ALGORITHM = "AWS4-HMAC-SHA256";
const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

export class S3Error extends Error {
  constructor(status, code, message) {
    super(message || code || `S3 request failed (${status})`);
    this.name = "S3Error";
    this.status = status;
    this.code = code;
  }
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => createHmac("sha256", key).update(data).digest();

/** `2026-12-07T11:17:00.000Z` -> `20261207T111700Z` (the only date format SigV4 takes). */
export function amzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

/** RFC 3986 escaping; `encodeURIComponent` leaves `!'()*` alone, SigV4 does not. */
export function uriEncode(text) {
  return encodeURIComponent(String(text)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Encode an object key path segment by segment so `/` stays a separator. */
export function encodeKey(key) {
  return String(key).split("/").map(uriEncode).join("/");
}

/** Sorted `k=v&k=v` query string, each side RFC 3986 encoded. */
export function canonicalQuery(query = {}) {
  const pairs = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    pairs.push([uriEncode(k), uriEncode(v)]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

/** The SigV4 signing key: HMAC chain over date, region, service, terminator. */
export function signingKey(secret, day, region) {
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), SERVICE), "aws4_request");
}

function xmlDecode(text) {
  return String(text)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {object} opts
 * @param {string} opts.endpoint  absolute URL, e.g. https://s3.example.org
 * @param {string} opts.bucket
 * @param {string} opts.region
 * @param {string} opts.accessKeyId
 * @param {string} opts.secretAccessKey
 * @param {string} [opts.sessionToken]
 * @param {string} [opts.prefix]  object key prefix, already normalized with a trailing /
 * @param {boolean} [opts.forcePathStyle]  true = /bucket/key, false = bucket.host/key
 * @param {number} [opts.timeoutMs]
 * @param {() => Date} [opts.now]
 */
export function createS3Client(opts) {
  const endpoint = new URL(opts.endpoint);
  const basePath = endpoint.pathname.replace(/\/+$/, "");
  const region = opts.region || "us-east-1";
  const bucket = opts.bucket;
  const forcePathStyle = opts.forcePathStyle !== false;
  const timeoutMs = opts.timeoutMs || 30_000;
  const now = opts.now || (() => new Date());

  function urlFor(path) {
    if (forcePathStyle) return new URL(`${endpoint.origin}${basePath}${path}`);
    const host = `${bucket}.${endpoint.host}`;
    return new URL(`${endpoint.protocol}//${host}${basePath}${path}`);
  }

  const objectUrl = (key) => urlFor(`/${forcePathStyle ? `${bucket}/` : ""}${encodeKey(key)}`);
  const bucketUrl = () => urlFor(forcePathStyle ? `/${bucket}` : "/");

  function sign(method, url, query, body, extra = {}) {
    const date = now();
    const stamp = amzDate(date);
    const day = stamp.slice(0, 8);
    const payloadHash = body ? sha256(body) : EMPTY_SHA256;
    const headers = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": stamp };
    if (opts.sessionToken) headers["x-amz-security-token"] = opts.sessionToken;
    for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = v;

    const names = Object.keys(headers).sort();
    const canonicalHeaders = names.map((n) => `${n}:${String(headers[n]).trim().replace(/\s+/g, " ")}\n`).join("");
    const signedHeaders = names.join(";");
    const canonicalRequest = [method, url.pathname, canonicalQuery(query), canonicalHeaders, signedHeaders, payloadHash].join("\n");
    const scope = `${day}/${region}/${SERVICE}/aws4_request`;
    const stringToSign = [ALGORITHM, stamp, scope, sha256(canonicalRequest)].join("\n");
    const signature = hmac(signingKey(opts.secretAccessKey, day, region), stringToSign).toString("hex");
    const authorization = `${ALGORITHM} Credential=${opts.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    return { ...headers, authorization };
  }

  async function errorFor(res) {
    let text = "";
    try {
      text = await res.text();
    } catch {
      /* HEAD and network edge cases have no body */
    }
    const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1] || `HTTP_${res.status}`;
    const message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1] || `S3 request failed (${res.status})`;
    return new S3Error(res.status, code, message);
  }

  /** One signed request, retried on network errors and 5xx (all five ops are safe). */
  async function request(method, url, { query = {}, body, headers = {} } = {}) {
    const signed = sign(method, url, query, body, headers);
    const target = new URL(url.toString());
    const qs = canonicalQuery(query);
    if (qs) target.search = qs;
    let last;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(target, {
          method,
          headers: signed,
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status >= 500 && attempt < 2) {
          last = new S3Error(res.status, `HTTP_${res.status}`, `S3 ${method} failed (${res.status})`);
          await res.arrayBuffer().catch(() => {});
          await sleep(150 * (attempt + 1));
          continue;
        }
        return res;
      } catch (err) {
        last = new S3Error(0, "network_error", `S3 ${method} failed: ${err && err.message ? err.message : err}`);
        if (attempt < 2) await sleep(150 * (attempt + 1));
      }
    }
    throw last;
  }

  async function putObject(key, bytes, contentType) {
    const headers = contentType ? { "content-type": contentType } : {};
    const res = await request("PUT", objectUrl(key), { body: bytes, headers });
    if (!res.ok) throw await errorFor(res);
    await res.arrayBuffer().catch(() => {});
    return { etag: (res.headers.get("etag") || "").replace(/"/g, "") };
  }

  async function getObject(key, { headers } = {}) {
    const res = await request("GET", objectUrl(key), { headers });
    if (res.status === 404) return null;
    if (!res.ok) throw await errorFor(res);
    return {
      bytes: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get("content-type") || "",
      etag: (res.headers.get("etag") || "").replace(/"/g, ""),
    };
  }

  async function headObject(key) {
    const res = await request("HEAD", objectUrl(key));
    if (res.status === 404) return null;
    if (!res.ok) throw await errorFor(res);
    return {
      size: Number(res.headers.get("content-length") || 0),
      etag: (res.headers.get("etag") || "").replace(/"/g, ""),
    };
  }

  async function deleteObject(key) {
    const res = await request("DELETE", objectUrl(key));
    if (res.status === 404) return false;
    if (!res.ok) throw await errorFor(res);
    await res.arrayBuffer().catch(() => {});
    return true;
  }

  /** Every key under `prefix`, following ListObjectsV2 continuation tokens. */
  async function listObjects(prefix = "") {
    const keys = [];
    let token = null;
    do {
      const query = { "list-type": "2", prefix };
      if (token) query["continuation-token"] = token;
      const res = await request("GET", bucketUrl(), { query });
      if (!res.ok) throw await errorFor(res);
      const xml = await res.text();
      for (const m of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) keys.push(xmlDecode(m[1]));
      const next = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
      token = next ? xmlDecode(next[1]) : null;
    } while (token);
    return keys;
  }

  return {
    endpoint: opts.endpoint,
    bucket,
    region,
    prefix: opts.prefix || "",
    forcePathStyle,
    putObject,
    getObject,
    headObject,
    deleteObject,
    listObjects,
  };
}
