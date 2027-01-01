const { createHost } = require("@regenic/plugin-host");
const { sqliteAuthorityPlugin } = require("../dist/sqlite");
const { postgresAuthorityPlugin } = require("../dist/postgres");
let host;
process.on("message", async message => {
  try {
    if (message.kind === "open") {
      host = await createHost();
      const handle = await host.plugin(message.driver === "sqlite" ? sqliteAuthorityPlugin : postgresAuthorityPlugin, message.config);
      await handle.ready();
      process.send({ ready: true });
    } else {
      const result = message.kind === "cas"
        ? await host.get("authority").compareAndSetUiPref(message.org, message.key, message.expected, message.value, message.now)
        : await host.get("authority").claimWorkRunStart(message.claim);
      if (result && message.keep) {
        process.send({ result });
      } else {
        await host.dispose();
        process.send({ result }, () => process.disconnect());
      }
    }
  } catch (error) {
    process.send({ error: String(error) }, () => process.disconnect());
  }
});
