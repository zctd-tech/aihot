import { useState, type ReactNode } from "react";
import { Link, useLoaderData, useNavigate, useSearchParams } from "react-router";
import { cachedPage, loadOr404 } from "@aihot/web/lib/api.server";
import { beijingDate, beijingTime } from "@aihot/contracts/time";
import { pageMeta } from "@aihot/web/lib/seo";
import type { Screen } from "@aihot/web/components/shell/screens";
import type { FundsPage, Funds } from "../funds";
import { FundsStudy } from "./funds-study";
import css from "./funds.css?url";

export const handle: Screen = { tab: "stock", name: "资金追踪" };
export const links = () => [{ rel: "stylesheet", href: css }];
export { pageHeaders as headers } from "@aihot/web/lib/api.server";
export async function loader({ request }: { request: Request }) {
  const params = new URL(request.url).searchParams;
  const news = params.get("news");
  const q = news && /^\d{4}-\d{2}-\d{2}$/.test(news) && Number.isFinite(Date.parse(news))
    && new Date(news).toISOString().slice(0,10) === news ? "?news=" + news : !params.has("news") && params.get("view") === "study" ? "?study=1" : "";
  return cachedPage(60, await loadOr404<FundsPage>("/api/stock/funds" + q, { signal: request.signal }));
}
export function meta() {
  return pageMeta({ title: "资金追踪 · 市场体检与联播验证", path: "/stock/funds",
    description: "按环境、结构和波动查看交易日资金数据，对照新闻联播播出后的板块涨跌与资金表现。" });
}

const num = (n: number, d = 2) => n.toLocaleString("zh-CN", { minimumFractionDigits: d, maximumFractionDigits: d });
const sign = (n: number, d = 2) => (n > 0 ? "+" : "") + num(n, d);
const tone = (n: number) => n > 0 ? "up" : n < 0 ? "down" : "";
const stamp = (iso: string) => beijingDate(iso) + " " + beijingTime(iso);
const cffex = "http://www.cffex.com.cn/rtj/";
const exchange = "https://finance.sina.com.cn/stock/";
const moneySite = "https://www.chinamoney.com.cn/chinese/index.html";
const newsUrl = (date?: string) => "/stock/funds?" + (date ? "news=" + date : "view=news") + "#broadcast";

function Metric({ title, value, hint, date, url, source, children }: {
  title: string; value?: ReactNode; hint: string; date?: string; url?: string; source: string; children: ReactNode;
}) {
  return <details className="ft-line">
    <summary><span>{title}</span><strong>{value ?? "待补数据"}</strong><span>{hint}</span><time>{date ?? "—"}</time></summary>
    <div className="ft-method">{children}
      {url && <a href={url} target="_blank" rel="noreferrer">{source} ↗</a>}
    </div>
  </details>;
}
function Section({ index, title, horizon, question, children }: {
  index: string; title: string; horizon: string; question: string; children: ReactNode;
}) {
  return <section className="ft-section" id={"layer-" + index}>
    <div className="ft-section-title"><h2><i>{index}</i>{title}</h2><small>{horizon}</small><span>{question}</span></div>
    <div className="ft-surface">{children}</div>
  </section>;
}

