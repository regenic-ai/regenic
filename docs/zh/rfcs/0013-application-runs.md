# RFC 0013 — 应用运行链

- **状态：** Draft
- **日期：** 2026-12-16
- **依赖：** [RFC 0009](0009-work-orchestration.md)、[RFC 0011](0011-conversation-lifecycle.md)、[个人代理](../PERSONAL_AGENT.md)
- **实现范围：** R1、R2、R3、R4、R5、R7 与 X2。R6 只定边界，不在本文的实现里。

## 1. 决策

| 关注点 | 决策 |
| --- | --- |
| 运行链 | 一条运行链是一张系统工单。线程是 `app:<app_id>:<chain_id>`，工单 id 是 `app-chain:<app_id>:<chain_id>`。配方 id 是 `system:app-run:<executor_id>`，匹配键不可被采集命中 |
| 串行与并行 | 同一条链上，已有 `running` 或 `waiting_human` 的运行时，新的开跑返回 409 `chain_busy`。不同链是不同工单，可以同时跑。不占用自动化配方的并发名额 |
| 身份 | `run_id` 由内核分配。`chain_id` 可由调用方提供；缺省时内核分配，重放必须带上同一次返回的 `chain_id`。`client_request_id` 在同一条链上幂等：同键同内容返回原运行，同键不同内容返回 409 `request_conflict` |
| 执行器 | `executor_id` 是执行器安装 id，不是执行器种类名。缺省时从目录里选第一个 `interactive` 的具体安装。链一旦开出，执行器就冻在这张工单上；要换执行器就新开一条链 |
| 模式 | 新运行持久化 `run_mode`：`interactive` 或 `unattended`。调用方显式指定 `unattended` 时追加现有回复规则。自动化没有单独指定模式时，仍只在配方开关打开时追加，并冻住 `reply_protocol`。交互模式不追加。历史运行没有 `run_mode`，仍按已有的 `reply_protocol` 解析，不回填 |
| 停止 | `POST /v1/me/runs/:id/stop` 复用系统工单的取消：本地不再采纳这条运行的输出，并走现有取消任务。执行器没有 `cancel` 时，`remote_stop` 为 `unsupported`。本地状态随后可以变成 `cancelled`，这只表示内核停止采纳，不表示远端已经停下 |
| 去向 | 缺省 `deliver.kind = none`，不进投递账本。显式 `deliver.kind = thread` 时，按现有写回冻结目标会话；目标不可用返回 409 `no_sender`。交互运行不会因为模式本身自动外发 |
| 应用访问 | 这些路由在 `/v1/me` 下，原型用个人钥匙。扩展令牌不能调用。细粒度应用令牌是后续 K1，不在本 RFC 把个人钥匙拆开 |
| 收件箱 | 应用链使用系统配方，不进入链路列表，也不作为工作台工单展示。执行器自己的 Agent 会话仍走现有隐藏名单，不因这条 API 改道进入收件箱 |
| 提问 | 内核按 `run_id`、执行器 `prompt_id` 和题目内容分配稳定 `question_id`。按题提交只恢复原运行，回执可查询。旧的来源会话入口在同一 `prompt_id` 属于多条运行时不转发 |

## 2. 状态

运行沿用 RFC 0009 的运行状态：`running`、`waiting_human`、`completed`、`failed`、`cancelled`。

工单状态仍是 `open`、`running`、`waiting_human`、`done`、`failed`、`skipped`。停止先把工单标成不再采纳（现有 dismiss），取消任务再把运行收到终态。

同一条链的下一轮只在没有活跃运行时开跑。上一轮是 `done`、`failed`、`skipped` 或运行已终态时，可以再开一轮。进行中的运行按 3.5 追加一句。执行器没有 `steer` 时，内核拒绝追加，调用方自己排队。请求 `continue` 且执行器声明了该能力、上一轮留有 `agent_thread_id` 时，按 3.7 复用那个会话。否则新开一个会话，并附上同一工单更早运行的摘要。

