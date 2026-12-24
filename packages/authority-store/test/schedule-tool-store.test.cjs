const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { after, describe, it } = require("node:test");
const { Client } = require("pg");
const { createHost } = require("@regenic/plugin-host");
const { sqliteAuthorityPlugin, SqliteAuthorityStore } = require("../dist/sqlite");
const { postgresAuthorityPlugin } = require("../dist/postgres");

const roots = [];

after(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function isolatedPostgresUrl(base) {
  const schema = `s${randomUUID().replaceAll("-", "")}`;
  const client = new Client({ connectionString: base });
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
  } finally {
    await client.end();
  }
  const url = new URL(base);
  url.searchParams.set("options", `-csearch_path=${schema}`);
  return {
    connectionString: url.toString(),
    async cleanup() {
      const cleanupClient = new Client({ connectionString: base });
      await cleanupClient.connect();
      try {
        await cleanupClient.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await cleanupClient.end();
      }
    },
  };
}

const drivers = [
  {
    name: "sqlite",
    async setup() {
      const root = await mkdtemp(join(tmpdir(), "regenic-schedule-tool-sqlite-"));
      roots.push(root);
      return {
        kind: "sqlite",
        path: join(root, "authority.db"),
        async teardown() {},
      };
    },
  },
];

if (process.env.TEST_DATABASE_URL?.trim()) {
  drivers.push({
    name: "postgres",
    async setup() {
      const postgres = await isolatedPostgresUrl(process.env.TEST_DATABASE_URL.trim());
      return {
        kind: "postgres",
        connectionString: postgres.connectionString,
        async teardown() {
          await postgres.cleanup();
        },
      };
    },
  });
}

for (const driver of drivers) {
  describe(`${driver.name} schedule tool store`, () => {
    it("persists an operation, proposal, and version across reopen", async () => {
      const env = await driver.setup();
      try {
        const first = await startStore(env);
        const now = "2026-12-24T01:00:00.000Z";
        await first.store.putScheduleToolOperation("local-owner", {
          operation_id: "op-1",
          proposal_id: "prop-1",
          tool: "create_schedule",
          run_id: "run-open",
          digest: "digest-1",
          schedule_id: "flow-1",
          args: { instruction: "Research" },
          receipt: { status: "committed", operation_id: "op-1", tool: "create_schedule" },
          created_at: now,
          updated_at: now,
        });
        await first.store.putScheduleToolProposal("local-owner", {
          proposal_id: "prop-1",
          operation_id: "op-1",
          version: 1,
          tool: "create_schedule",
          run_id: "run-open",
          args: { instruction: "Research" },
          origin: { app_id: "regenic.agent", session_id: "b-origin" },
          status: "open",
          updated_at: now,
        });
        await first.store.putScheduleToolVersion("local-owner", "flow-1", 2, now);
        await first.close();

        const reopened = await startStore(env);
        try {
          const operation = await reopened.store.getScheduleToolOperation("local-owner", "op-1");
          assert.equal(operation.receipt.status, "committed");
          assert.equal(operation.schedule_id, "flow-1");
          const listed = await reopened.store.listScheduleToolOperations("local-owner", "run-open");
          assert.equal(listed.length, 1);
          const proposal = await reopened.store.getScheduleToolProposal("local-owner", "prop-1");
          assert.equal(proposal.status, "open");
          assert.equal(await reopened.store.getScheduleToolVersion("local-owner", "flow-1"), 2);
        } finally {
          await reopened.close();
        }
      } finally {
        await env.teardown();
      }
    });

    it("claims an open proposal exactly once", async () => {
      const env = await driver.setup();
      try {
        const opened = await startStore(env);
        try {
          const now = "2026-12-24T01:00:00.000Z";
          await opened.store.putScheduleToolProposal("local-owner", {
            proposal_id: "prop-claim",
            operation_id: "op-claim",
            version: 3,
            tool: "create_schedule",
            run_id: "run-open",
            args: { instruction: "Research" },
            origin: { app_id: "regenic.agent", session_id: "b-origin" },
            status: "open",
            updated_at: now,
          });
          const [first, second] = await Promise.all([
            opened.store.claimScheduleToolProposal("local-owner", "prop-claim", 3, { decision: "create" }, now),
            opened.store.claimScheduleToolProposal("local-owner", "prop-claim", 3, { decision: "create" }, now),
          ]);
          assert.equal([first, second].filter(Boolean).length, 1);
          assert.equal((first ?? second).status, "accepted");
          const versions = await Promise.all([
            opened.store.claimScheduleToolVersion("local-owner", "flow-claim", 1, now),
            opened.store.claimScheduleToolVersion("local-owner", "flow-claim", 1, now),
          ]);
          assert.equal(versions.filter((version) => version === 2).length, 1);
          assert.equal(versions.filter((version) => version === null).length, 1);
          assert.equal(await opened.store.getScheduleToolVersion("local-owner", "flow-claim"), 2);
          assert.equal(
            await opened.store.claimScheduleToolVersion("local-owner", "missing-flow", 7, now),
            null,
          );
        } finally {
          await opened.close();
        }
      } finally {
        await env.teardown();
      }
    });
  });
}

async function startStore(env) {
  if (env.kind === "sqlite") {
    const store = new SqliteAuthorityStore(env.path);
    return { store, close: async () => store.close() };
  }
  const host = createHost();
  host.use(postgresAuthorityPlugin, { connectionString: env.connectionString });
  await host.start();
  return {
    store: host.get("authority"),
    close: async () => host.dispose(),
  };
}
