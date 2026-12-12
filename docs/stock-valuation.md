# 核心估值

[核心估值](https://aihot.yofoon.com/stock/valuation) 的入口为 `/stock/valuation`。原图核验、方法试算、联播观察分别使用 `?view=compare`、`?view=method`、`?view=broadcast`。`GET /api/stock/valuation` 直接返回指数清单和估值快照。试算只在当前页面运行，不读取或提交账户、交易记录和预算。

## 2026-11-11 原图核验

[网页核验](https://aihot.yofoon.com/stock/valuation?view=compare)分别展示原图分档、同日主指标和中证日线样本。[80 项严格复算](#80-项严格复算)单独读取日线文件，结果不写入网页。联播观察沿用本页的估值分档，不要求与原图完全吻合。

基准为研究员雷牛牛当日的《指数估值观察表》。`modules/stock/backend/valuation-universe.json` 记录主指标、图示数值、图示估值分位、基金参照、外部核验值与来源。图示数字不参与当期估值计算，基金代码保留前导零，近似品种加星号。

- 图中 80 个分位归档后依次为 31、14、26、9。中证全指的 70.6% 是单个指数的 PE 分位。9 个股息率指标经反向处理，与图中右侧仅显示整数的原分位相容。
- 有 40 个主指标可取得[理杏仁](https://www.lixinger.com/)总市值加权的公开历史值。按两位小数比较，11 日有 21 个一致，10 日有 4 个一致。逐项网址在 `lx.url`。网站默认分位没有用于核验十年分位。
- 11 只可取得中证指数日线 PE 的样本使用统一的 `index-perf` 历史序列，7 只同档。9 只覆盖十年，另 2 只从首个有效观测开始。沪深 300、中证 A500、红利质量、300 价值的档位不同。每行保存起点、有效数、严格小于和等于当日值的数量，页面从这些计数重新计算。核验固定选用中证指数来源，和最新视图的多源覆盖分开。
- 11 月 10 日中国、美国十年期收益率分别为 1.5965%、4.98%，相减为 −3.3835 个百分点。跨市场只比较同日值。可查[中债](https://yield.chinabond.com.cn/cbweb-pbc-web/pbc/historyQuery?endDate=2026-11-25&gjqx=0&locale=cn_ZH&qxId=ycqx&startDate=2026-11-04)及[美国财政部](https://home.treasury.gov/resource-center/data-chart-center/interest-rates/TextView?field_tdr_date_value_month=202611&type=daily_treasury_yield_curve)。
- 这些比较检验的是不同问题，样本有重叠。无法断言作者采用了某家数据商、加权方式、并列名次处理或特定盈利剔除方法。

从仓库根目录执行 `node modules/stock/scripts/check-valuation.ts` 可在线检查中证历史源与已保存的 11 只样本是否一致，命令成功只说明样本可重现。若数据商回溯修订，脚本会报告不一致，不自动改写基准。该命令访问外部公开数据，不在自动化测试里执行。

## 当期数据

Worker 在北京时间 07:20 和 21:20 按 `COLLECT_ENABLED` 采集开关运行 `stock.valuation`，错过的调度补跑一次。快照写入[共享数据目录](deploy.md#股票模块快照)，API 只读。初次部署若需要提前采集，在配置好数据目录的后端环境执行下列命令。

```sh
node --env-file-if-exists=.env --input-type=module -e 'import { refreshValuations } from "./modules/stock/backend/valuation-service.ts"; if (process.env.COLLECT_ENABLED === "true") console.log(await refreshValuations())'
```

| 来源 | 主指标与周期 | 用途 |
| --- | --- | --- |
| [百分位](https://baifenwei.com/indices/) | PE、PB、PS，按来源公布的近十年内日频分位 | 21 只，代码和详情页同时匹配，个别指数可用历史较短 |
| [中证指数](https://www.csindex.com.cn/) | 日线数据的 `peg` 字段，最多十年 | 6 只，按交易日去重后本地排名。中证 A500 及红利质量标注实际起点 |
| [平安证券](https://m.stock.pingan.com/omm/phonex/indexZone/light.html) | PE、PB、股息率，最长五年的周度序列 | 40 只，以观测日期为准，周末更新时间不作为交易日 |
| [WorldPEratio](https://worldperatio.com/major-stock-index-pe-ratios/) | QQQ、SPY、DIA 的月度 PE 估算 | 3 只美股指数的单独参考，默认不计入指数分布 |
| [东方财富](https://data.eastmoney.com/cjsj/zmgzsyl.html) | 中美十年期国债收益率 | 取两地都有有效值的最近同一天 |

本地重算以最后有效观察日为终点，取前十年开区间至当日闭区间。有日期但末值无效则该次无结果。剔除非正数，少于 52 个样本不出分位。分位为（严格小于数 + 0.5 × 相等数）/ 有效数，股息率取补数。20% 归低估，50% 归合理偏高，80% 归高估。日频、周频、月频可分别筛选，不将分位解读为收益率或概率。

缺数的 10 只保留原图记录，不用其他指数替代。抓取失败时保留最近成功值及日期，`missed` 记录未成功更新的代码。中证请求按顺序发出，拒绝访问时停止该批，周末复用已取得的周五收盘数据。首个快照前页面仍提供原图核验。

## 4% 分批试算

参考用户提供的[估值方法](https://mp.weixin.qq.com/s/D2ip6hLNuRFpe1H2zNzQqg)和[定投方法](https://mp.weixin.qq.com/s/8Dhofw5taUPL_teHoYJ8-w)链接。微信正文未核实，规则依据原图、[作者的公开说明](https://xueqiu.com/1852468973/247807297)及[独立开源实现](https://github.com/Koko-ry/fund-monitor)整理。仅模拟上一笔实际成交价 × 0.96 的分批价格，默认十份含首笔。试算没有回测收益、买卖信号推送或下单功能。

## 80 项严格复算

用同一套日线规则审计原图时，在仓库根目录运行下列命令。脚本只读外部历史文件，复用线上 `summarize` 和 `band`，不发网络请求，也不更新公开快照。报告中的 `sha256` 标识本次输入。单独保存同一批次的来源、下载时间、数据商字段定义及交易日历，便于复核。

```sh
node modules/stock/scripts/audit-valuation.ts history.csv > audit.json
```

输入为 UTF-8 长表，支持 BOM、制表符或逗号分隔，单元格内不使用分隔符或换行。第一行固定为 `code,metric,date,value,source,coverage`。指数代码保留前导零并使用清单中的标识，主指标填 PE、PB、PS 或 DY。日期写成 YYYY-MM-DD。每个有效交易日一行，保留原始精度，股息率 4.52% 填 4.52。不要把图中当日值拼到其他来源的历史末尾。

- `source` 是可追溯的来源标识。同一指数若要比较多个来源，分开运行。不同指标、同日冲突值和来源混用均中止核验。
- `coverage` 由准备历史数据的人按日期与指数身份核实后填写。`complete` 表示覆盖核验窗口或自发布日起的可用完整序列。`partial` 表示日期有缺口、来源截断或起点未证实。`candidate` 表示指数身份待核对。脚本不对来源声明作独立认证，不能以声明替代原始材料。
- 自算区间为 2016-11-11 之后至 2026-11-11 当天，按日去重。无核验日观测、末值无效或有效样本不足 52 个都不使用先前值代替。分档先于展示取整，主指标比到两位小数，分位比到一位小数。原图仅作为核对目标。
- `computed`、`sameValue`、`sameRank`、`sameBand` 统计可计算样本（含候选和不完整序列）。`matched` 表示三项显示均一致。`passed` 还要求覆盖标记为 `complete`。清单总数和通过数均为 80 才以状态 0 退出，未通过时仍输出全部明细，退出状态为 1。

2026-12-12 复核 2026-11-11 原图时，80 项中有 54 项可计算，52 项同档，21 项主指标相同，3 项严格通过。各项统计有重叠。该批次输入的 SHA-256 为 `ecfbf6174f5947d0872c1305787a094b2709a12fcbeafb493f6243d8b42b7a6d`。

## 新闻联播联动

[联播观察](https://aihot.yofoon.com/stock/valuation?view=broadcast)的行业模式覆盖 26 只指数。网页切换到 `scope=theme` 后只显示旅游概念（`930633`）、文化传媒（`399971`）、风电相关（`399808`）三组。用[风电片段](https://aihot.yofoon.com/stock/valuation?view=broadcast&scope=theme&index=399808&date=2026-12-11&seq=11)可定位到具体报道，并从联播原文反查指数。没有映射不等于零报道。

回看日期只切换报道，页面列出的最新估值仍有自己的数据日。下方样本比较使用各期锁定的历史 PB。新闻不改变估值档位和 4% 试算价格。若要按截止日筛选低估指数或查全年标题，见[政策风向](stock-policy.md)。

- `GET /api/stock/valuation/broadcast` 返回 `{ data }`。网页的 `index` 对应接口的 `code`，用于选择样本比较的指数。`scope=theme` 只切换三个试点的标签口径，接口的 `data.codes` 仍含 26 只指数，其余 23 只保持行业口径。按主题统计时只取以上三个代码。`date` 选择已发布的播出日，无对应分析时 `data` 为 `null`。`summary=1` 只返回近期和前期的期数及各指数计数。完整响应仅在最新一期、所选为试点指数时附带 `study`。网页只读，不发起分析。
- 联播分析完成后更新片段。采集开启时，`stock.valuation-broadcast` 每日北京时间 07:28、21:28、22:28 更新行情、PB 和成分权重，再发布观察记录，错过的调度补跑一次。保留一年内的已分析节目。定时抓取失败时保留上期缓存，日期见页面。备份要求见[股票模块快照](deploy.md#股票模块快照)。
- 成分权重采用中证指数官网月末 XLS。采集机使用 Python 3，更新权重时调用数据目录下的 `stock-weights-venv/bin/python3`，该环境需安装 `xlrd==2.0.2`。它独立于量化侧车。默认 Docker 镜像没有配置该环境，缺失时仍可按题材观察。读取前检查指数代码、数据日期、成分唯一性及权重合计。以公司简称和企业语境为线索，快讯只用原文可匹配的对应摘录。仅行业相关不推算权重。
- `modules/stock/broadcast.ts` 定义两种映射。按每只指数的播出日加片段序号去重，逐字匹配的摘录可经规则识别为数据或进展。计划和摘要不计为新进展。风险词与板块方向单独记录。同文 7 天去重不能识别所有改写。
- 样本按两种映射分别冻结。只接纳当晚自动分析，记录首次有效时间、播出日前可用的最近日频 PB、权重日期及片段序号。若 PB 数据日与播出日相差超过 12 天则跳过。历史 PB 来自 baijiu-agent 历史接口，最长十年，至少 52 个有效观测，分位规则与估值模块一致。历史回放不补用事后取得的权重。真实记录和回放不混合配对。
- 从分析可用后的下一可用开盘起，使用中证指数网的开盘、收盘行情观察 5、20、60 个交易日，以中证全指为基准。[资金追踪的历史回测](stock-funds.md#历史回测)使用不同起算日和沪深 300 基准。同一开盘合并一次，事件优先。配对选择同档无报道且最近的另一开盘，不重复用对照。回撤从开盘和随后每日收盘构成的序列取值。样本可重叠，暂不做统计显著性推断。该功能不产生交易指令、推送或额外模型调用。