function Overview({ funds }: { funds: Funds }) {
  const day = funds.sessions.at(-1)!;
  const change = 100 * (day.close / funds.sessions.at(-2)!.close - 1);
  const m = funds.history.at(-1);
  const current = m?.date === day.date ? m : null;
  const recent = funds.derivatives.filter(d => funds.sessions.some(s => s.date === d.date));
  const last = recent.at(-1);
  const max = Math.max(1, ...recent.map(d => d.pcr ?? 0));
  return <section className="ft-surface ft-overview">
    <div className="ft-lead">
      <div className="ft-between"><h2>全市场资金分布</h2><small>{day.date} 收盘</small></div>
      {current ? <>
        <p className="ft-stat">{num(current.breadth, 1)}<em>%</em><span>股票上涨</span></p>
        {[["上涨家数占比", current.breadth], ["上涨股成交额占比", current.share]].map(([label, val]) =>
          <div className="ft-bar" key={label}><span>{label}</span>
            <span aria-hidden="true"><i style={{width: val + "%"}} /></span><b>{num(Number(val), 1)}%</b>
          </div>)}
        <p>两者相差 {num(Math.abs(current.gap), 1)} 个百分点。
          {current.gap < 0 ? "上涨股的平均成交额低于全市场均值。" : current.gap > 0 ? "上涨股的平均成交额高于全市场均值。" : "成交分布与家数占比持平。"}</p>
      </> : <p>当日全市场行情尚未齐备。下方各项保留最近有效日期。</p>}
    </div>
    <div className="ft-context">
      <div className="ft-between"><span>沪深 300</span><b>{num(day.close)} <strong data-move={tone(change)}>{sign(change)}%</strong></b></div>
      <div className="ft-between"><span>认沽 / 认购成交量比</span><b>{last?.date === day.date && last.pcr != null ? num(last.pcr, 3) : "—"}</b></div>
      <div className="ft-chart" aria-label="最近五个交易日沪深300期权 PCR">
        {funds.sessions.slice(-5).map(s => {
          const v = recent.find(d => d.date === s.date)?.pcr;
          return <div key={s.date}><b>{v == null ? "—" : num(v, 2)}</b>
            <i style={{height: (v == null ? 0 : v / max * 50) + "px"}} /><small>{s.date.slice(5)}</small></div>;
        })}
      </div>
    </div>
  </section>;
}

function Environment({ page, f }: { page: FundsPage; f: Funds }) {
  const { hs300, yields } = page;
  const { money, operation: op, fx, cd } = f;
  const same = money && op && money.date === op.date;
  const week = same && op.week != null;
  const delta = week ? (money.dr007 - op.week!) * 100 : same && op.overnight != null ? (money.dr001 - op.overnight) * 100 : null;
  return <Section index="01" title="环境" horizon="长期" question="股票相对贵不贵，资金成本如何？">
    <Metric title="沪深 300 估值" value={hs300 && num(hs300.rank, 1) + "% 分位"} date={hs300?.date}
      hint={hs300 ? "市盈率 " + num(hs300.value) + " 倍 · 近十年" : "等待估值更新"} url="/stock/valuation" source="核心估值">
      分位表示本次市盈率在历史观察中的位置，越高代表相对越贵。盈利变化会改变估值，分位不能预测见顶日期。
    </Metric>
    <Metric title="中国十年期国债" value={yields && num(yields.cn, 4) + "%"} date={yields?.date}
      hint="用于计算同日股债利差" url="https://data.eastmoney.com/cjsj/zmgzsyl.html" source="东方财富">
      采用中美同日都有报价的最近一天。债券收益率上升时，其他条件不变，持有股票所需的回报也会提高。
    </Metric>
    <Metric title="银行间回购 DR007" value={money && num(money.dr007, 4) + "%"} date={money?.date}
      hint={money ? "隔夜 DR001 为 " + num(money.dr001, 4) + "%" : "存款类机构 7 天回购"} url={moneySite} source="中国货币网">
      以利率债作质押的七天回购加权利率。跨季和节假日会造成短期波动，单日上行未必持续。
    </Metric>
    <Metric title="央行逆回购对照" value={delta == null ? "无同日对照" : sign(delta, 2) + " bp"} date={op?.date}
      hint={delta == null ? "缺同日、同期限操作" : (week ? "7 天" : "仅隔夜") + " · 市场利率" + (delta > 0 ? "高于" : delta < 0 ? "低于" : "等于") + "操作利率"}
      url={op?.url} source="人民银行公告">
      以市场利率减同期限逆回购利率。1 bp 等于 0.01 个百分点。正差表示相对偏紧，负差表示相对偏松。
      {op && <p>{op.overnight != null && "隔夜操作利率 " + num(op.overnight) + "%。"}{op.week != null ? "7 天操作利率 " + num(op.week) + "%。" : "这份公告没有 7 天操作，隔夜结果仅反映隔夜资金。"}</p>}
    </Metric>
    <Metric title="一年期同业存单" value={cd && num(cd.value, 4) + "%"} date={cd?.date}
      hint="AAA 商业银行负债成本参照" url="https://www.amac.org.cn/sjtj/fwjgxxjcp/zzjrgzzx/" source="中债曲线">
      取中债商业银行同业存单收益率曲线（AAA）的一年期到期收益率。银行信用和期限溢价都会影响读数。
    </Metric>
    <Metric title="中美十年期利差" value={yields && sign(yields.cn - yields.us) + " 个百分点"} date={yields?.date}
      hint={yields ? "中国减美国 · 美债 " + num(yields.us) + "%" : "等待共同观察日"} url="/stock/valuation" source="利率数据">
      观察内外利率差异。汇率也会受贸易、预期等因素影响，历史关系可能改变。
    </Metric>
    <Metric title="离岸人民币" value={fx && num(fx.last, 4)} date={fx?.date} hint="USD/CNH · 数值上升代表人民币走弱"
      url="https://finance.sina.com.cn/money/forex/" source="新浪外汇">
      一美元兑换的离岸人民币数量，报价日可能与 A 股不同。香港离岸人民币拆息仅提供
      <a href="https://www.tma.org.hk/en_market_info.aspx" target="_blank" rel="noreferrer">财资市场公会查询 ↗</a>，未纳入自动计算。
    </Metric>
  </Section>;
}