```text
无活跃运行 --POST /v1/me/runs--> running 或 waiting_human
running | waiting_human --POST stop，执行器有 cancel--> 本地停止，remote_stop=requested
running | waiting_human --POST stop，执行器无 cancel--> 本地停止，remote_stop=unsupported
已终态 --POST stop--> 原运行，remote_stop=not_running
running | waiting_human --POST input，执行器有 steer--> 原运行，回执 delivered、rejected 或 checking
running | waiting_human --POST input，执行器无 steer--> 409 steer_unsupported
已终态 --POST input，新钥匙--> 409 run_not_steerable；原钥匙仍返回回执
无活跃运行 --POST runs，continue 且执行器能续接且上一轮有会话--> 复用该会话，continued=true
无活跃运行 --POST runs，其余情况--> 新会话，continued=false，附上更早运行的摘要
```

## 3. 接口

字段名用 `snake_case`。`mode` 必填。

### 3.1 开跑

`POST /v1/me/runs`

```json
{
  "app_id": "regenic.agent",
  "chain_id": "可选，调用方生成则重放必须原样带回",
  "executor_id": "可选，执行器安装 id",
  "mode": "interactive",
  "task": "给执行器的最终任务说明",
  "context": {},
  "deliver": { "kind": "none" },
  "continue": false,
  "client_request_id": "可选，1 到 128 字符",
  "workspace": {
    "kind": "git-worktree",
    "repo": ".",
    "base": "HEAD",
    "name": "group-step"
  }
}
```

`deliver` 还可以是 `{ "kind": "thread", "thread_id": "<会话 id>" }`。

成功返回：

```json
{
  "run_id": "run-…",
  "chain_id": "…",
  "app_id": "regenic.agent",
  "executor_id": "…",
  "mode": "interactive",
  "status": "running",
  "work_status": "running",
  "reply_protocol": false,
  "continued": false,
  "created_at": "…",
  "updated_at": "…"
}
```

有未完结问题时，响应带上已落库的 `prompts` 和 `questions`。

`app_id` 以小写字母或数字开头，之后只含小写字母、数字、点、下划线和连字符，最长 64。`chain_id` 以字母或数字开头，之后只含字母、数字、点、下划线和连字符，最长 80。`task` 去掉首尾空白后为 1 到 32000 字符。`context` 若出现，必须是 JSON 值，序列化后不超过 8000 字符。它写进该次运行的证据，不写进共享配方。

交互运行的任务说明不追加无人值守规则。执行器只看到内核拼好的最终文本。`continue` 缺省为 false。它参与幂等比较：同一把钥匙改了 `continue`，返回 409 `request_conflict`。是否真的续接了，看响应里的 `continued`。

`workspace` 可选。`kind` 必须是 `git-worktree`。`repo` 是会话工作区根内的相对路径，`.` 表示该根目录本身。工作区根优先取 `REGENIC_WORKSPACE_ROOT`，否则取 `PUT /v1/me/workspace` 保存的绝对路径。`GET /v1/me/workspace` 返回 `{ root, ready }`。未配置或根目录不是 git 检出时，本地执行器也不声明 `worktree`。内核在派发前创建 worktree 和分支，并把运行工作目录指到该检出。同一 `name` 重复启动得到同一目录。创建失败则启动失败，不退回共享目录。`continue` 沿用同一 worktree。执行器未声明 `capabilities.worktree` 时，带 `workspace` 的启动返回 409 `worktree_unsupported`。成功快照带 `workspace { path, branch, base, head, target }`。`target` 是创建时源仓库所在分支，合并时作为目标分支。

