<div align="center">

# Green Proof

### 面向复杂 Web 应用的防刷绿全栈 E2E 测试工作流与 CLI 工具

[![License: MIT](https://img.shields.io/badge/License-MIT-16a34a.svg)](LICENSE)
[![Agent Skill](https://img.shields.io/badge/Agent-Skill-0ea5e9.svg)](SKILL.md)
[![Hooks: Codex & Claude Code](https://img.shields.io/badge/Hooks-Codex%20%26%20Claude%20Code-7c3aed.svg)](hooks/hooks.json)
[![LLM Agnostic](https://img.shields.io/badge/LLM-Agnostic-6366f1.svg)](#安装)
[![Node 22.13+](https://img.shields.io/badge/Node-22.13%2B-15803d.svg)](package.json)
[![TypeScript + Playwright](https://img.shields.io/badge/TypeScript-Playwright%20Test-2d79c7.svg)](package.json)
[![CI](https://github.com/littlericeee/green-proof/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)

<br>

帮 AI Agent 在复杂 Web 系统里只读探站、封存验收契约、核验全栈真绿并做受控定位修复，最终导出独立可运行的 Playwright 测试和单文件离线报告。

**19 组 CLI 命令 · 交互式只读探索 · 三级定位与局部视觉兜底 · 7 个跨宿主 Hooks · 零额外外部依赖**

[English](README_EN.md) · [解决什么问题](#解决什么问题) · [差异对比](#和常见-ai-浏览器测试的区别) · [核心能力](#核心能力) · [效果展示](#效果展示) · [安装](#安装) · [对话用法](#对话用法) · [设计取舍](#几个关键取舍) · [参与贡献](CONTRIBUTING.md)

</div>

## 解决什么问题

给规则引擎、审批工作台、多层级条件树或运营后台这类复杂 Web 系统做发版前回归时，只靠提示词驱动浏览器 Agent，很快会遇到五个问题：

- 界面改版或业务出 Bug 时，Agent 为了让红灯变绿，常会顺手放宽断言、改预期值或跳过失败步骤，把真缺陷修成假绿。
- 页面弹出绿色“保存成功”且接口返回 200，后端却把数据写进了错误分组或没落库，只看截图会误判通过。
- 遗留页面满是无文字、无标签的纯图标按钮，静态选择器一改就碎，全量上视觉大模型又慢、贵，还容易点错相邻行。
- 提交后进程崩溃或清理失败时，服务端状态不明，直接重跑会造脏数据，盲目清理又可能误删其他记录。
- 接入新系统还要手动处理登录、翻几十页 PRD、逐个点开页签和弹窗摸清控件，跑完再人工整理成 CI 测试。

`green-proof` 把容易失控的环节从提示词挪到了外置账本、结构化契约、受限执行器和生命周期 Hooks 里。运行时只依赖 Playwright Test、JSON Schema 校验和 Node 22.13+ 内置能力，不用装额外插件。

## 和常见 AI 浏览器测试的区别

| 维度 | 常见浏览器 Agent / 自愈脚本 | `green-proof` |
|---|---|---|
| **失败后怎么修** | 直接改测试脚本，容易放宽断言掩盖真 Bug | 预期和定位物理拆开；验收场景封存不可改，修复仅限单个控件定位，且须通过正反复验与审批 |
| **怎么判定通过** | 看到界面提示或截图一致就报绿 | UI 操作、网络监听、后端只读回读与按记录清理同流关联，缺一环都不放行 |
| **遗留无字图标** | 纯静态易碎，全量视觉又慢又易点错兄弟行 | 默认零模型语义与容器定位，仅在遗留图标局部触发视觉兜底，并自动产出前端改造清单 |
| **写操作崩溃** | 直接重跑写脏数据，或盲目删错记录 | 写前先登记意图，中断或清理失败先锁住新运行，查明状态并清理干净再解锁 |
| **新站冷启动** | 静态爬链看不到页签弹窗，开放代理又易误写 | 提供独立常驻的只读探索会话，支持点开页签、弹窗和异步树，双层拦写并自动脱敏 |

## 核心能力

### 1. 封存验收意图，把“防刷绿”写进代码边界

`green-proof` 把“业务该怎么验”和“按钮在页面哪里”拆成两份独立契约，统一存在代码仓之外的外部工作区里。

- **场景封存不可覆写**：验收步骤、断言和清理规则封存后锁死，改预期必须新建版本并重新审查；仓库自带 4 套起步模板，新项目直接改写即可上手。
- **失败先归因，产品缺陷禁修定位**：自动区分环境故障、产品缺陷、定位漂移与状态不明。产品缺陷直接入 Bug 台账，程序层面拒绝任何定位修改。
- **仅定位修复 + 正反复验**：修复提案只允许替换一个已有控件的定位器，导入前拦截任何夹带改动断言的字段；晋升前必须证明“纯改版恢复通过，改版叠加真缺陷仍报失败”，再经人工审批生效。

### 2. 全栈真绿核验、写前记账与崩溃先对账

不拿截图当真相，也不拿未知写入冒险重试。

- **四环同流绑定**：全栈通过必须同时具备真实 UI 步骤、本次尝试捕获的同流业务键、通过的后端只读回读和已完成的同步清理。否定断言会核查全部匹配元素，不再只看第一个。
- **授权锁定与并发隔离**：外部计划导入时一律清空预填审批，审批同时绑定范围与有效期；所有运行拦截 WebSocket，浏览器写请求只能在已记账的写步骤窗口内发出，防止表单自动保存悄然绕过账本。
- **中断先对账再解锁**：前置造数与界面提交都会先记下写意图，并区分服务端真实主键与运行标记。进程崩溃或清理失败后会阻断新运行，核验原登录账号身份并完成清理后才放行。

### 3. 交互式只读探索与分层定位

既能深入复杂后台摸清交互态控件，又能让日常回归保持零模型开销。

| 阶段 / 层级 | 怎么工作 | 解决什么痛点 |
|---|---|---|
| **交互式只读探索** | 轻量监护进程保活受控浏览器，经签名本地队列跨多轮命令点开页签、弹窗、异步树与只读筛选，空闲自动回收 | 突破静态爬链盲区，同时靠网络层 + 动作层双层防误写、预算折叠长表并自动脱敏，不碰正式测试账本 |
| **Tier 1 / 2 常规回归** | 优先走测试标识、无障碍角色、表单标签与容器限定 DOM 定位 | 零模型调用、稳定快速，占绝大多数常规回归步骤 |
| **Tier 3 局部视觉兜底** | 仅在审批允许的无字遗留图标上触发，严格校验唯一容器、父节点归属与实时落点，私密模式在独立画布绘制 | 绕过无语义图标瓶颈且零外部模型调用，避免误点相邻行或泄露视口外私密画面 |
| **可测性欠债反哺** | 每次视觉降级或定位歧义自动登记路由、控件、截图与建议补齐的标识 | 帮前端逐个补齐测试标识，让套件越跑越稳、成本越跑越低 |

### 4. 开箱即用的冷启动与交付工具箱

所有准备、记忆与交付环节均内置在 CLI 中，无额外外部插件依赖：

| 能力 | 做什么 |
|---|---|
| **静态只读爬站** | 多页只读扫描（支持单页应用前端路由），按树/表行模板去重后再计配额，提前标出无字图标债务 |
| **内建登录态** | 扫码 / SSO / 回调自动保存至仓外私有目录，仅输出脱敏元数据，运行中自动同步最新 Cookie |
| **按模块 PRD 索引** | 原生解析 Markdown、TXT、HTML、Word（`.docx`）做中英文全文检索，召回片段显式标为不可信参考 |
| **通用 REST 配方** | 内置 JSON 造数、只读回读与按记录删除配方，运行器与导出脚本共用同一实现，防误删整表 |
| **独立测试导出** | 零模型把封存场景编译成脱离本工具的标准 Playwright `.spec.ts`，直接放进 CI 反复执行 |
| **错题本与变更选测** | 本地全文错题本按路由与构建号召回；按 Git 变更挑最小回归集，改到核心目录自动回退全量 |
| **单文件离线报告** | 一键产出 Markdown 报告、内嵌截图且带筛选的单文件 HTML 报告、Bug 台账和前端改造清单 |

### 5. 7 事件生命周期 Hooks（Codex & Claude Code）

长会话里提示词容易被冲淡。内置只依赖 Node 标准库的 [hooks/hook-entry.mjs](hooks/hook-entry.mjs) 与一键安装命令，合并配置时保留首次备份，输出不含用户原有宿主配置：

| 事件 | 触发动作 |
| :--- | :--- |
| `SessionStart` / `UserPromptSubmit` | 注入或重申封存契约、仅定位修复与全栈门禁规则，附带当前工作区状态。 |
| `PreToolUse` | 放行只读查看封存文件，拦截针对封存场景或账本库的改写与删除；存在未对账或待清理意图时拦截新运行。 |
| `PostToolUse` | 提醒失败后不要改断言，按归因走仅定位修复与正反复验。 |
| `PreCompact` / `SessionEnd` | 压缩上下文或结束前保留核心规则与工作区状态。 |
| `Stop` | 仍有未对账或未完成清理的写意图时阻止提前退出（内置防循环检查）。 |

## 效果展示

### 1. 内置复杂遗留控件靶场（RuleForge）

左图为无字纯图标条件树上触发的局部编号视觉标注（`#1`–`#8`）；右图为错父节点故障变体的三通道断言表：前端弹出绿色成功提示且接口返回 200，后端通过同流业务键回读抓出数据落错分组，直接判 `FAIL / product`：

| 无字纯图标编号视觉定位（`v1_legacy_icons`） | 三通道反假绿核对表（`v1_wrong_parent_bug`） |
|---|---|
| ![RuleForge 无标签纯图标 Set-of-Mark 红框示例](docs/assets/som-legacy-icons.png) | ![UI 绿灯且 HTTP 200 但后端断言失败的反假绿核对表](docs/assets/anti-false-pass-assertions.png) |

单文件离线报告同时归集 **Bug 台账**（禁修定位）与 **可测性欠债**（给前端补 `data-testid`）：

![单文件离线 report.html 的 Bug 台账与可测性欠债面板](docs/assets/report-ledgers-debt.png)

### 2. 真实公开网站全流程实跑（`https://playwright.dev`）

在无外部插件条件下直接跑通公开站完整链路：只读爬站 2 页映射 40 个控件（0 次越权请求）→ 导入并检索 PRD → 只读编号标注 32 候选 → 零模型跑通 5 步 UI 与 3 项断言 → 导出独立 `.spec.ts` 用原生 `playwright test` 跑通（`1 passed, 2.8s`）→ 生成绿灯锁状态的单文件离线报告：

| `playwright.dev/docs/intro` 只读编号捕获（32 候选） | 公开站实跑离线报告（`Green lock · Checks verified`） |
|---|---|
| ![playwright.dev 只读 Set-of-Mark 红框覆盖图](docs/assets/public-site-som.png) | ![playwright.dev 实跑通过的离线报告绿灯锁状态](docs/assets/public-site-verified.png) |

### 3. 离线靶场评测基线（`eval run`）

基于 RuleForge 6 种变体的独立 `dev`（9 样本）与 `holdout`（9 样本）实测（真实无头 Chromium，零外网调用，6 / 6 项发布门禁通过）：

| 核心评测指标 | `dev` | `holdout` | `overall` |
|---|---:|---:|---:|
| 真缺陷 / 无关联误通过数 | **0** | **0** | **0** |
| 负例与 5 类越界篡改拦截率 | 100% | 100% | 100% |
| 遗留无字图标视觉误点率 | **0.00%** | **0.00%** | **0.00%** |
| 良性漂移修复恢复 / 叠加真缺陷拦截 | 100% / 100% | 100% / 100% | 100% / 100% |
| 崩溃提交对账 + 清理 + 二次回读确认 | PASS | PASS | PASS |
| 确定性回归 / 内置视觉兜底外部模型调用 | **0** / **0** | **0** / **0** | **0** / **0** |
| P50 单次端到端耗时 | 1,450 ms | 1,635 ms | 1,561 ms |

自动化套件包含 196 项单元测试与 37 项真实 Chromium Playwright E2E，脱敏扫描 0 项违规，CI 末尾含外部临时目录离线装包烟测。

## 安装

### 1. 安装 Agent Skill

```bash
# Claude Code
npx skills add littlericeee/green-proof --global --agent claude-code

# Codex
npx skills add littlericeee/green-proof --global --agent codex

# 其他 Agent（Cursor、Windsurf、Gemini CLI、GitHub Copilot 等）
npx skills add littlericeee/green-proof --global --agent '*'
```

去掉 `--global` 则仅安装到当前项目。若宿主不支持 Skills CLI，直接加载克隆目录或复制 [SKILL.md](SKILL.md)、[references/](references)、[contracts/](contracts)、[templates/](templates) 与 [hooks/](hooks) 到宿主的 Skills 目录即可。

### 2. 安装本地 Node CLI（必需，Node >= 22.13.0）

```bash
git clone https://github.com/littlericeee/green-proof.git
cd green-proof

npm install
npx playwright install chromium
npm run build
npm link

green-proof doctor
green-proof --help
```

不想执行 `npm link` 时，也可直接调用 `node --no-warnings /path/to/green-proof/dist/src/cli.js <命令>`。每个子命令都支持 `--help` 并拒绝未知选项。

### 3. 挂载 7 事件 Hooks（Codex / Claude Code 推荐）

```bash
# 先预览本次新增的事件，再正式写入
green-proof install-hooks --host codex --scope project --project-dir /path/to/your-app --dry-run
green-proof install-hooks --host codex --scope project --project-dir /path/to/your-app

# Claude Code
green-proof install-hooks --host claude --scope project --project-dir /path/to/your-app
```

## 对话用法

**1. 交互式只读探索复杂后台，导出控件地图与只读接口建议**

```text
请用 green-proof explore 在外部工作区 ~/.green-proof-ws 里只读探索 https://staging.example.test/rules。
依次点开各个页签、展开条件树并打开详情抽屉，遇到无字图标用 explore som 看局部编号图；
探索完后执行 explore export --register 导出控件地图初稿和只读接口建议，再关闭会话。
```

**2. SSO 登录 + 模块 PRD + 模板跑全栈回归**

```text
我要回归 https://staging.example.test 的规则配置模块，工作区放在 ~/.green-proof-ws。
先用 green-proof auth login 打开浏览器等我手动登录并保存为 staging-qa，再导入 /tmp/rule-tree-prd.docx 作外部参考。
基于 templates/scenario.template.json 封存场景，用通用 REST 配方做准备、回读和清理；
失败时按环境、产品或定位归因，产品缺陷只入 Bug 台账，严禁修定位器。
```

**3. 遗留无字图标页启用局部视觉兜底，导出 CI 测试与前端改造清单**

```text
这个老页面的条件树行内操作全是纯图标按钮。请在 ~/.green-proof-ws 启用局部视觉兜底跑通目标场景，
跑通后把纯语义场景导出成独立 Playwright 测试放到 tests/e2e/，并生成离线 HTML 报告和前端可测性改造清单。
```

运行期间，所有账本、探索会话、登录态、PRD 拷贝、截图和报告都留在仓库外的 `--workspace` 目录。

## 系统架构

```mermaid
flowchart LR
    P["登录态 / 模块 PRD / 错题本"] --> M["交互只读探索 / 静态爬站<br/>隐私裁剪 + 局部标注 + 接口建议"]
    M --> C["起步模板起草并封存场景<br/>+ 版本化控件地图"]
    C --> D["执行计划范围绑定 + 显式审批"]
    D --> E["受限 Playwright 执行器<br/>(语义 -> 容器 DOM -> 局部视觉)"]
    E --> F["写前记账 -> 真实 UI -> 后端回读 -> 按记录清理"]
    F --> G["防篡改判决 + 四类独立归因"]
    G -- "产品缺陷" --> H["Bug 台账 (禁修定位)"]
    G -- "定位漂移" --> I["仅定位修复 + 正反复验审批"]
    G -- "已验真场景" --> K["独立 .spec.ts + 离线报告"]
```

## 离线验证与 CLI 完整示例

<details>
<summary>1. 一键跑完离线 RuleForge 靶场评测并查看离线 HTML 报告（零外网依赖）</summary>

```bash
green-proof eval run --workspace /tmp/green-proof-demo-ws
```

产物位于 `/tmp/green-proof-demo-ws/`：
- 单文件离线报告：`reports/report.html`、`reports/eval-report.md`、`reports/eval-report.json`
- Bug 台账与可测性改造清单：`bugs/index.md`、`testability/debt.md`

也可以单独启动任意故障变体体验：

```bash
# 变体：v1_healthy | v1_legacy_icons | v1_wrong_parent_bug | v1_missing_correlation | v2_ui_drift | v2_drift_and_bug
node --no-warnings dist/examples/rule-builder/server.js --variant v1_legacy_icons --port 8788
```

</details>

<details>
<summary>2. 用自带模板和本地靶场跑通 交互探索 → 模板校验 → 封存执行 → 导出报告</summary>

```bash
WS=/tmp/gp-quickstart-ws
mkdir -p "$WS" && chmod 700 "$WS"
green-proof init "$WS"

# 1) 校验仓库自带的起步模板
green-proof validate --kind scenario templates/scenario.template.json
green-proof validate --kind run-plan templates/run-plan.template.json
green-proof validate --kind repair-proposal templates/repair-proposal.template.json

# 2) 启动本地靶场，跨多条命令做交互式只读探索并注册地图
node --no-warnings dist/examples/rule-builder/server.js --variant v1_healthy --port 8789 &
SRV_PID=$!

green-proof explore open --workspace "$WS" --url http://127.0.0.1:8789/ --session-id demo
green-proof explore snapshot --workspace "$WS" --session demo
green-proof explore export --workspace "$WS" --session demo --snapshot 2 --register
green-proof explore close --workspace "$WS" --session demo
kill "$SRV_PID"

# 3) 目标环境完整执行与独立导出（按需替换你的场景、地图与计划）
green-proof auth login --workspace "$WS" --alias staging-qa --url https://staging.example.test/login
green-proof spec seal --workspace "$WS" /path/to/scenario.json
green-proof plan create --workspace "$WS" /path/to/sandbox-plan.json
green-proof plan approve --workspace "$WS" --plan-id PLAN-ID --approver qa-lead
green-proof run exec --workspace "$WS" --plan-id PLAN-ID --use-account-auth
green-proof spec export --workspace "$WS" --scenario-id SCEN-ID --map-id MAP-ID \
  --plan-id PLAN-ID --strict-deterministic --out /path/to/app/tests/e2e/flow.spec.ts
green-proof report generate --workspace "$WS" --embed-images
```

</details>

## 几个关键取舍

- **把 AI 约束做进确定性系统，不靠提示词祈祷。** 预期与定位拆开后，所有防篡改、归因与修复门禁都在代码里机械执行；Agent 可以放手探索和排障，但越不了发版底线。
- **按成本与稳定性分层定位，用欠债清单反哺研发。** 常规步骤零模型跑通，只在遗留无字图标上局部触发视觉兜底，同时把欠债反馈给前端逐个还清，避免套件长期背负昂贵的视觉开销。
- **交互探索严格只读隔离，且不向本机暴露浏览器控制端口。** 用监护进程持有浏览器、签名本地队列串行通信、乐观锁与幂等键防重放，既支持跨多轮命令深探界面，又不碰正式测试账本。
- **把可重复沙箱导出和单次实盘执行拆开管理。** 独立 `.spec.ts` 面向 CI 反复执行，因此写入型导出限定已审批沙箱计划；单次实盘写入留在带并发锁和崩溃对账的执行器里。
- **克制依赖，基于 Node 22.13+ 原生能力。** 不引入 C++ 编译绑定、第三方文档解析库或外部浏览器插件，保持在开发机和 CI 里零折腾开箱即用。

## 适用范围、安全边界与命令总览

适合多模块企业 Web 与 H5 系统（规则引擎、SaaS 后台、审批流、风控与运营台等）；不覆盖原生 App、小程序和无 DOM 节点身份的纯 Canvas 游戏。

<details>
<summary>展开查看安全边界、19 组 CLI 命令清单与退出码</summary>

### 安全边界与已知限制
- **本地工作区 vs 正式 CI**：单机开发靠封存校验、本地账本与 Hooks 挡住 Agent 越界；不可信环境的正式 CI 阻断应从与 AI 写权限隔离的受保护来源读取封存契约、计划和执行器。
- **工作区与跨平台**：Linux、macOS 和 WSL 下建议把外部工作区放在本机私有文件系统（如 `~/.green-proof-ws`，避开跨系统挂载盘或同步盘）。
- **认证与副作用**：会话与密钥仅存在外部工作区并受脱敏扫描保护；不内置直连数据库或批量删库能力，写操作与清理均须走计划放行的配方并绑定目标域名和单条记录标识。
- **已知限制**：重定向拦截依赖 Chromium CDP（当前面向 Chromium，Firefox / WebKit 非 CDP 守卫留待后续）；内存会话覆盖 Cookie、LocalStorage 和 IndexedDB，暂不透传 WebAuthn passkey 顶层凭据。

### 19 组 CLI 命令（声明于 [contracts/cli.json](contracts/cli.json)）
- 诊断与 Hooks：`doctor`、`init`、`validate`、`sanitize-check`、`hook`、`install-hooks`
- 交互探索与探站：`explore`（`open` / `snapshot` / `act` / `som` / `export` / `status` / `list` / `close`）、`map`（`discover` / `register` / `list`）
- 登录态与 PRD 索引：`auth`（`login` / `import` / `list` / `delete`）、`prd`（`import` / `list` / `read` / `search`）
- 契约、审批与导出：`spec`（`seal` / `verify-seal` / `list` / `export`）、`plan`（`create` / `approve` / `show`）
- 执行与视觉标注：`som`（`capture`）、`run`（`exec` / `reconcile` / `show`）
- 修复、知识库与交付：`repair`（`propose` / `verify` / `approve` / `promote` / `list`）、`pitfall`（`add` / `query` / `retire`）、`select`、`report`（`generate`）、`eval`（`run`）

退出码：`0` 成功 · `2` 参数错误 · `10` 契约校验失败 · `11` 策略/篡改/授权阻断 · `12` 执行/关联/清理失败 · `13` 缺少可选能力 · `14` 脱敏违规。

### 测试与构建验证

```bash
npm run typecheck
npm run build
npm run test:unit
npm run test:e2e
node --no-warnings dist/src/cli.js sanitize-check .
npm pack --dry-run
```

</details>

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。欢迎提 Issue 或 PR，开发环境与脱敏要求请见 [CONTRIBUTING.md](CONTRIBUTING.md)。
