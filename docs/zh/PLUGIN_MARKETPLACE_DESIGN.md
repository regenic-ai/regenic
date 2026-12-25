# Regenic 应用市场（插件系统）设计文档

| 项 | 内容 |
|---|---|
| 状态 | 当前切片已实现（v0.11）；下文其余章节是目标架构 |
| 作者 | Product |
| 日期 | 2026-12-11 |
| 适用范围 | Regenic 内核（本地或远程）+ Desktop（Electron）。插件由内核统一管理，本地与私有化服务器同一套机制 |
| v0.2 变更 | 插件管理放到内核，桌面端只做界面；分发统一走 npm 协议（公共 npm、企业私有 npm 仓库、本地目录）；新增插件清单文件 `regenic-plugins.json` |
| v0.3 变更 | 按评审补齐：自动更新与清单文件的关系、内核角色模型（前置条件）、插件数据迁移与回滚、启动保护、原生模块与平台、外部前置条件、「官方」替代「已验证」、插件间依赖、应用插件权限强制、桌面端与内核版本兼容、禁用连接器的行为、插件设置扩展点 |
| v0.4 变更 | 实施计划改为按交付项编号、不排工期；新增自动化测试方案，用例编号与交付项一一对应，测试完成后按编号对照 |
| v0.5 变更 | 补齐版本指针、连接器数据迁移时机与备份范围、禁用的两段生效、存量市场目录迁移、管理接口与角色口径、应用插件权限与页面加载、前置条件命令限制、清单来源、激活事件、依赖解析、市场源优先级、并发写锁、启动保护的进程退出测试 |
| v0.6 变更 | 补齐部署形态与命令行身份、内核未运行时的命令行、写锁范围、应用插件迁移顺序、热加载纳入启动保护、连接实例归属、处理器的禁用与更新、非交互对齐、撤销待生效变更、`.npmrc` 优先级、成功指标与私有部署埋点、卸载时的数据处理 |
| v0.7 变更 | 离线模式改为显式开启并与内核运行互斥；本地形态拒绝经代理转发的请求；插件页面改为独立来源；前置条件只执行登记过的检查；新增变更日志与崩溃恢复顺序，不可回滚的版本改为隔离；锁定传递依赖与来源仓库；存量待生效操作的迁移；断言级编号与真实进程测试；`page_bridge` 只影响打开页面；市场主流程纵向验收 |
| v0.8 变更 | 多实例部署改为静态插件管理，数据版本与迁移由数据库协调；干净退出不计入启动失败，启动中可被探测；插件代表用户写入时按用户角色校验；自动更新不扩大权限；数据版本持久化，拒绝把新数据交给旧代码；链接目录插件纳入迁移和启动保护；应用插件热更新写变更日志并在反复崩溃时自动退回 |
| v0.9 变更 | 只有就绪后的停止才算干净退出；多实例时应用插件只在主实例运行，签名密钥与日志进数据库；用户凭证在一次代理请求内有效，稍后执行的写入登记为任务；链接目录按整个目录的指纹判断变化；离线对齐只读检查数据版本；命令行 `restore` |
| v0.10 变更 | 恢复快照时一并恢复数据版本记录；`snapshotted` 阶段退出改为恢复快照；启动失败改由加载标记和看门狗归因，按连续失败次数分级处理，正常关闭不计入；多实例迁移期间用「迁移中」标记挡住其他实例的读写，迁移实例退出后可接管；插件数据根目录可配置并要求共享；静态模式保留紧急停用；稍后执行的写入使用任务凭证 |
| v0.11 变更 | 标明本文是目标架构；当前切片拒绝在远程内核安装应用插件；清单导出写入 npm 完整性而不是空值；插件 ID 支持 `legacy_ids`，官方 scope 日后从 `@regenicapi` 迁走时旧安装仍能对上；连接器首次安装热加载；本机内核 App Host 拉起应用插件进程；Insights 安装后不重启即可打开页面；官方飞书/Cursor/Server App 不再随内核启动静态加载 |
| 相关文档 | [连接器市场](CONNECTOR_MARKETPLACE.md) · [扩展](EXTENSION.md) · [开发连接器](CONNECTOR.md) |

---

## 当前实现（本仓库已交付）

本文其余章节是目标架构，不是当前代码的完成标准。已经落地的切片是：

- 本地内核的插件目录、`state.json`、启动保护、本机命令行令牌。
- 官方 / 私有 / 目录市场；连接器和应用插件都从 npm 或目录安装。
- 应用插件由**内核 App Host** 拉起独立进程，桌面端只挂页面。`local` 内核总是启用 App Host；`server` 内核默认也启用，设置 `REGENIC_APP_HOST=0` 才关闭，关闭后拒绝安装 `kind: app`（`app_host_disabled`）。应用进程只监听内核所在机器的回环地址。桌面在内核未提供宿主时仍可自己拉起（回退）。
- 远程内核上，个人密钥可以管理核心自己下载的市场包（安装、更新、启用、卸载、回滚），包括应用插件。点名核心机器上目录的操作仍只接受本机命令行。
- 内核页面代理：`ALL /v1/me/apps/:id/page/*` 校验个人密钥后流式转发到应用的回环端口。代理去掉内核凭据，补上页面密钥；指回应用回环地址的重定向改写成应用根路径；SSE 响应带 `X-Accel-Buffering: no`。`GET /v1/me/extensions` 返回 `page_proxy: "/v1/me/apps"`。
- 导出 `regenic-plugins.json` 时，npm 包写入市场给出的 tarball 完整性和仓库地址；没有完整性的不写 `null`。对齐时用这些值复现。
- 插件 ID 以当前 npm 包名为准。`@regenicapi/...` **不是**永久官方 scope。日后迁到 `@regenic/...`（或任何新包名）时：新包在 `package.json` 的 `regenic.legacyIds` 和市场 JSON 的 `legacy_ids` 声明旧 ID；安装、市场合并、连接实例归属会把旧记录接到新 ID。数据目录留在第一次使用的 ID 下，不随包名搬家。
- 主流程验收（当前切片，不是 Playwright 桌面端）：全新安装连接器会热注册驱动，不要求重启内核，随后可配置连接实例并开始同步；更新仍要重启。安装 Insights 这类应用插件不要求重启内核，桌面 App Host 拉起后侧栏有入口，页面在本机回环可打开。
- 飞书 / Cursor / Server App 不再随 `connector-host` 在内核启动时静态加载。默认只从市场或插件目录装；`REGENIC_LEGACY_PLUGINS=on` 时才尝试加载内置副本。DSH 的公共 RPC 仍留在 host 边界。
- `PluginSystem` 的类型、清单解析、目录布局已从近 2000 行的单文件拆出；安装、启用、启动保护和回滚仍在同一个类里。
- 本机内核通过 `AppProcessHost` 拉起应用插件进程；`GET /v1/me/extensions` 返回 `host: "kernel"` 以及回环端口和页面密钥。

- 连接远程内核时，桌面端接管内核托管的应用，不在本机拉起进程。页面从 `regenic-plugin://<id>/` 加载，每个应用一个来源；主进程在该应用分区上处理这个协议，带上个人密钥转发到内核页面代理。页面里的根相对路径（`/api/...`）不用改写。本机内核仍直连回环端口。

明确未做，不要按已实现来设计：代理上的 WebSocket、多实例静态管理、插件角色、页面令牌 / 用户凭证 / 任务凭证。M2-8 里标了「〔真实进程〕」但尚未用 Playwright Electron 拉起整窗的那些行，仍是目标。

---

## 1. 一句话

把连接器、统计模块、主题等所有可选能力，统一成「插件」，用一个应用市场完成**查找 → 安装 → 运行 → 更新 → 回滚 → 卸载**。插件统一以 npm 包分发，可以来自公共 npm、企业私有 npm 仓库，也可以直接指定本地目录；一份 `regenic-plugins.json` 即可复现整套插件。插件由内核统一管理，本地和私有化服务器操作一致。Regenic 核心只保留数据底座、运行时和扩展点。

---

## 2. 背景与问题

### 2.1 现状

Regenic 今天有两套互不相通的扩展机制：

| | 连接器插件（Connector） | 外部扩展（Extension，如「观测统计」） |
|---|---|---|
| 运行位置 | 内核进程内，`require` 包的 `main` | Desktop 主进程拉起的独立子进程，本机回环 HTTP |
| 清单 | `package.json` 的 `regenic` 字段 | `regenic-extension.json` |
| 发现方式 | `~/.regenic/plugins` 子目录；环境变量 `REGENIC_PLUGIN_DIR`、`REGENIC_CHANNEL_PLUGIN`、`REGENIC_CRM_CONNECTOR` | 环境变量 `REGENIC_EXTENSION_DIR` 的直接子目录 |
| 市场 | 有：Engine 页「连接器市场」，索引 `market/connectors.json`（format 1，npm 包 + SHA-512） | 无 |
| 版本 | npm SemVer；协议 `engines.regenic` 必须等于 `"1.0"` | 清单无版本字段；协议 `"1"` |
| 生效方式 | 新类型热注册；更新/回滚/卸载需重启内核 | 拉起即生效，崩溃自动重启 |
| UI 承载 | 连接器设置页、安装表单（`form_version: 2`） | 侧边栏页面（沙箱 WebContentsView）、规则摘要槽位 |

### 2.2 问题

1. **用户找不到、装不上**：统计模块只能靠启动前设置环境变量加载，普通用户无法自助安装。私有连接器同样依赖环境变量。
2. **两套心智模型**：连接器在 Engine 页装，扩展在设置里看，版本、更新、卸载规则各不相同。
3. **没有更新说明**：市场只展示版本号，用户不知道新版本改了什么，也不知道要不要重启。
4. **数据源写死**：索引是固定 JSON 格式和固定 URL，后续要接入运营后台、企业私有目录时需要改代码。
5. **私有化交付成本高**：客户的私有连接器（如 `bioby-plugins` 下的 CRM 连接器）需要运维手工配置环境变量，无法「一个目录整体装上」。

---

## 3. 目标与非目标

### 3.1 目标

- **G1 统一**：所有插件用一个清单规范、一个安装目录、一个管理界面。
- **G2 自助**：用户按名称搜索插件，看到版本和更新说明，一键安装、更新、禁用、卸载。
- **G3 明确生效方式**：安装后自动运行；需要重启的明确提示「重启 Regenic」，并可一键重启。
- **G4 数据源可切换**：第一期用 JSON 文件配置市场，接口抽象好，后续切到 API 不改客户端逻辑。
- **G5 私有化友好**：指定一个目录即可安装其中的一个或多个私有插件；企业可用自己的私有 npm 仓库发布插件；一份插件清单文件即可在任意机器上复现同一套插件和版本。
- **G6 兼容存量**：现有连接器包、`regenic-extension.json`、环境变量全部继续可用。
- **G7 部署形态一致**：本地内核和远程内核（私有化服务器）使用同一套插件管理接口，界面和命令行都能管理。

### 3.2 非目标（本期不做）

- 付费插件、计费、许可证校验。
- 评分、评论、下载量排行。
- 第三方开发者自助上架后台（第一期由维护者通过 JSON 收录）。
- 把已有的进程内连接器改造成独立进程沙箱（列入长期路线，见第 15 节）。
- 移动端。

---

## 4. 用户与场景

| 角色 | 典型场景 |
|---|---|
| 个人用户 / 业务人员 | 在市场搜「钉钉」，安装钉钉连接器后去配置账号；安装「观测统计」后侧边栏出现「统计」 |
| 团队管理员 | 给团队统一启用一批插件；关注插件更新说明，决定何时升级 |
| 私有化客户运维 | 收到一个插件包目录（含多个私有连接器），在设置中「从目录安装」，全部装上；或拿到一份 `regenic-plugins.json`，导入后自动从企业私有 npm 仓库装齐 |
| 服务器管理员 | 在私有化服务器上用 `regenic plugins sync` 按清单文件对齐插件，纳入部署脚本 |
| 插件开发者 | 本地目录以开发模式挂载，改代码后重新加载即可看到效果 |
| 平台运营 | 修改市场 JSON（后续是运营后台），上架新版本并填写更新说明 |

---

## 5. 设计原则

1. **核心 + 插件解耦**（参考 VS Code）：核心不认识任何具体插件，只提供扩展点（Contribution Points）和受控 API；插件通过清单声明自己贡献了什么。
2. **声明优先**：市场和设置页只读清单就能展示插件，不执行插件代码。代码何时加载由 `activation` 决定（第 8.8 节）：连接器要维持同步，默认在内核启动时加载；应用模块默认在打开页面时才加载。
3. **安装 = 下载到目录 + 运行起来**：市场不做额外魔法。安装器只负责把包放到插件目录并校验；运行由对应类型的宿主负责。
4. **内核是唯一的插件管理者**：安装、版本切换、启停都由内核完成，桌面端和命令行都只是调用内核接口的客户端。
5. **分发不造轮子**：所有插件都是 npm 包。版本、完整性、依赖、私有仓库全部沿用 npm 生态；市场只负责「收录了什么」，不负责「从哪下载」。
6. **生效方式写在清单里**：每种插件类型有默认的生效方式，插件可声明更强的要求；UI 据此决定是否提示重启。
7. **可回滚**：版本切换保留上一份代码和一份数据快照。能否退回由该版本的 `rollback` 决定：`safe`、以及已经有备份的 `backup_required` 可以退回；`blocked` 不退回代码。
8. **可复现**：已安装插件可以导出为清单文件。来自 npm 的插件按锁定的版本和完整性复现；目录插件只在目标机器上存在同一路径时才能复现。
9. **不可信内容按文本展示**：第三方描述、更新说明只做受限 Markdown 渲染，链接只允许 HTTP(S)。

---

## 6. 插件类型

### 6.1 类型总览

| 类型 `kind` | 中文名 | 举例 | 运行宿主 | 默认生效方式 |
|---|---|---|---|---|
| `connector` | 连接器 | 钉钉、飞书、CRM 订单 | 内核进程内（现有 `channel-plugins`） | 首次安装：热加载；更新/卸载：重启内核 |
| `executor` | 处理器 / Agent | Cursor Agent、GitHub Copilot | 内核进程内 | 同连接器 |
| `app` | 应用模块 | 观测统计 | 内核侧 App Host 拉起的独立进程；页面经内核代理，在桌面端沙箱中显示 | 热加载（仅重启该插件进程） |
| `theme` | 主题 | 深色、高对比、品牌色 | 无代码，内核提供令牌文件，桌面渲染层应用 | 立即生效 |
| `language` | 语言包 | 日语、德语 | 无代码，内核提供文案 JSON | 刷新窗口 |
| `recipe-pack` | 自动化模板 | 「交付订单跟进」模板集 | 无代码，导入为规则模板 | 立即生效 |
| `bundle` | 插件合集 | 企业私有插件包 | 不直接运行，展开为多个插件 | 取决于所含插件中最强的要求 |

第一期交付 `connector`、`executor`、`app`、`theme`、`bundle`。`language`、`recipe-pack` 先占位。

### 6.2 为什么这样分

- 按**运行方式**分，而不是按业务分。同一个运行宿主的插件，生效、隔离、权限规则一致，UI 才能给出可靠的「是否需要重启」提示。
- 一个包可以贡献多个能力（例如 CRM 包同时贡献两个连接器）。`kind` 是主类型，用于市场分类；真正的能力看 `contributes`。

---

## 7. 总体架构

### 7.1 分层

插件管理整体放在内核。读操作走 `/v1/me/plugins/*`，安装、更新、禁用、卸载、对齐、改策略走 `/v1/admin/plugins/*`。本地内核只有一个用户，这个用户就是所有者。远程内核在角色模型（第 12.5 节）落地之前，个人密钥只能调用读接口；写操作只接受服务器本机上的命令行。内核怎样判断自己是本地还是远程、怎样认出本机命令行，见第 7.6 节。

```mermaid
flowchart TB
  subgraph Clients [客户端]
    MP[Desktop 应用市场页 / 已安装页]
    CLI[命令行 regenic plugins]
    TH[Desktop 主题引擎]
    NAV[Desktop 侧边栏与页面槽位]
    SUP[Desktop 内核守护<br/>执行「重启内核」]
  end

  subgraph Kernel [内核 API（本地或远程）]
    PAPI[读 /v1/me/plugins/*<br/>写 /v1/admin/plugins/*]
    PM[Plugin Manager<br/>安装 / 更新 / 回滚 / 状态机 / 清单对齐]
    CS[Catalog Service<br/>市场数据源适配]
    NPM[npm 安装器<br/>公共 npm / 私有仓库 / 本地目录]
    PL[Plugin Loader<br/>connector / executor]
    REG[Driver / Executor Registry]
    AH[App Host<br/>app 类插件进程管理]
    PROXY[页面代理<br/>/v1/me/plugins/:id/app/*]
    ASSET[静态资源<br/>主题令牌 / 语言包]
    EXTAPI[Extension Feed API]
    RC[Restart Coordinator<br/>计算待重启项]
  end

  subgraph Disk [插件目录（内核所在机器）]
    PKG[(已安装插件版本)]
    LOCK[(regenic-plugins.json)]
    ST[(state.json)]
  end

  SRC1[(官方市场 JSON)]
  SRC2[(企业私有市场 JSON / API)]
  REG1[(公共 npm)]
  REG2[(企业私有 npm 仓库)]
  DIR[(本地私有插件目录)]

  MP --> PAPI
  CLI --> PAPI
  PAPI --> PM
  PAPI --> CS
  CS --> SRC1
  CS --> SRC2
  PM --> NPM
  NPM --> REG1
  NPM --> REG2
  NPM --> DIR
  NPM --> PKG
  PM --> LOCK
  PM --> ST
  PM -->|connector / executor| PL
  PM -->|app| AH
  PM --> RC
  PL --> PKG
  PL --> REG
  AH --> PKG
  AH -->|token| EXTAPI
  PROXY --> AH
  NAV --> PROXY
  TH --> ASSET
  ASSET --> PKG
  RC --> SUP
```

### 7.2 与 VS Code 的对应关系

| VS Code | Regenic |
|---|---|
| `package.json` + `contributes` | `package.json` 的 `regenic` 字段 + `contributes` |
| Contribution Points（commands、views、themes…） | `drivers`、`executors`、`pages`、`summaries`、`themes`、`recipeTemplates`… |
| Activation Events | `activation`：`onStartup`、`onConnectorInstall`、`onPageOpen`、`onEvent:<kind>` |
| Extension Host（独立进程） | `app` 类：内核侧 App Host 拉起的独立进程；`connector` 类：内核进程内 |
| `engines.vscode` | `engines.regenic`（SemVer 范围） |
| Marketplace + VSIX 本地安装 | 市场 + 「从目录安装」 |
| `extensions.json` 推荐扩展 / Profile | `regenic-plugins.json` 插件清单文件 |
| Remote Development（插件装在远端） | 插件装在内核所在机器，桌面端远程管理 |
| Reload Window | 「重启 Regenic」（按需重启内核 / 窗口） |

### 7.3 为什么把插件管理放到内核

| | 放在桌面端（v0.1） | 放在内核（v0.2） |
|---|---|---|
| 远程内核 / 私有化服务器 | 连接器必须由管理员在服务器上手工装，桌面端只能只读 | 桌面端直接管理服务器上的插件，体验与本地一致 |
| 命令行与自动化部署 | 需要另写一套 | 命令行只是另一个调用插件接口的客户端 |
| 重启范围 | 需要区分重启内核和重启应用 | 插件全在内核侧，只需重启内核，桌面窗口不受影响 |
| 现有代码复用 | 需要把内核的 npm 安装器搬到桌面端或跨进程编排 | 直接扩展内核现有的连接器市场安装器和插件加载器 |
| 代价 | — | `app` 类插件的进程管理从桌面主进程移到内核；页面经内核代理访问 |

### 7.4 关键模块职责

所有模块都在内核里，桌面端只保留界面、主题应用和本地内核的进程守护。

- **插件接口（扩展现有接口）**：读接口留在 `/v1/me/plugins/*`（列表、详情、任务进度、待重启项、打开页面）。写接口放在 `/v1/admin/plugins/*`（安装、更新、回滚、启用/禁用、卸载、从目录安装、导入/导出清单、修改仓库凭据、自动更新策略、清单文件状态）。现有 `GET /v1/me/plugins`、`POST /v1/me/plugins/reload` 和 `/v1/me/connector-market/*` 并入这一组，旧路径保留一个版本作为兼容。M1 在本地内核上就能用：唯一用户即所有者。远程内核的个人密钥在 M3-1 之前不能调用写接口。
- **Plugin Manager（新增）**：唯一负责写插件目录的模块。实现安装状态机、版本暂存、原子切换、回滚、禁用、卸载、按清单文件对齐，并计算「待重启」集合。
- **npm 安装器（扩展现有 `connector-market-installer`）**：从连接器扩展到所有插件类型；支持多个 npm 仓库地址和私有仓库凭据；支持本地目录作为来源。
- **Catalog Service（扩展现有 `connector-market.service`）**：屏蔽市场数据源差异，对上只暴露统一的 `CatalogPlugin` 模型（第 9 节）。
- **Plugin Loader（已有，扩展）**：`channel-plugins.ts` 继续加载 connector/executor；新增读取统一清单和 `state.json`，跳过被禁用的插件。
- **App Host（由桌面端 `extension-host` 迁入内核）**：拉起 `app` 类插件进程，做健康检查、崩溃重启和单插件启停。插件进程只监听内核所在机器的回环地址。
- **页面代理（新增）**：桌面端通过 `/v1/me/plugins/{id}/app/*` 访问 `app` 插件的页面和摘要接口，内核转发到插件进程。加载规则见第 7.5 节。
- **静态资源（新增）**：主题令牌、语言包由内核以只读接口提供，桌面端拉取后在渲染层应用。
- **Restart Coordinator（新增）**：汇总待重启项，给出最小重启范围（第 10.3 节）。本地内核由桌面端守护进程执行重启；远程内核由服务器上的进程守护（systemd、Docker、`regenic serve`）执行。

### 7.5 页面怎么打开

现有桌面端只允许页面来自 `http://127.0.0.1:{插件端口}`，并且只在这个来源上注入专用的页面密钥（`extension-page.ts`）。宿主挪到内核之后，插件端口在服务器上，桌面端连不到。但也不能把页面直接挂在内核 API 的同一来源下：同一来源里的页面脚本可以向 `/v1/me/*` 发任意请求，只限制导航路径隔离不了这些请求。规则改成：

**每个插件页面一个独立来源**

