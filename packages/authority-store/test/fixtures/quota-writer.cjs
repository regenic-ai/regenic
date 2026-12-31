const { SqliteAuthorityStore } = require("../../dist/sqlite");
const store = new SqliteAuthorityStore(process.argv[2]);
process.once("message", async command => {
  const result = await store.applyQuota(command);
  // Exit without closing the store to exercise recovery of the committed WAL.
  process.send(result, () => process.exit(0));
});
process.send("ready");
