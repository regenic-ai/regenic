import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";

const configPath = process.argv[2];
const readyPath = process.argv[3];
if (!configPath || !readyPath) {
  throw new Error("Usage: node scripts/testing/frozen-registry.mjs <config.json> <ready-file>");
}

const config = JSON.parse(readFileSync(configPath, "utf8"));
const packages = new Map();
for (const item of config.packages ?? []) {
  const tarball = readFileSync(item.tarball);
  packages.set(item.name, {
    name: item.name,
    version: item.version,
    manifest: item.manifest,
    tarball,
    filename: item.filename,
    shasum: createHash("sha1").update(tarball).digest("hex"),
    integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
  });
}

function packageNameFromPath(pathname) {
  const decoded = decodeURIComponent(pathname).replace(/\/+$/, "");
  const tarball = /^\/(@[^/]+\/[^/]+)\/-\/([^/]+)$/.exec(decoded);
  if (tarball) return { name: tarball[1], tarball: tarball[2] };
  const metadata = /^\/(@[^/]+\/[^/]+)$/.exec(decoded);
  if (metadata) return { name: metadata[1] };
  return undefined;
}

function packument(entry, origin) {
  const versionManifest = {
    ...entry.manifest,
    name: entry.name,
    version: entry.version,
    dist: {
      tarball: `${origin}/${entry.name}/-/${entry.filename}`,
      shasum: entry.shasum,
      integrity: entry.integrity,
    },
  };
  return {
    name: entry.name,
    "dist-tags": { latest: entry.version },
    versions: { [entry.version]: versionManifest },
  };
}

function proxy(req, res) {
  const headers = { ...req.headers, host: "registry.npmjs.org" };
  delete headers.connection;
  delete headers["keep-alive"];
  delete headers["proxy-connection"];
  delete headers["transfer-encoding"];
  const upstream = httpsRequest({
    protocol: "https:",
    hostname: "registry.npmjs.org",
    path: req.url,
    method: req.method,
    headers,
  }, (incoming) => {
    res.writeHead(incoming.statusCode ?? 502, incoming.headers);
    incoming.pipe(res);
  });
  upstream.on("error", (error) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end(String(error));
  });
  req.pipe(upstream);
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const parsed = packageNameFromPath(url.pathname);
  const entry = parsed ? packages.get(parsed.name) : undefined;
  if (entry && req.method === "GET" && parsed.tarball) {
    if (parsed.tarball !== entry.filename) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("frozen tarball not found");
      return;
    }
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": entry.tarball.length,
    });
    res.end(entry.tarball);
    return;
  }
  if (entry && (req.method === "GET" || req.method === "HEAD")) {
    const body = Buffer.from(`${JSON.stringify(packument(entry, `http://127.0.0.1:${server.address().port}`))}\n`);
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": body.length,
    });
    res.end(req.method === "HEAD" ? undefined : body);
    return;
  }
  proxy(req, res);
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  writeFileSync(readyPath, `http://127.0.0.1:${address.port}\n`);
});
