import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import {
  probeKernelDatabase,
  probeKernelMode,
} from "../src/main/kernel-probe.ts";
import { waitForPersonalKernel } from "../src/shared/kernel-ready.ts";

describe("kernel ready wait", () => {
  it("returns when /health reports personal mode", async () => {
    const probes: number[] = [];
    await waitForPersonalKernel({
      origin: "http://127.0.0.1:4370",
      probe: async () => {
        probes.push(1);
        return "personal";
      },
    });
    assert.deepEqual(probes, [1]);
  });

  it("fails immediately if the sidecar already exited", async () => {
    await assert.rejects(
      () =>
        waitForPersonalKernel({
          origin: "http://127.0.0.1:4370",
          isAlive: () => false,
          probe: async () => "none",
        }),
      /exited before it became ready/,
    );
  });

  it("does not wait for a first pull; other and none are not ready", async () => {
    let now = 0;
    let probes = 0;
    await assert.rejects(
      () =>
        waitForPersonalKernel({
          origin: "http://127.0.0.1:4370",
          timeoutMs: 30,
          intervalMs: 10,
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
          probe: async () => {
            probes += 1;
            return probes === 1 ? "none" : "other";
          },
        }),
      /last probe: other/,
    );
    assert.ok(probes >= 2);
  });

  it("M1-6.23 桌面端等待一个持续 booting、阶段有进展的内核超过 30 秒", async () => {
    let now = 0;
    const seen: string[] = [];
    await waitForPersonalKernel({
      origin: "http://127.0.0.1:4370",
      intervalMs: 1_000,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      onBooting: (progress) => seen.push(progress),
      probe: async () =>
        now < 45_000 ? { booting: `migrating|@acme/demo|${Math.floor(now / 10_000)}` } : "personal",
    });
    assert.ok(now >= 45_000);
    assert.equal(seen.length, 5);
  });

  it("M1-6.38 /health 不响应 45 秒", async () => {
    let now = 0;
    await waitForPersonalKernel({
      origin: "http://127.0.0.1:4370",
      intervalMs: 1_000,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      probe: async () => (now < 45_000 ? "none" : "personal"),
    });
    assert.ok(now >= 45_000);
  });

  it("M1-6.39 /health 不响应超过 60 秒", async () => {
    let now = 0;
    let probes = 0;
    await assert.rejects(
      () =>
        waitForPersonalKernel({
          origin: "http://127.0.0.1:4370",
          intervalMs: 1_000,
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
          probe: async () => {
            probes += 1;
            return probes <= 3 ? { booting: "migrating|@acme/demo|1" } : "none";
          },
        }),
      /did not become ready \(last probe: none\)/,
    );
    assert.ok(now >= 62_000 && now < 64_000);
  });

  it("reads database_path from a personal engine", async () => {
    const server = createServer((request, response) => {
      if (request.url?.startsWith("/v1/me/engine")) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ database_path: "/data/regenic.db" }));
        return;
      }
      response.statusCode = 404;
      response.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    try {
      assert.equal(
        await probeKernelDatabase(`http://127.0.0.1:${address.port}`),
        "/data/regenic.db",
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("probes /health over Node http instead of Chromium fetch", async () => {
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ mode: "personal" }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    try {
      assert.equal(
        await probeKernelMode(`http://127.0.0.1:${address.port}`),
        "personal",
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