- 桌面端为每个插件注册一个自定义协议来源 `regenic-plugin://{插件 ID 的哈希}/`，并给它单独的会话分区。不同插件之间、插件与 Regenic 自己的界面之间不共享来源、存储和 Cookie。
- 这个来源的请求由桌面主进程处理：主进程把请求转发到 `{内核地址}/v1/me/plugins/{id}/app/{路径}`。转发时带的是**页面令牌**，不是用户的个人密钥。
- 页面令牌由内核在用户打开页面时签发，有效期 15 分钟，可续期。它只绑定三件事：哪个用户、哪个插件、这个用户在这个插件上能做什么。它只能访问这个插件的代理路径和页面桥接接口，访问其他内核接口一律 401。
- 用户的个人密钥只存在桌面主进程里，不进入任何插件页面的会话。页面里的脚本拿不到它，所有者打开页面时也一样。
- WebContentsView 只允许停留在本插件的自定义来源上，其他导航一律拦截；外部链接按现有规则交给系统浏览器。

**页面需要调用内核时**

- 页面不能直接请求内核。需要读写数据时，调用桌面端注入的桥接接口（`page_bridge`），由桌面主进程带上页面令牌转发。
- 内核对每一次桥接调用同时检查两件事：插件声明的权限（第 8.4 节），以及当前用户的角色。两者都允许才执行。成员打开一个声明了 `events:write` 的插件，写操作仍然返回 403；插件令牌不能把成员提升成管理员。
- 内核把请求转发到插件的回环端口时，插件令牌只加在内核到插件进程这一跳上，不到达桌面端，也不出现在页面里。
- 旧插件（`extension_protocol: "1"`）在这一跳校验 `X-Regenic-Page-Secret` 请求头（例如 `regenic-insights` 的 `authorized()`）。内核代理继续为这类插件注入它启动时拿到的页面密钥，否则迁过来就打不开。
- 插件进程只监听内核所在机器的 `127.0.0.1`。

**插件后端代表用户写数据时**

页面更常见的做法是调用插件自己的后端，再由后端调用内核。后端拿的是插件令牌，不知道是谁在点按钮；如果只看插件权限，成员就能经插件后端写数据，绕过上面的角色检查。所以：

- 内核代理把请求转发给插件进程时，附带一个**用户凭证** `X-Regenic-User-Assertion`：内核签名，写明用户 ID、角色、插件 ID 和这次代理请求的 ID。
- 凭证绑定这一次代理请求：请求还没结束时可以多次使用（一次点击往往要写好几条），插件返回响应、或请求超过 60 秒，凭证就失效。
- 插件后端因为这次请求要写内核数据时，在调用 Extension Feed API 时带上这个凭证。内核同时检查插件权限和凭证里的角色，成员返回 403。
- 用户触发、但要稍后才执行的写入（例如「生成报告并发到群里」），插件在请求期间带着用户凭证向内核登记一个任务：
  - 内核记下发起人，返回一个**任务凭证**。它只绑定这个任务、这个插件和发起人，存在内核数据库里（多实例时所有实例都能验证）。
  - 插件稍后执行写入时带上任务凭证，不再带用户凭证。内核每次都按发起人在**那一刻**的角色校验；发起人被降级或删除后，写入返回 403，任务失败。
  - 插件把任务标记为完成时任务凭证失效；最长 24 小时后自动失效。
  - 用户凭证本身的有效期不延长。
- 不带凭证的写入是「插件以自己的身份写入」，例如后台定时任务。
  - `local` 形态只有一个用户（所有者），默认允许。
  - `server` 形态默认拒绝。所有者可以在插件详情里为单个插件打开「允许以插件身份写入」，确认框写明「这个插件可以不经用户身份直接写入，成员通过它触发的操作也会被执行」。
  - 每一次以插件身份的写入都写审计日志，记录插件 ID。
- 内核做不到的事要写清楚：插件代码在自己的进程里，它可以无视凭证、用自己的身份去写。上面的开关能保证的是，在 `server` 形态下没有被所有者授权的插件，写不进去。
- 旧插件（`extension_protocol: "1"`）不认识凭证，在 `server` 形态下只能读，除非所有者打开上述开关。

### 7.6 部署形态与调用者身份

内核不靠猜测判断自己是本地还是远程，而是看启动配置：

| 部署形态 | 判定 | 个人密钥的插件权限 |
|---|---|---|
| `local` | `REGENIC_KERNEL_MODE=local`，或未设置且只监听回环地址（`127.0.0.1`、`::1`） | 所有者 |
| `server` | `REGENIC_KERNEL_MODE=server`，或监听了任何非回环地址 | 验证个人密钥后可管理市场包；目录操作仅本机命令行 |

- 设置了 `local` 却监听非回环地址时，内核拒绝启动并报错，防止把所有者权限暴露到网络上。
- 只看监听地址不够：内核监听回环地址、前面再挂一个反向代理对外提供服务，也会被判成 `local`。因此 `local` 形态额外要求：
  - 请求的 `Host` 必须是 `127.0.0.1`、`localhost` 或 `[::1]` 加端口；
  - 请求不能带 `Forwarded`、`X-Forwarded-For`、`X-Forwarded-Host`、`X-Real-IP` 中的任何一个。
  不满足就返回 403，并在日志里提示「这台内核经过了代理，请设置 `REGENIC_KERNEL_MODE=server`」。
- 服务器部署文档要求显式设置 `REGENIC_KERNEL_MODE=server`，不依赖自动判定。
- `server` 的包写操作必须验证实际个人密钥；即使只监听回环、前接反向代理，也不能沿用通用个人 API 对无 Origin 请求的本机放行。
- 市场安装接口在解析来源后判断权限：npm 包可远程安装，目录源的拉取、构建、链接安装仍要求本机命令行。桌面提前提示目录限制，并从批量更新中排除；已安装目录源连接器仍可配置、启停和卸载。
- 需要重启的远程变更显示“变更已保存”，由核心机器上的管理员重启后刷新；桌面不调用本机重启接口。等待重启时仍可重新启用已停用的连接器。仅桌面管理的 `local` 核心沿用自动重启流程。
- 部署形态写进 `GET /v1/me/plugins` 的响应，桌面端据此显示「本机」或服务器地址，以及按钮是否可用。
- 兼容保留的旧写接口（`POST /v1/me/plugins/reload`、`/v1/me/connector-market/*` 的写操作）按 `/v1/admin/plugins/*` 的同一套规则鉴权，`server` 形态下个人密钥同样不能调用。

**本机命令行的身份**

- 内核每次启动时，在插件目录写一个只有内核运行用户能读的令牌文件 `.cli-token`（权限 0600，Windows 上只给当前用户 ACL）。内核退出时删除它。
- 命令行读取这个文件，带着它调用 `/v1/admin/plugins/*`，按所有者身份执行。读不到文件、或连不上内核时，命令行报错退出，**不会自动改成离线写盘**。原因可能是用户不同、内核正在启动、网络超时，这些情况下内核都可能还在运行。
- 这个令牌只接受来自回环地址、且不带代理转发头的请求。即使文件被复制到别的机器，从网络上发来的请求也会被拒绝。
- 确认内核没有运行、需要直接改插件目录时，必须显式使用离线模式，见第 12.7 节。

### 7.7 多实例部署

使用 Postgres 时，服务器可以运行多个内核实例共用一个数据库，由数据库锁选出一个实例跑后台任务（`background-leader.ts`）。插件代码在每个实例自己的磁盘上，连接器的配置、游标、队列却在共享数据库里。如果允许运行时在某一个实例上安装或回滚，就会出现实例之间版本不一致、迁移跑两遍、一个实例恢复快照覆盖另一个实例正在写的数据。

本期的规则：**多实例部署时插件是静态的**，插件版本跟着部署走，不在运行时改。

**判定**

- 每个内核启动后在数据库里登记自己（实例 ID、启动时间、心跳，每 10 秒一次，30 秒没有心跳视为下线）。sqlite 只能单实例，不登记。
- 同一数据库上有两个以上在线实例，或者设置了 `REGENIC_PLUGIN_MANAGEMENT=static`，插件管理进入**静态模式**。
- 静态模式下，`/v1/admin/plugins/*` 的写接口返回 409，提示「多实例部署请修改清单文件后重新部署」。界面上插件页只读，显示「插件由部署管理」。例外只有两类，都只接受所有者的本机命令行令牌：临时停用和恢复（见下文「紧急停用」），以及恢复数据快照（见下文「回退」）。
- 插件在部署时装好：构建镜像或实例启动脚本里执行 `regenic plugins sync --offline --non-interactive`，所有实例用同一份清单和 `lock`。

**数据迁移只跑一次**

代码在每个实例上，但数据只有一份，所以数据版本以数据库为准（第 10.5 节「数据版本记录」）：

- 实例加载插件前，比较代码的 `data_version` 和数据库里记录的值：
  - 相等：直接加载。
  - 代码更高：先拿数据库里这个插件的迁移锁（Postgres 会话锁），拿到后再读一次记录。仍然更高就按下面的步骤迁移；已经被别的实例迁过就直接加载。
  - 代码更低：不加载这个插件，状态为「数据版本高于代码，等待部署更新」。滚动部署时旧实例因此会自动停用这个插件，不会用旧代码写新格式的数据。

**迁移期间其他实例不碰这个插件的数据**

实例 A 迁移时，实例 B 上的旧代码看到的记录还是旧版本，判断为「相等」，会照常读写。只暂停同步不够，用户经 B 修改连接器配置，也会把旧格式写进迁移了一半的数据。所以：

1. A 拿到迁移锁后，在数据库里给这个插件写「迁移中」标记（插件 ID、A 的实例 ID、开始时间）。
2. 所有实例在读写某个插件的数据之前都检查这个标记：同步、发送队列、连接器配置的读写、插件设置、应用插件的 Feed API 写入。有标记时同步暂停，接口返回 503「插件数据正在更新」。实例可以缓存标记的状态，但最多缓存 5 秒。
3. A 写下标记后等 10 秒（超过缓存时间），确保所有实例都看到了标记，再做快照、执行 `up`。
4. `up` 成功后，在同一个数据库事务里更新数据版本记录并清除标记。从这一刻起，迁移才算完成，其他实例可以按新版本加载。

A 在迁移中途退出时，会话锁随进程释放，但标记还在，所有实例会一直停在 503。接管规则：

- 任何实例（不论代码新旧）发现标记属于一个心跳已过期的实例，就去拿迁移锁，拿到后：
  - 共享存储里有这次迁移的完整快照（有完成标记）：恢复快照（包括数据版本记录），清除标记。
  - 快照不完整或不存在：说明还没开始执行 `up`，数据没动过，删除半份快照，清除标记。
- 清除标记后，代码更高的实例按正常流程重新迁移。
- 标记还在就说明迁移没完成、没有实例按新格式读写过，所以这里恢复快照是安全的，和下面「迁移完成后不自动恢复」不冲突。

**插件数据放在共享存储上**

迁移中途换实例接管、手动恢复快照、主实例切换后继续运行应用插件，都要求所有实例看到同一份插件数据和快照。所以：

- 插件数据根目录可以用 `REGENIC_PLUGIN_DATA_ROOT` 指定，默认是 `{dataRoot}/extensions`。插件数据目录和 `.backups` 都在它下面。
- 多实例部署必须把它放在共享存储上。官方 Compose 已经为附件（`REGENIC_BLOB_ROOT`）挂了共享卷，部署文档示例把它设为附件卷下的 `extensions/`。
- 内核在多实例下检查它是否真的共享：每个实例在这个目录下写一个以自己实例 ID 命名的标记文件，并检查其他在线实例的标记文件是否可见。看不到时，这个实例不执行迁移（需要迁移的插件不加载），也不拉起应用插件，插件页和日志提示「插件数据目录不是共享存储」。不需要迁移的连接器照常运行。
- 单机部署（桌面本地内核）不受影响，默认路径不变。服务器部署目前没有应用插件（应用插件此前只在桌面端运行），所以服务器上不存在需要从旧路径搬过来的数据。

**回退**

- 启动保护（第 10.6 节）在单个实例上照常工作，但只退回**代码**。迁移已经完成（数据版本记录已更新）的，不自动恢复快照，改为隔离这个插件，因为其他实例可能已经在新格式上写了数据。
- 恢复数据快照只能由所有者在服务器命令行上执行 `regenic plugins restore <id> --backup <时间>`，执行前要求所有在线实例上的这个插件都已停用（先用下面的「紧急停用」）。只接受本机命令行令牌。

**紧急停用**

线上某个插件出问题时，改清单再重新部署太慢。静态模式下保留临时停用：

- 所有者在任一实例上执行 `regenic plugins disable <id>`（本机命令行令牌）。停用状态写进数据库，优先于清单里的 `enabled`，所有实例共用。
- 每个实例随心跳（10 秒内）读到这个状态并照第 10.3 节执行：连接器立即停调度、处理器立即停派发；应用插件由主实例停掉进程。代码卸载仍等下次重启。
- 每个实例在心跳里上报自己这些插件的运行状态。`restore` 据此判断是否所有在线实例都已停用。
- `regenic plugins enable <id>` 删除这个状态，插件按清单恢复。重新部署不会清除这个状态，插件页显示「所有者已临时停用」，避免部署后问题插件又自己跑起来。

**应用插件只在主实例上运行**

应用插件的数据虽然放在共享存储上，但应用插件本身不是为多个进程同时写同一份数据设计的。如果每个实例都拉起一份，它们会同时写同一个目录。所以：

- 多实例时，App Host 只在后台任务的主实例（`background-leader.ts` 选出的那一个）上拉起应用插件。
- 每个实例的心跳记录里带上自己的内部地址。非主实例收到 `/v1/me/plugins/{id}/app/*` 的请求，原样转给主实例，不在本机拉起插件。
- 主实例切换时，旧主实例一发现自己失去主实例身份就停掉应用插件。新主实例要等到旧主实例的心跳里不再上报任何正在运行的应用插件，或者旧主实例的心跳已注销、已过期，才拉起，避免两个进程同时写同一份数据。切换期间页面请求返回 503，页面显示「正在切换服务器」。

**凭证和日志放进数据库**

- 页面令牌、用户凭证的签名密钥存在数据库里，所有实例共用，哪个实例签发的都能在别的实例上验证。
- 用户凭证「请求结束即失效」的记录、任务凭证也写数据库，不只记在签发它的实例内存里。
- 多实例时审计日志和插件事件日志写进数据库，任何一个实例上的 `regenic plugins stats` 和审计查询看到的都是全部。

**滚动部署时的短暂只读**

实例正常停止时删除自己的心跳记录。但滚动部署时新旧实例会同时在线，实例异常退出时心跳也要 30 秒才过期，这段时间写接口会返回 409。这是预期行为，部署文档里要写明。

**以后**

由数据库保存期望状态、各实例自动跟进的动态管理放到 M4，本期不做。

---

## 8. 插件清单规范

### 8.1 文件与兼容

所有插件都是 npm 包，清单写在 `package.json` 的 `regenic` 字段里，这也是现有连接器已经在用的位置。npm 标准字段（`name`、`version`、`description`、`keywords`、`homepage`、`license`）直接复用，不在 `regenic` 里重复。

- **插件 ID = npm 包名**，例如 `@regenic/dingtalk-connector`、`@bioby/regenic-insights`。npm 的作用域天然对应发布者，私有仓库的包名也天然隔离。下文里的 `@regenic/...` 是目标命名，不是当前已发布的永久官方 scope；现网包在 `@regenicapi/...`，迁走时靠 `legacyIds` / `legacy_ids` 兼容。
- **插件版本 = npm 包版本**，必须是 SemVer。

为兼容存量，加载器按以下顺序读取，读到即停止：

1. `package.json` 的 `regenic` 字段，`manifest_version: 2`（新规范）。`engines.regenic` 是内核版本的 SemVer 范围；连接器协议写在 `engines.connector_protocol`。
2. `package.json` 的 `regenic` 字段，无 `manifest_version`（现有连接器）→ 自动映射为 `kind: connector`。现有加载器要求 `engines.regenic` 精确等于 `"1.0"`，这个值表示连接器协议 1.0，不是内核版本。新加载器继续接受这个精确值，并把它看成 `connector_protocol: "1.0"`、内核版本不限。新清单不要再把协议版本写进 `engines.regenic`。
3. `regenic-extension.json`（现有扩展）→ 自动映射为 `kind: app`；它的 `id`（如 `bioby.insights`）仍是应用的数据目录名。

存量插件不需要改任何文件即可出现在「已安装」列表中。已经通过现有连接器市场安装的目录迁移见附录 A。

### 8.2 字段

以「观测统计」为例，`package.json`：

```jsonc
{
  "name": "@bioby/regenic-insights",          // 插件 ID
  "version": "1.2.0",                          // 插件版本，SemVer
  "description": "按连接器、规则和 Agent 统计同步量、运行结果和耗时。",
  "keywords": ["regenic-plugin", "统计", "insights", "dashboard"],
  "homepage": "https://bioby.ai/regenic/insights",
  "license": "UNLICENSED",
  "files": ["src", "assets", "CHANGELOG.md"],

  "regenic": {
    "manifest_version": 2,
    "plugin": true,
    "kind": "app",                             // connector | executor | app | theme | language | recipe-pack | bundle
    "displayName": "观测统计",
    "displayNames": { "en": "Insights" },
    "publisher": { "name": "百拜科技", "url": "https://bioby.ai" },
    "icon": "assets/icon.png",
    "categories": ["analytics"],
    "changelog": "CHANGELOG.md",               // 本地目录安装时的更新说明来源
    "legacyIds": ["bioby.insights"],           // 旧 regenic-extension.json 的 id

    "engines": {
      "regenic": ">=0.9.0 <2.0.0",             // 内核版本范围
      "connector_protocol": "1.0",             // 仅 connector / executor（兼容旧写法 "regenic": "1.0"）
      "extension_protocol": "1",               // 仅 app：插件进程与内核之间的协议
      "page_bridge": "1"                       // 仅 app：插件页面与桌面端之间的接口版本（第 13 节）
    },

    "platforms": ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"],  // 可选；含原生模块时必填（第 8.6 节）

    "requirements": [                          // 外部前置条件（第 8.5 节）
      { "type": "node", "version": ">=20" }
    ],

    "plugin_dependencies": {                   // 依赖的其他插件（第 8.7 节）
      "@regenic/dingtalk-connector": "^0.2.0"
    },

    "data_version": 3,                         // 插件数据结构版本（第 10.5 节）
    "migrations": "./dist/migrations.js",

    "activation": ["onStartup"],
    "restart": "none",                         // none | reload_window | restart_kernel，可选，覆盖类型默认值

    "permissions": ["events:read", "network:loopback"],

    "contributes": {
      "pages": [{ "id": "main", "nav_label": "统计", "nav_labels": { "en": "Insights" }, "path": "/" }],
      "summaries": [{ "slot": "recipe", "path": "/summary/recipe" }],
      "subscribe": ["message", "conversation", "work_item", "work_run", "delivery", "recipe"],
      "settings": { "form_version": 2, "fields": [ /* 与连接器安装表单同一套规范 */ ] }
    },

    "runtime": {                               // 仅 app
      "start": { "command": "node", "args": ["src/main.mjs"] }
    }
  },
  "main": "./dist/index.js"                    // 仅 connector / executor，沿用 npm 的 main
}
```

### 8.3 各类型的 `contributes`

| 类型 | `contributes` 字段 | 说明 |
|---|---|---|
| connector | `drivers: string[]`，可选 `executors` | 导出名，与现有 `package.json.regenic.contributes` 相同 |
| executor | `executors: string[]` | 导出名 |
| app | `pages`、`summaries`、`subscribe`，可选 `settings` | 前三项与现有 `regenic-extension.json` 相同；`settings` 见下文 |
| theme | `themes: [{ id, label, mode: "light" \| "dark", tokens: "themes/dark.json" }]` | 令牌文件只允许设计变量，不允许任意 CSS |
| language | `locales: [{ locale: "ja", messages: "i18n/ja.json" }]` | |
| recipe-pack | `recipeTemplates: [{ id, file }]` | 导入为模板，不自动启用 |
| bundle | `plugins: ["@acme/private-crm-order", "@acme/private-crm-project"]` 或 `["./crm-order", "./crm-project"]` | 发布到 npm 时写包名和版本范围（等同于 npm 依赖）；目录交付时写子目录相对路径 |

**连接器类型和处理器类型的归属**

- 每个 `connector_type`、`executor_type` 只能由一个插件注册。内置插件先注册，其余按插件 ID 的字典序加载。后加载的插件若注册了已被占用的类型，这个插件整体加载失败，状态写明「类型 xxx 已由 yyy 注册」。不允许部分注册。
- 连接实例在创建时记录 `plugin_id`。备份、禁用、卸载、迁移都按 `plugin_id` 找到属于这个插件的实例，不按类型名推断。
- 存量实例没有 `plugin_id`：升级后首次启动，按当时注册该类型的插件补写。找不到注册者的实例标记为「插件缺失」，保留数据，不参与同步。
- 插件在新版本里去掉了某个类型，而这个类型下仍有实例：更新被拒绝，提示先删除这些实例。

**插件设置 `settings`**：任何类型的插件都可以声明一个插件级设置表单，使用与连接器安装表单相同的 `form_version: 2` 规范（字段、校验、密钥字段存钥匙串）。设置值由内核保存，插件通过接口读取，变更时内核通知插件。详情面板的「配置」页签统一展示：

- connector / executor：插件级设置（如有）+ 连接实例列表。
- app：插件级设置，例如统计模块的统计口径、刷新频率。

这样插件不用各自在页面里做设置界面，管理员也能在一个地方看到所有插件的配置。

### 8.4 权限声明

清单声明权限，安装确认框按人话展示。执行力度按运行方式区分，界面要如实说明，不能把做不到的检查标成「已强制执行」：

- **app 类，访问令牌管得住的部分。** 令牌只用于插件进程调用 Extension Feed API。`events:read`、`events:write` 按声明签发，没声明的写接口直接拒绝。写入还要满足用户身份规则：带用户凭证的按该用户角色校验，不带凭证的按「以插件身份写入」处理（第 7.5 节）。`contributes.subscribe` 和权限取交集：两边都声明了的事件类型才能订阅。`secrets` 若声明了，令牌只能读取这个插件自己的连接凭据。
- **app 类，本期强制不了的部分。** `filesystem`、`network:internet`、`network:loopback`、`process:exec` 描述的是进程自己的行为，访问令牌限制不到。本期没有进程沙箱。这四项在界面上标「声明，未强制」，安装确认框写明「插件进程可以自行访问文件、网络和命令」。
- **theme、language、recipe-pack：无代码**，不涉及权限。
- **connector / executor：只能声明，无法强制。** 它们运行在内核进程内，确认框固定提示「在 Regenic 内核进程中运行，可访问内核内的所有数据」。

| 权限 | 展示文案 |
|---|---|
| `events:read` | 读取会话、消息和运行记录 |
| `events:write` | 写入消息、发送回复 |
| `secrets` | 读取你在连接器里填写的账号凭据 |
| `network:internet` | 访问外部网络 |
| `network:loopback` | 仅访问本机 |
| `filesystem` | 读写本机文件 |
| `process:exec` | 调用本机命令行工具（如 `dws`、`lark-cli`） |
| `in_kernel` | 在 Regenic 内核进程中运行（connector / executor 自动带上） |

### 8.5 外部前置条件 `requirements`