`GET /v1/me/worktrees/:name/diff?cursor=&limit=` 返回相对创建时 `base` 的变更文件和统一 diff，按行分页。`POST /v1/me/worktrees/:name/merge` 需要 `target`、`expected_head` 和 `client_request_id`；`head` 已变化时返回 409 `worktree_head_changed`。合并前若工作区还有未提交改动，内核先把这些改动提交到该 worktree 分支，再合并，避免审阅过的文件在删除检出时丢失。目标检出有未提交改动时返回 409 `worktree_target_dirty`。与目标分支冲突时，内核中止这次合并、保持目标分支干净并保留该 worktree，返回 409 `worktree_merge_conflict`，`error.details.files` 列出冲突文件；调用方可以放弃它，或先保留后手动处理。已合并的 worktree 不能再放弃，返回 409 `worktree_closed`。`POST /v1/me/worktrees/:name/abandon` 删除 worktree 与分支。合并和放弃都按 `client_request_id` 幂等。同一仓库同时打开的 worktree 数由 `REGENIC_WORKTREE_LIMIT` 限制，缺省 8，超出返回 409 `worktree_limit`。

### 3.2 读取与停止

`GET /v1/me/runs/:id` 返回同一份视图。不是应用链上的运行返回 404。

`POST /v1/me/runs/:id/stop` 返回同一份视图，并带 `remote_stop`：

| 值 | 含义 |
| --- | --- |
| `requested` | 执行器实现了 `cancel`，内核已把取消交给现有取消任务 |
| `unsupported` | 执行器没有 `cancel`。内核已停止采纳输出，远端仍可能在跑 |
| `not_running` | 这条运行已经不在 `running` 或 `waiting_human` |

### 3.3 能力目录

`GET /v1/me/executors` 的每一项，以及引擎页上的同一条安装，都从当前挂载的执行器读能力：

| 字段 | 含义 | 缺省 |
| --- | --- | --- |
| `interactive` | 可以作为交互运行 | 能 `start` 且未声明 `interactive: false` |
| `steer` | 运行中追加 | 未声明则为 false |
| `cancel` | 实现了 `cancel` | 看方法是否存在 |
| `prompts` | 能结构化提问 | 声明为 true，并且绑定的连接器也支持时才为 true |
| `continue` | 能接着上一轮 Agent 会话 | 未声明则为 false |
| `mcp` | 能把调用方的 MCP 交给这次运行 | 未声明则为 false |
| `worktree` | 内核会为这次运行建隔离 git worktree | 本地执行器且已配置可用的 git 工作区根时为 true，否则为 false |

自动选择解析到上面的安装 id。应用按这些字段降级，不按执行器名字分支。

### 3.4 按题回答

`question_id` 由 `run_id`、执行器 `prompt_id`、题目内容和这次出现的序号算出。同一道还开着的题重放沿用原 id。题目内容变了，或这道题关闭后以同样的内容再出现，分配新 id。用旧 id 提交返回 409 `question_closed`；如果当时还有开着的题，响应里带上那些题的 id。

执行器响应里没有 `prompts` 字段时，保留已经落库的问题，这是还没同步，不是撤回。完整快照不再包含该题时，问题关闭。问题消失本身不是回答已被接受的证据。

`POST /v1/me/runs/:id/answer`

```json
{
  "question_id": "q_…",
  "client_request_id": "1 到 128 字符",
  "answers": [{ "id": "q", "selected": ["Yes"] }]
}
```

内核在一个事务里认领。同键同内容返回原回执，不再调用 `resume`。同键不同内容返回 409 `request_conflict`。另一把钥匙抢同一道未结束的题返回 409 `answer_conflict`。

认领之后只对这条运行调用 `resume`，送进去的仍是执行器的 `prompt_id`。`resume` 正常返回，回执才是 `accepted`。执行器明确拒绝时回执是 `rejected`，可以换一把新钥匙再答。超时、中断，或只知道不再等待，回执是 `checking`。`checking` 不是成功，也不会自动再提交。

`GET /v1/me/runs/:id/answers/:client_request_id` 返回同一份回执，没有则 404。运行结束后，原钥匙仍能取回回执；新钥匙返回 409 `run_not_answerable`。晚到的回执不能把运行重新打开。

### 3.5 运行中追加

`POST /v1/me/runs/:id/input`

```json
{
  "text": "补充的一句，1 到 32000 字符",
  "client_request_id": "1 到 128 字符"
}
```

