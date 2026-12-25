import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  connectCustomKernel,
  customKernelProbeBudget,
  kernelOriginIsLoopback,
} from "../src/main/kernel-connect.ts";
import { PERSONAL_API_KEY_HEADER } from "../src/main/personal-api-key.ts";

const TIMEOUT_MS = 200;

describe("custom kernel apply budget", () => {
  it("keeps loopback short and gives a remote kernel one longer budget", () => {
    assert.equal(customKernelProbeBudget("http://127.0.0.1:4370"), 4_000);
    assert.equal(customKernelProbeBudget("http://localhost:4370"), 4_000);
    assert.equal(customKernelProbeBudget("http://[::1]:4370"), 4_000);
    assert.equal(customKernelProbeBudget("https://kernel.example.com"), 15_000);
  });

  it("treats only loopback kernel origins as able to serve kernel-hosted app pages", () => {
    assert.equal(kernelOriginIsLoopback("http://127.0.0.1:4370"), true);
    assert.equal(kernelOriginIsLoopback("http://localhost:4370"), true);
    assert.equal(kernelOriginIsLoopback("http://[::1]:4370"), true);
    assert.equal(kernelOriginIsLoopback("https://kernel.example.com"), false);
  });
});

describe("custom kernel apply outcomes", () => {
  it("names a slow /health check and does not call it a rejected key", async () => {
    const hits: string[] = [];
    const origin = await serve((request, response) => {
      hits.push(request.url ?? "");
      if (request.url === "/health") return;
      response.statusCode = 500;
      response.end();
    });
    try {
      await assert.rejects(
        () => apply(origin),
        (error: unknown) => {
          const message = messageOf(error);
          assert.match(message, /did not answer \/health within 0\.2 seconds/);
          assert.doesNotMatch(message, /rejected/i);
          return true;
        },
      );
      assert.deepEqual(hits, ["/health", "/health"]);
    } finally {
      await origin.close();
    }
  });

  it("accepts a kernel whose /health answers on the retry", async () => {
    let healthHits = 0;
    const origin = await serve((request, response) => {
      if (request.url === "/health") {
        healthHits += 1;
        if (healthHits === 1) return;
        json(response, personalHealth());
        return;
      }
      json(response, { ok: true });
    });
    try {
      const connected = await apply(origin.url, { pendingKey: "pasted-key" });
      assert.equal(connected.key, "pasted-key");
      assert.equal(healthHits, 2);
    } finally {
      await origin.close();
    }
  });

  it("does not describe an engine timeout as a rejected saved key", async () => {
    const engineKeys: string[] = [];
    const origin = await serve((request, response) => {
      if (request.url === "/health") {
        json(response, personalHealth("env_key"));
        return;
      }
      engineKeys.push(headerKey(request));
    });
    try {
      await assert.rejects(
        () => apply(origin, { savedKey: "saved-key", pendingKey: "pasted-key" }),
        (error: unknown) => {
          const message = messageOf(error);
          assert.match(message, /did not answer \/v1\/me\/engine within 0\.2 seconds/);
          assert.doesNotMatch(message, /rejected/i);
          return true;
        },
      );
      assert.deepEqual(engineKeys, ["saved-key", "saved-key"]);
    } finally {
      await origin.close();
    }
  });

  it("says the saved key was rejected only after a 401", async () => {
    let engineHits = 0;
    const origin = await serve((request, response) => {
      if (request.url === "/health") {
        json(response, personalHealth("env_key", "shared-secret"));
        return;
      }
      engineHits += 1;
      response.statusCode = 401;
      response.end();
    });
    try {
      await assert.rejects(
        () => apply(origin, { savedKey: "saved-key" }),
        /Saved Personal API key was rejected/,
      );
      assert.equal(engineHits, 1);
    } finally {
      await origin.close();
    }
  });

  it("says the kernel could not be reached when the engine returns 500", async () => {
    const origin = await serve((request, response) => {
      if (request.url === "/health") {
        json(response, personalHealth("env_key"));
        return;
      }
      response.statusCode = 500;
      response.end();
    });
    try {
      await assert.rejects(
        () => apply(origin, { savedKey: "saved-key" }),
        (error: unknown) => {
          const message = messageOf(error);
          assert.match(message, /Could not reach this kernel/);
          assert.doesNotMatch(message, /rejected/i);
          return true;
        },
      );
    } finally {
      await origin.close();
    }
  });

  it("asks for a key when health already says one is required and none was tried", async () => {
    let engineHits = 0;
    const origin = await serve((request, response) => {
      engineHits += 1;
      json(response, personalHealth("env_key", "shared-secret"));
    });
    try {
      await assert.rejects(
        () => apply(origin),
        /requires a shared Personal API key/,
      );
      assert.equal(engineHits, 1);
    } finally {
      await origin.close();
    }
  });
});

type Origin = {
  url: string;
  close: () => Promise<void>;
};

async function apply(
  origin: Origin | string,
  options: { savedKey?: string; pendingKey?: string } = {},
) {
  const url = typeof origin === "string" ? origin : origin.url;
  const dir = mkdtempSync(join(tmpdir(), "regenic-kernel-connect-"));
  const settingsFile = join(dir, "settings.json");
  writeFileSync(
    settingsFile,
    JSON.stringify({
      mode: "custom",
      origin: url,
      locale: "en",
      ...(options.savedKey
        ? { personalApiKeys: { [url]: options.savedKey } }
        : {}),
    }),
  );
  try {
    return await connectCustomKernel(url, {
      settingsFile,
      pendingKey: options.pendingKey,
      timeoutMs: TIMEOUT_MS,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function personalHealth(
  reason: "env_key" | "paired" = "env_key",
  auth: "none" | "shared-secret" = "none",
) {
  return {
    mode: "personal",
    connect: { auth, pairing: { open: false, reason } },
  };
}

function json(response: ServerResponse, body: unknown): void {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

function headerKey(request: IncomingMessage): string {
  const value = request.headers[PERSONAL_API_KEY_HEADER];
  return typeof value === "string" ? value : "";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function serve(
  handle: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<Origin> {
  const server = createServer(handle);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