很多连接器依赖插件之外的东西，例如钉钉连接器依赖本机装好 `dws` 并已登录。清单用 `requirements` 声明，安装前和运行中都检查：

```jsonc
"requirements": [
  {
    "type": "command",                      // node | env | service | command | check
    "name": "dws",
    "version": ">=1.0.71",                  // 内核固定执行 dws --version
    "install_url": "https://open.dingtalk.com/…",
    "hint": "安装钉钉工作台命令行工具"
  },
  {
    "type": "check",
    "id": "dws.auth",                       // 引用内核登记的检查项，插件不能写参数
    "hint": "在终端执行 dws auth login 登录"
  }
]
```

- 安装确认框列出前置条件和当前检查结果（✓ 已满足 / ✗ 未满足 + 安装指引）。未满足时允许继续安装，但提示「装完后需要先完成这些步骤才能使用」。
- 详情面板显示前置条件的实时状态；连接器配置向导的第一步也是这项检查。
- 检查在内核所在机器上执行。远程内核时，提示是给服务器管理员看的。

**插件不能指定要执行的参数**

禁止 shell 和绝对路径，只能限制调用形式，不能保证检查是只读的：插件照样可以写 `["rm", "-rf", "..."]`，而检查发生在用户确认安装之前。所以插件清单里的检查只能引用内核认识的检查项，由内核决定执行什么：

| `type` | 插件可以写的字段 | 内核实际做什么 |
|---|---|---|
| `node` | `version` | 和内核进程自己的 Node 版本比较，不启动任何程序 |
| `env` | `name`，可选 `equals` | 只读环境变量（名字须匹配 `[A-Z_][A-Z0-9_]*`），不执行命令 |
| `service` | `port` | 只对 `127.0.0.1` 的这个端口做 TCP 连接，超时 5 秒，不发 HTTP |
| `command` | `name`、`version` | 在 `PATH` 里找到名为 `name` 的程序，只用固定参数 `--version` 执行。`name` 不能含 `/`、`\`、`..`，不能是 shell。取标准输出第一处 `x.y.z` 和 `version` 比较 |
| `check` | `id` | 执行内核或部署方登记过的检查项，见下文 |

- 任何类型都不接受插件自带的命令参数数组。
- 「已登录」这类需要特定参数的检查，必须是登记过的检查项。内核内置一份（例如 `dws.auth`：执行 `dws auth status`，退出码为 0 视为满足），部署方可以在 `REGENIC_REQUIREMENT_CHECKS` 指向的文件里追加。这份文件由部署方维护，插件改不了它。
- 插件引用了一个没有登记的 `id`：不执行任何程序，界面只显示插件写的 `hint` 和 `install_url`，状态为「无法自动检查」。
- 所有检查都不经过 shell，超时 5 秒。

### 8.6 原生模块与平台 `platforms`

依赖安装使用 `--ignore-scripts`，原生模块的编译和预编译包下载都不会执行。因此：

- 含原生模块的插件，必须把对应平台的预编译产物直接打进包里（或拆成按平台发布的可选子包），并在清单写 `platforms`。
- 原生模块必须与内核所用的 Node.js 版本匹配。内核随版本固定 Node 主版本，市场 JSON 的版本信息里写明 `node_abi`。
- 市场按「内核所在机器」的平台和 Node 版本过滤：不匹配的版本显示「不支持这台机器的系统」，不能安装。
- 不写 `platforms` 视为纯 JavaScript 插件，所有平台可用；安装时若检测到包内有 `.node` 文件而未声明平台，拒绝安装。
- 按平台发布时，每个平台是市场里的一条版本记录（自己的 `platforms`、`integrity`），安装器只下载匹配的那一条。
- 安装器不会再去仓库拉取 `optionalDependencies`。`package.json` 里列出的可选依赖如果没有已经打进 tarball，拒绝安装。原生模块必须在发布时放进对应平台的包里。

### 8.7 插件间依赖 `plugin_dependencies`

插件可以声明依赖其他插件及版本范围，例如「CRM 看板」依赖「CRM 订单连接器」：

- **安装**：依赖未安装时，确认框一并列出「将同时安装」；依赖版本不满足时，列出「将同时更新」，并合并生效方式。
- **激活**：依赖未就绪（未安装、已禁用、加载失败）时，本插件不激活，状态显示「等待依赖：CRM 订单连接器」。
- **禁用 / 卸载**：被其他插件依赖时，确认框提示「以下插件依赖它，将一并停用：CRM 看板」。
- **更新**：新版本不满足依赖方的版本范围时，阻止更新并说明原因。
- 插件之间不共享代码，只表达「需要对方在运行」。跨插件的数据交互仍通过内核接口进行。
- 安装计划会递归展开传递依赖，展平后一起确认。有循环依赖时，市场生成脚本和安装器都拒绝整份计划。
- 每一个依赖都要能落到一个来源：优先级胜出的市场条目、已经安装的版本，或同一次安装里的目录插件。找不到来源时，整次安装失败，错误里写明缺的是哪个插件 ID，不留下装了一半的结果。
- 依赖从哪个仓库下载，跟胜出的那条市场条目走。版本范围必须能被一条同时满足引擎和平台要求的市场版本满足。

### 8.8 激活事件 `activation`

市场页面不执行插件代码。代码什么时候加载，只看 `activation`：

| 事件 | 何时加载 |
|---|---|
| `onStartup` | 内核启动、启动保护已经选定版本之后 |
| `onConnectorInstall` | 用户为这个连接器新建一条连接实例时。它是附加事件，不代替 `onStartup` |
| `onPageOpen` | 有客户端打开这个应用插件的页面时 |
| `onEvent:<kind>` | 内核要投递这种事件、而插件进程还没在跑时，先拉起再投递。仅 app |

默认值：connector / executor 是 `["onStartup"]`，因为同步不能等用户打开某个页面；app 是 `["onPageOpen"]`；theme、language、recipe-pack 没有代码，不填 `activation`。

connector / executor 的 `activation` 必须包含 `onStartup`，其他事件只能附加。app 可以改成 `onStartup`，表示它需要常驻。不满足时加载器拒绝这份清单。

---

## 9. 市场数据源

### 9.1 抽象接口

客户端只依赖下面的接口，数据源可以是本地 JSON、HTTPS JSON 或后端 API：

```ts
interface CatalogSource {
  id: string;                 // "official" | "acme-private" ...
  label: string;
  search(query: CatalogQuery): Promise<CatalogPage<CatalogPluginSummary>>;
  get(id: string): Promise<CatalogPlugin | null>;
  versions(id: string): Promise<CatalogVersion[]>;
}

interface CatalogQuery {
  q?: string;                 // 名称、关键词、发布者模糊匹配
  kind?: PluginKind[];
  category?: string;
  page?: number;
  page_size?: number;
}
```

- `JsonCatalogSource`：一次拉取整份 JSON，本地做搜索、过滤、分页。适合第一期，条目在几百个以内。
- `ApiCatalogSource`：把 `CatalogQuery` 原样转成 HTTP 查询参数。第二期上线。
- 两种实现返回同一个模型，UI 和安装器不感知差异。

### 9.2 市场 JSON（format 2）

市场 JSON 只记录**收录了哪些插件、展示什么、哪个版本可装**，不记录下载地址。包从哪个 npm 仓库下载，由 `registry` 指向的仓库配置决定（第 9.3 节）。

```jsonc
{
  "format": 2,
  "title": "Regenic Marketplace",
  "updated_at": "2026-12-10T06:00:00Z",
  "registries": {
    "npm": "https://registry.npmjs.org/"         // 本索引引用的仓库 ID → 默认地址；客户端可按 ID 覆盖
  },
  "featured": ["@regenic/dingtalk-connector", "@bioby/regenic-insights"],
  "categories": [
    { "id": "messaging", "label": "即时通讯" },
    { "id": "crm", "label": "CRM" },
    { "id": "analytics", "label": "统计分析" },
    { "id": "appearance", "label": "外观" }
  ],
  "plugins": [
    {
      "id": "@regenic/dingtalk-connector",
      "kind": "connector",
      "name": "钉钉",
      "publisher": { "id": "regenic", "name": "Regenic", "official": true },
      "summary": "以登录用户身份同步并回复指定的钉钉群聊和单聊。",
      "description_md": "…（受限 Markdown）…",
      "icon_url": "https://cdn.regenic.ai/plugins/dingtalk/icon.png",
      "categories": ["messaging"],
      "keywords": ["dingtalk", "钉钉", "IM"],
      "homepage": "https://github.com/regenic-ai/dingtalk-connector",
      "versions": [
        {
          "version": "0.2.0",
          "published_at": "2026-12-09T10:00:00Z",
          "channel": "stable",                         // stable | beta
          "engines": { "regenic": ">=0.9.0", "connector_protocol": "1.0" },
          "restart": "restart_kernel",                 // 该版本相对上一版本的生效方式
          "changelog_md": "### 新增\n- 支持发送图片和文件\n\n### 修复\n- 同一张图片不再重复显示",
          "permissions": ["events:read", "events:write", "secrets", "process:exec"],
          "requirements": [{ "type": "command", "name": "dws", "version": ">=1.0.71" }],
          "data_version": 2,                           // 与上一版本不同即表示需要数据迁移
          "rollback": "safe",                          // safe | backup_required | blocked（第 10.5 节）
          "size_bytes": 412000,
          "registry": "npm",                           // 仓库 ID；内置插件写 "bundled"
          "integrity": "sha512-…",                     // npm dist.integrity
          "contributes": { "drivers": ["dingtalkChatDriver"] }
        }
      ]
    },
    {
      "id": "@bioby/regenic-insights",
      "kind": "app",
      "name": "观测统计",
      "publisher": { "id": "bioby", "name": "百拜科技", "official": false },
      "summary": "连接器、规则和 Agent 的运行统计。",
      "categories": ["analytics"],
      "keywords": ["统计", "insights"],
      "legacy_ids": ["bioby.insights"],
      "versions": [
        {
          "version": "1.0.0",
          "published_at": "2026-12-01T00:00:00Z",
          "channel": "stable",
          "engines": { "regenic": ">=0.9.0", "extension_protocol": "1", "page_bridge": "1" },
          "platforms": null,                           // null 表示纯 JavaScript，所有平台可用
          "restart": "none",
          "changelog_md": "首个版本。",
          "permissions": ["events:read", "network:loopback"],
          "registry": "npm",
          "integrity": "sha512-…"
        }
      ]
    }
  ]
}
```

要点：

- **每个版本都必须有 `changelog_md`**，市场生成脚本缺少时直接失败。生成脚本默认从包内 `CHANGELOG.md` 中截取对应版本的段落，运营也可以在 JSON 里手工覆盖。
- **兼容性字段**：`engines`、`platforms`、`node_abi`、`requirements`、`plugin_dependencies` 与包内清单一致，生成脚本会核对。市场据此在列表里直接标出不兼容的版本，不必下载包。
- **下载只走 npm 协议**：
  - `registry` 是仓库 ID，对应公共 npm 或企业私有 npm 仓库（Verdaccio、Nexus、JFrog Artifactory、GitHub Packages 等任何兼容 npm 协议的仓库）。
  - 安装器按包名 + 精确版本向该仓库查询元数据，校验 `integrity` 与市场 JSON 一致后再下载，沿用现有连接器市场的校验和暂存逻辑。
  - `bundled`：随 Regenic 安装包自带（例如内置主题），只用于展示和启用，不下载。
  - 不支持任意 URL 下载。这样所有插件的版本、依赖、完整性、私有鉴权都走同一套 npm 机制，不用为 app、theme 另造一套 tarball 发布流程。
- `restart` 写在版本上，因为同一个插件不同版本的影响可能不同（例如某版本改了数据库结构）。
- 现有 `market/connectors.json`（format 1）由适配器自动转换为 format 2：`kind` 取 `connector`，`registry` 取 `npm`，`changelog_md` 缺省显示「发布者未提供更新说明」。

### 9.3 数据源与 npm 仓库配置

市场数据源（看什么）和 npm 仓库（从哪装）是两件独立的配置。

**市场数据源**

- 默认数据源：官方 `https://…/market/plugins.json`。
- 用户可在「插件源管理」中添加企业私有源（HTTPS JSON 或 API 地址 + 访问令牌）。
- 部署方可用环境变量 `REGENIC_MARKET_SOURCES`（JSON 数组）预置或锁定数据源；锁定后用户不能增删。
- 现有 `REGENIC_CONNECTOR_MARKET_INDEX_URL` 继续生效，映射为一个 format 1 源。
- 多源同 `id` 时只保留一个。优先级从高到低：`REGENIC_MARKET_SOURCES` 里按数组顺序排列的部署锁定源，然后是用户后来添加的源（按添加顺序），最后是内置官方源。先出现的胜出，详情页显示胜出的来源；落败的重复条目不出现在搜索结果里。用户不能用自己加的源覆盖被锁定的源。

**npm 仓库**

- 默认只有公共 npm（`https://registry.npmjs.org/`）。
- 企业可以添加私有仓库，并按作用域路由，与 `.npmrc` 语义一致：

  ```json
  {
    "registries": {
      "npm": { "url": "https://registry.npmjs.org/" },
      "acme": { "url": "https://npm.acme.com/", "scopes": ["@acme"], "auth": "keychain:regenic-npm-acme" }
    }
  }
  ```

- 私有仓库凭据存在内核所在机器的系统钥匙串或密钥文件中，不写进清单文件和市场 JSON，界面上只显示「已配置」。
- 部署方可用 `REGENIC_NPM_REGISTRIES` 预置仓库。
- 内核所在机器上的 `.npmrc` 只用来补充凭据，不参与作用域路由：
  - 作用域走哪个仓库，只看 Regenic 的仓库配置（`REGENIC_NPM_REGISTRIES`、界面配置、清单文件的 `registries`）。`.npmrc` 里的 `@scope:registry=` 被忽略。
  - 未配置作用域的包一律走公共 npm。`.npmrc` 里的默认 `registry=` 也被忽略。
  - 凭据查找顺序：钥匙串或密钥文件里的 Regenic 凭据，然后是 `.npmrc` 里与该仓库地址完全一致的那一条。
  - 安装器调用 `npm` 安装运行依赖时，传入内核生成的临时 `.npmrc`，不读取用户目录下的那一份。
- 一个私有 npm 仓库加一个私有市场 JSON，就构成了企业自己的完整插件市场。

### 9.4 后续切换到 API

API 契约与 JSON 模型一一对应，切换只改数据源配置：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/marketplace/plugins?q=&kind=&category=&page=&page_size=` | 搜索、分页 |
| GET | `/v1/marketplace/plugins/{id}` | 详情（不含全部历史版本） |
| GET | `/v1/marketplace/plugins/{id}/versions` | 版本与更新说明 |
| POST | `/v1/marketplace/updates` | 入参：已安装 `[{id, version}]`；返回可更新列表，用于批量检查更新 |
| GET | `/v1/marketplace/featured` | 首页推荐 |

---

## 10. 安装、运行与生效

### 10.1 插件目录布局

插件目录在**内核所在的机器**上。本地内核就是用户电脑；远程内核就是服务器。

```text
~/.regenic/plugins/                         # 可被 REGENIC_PLUGIN_DIR 覆盖
├── regenic-plugins.json                    # 插件清单文件：期望安装的插件与版本（第 12.6 节）
├── state.json                              # 实际状态：启用/禁用、当前版本、来源、待重启项
├── boot.json                               # 启动尝试与稳定期内的变更（第 10.6 节）
├── journal/                                # 版本切换的变更日志（见下文）
├── .kernel.lock                            # 内核运行锁
├── .commit.lock                            # 提交锁
├── .staging/                               # 下载与校验中的临时目录
├── .trash/                                 # 待重启后删除的旧版本
├── @regenic__dingtalk-connector/
│   ├── 0.1.0/                              # 正在运行的版本
│   ├── 0.2.0/                              # 已下载，待重启后才生效
│   └── current -> 0.1.0                    # 只指向正在运行的版本（Windows 上用 current.json 代替符号链接）
└── @bioby__regenic-insights/
    └── 1.0.0/
```

`regenic-plugins.json` 是「想要什么」，`state.json` 是「实际装了什么」。两者不一致时，插件页显示差异，并提供「按清单对齐」。「从目录安装」的链接记录也放在 `state.json` 的 `source` 里，不再单独维护 `links.json`。

`state.json` 示例：

```json
{
  "plugins": {
    "@regenic/dingtalk-connector": {
      "version": "0.1.0",
      "enabled": true,
      "source": { "type": "npm", "registry": "npm", "catalog": "official" },
      "integrity": "sha512-…",
      "installed_at": "2026-12-10T06:10:00Z",
      "pending": { "action": "update", "to": "0.2.0", "restart": "restart_kernel" }
    },
    "@acme/private-crm": {
      "version": "0.3.1",
      "enabled": true,
      "source": { "type": "npm", "registry": "acme" }
    },
    "@acme/acme-dashboard": {
      "version": "0.1.0",
      "enabled": true,
      "source": { "type": "directory", "path": "/opt/acme/regenic-plugins/acme-dashboard", "mode": "link" }
    }
  }
}
```

`version` 是正在运行的版本，`current` 只指向它。`pending.to` 是已经下载、还没生效的版本。需要重启的更新在启动被确认稳定之前，不改 `version`，也不移动 `current`。稳定期（第 10.6 节）过去之后，才把 `version` 改成 `0.2.0`、把 `current` 指向 `0.2.0`，并删掉 `pending`。

插件目录下有两把锁，作用不同：

- **内核运行锁** `.kernel.lock`：内核从启动到退出一直持有。离线模式的命令行必须先拿到它才能动插件目录，拿不到就说明内核在运行，命令行报错退出。内核启动时也要拿这把锁：持有者写在锁文件里（内核或离线命令行）。持有者是离线命令行时，内核等它结束再启动；持有者是另一个内核时，报错退出。这把锁保证「内核在运行」和「离线改目录」不会同时发生，也保证一个插件目录只被一个内核使用。
- **提交锁** `.commit.lock`：每次提交时短暂持有，用来排开运行中内核里的多个任务。

写 `state.json`、移动版本目录、写 `regenic-plugins.json` 都在提交锁内进行。

- 锁只在提交阶段持有：重新读取 `state.json`、把 `.staging` 里已经校验好的目录移进版本目录、写两个文件。下载、校验、解包、安装运行依赖都在锁外进行，每个任务用自己的 `.staging/{任务 ID}/`。
- 提交时重新读一次状态。若在下载期间同一个插件已被别的任务改过（版本或 `pending` 变了），这次提交放弃，任务失败并提示「插件状态已变化，请重试」，不覆盖对方的结果。
- 锁被占用时，后来的提交最多等 30 秒，超时返回 409。提交阶段只做本地文件操作，正常情况下不会接近这个时间。
- 两把锁都用操作系统的文件锁（`flock` / `LockFileEx`），进程退出时由系统释放，不靠 PID 判断持有者是否还活着。

**变更日志与崩溃恢复**

一次版本切换要改好几处：版本目录、`current`、`state.json`、`regenic-plugins.json`、数据快照、`boot.json`。它们不可能一次原子写完，中途退出后必须能判断该继续还是该撤回。因此每次切换先写一条变更日志 `journal/{变更 ID}.json`，再按固定顺序推进，每推进一步就更新日志里的阶段：

| 阶段 | 已经完成的事 | 内核下次启动看到这个阶段时 |
|---|---|---|
| `staged` | 新版本目录就位，写了 `pending` | 数据还没动过。删除没有完成标记的半份快照（快照写到一半时退出），等正常的启动流程处理 |
| `snapshotted` | 数据快照已完整写出（快照最后写一个完成标记）；`up` 可能已经开始 | 恢复快照（`up` 可能执行了一半），回到 `staged` |
| `migrated` | `up` 执行成功，数据版本记录已更新 | 恢复快照，回到 `staged`（按启动保护规则决定是否重试） |
| `loaded` | 新代码已加载，进入稳定期 | 由第 10.6 节第 5 步决定：要退回这个插件，就恢复快照、回到 `staged`；不退回（退出不计入失败，或失败归到了别的插件），数据保持迁移后的样子，下次启动直接加载新代码，稳定期重新计算 |
| `committing` | 稳定期已过，开始提交 | 继续提交：改 `current` 和 `version`、删 `pending`、写清单文件，然后进入 `done` |
| `done` | 全部完成 | 删除日志，清理旧快照 |

- 稳定期过后，先把日志推进到 `committing`，再改 `current`、`version`，最后才清 `boot.json` 里这一项。顺序颠倒会出现「启动记录已清、版本还没提交」，下次启动既不会回退也不会提交。
- 上一次退出是否计入失败，按第 10.6 节「哪些退出计入失败」判断，和变更日志停在哪个阶段无关。单机部署时，`snapshotted`、`migrated` 两个阶段不论是否计入失败都恢复快照，之后由第 10.6 节决定是否重新迁移，这样做总是安全的；只有 `loaded` 阶段要看第 10.6 节第 5 步的结论。
- 多实例部署以第 7.7 节为准：数据版本记录一旦更新（`migrated` 及之后），其他实例可能已经按新格式读写，不再自动恢复快照，需要退回时改为隔离。记录更新之前（`snapshotted`）照常恢复。
- 应用插件的热更新使用同一套日志和阶段（第 10.5 节）。
- 每一步都是可重复执行的：重复执行一次和执行一次结果相同。恢复过程本身再崩溃，下次照日志继续即可。
- 推进顺序固定为：写完快照和完成标记 → 日志进入 `snapshotted` → 执行 `up` → 更新数据版本记录 → 日志进入 `migrated`。任意两步之间退出，按上表恢复快照都能回到迁移前的状态；在 `snapshotted` 时恢复一份 `up` 还没开始的快照，结果和不恢复相同。
- 「恢复快照」在本文任何地方都包括数据版本记录（第 10.5 节）和发送队列对账，不只恢复文件和数据库行。
- 离线模式只会产生 `staged` 阶段的日志。

插件自己的运行数据不放在插件目录。应用插件的文件放在**插件数据目录** `{插件数据根目录}/{id}`；插件数据根目录默认是 `{dataRoot}/extensions`，可以用 `REGENIC_PLUGIN_DATA_ROOT` 改到别处（第 7.7 节）。下文写 `{dataRoot}/extensions/{id}` 的地方都指默认位置。连接器的配置、游标和待发送队列在内核数据库里，凭据在内核所在机器的钥匙串或密钥文件里。卸载重装和数据目录迁移都不丢这些数据。应用进程的数据目录仍由扩展清单里的 `id` 决定。观测统计的扩展 ID 仍是 `bioby.insights`，内核启动时不搬 `{dataRoot}/extensions/bioby.insights`。

### 10.2 安装状态机

```mermaid
stateDiagram-v2
  [*] --> Available
  Available --> Downloading: 点击安装
  Downloading --> Verifying
  Verifying --> Failed: 完整性 / 清单 / 兼容性校验失败
  Verifying --> Staged: 校验通过
  Staged --> Activating: 生效方式为 none 或首次安装的连接器
  Staged --> PendingRestart: 生效方式需要重启
  Activating --> Running: 进程健康检查或注册成功
  Activating --> Failed: 启动或注册失败，自动回退上一版本
  PendingRestart --> Activating: 用户重启 Regenic
  Running --> Disabled: 禁用
  Disabled --> Activating: 启用
  Running --> Staged: 更新到新版本
  Running --> PendingRemoval: 卸载（需重启的类型）
  Running --> [*]: 卸载（无需重启的类型）
  PendingRemoval --> [*]: 重启后删除目录
  Failed --> Available: 用户重试或放弃
