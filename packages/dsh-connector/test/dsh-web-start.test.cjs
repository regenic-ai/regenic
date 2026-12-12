const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { describe, it } = require("node:test");
const { dshWebStartCommand, DSH_WEB_START_COMMAND } = require("../dist/probe");

function listen(respond) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      respond(res);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function fakeDsh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-start-"));
  const marker = path.join(dir, "called");
  const quoted = `'${marker.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(
    path.join(dir, "dsh"),
    `#!/bin/sh\nprintf '%s\\n' "$*" > ${quoted}\n`,
    { mode: 0o755 },
  );
  return {
    bin: dir,
    called: () => fs.existsSync(marker) ? fs.readFileSync(marker, "utf8").trim() : "",
  };
}

function runStart(port, bin, timeoutSeconds = 1) {
  const script = `set -e\n${dshWebStartCommand(port, timeoutSeconds)}\n`;
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", script], {
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        http_proxy: "http://127.0.0.1:9",
        HTTP_PROXY: "http://127.0.0.1:9",
        ALL_PROXY: "http://127.0.0.1:9",
        all_proxy: "http://127.0.0.1:9",
        NO_PROXY: "",
        no_proxy: "",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("dsh web start command", () => {
  it("is one shell line and treats 200 or 401 as dsh", () => {
    assert.equal(DSH_WEB_START_COMMAND.includes("\n"), false);
    assert.match(DSH_WEB_START_COMMAND, /--noproxy '\*'/);
    assert.match(DSH_WEB_START_COMMAND, /dsh web --port 3080/);
    assert.match(DSH_WEB_START_COMMAND, /"\$code" = 200/);
    assert.match(DSH_WEB_START_COMMAND, /"\$code" = 401/);
  });

  it("leaves a DSH session API running, including while it asks for a token", async () => {
    for (const status of [200, 401]) {
      const server = await listen((res) => {
        res.writeHead(status);
        res.end("ok");
      });
      const dsh = fakeDsh();
      try {
        const result = await runStart(server.port, dsh.bin);
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, new RegExp(`dsh web is already running on 127\\.0\\.0\\.1:${server.port}`));
        assert.equal(dsh.called(), "");
        assert.equal(server.requests[0].method, "POST");
        assert.equal(server.requests[0].url, "/api/session/list");
        assert.match(server.requests[0].body, /"method":"session\/list"/);
      } finally {
        await server.close();
      }
    }
  });

  it("starts dsh web when the port refuses a connection", async () => {
    const server = await listen((res) => {
      res.writeHead(200);
      res.end();
    });
    const port = server.port;
    await server.close();
    const dsh = fakeDsh();
    const result = await runStart(port, dsh.bin);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(dsh.called(), `web --port ${port}`);
  });

  it("stops when another program owns the port", async () => {
    const server = await listen((res) => {
      res.writeHead(404);
      res.end("nope");
    });
    const dsh = fakeDsh();
    try {
      const result = await runStart(server.port, dsh.bin);
      assert.equal(result.code, 1);
      assert.match(result.stderr, new RegExp(`127\\.0\\.0\\.1:${server.port} is in use \\(HTTP 404\\)`));
      assert.equal(dsh.called(), "");
    } finally {
      await server.close();
    }
  });

  it("does not start dsh web when the probe times out", async () => {
    const server = await listen(() => {});
    const dsh = fakeDsh();
    try {
      const result = await runStart(server.port, dsh.bin, 1);
      assert.equal(result.code, 1);
      assert.match(result.stderr, new RegExp(`Could not reach 127\\.0\\.0\\.1:${server.port}`));
      assert.equal(dsh.called(), "");
    } finally {
      await server.close();
    }
  });
});