只对仍在 `running` 或 `waiting_human` 的运行生效。内核先看当前挂载的执行器：没有 `steer` 时返回 409 `steer_unsupported`，不调用执行器。有 `steer` 时，在事务里按 `client_request_id` 认领，再对这条运行调用 `resume`，送进去的是 `input`，不是回答。

同键同文返回原回执，不再调用 `resume`。同键不同文返回 409 `request_conflict`。另一把钥匙是另一句，可以接着排队。

`resume` 正常返回，回执才是 `delivered`。执行器明确拒绝时回执是 `rejected`。超时、中断或无法确认时回执是 `checking`。`checking` 不是成功，也不会自动再提交。

`GET /v1/me/runs/:id/inputs/:client_request_id` 返回同一份回执，没有则 404。运行结束后，原钥匙仍能取回回执；新钥匙返回 409 `run_not_steerable`。追加不能把已经结束的运行重新打开。

执行器各自实现追加：HTTP 执行器调用 `POST /v1/runs/:id/input`；DSH 把这句话排队进当前会话；会话执行器把它发进当前渠道会话。内核不知道这句话在聊天里怎么显示。调用方在 `steer` 为 false 时自行排队。

### 3.6 运行条目

执行器在 `status`、开跑或追加的响应里报上的 `transcript`、`prompts` 和结果摘要，落成这条运行的条目。内核只保存执行器报上来的这三样，不把内部工具调用拆开，也不写成渠道消息，不进入收件箱，不触发自动化。

同一类条目如果和该类最新一条正文相同，就不再追加。`prompts` 字段出现（包括空数组）是一份完整快照。省略 `prompts` 时不记问题条目。只有 `prompt_updates` 时记一条增量。结果条目只留摘要和证据 id。

`GET /v1/me/runs/:id/items?after=` 返回 `seq` 大于 `after` 的条目，按 `seq` 升序，最多 100 条。`after` 缺省为 0。响应里的 `cursor` 是这次返回的最后一条 `seq`；没有新条目时 `cursor` 仍是传入的 `after`。`after` 不是非负整数时返回 400。

有新条目时，`GET /v1/me/events` 增加 `run.updated`，载荷是 `{ "run_id": "…" }`。没有新条目时不发。条目跟运行一起保留，这一阶段不另设回收期限。

### 3.7 接着上一轮

`continue: true` 只在三条都成立时复用上一轮的 Agent 会话：执行器目录里的 `continue` 为 true，这条链上有一条已经结束的运行，并且那次运行存了 `agent_thread_id`。内核把这个 id 放进执行器 `start` 的 `continue_thread_id`。响应 `continued` 为 true。这次开跑不再附上同一工单更早运行的摘要。

少任何一条，就新开一个会话，`continued` 为 false，并沿用已有的历史摘要。内核不会因为调用方写了 `continue` 就拒绝开跑。

HTTP 执行器把 `continue_thread_id` 放进 `POST /v1/runs`。DSH 和会话执行器不再新开会话，而是把这一轮的任务写进那个已经存在的会话。内核不知道这一轮在聊天里怎么显示。调用方自己决定什么时候换一条新链，从而不再续接。

## 4. 兼容

- 已有自动化仍以 `unattended` 运行。开关关闭时不追加规则，`reply_protocol` 为 false，`run_mode` 仍是 `unattended`。
- 已有辅助运行（检索问答等）仍是 `interactive`，不追加规则。
- `run_mode` 为空的历史运行不改写。完成观察继续只看 `reply_protocol`：缺省按旧协议解析，显式 false 按原文交付。
- 工作台的 `POST /v1/me/work-items/:id/run` 对系统工单仍返回 404。应用链只走 `/v1/me/runs`。

## 5. 还不做

调用方 MCP（R6）、DSH `cancel`（X1）、应用令牌分权（K1）。没有 `steer` 的执行器，进行中的链仍由调用方排队。没有 `continue` 的执行器，下一轮新开会话并带上历史摘要。