function Structure({ page, f }: { page: FundsPage; f: Funds }) {
  const m = f.history.at(-1);
  const d = f.derivatives.at(-1);
  const { gdp, holders: h, etf, hsi } = f;
  return <Section index="02" title="结构" horizon="中期" question="估值、持仓和资金动向是否一致？">
    <Metric title="总市值 / GDP" value={m && gdp && num(100 * m.cap / gdp.value, 1) + "%"} date={m?.date}
      hint={m && gdp ? num(m.cap / 10000) + " 万亿 ÷ " + gdp.year + " 年名义 GDP" : "等待完整样本"}
      url="https://data.eastmoney.com/cjsj/gdp.html" source="GDP 序列">
      新浪沪深京 A 股总市值合计除以最近公布的完整年度国内生产总值{gdp && "（" + num(gdp.value / 10000) + " 万亿元）"}。上市率与跨境业务会影响长期可比性。
    </Metric>
    <Metric title="等权市盈率" value={m && num(m.equalPe) + " 倍"} date={m?.date}
      hint={page.rank == null ? "本地积累 " + page.count + " / 52 日后计算分位" : num(page.rank, 1) + "% 分位 · " + page.count + " 日"}
      url={exchange} source="新浪行情">
      取所有市盈率为正且有市值的股票的算术平均。极高市盈率会拉高均值。自 {page.start ?? "首次采集"} 起只用同口径收盘样本，每天一条，最近 2,500 条内按低于当日值的数量加一半同值数量排名。
    </Metric>
    <Metric title="股债利差" value={page.premium == null ? "无同日对照" : sign(page.premium) + " 个百分点"} date={m?.date}
      hint={m ? "盈利股整体市盈率 " + num(m.weightedPe) + " 倍 · " + m.peCount + " 只" : "盈利收益率减中国十年期国债"} url={exchange} source="新浪行情">
      对正市盈率样本，整体市盈率＝总市值之和 ÷ 按各股市值和市盈率反推的盈利之和。取倒数换算成百分比，再减同日中国十年期国债收益率。剔除亏损企业会影响结果，利差可长期处于极值。
    </Metric>
    <Metric title="汇金与中证金" value={h && h.rows.reduce((s, r) => s + r.stocks, 0) + " 条持仓"} date={h?.date}
      hint={h ? "前十大流通股东 · 与 " + h.prevDate + " 对比" : "等待两季披露"} url="https://data.eastmoney.com/gdfx/holdingdetail.html" source="股东明细">
      仅统计披露名单，可能重仓同一股票。增减按两期均在榜的持股数量比较。退出榜单不代表清仓，股本变化也会影响股数。
      {h && <><p>本期样本最后公告日为 {h.disclosed}。市值单位为亿元。</p>
        {h.rows.map(r => <p key={r.name}>{r.name} · {r.stocks} 只 · {num(r.value)} 亿 · 连续在榜 {r.common} 只，增持 {r.added} 只，减持 {r.reduced} 只</p>)}</>}
    </Metric>
    <Metric title="沪深 300 期货基差" value={d && sign(d.basis) + " 点"} date={d?.date}
      hint={d ? d.symbol + " · 年化 " + sign(d.annual) + "%" : "近月 IF 减现货"} url={cffex} source="中金所日统计">
      {d && <p>期货收盘 {num(d.close)}，现货收盘 {num(d.spot)}，交割日 {d.expiry}，还剩 {d.days} 个自然日。</p>}
      年化基差率＝（期货 − 现货）÷ 现货 × 365 ÷ 剩余天数。到期日换月。分红、套保和临近交割会影响基差，年化值会放大短期差异。
    </Metric>
    <Metric title="19 只宽基 ETF 份额" value={etf && sign(etf.rate, 3) + "%"} date={etf?.date}
      hint={etf ? "较 " + etf.prevDate + " 变化 " + sign(etf.delta) + " 亿份" : "上交所固定样本"} url="https://etf.sse.com.cn/marketdata/" source="上交所">
      视频未披露完整清单和权重。本站选取上交所 19 只宽基 ETF，以前一交易日份额加权计算每日份额变化率。份额变化和成交额含义不同，无法直接推断资金身份或净申购金额。份额折算会影响可比性。
      {etf && <ul className="ft-list">{etf.rows.map(r => <li key={r.code}>{r.code} {r.name}<b>{sign((r.shares / r.prev - 1) * 100)}%</b></li>)}</ul>}
    </Metric>
    <Metric title="恒生指数" value={hsi && sign(hsi.pct) + "%"} date={hsi?.date}
      hint={hsi ? num(hsi.close) + " 点 · 近 5 日 " + sign(hsi.five) + "%" : "港股日线"} url="https://gu.qq.com/hkHSI" source="腾讯行情">
      以港股交易日计算。留意港股和 A 股对外部环境的不同反应，领先关系需要单独验证。
    </Metric>
  </Section>;
}

