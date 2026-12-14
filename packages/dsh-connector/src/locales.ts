import { defineLocaleTables } from "@regenic/connector-contract";

export const dshLocaleTables = defineLocaleTables({
  en: {
    "catalog.title": "DSH",
    "catalog.channelLabel": "DSH",
    "catalog.description":
      "One install connects to dsh web (local loopback, or REGENIC_DSH_BASE_URL on a hosted API). Every session syncs after install. Set a Session ID to follow only one.",
    "catalog.descriptionHosted":
      "Hosted kernel talks to DSH over the cluster Service (REGENIC_DSH_BASE_URL). Leave Session ID empty to follow every session. Do not paste a public DSH URL.",
    "catalog.credentialHint": "Optional DSH web token; stored securely per installation",
    "field.transport": "Transport",
    "option.transport.web": "Web",
    "option.transport.cli": "CLI",
    "field.sessionId": "Session ID",
    "field.sessionId.placeholder": "Leave empty to sync all sessions",
    "field.baseUrl": "Base URL",
    "field.baseUrl.placeholder": "Loopback only (127.0.0.1 / localhost)",
    "field.token": "DSH web token",
    "field.token.placeholder":
      "Saved tokens are hidden. Leave empty to keep the saved token, or enter a new one to replace it.",
    "field.mailbox": "Mailbox",
    "field.mailbox.placeholder": "CLI mode; defaults to the install ID",
    "prereq.dshWeb": "Local dsh web",
    "prereq.dshWeb.hint":
      "dsh must work in your terminal. Then start dsh web --port 3080.",
    "prereq.cluster": "Cluster DSH",
    "prereq.cluster.hint":
      "Uses REGENIC_DSH_BASE_URL (cluster DNS, not a public URL)",
    "prereq.dshCli": "Local dsh",
    "prereq.dshCli.hint": "dsh must work in your terminal.",
    "prereq.token": "DSH web token",
    "prereq.token.hint":
      "Set REGENIC_DSH_TOKEN before starting the desktop if dsh web requires a Bearer token.",
    "setup.install.title": "Install dsh 0.2.2-rc.5",
    "setup.install.body":
      "This connector needs @deepseek-ai/dsh@0.2.2-rc.5. If it is missing, run the command below.",
    "setup.update.title": "Update DSH to 0.2.2-rc.5",
    "setup.update.body":
      "This kernel needs that version. Run the command yourself, then start dsh web again.",
    "setup.web.title": "Start the local web server",
    "setup.web.body":
      "Starts dsh web on port 3080. When DSH is already listening there, including while it waits for a token, the command finishes.",
    "setup.token.title": "Configure a token if the server requires one",
    "setup.token.body":
      "If dsh web requires a token, enter its token value in the DSH web token field below. Do not paste the full browser URL; the token is stored securely for this installation.",
    "setup.allSessions.title": "Leave Session ID empty to follow every session",
    "setup.mailbox.title": "Use a mailbox if you do not want the install id",
    "setup.mailbox.body": "CLI mode follows one mailbox.",
    "setup.clusterUrl.title": "Use the cluster DSH URL",
    "setup.clusterUrl.body":
      "REGENIC_DSH_BASE_URL is already set. Do not paste a public DSH URL.",
    "present.allSessions": "All sessions",
    "probe.webMissing":
      "dsh must work in your terminal first. Then start dsh web --port 3080.",
    "probe.webDown": "Start dsh web --port 3080 first.",
    "probe.webUnauthorized":
      "dsh web is reachable and requires a token. Enter the token value in the DSH web token field below; do not paste the full browser URL.",
    "probe.webIncompatible":
      "dsh web is reachable, but its API is not compatible with this connector. Update DSH and try again.",
    "probe.webReady": "dsh web is reachable.",
    "probe.tokenUnused": "This DSH does not require a token.",
    "probe.clusterDown":
      "Uses REGENIC_DSH_BASE_URL (cluster DNS, not a public URL)",
    "probe.clusterUnauthorized":
      "Cluster DSH is reachable and requires a token. Enter the configured token in the DSH web token field below.",
    "probe.clusterIncompatible":
      "Cluster DSH is reachable, but its API is not compatible with this connector. Update DSH and try again.",
    "probe.clusterReady": "Cluster DSH is reachable.",
    "probe.cliMissing": "dsh 0.2.2-rc.5 must work in your terminal.",
    "probe.cliVersion":
      "dsh is installed, but this connector needs 0.2.2-rc.5. Reinstall that version.",
    "probe.cliReady": "dsh 0.2.2-rc.5 is on PATH.",
    "executor.label": "DSH",
    "executor.description":
      "The optional skill and shared task instruction go on stdin ahead of the work evidence.",
    "executor.field.skill": "Skill",
    "executor.field.skill.hint": "Optional DSH skill or preset for this run.",
  },
  zh: {
    "catalog.title": "DSH",
    "catalog.channelLabel": "DSH",
    "catalog.description":
      "一次安装连接 dsh web（本机回环，或托管 API 上的 REGENIC_DSH_BASE_URL）。安装后同步全部会话。填写 Session ID 则只跟那一条。",
    "catalog.descriptionHosted":
      "托管内核经集群 Service（REGENIC_DSH_BASE_URL）连 DSH。Session ID 留空则跟全部会话。不要粘贴公网 DSH 地址。",
    "catalog.credentialHint": "DSH Web token（可选；按安装安全保存）",
    "field.transport": "传输",
    "option.transport.web": "Web",
    "option.transport.cli": "CLI",
    "field.sessionId": "会话 ID",
    "field.sessionId.placeholder": "留空则同步全部会话",
    "field.baseUrl": "地址",
    "field.baseUrl.placeholder": "仅回环（127.0.0.1 / localhost）",
    "field.token": "DSH Web token",
    "field.token.placeholder":
      "已保存的 token 不会显示；留空可保留，输入新 token 可替换。",
    "field.mailbox": "Mailbox",
    "field.mailbox.placeholder": "CLI 模式；默认用安装 id",
    "prereq.dshWeb": "本机 dsh web",
    "prereq.dshWeb.hint": "先让终端里的 dsh 能用。然后运行 dsh web --port 3080。",
    "prereq.cluster": "集群 DSH",
    "prereq.cluster.hint": "使用 REGENIC_DSH_BASE_URL（集群 DNS，不是公网地址）",
    "prereq.dshCli": "本机 dsh",
    "prereq.dshCli.hint": "终端里的 dsh 必须能用。",
    "prereq.token": "DSH web token",
    "prereq.token.hint":
      "如果 dsh web 需要 Bearer token，启动桌面前设置 REGENIC_DSH_TOKEN。",
    "setup.install.title": "安装 dsh 0.2.2-rc.5",
    "setup.install.body":
      "这个连接器需要 @deepseek-ai/dsh@0.2.2-rc.5。还没安装时，运行下面的命令。",
    "setup.update.title": "把 DSH 更新到 0.2.2-rc.5",
    "setup.update.body":
      "这个内核需要这个版本。请自己运行下面的命令，然后重新启动 dsh web。",
    "setup.web.title": "启动本机 web 服务",
    "setup.web.body":
      "在 3080 上启动 dsh web。这里已经是 dsh web 时，包括还在等 token，命令会直接结束。",
    "setup.token.title": "如果服务器要求，在此配置 token",
    "setup.token.body":
      "如果 dsh web 要求 token，请在下方的 DSH Web token 栏填写 token 值。不要粘贴完整浏览器 URL；token 会按此安装安全保存。",
    "setup.allSessions.title": "Session ID 留空则跟全部会话",
    "setup.mailbox.title": "不想用安装 id 就填 mailbox",
    "setup.mailbox.body": "CLI 模式只跟一个 mailbox。",
    "setup.clusterUrl.title": "使用集群 DSH 地址",
    "setup.clusterUrl.body":
      "REGENIC_DSH_BASE_URL 已经设好。不要粘贴公网 DSH 地址。",
    "present.allSessions": "全部会话",
    "probe.webMissing":
      "先让终端里的 dsh 能用。然后运行 dsh web --port 3080。",
    "probe.webDown": "先启动 dsh web --port 3080。",
    "probe.webUnauthorized":
      "dsh web 可访问，但要求 token。请在下方的 DSH Web token 栏填写 token 值，不要粘贴完整浏览器 URL。",
    "probe.webIncompatible":
      "dsh web 可访问，但 API 与此连接器不兼容。请更新 DSH 后重试。",
    "probe.webReady": "dsh web 可访问。",
    "probe.tokenUnused": "当前这个 DSH 不要求 token。",
    "probe.clusterDown":
      "使用 REGENIC_DSH_BASE_URL（集群 DNS，不是公网地址）",
    "probe.clusterUnauthorized":
      "集群 DSH 可访问，但要求 token。请在下方的 DSH Web token 栏填写配置的 token。",
    "probe.clusterIncompatible":
      "集群 DSH 可访问，但 API 与此连接器不兼容。请更新 DSH 后重试。",
    "probe.clusterReady": "集群 DSH 可访问。",
    "probe.cliMissing": "终端里需要能用的 dsh 0.2.2-rc.5。",
    "probe.cliVersion": "已经安装了 dsh，但这个连接器需要 0.2.2-rc.5。请改成这个版本。",
    "probe.cliReady": "dsh 0.2.2-rc.5 已在 PATH 上。",
    "executor.label": "DSH",
    "executor.description": "可选的 Skill 和公共任务说明会写在工作材料前面，从 stdin 送进去。",
    "executor.field.skill": "Skill",
    "executor.field.skill.hint": "这次运行可选的 DSH skill 或预设。",
  },
});