```

安装流程（以市场安装为例，全部在内核中执行，桌面端只发起请求并轮询任务状态）：

1. 用户点击「安装」，弹出确认框：版本、发布者、权限、外部前置条件检查结果、将同时安装或更新的依赖插件、是否需要重启、包大小、安装到哪台机器（本机 / 服务器地址）。
2. 内核按包名找到对应 npm 仓库，查询精确版本的元数据，核对 `dist.integrity` 与市场 JSON 一致。
3. 下载 tarball 到 `.staging/{id}-{version}/`，校验 SHA-512。
4. 解包（只允许普通文件和目录，拒绝路径越界与链接，沿用现有安装器规则）。
5. 读取包内清单，核对 `name`、`version`、`kind`、`contributes` 与市场条目一致；核对 `engines`、`platforms`、`node_abi` 与这台内核匹配；包内有 `.node` 文件但未声明平台时拒绝。
6. 有运行依赖时，用 `npm --ignore-scripts` 从同一组仓库安装生产依赖（沿用现有规则）。依赖中出现需要编译的原生模块时拒绝，并提示插件作者改用预编译包。
7. 原子移动到 `{id}/{version}/`。无需重启的变更立刻把 `current` 和 `state.json` 的 `version` 指到新版本。需要重启的变更只把新版本放进版本目录，写上 `pending`，`current` 和 `version` 保持旧版本不动。两种情况都更新 `regenic-plugins.json`（第 12.6 节规定何时写回）。
8. 按类型和生效方式激活：
   - `app`：App Host 只拉起这一个插件进程，健康检查通过后通知桌面端，侧边栏出现新页面。
   - `connector` / `executor` 首次安装：热注册新类型（复用现有 reload 流程），提示「去配置」。
   - `theme`：主题列表立即出现，可直接切换。
   - 其他需要重启的：进入「待重启」。
9. 激活失败时自动切回上一版本（首次安装则标记失败），保留错误日志，详情页可查看。需要重启内核才激活的变更，失败处理见第 10.6 节「启动保护」。

安装任务状态持久化在插件目录中。桌面端断开或刷新后重新连上内核，可以继续看到进度（沿用现有连接器市场的任务恢复逻辑）。内核启动时，把没有提交的任务标记为「已中断」，并清理它们的 `.staging` 目录。

**撤销待生效的变更**

还没重启、只写在 `pending` 里的变更可以撤销：

- 已安装页和更新页的「重启后生效」项提供「取消」。命令行是 `regenic plugins cancel <id>`。
- 撤销只删除 `pending` 和那个尚未生效的版本目录。`current`、`version` 本来就没动，数据也没迁移过，所以不涉及回滚。
- 对一个带 `pending` 的插件再发起更新：用新的目标版本替换 `pending.to`，旧的待生效版本目录被删掉。
- 对一个带 `pending` 的插件发起卸载：先撤销 `pending`，再按正常卸载流程处理。
- 待生效变更被撤销后，横幅和待重启列表里同步去掉这一项。

**卸载时的数据**

卸载默认只删代码，保留数据，方便以后重装继续使用：

- 卸载确认框提供两个选项：「保留数据」（默认）和「同时删除数据」，并显示数据大小。
- 「同时删除数据」会删除 `{dataRoot}/extensions/{id}`（含 `.backups`）、插件设置，以及钥匙串里属于这个插件的凭据。连接器的连接实例在卸载前已经要求删除，这里不再涉及。
- 命令行：`regenic plugins uninstall <id>` 保留数据，加 `--purge-data` 同时删除。
- 保留下来的数据在已安装页的「已卸载但保留数据」分组里列出，可以单独删除。同一插件 ID 重新安装时直接复用。
- 远程内核上，「同时删除数据」和单独删除保留数据只有所有者能做；管理员只能卸载并保留数据。审计日志记录是否删除了数据。

### 10.3 生效方式与重启

每个变更的生效方式取以下两者中更强的一个：类型默认值，以及版本或清单声明的 `restart`。

| 类型 | 首次安装 | 更新 / 回滚 | 禁用 / 卸载 |
|---|---|---|---|
| connector / executor | 无需重启（热注册） | 重启内核 | 禁用：调度立即停止，代码等重启内核后才卸载。卸载：重启内核，且必须先删除该连接器下的所有连接实例（沿用现有规则） |
| app | 无需重启 | 无需重启（只重启该插件进程） | 无需重启 |
| theme | 无需重启 | 无需重启 | 无需重启（若正在使用则回落默认主题） |
| language | 刷新窗口 | 刷新窗口 | 刷新窗口 |
| bundle | 取所含插件中最强的要求 | 同左 | 同左 |

强度顺序：`none` < `reload_window` < `restart_kernel`。

插件全部由内核管理，桌面主进程不加载任何插件代码，所以不存在「必须重启整个桌面应用」的情况。界面上统一叫「重启 Regenic」，实际执行的是最小范围（由 Restart Coordinator 计算）：

- `reload_window`：刷新渲染窗口，约 1 秒。
- `restart_kernel`：重启内核，窗口保留并显示「正在重启内核…」，完成后自动恢复当前页面。约 10–20 秒。这是连接器更新最常见的情况。
  - 本地内核：桌面端守护进程停止并重新拉起内核。
  - 远程内核：内核请求服务器上的进程守护（systemd、Docker 重启策略、`regenic serve`）重启自己；没有守护进程时，界面提示「需要服务器管理员重启内核」，并显示待生效的插件。

重启前检查：如果有正在运行的 Agent 任务或正在发送的消息，提示「有 N 个任务正在运行，重启会中断它们」，并提供「等任务结束后自动重启」。远程内核还会提示「重启会影响所有连接到这台服务器的用户」。

**禁用连接器时，已有连接实例的行为**

禁用不要求先删除连接实例。生效分成两段，避免「等重启」和「立刻停同步」各说各的：

- 禁用前确认框列出受影响的连接实例数量，以及待发送消息数量。
- 用户确认后立即停调度：这些实例进入「已暂停（插件已禁用）」，不再拉取、不再发送。旧代码还在进程里，但调度器不再调用它。同步游标、配置、凭据全部保留。
- 代码卸载仍要等重启内核。重启完成前，插件页状态是「已暂停，重启后卸载模块」。
- 待发送的消息不丢弃、不重试，保留在队列中，界面上标记「插件已禁用，暂未发送」。
- 规则如果依赖这些实例回复消息，运行时按「回写目标不可用」处理，不报错退出。
- 重新启用后，实例从保存的游标继续同步，排队消息按原顺序发送；超过 24 小时的排队消息先让用户确认再发。
- 卸载仍要求先删除所有连接实例，删除前提示可以导出配置。

**禁用或更新处理器时，正在运行的任务**

处理器（如 Cursor Agent、GitHub Copilot）同样运行在内核进程里，变更前要先处理在跑的任务：

- 禁用确认后立即停止派发：新任务不再交给这个处理器，规则匹配到时按「处理器不可用」排队等待，不报错退出。
- 已经在跑的任务默认继续跑完。重启内核会中断任务，因此默认走「等任务结束后自动重启」（第 10.3 节重启前检查）。
- 用户选择「立即重启」时，在跑的任务被标记为「已中断（插件变更）」。重新启用后，这些任务按处理器自己的 `resume` 能力恢复；不支持恢复的，保留为已中断，由用户手动重跑。
- 处理器的更新同样只写 `pending`，生效时机和任务处理规则与禁用一致。

### 10.4 重启提示的 UX

- 产生待重启项后，插件页顶部和应用全局顶栏出现横幅：

  > 有 2 个插件更新需要重启 Regenic 后生效：钉钉 0.2.0、CRM 订单 0.4.0。　**[立即重启]**　稍后

- 「稍后」后横幅收起为顶栏上的小圆点，不再打扰；下次启动时自动应用。
- 「已安装」列表中，待重启的插件显示状态标签「重启后生效」。
- 多个待重启项合并成一次重启，不逐个弹窗。

### 10.5 插件数据迁移与回滚

插件更新可能改变它自己保存的数据，例如连接器配置结构、同步游标格式、统计模块的本地库。只回滚代码而不处理数据，会让旧代码读到新格式的数据。

**声明**

- 清单里的 `data_version` 是插件数据结构版本，整数，只增不减。代码版本变化而数据结构不变时，`data_version` 不变。
- `migrations` 指向迁移模块，导出 `up(from, to, ctx)`，可选导出 `down(from, to, ctx)`。`ctx` 只提供该插件自己的数据：连接实例配置、游标、插件设置、`{dataRoot}/extensions/{id}` 目录。
- 市场 JSON 的每个版本写明 `rollback`：
  - `safe`：数据结构未变，或提供了 `down`，可以直接回滚。
  - `backup_required`：回滚只能恢复升级前的备份，升级后新产生的数据会丢失。
  - `blocked`：不可回滚，例如外部系统已经按新格式写入。

**数据版本记录**

内核在自己的数据库里为每个插件记一条「数据当前是第几版」（插件 ID、`data_version`、更新时间）。sqlite 和 Postgres 都存这张表；应用插件放在 `{dataRoot}/extensions/{id}` 里的数据也以这条记录为准。卸载时保留数据，这条记录也保留；删除数据时一并删除。

每次加载插件代码前，内核比较代码的 `data_version` 和记录：

| 情况 | 处理 |
|---|---|
| 没有记录（首次安装或数据已删） | 写入代码的 `data_version`，直接加载 |
| 相等 | 直接加载 |
| 代码更高 | 按本节规则快照、执行 `up`，成功后更新记录 |
| 代码更低 | 不加载，状态为「数据版本高于代码」 |

「代码更低」出现在三种场景，处理方式：

- **主动降级**（版本选择器里选了旧版本、回滚）：在当前还装着的新版本上执行 `down(当前, 目标)`，成功后改记录再切换。没有 `down` 时，只能恢复一份数据版本等于目标版本的备份（按 `backup_required` 的方式确认）；两者都没有就拒绝，提示「这个版本读不懂现有数据」。
- **卸载保留数据后重装旧版本**：新版本代码已经不在了，执行不了 `down`。安装前就拒绝，提示「保留的数据来自数据版本 N，请安装数据版本不低于 N 的版本，或先删除保留的数据」。市场版本列表据此把这些版本标成不可安装。
- **其他实例已经迁移过**（第 7.7 节）：不加载，等部署更新。

**备份范围**

只备份这个插件自己的数据，保留最近 3 份：

- 插件数据目录（默认 `{dataRoot}/extensions/{id}`），不含其中的 `.backups`。
- 内核数据库里属于这个插件的行：连接实例的配置和游标、这些实例的待发送队列、插件设置。
- 这个插件的数据版本记录。恢复快照时记录一起恢复成快照里的值；否则数据已经回到旧格式，记录却还是新版本，旧代码会因「数据版本高于代码」加载不了，回滚等于停用。
- 凭据仍留在钥匙串或密钥文件里，按连接实例 ID 引用，不复制进备份目录。恢复时重新绑回原来的凭据。

快照写在插件数据目录下的 `.backups/{旧版本}/`（默认 `{dataRoot}/extensions/{id}/.backups/`；多实例部署时插件数据根目录在共享存储上，见第 7.7 节）。数据库行以内核导出的快照文件放在同一目录，不把数据库文件整个拷走。

**何时执行 `up`**

- 需要重启内核的变更（连接器、处理器的更新）：重启前不跑 `up`。下次启动时按第 10.6 节处理：先做快照，再跑 `up`，然后加载 `pending.to` 的代码。这一阶段不移动 `current`。`up` 或加载失败就不切换版本，恢复快照，继续用旧版本启动。
- 不需要重启内核的变更（app）：在正在运行的内核里按顺序执行，每一步同样写进变更日志（第 10.1 节），阶段名称相同：
  1. 写 `staged`。停掉这个插件的旧进程，页面显示「正在更新」，发给它的事件先在内核里排队。
  2. 做快照（`snapshotted`），跑 `up`（`migrated`）。
  3. 成功：把 `current` 指到新版本，拉起新进程（`loaded`），健康检查通过后投递排队的事件，进入观察期（见下文）。
  4. 失败：恢复快照，`current` 不动，重新拉起旧进程，再投递排队的事件。

  迁移期间旧进程一定不在运行，不会读到写了一半的数据。内核在这个过程中退出，下次启动按变更日志恢复：`loaded` 之前的阶段恢复快照、拉起旧版本；`loaded` 按观察期内的崩溃处理。theme 没有代码和数据，不涉及迁移。

**应用插件的观察期**

应用插件在独立进程里运行，它反复崩溃不会让内核退出，启动保护察觉不到。所以更新后另有一个观察期：

- 新版本拉起后 10 分钟内崩溃 3 次，自动退回上一版本（规则同下文「回滚」：`safe` 直接退回，有备份的恢复备份，`blocked` 改为隔离）。提示「观测统计 1.3.0 反复崩溃，已恢复到 1.2.0」。
- 10 分钟内没有达到这个次数，变更日志进入 `committing` 并完成提交。
- 不是更新引起的崩溃（版本没变）：App Host 按退避间隔重启；10 分钟内崩溃 5 次就停止重启，状态为「反复崩溃，已停止」，等用户手动启动。

`up` / `down` 跑在子进程里，通过只面向这个插件的接口读写数据，不能碰数据库文件，也不能读其他插件的目录。子进程超时 60 秒，超时或崩溃都算迁移失败，内核恢复快照。迁移期间，该插件的连接实例暂停同步，不接受新的写入。

**回滚**

- `safe`：直接切回旧版本；有 `down` 时先执行 `down`。
- `backup_required`：确认框写明「将恢复到 {时间} 的备份，之后新产生的 {N} 条同步记录需要重新同步」，确认后恢复备份再切回。
- `blocked`：回滚按钮置灰，说明原因，只能继续升级到修复版本。
- 自动回滚（第 10.6 节）只会在 `safe` 或已有备份的情况下执行。`blocked` 的版本启动失败时不回滚，改为隔离（第 10.6 节）。

**恢复快照时，已经发生的外部写入**

新版本在快照之后、回退之前可能已经向外发送了消息。原样恢复快照里的待发送队列，会让这些消息再发一次。因此恢复时不整体覆盖队列，而是和发送记录对账：

- 配置、同步游标、插件设置按快照恢复。
- 待发送队列：快照里的每一条，如果发送记录显示它在快照之后已经发出，就保持「已发送」，不恢复成待发送。
- 快照之后新入队、还没发出的消息保留在队列里，交给旧版本继续发送。
- 游标退回快照位置后会重新拉取一段消息。拉取按现有规则用消息 ID 去重，不会产生重复会话记录。

**更新确认框**

`data_version` 变化的更新，确认框额外显示「这次更新会转换插件数据，回滚方式：可直接回滚 / 只能恢复备份 / 不可回滚」。

### 10.6 启动保护

连接器、处理器的更新要等内核重启后才加载。如果新版本在加载时出错，甚至让内核起不来，就没有一个运行中的内核去执行回退。因此回退逻辑放在内核启动流程的最前面：

1. 内核启动时，先读取 `state.json` 中「本次待生效」的插件变更，记录一次启动尝试（写入 `boot.json`：时间、待生效插件、连续失败次数）。本文说的「第 N 次尝试」，指连续失败 N−1 次之后的那一次启动。

   不需要重启的变更（首次安装连接器时的热注册、app 的更新）在运行中的内核里直接生效，没有经过重启，也会让进程崩溃。这类变更生效前，先把「插件 ID、旧版本（首次安装为空）、新版本」写进 `boot.json` 的 `recent` 列表，稳定运行 60 秒后再移除。内核在这 60 秒里崩溃，下次启动时，`recent` 里的变更和 `pending` 一样参与下面的回退：有旧版本的退回旧版本，首次安装的标记为加载失败并跳过。
2. 先处理 `journal/` 里没有完成的变更日志（第 10.1 节「变更日志与崩溃恢复」），把每一项推进到确定的阶段。
3. 对每个待生效插件：按变更日志的顺序做快照、执行 `up`、加载 `pending.to` 的代码。`current` 和 `version` 仍指向旧版本。加载失败则恢复快照、丢掉这项 `pending`，再继续启动下一个。首次安装的插件没有旧版本，加载失败就标记失败并跳过。
4. 内核在启动完成并稳定运行 60 秒后，按变更日志的 `committing` 阶段提交：先改 `version` 和 `current`、删 `pending`，最后才清除 `boot.json` 里的对应记录。
5. 如果上一次启动在稳定前失败（怎样算失败见下文「哪些退出计入失败」），下次启动按「连续失败次数」（自上次稳定运行以来计入的失败次数）和失败能否归到某个插件来处理：

   | 连续失败次数 | 能归到某个插件 X | 不能归到插件，这一轮有待生效变更 | 不能归到插件，这一轮没有待生效变更 |
   |---|---|---|---|
   | 1 | 只处理 X，其他插件照常 | 退回本轮全部待生效变更 | 原样重试一次（可能是断电等偶发原因） |
   | 2 | 只处理 X，其他插件照常 | 安全模式 | 禁用链接目录插件和环境变量插件 |
   | 3 及以上 | 安全模式 | 安全模式 | 安全模式 |

   - 「这一轮」指自上次稳定运行以来。出现过 `pending` 或 `recent` 就算有待生效变更，即使第 1 次失败后已经退回。
   - **能归到某个插件**：看门狗记下了卡在插件 X（见下文），或者进程退出时 `boot.json` 里「正在加载 X」的标记还在（加载 X 时崩溃）。
   - **处理 X**：X 有待生效变更，就只退回 X；X 是链接目录插件或环境变量插件，禁用 X；都不是，禁用 X，状态为「启动时卡住或崩溃，已停用」。
   - **退回**：退回上一版本。目标版本为 `rollback: blocked` 的，不退回旧代码（旧代码读不懂已经迁移的数据），改为**隔离**：这个插件设为禁用，状态为「已隔离：新版本启动失败且不可回滚」，数据保持迁移后的样子，等待修复版本。
   - **安全模式**：除内置插件外全部禁用，保证内核能起来。
   - 不管走哪一列，连续失败 3 次一定进入安全模式，所以这个过程一定会停下来。
6. 内核起来后，在插件页和全局顶栏显示「钉钉 0.2.0 导致 Regenic 启动失败，已自动恢复到 0.1.0」（被隔离的显示「已暂停使用，等待修复版本」），附加载日志和「重新尝试」「报告问题」。

**哪些退出计入失败**

用户点了「重启 Regenic」，半分钟后关掉应用；或者刚打开几秒就关掉，这些都很常见。把它们当成失败，就会把刚生效的更新整批回退，甚至禁用环境变量插件。但新代码卡死时，又必须算失败，否则每次启动都卡在同一处。区分的依据是内核自己留下的记录，而不是「收到了停止信号」：

- **加载标记**：加载每个插件前，内核同步写入 `boot.json`「正在加载 X」，加载完成后清除。进程在加载 X 时崩溃，这个标记会留在磁盘上。
- **看门狗**：内核启动时另起一个工作线程。主线程每秒报一次心跳；超过 30 秒没有心跳，看门狗把「卡在 X」（X 取自加载标记，没有标记就记「未知」）写进 `boot.json`。主线程被同步代码卡住时，工作线程照样能写。
- **异步卡住**：插件的加载或驱动注册是一个 60 秒内没有完成的异步操作时，主线程没被卡住，内核自己判它加载失败，按第 3 步处理，继续启动其他插件，不需要杀进程。
- **停止信号**（`SIGTERM`、`SIGINT`，Windows 上桌面端通过内核接口请求停止）：内核在 `boot.json` 里记下收到停止信号的时间和当时的阶段，再开始关闭。

判定规则：

| 退出时的情况 | 计入失败吗 | 说明 |
|---|---|---|
| 启动已完成（就绪）后收到停止信号 | 不计 | 干净退出。下次启动 `pending` 和 `recent` 照常加载，稳定期从头计算；`loaded` 阶段的变更按第 10.1 节继续 |
| 启动中收到停止信号，正在执行迁移 | 不计 | 迁移子进程被终止，恢复快照，回到 `staged` |
| 启动中收到停止信号，看门狗在本次启动中没有记录卡住 | 不计 | 用户在正常启动过程中关了应用 |
| 启动中收到停止信号，看门狗在本次启动中记录了卡住 | 计入；记下了插件就归到那个插件，记的是「未知」就不能归因 | 新代码卡死，被桌面端停掉 |
| 没有收到停止信号的退出（崩溃、`SIGKILL`、断电） | 计入；加载标记还在就归到那个插件 | |

- 桌面端停止内核时先发 `SIGTERM`，等待 15 秒（现有 `SIDECAR_STOP_MS`）后才强制结束。主线程卡住时收不到 `SIGTERM`，会被强制结束，按上表最后一行计入；卡住超过 30 秒的，看门狗已经记下了是哪个插件。

**启动中可以被探测**

迁移、等待离线命令行释放锁，都可能让启动超过桌面端现在 30 秒的就绪超时（`KERNEL_READY_TIMEOUT_MS`）。超时被杀掉后再拉起，会被计成一次失败，连续几次就误入安全模式。所以：

- 内核启动后先监听端口，再做启动保护和迁移。这期间 `/health` 返回 `{ "status": "booting", "phase": "migrating", "plugin": "…", "progress": … }`，其他接口返回 503。
- 桌面端看到 `booting` 时不算超时，窗口显示「正在更新插件数据：钉钉…」。只有 `/health` 连续 60 秒完全不响应（比看门狗的 30 秒长，保证停掉内核前看门狗已经记下卡在哪个插件），或 `booting` 持续超过 10 分钟没有任何进展，才停止内核并重新拉起。是否计入失败按上一小节的表判断，桌面端不自己计数。
- 远程部署的进程守护（Docker 健康检查、systemd）同样按 `booting` 放宽，部署文档里给出健康检查的配置示例。

本地内核由桌面端守护进程拉起，远程内核由服务器上的进程守护拉起，上述逻辑都在内核内部，两种部署行为一致。

---

## 11. 应用市场 UI（参考 IntelliJ IDEA Plugins）

### 11.1 入口

- 设置 →「插件」（新一级菜单），替代 Engine 页的连接器市场区块。
- Engine 页的「添加连接器」按钮直接跳到「插件 → 市场」，并带上过滤条件 `kind:connector`。
- 全局命令面板：`安装插件…`、`检查插件更新`。
- 插件页标题旁显示当前管理的是哪个内核：「本机」或服务器地址。所有操作都作用于这个内核。
- 命令行（内核所在机器）：

  ```sh
  regenic plugins list
  regenic plugins search 钉钉
  regenic plugins install @regenic/dingtalk-connector@0.2.0
  regenic plugins install --dir /opt/acme/regenic-plugins
  regenic plugins update --all
  regenic plugins cancel @regenic/dingtalk-connector     # 撤销尚未生效的变更
  regenic plugins uninstall @acme/private-crm --purge-data
  regenic plugins sync regenic-plugins.json --non-interactive   # 按清单文件对齐
  regenic plugins export > regenic-plugins.json  # 导出当前插件为清单文件
  regenic plugins stats                          # 本机插件指标（私有部署用）
  regenic plugins disable @acme/private-crm      # 停用；多实例部署下是所有实例共用的临时停用（第 7.7 节）
  regenic plugins enable @acme/private-crm
  regenic plugins restore @acme/private-crm --backup 2026-12-10T06:00:00Z   # 恢复数据快照（第 7.7 节）
  ```

### 11.2 布局

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 插件 · 本机   [ 市场 ]  [ 已安装 (6) ]  [ 更新 (2) ]                  ⚙︎       │
├──────────────────────────────────────────────────────────────────────────────┤
│ ⚠ 有 2 个插件需要重启 Regenic 后生效。              [立即重启]  稍后          │
├───────────────────────────────┬──────────────────────────────────────────────┤
│ 🔍 搜索插件名称、关键词…        │  [图标]  钉钉                                │
│ 类型: 全部 ▾  分类: 全部 ▾      │          Regenic · 官方 · 连接器              │
│───────────────────────────────│          0.2.0 ▾    [ 更新 ]  [ 禁用 ] [ ⋯ ] │
│ 推荐                           │──────────────────────────────────────────────│
│ [图标] 钉钉          连接器     │  概览 | 更新说明 | 版本历史 | 权限 | 配置     │
│        Regenic 官方 [ 更新 ]   │                                              │
│ [图标] 观测统计      应用模块   │  ⚠ 前置条件：dws ≥ 1.0.71 ✓   已登录 ✗       │
│        百拜科技    [已安装]    │                                              │
│ [图标] 飞书          连接器     │  ### 0.2.0 · 2026-12-09                      │
│        Regenic 官方 [ 安装 ]   │  新增 - 支持发送图片和文件                    │
│ [图标] 深色主题      主题       │  修复 - 同一张图片不再重复显示                │
│        Regenic 官方 [ 安装 ]   │                                              │
│ …                              │  ⓘ 更新后需要重启 Regenic 才会生效           │
│                                │                                              │
│ 来源: 官方 · 百拜私有源          │  ### 0.1.0 · 2026-11-20                      │
└───────────────────────────────┴──────────────────────────────────────────────┘
```

