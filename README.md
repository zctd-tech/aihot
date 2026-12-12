# 观澜（zctd-tech/aihot）

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-176b75?style=flat-square" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A524.22.1-176b75?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 24.22.1">
  <img src="https://img.shields.io/badge/PostgreSQL-17-176b75?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL 17">
  <img src="https://img.shields.io/badge/Python-%E2%89%A53.11-176b75?style=flat-square&logo=python&logoColor=white" alt="Python >= 3.11">
  <img src="https://img.shields.io/badge/Docker-Compose-176b75?style=flat-square&logo=docker&logoColor=white" alt="Docker Compose">
</p>

**观澜**是一个聚合 **A 股投研情报与量化验证**、**AI 行业观察** 与 **独立开发者观察** 的多模块情报站点与自动化研究平台，基于开源热点引擎 [AIHOT](https://github.com/KKKKhazix/AIHOT) 构建并持续扩展。

---

## 核心能力与模块

当前站点通过 [`site/modules/`](site/modules/index.ts) 装配了 `stock` 与 `indie` 两个业务模块，并与核心 AI 热点引擎协同运行：

### 1. A 股情报与量化闭环（[`modules/stock`](modules/stock/)）

A 股情报按阅读任务分成五个入口，同组页面在正文上方切换。手机从右上角的栏目名进入，股市复盘也可以从底栏直达。

| 主入口 | 可查看的内容 |
|---|---|
| 投资洞察 | 优先研究、时段研报、最新市场行情和使用指南 |
| 新闻追踪 | 事件追踪、实时电报、新闻联播、政策风向 |
| 市场分析 | 资金追踪、投资板块、核心估值 |
| 股市复盘 | 日报、周报、月报和往期归档 |
| 策略验证 | 量化回测、开放验证、投资心得 |

[栏目配置](modules/stock/web/navigation.ts)供电脑侧栏、平板切换栏和手机菜单共用。原有页面地址和查询参数均可直接打开。

| 页面路由 | 功能说明 |
|---|---|
| `/`、`/stock` | **投资洞察**。按日期和时段查看优先研究、待验证名单和研报摘要。各板块默认展开，可直接筛选研报提及的个股、查看最新行情和联播板块排行 |
| `/stock/guide` | **A 股情报使用指南**。从投资洞察标题旁进入，学习筛选研报、核对原文和查看播后资金表现 |
| `/stock/daily`、`/stock/weekly`、`/stock/monthly` | **股市复盘**：日报 / 周报 / 月报，含跨日关联、股市风向、联播偏离度与短中长三周期策略 |
| `/stock/events` | **事件追踪**。从联播和公司电报核对影响评分、关联板块与个股、首日资金和 1、3、5 个交易日的相对表现 |
| `/stock/policy` | **政策风向**。按联播日期查看产业热度、资金背离、低估观察池及政策进展，检索近一年央视标题 |
| `/stock/funds` | **资金追踪**。查看市场体检、联播验证（`?view=news`）和历史回测（`?view=study`） |
| `/stock/valuation` | **核心估值**。查看全球指数分位、原图核验、4% 分批试算和联播证据（`?view=broadcast`） |
| `/stock/quant` | **量化回测**：Python 量化侧车（[`modules/stock/quant`](modules/stock/quant/)，`aihot-quant` CLI）驱动的数据湖、情绪校准、LightGBM + Ranking-LSTM 集成排序与 T+1 回测控制台 |
| `/stock/trading` | **开放验证**。模拟计划冻结[联播资金证据](docs/stock-funds.md#开放验证)，保留决策模型二元门禁（`stockJevGate`）、`L1–L4` 四层风控及模拟盘撮合与公司行动记录 |
| `/stock/journal` | **投资心得**：每日投资复盘、决策档案归档、盈亏归因与提炼规则（Review Insights） |
| `/stock/telegraph` | **实时电报**：财联社电报分钟级轮询与 AI 预解读 / 按需流式解析 |
| `/stock/sectors` | **投资板块**：同花顺标准板块同步、实体映射与提及热度追踪 |
| `/stock/xwlb` | **新闻联播**：晚间联播采集、逐条板块映射、政策洞察与市场偏离度评估 |

### 2. AI 行业观察（核心引擎）

「行业观察」下的「AI 资讯」可切换精选、全部动态、热点榜和主题。「AI 刊物」集中提供日、周、月报。手机和平板在 AI 资讯页点「刊物」进入。提示词与门槛位于 [`industry/`](industry/)。

| 页面路由 | 功能说明 |
|---|---|
| `/featured` | **AI 精选**：预筛 + 双次独立打分 + 跨源去重后的高信噪比资讯 |
| `/all` | **全部收录**：按分类、时间、关键词筛选与全文检索 |
| `/hot`、`/story/:publicId` | **事件热点**：跨信源聚簇成事件，按 48h 独立来源与 24h 衰减计算热度，保留完整时间线 |
| `/daily`、`/weekly`、`/monthly` | **行业刊物**：每日 `08:00` 日报、每周一 `10:00` 周报、每月 1 日 `10:30` 月报 |
| `/topics` | **主题聚合**：围绕公司与模型、技术方向、内容形态聚合的专题页 |

### 3. 独立开发者观察（[`modules/indie`](modules/indie/)）

| 页面路由 | 功能说明 |
|---|---|
| `/indie`、`/indie?mode=all` | **精选观察和全部动态**：覆盖需求机会、产品发布、设计体验、开发运维、上线渠道、增长运营 6 大分类 |
| `/indie/hot` | **热门创造**：热门产品与创造动态追踪 |
| `/indie/daily` | **独立开发日报**：定时同步与归档的独立开发者日报 |

从「行业观察」进入「独立开发」，精选和全部动态共用分类、搜索和分数筛选。热门创造和日报在同一行切换。

### 4. 对外开放出口与管理后台

- **开放接口**：RSS 订阅、公开 REST API（`/openapi-v1.json`）、MCP 服务、Agent Markdown 与 `llms.txt`（入口指南见 `/agent`）。
- **管理后台（`/admin`）**：信源管理与试抓、内容人工更正、SelectBench 精选评测、各步骤模型路由与降级配置、付费请求预算熔断、运行状态与审计日志。

---

## 系统架构

系统采用多进程 + 模块化 monorepo 架构，技术栈为 **Node.js 24 · TypeScript · React Router (SSR) · Fastify · PostgreSQL 17 · pg-boss · Tailwind CSS · Python ≥ 3.11**：

```text
.
├── apps/
│   ├── api/                 # Fastify HTTP 服务（对外 API、后台接口、模块路由、MCP/RSS）
│   ├── worker/              # pg-boss 后台任务调度与异步队列（采集、模型调用、定时成刊、量化管道）
│   └── web/                 # React Router SSR 前端（仅通过 HTTP 读取 apps/api）
├── packages/
│   ├── contracts/           # 共享类型、站点与模块契约
│   └── backend/             # 数据库连接、发布读取层（publication/）、模型调度与回执预算控制
├── modules/
│   ├── stock/               # A 股情报模块（API / 后端服务 / 迁移 / 网页 / Python 量化侧车）
│   └── indie/               # 独立开发者观察模块（API / 后端同步 / 迁移 / 网页）
├── site/                    # 本站身份与装配（site.ts、models.ts、brand/、modules/、pages/、public/）
├── industry/                # AI 核心引擎的分类体系、主题、示范信源、阈值与提示词
├── database/migrations/     # 核心引擎数据库迁移（按文件名顺序执行）
├── scripts/                 # 环境初始化、迁移、采集、评测与冒烟脚本
├── tests/                   # 引擎与模块集成 / 独立测试
└── docs/                    # 架构、定制、评测与部署文档
```

---

## 多模型路由

模型预设与能力映射定义在 [`site/models.ts`](site/models.ts)，支持按步骤在环境变量或后台“模型与评测”页动态调整，并支持主备降级链：

- **通用与长文研判链路**：默认主模型 `kimi-3`（支持 `kimi-3.1-pro`、`gemini-4-neon`、`glm-5.3-flash`、`qwen3.7-flash` / `qwen3.8-flash` / `qwen4-max`、`mimo-v2.6-flash` 等），默认降级链指向 `deepseek-flash`。
- **二元门禁裁决（`stockJevGate`）**：独立路由至阿里云百炼 `decision-model`（仅输出是/否裁决，不参与长文生成）。
- **成本与安全边界**：所有外部模型与付费接口均经 [`packages/backend/src/providers/receipts.ts`](packages/backend/src/providers/receipts.ts) 记录回执并受预算熔断保护。

---

## 快速开始

### 方式一：Docker Compose 一键启动（推荐）

需要已安装 [Docker](https://docs.docker.com/get-started/get-docker/) 与 [Node.js](https://nodejs.org/)（版本要求见[本机部署](docs/deploy.md#不用-docker)）。以下命令用 `init-env.ts` 生成 `.env`。

```bash
git clone git@github.com:zctd-tech/aihot.git
cd aihot
node scripts/init-env.ts --llm-key <你的模型 API Key>
docker compose up -d --build
```

启动后访问：
- 前台首页：<http://localhost:3000>
- 管理后台：<http://localhost:3000/admin>（管理员密码见 `.env` 中的 `ADMIN_PASSWORD`）
- Agent 接入页：<http://localhost:3000/agent>

> [!NOTE]
> 如需开启自动采集与模型调度，请确认 `.env` 中 `COLLECT_ENABLED=true` 与 `MODEL_CALLS_ENABLED=true`；按需配置 `KIMI_*`、`DEEPSEEK_*`、`DASHSCOPE_*`、`ZHIPU_*` 等模型密钥，以及 A 股量化侧车相关变量（见 [`.env.example`](.env.example)）。

### 方式二：本机开发运行

1. **安装 Node 依赖与初始化数据库**（[环境要求](docs/deploy.md#不用-docker)）
   ```bash
   npm ci
   cp .env.example .env   # 填入 DATABASE_URL、ADMIN_PASSWORD 与模型密钥
   npm run db:migrate
   node --env-file-if-exists=.env scripts/seed.ts
   ```

2. **（可选）安装 A 股 Python 量化侧车**（需 Python ≥ 3.11）：
   ```bash
   python3 -m venv ~/.local/share/aihot-stock-quant-venv
   ~/.local/share/aihot-stock-quant-venv/bin/pip install -e ./modules/stock/quant
   ```
   在 `.env` 中设置 `STOCK_QUANT_PYTHON=~/.local/share/aihot-stock-quant-venv/bin/python` 与 `STOCK_EXECUTION_MODE=paper`（默认模拟盘，仅在显式配置本地凭据后才应使用实盘模式）。

3. **分别启动 API、Worker 与 Web**：
   ```bash
   npm run dev:api
   npm run dev:worker
   npm run dev:web
   ```

---

## 开发与验证

开发调试建议保持 `.env` 中的安全阀（`COLLECT_ENABLED`、`MODEL_CALLS_ENABLED`、各类群推送与收录推送开关）为关闭状态，避免意外触发外部请求。

常用检查命令：

```bash
# 1. 全仓 TypeScript 类型检查
npm run typecheck

# 2. 后端与模块集成测试（数据库名必须以 _test 或 _ci 结尾，会自动建库并执行迁移）
DATABASE_URL=postgres://127.0.0.1:5432/aihot_test npm test

# 3. 无数据库依赖的单元测试
npm run test:standalone

# 4. Web 生产构建与前端测试
npm run build -w @aihot/web && npm run test:web

# 5. Python 量化核心测试（需已安装量化虚拟环境）
~/.local/share/aihot-stock-quant-venv/bin/python -m pytest modules/stock/quant/tests

# 6. 站点启动后的端到端冒烟检查
node scripts/smoke.ts --base http://localhost:3000
```

---

## 文档索引

| 文档 | 说明 |
|---|---|
| [`AGENTS.md`](AGENTS.md) | 仓库协作规范、运行检查要求与变更红线 |
| [投资洞察选股](docs/stock-insights.md) | 名单筛选与排序、时段研报、接口字段和历史回放 |
| [事件追踪](docs/stock-events.md) | 影响分、新闻与公司映射、首日净额和后续表现验证 |
| [政策风向](docs/stock-policy.md) | 联播正文与央视标题的覆盖范围、资金背离判定、目录查询与导入 |
| [资金追踪](docs/stock-funds.md) | 播后首日验证、历史回测、模拟计划的证据与后续表现 |
| [核心估值](docs/stock-valuation.md) | 指数来源、原图比对与离线复算、联播映射及成分权重 |
| [`docs/architecture.md`](docs/architecture.md) | 多进程架构、目录职责、模块机制、数据库迁移与对外出口约定 |
| [`docs/customize.md`](docs/customize.md) | 站点文案、分类、信源、提示词与品牌定制指南 |
| [`docs/selection.md`](docs/selection.md) | 精选评分流程、门槛校准与成刊规则 |
| [`docs/sources.md`](docs/sources.md) | 六种信源接入、分级抓取、归档与外部推送接口 |
| [`docs/grouping.md`](docs/grouping.md) | 事件归组与关系评测方法 |
| [`docs/story-digest-evaluation.md`](docs/story-digest-evaluation.md) | 事件综述提示词对比评测 |
| [`docs/deploy.md`](docs/deploy.md) | Docker、域名与 HTTPS、非容器化部署、升级与备份说明 |

---

## 致谢与许可

- 本项目核心引擎基于 [KKKKhazix/AIHOT](https://github.com/KKKKhazix/AIHOT) 开源框架构建。
- 代码采用 [MIT 许可证](LICENSE)；字体相关许可说明见 [NOTICE](NOTICE)；原始 AIHOT 品牌名称与 Logo 不在 MIT 授权范围内。
