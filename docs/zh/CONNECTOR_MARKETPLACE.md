# 连接器市场：npm 发布与索引

本文定义连接器市场的 npm 发布约定、静态索引生成流程，以及 Regenic 中的发现、安装和注册流程。

- **English:** [../en/CONNECTOR_MARKETPLACE.md](../en/CONNECTOR_MARKETPLACE.md)
- **相关：** [连接器目录](CONNECTOR_CATALOG.md) · [开发连接器](CONNECTOR.md)

## 发布连接器包

连接器以 npm 包发布。包的 `package.json` 使用标准 npm 元数据，并声明 Regenic 插件注册信息：

```json
{
  "name": "@your-scope/regenic-connector-example",
  "version": "1.0.0",
  "description": "Connects Example Chat to Regenic",
  "keywords": ["regenic-connector", "example-chat"],
  "homepage": "https://github.com/your-scope/regenic-connector-example",
  "repository": {
    "type": "git",
    "url": "https://github.com/your-scope/regenic-connector-example"
  },
  "regenic": {
    "plugin": true,
    "id": "@your-scope/regenic-connector-example",
    "displayName": "Example Chat",
    "displayNames": { "en": "Example Chat", "zh": "示例聊天" },
    "summaries": {
      "en": "Sync Example Chat messages and reply from Regenic.",
      "zh": "同步示例聊天消息，并从 Regenic 回复。"
    },
    "capabilities": {
      "en": ["Sync chats", "Send replies"],
      "zh": ["同步聊天", "发送回复"]
    },
    "dataUse": {
      "en": "Uses the chats you authorize.",
      "zh": "会使用你授权的聊天。"
    },
    "releaseSummaries": {
      "en": "Faster chat sync.",
      "zh": "聊天同步更快。"
    },
    "purpose": "chat",
    "connectionMode": "any",
    "categories": ["chat"],
    "engines": { "regenic": "1.0" },
    "contributes": { "drivers": ["exampleChatDriver"] }
  }
}
```

`contributes.drivers` 必须点名包入口实际导出的 driver；连接器包也可以通过 `contributes.executors` 点名 executor 导出，但纯 executor 包不属于这个连接器市场。`engines.regenic` 声明连接器协议版本。当前运行时仅接受与当前协议完全相同的值（目前为 `1.0`），暂不解析 SemVer 范围。市场会按同一规则标注兼容性。市场生成器只收录拥有至少一个有效发布版本、声明 `regenic.plugin`、`engines.regenic` 和非空 `contributes.drivers` 的包版本，executor contribution 可选。

应用自己通过 `displayNames`、`summaries`、`capabilities`、`dataUse`、`releaseSummaries` 和 `categories` 提供应用页文案；桌面端不会按包名改写这些内容。每种语言最多显示三条 `capabilities`。`purpose` 决定应用分组，可选值为 `chat`、`tasks`、`board`、`tools`。`connectionMode` 声明可用条件：`none` 不需要连接，`any` 至少配置一种连接，`all` 必须配置全部连接；多连接应用还可以用 `primaryConnectorType` 指定默认设置项。缺少当前语言时依次回退到语言代码、英文和应用默认文案。发布者、主页、仓库和关键词仍取自 npm 元数据。

通过 npm 按 SemVer 发布。市场以 npm registry 给出的精确版本、发布时间和 `dist.integrity` 记录每个发布版本；索引不会使用可变的 `latest` 标签，也不携带可由包作者任意指定的下载 URL。scoped 包发布到公共 npm 时使用：

```sh
npm publish --access public
```

## 生成静态市场索引

市场维护者在受控仓库中维护一份包名清单，每行一个 npm 包名；空行和 `#` 注释行会被忽略：

```text
# Approved public packages
@your-scope/regenic-connector-example
regenic-connector-another
```

在 Regenic 仓库根目录运行：

```sh
node scripts/connectors/generate-market-index.mjs \
  --input connectors.txt \
  --output site/connectors.json \
  --title "Regenic Connectors"
```