### 11.3 功能清单

**市场页签**

- 按名称、关键词、发布者搜索，输入时实时过滤（JSON 源本地匹配，API 源防抖 300ms）。
- 搜索框支持过滤前缀，与 IDEA 一致：`/kind:connector`、`/category:crm`、`/installed`、`/updates`、`/source:acme`。
- 类型、分类下拉过滤；默认展示「推荐」和「全部」。
- 列表项：图标、名称、发布者（官方标记）、类型标签、一句话简介、主按钮（安装 / 已安装 / 更新 / 不兼容）。
- 不兼容的插件仍然展示，按钮置灰并说明原因，例如「需要 Regenic 1.2 或更高版本」「不支持这台机器的系统」。能不能安装只看内核这一侧的兼容条件。
- 只有页面接口 `page_bridge` 不满足时，安装按钮照常可用，卡片上加一个提示标记「需要桌面端 1.3 或更高版本才能显示页面」。插件装在内核上，其他用户的桌面端可能能打开；这台桌面端只是打不开页面。

**已安装页签**

- 分组：已启用、已禁用、内置、从目录安装、已卸载但保留数据。
- 每项显示当前版本、来源（公共 npm / 私有仓库名 / 目录 / 环境变量 / 内置）、状态（运行中、重启后生效、加载失败、已禁用、等待依赖、前置条件未满足、已自动回退）。
- 加载失败时显示一行原因和「查看日志」。
- 当前安装与 `regenic-plugins.json` 不一致时，顶部提示「有 2 个插件与插件清单不一致」，点开查看差异（缺少、版本不同、多出来的），可一键「按清单对齐」。

**更新页签**

- 列出所有可更新插件，显示当前版本 → 新版本、更新说明摘要和是否需要重启。
- 「全部更新」：并行下载，合并为一次重启提示。

**详情面板**

- 头部：名称、发布者、类型、版本选择器（默认最新稳定版，可选历史版本或 beta）、主操作按钮、更多菜单（回滚到上一版本、卸载、复制插件 ID、打开插件目录）。
- 头部下方：外部前置条件的实时检查结果（第 8.5 节），未满足的项给出安装或登录指引。
- 页签：
  - **概览**：描述、截图、主页链接、依赖的插件和被哪些插件依赖。
  - **更新说明**：按版本倒序展示每个版本的 `changelog_md`，当前已安装版本高亮，并标出「需要重启」和「会转换数据」的版本。
  - **版本历史**：版本号、发布时间、兼容范围（内核、平台、桌面端）、渠道、包大小、回滚方式。
  - **权限**：按 8.4 节文案展示。app 类把令牌管得住的权限标「已强制」，把 `filesystem`、`network:*`、`process:exec` 标「声明，未强制」。connector 类固定显示「在 Regenic 内核进程中运行，可访问内核内的所有数据」。
  - **配置**：插件级设置表单（如有，第 8.3 节）；connector / executor 另列出已有连接实例并提供「新建连接」，跳到现有连接器设置流程。

**齿轮菜单（⚙︎）**

- 从目录安装插件…
- 导入插件清单…（选择 `regenic-plugins.json`，预览差异后对齐）
- 导出插件清单…
- 管理插件源…（市场数据源）
- 管理 npm 仓库…（公共 npm、企业私有仓库及凭据）
- 检查更新
- 自动更新（规则见下文）
- 打开插件目录
- 全部禁用非内置插件（官方、第三方、目录、环境变量都停，只留内置；与第 10.6 节的安全模式是同一套口径）

**自动更新**

自动更新会让实际版本偏离插件清单文件，两者必须有明确的主从关系：

| 场景 | 可选项 | 默认值 |
|---|---|---|
| 本地内核，未启用插件清单文件 | 关闭 / 仅无需重启的插件 / 全部 | 仅无需重启的插件 |
| 本地内核，已启用插件清单文件 | 关闭 / 仅提示 | 仅提示 |
| 远程内核 | 只有所有者能设置：关闭 / 仅提示。管理员不能改这项策略 | 关闭 |

- **「已启用插件清单文件」**指清单文件由外部维护，比如从团队共享位置导入、被部署脚本使用。这时外部文件是唯一的版本来源：自动更新不直接安装，只在「更新」页签提示有新版本。内核没有写入外部文件的权限。用户确认某个更新时，内核只导出一份建议的 `lock` 差异，由维护者写回清单来源，再执行对齐。部署脚本下一次 `regenic plugins sync` 不会被本机的自动更新改回去。
- 只有本机使用、没有外部维护者时，清单文件只是自动导出的记录，自动更新会同步写回，不产生冲突。
- 导入清单文件时，界面询问「以后以这份清单为准吗？」，选择「是」即进入「已启用插件清单文件」状态。
- 自动更新永远不会执行 `rollback: blocked` 或 `data_version` 发生变化的版本，这类版本一律需要手动确认。
- 用户当初同意的是旧版本的权限和影响范围。新版本超出这个范围时，自动更新同样只提示、不安装，更新页签上写明变化：
  - `permissions` 多了任何一项（例如新增 `events:write`、`secrets`）；
  - `plugin_dependencies` 会让这次更新同时安装或更新别的插件；
  - 生效方式比当前自动更新策略允许的更强（例如「仅无需重启的插件」策略下，新版本要求重启内核）；
  - `kind` 变了，或下载来源要换仓库（第 12.6 节）。
- 手动更新的确认框对权限变化单独标出「新增权限」，和首次安装一样需要用户确认。

### 11.4 关键交互文案

| 场景 | 文案 |
|---|---|
| 安装确认 | 安装「钉钉」0.2.0？发布者 Regenic（官方）。它会读取会话和消息、读取你填写的账号凭据、调用本机命令行工具，并在 Regenic 内核进程中运行，可访问内核内的所有数据。 |
| 前置条件未满足 | 「钉钉」需要先在这台机器上安装 dws 1.0.71 或更高版本并登录。可以先安装插件，完成这些步骤后再添加连接。 |
| 同时安装依赖 | 「CRM 看板」需要「CRM 订单连接器」1.0 或更高版本，将一起安装。 |
| 禁用被依赖的插件 | 「CRM 看板」依赖「CRM 订单连接器」，禁用后它也会停止运行。 |
| 禁用连接器 | 禁用「钉钉」后，3 个钉钉连接立即暂停同步，2 条待发送消息留在队列里。连接器代码在重启内核后卸载。重新启用并重启后，从原来的游标继续。 |
| 会转换数据的更新 | 这次更新会转换「钉钉」的同步数据。更新前会自动备份；如需回滚，只能恢复到更新前的备份。 |
| 启动失败已自动恢复 | 「钉钉」0.2.0 导致 Regenic 启动失败，已自动恢复到 0.1.0。[查看日志] [重新尝试] |
| 安装成功（无需重启） | 已安装「观测统计」，侧边栏已出现「统计」。 |
| 安装成功（连接器） | 已安装「钉钉」。下一步：添加一个钉钉连接。[去配置] |
| 更新需重启 | 「钉钉」0.2.0 已下载，重启 Regenic 后生效。[立即重启] [稍后] |
| 不兼容 | 这个版本需要 Regenic 1.2 或更高版本，你当前是 1.0.3。 |
| 卸载被阻止 | 还有 3 个钉钉连接在使用这个插件，先删除这些连接再卸载。 |
| 激活失败已回退 | 「钉钉」0.2.0 启动失败，已恢复到 0.1.0。[查看日志] |

---

## 12. 私有化插件

私有插件有三种交付方式，可以混用：

| 方式 | 适合 | 是否可更新 |
|---|---|---|
| 企业私有 npm 仓库 + 私有市场 JSON | 长期运营、多客户、多版本 | 是，和公共插件一样走市场更新 |
| 插件目录 | 离线环境、一次性交付、开发调试 | 链接方式随目录变化；复制方式需重新安装 |
| 插件清单文件 `regenic-plugins.json` | 团队统一、服务器批量部署、可审计 | 修改清单后对齐 |

### 12.1 从目录安装：场景

客户拿到一个私有插件目录，例如：

```text
/opt/acme/regenic-plugins/
├── package.json                 # regenic.kind: bundle（可选）
├── private-crm-order/           # 自带 package.json + regenic 字段
├── private-crm-project/         # 自带 package.json + regenic 字段
└── acme-dashboard/              # app 类，自带 regenic-extension.json（旧格式也认）
```

目录里的每个插件仍然是一个标准 npm 包目录（有 `package.json`），只是没有发布到仓库。以后要上私有 npm 仓库，直接 `npm publish` 即可，不用改结构。

### 12.2 从目录安装：流程

1. 插件页齿轮菜单 →「从目录安装插件…」，选择目录。远程内核时，填写的是**服务器上的路径**，界面会提示这一点；命令行可用 `regenic plugins install --dir <path>`。
2. 识别规则：
   - 目录本身有清单且 `kind` 不是 `bundle`：按单个插件安装。
   - 目录本身是 `bundle`：按 `contributes.plugins` 列出子插件。
   - 目录没有清单：扫描一级子目录，列出所有带清单的子目录。
3. 弹出预览：列出识别到的插件（名称、类型、版本、兼容性、生效方式），默认全选，可取消个别项。
4. 选择安装方式：
   - **链接（默认）**：不复制文件，记录到 `state.json`，直接从原目录加载。适合运维统一维护、开发调试。目录内容变化后，在插件页点「重新加载」或重启生效。
   - **复制**：复制到插件目录，按版本管理，可回滚。适合交付后不再变动的场景。
5. 安装后，这些插件在「已安装」中显示「来源：目录」标签，不参与市场自动更新；如果同 `id` 在市场中存在，显示「市场有新版本」，但不会自动覆盖。

**链接方式下目录内容变了**

链接安装不复制文件，目录里的代码一变，下次「重新加载」或重启就是新代码。这条路径同样要经过数据迁移和启动保护，否则 `data_version` 变了却没人迁移：

- `state.json` 为链接插件记下上一次**稳定运行**时的版本号、`data_version` 和目录指纹。
- 目录指纹覆盖整个插件目录，不只是 `package.json`：开发时常见的是只改代码、不改版本号。指纹由每个文件的相对路径、大小和修改时间算出，排除 `node_modules`、`.git` 和插件声明的忽略目录，不读取文件内容，大目录也能在启动时很快算完。
- 重新加载或启动时，指纹和记录不同，就把这次变化当作一项待生效变更，写变更日志，走和市场更新相同的流程：比较数据版本（第 10.5 节）、快照、`up`、加载、稳定期。
- 失败时没有旧代码可退（旧代码已经被目录里的新代码覆盖），所以不回退代码：恢复快照，插件禁用，状态为「加载失败（目录插件）」，等目录修好后再启用。
- 新代码的 `data_version` 比记录低，不加载，状态为「数据版本高于代码」。
- 环境变量加载的插件（第 12.4 节）按同样规则处理。开发模式下的应用插件文件变化频繁，只在 `data_version` 变化时才走迁移流程，其他变化直接重启插件进程。

### 12.3 开发模式

- 链接方式安装的插件，在详情页提供「开发模式」开关。打开后：
  - `app` 类：监听目录变化，自动重启插件进程并刷新页面。
  - `connector` 类：提示「修改代码后需要重启内核」，并提供一键重启内核按钮。
  - 详情页显示最近的插件日志。

### 12.4 与环境变量的关系

`REGENIC_EXTENSION_DIR`、`REGENIC_CHANNEL_PLUGIN`、`REGENIC_CRM_CONNECTOR`、`REGENIC_PLUGIN_DIR` 继续生效，作为「部署方预置」：

- 通过环境变量加载的插件，在「已安装」中显示「来源：环境变量」，界面上不能卸载，只能禁用。
- 环境变量与用户安装的插件 `id` 冲突时，环境变量优先，并在详情页提示。
- 文档引导新用户使用「从目录安装」，环境变量保留给自动化部署和 CI。

### 12.5 远程内核

插件管理在内核里，所以桌面端连接远程内核（自定义内核地址）时，插件页的功能与本地完全一致，只是作用对象变成服务器：

- 插件页标题显示「插件 · server.acme.com」，安装确认框写明「将安装到 server.acme.com，影响所有连接到这台服务器的用户」。
- 安装、更新、卸载需要内核管理员权限；普通用户只能浏览市场和查看已安装插件。
- 主题、语言包也由服务器下发，团队所有人看到同一套可选主题；每个人选用哪个主题仍是个人设置。
- 服务器上的运维也可以只用命令行和清单文件管理，不打开桌面端。

**前置条件：内核角色模型（目前不存在）**

现在的内核接口都在 `/v1/me/*` 下，是个人 API，持有个人密钥的客户端权限完全相同，没有管理员和普通用户之分。远程内核的插件管理依赖一个最小的角色模型，作为 M3 的前置工作：

| 角色 | 插件相关权限 |
|---|---|
| 所有者 | 全部，包括管理 npm 仓库凭据、市场数据源、自动更新策略、启用插件清单文件、删除插件数据 |
| 管理员 | 安装、更新、回滚、禁用、卸载、对齐、重启内核 |
| 成员 | 浏览市场、查看已安装插件和更新说明、选用主题 |

- 本地内核只有一个用户，默认就是所有者，体验不变。
- 插件管理接口从 `/v1/me/plugins/*` 拆出管理类操作到 `/v1/admin/plugins/*`，按角色校验；读类接口保留在 `/v1/me/plugins/*`。
- 命令行在内核所在机器上运行时，按本机所有者身份执行（身份识别见第 7.6 节）。
- 角色模型的完整设计（成员管理、邀请、与团队版权限的关系）不在本文档范围，需要单独立项。没有角色模型之前，远程内核只开放只读的插件页，管理操作只能通过服务器命令行完成。

### 12.6 插件清单文件 `regenic-plugins.json`

一份文件描述「这台内核应该装哪些插件、什么版本、从哪里装」。作用类似 `package.json` + lock 文件，或 VS Code 的推荐扩展列表，但会被强制对齐。

```jsonc
{
  "format": 1,
  "mode": "record",                     // record：本机记录；authoritative：以 source 指向的外部文件为准
  "source": null,                       // authoritative 时必填：{ "type": "file", "path": "…" } 或 { "type": "url", "url": "…" }
  "registries": {
    "acme": { "url": "https://npm.acme.com/", "scopes": ["@acme"] }   // 不含凭据
  },
  "catalogs": ["https://npm.acme.com/regenic/plugins.json"],         // 可选：额外的市场数据源
  "plugins": {
    "@regenic/dingtalk-connector": "^0.2.0",
    "@bioby/regenic-insights": "1.0.0",
    "@acme/private-crm": { "version": "0.3.1", "enabled": true },
    "@acme/acme-dashboard": { "dir": "/opt/acme/regenic-plugins/acme-dashboard", "mode": "link" },
    "@regenic/theme-dark": "latest"
  },
  "lock": {                                                          // 自动生成，记录解析后的精确版本、来源和完整性
    "@regenic/dingtalk-connector": { "version": "0.2.0", "registry": "https://registry.npmjs.org/", "integrity": "sha512-…", "deps_integrity": "sha512-…" },
    "@bioby/regenic-insights": { "version": "1.0.0", "registry": "https://registry.npmjs.org/", "integrity": "sha512-…", "deps_integrity": null },
    "@acme/private-crm": { "version": "0.3.1", "registry": "https://npm.acme.com/", "integrity": "sha512-…", "deps_integrity": "sha512-…" },
    "@regenic/theme-dark": { "version": "1.0.2", "registry": "https://registry.npmjs.org/", "integrity": "sha512-…", "deps_integrity": null }
  }
}
```

**锁定到依赖和来源**

只锁插件包本身不够：插件的传递依赖如果按范围解析，两台机器装到的依赖可能不同；同名包换了一个仓库，`integrity` 也会跟着变。所以：

- `registry`：记录这个包实际从哪个仓库下载。对齐时只从这个仓库取。
- 依赖的锁：导出清单时同时写一个旁路文件 `regenic-plugins.lock.json`，按插件保存安装时生成的 npm `package-lock.json`。`deps_integrity` 是这份依赖锁的哈希。对齐时用 `npm ci --ignore-scripts` 按这份锁安装依赖，安装结果和锁不一致就失败。
- 插件自己把依赖打包进发布包（`bundleDependencies`）时没有依赖需要锁，`deps_integrity` 为 `null`。市场推荐这种方式。
- 更新时，新版本只在另一个仓库或另一个市场数据源里存在（例如私有仓库下线、公共仓库出现同名包），不会自动切换：界面弹确认框写明「来源将从 {旧仓库} 变为 {新仓库}」；命令行需要 `--allow-registry-change`，否则这项记为失败。自动更新遇到来源变化只提示不安装。

**规则**

- `plugins` 的值可以是版本范围、精确版本，或目录。条目里的 `mode` 只表示 `link` 或 `copy`，和文件顶层的 `mode` 不是同一个字段。
- `lock` 由内核在安装或对齐时写入。有 `lock` 时，对齐严格按锁定的版本和完整性安装，保证每台机器装到的字节完全一样；要升级，先在插件页点「更新」或执行 `regenic plugins update`，`lock` 随之更新。
- 清单文件不含任何凭据。私有仓库凭据在每台机器上单独配置。
- 清单文件有两种状态，写在 `mode` 里，来源写在 `source` 里。导入时用户选择「以后以这份清单为准」后，内核把 `mode` 设为 `authoritative`，并把所选路径或 URL 写入 `source`。重启后凭这两个字段就能继续对齐，不依赖当时的界面会话。
  - **本机记录**（`mode: record`，默认）：`source` 为 `null`。清单文件只是当前安装的自动导出。界面里的安装、更新、卸载和自动更新都会写回。
  - **以清单为准**（`mode: authoritative`）：`source` 必填。对齐时读取 `source`，不读取插件目录里那份可能被界面改过的副本。界面里的变更只改本机副本，并提示「本机与清单来源不一致，请同步回清单来源」；自动更新只提示不安装。切换 `mode` 只有所有者能做。
- `plugins` 里的 `dir` 是这台机器上的绝对路径。对齐时路径不存在：这个插件记为失败，错误写「目录不存在」，其他插件继续安装；只要有一个失败，命令的退出码就是非 0。给多台机器共用的清单不要写 `dir`，改用私有 npm 上的版本。路径存在但内容变了，按链接或复制各自的规则处理（第 12.2 节）。

**对齐（sync）**

导入清单或执行 `regenic plugins sync` 时，内核计算差异并先给出预览：

```text
将要安装：  @acme/private-crm 0.3.1、@regenic/theme-dark 1.0.2
将要更新：  @regenic/dingtalk-connector 0.1.0 → 0.2.0（需要重启内核）
将要移除：  无（清单外已安装的插件默认保留，加 --prune 才移除）
```

确认后一次执行，所有需要重启的变更合并为一次重启。

**非交互对齐**

部署脚本里没有人确认预览，规则要提前定死：

- `regenic plugins sync` 在非交互环境下（没有终端，或传了 `--non-interactive`）只执行「普通变更」：安装、无数据迁移的更新、启用、禁用。
- 遇到下面几类变更，默认整次对齐不执行任何变更，以退出码 2 结束，输出列出需要确认的项：
  - `data_version` 发生变化的更新；
  - 目标版本的 `rollback` 为 `blocked` 或 `backup_required`；
  - 需要重启内核、而当前有任务正在运行。
- 加 `--yes` 后，上面三类也执行。数据迁移仍按第 10.5 节先做快照。
- `--prune` 要移除的插件如果还有连接实例，即使加了 `--yes` 也不移除。这一项记为失败，其他变更照常执行，退出码 1。
- 退出码：0 全部完成；1 有项失败（如目录不存在、移除被拒）；2 需要确认，什么都没做。部署脚本可以据此决定是否中止。

**典型用法**

- **私有化交付**：交付物是「私有 npm 仓库地址 + 一份 `regenic-plugins.json`」，或「插件目录 + 一份引用这些目录的清单」。客户导入即装齐。
- **团队统一**：管理员把清单放到团队共享位置或代码仓库，新成员导入即可，版本与团队一致。
- **服务器部署**：容器启动脚本先执行 `regenic plugins sync --offline --non-interactive`（内核未运行，走第 12.7 节的离线模式），再启动内核。插件版本和应用代码一起进入版本管理和审计。
- **故障恢复**：重装系统后导入导出过的清单，恢复全部插件和版本。