function Pulse({ f }: { f: Funds }) {
  const m = f.history.at(-1);
  const d = f.derivatives.at(-1);
  const v = f.volume;
  const period = f.derivatives.filter(r => r.pcr != null && f.sessions.slice(-5).some(s => s.date === r.date));
  const avg = period.length === 5 ? period.reduce((s, r) => s + r.pcr!, 0) / 5 : null;
  return <Section index="03" title="波动" horizon="数天至两周" question="上涨有多少股票参与，成交是否配合？">
    {f.sessions.length === 6 && <Metric title="沪深 300 所处阶段" value={sign(100 * (f.sessions[5].close / f.sessions[0].close - 1)) + "%"} date={f.sessions[5].date}
      hint={"近 5 个交易日 · 相对 " + f.sessions[0].date + " 收盘"} url="https://gu.qq.com/sh000300" source="腾讯行情">
      用近五日指数涨跌描述短期背景，属于本站的观察窗口。指数走强时留意广度是否同步改善，走弱时留意成交是否进一步集中在下跌股。仅凭涨跌幅不能判断顶部或底部。
    </Metric>}
    <Metric title="市场广度" value={m && num(m.breadth) + "%"} date={m?.date}
      hint={m ? m.up + " 涨 · " + m.down + " 跌 · " + m.flat + " 平" : "上涨家数占比"} url={exchange} source="新浪行情">
      上涨家数除以有成交的股票数，平盘计入分母。{m && "样本 " + m.listed + " 只，其中 " + (m.listed - m.up - m.down - m.flat) + " 只无成交。"}每只股票只计一次，无法衡量涨幅大小。
    </Metric>
    <Metric title="额价差" value={m && sign(m.gap) + " 个百分点"} date={m?.date}
      hint={m ? "上涨股成交额占 " + num(m.share) + "%" : "涨额占比减广度"} url={exchange} source="新浪行情">
      上涨股成交额占比减上涨家数占比。正值说明上涨股平均成交额较大，少数权重股可能拉高结果。成交额包含买卖双方。
    </Metric>
    <Metric title="阿姆氏 TRIN" value={m && (m.trin == null ? "不适用" : num(m.trin, 3))} date={m?.date}
      hint={m?.trin == null ? "需同时有涨有跌" : m.trin > 1 ? "下跌股平均成交额较高" : m.trin < 1 ? "上涨股平均成交额较高" : "两侧均值相等"}
      url={exchange} source="新浪行情">
      按视频的金额口径计算，涨跌家数比 ÷ 涨跌成交额比。涨跌任一侧无样本时失效。与广度、额价差共用原始数据，只视为一组证据。
    </Metric>
    <Metric title="成交额与量比" value={m && num(m.amount / 1e12, 3) + " 万亿元"} date={m?.date}
      hint={v && v.date === m?.date ? "沪深成交量为前 5 日均量的 " + num(v.ratio) + " 倍" : "等待同日沪深成交量"}
      url="https://gu.qq.com/sh000001" source="腾讯行情">
      成交额为沪深京个股合计。量比单独用上证综指与深证成指的日成交量之和除以前五个交易日均量。放量只说明参与度提高。
    </Metric>
    <Metric title="期权 PCR" value={d?.pcr == null ? undefined : num(d.pcr, 3)} date={d?.date}
      hint={avg == null ? "沪深 300 期权成交量比" : "5 日均值 " + num(avg, 3)} url={cffex} source="中金所日统计">
      {d && <p>认沽 {num(d.puts, 0)} 手 ÷ 认购 {num(d.calls, 0)} 手。</p>}
      覆盖中金所沪深 300 股指期权全部月份和行权价。成交量也包含平仓和组合交易，应结合趋势观察。
    </Metric>
  </Section>;
}

