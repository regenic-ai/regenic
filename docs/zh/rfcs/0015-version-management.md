# RFC 0015 — 版本管理

- **状态：** Draft
- **日期：** 2026-12-31
- **依赖：** 现有 SDK 发版、[连接器市场](../CONNECTOR_MARKETPLACE.md)、权威库 schema 迁移
- **实现范围：** 产品家族共用版本、本地 bump / verify、发版标签与升级说明。桌面安装包、自动 publish、插件 `engines.regenic` 改成内核版本范围，不在本切片。

## 1. 决策

版本分成四条线，互不绑在一次发版上。

| 序列 | 管什么 | 版本线 |
| --- | --- | --- |
| 产品 | 桌面端、API、worker、CLI、内核私有包、workspace 根 | 全家共用一个版本 |
| SDK | `@regenic/connector-contract`、`@regenic/plugin-host`、`@regenic/connector-test-utils` | 各包自己的 SemVer |
| 插件 | 市场里的连接器和应用包 | 各包自己的 SemVer |
| 数据 | 权威库 schema、插件 `data_version`、导出格式 | 整数里程碑 |

产品版本回答「这一版 Regenic 是什么」。SDK 和插件继续按兼容范围独立发版。数据里程碑回答「这份库能不能被这一版内核打开」。

当前工作版本是 `0.1.0-alpha.1`。仓库根 `package.json` 的 `version` 就是产品版本。

## 2. 产品版本

- 格式：`x.y.z`、`x.y.z-alpha.n`、`x.y.z-rc.n`。
- `alpha` 低于同号 `rc`，预发布低于同号稳定版。
- 产品家族成员必须与根版本相同：`apps/*`、除三份 SDK 以外的 `packages/*`。
- 示例、测试夹具、市场插件不进产品家族。
- 发版标签：`regenic-v<version>`，例如 `regenic-v0.1.0-alpha.1`。

`major` / `minor` / `patch` 只推进数字段，并去掉预发布后缀。从 `0.1.0-alpha.1` 走到 `0.1.0-rc.1` 或 `0.1.0` 时写明完整版本。

## 3. 发版动作

版本写进仓库，不由 CI 推算。

1. `pnpm release:verify` 确认产品家族版本一致，SDK 仍走自己的版本线。
2. `pnpm release:bump -- <major|minor|patch|x.y.z>` 改写产品家族清单。命令不提交、不打 tag、不 publish。
3. 人提交清单，合并进 `main` 后打 `regenic-v<version>`，再发 GitHub Release。
4. Release 说明用中英对照，写清用户能看见的变化、数据里程碑，以及需要执行的升级步骤。

已有工作流在 GitHub Release 发布后跑打包消费者检查。第一次真正发出 Release 之前，这条检查不会被发布事件触发。

## 4. 升级说明

外人升级后能观察到的破坏，在引入该破坏的改动里写升级说明，不留到发版前补。范围包括：

- CLI 命令、参数、环境变量
- 配置键和取值
- 权威库、插件数据和用户目录
- 公开 HTTP / MCP / 连接器协议
- 已发布 SDK 的包名和入口

说明放在 `docs/zh/upgrade-guide/v<当前产品版本>/<事项>/` 与对应的英文目录。目录名是升级起点版本。根版本升高后，旧目录冻结。

每份说明只写两段：变更、迁移。迁移步骤要点名文件、键、命令或符号，并写清怎样确认已经迁完。

## 5. 本切片不做

- 桌面安装包、自动更新通道
- npm 自动 publish 产品包（产品家族目前是 private）
- 把插件 `engines.regenic` 从协议精确匹配改成内核版本范围
- 在界面上展示产品版本

这三项兼容与分发工作等产品版本真正对外之后再做。当前插件仍按连接器协议 `1.0` 精确匹配。