### 12.7 内核未运行时的命令行

命令行优先调用运行中的内核：能读到 `.cli-token` 并连上，就走 `/v1/admin/plugins/*`，和界面操作完全一样。

内核没有运行时（典型场景是容器启动脚本先 `sync` 再启动内核），需要用离线模式直接改插件目录：

- 只能显式开启：传 `--offline`。读不到 `.cli-token`、连不上内核时命令行报错退出，提示「内核未响应；确认内核已停止后可加 --offline」，**不会自动切换**。连不上不等于没在运行：内核可能正在启动、正忙，或调用者和内核不是同一个系统用户。
- 离线模式先抢**内核运行锁**（第 10.1 节）。拿不到说明内核正在运行，报错退出，不写任何文件。拿到后在整个命令期间持有，内核此时启动会等它释放。
- 下载和校验规则与内核完全相同。
- 离线模式**只写 `pending` 和 `staged` 阶段的变更日志，从不移动 `current`，也不执行数据迁移**。所有变更都按「需要重启」处理，下一次内核启动时由启动保护（第 10.6 节）加载、迁移、确认稳定。离线装进去的坏版本因此仍能被自动回退。
- 离线模式不能执行回滚、删除数据、修改仓库凭据。这些操作需要运行中的内核。
- 离线模式按部署配置（`REGENIC_DATABASE` 等）**只读**连一次内核数据库，读取每个插件的数据版本记录（第 10.5 节）。要写进 `pending` 的版本，其 `data_version` 低于记录时，这一项记为失败，错误写明「保留的数据来自数据版本 N」，退出码 1。不这样做，降级会被写进 `pending` 并返回成功，直到内核启动才发现插件加载不了，部署脚本以为已经装好。
- 连不上数据库（例如构建镜像时还没有数据库）：照常写 `pending`，但在输出里列出「未检查数据版本」的插件，退出码仍为 0；内核启动时按第 10.5 节检查，加载不了的在插件页醒目提示。加 `--require-db` 时连不上数据库直接失败，退出码 1。

---

## 13. 版本与兼容

- 插件版本统一使用 SemVer。
- 兼容性有四个维度，分别检查：

| 维度 | 字段 | 对比对象 | 不满足时 |
|---|---|---|---|
| 内核版本 | `engines.regenic`（SemVer 范围） | 内核版本 | 不能安装 |
| 协议版本 | `connector_protocol`（当前 `1.0`）、`extension_protocol`（当前 `1`） | 内核支持的协议 | 不能安装；加载器继续按现有规则精确匹配主版本，第一期不放宽 |
| 平台 | `platforms`、`node_abi` | 内核所在机器的系统、架构和 Node 版本 | 不能安装（第 8.6 节） |
| 页面接口 | `page_bridge`（仅 app） | 打开页面的那个桌面端 | 插件照常运行，只是这台桌面端打不开它的页面 |

- **桌面端与内核版本不一致**：连远程内核时，用户的桌面端可能比服务器老或新。应用插件的页面运行在桌面端沙箱里，依赖桌面端提供的页面接口（主题、语言、导航、打开外部链接等），这个接口单独定版本，即 `page_bridge`。
  - 桌面端连接内核时上报自己支持的 `page_bridge` 版本范围。
  - 插件要求的版本桌面端不支持时，侧边栏入口仍显示，点开后提示「需要把 Regenic 桌面端升级到 1.3 或更高版本才能打开这个页面」，不加载页面。
  - `page_bridge` 只做向后兼容的新增；不兼容的变更升主版本，桌面端至少同时支持当前和上一个主版本。
  - 规则摘要等嵌入内容同样按 `page_bridge` 判断，不兼容时显示占位文字。
- 引擎、扩展协议、平台三个维度的兼容判断在三个地方都做：市场列表（置灰）、安装校验（拒绝）、启动加载（跳过并在已安装页提示）。`page_bridge` 不参与这三处，只在打开页面时由桌面端判断，市场卡片上显示提示标记（第 11.3 节）。
- Regenic 升级后，启动时重新校验已安装插件；变得不兼容的插件自动禁用，并提示「有 N 个插件与当前版本不兼容，已暂停使用」。

---

## 14. 安全与信任

| 信任级别 | 来源 | 展示 |
|---|---|---|
| 内置 | 随 Regenic 发布 | 「内置」 |
| 官方 | 官方市场中由 Regenic 团队发布的插件（`publisher.official: true`） | 「官方」 |
| 第三方 | 官方或私有市场中的其他发布者 | 发布者名称 +「第三方」 |
| 本地 | 从目录安装、环境变量 | 「本地」 |

- **签名上线前不使用「已验证」字样和对勾标记。**「官方」只表示由 Regenic 团队发布，是一个可核实的事实；「已验证」会暗示对发布者身份或代码安全做过审查，在没有验证流程和签名之前不能使用。
- `official` 字段只在官方市场数据源中生效。私有市场和其他数据源里写了 `official: true` 也会被忽略，防止冒充。
- 插件签名上线（M4）后再引入「已验证发布者」：需要定义发布者身份审核流程（企业主体、域名或 npm 作用域所有权）、签名密钥管理和撤销机制，界面上的标记以签名校验结果为准，而不是市场 JSON 里的字段。

- 下载内容必须通过 SHA-512 校验；不接受 HTTP、不跟随跨域重定向（沿用现有规则）。
- npm 生命周期脚本一律不执行（`--ignore-scripts`）。
- 作用域与仓库绑定：配置了私有仓库的作用域（如 `@acme`）只从该仓库安装，不回落到公共 npm，防止依赖混淆攻击。
- 私有仓库凭据只保存在内核所在机器，不经过桌面端界面回显，不写入清单文件。
- 安装、更新、卸载、对齐都记录审计日志（谁、何时、哪个插件、从哪个版本到哪个版本）。远程内核下这些操作需要管理员权限。
- app 类插件继续在独立进程中运行，页面在桌面端沙箱中显示。令牌只限制 Extension Feed API（第 8.4 节）；`filesystem`、`network:*`、`process:exec` 本期不强制。页面按第 7.5 节加载：每个插件页面一个独立来源和独立会话，只拿到有时限的页面令牌，个人密钥和插件令牌都不进入页面；写操作按当前用户鉴权，插件令牌不能提升成员的权限。页面代理只转发到该插件自己的进程。
- 应用插件代表用户写入时必须带内核签发、只在这一次代理请求内有效的用户凭证，按用户角色校验；`server` 形态下以插件自身身份写入需要所有者逐个授权，并写审计日志（第 7.5 节）。
- 自动更新不会扩大插件权限，新增权限必须由用户确认（第 11.3 节）。
- connector / executor 类在内核进程内运行，是当前最大的信任边界。安装确认框必须明确说明，不能暗示「安全」。
- 外部前置条件不执行插件提供的参数：命令只能以固定的 `--version` 调用，其他检查必须是内核或部署方登记过的检查项（第 8.5 节）。
- 本地形态拒绝带代理转发头或非回环 `Host` 的请求，防止被反向代理暴露出去（第 7.6 节）。
- 插件迁移脚本只能访问该插件自己的数据（第 10.5 节）。
- M4：插件包签名（发布者密钥 + 平台二次签名），加载时校验签名。
- 「安全模式」：齿轮菜单可一键禁用所有非内置插件，用于排查问题；内核启动连续失败时自动进入（第 10.6 节）。

---

## 15. 实施计划

按依赖顺序交付，不排工期。每一项有编号。第 16 节的测试用例使用同一套编号，一项做完的标准就是对应用例全部通过。

本期要对照的范围是 M1、M2、M3。M4 和长期先不写用例，避免留下对不上的空编号；做到的时候按同样格式补。

顺序是固定的：M1 先把安装、激活、回退放进内核，M2 才在上面接市场和 npm，M3 再用清单文件和角色把同一套安装复现到另一台机器。

### M1：内核统一管理

| 编号 | 交付 | 做完的样子 |
|---|---|---|
| M1-1 | 插件目录、`state.json`、统一清单读取、旧扩展 ID 的数据目录保持原位、现有 `market-*` 目录迁移（含旧的待生效更新、回滚、卸载，附录 A）、连接器和处理器类型的归属 | 不设置三个旧环境变量，从目录装上连接器和应用插件；`version` 是正在运行的版本，`current` 在稳定前不指向待生效版本；旧的 `market-{哈希}` 目录被迁到新布局；旧的 `update_pending`、`uninstall_pending` 和待生效回滚变成新的 `pending`，不丢失也不提前生效；迁移中途退出后重跑结果相同；连接实例都带上 `plugin_id`，同一类型只能由一个插件注册 |
| M1-2 | 从目录安装：链接、复制、bundle、开发模式 | 链接不复制文件，目录改动后重新加载能读到新代码；复制后与原目录无关；bundle 列出子插件 |
| M1-3 | Plugin Manager：读 `/v1/me/plugins/*`，写 `/v1/admin/plugins/*`；部署形态判定、代理请求拒绝与本机命令行令牌（第 7.6 节）；旧写接口同等鉴权；安装、启用、禁用、卸载（保留或删除数据）、回滚、撤销待生效、任务状态；内核运行锁与提交锁 | `local` 形态个人密钥即所有者，`server` 形态个人密钥调用写接口（含旧写接口）被拒绝，本机命令行令牌成功。`local` 形态下带 `X-Forwarded-For` 或非回环 `Host` 的请求返回 403。内核运行期间一直持有运行锁；提交锁只在提交阶段持有。任务状态持久化 |
| M1-4 | App Host 迁入内核，页面按第 7.5 节以独立来源打开 | 两个插件页面的来源和会话互不相同，一个页面读不到另一个的存储；页面导航不到别的来源；页面令牌只能访问本插件的代理和桥接，调用其他内核接口返回 401，过期后失效；所有者打开页面时个人密钥也不进入页面会话；插件令牌不到达页面；成员的写请求返回 403 |
| M1-5 | 生效方式与重启协调 | 多个待重启项合并成一次；连接器更新只写 `pending`，重启前加载到的仍是旧版本 |
| M1-6 | 启动保护（第 10.6 节），含热加载变更的 `recent` 列表；变更日志与崩溃恢复（第 10.1 节）；回退时的发送队列对账（第 10.5 节） | 加载失败退回该插件并继续启动；进程在稳定前退出时，下次把 `pending` 和 `recent` 整批回退；`blocked` 的版本不回退而是隔离；第三次进入安全模式（停掉全部非内置插件）。在变更日志每个阶段中途退出，下次启动都落到第 10.1 节表里的结果；提交时先改 `current` 再清启动记录。回退后快照之后已发出的消息不再发送。启动完成后的正常停止不计入失败、不回退；启动中被停止，只有看门狗记过卡住才计入；失败能归到某个插件时只处理那个插件；`snapshotted` 阶段退出时恢复快照；启动保护和迁移期间 `/health` 返回 `booting`，桌面端不因此杀掉内核 |
| M1-7 | 禁用连接器和处理器（第 10.3 节） | 连接器确认后立即停调度，游标和队列保留；处理器立即停派发，在跑的任务默认跑完；代码等重启后才卸载；卸载仍要求先删除连接实例 |
| M1-8 | 应用插件令牌（第 8.4 节）；用户凭证与「以插件身份写入」（第 7.5 节） | Feed API 按声明拒绝越权。`filesystem`、`network:*`、`process:exec` 标成未强制。带成员凭证的写入返回 403；`server` 形态下未授权插件以自身身份写入被拒绝；旧插件仍能收到页面密钥；稍后执行的任务用任务凭证写入，按发起人当时的角色校验 |

### M2：市场与 npm 分发

| 编号 | 交付 | 做完的样子 |
|---|---|---|
| M2-1 | `CatalogSource`、`JsonCatalogSource`，format 2，以及 format 1 适配 | 同一套搜索接口能读官方 JSON；旧连接器市场 JSON 不用改格式就能出现在结果里 |
| M2-2 | npm 安装器覆盖全部插件类型；多仓库、作用域绑定、私有仓库凭据、`.npmrc` 只补凭据 | `@acme` 只从配置的私有仓库安装；`.npmrc` 改不了作用域路由；凭据不出现在清单文件和接口响应里 |
| M2-3 | 安装前校验：引擎版本、平台、`node_abi`、未声明的 `.node`、外部前置条件、插件依赖（含传递依赖和缺失来源）、`page_bridge` | 不满足的版本不能安装，原因写进接口错误；前置条件未满足时仍允许安装；`command` 只以 `--version` 执行，插件写的参数数组被拒绝；未登记的检查项不执行任何程序；`page_bridge` 不满足只加提示，不阻止安装 |
| M2-4 | 插件数据迁移与回滚（第 10.5 节）；数据版本记录；应用插件热更新的变更日志与观察期；链接目录插件的变更（第 12.2 节） | 连接器的 `up` 在下次启动、切换 `current` 之前执行，备份含数据库里的游标和队列；应用插件先停旧进程再迁移；迁移子进程失败则恢复快照并留在旧版本。代码的数据版本低于记录时不加载；保留数据后重装旧版本被拒绝；恢复快照时数据版本记录一起恢复，回滚后插件能正常加载。应用插件新版本 10 分钟内崩溃 3 次自动退回。链接目录按整个目录的指纹判断变化，只改代码也能被发现；`data_version` 变大时先迁移再加载，失败则禁用 |
| M2-5 | 市场生成：从 `CHANGELOG.md` 提取更新说明 | 缺少对应版本的更新说明时，生成脚本失败退出 |
| M2-6 | 主题令牌，以及界面标记改为「官方 / 第三方」 | 官方标记只认官方数据源里的 `official: true`；界面文案里不出现「已验证」 |
| M2-7 | 插件设置 `contributes.settings` | 设置能写入并在重启后读回，只存在该插件自己的数据里 |
| M2-8 | 市场主流程纵向验收 | 用真实的内核子进程和桌面端，按名称搜到插件，查看某个指定版本（不是最新版）的更新说明，安装后：应用插件能打开页面；连接器显示准确的「需要重启内核」提示，重启后生效 |

钉钉连接器和观测统计补正式版本号、`CHANGELOG.md`，并发布到对应的 npm 仓库，作为 M2-1、M2-5 的真实夹具来源。测试本身仍用本地假仓库，不访问外网。

### M3：清单文件、命令行与远程管理

| 编号 | 交付 | 做完的样子 |
|---|---|---|
| M3-1 | 插件专用角色：所有者、管理员、成员；管理接口拆到 `/v1/admin/plugins/*`（第 12.5 节） | 本地内核的唯一用户是所有者。成员能读不能改。仓库凭据和自动更新策略只有所有者能改 |
| M3-2 | `regenic-plugins.json`：写回、导入预览、对齐、锁定版本和完整性、`mode` 与 `source`（第 11.3、12.6 节） | 有 `lock` 时对齐安装的字节与锁定的完整性一致，传递依赖与 `regenic-plugins.lock.json` 一致，只从锁定的 `registry` 下载；新版本只在另一个仓库时不会静默切换来源。重启后仍按 `source` 对齐。「以清单为准」时自动更新不改变已安装版本。清单里的目录不存在时，只这一项失败。自动更新不安装新增权限、带来新依赖、生效方式更强、换来源的版本 |
| M3-3 | 命令行 `regenic plugins`：list、search、install、update、cancel、enable、disable、uninstall、sync、export、stats；非交互对齐；内核未运行时的离线模式（第 12.6、12.7 节） | 空目录上执行 `sync`，装齐清单里的插件，版本和完整性与源一致；退出码 0、1、2 与规则一致；连不上内核时不加 `--offline` 就报错退出；内核运行时 `--offline` 拿不到运行锁、不写任何文件；离线模式只写 `pending`，并在能连上数据库时拒绝降级到低于数据版本记录的版本 |
| M3-4 | 远程内核：按角色校验、审计日志、没有进程守护时的重启提示、本机插件事件日志与遥测开关（默认关闭，上报需先过隐私评审） | 审计日志记下操作者、时间、插件、从哪个版本到哪个版本、是否删除数据。没有守护进程时接口返回「需要服务器管理员重启内核」，不假装重启成功。`server` 形态默认不向官方上报 |
| M3-5 | 多实例部署的静态插件管理（第 7.7 节）；迁移中标记与接管；插件数据放共享存储及检查；紧急停用；应用插件只在主实例运行；共享的签名密钥与日志；命令行 `restore` | 两个内核实例连同一个 Postgres 时，写接口返回 409；同一插件的 `up` 只执行一次；代码的数据版本低于数据库记录的实例不加载该插件；启动保护只退回代码，已迁移的数据改为隔离。应用插件只在主实例上有进程，经任一实例打开页面看到同一份数据；一个实例签发的页面令牌在另一个实例上有效。`restore` 只在所有实例都停用该插件后执行。迁移期间其他实例对该插件的读写返回 503；迁移实例中途退出后，其他实例能接管并恢复。插件数据目录不共享时不迁移、不拉起应用插件。`disable` 在 10 秒内让所有实例停用该插件，重新部署后仍保持停用 |

### M4：运营化

做到时再补交付编号和用例。内容是：`ApiCatalogSource` 与市场后端、部署方锁定数据源、企业强制安装或禁止安装、批量更新、插件签名和「已验证发布者」、多实例部署的动态插件管理（第 7.7 节）。

### 长期

做到时再补。内容是：连接器迁出内核进程、language 和 recipe-pack、评分与开发者自助上架。

---

## 16. 自动化测试方案

测试完成后，用测试标题里的编号对照本节。缺编号就是没测到，多出来的编号就是文档没写，要补文档或删测试。

### 16.1 约定

- 沿用仓库现有的 `node:test`，不引入新的测试框架。内核用例放 `apps/api/test/plugin-*.test.cjs`，写法和现有 `connector-market-installer.test.cjs` 一样：临时目录、本地 tarball、拦截 `fetch` 的假 npm 仓库。
- 桌面的界面推导（按钮状态、文案、提示标记）放 `apps/desktop/test/plugin-market-ui.test.ts`，不启动 Electron。
- 命令行放 `packages/local-cli/test/plugins-cli.test.cjs`。
- **真实进程测试**：页面隔离、崩溃恢复、纵向验收这几类，注入的加载器和假会话证明不了。它们放 `apps/desktop/test/e2e/plugin-*.e2e.test.ts`，用 Playwright 的 Electron 模式拉起真实桌面端，内核用子进程拉起；崩溃恢复用子进程在指定阶段 `process.exit` 来模拟。这类用例数量控制在少数几条，跑法是 `pnpm --filter @regenic/desktop test:e2e`。16.3 里这些行在断言前标了「〔真实进程〕」。
- **断言编号**：16.3 每张表的每一行有一个断言编号，形如 `M1-6.03`：交付编号加该行在表里的序号（从 01 开始）。表格只在末尾追加新行，不插入、不删除；某条断言作废时把期望改成「（作废）」并保留这一行，编号不复用。
- 用例标题以断言编号开头，例如 `it("M1-6.03 稳定前崩溃则下次整批回退")`。一条断言对应一个 `it`，不把几条断言塞进同一个 `it`。
- 仓库加一个脚本 `scripts/plugin-test-checklist.mjs`：从本文 16.3 的表格生成断言编号清单，CI 里和测试输出比对（规则见 16.4）。
- 测试不访问外网，不依赖本机是否安装了 `dws`、是否登录了 npm。时间用注入的时钟，启动保护的 60 秒不真的等待。
- 现有 `connector-market-installer.test.cjs`、`connector-market.service.test.cjs` 保留，继续覆盖旧连接器市场。新行为写在新文件里，避免改旧测试时把旧协议的回归丢掉。
- 跑法与现在一致：`pnpm --filter @regenic/api test`、`pnpm --filter @regenic/desktop test`、`pnpm --filter @regenic/local-cli test`。对照时在输出里搜编号。

### 16.2 夹具

夹具放在 `apps/api/test/fixtures/plugins/`，由测试辅助模块读入，不单独成为可安装产物。

| 夹具 | 用途 |
|---|---|
| `connector-ok` | 能注册的连接器，含 `postinstall` 脚本，用来断言脚本不会执行 |
| `connector-crash` | 加载时抛错 |
| `connector-v2` | `data_version` 比 v1 高，带 `up` / `down` |
| `app-readonly` | 只声明 `events:read` 的应用插件 |
| `app-native` | 包内有 `.node` 文件但没有 `platforms` |
| `theme-ok` | 只含设计令牌的主题 |
| `bundle-dir` | 一个目录里放两个带清单的子插件 |
| `connector-dup-type` | 注册与 `connector-ok` 相同的 `connector_type` |
| `executor-slow` | 任务可由测试控制何时结束，可配置是否支持 `resume` |
| `boot-exit` | 启动后、稳定期前自行退出的内核启动夹具 |
| 假遥测端点 | 记录收到的请求，用来断言没有上报或上报内容不含私有信息 |
| `catalog-v1.json`、`catalog-v2.json` | 旧市场和新市场 |
| 假 npm 仓库 | 按包名和版本返回元数据与 tarball，可分别模拟公共源和 `@acme` 私有源 |
| 假命令执行器 | 前置条件检查注入这个执行器，不调用真实 `dws` |
| `app-page-a`、`app-page-b` | 两个带页面的应用插件，页面脚本会尝试读写 `localStorage`、跨来源请求、导航到别的来源，并把结果回报给测试 |
| `legacy-market-pending` | 旧连接器市场的插件目录快照：分别处于待生效更新、待生效回滚、待卸载三种状态 |
| `journal-crash` | 内核子进程启动参数，指定在变更日志的哪个阶段之后立刻退出 |
| `connector-sender` | 每次运行都向假外部端点发一条消息的连接器，用来断言回退后不重复发送 |
| `connector-deps` | 带一个按范围声明的传递依赖，假仓库里该依赖有两个版本 |
| `app-crashy` | 健康检查通过后按测试指定的次数和间隔退出的应用插件 |
| `app-writer` | 应用插件，后端收到页面请求后调用 Feed API 写入，可选择是否转交用户凭证，可登记稍后执行的任务 |
| `connector-hang` | 加载时同步死循环的连接器 |
| `connector-async-hang` | 驱动注册返回一个永远不完成的 Promise 的连接器 |
| 登记检查项文件 | `REGENIC_REQUIREMENT_CHECKS` 指向的测试文件，登记一个检查项 |

### 16.3 用例

期望列是断言，不是操作步骤。同一编号下的多条都要通过，该交付项才算完成。

**M1-1 目录、状态、旧 ID**