生成器先从固定的 `https://registry.npmjs.org/` 读取完整 JSON 包元数据，不跟随这次请求的重定向，单次最多读取 5 MiB，并在 15 秒超时。必须使用完整表示，因为 npm 的精简安装元数据会省略包自定义的 `regenic` 字段和发布时间。然后它下载该版本的 tarball，只读取其中的 `CHANGELOG.md`，截取对应版本的小节；不安装依赖，也不运行包代码。调用方也可以传入已经读好的更新说明。不是 Regenic 插件的版本会被忽略。包名对不上、版本号不精确、没有发布时间或没有 SHA-512 完整性摘要的版本会被跳过。某个包不可读、发布之间改变了类型、跳过之后没有可安装的版本，或被收录的版本在 `CHANGELOG.md` 里没有对应小节时，整次生成失败，不会写出文件。

索引是 UTF-8 JSON，格式为 `2`。每个插件有 `id`、`kind` 和 `versions`；每个版本有 `changelog_md`、`engines`、`contributes` 和 npm SHA-512 `integrity`。旧的 format 1 索引仍能被读取，缺省的更新说明显示「发布者未提供更新说明」。

## 配置市场发现

官方应用名单是仓库里的 `market/connectors.txt`。应用列表先返回本机已有的目录，不等待 npm：未过期的内存结果、插件目录里上次成功写入的 `official-market-cache.json`，或随仓库提交的 `market/connectors.json` 种子。同时按名单向 npm 查询版本、发布时间和完整性摘要；同一进程只跑一轮查询，显式刷新会等这轮结果，而不是再开一轮。内存结果还没过期时，如果这一轮还在进行，这次读取仍会标明正在刷新。页面先画出本地列表，再等这轮查询结束并替换。查询成功后在内存中保留 15 分钟，并在设置了 `REGENIC_PLUGIN_DIR` 时写入上述快照。快照记下当时的名单和种子摘要；这两个文件有变化就不用这份快照，改显示种子。只由种子拼出来的结果不写入快照。读不成目录的快照会删掉。没有种子也没有快照时，列表仍然等待 npm。`GET /v1/me/connector-market` 仍等待这一轮 npm 结果。某一个包读失败时，其余应用仍显示当前版本，只把失败的那一个标出来。整轮失败时继续显示上次成功的快照或种子，并标明没能刷新。添加和更新安装的是最新的兼容稳定版；beta 留在版本历史里，可以从那里安装。安装 npm 应用前会先等这轮查询结束，再用其中的完整性摘要核对下载到的包。API 镜像带上这份名单和种子，容器重启后仍能显示种子。

拉取请求只检查名单和离线种子的包是否一致、文案是否齐全。每天的定时任务再确认这些包在 npm 上仍然存在，并且仍是 Regenic 插件。

部署方仍可在 **API 服务环境**设置 `REGENIC_CONNECTOR_MARKET_INDEX_URL`，用其他 HTTPS format-1 索引覆盖官方索引；设为 `off` 可禁用市场发现。修改后重启 API，再刷新 Engine 页面。

若官方市场或覆盖后的市场不可用，请检查 API 主机能否访问对应地址；自定义地址还必须通过 HTTPS 提供有效的 format-1 JSON 且不发生重定向。此配置不允许从桌面端修改，因为它会改变整个部署所信任的连接器发现来源。

Engine 页面会经本机 API 读取索引，展示连接器、发布版本及兼容范围。市场条目会按 npm 包名关联本机插件清单，展示插件加载状态、声明的连接器类型、本机版本和市场版本。加载状态只反映当前进程的插件扫描结果，不保证连接器已成功注册，也不代表安全审计或包来源验证。当前发现是只读的，不会因浏览或刷新而下载、安装或执行 npm 包。