function Broadcast({ page }: { page: FundsPage }) {
  const { news, dates } = page;
  const navigate = useNavigate();
  const [filter, setFilter] = useState("全部");
  if (!news) return <p className="ft-note">暂无已完成分析的联播。</p>;
  const { rows, base, after, date, response, backdrop, context } = news;
  const observed = rows.filter(r => r.one);
  const outcomes = ["全部", "同向", "反向", "分化", "仅观察", "未匹配", "缺收盘", "待开市", "无基准", "缺数据"];
  const hints = [1, 3, 5].map(i => after[i-1]?.date.slice(5) ?? "待收盘");
  return <section id="broadcast">
    <div className="ft-between ft-picker">
      <label>播出日期<select value={date} onChange={e => void navigate(newsUrl(e.target.value), {preventScrollReset: true})}>
        {dates.includes(date) ? null : <option value={date}>{date}</option>}
        {dates.map(d => <option key={d} value={d}>{d}</option>)}
      </select></label>
      <div className="flex flex-wrap gap-3">
        <Link to={"/stock/events?date=" + date}>逐条核对个股资金 →</Link>
        <Link to={"/stock/policy?date=" + date + "#flow"}>政策与资金背离 →</Link>
        <Link to={"/stock/xwlb?date=" + date}>返回当期《新闻联播》 →</Link>
      </div>
    </div>
    <div className="ft-surface ft-news">
      <div>
        <small>播出前最近收盘 · {base?.date ?? "待补"}</small>
        <strong>{base ? "沪深 300　" + num(base.close) : "缺基准"}</strong>
        <p>{backdrop ? "市场广度 " + num(backdrop.breadth,1) + "%　" : "当天未存广度　"}{news.pcr != null && "PCR " + num(news.pcr, 3)}</p>
      </div>
      <div>
        <small>播后首个交易日 · {after[0]?.date ?? "尚无收盘"}</small>
        <strong>{after.length && base ? "沪深 300　" + sign((after[0].close / base.close - 1) * 100) + "%" : "等待行情"}</strong>
        <p>{response ? "广度 " + num(response.breadth, 1) + "%　额价差 " + sign(response.gap, 1) + " 个百分点" : "暂缺播后广度"}</p>
      </div>
      <div>
        <small>有首日可比行情的板块</small>
        <strong>{observed.length} / {rows.length}</strong>
        <p>同向 {rows.filter(r => r.outcome === "同向").length}　反向 {rows.filter(r => r.outcome === "反向").length}　分化 {rows.filter(r => r.outcome === "分化").length}</p>
      </div>
    </div>
    {context && <div className="ft-backdrop">
      <b>{context.date} 资金背景</b>
      <span>环境 · 沪深 300 估值{context.peRank == null ? "待补" : "分位 " + num(context.peRank, 1) + "%"}
        {context.dr007 != null && "　DR007 " + num(context.dr007, 4) + "%"}</span>
      <span>结构 · 股债利差 {context.premium == null ? "待补" : sign(context.premium) + " 个百分点"}
        {context.etfRate != null && "　ETF 份额 " + sign(context.etfRate, 3) + "%"}</span>
      <span>波动 · 额价差 {backdrop ? sign(backdrop.gap) + " 个百分点" : "待补"}
        {backdrop?.trin != null && "　TRIN " + num(backdrop.trin, 3)}</span>
    </div>}
    <details className="ft-note">
      <summary>如何判断同向或反向？</summary>
      <p>取已完成分析的节目，按板块归并条目，匹配到同一行情的别名合并统计一次。方向来自站内解读。只匹配同名或去掉行业、概念等后缀后唯一对应的行情，保留行情原名。资金以板块净额为准，板块间存在重叠，不能相加。</p>
      <p>播出当日行情只作背景。播后第一个交易日若板块跑赢沪深 300 且资金净流入，记为偏强，跑输且净流出记为偏弱。与利好或承压（利空）判断一致为同向，相反为反向，其余列为分化。中性和混合方向只观察。</p>
      <p>每个窗口从播出后的第一个交易日开始，按相同板块日涨跌复合计算，减同期沪深 300 收益。缺一天就留空。历史分析可能有补录和修订，仅用于事后对照，不能说明因果或可交易收益。</p>
    </details>
    {!after.length && base && <p className="ft-wait">这期节目还没有播后的收盘记录。可切换到更早一期，查看实际表现。</p>}
    <div className="ft-filters" aria-label="按首日表现筛选">
      {outcomes.map(o => {
        const count = o === "全部" ? rows.length : rows.filter(r => r.outcome === o).length;
        return count ? <button type="button" key={o} aria-pressed={filter === o} onClick={() => setFilter(o)}>{o} {count}</button> : null;
      })}
    </div>
    {!rows.length ? <p className="ft-note">本期暂无已发布的板块标注。</p> :
      <div className="ft-surface ft-table">
        <div className="ft-event ft-head"><span>板块与新闻</span><span>联播解读</span><span>首日净额<small>亿元</small></span>
          {[1, 3, 5].map((n, i) => <span key={n}>{n} 日超额<small>{hints[i]}</small></span>)}<span>首日对照</span></div>
        {rows.filter(r => filter === "全部" || filter === r.outcome)
          .sort((a,b) => Number(!!b.one) - Number(!!a.one)).map(r =>
            <article className="ft-event" key={r.slug}>
              <div><b>{r.name}</b>{r.aliases.length > 0 && <small>合并标注 · {r.aliases.join("、")}</small>}{r.label && r.label !== r.name && <small>行情用名为{r.label}</small>}
                {r.stories.map(s => <Link key={s.seq} title={s.title} to={"/stock/xwlb?date=" + date + "#segment-" + s.seq}>
                  {s.seq}. {s.title}</Link>)}
              </div>
              <span data-label="解读">{r.direction}</span>
              <span data-label="首日净额" data-move={tone(r.flow ?? 0)}>{r.flow == null ? "—" : sign(r.flow)}</span>
              {[r.one, r.three, r.five].map((w, i) => <span key={i} data-label={[1,3,5][i] + " 日超额"} data-move={tone(w?.excess ?? 0)}>
                {w ? sign(w.excess) : "—"}{w && <small>涨跌 {sign(w.change)}%</small>}
              </span>)}
              <span data-label="首日对照"><b className="ft-verdict" data-status={r.outcome}>{r.outcome}</b></span>
            </article>)}
      </div>}
    <p className="ft-note">超额单位为百分点，首日净额单位为亿元。横线表示窗口未满、板块不匹配或归档不完整。</p>
    <Link to="/stock/funds?view=study">等首日资金确认后，板块还能跑赢吗？查看历史回测 →</Link>
  </section>;
}

