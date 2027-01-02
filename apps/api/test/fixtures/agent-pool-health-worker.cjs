const { SqliteAuthorityStore } = require("@regenic/authority-store/sqlite");
const { PersonalAgentPools } = require("../../dist/personal-agent-pools");

// Keep cooldown assertions independent of CI scheduling delays.
Date.now = () => 1700000000000;
if (process.argv[3] === "hold-observation") {
  const schedule = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => schedule(fn, ms === 3000 ? 60000 : ms, ...args);
}
const store = new SqliteAuthorityStore(process.argv[2]);
const entry = { executor_type: "agent-a", kind: "local_connector", agent: true, source: "fixture",
  installation_id: "install-a", fields: [], label: "Agent" };
const registry = { get: () => ({ catalog: () => entry, capabilities: () => ({ start: true }) }) };
const runtime = { requireHost: () => ({ get: key => key === "authority" ? store : registry }), orgId: () => "org" };
const observe = process.argv[3] === "hold-observation" ? async () => {
  process.send({ kind: "observing" });
  return new Promise(() => {});
} : undefined;
const pools = new PersonalAgentPools(runtime, { listCatalog: async () => [entry] }, observe);
let lease, resume;

process.on("message", async message => {
  try {
    if (message === "start") {
      lease = await pools.acquire("test", [entry], {});
      process.send({ kind: "started" });
    } else if (message === "fault") {
      const compare = store.compareAndSetUiPref.bind(store);
      let first = true;
      store.compareAndSetUiPref = async (...args) => {
        if (first) {
          first = false;
          await new Promise(resolve => { resume = resolve; process.send({ kind: "prepared" }); });
        }
        return compare(...args);
      };
      lease.observe({ accepted: false, error: { code: "ETIMEDOUT" } });
      await lease.release();
      process.send({ kind: "written" });
    } else if (message === "resume") {
      resume();
    } else if (message === "inspect") {
      process.send({ kind: "health", member: (await pools.inspect("test")).members[0] });
    } else if (message === "close") {
      store.close();
      process.disconnect();
    }
  } catch (error) {
    process.send({ kind: "error", error: error.stack });
  }
});
process.send({ kind: "ready" });