部署方提供的索引必须是不发生重定向的 HTTPS 地址。API 把响应限制为 2 MiB、超时 8 秒，并缓存成功结果 60 秒；远程索引会按格式和字段校验，第三方文字只作为文本展示，链接只允许 HTTP(S)。此 URL 由部署方控制，不应接受普通用户输入。索引 URL 的 HTTPS 及完整性摘要可校验来源传输和发布字节，但不能证明包代码安全。

## 安装和注册连接器

在 Engine 市场选择兼容版本并确认安装后，API 会立即返回安装任务 ID；任务阶段会持久化到插件目录，并在页面刷新后恢复。若 API 在安装期间重启，下次查询状态时会将任务标记为中断；npm 子进程不会自动恢复。任务状态会区分“安装中断”和“包已落入正式目录”，后者仍需检查插件注册状态后再决定是否重试。

API 会重新读取当前生效的官方或自定义索引，只接受索引中存在的精确包名和版本；随后从公共 npm registry 重新核对包名、版本及完整性元数据，下载包并校验索引中的 SHA-512。tar 包只允许提取普通文件和目录，拒绝路径越界、链接、超限归档及与索引不符的插件 manifest。包先写入插件目录下的隐藏暂存目录，完整校验后再原子移动到正式目录，避免加载器读取半成品。列表默认分页展示，历史版本在用户展开后才渲染；安装版本选择会明确标示与最新发布版本。

若包声明运行依赖，安装器会调用 PATH 中的 `npm` CLI，限定公共 registry，并使用 `--ignore-scripts` 安装生产依赖；npm 生命周期脚本不会执行。运行时没有 npm CLI 时，带依赖的包无法安装。成功落盘后会调用现有插件重载流程，并分别核对 driver 类型和 executor source 的注册归属；成功仅表示声明的插件能力已进入当前内核进程的注册表，不会自动创建渠道连接实例或执行器安装，仍需在 Engine 中完成配置。任何注册冲突或加载失败都会明确返回“已安装但未注册”，可从插件状态和日志排查。

安装前会显示精确版本、完整性摘要和同进程运行提示。连接器代码仍在 Regenic 内核进程中执行；禁用 npm 生命周期脚本和验证包完整性并不构成代码审计或沙箱。插件清单显示的市场来源由安装器写入的本地标记决定，仅是来源记录，并非发布者身份验证或安全保证。

已安装的市场包可选择兼容版本进行更新。新包按首次安装相同的精确版本、完整性、manifest 和依赖规则下载校验，然后暂存，不会替换当前运行中的 driver。更新保留现有连接实例；重启 API 后新版本才生效，请核对新版本与已有实例配置的兼容性。上一版本会保留在本地，可执行一步回滚；最多保留三个历史版本。回滚同样需要重启 API 生效。

卸载市场连接器前，必须先删除该包贡献类型对应的所有连接实例。Engine 会显示剩余数量，并在仍有实例时阻止卸载。API 随后写入待移除标记，并从当前注册表退役这些 driver 类型；重启 API 后才会删除包目录。本地和内置连接器不能通过此操作卸载。同一包的安装、更新、回滚和卸载操作不能并行。

## 信任与安全边界

- 清单是市场维护者的收录决策，不是 npm 包经过安全审计或代码可信的证明。
- 索引中的描述、发布者、主页、仓库和关键词均来自第三方 npm 元数据，应按不可信内容展示。
- 固定版本和完整性摘要用于后续验证“下载内容是否与索引记录一致”；它们本身不证明代码安全。
- 当前外部连接器仍会在 Regenic 内核进程中运行。静态索引不改变这一运行时信任边界。

## 当前范围

当前已实现 npm 包发布约定、静态索引生成器、只读索引读取、Engine 市场发现、用户确认后的精确版本安装和更新、可恢复的操作状态、需重启生效的版本切换和回滚、复用本地插件加载器注册，以及需重启完成的市场包卸载。完整性校验不意味着包已通过安全审计或能够被内核沙箱隔离。