export default function FundsDashboard() {
  const page = useLoaderData<typeof loader>();
  const [params] = useSearchParams();
  const viewingNews = params.has("news") || params.get("view") === "news";
  const viewingStudy = !viewingNews && params.get("view") === "study";
  const f = page.funds;
  const checked = viewingStudy ? page.study?.checked : f?.checked;
  return <div className="ft">
    <header className="ft-between">
      <div><h1>资金追踪</h1><small>{checked ? "最近采集 " + stamp(checked) + " · 北京时间" : "等待首次采集"}</small></div>
      <nav aria-label="资金追踪视图">
        <Link aria-current={!viewingNews && !viewingStudy ? "page" : undefined} to="/stock/funds">市场体检</Link>
        <Link aria-current={viewingNews ? "page" : undefined} to={newsUrl(page.news?.date)}>联播验证</Link>
        <Link aria-current={viewingStudy ? "page" : undefined} to="/stock/funds?view=study">历史回测</Link>
      </nav>
    </header>
    {!viewingStudy && f && (f.missed.length > 0 || stamp(f.checked).slice(0,10) < page.today) &&
      <p role="status" className="ft-wait">{f.missed.length ? "本次未更新 " + f.missed.join("、") : "今日尚未刷新"}。请以各项观察日为准。</p>}
    {viewingStudy ? <FundsStudy study={page.study} latest={f?.sessions.at(-1)?.date} /> :
      viewingNews ? <Broadcast key={page.news?.date} page={page} /> : !f ?
      <p className="ft-note">暂无已发布的收盘快照。已有联播可在「联播验证」中查看。</p> :
      <>
        <Overview funds={f} />
        <div className="ft-between ft-jump">
          <span><a href="#layer-01">环境</a><a href="#layer-02">结构</a><a href="#layer-03">波动</a></span>
          <small>展开指标，查看算法、来源和局限</small>
        </div>
        <Environment page={page} f={f} />
        <Structure page={page} f={f} />
        <Pulse f={f} />
        <div className="ft-surface ft-next ft-between"><div><h2>联播提到的板块，资金跟上了吗？</h2>
          <p>从播出后第一个交易日开始，比较板块资金和相对沪深 300 的表现。</p></div>
          <Link to={newsUrl(page.news?.date)}>查看联播验证 →</Link>
        </div>
        <p className="ft-note">参考布鲁斯的金融宝藏的
          <a href="https://www.douyin.com/video/7717230771656520035" target="_blank" rel="noreferrer">环境篇</a>、
          <a href="https://www.douyin.com/video/7717655169476126799" target="_blank" rel="noreferrer">结构篇</a>和
          <a href="https://www.douyin.com/video/7717917507579132066" target="_blank" rel="noreferrer">波动篇</a>。
          先看所处阶段，再按期限比较独立证据。本站采用公开数据复算，不将同源指标重复计票，不生成买卖指令。</p>
      </>}
  </div>;
}
