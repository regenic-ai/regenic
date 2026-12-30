import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { kernelAppWatchAction, kernelAppsPending } from "../src/main/kernel-app-watch.ts";

describe("kernel app watch", () => {
  it("retries a failed read and stops only when the kernel no longer hosts apps", () => {
    assert.equal(kernelAppWatchAction(null), "retry");
    assert.equal(kernelAppWatchAction({ host: "none" }), "stop");
    assert.equal(kernelAppWatchAction({ host: "kernel", settled: true, apps: [] }), "update");
  });

  it("keeps watching while the host is unsettled or an app is still starting", () => {
    assert.equal(kernelAppsPending({ settled: false, apps: [] }), true);
    assert.equal(kernelAppsPending({ settled: true, apps: [{ status: "starting" }] }), true);
    assert.equal(kernelAppsPending({ settled: true, apps: [{ status: "ready" }, { status: "unavailable" }] }), false);
  });
});
