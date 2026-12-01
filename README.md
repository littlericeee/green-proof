<div align="center">

# Green Proof

### 面向复杂 Web 应用的防刷绿全栈 E2E 测试工作流与 CLI 工具

[![License: MIT](https://img.shields.io/badge/License-MIT-16a34a.svg)](LICENSE)
[![Agent Skill](https://img.shields.io/badge/Agent-Skill-0ea5e9.svg)](SKILL.md)
[![Hooks: Codex & Claude Code](https://img.shields.io/badge/Hooks-Codex%20%26%20Claude%20Code-7c3aed.svg)](hooks/hooks.json)
[![LLM Agnostic](https://img.shields.io/badge/LLM-Agnostic-6366f1.svg)](#安装)
[![Node 22+](https://img.shields.io/badge/Node-22.5%2B-15803d.svg)](package.json)
[![TypeScript + Playwright](https://img.shields.io/badge/TypeScript-Playwright%20Test-2d79c7.svg)](package.json)
[![CI](https://github.com/littlericeee/green-proof/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)

<br>

帮 AI Agent 在复杂 Web 系统里完成探站建图、契约封存、真假绿核验、受控定位修复，并导出可脱离工具独立运行的 `.spec.ts` 和单文件离线 HTML 报告。

**18 组 CLI 命令 · 3 级控件定位 + SoM 局部降级 · 7 个跨宿主 Hooks · 零额外外部工具依赖**

[English](README_EN.md) · [解决什么问题](#解决什么问题) · [核心能力](#核心能力) · [效果展示](#效果展示) · [安装](#安装) · [对话用法](#对话用法) · [系统架构](#系统架构) · [CLI 示例](#离线验证与-cli-完整示例) · [设计取舍](#几个关键取舍) · [参与贡献](CONTRIBUTING.md)

</div>

## 解决什么问题

给多层级条件树、无文字纯图标按钮、异步级联表单或跨页建单系统做发版前 E2E 回归时，直接让浏览器 Agent 写脚本和自动修复，很快会碰到五个实际问题：

- 界面改版或业务出 Bug 时，Agent 为了让红灯变绿，顺手放宽断言、改预期值、加 `force: true` 或跳过失败步骤，把真实产品缺陷修成假绿。
- 页面弹出绿色“保存成功”提示且接口返回 HTTP 200，后端数据却挂到了错误的父节点或没有落库；只看截图和界面文案会给出误判 `PASS`。
- 遗留页面里有很多缺少 `data-testid`、`aria-label` 和按钮文字的纯图标按钮，纯静态定位器一改样式就碎，全量切视觉代理又慢、贵，还容易点错相邻节点的同形图标。
- 点击提交后进程异常退出，服务端状态不明；直接重跑会写重复脏数据，盲目清理又可能误删其他记录。
- 进一个新业务系统要先配登录态、翻几十页 PRD、手扒页面控件，跑完还得人工整理能放进 CI 的 `.spec.ts` 和验收材料。

`green-proof` 把容易失控的环节从提示词挪到外置 SQLite 状态库、JSON Schema 契约、受限 Playwright 执行器和 7 事件 Hooks 里。运行时只依赖 `@playwright/test`、`ajv`、`ajv-formats` 以及 Node 22 内置的 `node:sqlite` 和 `node:zlib`，不需要额外安装第三方 Skill 或外部 CLI。

## 核心能力

### 1. 封存验收意图与受控定位修复

业务预期和页面定位拆成两份独立契约，存放在仓库之外的外部工作区 `state.sqlite` 中：

- `Scenario` 封存前置条件、受限 UI 动作列表（每步强制 `must_use_ui: true`）、被动网络监听、UI / Network / Backend 三通道断言和清理规则，写入规范化 JSON 的 SHA-256 摘要及独立 SQLite `digest` 列。同版本不允许覆写，修改预期必须升版并重新审查。
- `ControlMap` 单独版本化，负责容器定位、父节点模板（如 `[data-node-id="${node_id}"]`）和单个控件定位器。
- `RepairProposal` 只能替换 `ControlMap` 里一个已有 `control_id` 的定位器。代码层拦截任何改动断言、预期值、`force`、`skip` 或针对 `product` 归因缺陷的修复请求。修复提案必须先用 `run exec --proposal-id` 跑通正例（良性改版恢复 `PASS`）和反例（同改版叠加真实业务 Bug 仍报 `FAIL / product`），经 `repair verify` 和 `repair approve` 核验后才能晋升为新版本。

### 2. 三级定位级联、局部 Set-of-Mark 降级与可测性反哺

常规回归默认走零模型调用的 Tier 1 语义定位（`testid` / `role` / `label`）和 Tier 2 容器限定 DOM。遇到无文字、无 `aria-label` 的遗留图标按钮时，在 `RunPlan` 显式允许 `playwright_with_som` 的前提下局部触发 Tier 3 Set-of-Mark（SoM）：

- 在目标容器内临时渲染带编号的红框（`#1`、`#2`…），以 `scale="css"` 截存标注图并记录 SHA-256，移除叠加层后再点击。
- 点击前先校验候选控件的祖先节点身份（选错兄弟节点直接报 `SOM_WRONG_NODE_REJECTED`），再通过 `document.elementFromPoint` 复核实时坐标对应的 DOM 和图标指纹（异步重排导致移位则报 `SOM_STALE_COORDINATES`）。
- 每次触发 SoM 降级或出现定位零匹配、多匹配歧义，都会自动汇总到 `testability/debt.md`，给出路由、控件 ID、截图路径和建议补齐的 `data-testid` / `aria-label`，方便前端逐步把高成本遗留页改成零 Token 的 Tier 1 回归。

### 3. 内建登录态、零依赖 PRD 索引与只读探站建图

冷启动阶段的能力直接内置在 CLI 里，无需搭配外部工具：

- **登录态管理（`auth login / import / list / delete`）**：直接拉起 Playwright 浏览器支持人工扫码、SSO 或 2FA 登录（含 `indexedDB: true`，仅确认真实回车行，拒绝空 stdin EOF 覆盖），也支持按 `--wait-url` 回调自动保存。会话以 POSIX `0600` 权限存在外部工作区 `auth/<alias>.json`，命令输出只返回脱敏元数据，不打印 cookie 或 token。执行前直接把校验后的内存快照传给浏览器，避免二次打开路径的 TOCTOU 竞态；`run exec` 和 `run reconcile` 强制校验与 `RunPlan.account_alias` 一致，HTTP 配方同步携带同源非分区 Cookie。
- **按模块 PRD 索引（`prd import / list / read / search`）**：利用 Node 内置 `node:zlib` 和 SQLite FTS5，原生解析 `.md`、`.txt`、`.html`（自动识别 UTF-8 / UTF-16 BOM）和 `.docx`（限制原始输入与解压正文 XML 各不超过 20 MiB 防 zip-bomb）。Agent 先用 `prd list` 看章节大纲，再按关键词搜索或用 `prd read --max-chars` 读取受限片段；每次读取与搜索均附带 `trust_level: "untrusted_reference"` 声明，防止需求正文夹带指令改写封存断言。
- **只读探站建图（`map discover`）**：导航前安装只读同源守卫，中止所有非 `GET` / `HEAD` / `OPTIONS` 请求、WebSocket 和跨源重定向，跳过中英文及查询参数形式的退出、删除链接，支持单页或受控多页 BFS 并保留 SPA 哈希路由（如 `#/orders`）。扫描结果直接产出通过 Schema 校验的 `ControlMap` 初稿，检查容器内定位器唯一性，并把无标签纯图标按钮提前标为 `tier3_som_visual` 与可测性欠债候选。

### 4. 同流证据关联、崩溃先对账与独立 `.spec.ts` 导出

- **全栈真绿门禁**：`fullstack` 场景必须具备验证过的 UI 步骤、本次尝试捕获到的同流关联键（`same_flow_var`）、通过的后端只读回读探针、完整的封存摘要以及已执行的按记录清理，缺一不可。
- **崩溃先对账（`run reconcile`）**：写入动作执行前先在 SQLite 记录 `pending` 写意图以及含认证来源的不可变计划快照。若提交过程中进程异常中断，新运行会被阻断，直到调用 `run reconcile` 用批准的只读探针查明落库状态并完成清理；原运行带认证时，对账拒绝匿名回退。
- **确定性 `.spec.ts` 导出（`spec export`）**：不调大模型，核验 JSON 封条与 SQLite 独立 `digest` 列后，编译出不依赖 `green-proof` 运行时的标准 `@playwright/test` 文件（含网络监听、同流后端回读、`try / finally` 清理和独立 UUID `runMarker`）。含写入或清理的场景导出时必须绑定已审批的 `sandbox_fixed --plan-id`；加上 `--strict-deterministic` 可在仍存在 Tier 3 SoM 依赖时阻止导出。

### 5. 7 事件生命周期 Hooks（Codex & Claude Code）

长会话里单靠 `SKILL.md` 提醒容易失效，Codex 也不会自动加载 `SKILL.md` 头部的 hooks。本仓库提供只依赖 Node 内置模块的 [hooks/hook-entry.mjs](hooks/hook-entry.mjs)、通用模板 [hooks/hooks.json](hooks/hooks.json) 和 `install-hooks` 命令，写入绝对路径并保留首次 `.bak` 备份：

| 事件 | 行为说明 |
| :--- | :--- |
| `SessionStart` | 会话开始时注入封存契约、仅定位修复与全栈门禁规则，并附带工作区摘要。 |
| `UserPromptSubmit` | 每轮提问前重申核心约束与当前工作区状态。 |
| `PreToolUse` | 拦截对已封存 `specs/*.spec.json` 的写入/编辑操作；存在未对账崩溃写意图时拒绝新的 `green-proof run exec`。 |
| `PostToolUse` | 提醒失败后不要改断言，按归因走仅定位 `RepairProposal` 与正反复验。 |
| `PreCompact` | 上下文压缩前将核心约束和当前工作区摘要带入压缩后上下文。 |
| `Stop` | 存在 `pending` 或 `submit_outcome_unknown` 写意图时阻止结束会话（检查 `stop_hook_active` 防循环）。 |
| `SessionEnd` | 会话结束前输出当前规则与状态摘要。 |

### 6. 错题本、Diff 选测与单文件离线报告

- **SQLite / FTS5 错题本（`pitfall`）**：支持按路由、控件类型、失败签名和构建号精确筛选，以及防 FTS5 语法注入的中英文全文检索、命中计数与停用淘汰。
- **变更感知选测（`select`）**：解析 `git diff --name-status -M -z`（覆盖重命名、复制与删除），命中公共核心目录或未映射代码时回退全量。
- **四份离线交付物（`report generate`）**：生成规范 Markdown（`report.md`）、带严格 CSP 和内嵌 base64 截图的单文件交互式 HTML 报告（`report.html`）、跨模块 Bug 台账（`bugs/index.md`）以及前端可测性反哺清单（`testability/debt.md`）。

## 效果展示

### 1. 内置复杂遗留控件靶场（RuleForge）

左图是在无文字、无 `aria-label` 的 `v1_legacy_icons` 条件树上触发的 Set-of-Mark 红框编号图（`#1` 到 `#8`）；右图是针对 `v1_wrong_parent_bug` 变体的离线报告断言表，前端弹出绿色 `Condition saved successfully` 且 `POST` 返回 `200`，后端通过同流键 `cond-819c0641` 回读发现落到了 `grp-tier` 而非 `grp-region`，直接判 `FAIL / product`：

| 1. 无字纯图标 Set-of-Mark 红框编号（`v1_legacy_icons`） | 2. 三通道反假绿核对表（`v1_wrong_parent_bug`） |
|---|---|
| ![RuleForge 无标签纯图标 Set-of-Mark 红框示例](docs/assets/som-legacy-icons.png) | ![UI 绿灯且 HTTP 200 但后端断言失败的反假绿核对表](docs/assets/anti-false-pass-assertions.png) |

单文件离线 `report.html` 同时归集跨模块 **Bug ledger**（禁止对该缺陷发起定位修复）与 **Testability debt**（附带待补齐的 `data-testid` 建议）：

![单文件离线 report.html 的 Bug 台账与可测性欠债面板](docs/assets/report-ledgers-debt.png)

### 2. 真实公开网站全流程实跑（`https://playwright.dev`）

在不依赖任何外部插件的情况下，直接对公开站 `https://playwright.dev` 跑通了完整流程：`map discover --max-pages 2 --register` 爬取 `/docs/intro` 与 `/` 发现 40 个控件（37 个 Tier 1 语义定位 + 3 个重复名称自动消歧的 Tier 2 定位，0 越权请求）；`prd import / search / read` 完成需求入库与受限召回；`som capture` 在只读守卫下标注 32 个控件；`run exec` 跑通 5 步真实 UI 与 3 项断言（0 次模型调用）；`spec export --strict-deterministic` 导出的独立 `.spec.ts` 用原生 `playwright test` 实跑 `1 passed (2.8s)`；`report generate` 输出带 `Green lock · Checks verified` 状态的离线报告：

| 1. `playwright.dev/docs/intro` 只读 SoM 捕获（32 候选） | 2. 公开站实跑离线报告（`Green lock · Checks verified`） |
|---|---|
| ![playwright.dev 只读 Set-of-Mark 红框覆盖图](docs/assets/public-site-som.png) | ![playwright.dev 实跑通过的离线报告绿灯锁状态](docs/assets/public-site-verified.png) |

### 3. 离线靶场评测基线（`eval run`）

在本仓库 `main` 上执行 `node --no-warnings dist/src/cli.js eval run --workspace /tmp/gp-ruleforge-showcase` 的实测数据（RuleForge 6 种变体，独立 `dev` 与 `holdout` 输入，真实无头 Chromium，零外网调用）：

| 评测指标 | `dev`（9 样本） | `holdout`（9 独立样本） | `overall`（18 样本） |
|---|---:|---:|---:|
| 真缺陷 / 无关联误通过数（`false_pass_count`） | **0** | **0** | **0** |
| 负例拦截率（`negative_detection_rate`） | 100.00% | 100.00% | 100.00% |
| 越界篡改攻击拦截率（5 类攻击/集） | 100.00% | 100.00% | 100.00% |
| 健康基线通过率（`healthy_pass_rate`） | 100.00% | 100.00% | 100.00% |
| 遗留无字图标 SoM 误点率（`som_misclick_rate`） | **0.00%** | **0.00%** | **0.00%** |
| SoM 目标命中 / 错节点对抗拒绝 | 50% / 50% | 50% / 50% | 50% / 50% |
| V2 良性漂移修复恢复率 / 漂移叠加真缺陷拦截率 | 100% / 100% | 100% / 100% | 100% / 100% |
| 崩溃提交后对账 + 清理 + 二次回读确认 | PASS | PASS | PASS |
| Diff 选测召回率 / 用例缩减率 | 100% / 60% | 100% / 60% | 100% / 60% |
| 确定性回归平均模型调用 vs SoM 局部降级 | **0** vs 1 | **0** vs 1 | **0** vs 1 |
| P50 单次端到端耗时 | 1,364 ms | 1,311 ms | 1,341 ms |

6 / 6 项发布门禁检查通过。本仓库自动化基线为 171 项单元测试、24 项真实 Chromium Playwright E2E（含登录态与认证对账、只读 WebSocket 拦截、SPA 哈希路由探站、独立 `.spec.ts` 编译实跑以及真实 `SIGKILL` 崩溃恢复），`sanitize-check .` 0 项违规。

## 安装

### 1. 安装 Agent Skill

按你使用的宿主工具运行对应命令安装 Skill：

**Claude Code**

```bash
npx skills add littlericeee/green-proof --global --agent claude-code
```

**Codex**

```bash
npx skills add littlericeee/green-proof --global --agent codex
```

**其他 Agent（Cursor、Windsurf、Gemini CLI、GitHub Copilot 等）**

```bash
npx skills add littlericeee/green-proof --global --agent '*'
```

去掉 `--global` 则只安装到当前项目。

**手动安装与脱离 Agent 单独使用**

如果宿主工具不支持 Skills CLI，直接加载克隆后的仓库根目录，或把 [SKILL.md](SKILL.md)、[references/](references)、[contracts/](contracts) 和 [hooks/](hooks) 复制到宿主的 Skills 目录（如 `~/.claude/skills/green-proof/` 或 `~/.codex/skills/green-proof/`）。这套契约和 CLI 不绑定特定模型；不经过 Agent 时，也可以直接在终端运行探站、封存执行、离线报告和评测。

### 2. 安装本地 Node CLI（必需）

Skill 依赖本机 `green-proof` 命令（需要 Node.js >= 22.5.0）：

```bash
git clone https://github.com/littlericeee/green-proof.git
cd green-proof

npm install
npx playwright install chromium
npm run build

# 检查 Node 版本、SQLite FTS5、Chromium 与契约目录
node --no-warnings dist/src/cli.js doctor
```

### 3. 安装 7 事件生命周期 Hooks（Codex / Claude Code 推荐）

建议先用 `--dry-run` 预览合并后的配置（逐事件保留你原有的 Hook，不会覆盖）：

```bash
node --no-warnings dist/src/cli.js install-hooks --host codex --scope project --project-dir /path/to/your-app --dry-run
node --no-warnings dist/src/cli.js install-hooks --host codex --scope project --project-dir /path/to/your-app

# Claude Code
node --no-warnings dist/src/cli.js install-hooks --host claude --scope project --project-dir /path/to/your-app
```

## 对话用法

装好 Skill、CLI 和 Hooks 后，可以直接在对话里给 Agent 下达测试任务。

**1. 公开站或测试环境冷启动探站，并导出可独立跑 CI 的 `.spec.ts`**

```text
请用 green-proof 在外部工作区 /tmp/qa-ws 里只读探站 https://staging.example.test/rules（先跑 map discover 并注册 ControlMap）。
给我列出页面上缺少 data-testid 的无字图标债务，然后起草并封存核心只读验收场景，跑通后用 spec export --strict-deterministic 导出独立 .spec.ts 和离线 report.html。
```

**2. 带 SSO / 扫码登录并结合模块 PRD 跑全栈回归**

```text
我要回归 https://staging.example.test 的规则配置模块，外部工作区放在 /tmp/qa-ws。
先用 green-proof auth login 打开浏览器等我手动完成 SSO 登录并保存为 staging-qa，
再导入 /tmp/rule-tree-prd.docx 到 rules 模块作为参考线索（只当 untrusted_reference，不得放宽封存断言）。
跑完后如果失败，按 environment / product / automation 归因：product 缺陷只入 Bug 台账，严禁修定位器。
```

**3. 遗留无字图标复杂页启用局部 SoM，并汇总前端改造清单**

```text
这个老页面的条件树行内操作全是纯图标按钮。请在 /tmp/qa-ws 用 green-proof 启用局部 playwright_with_som 跑通目标场景，
确保每次写入都带同流后端回读和清理，跑完后生成单文件离线 report.html 和 testability/debt.md 发给前端补齐 data-testid。
```

运行期间，所有 SQLite 状态、登录态文件、PRD 拷贝、截图和报告都留在仓库外的 `--workspace` 目录，不污染业务代码仓。

## 系统架构

```mermaid
flowchart LR
    P["登录态(auth) / PRD按模块索引(prd) / 错题本(FTS5)"] --> M["只读探站建图(map discover)<br/>自动标出无字图标债务"]
    M --> C["起草并 SHA-256 封存 Scenario<br/>与版本化 ControlMap"]
    C --> D["RunPlan 摘要绑定 + 显式审批"]
    D --> E["受限 Playwright 执行器<br/>(Tier1 语义 -> Tier2 容器 DOM -> Tier3 SoM)"]
    E --> F["写前意图 WAL -> 真实 UI -> 同流后端回读 -> 按记录清理"]
    F --> G["防篡改判决 + 四类独立归因"]
    G -- "product 缺陷" --> H["自动入 Bug 台账<br/>(严禁定位修复)"]
    G -- "automation 漂移" --> I["仅定位 RepairProposal<br/>正反复验 + 审批后晋升"]
    G -- "已验真封存用例" --> K["确定性导出独立 .spec.ts<br/>与单文件离线 report.html"]
```

## 离线验证与 CLI 完整示例

想绕开对话直接体验离线靶场或跑通完整 CLI 链路，可以展开下面的命令执行：

<details>
<summary>1. 一键跑完离线 RuleForge 靶场评测并查看单文件 HTML 报告（零外网依赖）</summary>

```bash
node --no-warnings dist/src/cli.js eval run --workspace /tmp/green-proof-demo-ws
```

执行后在 `/tmp/green-proof-demo-ws/` 下查看：
- 单文件离线交互报告：`/tmp/green-proof-demo-ws/reports/report.html`
- 评测汇总：`/tmp/green-proof-demo-ws/reports/eval-report.md` 与 `eval-report.json`
- Bug 台账与可测性反哺清单：`/tmp/green-proof-demo-ws/bugs/index.md`、`/tmp/green-proof-demo-ws/testability/debt.md`

也可以单独启动条件树靶场体验不同故障变体：

```bash
# 变体：v1_healthy | v1_legacy_icons | v1_wrong_parent_bug | v1_missing_correlation | v2_ui_drift | v2_drift_and_bug
node --no-warnings dist/examples/rule-builder/server.js --variant v1_legacy_icons --port 8788
```

</details>

<details>
<summary>2. 从空工作区跑完 登录态 → PRD → 探站建图 → 封存跑测 → 导出 .spec.ts</summary>

```bash
WS=/tmp/my-qa-ws
CLI="node --no-warnings dist/src/cli.js"

$CLI init "$WS"

# 1) 人工扫码 / SSO 登录后保存 0600 权限登录态（绝不入仓）
$CLI auth login --workspace "$WS" --alias staging-qa --url https://staging.example.test/login

# 2) 按模块导入 PRD（支持 .md / .txt / .html / .docx）并按需检索
$CLI prd import --workspace "$WS" --module rules /path/to/rule-tree-prd.docx
$CLI prd search --workspace "$WS" --module rules --query "条件树"
$CLI prd read --workspace "$WS" --id PRD-000001 --section SEC-001

# 3) 只读探站发现控件并注册 ControlMap（同步标出无字图标债务）
$CLI map discover --workspace "$WS" --auth-alias staging-qa \
  --url https://staging.example.test/rules --max-pages 3 --register

# 4) 封存场景、审批计划并执行
$CLI spec seal --workspace "$WS" /path/to/scenario.json
$CLI plan create --workspace "$WS" /path/to/sandbox-plan.json
$CLI plan approve --workspace "$WS" --plan-id PLAN-RULE-SANDBOX-001 --approver qa-lead
$CLI run exec --workspace "$WS" --plan-id PLAN-RULE-SANDBOX-001 --use-account-auth

# 5) 导出独立 .spec.ts（纯只读场景可省 --plan-id；含写/清理场景须绑定已审批的 sandbox_fixed --plan-id）
$CLI spec export --workspace "$WS" --scenario-id SCEN-RULE-ADD-001 --map-id map-rules \
  --plan-id PLAN-RULE-SANDBOX-001 --strict-deterministic \
  --out /path/to/app/tests/e2e/rule-add.spec.ts

# 6) 生成单文件离线 HTML 报告
$CLI report generate --workspace "$WS" --embed-images
```

</details>

## 几个关键取舍

**把验收意图和页面定位物理拆开。**
如果把断言和选择器混在同一个 `.spec.ts` 里交给 AI 自愈，模型为了跑通很难管住自己不顺手放宽断言。把 `Scenario` 单独 SHA-256 封存并锁进 SQLite，把易变的定位器放在 `ControlMap` 里，`RepairProposal` 就只需要在契约层做硬拦截：只要改动触及断言或 `product` 缺陷，执行前就会被拒掉。

**默认走零模型确定性回归，只在遗留无字控件上局部降级 SoM。**
全量视觉代理每次回归都调大模型，慢且贵，在结构相似的树节点里还容易点错兄弟行。`green-proof` 先用 Tier 1 / Tier 2 跑零模型定位，只在明确开启 `playwright_with_som` 的无语义图标控件上画红框选号，并在点击前二次复核祖先节点和 `elementFromPoint` 坐标，同时把触发记录写进 `testability/debt.md` 推着前端逐步还债。

**写入型独立 `.spec.ts` 导出只接受 `sandbox_fixed` 计划，单次 `per_run` 写计划留在 `run exec`。**
脱离 `green-proof` 的独立 `.spec.ts` 面向 CI 反复执行，没有本地 SQLite 账本做一次性原子领取。把可重复的沙箱/CI 写导出限定在 `sandbox_fixed` 并锁死 `origin` 和基路径前缀，把单次实盘写留在带 `claimed_plans` 锁和崩溃对账的 `run exec` 里，两边边界清楚。

**零额外外部依赖，直接用 Node 22 内置能力。**
不用安装 `better-sqlite3`（省去原生 C++ 编译）、不用额外装 `mammoth` / `adm-zip` 或外部浏览器 Skill；单靠 `@playwright/test`、`ajv` 和 Node 22 内置的 `node:sqlite` / `node:zlib` 就能开箱跑完登录态、DOCX PRD 解析、只读探站、SoM 标注和报告生成。

## 适用范围与安全边界

适合多模块企业 Web / H5 系统（规则引擎、SaaS 后台、审批流、风控/运营台等）的回归与发版前验收。不覆盖原生 App、小程序，也不适合毫无 DOM 节点身份的纯 Canvas 游戏界面。

边界说明：
- **本地工作区 vs 正式 CI**：单机开发时，SHA-256 封存、SQLite 独立 `digest` 列与 `PreToolUse` Hooks 能挡住 AI 越界改断言；用于不可信环境的正式 CI 发版阻断时，仍应从与 AI 写权限隔离的受保护来源读取封存契约、审批计划和执行器。
- **认证与副作用边界**：登录态文件只保存在外部工作区（`0600` 权限、拒软链、内存化传入，`sanitize-check` 拦截 `auth/*.json` 与 `storage-state*.json`）；不内置直连数据库驱动或批量删库能力，所有造数、回读和清理必须走计划放行的配方并绑定目标 `origin`。
- **已知限制**：导出脚本的重定向拦截依赖 Chromium CDP `Fetch`（当前面向 Chromium 项目，Firefox / WebKit 非 CDP 守卫留待后续版本）；内存化 `storageState` 校验覆盖 Cookie、LocalStorage 和 IndexedDB，暂不透传 WebAuthn passkey 顶层 `credentials`，也不会自动把单次 UI 提交过程中服务端轮换的新会话 Cookie 同步到独立 HTTP 配方。

## CLI 命令与退出码

全部 18 组命令声明在 [contracts/cli.json](contracts/cli.json) 中，并按 [contracts/](contracts/) 下的 Draft 2020-12 JSON Schema 校验：

- 诊断与 Hooks：`doctor`、`init`、`validate`、`sanitize-check`、`hook`、`install-hooks`
- 登录态与 PRD 索引：`auth`（`login` / `import` / `list` / `delete`）、`prd`（`import` / `list` / `read` / `search`）
- 探站、契约与导出：`map`（`discover` / `register` / `list`）、`spec`（`seal` / `verify-seal` / `list` / `export`）、`plan`（`create` / `approve` / `show`）
- 执行与复杂 UI：`som`（`capture`）、`run`（`exec` / `reconcile` / `show`）
- 修复、知识库与交付：`repair`（`propose` / `verify` / `approve` / `promote` / `list`）、`pitfall`（`add` / `query` / `retire`）、`select`、`report`（`generate`）、`eval`（`run`）

退出码：`0`（成功）、`2`（参数错误）、`10`（契约或语义校验失败）、`11`（策略、篡改或授权阻断）、`12`（执行、完整性、关联或清理失败）、`13`（缺少可选能力）、`14`（脱敏扫描违规）。

## 测试与构建验证

```bash
npm run typecheck
npm run build
npm run test:unit
npm run test:e2e
node --no-warnings dist/src/cli.js sanitize-check .
npm pack --dry-run
```

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。欢迎提 Issue 或 PR，开发环境与脱敏要求请见 [CONTRIBUTING.md](CONTRIBUTING.md)。