| 断言 | 期望 |
|---|---|
| 复制安装一个连接器 | `state.json` 有版本、`source.type = directory`、`mode = copy`、`integrity` |
| 旧 ID `bioby.insights` 首次启动 | `{dataRoot}/extensions/bioby.insights` 留在原处，不搬到插件包名目录；再次启动也一样 |
| 现有 `market-{哈希}` 目录里直接放着 `package.json` | 首次启动后，包被移到 `{编码后的包名}/{version}/`，`current` 指向它，`engines.regenic: "1.0"` 仍能加载 |
| 两个插件注册同一个 `connector_type` | 字典序靠后的插件整体加载失败，错误里写明类型已被谁注册；先加载的插件正常运行 |
| 新建连接实例 | 实例记录了 `plugin_id` |
| 存量实例没有 `plugin_id`，升级后首次启动 | 补写为当时注册该类型的插件；找不到注册者的实例标记为「插件缺失」，数据仍在 |
| 新版本去掉了一个仍有实例的类型 | 更新被拒绝 |
| `legacy-market-pending` 中的待生效更新（状态 `update_pending`），首次启动 | 转成新 `pending.to`；`current`、`version` 仍是旧版本，新版本由启动保护在下次重启时加载 |
| 旧市场留下了未完成的事务文件 `.regenic-market-transaction-*.json` | 先按旧逻辑完成或撤销这次事务，再迁到新布局；迁移后没有残留的事务文件 |
| `legacy-market-pending` 中的待生效回滚 | 转成指向旧版本的 `pending`，下次重启按启动保护生效 |
| `legacy-market-pending` 中的待卸载（状态 `uninstall_pending`） | 转成「卸载并保留数据」；下次重启后代码被删除，数据目录仍在 |
| 旧迁移进行到一半时进程退出，再次启动 | 迁移重跑，结果与一次跑完相同，没有重复目录或残留的 `.regenic-market-stage-*` |

**M1-2 从目录安装**

| 断言 | 期望 |
|---|---|
| 链接安装 | 插件目录下没有该插件的文件副本；`state.json` 的 `source.path` 指向原目录 |
| 改原目录后重新加载 | 加载到的导出版本号变为新值 |
| 复制安装后改原目录 | 已安装副本的内容不变 |
| `bundle-dir` | 预览返回两个子插件；只选一个时，另一个不出现在 `state.json` |
| 开发模式打开的应用插件 | 目录变化后只重启该插件进程，内核进程不退出 |
| 开发模式打开的连接器 | 不自动加载新代码；状态里出现「需要重启内核」 |
| 环境变量加载的插件 | 卸载接口拒绝；与用户安装的同 ID 冲突时，实际加载的是环境变量那一份 |

**M1-3 管理接口与任务**

| 断言 | 期望 |
|---|---|
| 安装进行到校验阶段时换一个服务实例读任务 | 任务状态仍在，阶段不回退到「未开始」 |
| 卸载仍有连接实例的连接器 | 接口拒绝，实例和插件目录都还在 |
| 回滚到上一版本 | `current` 指向旧版本，新版本目录保留到 `.trash` 或历史版本槽 |
| 只监听回环地址、未设置 `REGENIC_KERNEL_MODE` | 部署形态为 `local`，个人密钥安装成功 |
| 监听非回环地址，或 `REGENIC_KERNEL_MODE=server` | 部署形态为 `server`，有效个人密钥可安装市场连接器；目录源安装被拒绝；带 `.cli-token` 的本机请求成功 |
| `REGENIC_KERNEL_MODE=local` 但监听非回环地址 | 内核拒绝启动 |
| `.cli-token` 从非回环地址发来 | 拒绝 |
| 内核退出 | `.cli-token` 被删除 |
| 两个客户端同时安装两个不同的插件 | 下载并行进行；两次提交依次完成，都成功 |
| 下载期间同一插件已被另一个任务提交 | 后提交的任务失败，提示状态已变化；先提交的结果保留 |
| 持有提交锁的进程已经不存在 | 系统已释放文件锁，下一个请求成功提交 |
| 内核启动时有未提交的任务 | 任务被标记为「已中断」，对应 `.staging` 被清理 |
| 撤销一个待生效的连接器更新 | `pending` 和待生效版本目录被删除；`current`、`version` 不变；待重启列表里没有这一项 |
| 对带 `pending` 的插件再更新到更高版本 | `pending.to` 换成新版本，旧的待生效目录被删除 |
| 对带 `pending` 的插件卸载 | 先撤销 `pending`，再按卸载规则处理 |
| 卸载应用插件，默认选项 | 代码被删除；`{dataRoot}/extensions/{id}` 仍在，出现在「已卸载但保留数据」；重装后数据被复用 |
| 卸载时选择同时删除数据 | 数据目录、`.backups`、插件设置、该插件的钥匙串凭据都被删除 |
| `server` 形态的管理员选择同时删除数据 | 拒绝；所有者执行成功；审计日志记录删除了数据 |
| `local` 形态，请求带 `X-Forwarded-For` 或 `Forwarded` | 返回 403，日志提示设置 `REGENIC_KERNEL_MODE=server` |
| `local` 形态，`Host` 是非回环的主机名 | 返回 403 |
| `server` 形态，个人密钥调用 `POST /v1/me/plugins/reload` 或旧连接器市场的安装接口 | 拒绝，与 `/v1/admin/plugins/*` 结果一致 |
| 内核运行期间 | 内核持有 `.kernel.lock`；另一个进程尝试加锁失败 |
| 第二个内核实例用同一个插件目录启动 | 拿不到运行锁，报错退出，第一个内核不受影响 |

**M1-4 应用宿主与页面代理**

| 断言 | 期望 |
|---|---|
| 安装 `app-readonly` | 只拉起这一个插件进程；健康检查通过后状态为运行中；进程只监听 `127.0.0.1` |
| 请求 `/v1/me/plugins/{其他插件}/app/...` | 不会转发到 `app-readonly` 的端口 |
| 桌面端打开页面 | 加载的地址是 `regenic-plugin://` 开头的插件专属来源，不是内核地址，也不是插件端口；响应和页面里都没有插件令牌 |
| 成员通过页面触发写接口 | 返回 403，数据不变 |
| 更新应用插件 | 内核进程不退出；该插件进程重启后健康检查通过 |
| 〔真实进程〕打开 `app-page-a` 和 `app-page-b` | 两个页面的来源不同，会话分区不同；A 写入的 `localStorage` 在 B 里读不到 |
| 〔真实进程〕`app-page-a` 导航到 B 的来源或任意外部地址 | 导航被阻止，页面仍停在 A |
| 〔真实进程〕所有者打开页面，页面脚本检查请求头、存储和全局对象 | 找不到个人密钥和插件令牌 |
| 页面令牌调用 `/v1/me/plugins` 或其他插件的代理地址 | 返回 401 |
| 页面令牌过期（注入时钟走过 15 分钟且未续期） | 再请求返回 401 |
| 成员身份的页面令牌通过桥接调用插件声明过的写接口 | 返回 403，数据不变 |

**M1-5 生效方式**

| 断言 | 期望 |
|---|---|
| 连接器首次安装 | 没有待重启项，新驱动已注册 |
| 连接器更新 | `pending.to` 是新版本，`pending.restart` 为 `restart_kernel`；`version` 和 `current` 仍是旧版本；重启前加载到的仍是旧版本导出 |
| 同时更新两个需要重启的插件 | 待重启列表有两项，重启动作只有一次 |
| 清单声明的 `restart` 强于类型默认值 | 协调结果取声明值 |
| 连接器清单去掉 `onStartup` | 清单被拒绝，插件不加载 |
| 应用插件使用默认激活 | 安装后进程不启动；打开页面后才启动 |
| 两项待重启 | 横幅文案同时列出两个插件；重启动作计为一次 |

**M1-6 启动保护**

抛错和时钟用注入的加载器与时钟，不等待 60 秒。进程退出另用一个会在稳定期前自行退出的启动夹具，拉起两次。

| 断言 | 期望 |
|---|---|
| 一个插件加载抛错、另一个正常 | 抛错的退回上一版本并记下日志；正常的状态为运行中；内核启动结果为成功 |
| 首次安装的插件加载抛错 | 标记为加载失败，不制造一个不存在的「上一版本」 |
| 启动夹具在稳定期前退出，再次启动 | 读到未清除的 `boot.json`，本次全部待生效变更退回上一版本；`current` 仍指向旧版本 |
| `boot.json` 有未清除的记录且这是第 2 次尝试 | 本次全部待生效变更退回上一版本 |
| 第 3 次尝试 | （作废：第 3 次尝试的处理取决于失败能否归因、有没有待生效变更，见本表末尾） |
| 时钟走过稳定期 | `boot.json` 的尝试记录被清除；`version` 和 `current` 改为新版本，`pending` 被删掉 |
| 首次热注册一个连接器后，进程在稳定期内退出 | 下次启动时 `recent` 里有它；第 2 次尝试把它标记为加载失败并跳过，其他插件正常加载，不进入安全模式 |
| 应用插件更新生效后，进程在稳定期内退出 | 下次启动时它退回旧版本 |
| 热加载变更稳定 60 秒 | `recent` 里移除这一项 |
| 〔真实进程〕`journal-crash` 在 `snapshotted` 之后退出，再启动 | （作废：`snapshotted` 改为恢复快照，见本表末尾） |
| 〔真实进程〕在 `migrated` 之后退出，再启动 | 数据与快照一致，`current` 仍是旧版本 |
| 〔真实进程〕在 `loaded` 之后退出，再启动 | 按稳定期内崩溃处理：快照恢复，尝试次数加一 |
| 〔真实进程〕在 `committing` 中改完 `current`、清启动记录之前退出，再启动 | 提交继续完成：`version`、`current` 是新版本，`pending` 删除，`boot.json` 清除，不发生回退 |
| 恢复流程本身执行到一半再次退出 | 第三次启动的结果与一次恢复完成相同 |
| 目标版本 `rollback: blocked`，稳定前崩溃，第 2 次尝试 | 不加载旧代码；插件状态为「已隔离」，`enabled: false`，数据保持迁移后的样子；其他插件正常 |
| `connector-sender` 更新后在稳定期内发出一条消息，随后崩溃回退 | 回退后旧版本运行一轮，假外部端点只收到这一条一次；快照里该消息显示为已发送 |
| 快照之后新入队、尚未发出的消息，回退后 | 仍在队列中，由旧版本发出 |
| 〔真实进程〕连接器更新生效后 20 秒向内核发 `SIGTERM`，再启动 | `boot.json` 记有干净退出；尝试次数不变；加载的仍是新版本，稳定期重新计算；没有回退 |
| 〔真实进程〕同上但发 `SIGKILL` | 计入一次尝试，按稳定前崩溃处理 |
| 首次热注册连接器后 20 秒干净退出，再启动 | 连接器正常加载，没有被标记为加载失败 |
| `migrated` 之前收到停止信号 | 迁移子进程被终止，快照恢复，回到 `staged`，尝试次数不变 |
| 启动保护执行迁移期间请求 `/health` | 返回 `status: booting` 和当前插件；其他接口返回 503 |
| 桌面端等待一个持续 `booting`、阶段有进展的内核超过 30 秒 | 不杀内核，不计入失败；内核就绪后正常连接 |
| 〔真实进程〕新版本连接器加载时卡住，内核在加载阶段收到 `SIGTERM`，再启动 | （作废：是否计入改由看门狗记录决定，见本表末尾） |
| 〔真实进程〕启动保护迁移期间收到 `SIGTERM`，再启动 | 不计入尝试；快照已恢复，迁移重新执行 |
| 链接插件的代码被改过但 `pending`、`recent` 都为空，内核启动失败后再启动 | （作废：第 1 次不能归因的失败改为原样重试，见本表末尾） |
| 〔真实进程〕`journal-crash` 在 `snapshotted` 之后、`up` 执行到一半时退出，再启动 | 快照被恢复，数据与迁移前一致，数据版本记录是旧值；日志回到 `staged` |
| 〔真实进程〕快照写到一半（没有完成标记）时退出，再启动 | 半份快照被删除；数据没有变化；日志在 `staged` |
| 〔真实进程〕`connector-hang` 加载时同步卡住超过 30 秒，然后收到 `SIGTERM` | `boot.json` 有「卡在 connector-hang」；下次启动计入失败，只退回或禁用 `connector-hang`，其他插件正常加载 |
| 〔真实进程〕正常启动的加载阶段（没有卡住）收到 `SIGTERM`，没有待生效变更 | 不计入失败；下次启动所有插件照常加载，环境变量插件没有被禁用 |
| 同上，但这一轮有待生效变更 | 不计入失败；待生效变更没有被退回，下次启动照常加载 |
| `connector-async-hang` 的驱动注册 60 秒内没有完成（注入时钟） | 这个插件判为加载失败，按第 3 步处理；内核继续启动，没有被停止 |
| 〔真实进程〕加载某个插件时进程崩溃（加载标记还在） | 下次启动只处理这个插件，其他插件照常 |
| 连续失败 1 次，不能归因，没有待生效变更 | 原样重试，不禁用任何插件 |
| 连续失败 2 次，不能归因，没有待生效变更 | 只禁用链接目录插件和环境变量插件，市场安装的插件照常运行 |
| 连续失败 3 次，任何情况 | 进入安全模式 |
| 能归因的失败连续出现 3 次（每次归到不同插件） | 前两次各只处理对应的插件；第 3 次进入安全模式 |
| `/health` 不响应 45 秒 | 桌面端不停止内核 |
| `/health` 不响应超过 60 秒 | 桌面端停止并重新拉起内核；桌面端自己不计数 |
| 第 2 次失败归到插件 X，X 之外有一个插件停在 `loaded` 阶段 | 那个插件不恢复快照，下次启动直接加载新代码，稳定期重新计算 |
| 连续失败 2 次，不能归因，这一轮有待生效变更 | 进入安全模式：非内置插件全部 `enabled: false`，内置插件仍加载 |

**M1-7 禁用连接器**

| 断言 | 期望 |
|---|---|
| 禁用一个已有实例、队列里有消息的连接器 | 接口返回后实例即为已暂停，且不再被调度拉取；游标、配置还在；队列条数不变，且没有发出。驱动仍留在进程里，直到重启 |
| 重新启用 | 同步从原游标继续；队列按原顺序发出 |
| 队列消息的入队时间早于 24 小时 | 重新启用后这几条停在「待确认」，不自动发出 |
| 规则向已暂停实例回写 | 回写结果为「目标不可用」，规则运行本身不因此失败 |
| 禁用一个有任务在跑的处理器 | 接口返回后新任务不再派发给它；匹配到的新工作排队等待；在跑的任务继续运行直到结束 |
| 禁用后默认的重启 | 等在跑任务结束后才重启内核 |
| 禁用后选择立即重启 | 在跑任务被标记为「已中断（插件变更）」；重新启用后，支持 `resume` 的任务恢复，不支持的保持已中断 |

**M1-8 应用插件权限**

| 断言 | 期望 |
|---|---|
| `app-readonly` 的令牌调用写消息接口 | 拒绝 |
| 订阅未声明的事件类型 | 订阅请求被拒绝，收不到该类型事件 |
| 同一插件声明了 `filesystem` | 详情里的这一项是「声明，未强制」，不是「已强制」 |
| 代理转发给插件的请求 | 带有 `X-Regenic-User-Assertion`，内容是当前用户、角色、插件 ID，签名可验证 |
| 插件后端带成员的凭证调用写接口（插件声明了 `events:write`） | 返回 403，数据不变 |
| 带管理员的凭证调用写接口 | 成功；审计日志记录该用户 |
| 同一个凭证使用第二次，或 60 秒后使用 | （作废：凭证改为在一次代理请求内可多次使用，见本表末尾） |
| A 插件的凭证被 B 插件的令牌使用 | 拒绝 |
| `server` 形态，插件不带凭证写入，所有者未授权 | 拒绝 |
| 同上，所有者打开「允许以插件身份写入」 | 成功；审计日志记录插件 ID |
| `local` 形态，插件不带凭证写入 | 成功 |
| `extension_protocol: "1"` 的插件经代理收到请求 | 请求头带有它启动时拿到的 `X-Regenic-Page-Secret`，插件返回 200 |
| `app-writer` 在一次请求里用同一个管理员凭证写入 3 次 | 3 次都成功 |
| 插件返回响应之后再用这个凭证 | 拒绝 |
| 请求一直没结束，超过 60 秒后使用凭证（注入时钟） | 拒绝 |
| 请求期间带凭证登记一个稍后执行的任务，发起人是管理员 | 任务执行时写入成功，审计日志记录发起人 |
| 同上，任务执行前发起人被降为成员 | 任务失败，数据不变 |
| 登记任务后拿到的任务凭证，在请求结束后用于写入（发起人是管理员） | 成功 |
| 任务被标记完成后再用任务凭证写入，或登记 24 小时后使用（注入时钟） | 拒绝 |
| B 插件使用 A 插件登记的任务凭证 | 拒绝 |

**M2-1 市场数据源**

| 断言 | 期望 |
|---|---|
| 用名称片段搜索 `catalog-v2.json` | 命中插件，未命中的不在当前页 |
| `/kind:connector`、`/category:crm`、`/source:acme` | 结果集与过滤条件一致 |
| 读入 `catalog-v1.json` | 旧条目被适配成统一模型，`kind` 为 connector，能被搜索到 |
| 锁定源、用户源、官方源有同一个插件 ID | 搜索结果只有锁定源那一条，详情来源是锁定源 |

**M2-2 安装来源**

| 断言 | 期望 |
|---|---|
| 安装 `@acme` 作用域，公共源也有同名包 | 下载地址落在私有源；公共源的 tarball 没有被请求 |
| 私有源返回 401 | 安装失败，错误里不包含凭据 |
| `.npmrc` 写了 `@regenic:registry=` 指向另一个仓库 | `@regenic` 的包仍从公共 npm 下载；另一个仓库没有收到请求 |
| `.npmrc` 写了默认 `registry=` | 没有作用域的包仍从公共 npm 下载 |
| 钥匙串没有凭据，`.npmrc` 有地址完全一致的凭据 | 使用 `.npmrc` 的凭据；地址不完全一致的条目不被使用 |
| 安装运行依赖时调用 `npm` | 传入的是内核生成的临时 `.npmrc`，不是用户目录下的那份 |
| 导出的清单文件和安装接口响应 | 全文搜索不到凭据字段的值 |
| `connector-ok` 的 `postinstall` | 安装完成后脚本留下的文件不存在 |
| tarball 含路径越界或符号链接 | 安装失败，目标目录没有被写出的文件 |
| 完整性与市场 JSON 不一致，或下载地址是 `http:` | 安装失败，`.staging` 被清空 |

**M2-3 安装前校验**

| 断言 | 期望 |
|---|---|
| `engines.regenic` 不包含当前内核版本 | 安装被拒绝，错误写明需要的版本和当前版本 |
| `platforms` 不含当前平台，或 `node_abi` 不匹配 | 安装被拒绝 |
| `app-native` | 安装被拒绝，原因是包内有 `.node` 但未声明平台 |
| 前置条件的假执行器返回非 0 | 安装仍然成功；插件状态里该条件为未满足，并带上 `hint` |
| 前置条件 `type: command` 的 `name` 含 `/`，或是 `sh` / `bash` | 检查结果为失败，执行器没有被调用 |
| 前置条件的执行器超过 5 秒不返回 | 检查结果为失败；执行器收到的是参数数组 |
| `type: node` | 比较的是内核进程的 Node 版本，没有启动系统里的 `node` |
| 依赖未安装 | 安装计划里同时包含依赖，以及依赖的依赖；取消确认则一个都不安装 |
| 依赖不在任何市场源、也未安装 | 整次安装失败，错误里有缺失的插件 ID，磁盘上没有新目录 |
| 依赖已禁用 | 本插件状态为「等待依赖」，进程或驱动未注册 |
| 被依赖方执行禁用 | 响应里列出将一并停用的插件；确认后这些插件也不再处于运行中 |
| 新版本不满足依赖方的版本范围 | 更新被拒绝 |
| 清单里两个插件互相依赖 | 市场生成和安装都拒绝 |
| 桌面端上报的 `page_bridge` 低于插件要求 | 插件状态仍为运行中；打开页面的接口返回不兼容，并带上要求的版本 |
| tarball 的 `optionalDependencies` 没有打进包内 | 安装被拒绝 |
| `type: command` 的条目带了 `check` 参数数组（例如 `["rm", "-rf", "x"]`） | 清单校验拒绝这一条；执行器没有被调用 |
| `type: command` 合法 | 执行器收到的参数恰好是 `[name, "--version"]` |
| `type: check` 引用登记检查项文件里的 `id` | 执行器按登记的命令调用，结果写入状态 |
| `type: check` 引用一个未登记的 `id` | 执行器没有被调用；状态为「无法自动检查」，显示插件的 `hint` |
| 桌面端上报的 `page_bridge` 低于插件要求，查看市场列表 | 安装按钮可用；卡片带「需要桌面端更高版本才能显示页面」的提示标记 |

**M2-4 数据迁移与回滚**

| 断言 | 期望 |
|---|---|
| 更新到 `connector-v2` 并重启 | 切换 `current` 之前，备份里既有数据目录，也有该插件的游标和待发送队列快照；`up` 在子进程里收到的 `from`、`to` 正确；读不到其他插件的数据 |
| 重启前、启动还没开始 | `up` 没有运行，`current` 仍是旧版本 |
| 更新一个正在运行、`data_version` 有变化的应用插件 | `up` 开始时旧进程已经停止；迁移期间发给它的事件在迁移完成后才投递 |
| 应用插件 `up` 失败 | 快照恢复后，旧进程被重新拉起，排队的事件投递给旧进程 |
| `up` 抛错或子进程超时 | 新版本未激活；游标和队列与快照一致；当前版本仍是旧版本 |
| `rollback: safe` 且提供了 `down` | 回滚后 `down` 被调用，当前版本为旧版本 |
| `rollback: backup_required` | 未确认时版本不变；确认后数据等于备份，当前版本为旧版本 |
| `rollback: blocked` | 回滚接口拒绝，版本和数据都不变 |
| 自动回滚碰到 `blocked` 且没有备份 | 不回滚代码，状态记为加载失败并保留日志 |
| 首次安装 `connector-v2` | 数据版本表里写入它的 `data_version` |
| 数据版本记录比代码高（直接改表模拟） | 插件不加载，状态为「数据版本高于代码」 |
| 在 `connector-v2` 上选择回滚到 v1，v2 提供了 `down` | 先执行 `down`，记录改为 v1 的数据版本，再切换代码 |
| 同上，v2 没有 `down` 也没有对应备份 | 回滚被拒绝，提示这个版本读不懂现有数据 |
| 卸载 `connector-v2` 保留数据，再安装 v1 | 安装前就被拒绝，提示保留数据的数据版本；市场版本列表把 v1 标为不可安装 |
| 同上，先删除保留的数据再装 v1 | 安装成功 |
| 〔真实进程〕应用插件更新在 `migrated` 阶段内核被 `SIGKILL`，再启动 | 快照恢复，拉起旧版本 |
| `app-crashy` 新版本健康检查通过后 10 分钟内崩溃 3 次（注入时钟） | 自动退回上一版本；提示反复崩溃已恢复 |
| `app-crashy` 新版本 10 分钟内只崩溃 2 次 | 不退回；观察期结束后提交 |
| 版本没变的应用插件 10 分钟内崩溃 5 次 | 停止重启，状态为「反复崩溃，已停止」 |
| 链接安装 `connector-v2` 的目录，把目录内容换成 `data_version` 更高的代码后重新加载 | 先快照再执行 `up`，数据版本记录更新，然后加载新代码 |
| 同上，`up` 失败 | 快照恢复；插件禁用，状态为「加载失败（目录插件）」 |
| 链接目录的代码换成 `data_version` 更低的 | 不加载，状态为「数据版本高于代码」 |
| 链接目录只改了代码、`data_version` 不变，新代码加载即崩溃 | 进入启动保护；插件禁用，内核正常启动 |
| 链接目录只改了一个源码文件，`package.json` 没动 | 目录指纹变化，这次改动被记为待生效变更 |
| 只改了链接目录下 `node_modules` 里的文件 | 指纹不变，不产生待生效变更 |
| `connector-v2`（`backup_required`）更新后，用户确认回滚到 v1 | 数据版本记录恢复为 v1 的值；v1 正常加载，状态为运行中 |
| 更新到 `connector-v2` 后稳定前崩溃，启动保护自动退回 v1 | 数据版本记录恢复为 v1 的值；v1 正常加载 |
| `app-crashy` 新版本在观察期内反复崩溃，自动退回 | 数据版本记录恢复为旧值；旧版本进程正常拉起 |
| 快照目录 | 快照里包含数据版本记录；插件数据目录的快照不包含 `.backups` 本身 |

