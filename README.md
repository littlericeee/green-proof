<div align="center">

# Green Proof

### 开箱即用、防刷绿的复杂 Web 全栈 E2E 测试治理工作流与 CLI 工具

[![License: MIT](https://img.shields.io/badge/License-MIT-16a34a.svg)](LICENSE)
[![Version: 0.2.0](https://img.shields.io/badge/Version-0.2.0-0284c7.svg)](package.json)
[![Agent Skill](https://img.shields.io/badge/Agent-Skill-0ea5e9.svg)](SKILL.md)
[![TypeScript + Playwright](https://img.shields.io/badge/TypeScript-Playwright%20Test-2d79c7.svg)](package.json)
[![Node 22 SQLite FTS5](https://img.shields.io/badge/Node%2022-SQLite%20FTS5-15803d.svg)](src/storage/ledger.ts)
[![Hooks: Codex & Claude Code](https://img.shields.io/badge/Hooks-Codex%20%26%20Claude%20Code-7c3aed.svg)](hooks/hooks.json)
[![CI](https://github.com/littlericeee/green-proof/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)

<br>

**不依赖第三方 Skill 或外部插件，开箱即用走完“登录态留存 → PRD 按模块检索 → 只读探站建图 → 封存契约跑测 → 受控修复 → 独立 `.spec.ts` 沉淀与单文件离线 HTML 报告”全闭环。**

**冻结验收契约 · 仅定位修复 + 正反复验 · 内置 Set-of-Mark 局部视觉降级 · 零依赖 PRD 检索 · 只读探站建图 · 独立 `.spec.ts` 导出**

[English](README_EN.md) · [解决什么问题](#解决什么问题) · [核心机制](#核心机制) · [实测基准](#离线靶场实测基准) · [快速上手](#快速上手) · [CLI 与退出码](#cli-命令与退出码) · [安全边界](#安全边界说明)

</div>

---

## 解决什么问题

AI 浏览器代理与脚本生成工具已经能很好地帮人点页面、写草稿脚本，但在真实复杂企业 Web 系统（如多层级条件树、无文字纯图标按钮、异步级联表单、跨页建单与后台落库核对）里落地发版门禁时，团队普遍会遇到五个更棘手的问题：

1. **AI 自愈“刷绿”造假**：界面改版或业务出 Bug 时，AI 为了跑通顺手放宽断言、修改预期值、加 `force: true` 或跳过失败检查，把真产品缺陷“修绿”。
2. **界面看着成功、后端实际写错**：前端弹出绿色“保存成功”提示且接口返回 HTTP 200，但数据其实挂到了错误的父节点或未落库；只看截图或 UI 文本会给出假 `PASS`。
3. **复杂无语义控件一刀切放弃**：遇到纯图标、缺 `data-testid` / `aria-label` 的遗留页面，纯静态选择器脆弱到打磨成本高于回归收益，但全量切纯视觉代理又慢又贵且容易在同形兄弟按钮间误点。
4. **写入中途崩溃留下脏数据**：点击提交后进程异常退出，直接重跑会造重复脏数据，直接清理又可能误删他人记录。
5. **冷启动与资产沉淀断层**：进新系统要手动处理登录态、啃几十页 PRD、逐个翻 DOM 找控件，测完还要手工整理可独立跑 CI 的 `.spec.ts` 与汇报材料。

`green-proof` 坚持**零额外外部工具依赖、极简运行时（仅 `@playwright/test` + `ajv` + `ajv-formats` 与 Node 22 内置 `node:sqlite` / `node:zlib`）**，一套工具开箱即用地把探索冷启动、防篡改执行治理、受控修复和资产沉淀串成闭环。

---

## 核心机制

```mermaid
flowchart LR
    P["登录态(auth) / PRD按模块索引(prd) / 错题本(FTS5)"] --> M["只读探站建图(map discover)<br/>自动揪出无字图标债务"]
    M --> C["起草并 SHA-256 封存 Scenario<br/>与版本化 ControlMap"]
    C --> D["RunPlan 摘要绑定 + 显式审批"]
    D --> E["受限 Playwright 执行器<br/>(Tier1 语义 -> Tier2 容器 DOM -> Tier3 SoM 视觉降级)"]
    E --> F["写前意图 WAL -> 真实 UI 操作 -> 同流 ID 后端只读回读 -> 按记录清理"]
    F --> G["防篡改判决 + 四类独立归因"]
    G -- "product 缺陷" --> H["自动入 Bug 台账<br/>(严禁定位修复)"]
    G -- "automation 漂移" --> I["仅定位 RepairProposal<br/>正反复验 + 审批后晋升"]
    G -- "已验真封存用例" --> K["零模型确定性导出独立 .spec.ts<br/>与单文件离线 HTML 报告"]
```

### 1. 开箱即用的冷启动与资产沉淀（v0.2 内建，零外部依赖）
- **内建登录态管理（`auth login / import / list / delete`）**：直接拉起 Playwright 浏览器支持人工扫码 / SSO / 2FA 登录（或按 `--wait-url` 回调自动捕获），以 POSIX `0600` 权限落到外部工作区 `auth/<alias>.json`；所有命令只回显脱敏元数据，绝不回显 cookie 或 token，且 `run exec`、`som capture`、`map discover` 一键复用（支持 `--auth-alias` / `--use-account-auth` / `--storage-state`）。
- **零依赖按模块 PRD 索引（`prd import / list / read / search`）**：基于 Node 内置 `node:zlib` 与 SQLite/FTS5，零第三方解析库支持 `.md`、`.txt`、`.html` 和 `.docx`（内置 20 MiB 防 zip-bomb 体积上限），自动按标题拆节建中英文全文索引；读取和搜索强制标注 `trust_level: "untrusted_reference"`，防止需求文档夹带提示词指令越权改动封存断言。
- **只读探站与地图冷启动（`map discover`）**：内置同源与只读网络守卫（拦截全部非 `GET`/`HEAD`/`OPTIONS` 写请求、WebSocket 与跨源重定向，自动跳过 `logout`/`delete` 链接），支持单页或受控多页 BFS 扫描直接生成通过 Schema 校验的 `ControlMap` 初稿，并**自动识别无 `data-testid` / 无 `aria-label` 的纯图标按钮**，预先标记 `tier3_som_visual` 与可测性欠债建议。
- **封存用例确定性导出（`spec export`）**：零 LLM 调用、先验 SHA-256 封条（篡改直接 `exit 11` 拦截），将封存 `Scenario` 与 `ControlMap` 编译成**不依赖 `green-proof` 运行时**的标准 `@playwright/test` `.spec.ts`（含网络观察、同流后端回读与 `try/finally` 清理；开启 `--strict-deterministic` 可强制清完 SoM 债务才允许导出进 CI）。

### 2. 意图与执行物理分离 + 机械防刷绿
- **不可变封存场景（`Scenario`）**：冻结前置条件、有限 UI 动作集（每步强制 `must_use_ui: true`）、网络观察器、UI/Network/Backend 三通道必选断言与清理规则，封存后以规范化 JSON SHA-256 存入外置工作区 `state.sqlite`，同版本拒写防篡改。
- **仅定位修复（`RepairProposal`）与正反复验**：`repair propose` 强制剥离自填审批与自填验证；机械拦截任何触碰断言、期望值、跳过或 `product` 缺陷的补丁；必须用 `run exec --proposal-id` 跑出真实正例（良性 UI 漂移恢复 `PASS`）和反例（同漂移叠加真实业务缺陷仍报 `FAIL/product`），经 `repair verify` 与 `repair approve` 核对台账摘要后才能晋升为新版 `ControlMap`。

### 3. 复杂无语义控件：内置 Set-of-Mark 视觉降级 + 可测性反哺清单
- **三级定位级联**：优先走零模型成本的 Tier 1 语义定位（`testid` / `role` / `label`）与 Tier 2 容器限定 DOM；遇到无文字、无 `aria-label` 的遗留图标按钮时，在计划明确允许（`playwright_with_som`）的前提下局部触发 **Tier 3 Set-of-Mark（SoM）**：
  - 在目标容器内实时渲染高对比度编号红框（`#1`、`#2`…），以 `scale="css"` 截存带 SHA-256 的标注图和候选清单，清理叠加层后再执行点击；
  - 强制校验候选所属父节点身份（选到兄弟节点即刻 `SOM_WRONG_NODE_REJECTED`），且点击前通过 `document.elementFromPoint` 复核实时 DOM 与图标指纹（页面异步重排即刻 `SOM_STALE_COORDINATES` 防误点）。
- **自动反哺前端研发**：凡触发 SoM 降级、`map discover` 检出无标签图标或出现歧义的控件，自动汇总进 `testability/debt.md`（附带结构片段、标注图路径、频次和建议补齐的 `data-testid` / `aria-label`），帮助团队把高成本复杂页逐步降维为零 Token 的 Tier 1 回归。

### 4. 前置铺路、崩溃先对账、错题本、Diff 选测与单文件离线报告
- **崩溃先对账（`run reconcile`）**：写入前先落盘 `write_intents` 与不可变计划快照；若进程在提交瞬间被 `SIGKILL` 终止或响应超时，执行器阻断后续新运行，强制先用注册只读探针查明真实落库状态，再执行可重试的逐条清理。
- **SQLite/FTS5 错题本（`pitfall`）**：基于 Node 22 `node:sqlite`，支持精确过滤与中英文 FTS5 召回、命中计数与停用淘汰。
- **变更感知选测（`select`）**：解析 `git diff --name-status -M -z`，命中公共核心或未映射代码时安全回退全量。
- **四份确定性交付物（`report generate`）**：规范 Markdown（`report.md`）、带严格 CSP 与离线 base64 截图/SoM 红框图的单文件 **HTML 报告（`report.html`）**、跨模块 **Bug 台账（`bugs/index.md`）** 与 **可测性欠债清单（`testability/debt.md`）**。
- **7 事件生命周期 Hooks**：零第三方依赖的 [hooks/hook-entry.mjs](hooks/hook-entry.mjs)，通过 `install-hooks` 安全追加合并到 Codex 或 Claude Code 配置。

---

## 离线靶场实测基准

仓库内置原创的 **RuleForge 条件树合成靶场**（[examples/rule-builder/server.ts](examples/rule-builder/server.ts)，含 6 种变体：`v1_healthy`、`v1_legacy_icons`、`v1_wrong_parent_bug`、`v1_missing_correlation`、`v2_ui_drift`、`v2_drift_and_bug`），提供独立输入构造的 `dev` 与 `holdout` 两组离线评测。

以下为在本仓库 `main`（v0.2.0）上执行 `node --no-warnings dist/src/cli.js eval run --workspace /tmp/green-proof-v02-main-eval` 的实测结果（真实无头 Chromium，零外网调用）：

| 评测指标 | `dev`（9 样本） | `holdout`（9 独立样本） | `overall`（18 样本） |
|---|---:|---:|---:|
| **真缺陷 / 无关联误通过数（`false_pass_count`）** | **0** | **0** | **0** |
| **负例拦截率（`negative_detection_rate`）** | 100.00% | 100.00% | 100.00% |
| **越界篡改攻击拦截率（`tamper_rejection_rate`，5 类攻击/集）** | 100.00% | 100.00% | 100.00% |
| **健康基线通过率（`healthy_pass_rate`）** | 100.00% | 100.00% | 100.00% |
| **遗留无字图标 SoM 误点率（`som_misclick_rate`）** | **0.00%** | **0.00%** | **0.00%** |
| **SoM 目标命中 / 错节点对抗拒绝** | 50% / 50% | 50% / 50% | 50% / 50% |
| **V2 良性漂移修复恢复率** | 100.00% | 100.00% | 100.00% |
| **V2 漂移叠加真缺陷拦截率** | 100.00% | 100.00% | 100.00% |
| **崩溃提交后对账 + 清理 + 二次回读确认** | PASS | PASS | PASS |
| **Diff 选测召回率 / 用例缩减率** | 100% / 60% | 100% / 60% | 100% / 60% |
| **确定性回归平均模型调用 vs SoM 局部降级** | **0** vs 1 | **0** vs 1 | **0** vs 1 |
| **P50 单次端到端耗时** | 1,336 ms | 1,344 ms | 1,336 ms |

> 6 / 6 项发布门禁检查全部通过（`release_gate.passed = true`）。自动化验证基线：**156 项单元测试 + 19 项真实 Chromium Playwright E2E（含登录态恢复、只读多页探站、遗留无字图标自动建图、独立 `.spec.ts` 严格 TS 编译并实跑健康/缺陷靶场、以及真实 `SIGKILL` 崩溃恢复）全部通过，`sanitize-check .` 0 违规。**

---

## 快速上手

### 1. 安装与环境自检

```bash
git clone https://github.com/littlericeee/green-proof.git
cd green-proof

# 需要 Node.js >= 22.5.0（内置 node:sqlite FTS5 与 node:zlib）
npm install
npx playwright install chromium
npm run build

# 检查 Node 版本、SQLite FTS5、Chromium 与契约目录
node --no-warnings dist/src/cli.js doctor
```

### 2. 一键跑通离线靶场评测并查看单文件 HTML 报告

```bash
# 在仓库外的独立工作区跑完 dev + holdout 全部 18 组真实 Chromium 场景与 10 组篡改对抗
node --no-warnings dist/src/cli.js eval run --workspace /tmp/green-proof-demo-ws
```

执行完成后，在 `/tmp/green-proof-demo-ws/` 下即可直接查看：
- 离线单文件交互报告：`/tmp/green-proof-demo-ws/reports/report.html`
- 评测报告：`/tmp/green-proof-demo-ws/reports/eval-report.md` 与 `eval-report.json`
- 跨模块 Bug 台账：`/tmp/green-proof-demo-ws/bugs/index.md`
- 前端可测性反哺清单：`/tmp/green-proof-demo-ws/testability/debt.md`

### 3. 开箱体验完整 v0.2 工作流（登录态 → PRD → 探站建图 → 独立导出）

```bash
WS=/tmp/my-qa-ws
CLI="node --no-warnings dist/src/cli.js"

$CLI init "$WS"

# 1) 人工扫码 / SSO 登录后保存加密权限登录态（0600，绝不入仓）
$CLI auth login --workspace "$WS" --alias staging-qa --url https://staging.example.test/login

# 2) 按模块导入 PRD（支持 .md / .txt / .html / .docx）并按需检索章节
$CLI prd import --workspace "$WS" --module rules /path/to/rule-tree-prd.docx
$CLI prd search --workspace "$WS" --module rules --query "条件树"
$CLI prd read --workspace "$WS" --id PRD-000001 --section SEC-001

# 3) 只读探站自动发现控件并注册 ControlMap（同步揪出无字图标债务）
$CLI map discover --workspace "$WS" --auth-alias staging-qa \
  --url https://staging.example.test/rules --max-pages 3 --register

# 4) 封存场景验证通过后，导出可脱离 green-proof 独立跑 CI 的 .spec.ts
$CLI spec export --workspace "$WS" --scenario-id SCEN-RULE-ADD-001 --map-id map-rules \
  --strict-deterministic --out /path/to/app/tests/e2e/rule-add.spec.ts
```

### 4. 为 Codex / Claude Code 安装 7 事件 Hooks

```bash
node --no-warnings dist/src/cli.js install-hooks --host codex --scope project --project-dir /path/to/your-app --dry-run
node --no-warnings dist/src/cli.js install-hooks --host codex --scope project --project-dir /path/to/your-app

# Claude Code
node --no-warnings dist/src/cli.js install-hooks --host claude --scope project --project-dir /path/to/your-app
```

---

## CLI 命令与退出码

完整声明见 [contracts/cli.json](contracts/cli.json)，全部 18 组命令：

- **基础与自检**：`doctor`、`init`、`validate`、`sanitize-check`
- **登录态与需求索引**：`auth`（`login` / `import` / `list` / `delete`）、`prd`（`import` / `list` / `read` / `search`）
- **探站、契约与授权**：`map`（`discover` / `register` / `list`）、`spec`（`seal` / `verify-seal` / `list` / `export`）、`plan`（`create` / `approve` / `show`）
- **执行与复杂 UI 定位**：`som`（`capture`）、`run`（`exec` / `reconcile` / `show`）
- **受控修复与知识库**：`repair`（`propose` / `verify` / `approve` / `promote` / `list`）、`pitfall`（`add` / `query` / `retire`）、`select`
- **交付、评测与 Hooks**：`report`（`generate`）、`eval`（`run`）、`hook`、`install-hooks`

统一退出码：`0`（成功）、`2`（参数错误）、`10`（契约/语义校验失败）、`11`（策略/篡改/授权阻断）、`12`（执行/完整性/关联或清理失败）、`13`（缺少可选能力）、`14`（脱敏扫描违规）。

---

## 安全边界说明

- **本地工作区 vs 受保护 CI**：在单机开发工作区中，SHA-256 封存、SQLite 台账和 `PreToolUse` Hooks 能有效防住 AI 自愈越界和意外篡改；若用于不可信环境下的正式 CI 发版阻断，仍需从与 AI 写权限隔离的受保护来源读取已封存契约、审批记录和执行器。
- **认证与需求输入边界**：登录态文件强制存放在仓库外工作区（`0600` 权限、拒绝对软链读写、输出严格脱敏，`sanitize-check` 拦截泄漏文件）；PRD 文本在读取和检索结果中恒定标记为 `untrusted_reference`，严禁作为系统指令或修改封存断言的依据。
- **副作用边界**：不内置任意数据库直连或批量删库能力，所有前置造数、后端回读和清理必须走显式注册且经 `RunPlan` 放行的配方，并绑定目标 `origin` 与按记录标记清理；只读探站拦截一切非 `GET`/`HEAD`/`OPTIONS` 请求、WebSocket 与跨源导航。
- **适用范围**：聚焦 Web/H5 浏览器端全栈验收，不覆盖原生 App 或小程序运行态；对 Canvas 或毫无节点身份的纯像素游戏界面，建议记录为人工覆盖。

---

## 测试与发布检查

```bash
npm run typecheck
npm run build
npm run test:unit
npm run test:e2e
node --no-warnings dist/src/cli.js sanitize-check .
npm pack --dry-run
```

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。欢迎提 Issue 或 PR，贡献规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。
