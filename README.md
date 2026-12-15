# Weixin Auto Reply Core

[中文](#中文指南) · [English](#english-guide) · [MIT](LICENSE)

微信自动回复助手的离线策略核心。用一份合成消息时间线检验草稿是否过期、是否重复、是否应该交给人工。

Replay synthetic chat events locally to test draft timing, duplicate suppression and handoff. No account or network access is needed.

## 中文指南

收到「你好」三秒后才准备回复，期间对方追问了营业时间，这条问候还该保留吗？示例里，蓝色会话的问候被撤销，追问交给人工。绿色会话使用相同的消息编号，仍然可以独立生成草稿。

### 快速运行

使用 Node.js 22 或更新版本，在仓库根目录运行。无需安装依赖。

```sh
node cli.js examples/trace.json
node --test
```

CLI 也支持 `node cli.js -` 从标准输入读取一份 UTF-8 JSON。成功时输出 JSON 数组。输入或文件有误时退出码为 2，错误写入标准错误流。

[示例输入](examples/trace.json) 产生以下五条决策，按决策发生时间排列。事件编号从 0 开始。

| 时刻（秒） | 事件 | 会话 | 动作 | 原因 |
| ---: | ---: | --- | --- | --- |
| 11 | 0 | blue | skip | 追问取代了等候中的问候 |
| 11 | 2 | blue | review | 需要人工处理营业时间问题 |
| 13 | 1 | green | draft | 生成本地草稿 `Hello!` |
| 23 | 3 | green | skip | 在截止时刻已有人工回复 |
| 23 | 4 | green | skip | 发出的消息不触发回复 |

### 嵌入其他程序

以下代码可保存为仓库根目录的 `demo.mjs`，通过 `node demo.mjs` 运行。

```js
import { planReplies } from './index.js'

const decisions = planReplies({
  selected: ['demo'],
  events: [
    { at: 10, session: 'demo', direction: 'incoming', id: 'm1', text: '你好' }
  ]
})
console.log(decisions[0])
// { event: 0, session: 'demo', at: 13, action: 'draft', reason: 'greeting', draft: '你好！' }
```

### 输入约定

| 字段 | 说明 |
| --- | --- |
| `selected` | 允许准备草稿的会话别名数组，默认空。别名区分大小写。以 `gh_` 开头及几个保留系统别名始终忽略。 |
| `delaySeconds` | 等待秒数，默认 3。所有时间和时长均使用非负安全整数秒。 |
| `maxAgeSeconds` | 消息允许的最大年龄，默认 1800 秒。接收和准备草稿时各检查一次，正好达到上限仍有效。 |
| `events` | 按观测时刻 `at` 非递减排列的事件数组。每次调用独立运行，最后自动推进到所有草稿的截止时刻。 |

每个事件必填 `at`、`session` 和 `direction`（`incoming` 或 `outgoing`）。会话别名允许 1 至 48 个英文字母、数字、下划线或连字符。可选字段如下。

- `timestamp` 是消息原始时间，默认等于 `at`，不能晚于 `at`。迟到的旧消息不会覆盖较新的会话状态。
- `sortSequence` 为最多 64 位的正整数字符串，无前导零。同一秒有两个序号时按大整数比较。序号和字符串 `id` 都能单独标识消息。若从一个标识切换到另一个，中间至少有一次事件应同时携带两者。同一会话和方向下不得复用或重新绑定标识，冲突映射会被拒绝。
- 缺少标识时，用原始时间、方向、类型和去掉首尾空白的文本计算 SHA-256 指纹。同秒同内容可能合并。回放已读状态时，建议提供稳定编号。
- `read` 默认为 `false`。相同编号的已读事件会撤销对应的待回复草稿。
- `type` 默认是 `text`，`text` 默认空。仅完整的「你好」「hi」「hello」及少量标点变体能生成草稿。其他未过期的未读输入交给人工。

当同一秒发生多件事，先按输入顺序处理消息，再检查草稿。同一会话的新消息使旧草稿失效。不同会话分别去重。每条事件仅产生一次最终决策，已产生的结果不会因后续输入被追溯修改。

### 使用范围

这是从桌面助手中独立整理的消息指纹、游标和回复时机逻辑。此版本只进行离线回放，不连接微信、不读取聊天数据库，也不发送任何消息。请使用虚构会话别名和合成样例。输出保留别名，省略原文及消息编号。若直接调用 `messageFingerprint`，返回值可能包含原编号，不应作为隐私脱敏工具。程序在内存中处理完整输入，适合有限测试集。

## English guide

Run `node cli.js examples/trace.json` from the repository root with Node.js 22 or later. Run `node --test` for the test suite. No package installation is required. The library example above works as an ES module. The CLI accepts a UTF-8 JSON file or a single JSON document on standard input with `node cli.js -`. Invalid input exits with code 2.

### Trace format

Call `planReplies({ selected, events, delaySeconds, maxAgeSeconds })`. Each run starts with empty state and drains all pending timers at the end. Sessions must be explicitly selected. Public and system aliases prefixed with `gh_` or named `brandsessionholder`, `brandservicesessionholder` or `newsapp` stay excluded, regardless of case. Default delay is 3 seconds. Default maximum age is 1800 seconds, checked on arrival and again at the deadline. Times are nonnegative safe integers in seconds.

| Event property | Meaning |
| --- | --- |
| `at` | Observation time, required in nondecreasing order. |
| `session` | Required, case-sensitive synthetic alias with 1–48 ASCII letters, digits, underscores or hyphens. |
| `direction` | Required, either `incoming` or `outgoing`. |
| `timestamp` | Original message time, defaults to `at` and cannot be later. |
| `sortSequence`, `id` | Stable identity within a session and direction. Use a positive decimal string of at most 64 digits with no leading zero for the sequence, or a string ID. When switching between them, supply both in an overlapping event. Never reuse identifiers for different messages. Conflicting mappings are rejected. |
| `type`, `text`, `read` | Defaults to `"text"`, an empty string and `false`, respectively. Repeating an incoming identity with `read: true` cancels the matching pending draft. |

Sequence values break ties within the same timestamp when both events supply them. Without identifiers, a SHA-256 digest of time, direction, type and trimmed text acts as the fallback. Identical events in one second may therefore be merged. Use explicit IDs when testing read receipts.

### Interpreting results

Each input produces one final decision. Decisions are returned in decision order. `event` is the zero-based input index, `at` is the decision time, and `session` is the supplied alias. Events at the deadline take priority over the timer. A newer message can replace a pending draft, and an outgoing message can cancel it. A later event never retracts a decision that has already been emitted.

- `draft` with reason `greeting` contains a local suggestion for a standalone “你好”, “hi” or “hello” with limited punctuation.
- `review` with reason `human-needed` leaves other eligible inputs for a person.
- `skip` records why no draft was created. Possible reasons are `not-selected`, `outgoing`, `read`, `duplicate`, `out-of-order`, `expired`, `answered` and `superseded`.

This standalone extraction of desktop reply scheduling logic works exclusively on synthetic inputs. It has no Weixin integration, chat database reader or message transport. Decision records omit message text and IDs, but include the session alias. The optional `messageFingerprint` helper can return a raw sequence or ID. It does not anonymize data. Use bounded fixtures because the entire trace is processed in memory.