**M2-5 更新说明**

| 断言 | 期望 |
|---|---|
| `CHANGELOG.md` 含该版本 | 生成的市场 JSON 里 `changelog_md` 与该版本小节一致 |
| 缺少该版本小节 | 生成脚本以非 0 退出，不写出市场 JSON |

**M2-6 主题与官方标记**

| 断言 | 期望 |
|---|---|
| 安装 `theme-ok` 并选用 | 令牌覆盖对应的界面变量；未提供的令牌仍是默认值 |
| 正在使用的主题被禁用 | 当前主题回到默认 |
| 官方数据源里 `official: true` | 详情里的标记为「官方」 |
| 私有数据源里写了 `official: true` | 标记为「第三方」，不是「官方」 |
| 桌面端市场文案模块 | 输出中不包含「已验证」 |

**M2-7 插件设置**

| 断言 | 期望 |
|---|---|
| 写入一项声明过的设置 | 读回的值相同 |
| 写入未声明的键 | 被拒绝，存储内容不变 |
| 重启服务实例 | 读回的仍是写入的值，且文件位于该插件自己的数据目录 |

**M2-8 市场主流程纵向验收**

目标是〔真实进程〕：真实桌面端 + 内核子进程 + 假 npm 仓库和夹具市场。当前切片先覆盖两条可自动跑的主路径（`apps/api/test/plugin-main-flow.test.cjs`、`apps/desktop/test/plugin-main-flow.test.ts`）：安装连接器后热注册驱动，不必重启即可配置并同步；安装 Insights 不重启内核，App Host 拉起后侧栏入口可打开页面。其余「〔真实进程〕」行仍待 Playwright Electron。

| 断言 | 期望 |
|---|---|
| 〔真实进程〕在市场搜索框输入插件名称的一部分 | 结果列表出现该插件 |
| 〔真实进程〕在详情里选一个不是最新的历史版本 | 显示的更新说明是该版本的小节 |
| 〔真实进程〕安装应用插件 `app-page-a` | 安装完成后侧边栏出现入口，点开页面正常显示 |
| 〔真实进程〕安装 `connector-ok` 的新版本（已装旧版本） | 显示「需要重启内核」并列出该插件；点击重启后，内核重启完成，详情显示新版本，提示消失 |

**M3-1 角色**

| 断言 | 期望 |
|---|---|
| 成员调用安装、卸载、对齐 | 拒绝；已安装列表的读接口成功 |
| 管理员调用安装 | 成功 |
| 管理员修改仓库凭据或自动更新策略 | 拒绝 |
| 所有者修改上述两项 | 成功 |
| 本地内核、不带角色的个人密钥 | 按所有者处理，安装成功 |

**M3-2 清单文件**

| 断言 | 期望 |
|---|---|
| 「本机记录」下从市场安装 | `plugins` 和 `lock` 都写入该版本和完整性 |
| 对齐一份带 `lock` 的清单 | 安装的 tarball 完整性与 `lock` 一致；范围内有更高版本也不会装更高的 |
| 预览一份多了、少了、版本不同的清单 | 预览分别列出将要安装、将要更新、将要移除；默认不带 prune 时，清单外的已安装插件仍在 |
| 「以清单为准」下触发自动更新 | 已安装版本不变；更新列表里仍能看到新版本 |
| 导入时选择以清单为准，然后重启服务 | `mode` 为 `authoritative`，`source` 仍是导入时的路径或 URL；下一次对齐读的是这个来源 |
| 清单里的 `dir` 在这台机器上不存在 | 这一项失败且错误含「目录不存在」；其他插件安装成功；退出码非 0 |
| 「以清单为准」下在界面里安装另一个插件 | 本机清单副本被改写，并带上与清单来源不一致的标记 |
| 自动更新候选的 `rollback` 为 `blocked`，或 `data_version` 与当前不同 | 该版本不会被自动安装 |
| 安装 `connector-deps` 后导出，假仓库随后发布了传递依赖的更高版本，再对空目录对齐 | 装到的传递依赖版本与 `regenic-plugins.lock.json` 一致，不是更高的版本 |
| 依赖锁与安装结果不一致（篡改锁里的完整性） | 这一项失败，插件目录没有被写入 |
| 锁定的 `registry` 是私有源，公共源也有同名同版本 | 只请求私有源 |
| 更新时新版本只存在于另一个仓库 | 界面需要确认来源变化；命令行不加 `--allow-registry-change` 时这一项失败；自动更新只提示 |
| 自动更新候选比当前版本多了 `secrets` 权限 | 不自动安装；更新页签显示「新增权限：读取账号凭据」 |
| 自动更新候选新增了一个未安装的插件依赖 | 不自动安装，任何插件都没有被装上 |
| 「仅无需重启的插件」策略下，候选版本要求重启内核 | 不自动安装 |
| 自动更新候选的 `kind` 与当前不同 | 不自动安装 |
| 手动更新到多了权限的版本 | 确认框列出「新增权限」，未确认时版本不变 |

**M3-3 命令行**

| 断言 | 期望 |
|---|---|
| 对空插件目录执行 `sync` | 退出码 0；`list` 的版本和完整性与清单的 `lock` 一致 |
| 非交互 `sync`，清单里有一个 `data_version` 变化的更新 | 退出码 2；没有任何插件被安装或更新；输出列出这一项 |
| 同上，加 `--yes` | 全部执行；迁移前做了快照；退出码 0 |
| `--prune --yes` 要移除一个仍有连接实例的连接器 | 这一项没被移除；其他变更已执行；退出码 1 |
| 内核未运行时执行 `sync --offline` | 输出第一行说明处于离线模式；新版本只出现在 `pending`，`current` 和 `version` 不变；没有执行 `up` |
| 离线 `sync` 之后启动内核 | 启动保护加载 `pending`；稳定后 `version` 改为新版本 |
| 离线 `sync` 装进一个启动即崩溃的连接器版本，然后启动内核 | 第 2 次尝试退回旧版本，内核可用 |
| 离线模式执行回滚或 `--purge-data` | 拒绝，提示需要运行中的内核 |
| 内核运行时执行 `sync` | 走内核接口，不进入离线模式 |
| `cancel` 一个待生效的插件 | 与 M1-3 撤销的断言一致 |
| `uninstall --purge-data` | 与 M1-3 删除数据的断言一致 |
| `export` 后再对另一个空目录 `sync` | 两份 `list` 的版本和完整性相同 |
| `search` 一个只存在于夹具市场的名称 | 输出包含该插件 ID |
| 内核未运行、不加 `--offline` 执行 `sync` | 报错退出，提示可加 `--offline`；插件目录没有任何变化 |
| 内核正在运行，但 `.cli-token` 对当前用户不可读，执行 `sync --offline` | 拿不到内核运行锁，报错退出；插件目录没有任何变化 |
| 离线 `sync` 执行期间启动内核 | 内核等到离线命令结束、释放运行锁后才继续启动 |
| 离线 `sync` 的清单把插件降到低于数据版本记录的版本 | 这一项失败，错误写明保留数据的数据版本；`pending` 里没有它；退出码 1 |
| 离线 `sync` 连不上数据库 | 照常写 `pending`；输出列出「未检查数据版本」的插件；退出码 0 |
| 同上，加 `--require-db` | 不写任何文件，退出码 1 |

**M3-4 远程管理**

| 断言 | 期望 |
|---|---|
| 成员身份请求管理接口 | 与 M3-1 的成员断言相同 |
| 安装、更新、回滚、对齐各执行一次 | 审计日志四条，字段含操作者、插件 ID、源版本、目标版本 |
| 请求重启且没有配置进程守护 | 响应说明需要服务器管理员重启；内核进程仍在；待重启项仍在 |
| `server` 形态，完成一次安装 | 没有向官方遥测地址发请求；本机插件事件日志里有这次安装 |
| `local` 形态，用户开启遥测，安装一个 `@acme` 作用域插件 | 上报的事件里插件 ID 为「私有插件」，没有仓库地址、目录路径、凭据 |
| `local` 形态，未开启遥测（默认） | 没有向官方遥测地址发请求 |
| 执行 `stats` | 输出安装成功率、自动恢复比例等指标，数据来自本机事件日志 |

**M3-5 多实例部署**

这一组需要 Postgres，用现有测试约定的 `TEST_DATABASE_URL`；两个内核实例用子进程拉起，各自一个插件目录。没有配置数据库时这一组算作没通过（第 16.4 节），CI 必须提供。

| 断言 | 期望 |
|---|---|
| 〔真实进程〕两个实例连同一个数据库 | 两个实例都登记了心跳；写接口返回 409，读接口正常 |
| 只有一个实例在线，未设置 `REGENIC_PLUGIN_MANAGEMENT` | 写接口正常 |
| 单实例但设置了 `REGENIC_PLUGIN_MANAGEMENT=static` | 写接口返回 409 |
| 一个实例停止心跳超过 30 秒 | 剩下的实例不再算多实例 |
| 〔真实进程〕两个实例同时启动，都装着 `connector-v2`，数据库记录还是 v1 | `up` 只执行一次；两个实例都加载了 v2 |
| 〔真实进程〕滚动部署：A 已迁移到 v2，B 仍是 v1 代码 | B 不加载该插件，状态为「数据版本高于代码」；B 的其他插件正常 |
| 〔真实进程〕A 上 v2 迁移后稳定前崩溃 | A 重启后不恢复数据快照，插件被隔离；数据库的数据版本仍是 v2 |
| `regenic plugins restore` 在还有实例运行该插件时执行 | 拒绝，列出还在运行的实例 |
| 〔真实进程〕两个实例在线，装着 `app-readonly` | 只有主实例上有这个插件的进程 |
| 〔真实进程〕经非主实例打开插件页面 | 请求被转到主实例；两个实例打开看到的数据相同 |
| 〔真实进程〕停掉主实例 | 另一个实例成为主实例后拉起应用插件；切换期间页面请求返回 503 |
| 实例 A 签发的页面令牌和用户凭证拿到实例 B 上使用 | 验证通过；凭证在 A 上的请求结束后，在 B 上同样失效 |
| 在实例 A 上执行 `restore`，在实例 B 上查询审计日志 | 能查到这条记录 |
| 实例正常停止 | 它的心跳记录被删除，剩下的实例立刻不再算多实例 |
| 〔真实进程〕A 迁移 `connector-v2` 期间，经 B 读取或修改该连接器的配置 | 返回 503；迁移完成后 B 的请求恢复正常 |
| A 写下「迁移中」标记后 | 等待超过 5 秒的缓存时间才开始快照 |
| 〔真实进程〕A 在 `up` 执行一半时被 `SIGKILL`，B 是旧代码 | A 心跳过期后，B 拿到迁移锁，用共享存储里的快照恢复数据和数据版本记录，清除标记；B 上的这个插件按旧版本恢复运行 |
| 〔真实进程〕同上，A 在快照写完之前被 `SIGKILL` | B 删除半份快照、清除标记；数据没有变化 |
| 两个实例的插件数据根目录不是同一个共享目录 | 两个实例都不执行迁移、不拉起应用插件，提示目录不是共享存储；不需要迁移的连接器照常运行 |
| 〔真实进程〕在 A 上执行 `disable` | 10 秒内两个实例的心跳都上报该插件已停用；连接器不再被调度 |
| 静态模式下用个人密钥或管理员身份调用 `disable` | 拒绝 |
| `disable` 后重新部署（实例重启） | 插件仍是停用，插件页显示「所有者已临时停用」 |
| 执行 `enable` | 插件按清单恢复运行 |
| 主实例失去主实例身份但进程还在 | 它停掉应用插件；新主实例等它的心跳不再上报运行中的应用插件后才拉起 |

### 16.4 对照方法

1. 跑完三个包的单元测试和桌面端的真实进程测试，收集标题以断言编号（如 `M1-6.03`）开头的用例。
2. `scripts/plugin-test-checklist.mjs` 从 16.3 生成全部断言编号（标了「（作废）」的除外），逐个对照：每个编号必须恰好有一条**通过**记录。
3. 跳过（`skip`、`todo`）、失败、缺失都算没通过。真实进程测试因环境原因没跑（例如 CI 机器没有图形环境），这些编号同样算没通过，不能因为跳过而算完成。
4. 输出里有、16.3 里没有的编号，视为文档落后于实现，先改本文再算通过。
5. 一个交付编号下的全部断言编号都通过，这个交付项才算完成。
6. 现有连接器市场测试继续单独通过，不计入上面的编号。

---

## 17. 成功指标

| 指标 | 目标（M2 上线后 30 天） |
|---|---|
| 通过市场或目录完成安装的比例（相对环境变量） | ≥ 90% |
| 安装成功率（开始安装 → 运行中） | ≥ 98% |
| 从打开插件页到完成首次安装的中位时长 | ≤ 60 秒 |
| 需要重启的更新中，用户在 24 小时内完成重启的比例 | ≥ 80% |
| 激活失败后自动回退成功率 | 100% |
| 插件导致启动失败后，最多 3 次尝试内恢复到可用内核的比例 | 100%（第 3 次进入安全模式兜底） |
| 插件导致启动失败后，第 2 次尝试内恢复、无需进入安全模式的比例 | ≥ 95% |

启动保护允许前两次尝试失败，所以不使用「启动失败为 0」这类指标，而是衡量失败后能否自动恢复。

**数据来源**

- 埋点事件：`plugin_search`、`plugin_view`、`plugin_install_start/success/fail`、`plugin_update`、`plugin_restart_prompt_shown/accepted/deferred`、`plugin_rollback`、`plugin_uninstall`、`plugin_dir_install`、`plugin_boot_recovered`、`plugin_safe_mode_entered`。
- 埋点只记录插件 ID、版本、类型、来源类型、结果和耗时。不记录私有仓库地址、目录路径、凭据、连接实例内容。私有作用域的插件 ID 只上报为「私有插件」。
- Regenic 目前没有遥测。这里新增一个遥测开关，所有部署默认关闭；用户在设置里明确开启后才向官方上报，可以随时关闭。`server` 形态和设置了 `REGENIC_TELEMETRY=off` 的部署，界面上不提供开启选项。新增遥测本身需要单独做隐私评审，评审通过前不上线上报，只写本机日志。
- 私有部署和关闭遥测的环境里，同样的事件写进本机的插件事件日志（与审计日志同一处，保留 90 天），管理员可以用 `regenic plugins stats` 在本机查看上表的指标。官方的 30 天目标只按开启遥测的安装统计；遥测上线前，上表目标用内部安装和愿意提供 `stats` 输出的客户来核对。

---

## 18. 待决问题

1. **重启粒度**：连接器更新是否可以做到「只重新加载这一个连接器」，而不重启整个内核？这需要内核支持卸载已注册的 driver 和清理 `require` 缓存，收益高但风险大。远程内核下重启影响所有用户，这个问题更突出。建议 M4 评估。
2. **插件目录位置**：当前插件目录固定在 `~/.regenic/plugins`，不跟随「数据目录」设置迁移。是否要跟随？建议保持不跟随（插件是程序，数据是数据），但需要在设置页说明。
3. **主题的边界**：只开放设计令牌，还是允许插件提供受限 CSS？建议第一期只开放令牌，保证升级不破坏界面。
4. **企业管控**：管理员能否强制安装或禁止某些插件？依赖第 12.5 节的角色模型，需要和团队版权限一起设计。清单文件「以清单为准」状态可以作为强制安装的载体。
5. **`bundle` 的版本**：合集整体一个版本，还是每个子插件独立版本？建议子插件独立版本，合集只是一个安装入口。
6. **远程内核的个人插件**：服务器统一管理插件后，个人用户是否还能为自己装主题、语言包这类无代码插件？建议允许，安装在桌面本机，只影响自己；有代码的插件只能由服务器管理。
7. **App Host 迁入内核的过渡期**：M1 期间桌面端 `extension-host` 与内核 App Host 是否并存？建议并存一个版本：内核支持 App Host 时桌面端不再自己拉起扩展，否则回落到旧逻辑。
8. **无 npm CLI 的环境**：现有安装器在有运行依赖时调用本机 `npm`。私有化服务器若没有 npm，建议要求插件发布时把依赖打进包里（`bundledDependencies`），或由 Regenic 自带一份 npm。
9. **角色模型的范围**：第 12.5 节只定义了插件管理需要的三个角色。它是否直接成为团队版权限的基础，还是先做插件专用的最小版本，和团队版负责人一起决定。实施上先交付插件专用的三个角色（M3-1），团队版接入不阻塞插件管理。
10. **`page_bridge` 的初始范围**：第一版页面接口包含哪些能力（主题、语言、导航、外部链接、通知）？范围定小了后面频繁升版本，定大了维护成本高。

---

## 附录 A：存量插件映射

| 插件 | 当前加载方式 | 迁移后 |
|---|---|---|
| 钉钉连接器 `@regenic/dingtalk-connector` | `REGENIC_CHANNEL_PLUGIN` | 发布到公共 npm，进官方市场；也可从目录安装。`kind: connector`，现有清单无需修改 |
| CRM 订单 / 项目连接器 `@bioby/regenic-crm-order-connector` | `REGENIC_CRM_CONNECTOR` | 私有：发布到百拜私有 npm 仓库并进私有市场，或从目录安装（链接）；包版本需从 `0.0.0` 改为正式 SemVer，补 `CHANGELOG.md` |
| 观测统计（旧 ID `bioby.insights`） | `REGENIC_EXTENSION_DIR` | 当前以 `@regenicapi/regenic-insights` 发布；`legacyIds: ["bioby.insights"]`。日后改 scope 时把旧包名追加进 `legacy_ids`，数据目录仍用第一次的 ID |
| 飞书、Cursor、DSH、Server App | 内核依赖 / 市场 npm | 当前 npm 包在 `@regenicapi/...`。这不是永久官方 scope：迁到 `@regenic/...` 时新包声明 `legacyIds`，已安装记录和连接实例 `plugin_id` 会接到新 ID |
| GitHub Copilot | 现有连接器市场 | 自动出现在新市场（format 1 适配） |
| 已经装好的市场插件 | `~/.regenic/plugins/market-{包名 sha256 前 24 位}/package.json` | 首次启动读到包名和版本后，移到 `{编码后的包名}/{version}/`，`current` 指向它。`engines.regenic` 为 `"1.0"` 的旧清单继续按连接器协议 1.0 加载 |

**旧市场里还没完成的操作**

旧连接器市场有自己的「待生效」机制，升级那一刻可能正有操作挂着。首次启动按下面的顺序处理，只做一次，中途退出可以重跑：

1. 先运行旧代码里的恢复逻辑（`completePendingMarketVersionChanges`、`completePendingMarketRemovals`），把中断的事务（`.regenic-market-transaction-*.json`、`.regenic-market-stage-*`）和待删除项处理完。这一步沿用旧规则，保证不会留下半截的目录。
2. 再迁移目录布局（上表最后一行）。
3. 仍处于 `update_pending` 的插件：新版本转成 `pending.to`，`current`、`version` 保持旧版本，下次重启由启动保护加载。
4. 待生效的回滚：转成指向旧版本的 `pending`，同样等重启生效。
5. 仍处于 `uninstall_pending` 的插件：转成「卸载并保留数据」，代码在下次重启时删除。
6. 全部完成后写入迁移完成标记。标记存在时不再执行这一流程；标记不存在时整个流程重跑，每一步遇到已经处理过的项直接跳过。

迁移完成后，当前桌面启动用的三个环境变量可以全部去掉，换成一份清单文件：

```json
{
  "format": 1,
  "registries": { "bioby": { "url": "https://npm.bioby.ai/", "scopes": ["@bioby"] } },
  "plugins": {
    "@regenicapi/dingtalk-connector": "^0.2.0",
    "@bioby/regenic-crm-order-connector": "^1.0.0",
    "@regenicapi/regenic-insights": "^1.0.0"
  }
}
```

示例里的 `@regenicapi/...` 是当前已发布名字。官方 scope 确定后改清单里的当前 ID，并把旧名写入 `legacy_ids`。

## 附录 B：术语

| 术语 | 含义 |
|---|---|
| 插件 Plugin | 可安装的能力包，是一个 npm 包；插件 ID 就是 npm 包名 |
| 类型 Kind | 插件的主类型，决定运行宿主和默认生效方式 |
| 扩展点 Contribution Point | 核心对外开放的挂载位置，如连接器驱动、侧边栏页面、主题 |
| 连接实例 Installation | 用户为某个连接器插件创建的具体连接（如某个钉钉账号），与插件包是两层概念 |
| 生效方式 Restart | 变更生效需要的最小动作：无、刷新窗口、重启内核 |
| 插件源 Catalog Source | 市场数据来源（看什么）：JSON 文件或 API |
| npm 仓库 Registry | 插件包下载来源（从哪装）：公共 npm 或企业私有仓库 |
| 插件清单文件 | `regenic-plugins.json`，描述一台内核应安装的插件和版本，可导入、导出、对齐 |
| 对齐 Sync | 让实际安装的插件与清单文件一致 |
| 页面接口 Page Bridge | 桌面端提供给应用插件页面的接口，单独定版本，用于判断桌面端能否打开某个插件页面 |
| 前置条件 Requirements | 插件运行依赖的外部条件，如本机命令行工具及其版本、登录状态 |
| 启动保护 Boot Protection | 插件导致内核启动失败时自动回退到上一版本，连续失败则进入安全模式 |
| 安全模式 Safe Mode | 只加载内置插件的启动方式，用于排查问题 |
