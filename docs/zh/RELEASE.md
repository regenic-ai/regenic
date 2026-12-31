# 发版

[English](../en/RELEASE.md) · [版本管理 RFC](rfcs/0015-version-management.md)

产品版本写在仓库根 `package.json`。桌面端、API、worker、CLI 和内核私有包与它相同。SDK 和插件继续各自发版。

当前工作版本：`0.1.0-alpha.1`。对应标签：`regenic-v0.1.0-alpha.1`。

## 检查

```sh
pnpm release:verify
```

产品家族版本不一致、版本格式不对，或 SDK 清单缺少自己的版本时，检查失败。

## 推进版本

```sh
pnpm release:bump -- 0.1.0-alpha.2
pnpm release:bump -- 0.1.0-rc.1
pnpm release:bump -- minor
```

`release:bump` 只改产品家族的 `package.json`。它不提交、不打 tag、不发布。`major` / `minor` / `patch` 会去掉预发布后缀；预发布之间的推进要写完整版本。

提交这些清单并合并到 `main` 之后：

```sh
git tag regenic-v0.1.0-alpha.2
git push origin regenic-v0.1.0-alpha.2
```

然后在 GitHub 上为该 tag 创建 Release。说明用中英对照，包含：

- 用户能看见的变化
- 当前权威库 schema 版本
- 需要执行的[升级说明](upgrade-guide/)

## 升级说明

外人升级后能观察到的破坏，在引入改动时写入 `docs/zh/upgrade-guide/v<当前产品版本>/`。写法见该目录的说明。
