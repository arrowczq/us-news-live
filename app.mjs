/**
 * 美股一线 · US Equity First-Line News
 * 零依赖 Node.js 服务：一手源直采 + 归一化 + 去重 + 重要度排序 + SSE 实时推送
 */
import http from 'node:http';
import os from 'node:os';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8899);
const PUB = path.join(__dirname, 'public');
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const TZ_CN = 8 * 3600 * 1000;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/* ─────────────────────────── utils ─────────────────────────── */

function decodeEntities(s = '') {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&hellip;/g, '…')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–');
}

function stripHtml(s = '') {
  return decodeEntities(
    String(s)
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

const trim = (s, n) => {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};

/** 从 RSS/Atom 字符串中提取第一处 <tag> 文本 */
function xmlTag(s, name) {
  const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i');
  const m = s.match(re);
  return m ? m[1] : '';
}

function parseRss(xml) {
  const blocks = xml.split(/<item[\s>]/i).slice(1);
  return blocks.map((b) => ({
    title: stripHtml(xmlTag(b, 'title')),
    link: decodeEntities(xmlTag(b, 'link')).trim(),
    desc: stripHtml(xmlTag(b, 'description') || xmlTag(b, 'content:encoded') || xmlTag(b, 'summary')),
    pubDate: stripHtml(xmlTag(b, 'pubDate') || xmlTag(b, 'dc:date') || ''),
    category: stripHtml(xmlTag(b, 'category')),
    guid: stripHtml(xmlTag(b, 'guid')),
  }));
}

function parseAtom(xml) {
  const blocks = xml.split(/<entry[\s>]/i).slice(1);
  return blocks.map((b) => {
    const link = (b.match(/<link[^>]*href="([^"]+)"/i) || [])[1] || '';
    return {
      title: stripHtml(xmlTag(b, 'title')),
      link: decodeEntities(link).trim(),
      desc: stripHtml(xmlTag(b, 'summary')),
      pubDate: stripHtml(xmlTag(b, 'updated') || xmlTag(b, 'published')),
      category: stripHtml(xmlTag(b, 'category')),
    };
  });
}

async function httpGet(url, { headers = {}, timeout = 15000, method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    body,
    signal: AbortSignal.timeout(timeout),
    headers: {
      'User-Agent': UA,
      Accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
      ...headers,
    },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

/** 北京时间字符串 -> ms */
function cnTime(s) {
  if (!s) return 0;
  const m = String(s).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return 0;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - TZ_CN;
}

function toMs(v) {
  if (!v) return 0;
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  if (/^\d+$/.test(String(v))) {
    const n = Number(v);
    return n > 1e12 ? n : n * 1000;
  }
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}

/* ─────────────────────────── 标的与标签 ─────────────────────────── */

const TICKER_MAP = {
  英伟达: 'NVDA', 特斯拉: 'TSLA', 苹果: 'AAPL', 微软: 'MSFT', 亚马逊: 'AMZN', 谷歌: 'GOOGL', 脸书: 'META', 元宇宙: 'META',
  台积电: 'TSM', 博通: 'AVGO', 超微: 'AMD', 英特尔: 'INTC', 奈飞: 'NFLX', 甲骨文: 'ORCL', 高通: 'QCOM', 美光: 'MU',
  阿斯麦: 'ASML', 应用材料: 'AMAT', 德州仪器: 'TXN', 思科: 'CSCO', 戴尔: 'DELL', 惠普: 'HPQ', 爱彼迎: 'ABNB', 优步: 'UBER',
  摩根大通: 'JPM', 高盛: 'GS', 摩根士丹利: 'MS', 美国银行: 'BAC', 花旗集团: 'C', 富国银行: 'WFC', 贝莱德: 'BLK', 黑石: 'BX',
  伯克希尔: 'BRK.B', 维萨: 'V', 万事达: 'MA', 美国运通: 'AXP', 波音: 'BA', 雪佛龙: 'CVX', 埃克森美孚: 'XOM', 康菲: 'COP',
  辉瑞: 'PFE', 礼来: 'LLY', 诺和诺德: 'NVO', 默沙东: 'MRK', 强生: 'JNJ', 艾伯维: 'ABBV', 联合健康: 'UNH', 阿斯利康: 'AZN',
  沃尔玛: 'WMT', 迪士尼: 'DIS', 耐克: 'NKE', 可口可乐: 'KO', 百事: 'PEP', 星巴克: 'SBUX', 麦当劳: 'MCD', 开市客: 'COST',
  阿里巴巴: 'BABA', 拼多多: 'PDD', 京东: 'JD', 百度: 'BIDU', 网易: 'NTES', 蔚来: 'NIO', 小鹏: 'XPEV', 理想汽车: 'LI',
  富途: 'FUTU', 老虎证券: 'TIGR', 哔哩哔哩: 'BILI', 腾讯音乐: 'TME', 爱奇艺: 'IQ', 微博: 'WB', 知乎: 'ZH', 新东方: 'EDU',
  帕兰提尔: 'PLTR', 比特币: 'BTC', 微策略: 'MSTR', 罗宾汉: 'HOOD', 赛富时: 'CRM', 奥多比: 'ADBE',
  洛克希德: 'LMT', 雷神: 'RTX', 通用动力: 'GD', 卡特彼勒: 'CAT', '3M': 'MMM', 通用电气: 'GE', 通用汽车: 'GM',
  福特: 'F', 里维安: 'RIVN', 露西德: 'LCID', 法拉第: 'FFAI', 游戏驿站: 'GME', 美国电话电报: 'T', 威瑞森: 'VZ', 康卡斯特: 'CMCSA',
  宝洁: 'PG', 家得宝: 'HD', 劳氏: 'LOW', 塔吉特: 'TGT', 好市多: 'COST', 百思买: 'BBY', 联邦快递: 'FDX', 联合包裹: 'UPS',
  达美航空: 'DAL', 美国航空: 'AAL', 联合航空: 'UAL', 西南航空: 'LUV', 嘉年华: 'CCL', 皇家加勒比: 'RCL',
  纽蒙特: 'NEM', 自由港: 'FCX', 美国铝业: 'AA', 南方铜业: 'SCCO',
  超微电脑: 'SMCI', 阿尔特拉: 'ALAB', 迈威尔: 'MRVL', 安森美: 'ON', 美高森美: 'MCHP', 西部数据: 'WDC', 希捷: 'STX',
  派拓网络: 'PANW', 摩德纳: 'MRNA', 再生元: 'REGN', 吉利德: 'GILD', 安进: 'AMGN', 百时美施贵宝: 'BMY', 诺华: 'NVS',
};
const INDEX_MAP = { 道琼斯: 'DJI', 道指: 'DJI', 纳斯达克: 'IXIC', 纳指: 'IXIC', 标普: 'SPX', 标准普尔: 'SPX', 罗素: 'RUT', 费城半导体: 'SOX' };

function extractTickers(text) {
  const out = new Set();
  if (!text) return [];
  const t = String(text);
  // $AAPL / (AAPL.US) / NASDAQ: AAPL / NYSE:TSLA
  for (const m of t.matchAll(/\$([A-Z]{1,5})(?![A-Za-z])/g)) out.add(m[1]);
  for (const m of t.matchAll(/\(([A-Z]{1,5})(?:\.(?:US|O|N|K))?\)/g)) out.add(m[1]);
  for (const m of t.matchAll(/\b(?:NASDAQ|NYSE|AMEX|NYSEARCA)\s*[:：]\s*([A-Z]{1,5})\b/g)) out.add(m[1]);
  for (const [cn, sym] of Object.entries(TICKER_MAP)) if (t.includes(cn)) out.add(sym);
  for (const [cn, sym] of Object.entries(INDEX_MAP)) if (t.includes(cn)) out.add('$' + sym);
  return [...out].filter((s) => !['US', 'USA', 'GDP', 'CPI', 'FED', 'IPO', 'CEO', 'SEC', 'FDA', 'AI', 'ETF', 'FOMC', 'PCE', 'PPI'].includes(s)).slice(0, 6);
}

const RULES = [
  [/美联储|fomc|federal reserve|powell|鲍威尔|利率决议/i, 42, '宏观'],
  [/\bcpi\b|通胀|inflation|\bpce\b|物价指数/i, 38, '宏观'],
  [/非农|payroll|jobs report|失业率|unemployment/i, 36, '宏观'],
  [/加息|降息|rate (cut|hike)|interest rate|点阵图/i, 36, '宏观'],
  [/\bgdp\b|衰退|recession|经济数据/i, 24, '宏观'],
  [/财报|earnings|guidance|业绩|指引|revenue|营收|eps\b/i, 26, '财报'],
  [/并购|收购|merger|acquisition|takeover|私有化|要约/i, 38, '并购'],
  [/破产|bankruptcy|chapter 11|退市|delist|清算/i, 44, '风险'],
  [/停牌|halted|trading halt|熔断|circuit breaker/i, 44, '风险'],
  [/制裁|sanction|关税|tariff|出口管制|export control|实体清单/i, 34, '政策'],
  [/fda|获批|approval|临床|phase (2|3)|三期/i, 26, '医药'],
  [/起诉|诉讼|调查|probe|investigation|sec charges|罚款|反垄断|antitrust/i, 24, '监管'],
  [/裁员|layoff|召回|recall|罢工|strike/i, 18, '公司'],
  [/回购|buyback|分红|dividend|拆股|split|增持|减持/i, 16, '公司'],
  [/战争|空袭|袭击|导弹|冲突|war\b|attack/i, 30, '地缘'],
  [/原油|石油|\boil\b|opec|天然气/i, 16, '能源'],
  [/人工智能|\bai\b|大模型|芯片|semiconductor|chip/i, 10, '科技'],
];

/** 与美股/宏观相关的信号词，用于剔除纯生活/政治类噪音 */
const FIN_SIGNAL = /earnings|revenue|profit|guidance|outlook|forecast|acquisition|merger|takeover|stake|buyback|repurchase|dividend|offering|ipo\b|spac\b|fda\b|clinical|trial|approval|contract|award|partnership|agreement|appoint|resign|\bceo\b|\bcfo\b|bankrupt|restructur|layoff|recall|investigation|lawsuit|probe|downgrade|upgrade|price target|analyst|shares?|stocks?|nasdaq|nyse|s&p|dow jones|federal reserve|\bfed\b|inflation|\brate[sd]?\b|yield|economy|economic|\bgdp\b|\bcpi\b|jobs report|unemploy|oil\b|gold\b|bitcoin|crypto|tariff|sanction|semiconductor|chip|artificial intelligence|\bai\b|treasury|bond|dollar|euro|yuan|tariffs|earnings call|quarter|fiscal|市值|营收|净利|财报|业绩|指引|收购|并购|回购|分红|加息|降息|通胀|非农|关税|制裁|芯片|半导体|人工智能|上市|退市|停牌|破产|裁员|获批|中标|订单/i;
const TICKER_SIGNAL = /\(\s*(NASDAQ|NYSE|NYSE American|OTC|CBOE|TSX|HKEX)\s*[:：]\s*[A-Z]{1,6}\s*\)|\$[A-Z]{1,5}\b/;

function relevantNews(title = '', summary = '') {
  const t = title + ' ' + summary;
  return FIN_SIGNAL.test(t) || TICKER_SIGNAL.test(t);
}

/* 中文源噪音过滤：与市场/公司完全无关的（政治、社会、体育）丢掉；媒体观点/盘面复盘也不要（用户要事实而非主观解读） */
const ZH_OPINION = /侃股|社论|评论|早盘|午评|收评|复盘|盘点|看点|一周回顾|周报|展望|随笔|专栏|时报观察|观察家|首席视点|财经早报|投资日历/i;
const ZH_FIN = /股|指数|债|汇率|美元|人民币|油价|原油|黄金|期货|基金|IPO|上市|退市|融资|并购|收购|重组|央行|美联储|降息|加息|利率|通胀|CPI|GDP|就业|非农|失业|财报|业绩|营收|利润|亏损|订单|合作|投资|市值|估值|分析师|评级|目标价|出口|进口|关税|制裁|监管|处罚|调查|召回|获批|批准|发布|涨|跌|盘|成交|产能|扩产|裁员|罢工|产量|库存|指引|回购|分红|派息|中标|签约|交付|牌照|许可证|芯片|半导体|人工智能|电动车|新能源|医药|临床/i;
function zhRelevant(title = '', summary = '') {
  if (ZH_OPINION.test(title)) return false;
  return ZH_FIN.test(title + ' ' + summary);
}

const BULL = /beat|surge|soar|rally|record high|upgrade|approve|approval|wins|contract|buyback|dividend|raise|上调|超预期|获批|中标|回购|新高|大涨|暴涨|强劲|超预期|增持/i;
const BEAR = /miss|plunge|slump|tumble|crash|downgrade|recall|probe|investigation|lawsuit|halt|bankrupt|layoff|cut|warning|暴跌|大跌|下调|不及预期|召回|调查|起诉|停牌|破产|裁员|警告|减持|利空/i;

function scoreOf(item) {
  let s = item.tier === 1 ? 20 : item.tier === 2 ? 10 : 4;
  const tags = new Set();
  const text = item.title + ' ' + item.summary;
  let maxW = 0, sumW = 0;
  for (const [re, w, tag] of RULES) {
    if (re.test(text)) { maxW = Math.max(maxW, w); sumW += w; tags.add(tag); }
  }
  s += maxW + Math.min(sumW - maxW, 30) * 0.35;
  s += Math.min(item.tickers.filter((t) => !t.startsWith('$')).length * 3, 9);
  const age = Date.now() - item.ts;
  if (age < 5 * 60e3) s += 10;
  else if (age < 30 * 60e3) s += 5;
  if (item.kind === 'halt') s += 10;
  item.tags = [...tags].slice(0, 4);
  item.sentiment = BULL.test(text) ? 'bull' : BEAR.test(text) ? 'bear' : 'neutral';
  item.score = Math.min(Math.round(s), 100);
  // 只有「高分 + 足够新」才算重大提醒，避免历史公告刷屏
  item.impact = item.score >= 58 && age < 8 * 3600e3 ? 'high' : item.score >= 36 ? 'mid' : 'low';
}

/* ═══════════════════ 客观研判引擎 ═══════════════════
   两条铁律：
   1. 只按「事件类型」推演定价方向，不采信任何媒体/分析师的观点措辞（涨跌形容词一律不参与判断）。
   2. 用「消息发布后指数实际走势」做客观校准，而不是用文字描述。
*/

const SECTOR_OF = {
  NVDA: '半导体', AMD: '半导体', INTC: '半导体', TSM: '半导体', AVGO: '半导体', QCOM: '半导体', MU: '半导体', ASML: '半导体', ARM: '半导体', MRVL: '半导体', LRCX: '半导体', AMAT: '半导体', KLAC: '半导体', TXN: '半导体', ADI: '半导体', ON: '半导体',
  MSFT: '软件云', GOOGL: '互联网广告', GOOG: '互联网广告', META: '互联网广告', AMZN: '电商云', AAPL: '消费电子', NFLX: '流媒体', CRM: '软件云', ORCL: '软件云', ADBE: '软件云', NOW: '软件云', PLTR: '软件云', SNOW: '软件云', CRWD: '软件云', PANW: '软件云', DDOG: '软件云', NET: '软件云',
  TSLA: '电动车', RIVN: '电动车', LCID: '电动车', F: '汽车', GM: '汽车', NIO: '中概股', XPEV: '中概股', LI: '中概股', BABA: '中概股', JD: '中概股', PDD: '中概股', BIDU: '中概股', TCOM: '中概股', BILI: '中概股', FUTU: '中概股',
  JPM: '银行', BAC: '银行', WFC: '银行', C: '银行', GS: '投行', MS: '投行', SCHW: '券商', COIN: '金融科技', HOOD: '金融科技', V: '支付', MA: '支付', PYPL: '支付', SOFI: '金融科技',
  XOM: '能源', CVX: '能源', COP: '能源', SLB: '油服', OXY: '能源', HAL: '油服', PSX: '炼化',
  UNH: '医疗', CVS: '医疗', JNJ: '医药', PFE: '医药', MRK: '医药', LLY: '医药', ABBV: '医药', NVO: '医药', AMGN: '生物科技', GILD: '生物科技', MRNA: '生物科技', BIIB: '生物科技', VRTX: '生物科技', REGN: '生物科技',
  BA: '航空制造', LMT: '军工', RTX: '军工', NOC: '军工', GD: '军工', LHX: '军工', KTOS: '军工',
  DAL: '航空', UAL: '航空', AAL: '航空', LUV: '航空',
  WMT: '零售', TGT: '零售', COST: '零售', HD: '零售', LOW: '零售', NKE: '零售', SBUX: '餐饮', MCD: '餐饮', LULU: '零售',
  DIS: '媒体', CMCSA: '媒体', WBD: '媒体', PARA: '媒体', SPOT: '媒体',
  VZ: '通信', T: '通信', TMUS: '通信',
  CAT: '工业', DE: '工业', GE: '工业', HON: '工业', MMM: '工业', UPS: '物流', FDX: '物流', UBER: '出行', LYFT: '出行',
  NEE: '公用事业', DUK: '公用事业', SO: '公用事业',
  AMT: 'REITs', PLD: 'REITs', SPG: 'REITs',
  LIN: '材料', FCX: '材料', NEM: '黄金', GLD: '黄金',
  SMCI: '服务器', DELL: '服务器', HPQ: '硬件',
  'BRK.B': '综合', 'BRK-B': '综合',
  SPY: '大盘ETF', QQQ: '科技ETF', IWM: '小盘ETF', DIA: '大盘ETF',
};

const NAME_SECTOR = [
  [/semiconductor|micro|wafer|foundry|chip/i, '半导体'],
  [/bancorp|bank|financial group|savings/i, '银行'],
  [/pharma|biotech|therapeut|biosci|biopharm|medical|health/i, '医药'],
  [/energy|oil|gas|petroleum|resources|drilling/i, '能源'],
  [/airline|airways|aviation/i, '航空'],
  [/software|cloud|digital|technolog|systems/i, '科技'],
  [/motors?|automotive|auto /i, '汽车'],
  [/capital|asset management|invest/i, '资管'],
  [/gold|silver|mining/i, '黄金'],
  [/retail|stores|shopping/i, '零售'],
];

/* 事件库：每条都写明「为什么会影响价格」，方向与强度由事件本身决定 */
const EV = [
  { id: 'cut', label: '降息/宽松', re: /降息(?!预期(降温|后移|减弱|推迟|落空))|下调利率|rate cut|cuts? (interest )?rates|lower(s|ed)? (interest )?rates|rate (reduction|cut)|dovish|鸽派|宽松(?!预期)|降准/i, dir: 1, w: 3, scope: 'market', horizon: '1-3月',
    chain: ['无风险利率下行 → 折现率下降', '远期现金流权重变大，高估值成长股弹性最大', '美元走弱 → 大宗商品与新兴市场受益'],
    bull: ['半导体', '软件云', '生物科技', '中概股'], bear: ['银行净息差', '美元资产'],
    watch: ['点阵图中位数', '下次会议降息概率', '10 年美债收益率'] },
  { id: 'hike', label: '加息/收紧', re: /加息(?!预期(升温|回落|上升|走高|增强|抬升|减弱|降温))|上调利率|rate hike|hikes? (interest )?rates|raise(s|d)? (interest )?rates|rate (increase|hike)|hawkish|鹰派|缩表/i, dir: -1, w: 3, scope: 'market', horizon: '1-3月',
    chain: ['折现率上行 → 估值分母变大', '长久期成长股跌幅大于价值股', '融资成本上升压制高杠杆企业'],
    bull: ['银行净息差', '价值股'], bear: ['半导体', '软件云', '生物科技', 'REITs'],
    watch: ['核心 PCE 同比', '加息终点利率', '信用利差'] },
  { id: 'cpiHot', label: '通胀超预期', re: /(cpi|pce|通胀|物价)[^。；]{0,40}(高于|超预期|加速|反弹|上升至|hotter|above (expect|forecast)|reaccel)/i, dir: -1, w: 3, scope: 'market', horizon: '1日-2周',
    chain: ['通胀黏性 → 降息预期后移', '实际利率上行，估值端先杀', '利率敏感板块（地产/公用/小盘）承压'],
    bull: ['能源', '价值股'], bear: ['半导体', '软件云', '生物科技', 'REITs', '小盘股'],
    watch: ['核心分项（房租/超级核心服务）', 'CME 降息概率', '2 年美债'] },
  { id: 'cpiCool', label: '通胀降温', re: /(cpi|pce|通胀|物价)[^。；]{0,40}(低于|回落|放缓|降温|cooler|below (expect|forecast)|ease)/i, dir: 1, w: 3, scope: 'market', horizon: '1日-2周',
    chain: ['通胀回落 → 降息预期提前', '利率下行利好长久期资产', '小盘与高 Beta 反弹弹性更大'],
    bull: ['半导体', '软件云', '生物科技', '小盘股'], bear: ['能源相对弱'],
    watch: ['核心服务通胀', '降息概率变化', '美元指数'] },
  { id: 'jobsStrong', label: '就业强劲', re: /(非农|就业报告|新增就业|payrolls?|jobs report)[^。；]{0,40}(强劲|超预期|大幅|above|strong|beats)/i, dir: -1, w: 2, scope: 'market', horizon: '1日-2周',
    chain: ['经济韧性强 → 降息预期降温（短期利空估值）', '但企业盈利预期上修（中期利多）', '工资增速是关键分项'],
    bull: ['银行', '工业'], bear: ['生物科技', '小盘股'], watch: ['时薪同比', '失业率', '降息概率'] },
  { id: 'jobsWeak', label: '就业走弱', re: /(非农|就业报告|新增就业|payrolls?|jobs report)[^。；]{0,40}(疲软|不及|下滑|萎缩|below|weak|miss)/i, dir: 1, w: 2, scope: 'market', horizon: '1日-2周',
    chain: ['衰退担忧 vs 降息预期，短期通常按"降息交易"定价', '若衰退信号强化则转为 risk-off'],
    bull: ['生物科技', '公用事业', '黄金'], bear: ['银行', '工业', '能源'], watch: ['失业率', '初请', '收益率曲线'] },
  { id: 'hold', label: '维持利率不变', re: /维持利率不变|维持(基准)?利率|hold rates|leaves? rates unchanged|按兵不动/i, dir: 0, w: 1, scope: 'market', horizon: '1-2周',
    chain: ['结果符合预期 → 定价转向"下一次会议"', '声明措辞的鹰鸽变化才是变量'], bull: [], bear: [], watch: ['声明措辞', '点阵图'] },
  { id: 'delayCut', label: '降息推迟', re: /(推迟|延后|押后|落空)[^。；]{0,8}降息|降息[^。；]{0,8}(推迟|落空|减弱)|fewer cuts|no (rate )?cuts/i, dir: -1, w: 2, scope: 'market', horizon: '1-4周',
    chain: ['降息时点后移 → 估值支撑减弱', '高估值成长股承压'], bull: ['银行'], bear: ['半导体', '生物科技', '小盘股'], watch: ['降息概率曲线'] },
  { id: 'tariff', label: '关税/贸易摩擦', re: /(加征|提高|上调|实施|宣布)[^。；]{0,10}关税|关税[^。；]{0,10}(加征|提高|上调|生效)|tariff[s]?[^。；]{0,15}(impose|hike|raise|take effect)/i, dir: -1, w: 2, scope: 'market', horizon: '1日-4周',
    chain: ['进口成本上升 → 毛利率压缩', '通胀预期上行 → 降息空间受限', '供应链重新定价'],
    bull: ['本土制造', '军工'], bear: ['零售', '汽车', '半导体', '航空'], watch: ['豁免清单', '受影响公司收入占比'] },
  { id: 'tariffRelief', label: '关税缓和', re: /(取消|下调|豁免|推迟|暂缓)[^。；]{0,10}关税|关税[^。；]{0,15}(取消|下调|豁免|推迟|exempt|delay|cut)/i, dir: 1, w: 2, scope: 'market', horizon: '1-2周',
    chain: ['成本压力缓解 → 毛利修复', '风险偏好回升'], bull: ['零售', '汽车', '半导体'], bear: [], watch: ['执行细则'] },
  { id: 'sanction', label: '制裁/出口管制', re: /制裁|sanction|出口管制|export control|实体清单|entity list|技术封锁/i, flipIf: /(解除|取消|豁免|放松|暂停|移除|移出|清除)[^。；]{0,14}(制裁|管制|限制|名单)|(制裁|管制|名单)[^。；]{0,14}(解除|取消|豁免|放松|移除|移出|清除)/i, dir: -1, w: 2, scope: 'sector', horizon: '1日-4周',
    chain: ['相关公司可服务市场缩小', '供应链替代需要时间，短期收入确认受阻'], bull: ['本土半导体', '军工'], bear: ['半导体', '中概股', '服务器'], watch: ['管制范围', '中国区收入占比'] },
  { id: 'war', label: '地缘冲突升级', re: /战争|空袭|导弹袭击|冲突升级|军事打击|\bwar\b|military strike|invasion/i, skipIf: /Department of War|warfighter|war-fighting|war game|wargame|postwar|pre-war|at war with (inflation|costs)/i, dir: -1, w: 2, scope: 'market', horizon: '1日-4周',
    chain: ['风险偏好下降 → 股票风险溢价上升', '能源与军工受益', '黄金、美债避险'],
    bull: ['能源', '军工', '黄金'], bear: ['航空', '消费', '半导体'], watch: ['油价', 'VIX', '航运运价'] },
  { id: 'yieldUp', label: '长端利率跳升', re: /(10年|十年期|10-year|30年)[^。；]{0,12}(国债|treasury)[^。；]{0,24}(收益率|yield)[^。；]{0,24}(升|涨|上行|攀升|surge|jump|rises?|climb)/i, skipIf: /加拿大|日本|德国|英国|法国|印度|巴西|澳洲|意大利|西班牙/i, dir: -1, w: 2, scope: 'market', horizon: '1-4周',
    chain: ['长端利率 = 估值锚，上行直接压估值', '地产/公用/REITs 最敏感'], bull: ['银行'], bear: ['REITs', '公用事业', '软件云', '生物科技'], watch: ['期限溢价', '拍卖需求'] },
  { id: 'dollarUp', label: '美元走强', re: /美元指数[^。；]{0,20}(升|涨|走强|新高)|dollar index[^。；]{0,20}(rise|high|strong|surge)/i, dir: -1, w: 1, scope: 'sector', horizon: '1-4周',
    chain: ['海外收入折算缩水', '新兴市场资金外流'], bull: [], bear: ['跨国企业', '大宗商品', '中概股'], watch: ['美元指数', '海外收入占比'] },
  { id: 'shutdown', label: '财政/债务风险', re: /政府停摆|停摆|债务上限|debt ceiling|government shutdown|主权违约/i, dir: -1, w: 2, scope: 'market', horizon: '1日-2周',
    chain: ['财政不确定性 → 风险溢价上升', '经济数据延迟发布，定价信息缺失'], bull: ['黄金'], bear: ['大盘', '小盘股'], watch: ['两党谈判', 'TGA 余额'] },
  { id: 'opecCut', label: '原油减产', re: /opec[^。；]{0,24}(减产|cut)|减产[^。；]{0,10}原油|原油[^。；]{0,10}减产/i, dir: -1, w: 1, scope: 'sector', horizon: '1-4周',
    chain: ['油价上行 → 能源盈利上修', '但推升通胀预期，压制估值'], bull: ['能源', '油服'], bear: ['航空', '化工', '消费'], watch: ['布伦特原油', '美国汽油价格'] },
  { id: 'oilSpike', label: '油价异动', re: /油价[^。；]{0,12}(大涨|飙升|暴跌|崩跌)|oil[^。；]{0,15}(surge|soar|spike|plunge|crash)/i, dir: 0, w: 1, scope: 'sector', horizon: '1-4周',
    chain: ['能源板块与油价同向', '航空/运输与油价反向', '极端油价影响通胀路径'], bull: ['能源'], bear: ['航空', '物流'], watch: ['原油库存', '裂解价差'] },
  { id: 'chinaStim', label: '中国刺激政策', re: /中国[^。；]{0,24}(刺激|降准|降息|宽松|稳增长)|stimulus[^。；]{0,20}china|china[^。；]{0,20}stimulus/i, dir: 1, w: 1, scope: 'sector', horizon: '1-4周',
    chain: ['大宗需求预期改善', '中概与出口链情绪修复'], bull: ['中概股', '材料', '能源'], bear: [], watch: ['地产销售', 'PMI'] },

  /* ── 公司层面 ── */
  { id: 'beat', label: '业绩超预期', re: /(每股收益|eps|营收|revenue|利润|profit|earnings)[^。；]{0,40}(超预期|好于预期|高于预期|beat|beats|above (estimate|consensus|forecast))/i, dir: 1, w: 3, scope: 'stock', horizon: '1日-4周',
    chain: ['实际盈利 > 一致预期 → EPS 上修', '估值不变下股价按盈利增量重估', '若指引同步上调，戴维斯双击'],
    bull: ['同板块'], bear: [], watch: ['指引是否上调', '毛利率', '盘后成交'] },
  { id: 'miss', label: '业绩不及预期', re: /(每股收益|eps|营收|revenue|利润|profit|earnings)[^。；]{0,40}(不及预期|低于预期|逊于预期|miss|misses|below (estimate|consensus|forecast))/i, dir: -1, w: 3, scope: 'stock', horizon: '1日-4周',
    chain: ['实际盈利 < 一致预期 → EPS 下修', '估值与盈利双杀', '同板块估值参照被拖累'],
    bull: [], bear: ['同板块'], watch: ['是否下调指引', '库存', '电话会口径'] },
  { id: 'guideUp', label: '上调指引', re: /(上调|提高|上修)[^。；]{0,16}(指引|预期|展望|forecast|guidance|outlook)|(guidance|outlook)[^。；]{0,16}(raise|raised|up)/i, dir: 1, w: 3, scope: 'stock', horizon: '1日-4周',
    chain: ['公司自身上调前瞻 → 未来盈利上修', '通常比单季超预期更有持续性'], bull: ['同板块'], bear: [], watch: ['上调幅度', '需求来源'] },
  { id: 'guideDown', label: '下调指引', re: /(下调|下调|削减|lower)[^。；]{0,16}(指引|预期|展望|forecast|guidance|outlook)|(guidance|outlook)[^。；]{0,16}(cut|lower|down)|发出?警告|warns? on/i, dir: -1, w: 3, scope: 'stock', horizon: '1日-4周',
    chain: ['前瞻下修 → 未来 EPS 下修', '估值锚下移，机构被动减仓'], bull: [], bear: ['同板块'], watch: ['下调原因（需求/汇率/一次性）'] },
  { id: 'mnaTarget', label: '被收购', re: /(被收购|收购要约|要约收购|to be acquired|buyout offer|takeover offer|溢价收购|compulsory acquisition|squeeze[- ]out)/i, dir: 1, w: 3, scope: 'stock', horizon: '1日-3月',
    chain: ['要约价通常含 20-40% 溢价 → 股价向要约价收敛', '若存在竞购方则溢价可能提升'], bull: ['同板块并购标的'], bear: [], watch: ['要约价', '监管审批', '竞购可能'] },
  { id: 'mna', label: '并购/整合', re: /收购|并购|merger|acquisition|acquire[sd]?|合并/i, skipIf: /(没有|并无|未曾|未|否认|不涉及|澄清|并未)[^。；]{0,14}(收购|并购|合并|涉足)/i, dir: 0, w: 2, scope: 'stock', horizon: '1日-3月',
    chain: ['收购方：短期承压（溢价+整合风险）', '被收购方：向要约价收敛', '同业：估值参照上移'], bull: ['同业'], bear: ['收购方'], watch: ['对价方式（现金/换股）', '反垄断审查'] },
  { id: 'fdaOk', label: 'FDA 获批', re: /fda[^。；]{0,24}(批准|通过|获批|approv)|(获批|批准上市|获得批准)[^。；]{0,12}(药|疗法|适应症|上市)/i, dir: 1, w: 3, scope: 'stock', horizon: '1日-4周',
    chain: ['监管不确定性消除 → 风险折价回补', '销售峰值预期进入模型'], bull: ['生物科技'], bear: [], watch: ['适应症人群', '定价与医保'] },
  { id: 'fdaFail', label: '临床/审批失败', re: /(crl|complete response letter|拒绝批准|未获批准|未达主要终点|试验失败|暂停试验|临床失败)/i, dir: -1, w: 3, scope: 'stock', horizon: '1日-4周',
    chain: ['核心管线价值归零风险', '现金消耗与融资压力上升'], bull: [], bear: ['生物科技'], watch: ['剩余管线', '现金跑道'] },
  { id: 'bankrupt', label: '破产/退市风险', re: /申请破产|破产保护|破产重整|预重整|chapter 11|files? for bankruptcy|bankruptcy (filing|protection)|面临退市|退市风险|被退市|进入重整|重整程序|delisting/i, skipIf: /尚不代表|不构成|尚未进入|未进入|澄清|避免退市|解除退市/i, dir: -1, w: 3, scope: 'stock', horizon: '1日-4周',
    chain: ['股东剩余索取权被压缩', '债权人主导重组，股权可能归零'], bull: [], bear: ['同板块信用'], watch: ['债务到期结构', '重组方案'] },
  { id: 'recall', label: '召回/质量事故', re: /召回|recall|质量事故|安全隐患/i, dir: -1, w: 2, scope: 'stock', horizon: '1日-4周',
    chain: ['直接成本 + 品牌与销量受损', '可能引发监管与诉讼'], bull: [], bear: [], watch: ['召回规模', '是否涉及监管处罚'] },
  { id: 'legal', label: '诉讼/监管调查', re: /集体诉讼|被起诉|提起诉讼|class action|立案调查|刑事调查|监管调查|反垄断调查|反垄断|antitrust|sec charges|doj probe|under investigation|被罚|罚款/i, dir: -1, w: 2, scope: 'stock', horizon: '1日-3月',
    chain: ['潜在罚金与合规成本进入模型', '不确定性抬升风险溢价'], bull: [], bear: [], watch: ['罚金区间', '是否影响核心业务'] },
  { id: 'settle', label: '和解', re: /和解|settlement|settle[ds]? (with|for)/i, dir: 1, w: 1, scope: 'stock', horizon: '1日-2周',
    chain: ['不确定性消除，尾部风险下降'], bull: [], bear: [], watch: ['和解金额'] },
  { id: 'buyback', label: '回购', re: /回购|buyback|repurchase/i, dir: 1, w: 2, scope: 'stock', horizon: '1日-3月',
    chain: ['流通股减少 → EPS 被动增厚', '管理层信号：认为股价低估'], bull: [], bear: [], watch: ['回购规模占市值比', '执行节奏'] },
  { id: 'divUp', label: '提高分红', re: /(提高|上调|增加|增派)[^。；]{0,12}(股息|分红|dividend)|dividend[^。；]{0,14}(increase|raise|boost)/i, dir: 1, w: 1, scope: 'stock', horizon: '1日-1月',
    chain: ['现金流信号正面，吸引收益型资金'], bull: ['公用事业', 'REITs'], bear: [], watch: ['派息率'] },
  { id: 'divCut', label: '削减分红', re: /(削减|暂停|取消)[^。；]{0,12}(股息|分红|dividend)|dividend[^。；]{0,14}(cut|suspend)/i, dir: -1, w: 2, scope: 'stock', horizon: '1日-1月',
    chain: ['现金流紧张信号，收益型资金撤离', '往往伴随盈利下修'], bull: [], bear: [], watch: ['削减原因', '债务契约'] },
  { id: 'offering', label: '增发/融资', re: /增发|配股|定向增发|secondary offering|public offering|convertible notes|可转债|private placement/i, dir: -1, w: 2, scope: 'stock', horizon: '1日-1月',
    chain: ['股本稀释 → EPS 摊薄', '折价发行直接压低股价中枢'], bull: [], bear: [], watch: ['发行折价', '募资用途'] },
  { id: 'indexAdd', label: '纳入指数', re: /纳入[^。；]{0,12}(指数|标普|纳斯达克)|to (join|be added to)|added to the (s&p|nasdaq)/i, dir: 1, w: 2, scope: 'stock', horizon: '1日-2周',
    chain: ['被动资金必须买入 → 短期需求刚性'], bull: [], bear: [], watch: ['生效日', '预估被动买入量'] },
  { id: 'indexDel', label: '被剔除指数', re: /剔除|移出[^。；]{0,8}指数|removed from|to be removed from/i, dir: -1, w: 2, scope: 'stock', horizon: '1日-2周',
    chain: ['被动资金被动卖出'], bull: [], bear: [], watch: ['生效日'] },
  { id: 'upgrade', label: '评级上调（观点类）', re: /上调评级|评级上调|目标价[^。；]{0,10}(上调|提高)|raise[sd]?[^。；]{0,14}(price target|target price|目标价)|raise[sd]? (its |their |the )?target|upgrade[ds]?[^。；]{0,14}(rating|to (buy|outperform|overweight|strong buy))|(rating|stock|shares?)[^。；]{0,10}upgrade[ds]?/i, dir: 1, w: 1, scope: 'stock', horizon: '1日-1周',
    chain: ['卖方观点 → 短期资金流与情绪', '无基本面增量，权重最低'], bull: [], bear: [], watch: ['是否伴随盈利预测上调'] },
  { id: 'downgrade', label: '评级下调（观点类）', re: /下调评级|评级下调|目标价[^。；]{0,10}(下调|降低)|(cut|lower)[sd]?[^。；]{0,14}(price target|target price|目标价)|(cut|lower)[sd]? (its |their |the )?target|downgrade[ds]?[^。；]{0,14}(rating|to (sell|underperform|underweight))|(rating|stock|shares?)[^。；]{0,10}downgrade[ds]?/i, dir: -1, w: 1, scope: 'stock', horizon: '1日-1周',
    chain: ['卖方观点 → 短期资金流与情绪', '无基本面增量，权重最低'], bull: [], bear: [], watch: ['是否伴随盈利预测下调'] },
  { id: 'contract', label: '中标/大额订单', re: /中标|获得[^。；]{0,14}(合同|订单)|wins?[^。；]{0,34}(contract|order|award)|awarded[^。；]{0,20}(contract|order)|contract award|(under|secure[sd]?|signs?|signed|receives?|lands?)[^。；]{0,16}contract/i, dir: 1, w: 2, scope: 'stock', horizon: '1日-4周',
    chain: ['在手订单增加 → 未来收入可见度提升'], bull: [], bear: [], watch: ['合同金额/年化', '交付节奏'] },
  { id: 'partner', label: '合作/合资', re: /战略合作|合作协议|partnership|joint venture|达成合作|联手|联盟|结盟|携手|合资/i, dir: 1, w: 1, scope: 'stock', horizon: '1日-4周',
    chain: ['渠道或技术互补，打开增量空间', '需看是否排他/有实质订单'], bull: [], bear: [], watch: ['是否有最低采购承诺'] },
  { id: 'breach', label: '安全/服务事故', re: /数据泄露|网络攻击|breach|hacked|宕机|outage|大规模故障/i, dir: -1, w: 1, scope: 'stock', horizon: '1日-2周',
    chain: ['短期声誉与赔付成本，监管关注'], bull: [], bear: [], watch: ['影响范围', '是否触发诉讼'] },
  { id: 'capex', label: '资本开支扩张', re: /(资本开支|capex)[^。；]{0,20}(上调|增加|提高|raise)|data center[^。；]{0,20}(build|invest|expand|capacity)/i, dir: 1, w: 2, scope: 'sector', horizon: '1日-4周',
    chain: ['设备与供应链订单先行受益', '算力供给增加，长期利好应用端'], bull: ['半导体', '服务器', '工业'], bear: [], watch: ['订单能见度', '折旧压力'] },
  { id: 'moveUp', label: '股价异动(涨)', re: /(上涨|大涨|飙升|走高|涨停|创[^。；]{0,6}新高|反弹|涨超)|(?<![a-z])surge[ds]?(?![a-z])|(?<![a-z])soar(s|ed)?(?![a-z])|(?<![a-z])jump(s|ed)?(?![a-z])|(?<![a-z])rall(y|ies|ied)(?![a-z])|(?<![a-z])climb(s|ed)?(?![a-z])|(?<![a-z])gain(s|ed)?(?![a-z])|(?<![a-z])ris(e|es|ing)(?![a-z])|record high/i, skipIf: /涨跌互现|涨跌不一|有涨有跌|看涨|看跌/i, dir: 1, w: 1, scope: 'stock', horizon: '盘中-3日',
    chain: ['资金面/情绪面的短期反映，需结合事件本身判断持续性'], bull: [], bear: [], watch: ['成交是否放量', '是否有基本面事件伴随'] },
  { id: 'moveDown', label: '股价异动(跌)', re: /(跌|下跌|大跌|重挫|暴跌|走低|下挫|回落|跳水|跌超)|(?<![a-z])shed(s)?(?![a-z])|(?<![a-z])drop(s|ped)?(?![a-z])|(?<![a-z])slump(s|ed)?(?![a-z])|(?<![a-z])plunge[sd]?(?![a-z])|(?<![a-z])tumble[sd]?(?![a-z])|(?<![a-z])sink(s|ing)?(?![a-z])|(?<![a-z])fall(s|ing)?(?![a-z])|(?<![a-z])fell(?![a-z])|(?<![a-z])declin(e|es|ed)(?![a-z])|(?<![a-z])loss(es)?(?![a-z])/i, skipIf: /涨跌互现|涨跌不一|有涨有跌|看涨|看跌|跌幅(收窄|缩小)|loss(es)? (narrow|narrowed|smaller)/i, dir: -1, w: 1, scope: 'stock', horizon: '盘中-3日',
    chain: ['资金面/情绪面的短期反映，需区分是事件驱动还是板块共振'], bull: [], bear: [], watch: ['跌幅是否伴随放量', '是否拖累同板块'] },
  { id: 'inflCool', label: '通胀预期降温', re: /(通胀预期|inflation expectation)[^。；]{0,20}(回落|下降|降温|降低|走低|缓和|ease|eased|fell|fall|declin|drop|lower)/i, dir: 1, w: 1, scope: 'macro', horizon: '1日-1月',
    chain: ['通胀预期下行 → 实际利率压力减轻 → 成长股估值支撑'], bull: ['科技', '成长'], bear: [], watch: ['是否与CPI/PPI实际数据一致'] },
  { id: 'inflHot', label: '通胀预期升温', re: /(通胀预期|inflation expectation)[^。；]{0,20}(升温|上升|抬升|走高|攀升|rise|risen|rose|higher|jump)/i, dir: -1, w: 1, scope: 'macro', horizon: '1日-1月',
    chain: ['通胀预期上行 → 长端利率承压 → 估值端先行收紧'], bull: [], bear: ['科技', '成长'], watch: ['是否伴随实际通胀数据超预期'] },
  { id: 'layoff', label: '裁员/重组', re: /裁员|layoff|重组计划|restructur/i, dir: 0, w: 2, scope: 'stock', horizon: '1日-1月',
    chain: ['短期：一次性费用 + 情绪利空', '中期：成本下降 → EPS 上修', '取决于是否伴随需求下滑'], bull: [], bear: [], watch: ['节省金额', '是否下调收入指引'] },
  { id: 'chipPrice', label: '芯片/存储涨价', re: /(涨价|提价|价格上涨|上调报价|price (increase|hike))[^。；]{0,24}(芯片|存储|HBM|DRAM|NAND|memory|chip|晶圆|wafer)|(HBM|DRAM|NAND|memory)[^。；]{0,20}(涨价|供不应求|紧缺|shortage)/i, dir: 1, w: 2, scope: 'sector', horizon: '1日-3月',
    chain: ['涨价 → 芯片厂毛利改善 → 设备与材料景气跟随'], bull: ['半导体', '存储'], bear: ['下游硬件成本'], watch: ['合约价环比', '库存周数'] },
  { id: 'chipGlut', label: '芯片供过于求', re: /(降价|去库存|库存高企|供过于求|产能过剩|glut|oversupply|destocking)[^。；]{0,24}(芯片|存储|HBM|DRAM|NAND|memory|chip|晶圆)/i, dir: -1, w: 2, scope: 'sector', horizon: '1日-3月',
    chain: ['供给过剩 → 价格下行 → 毛利率与产能利用率承压'], bull: [], bear: ['半导体'], watch: ['库存周数', '厂商减产公告'] },
  { id: 'aiCapexUp', label: 'AI 资本开支上调', re: /(上调|提高|增加|扩大|raise[sd]?)[^。；]{0,16}(资本开支|capex|AI 投入|数据中心投资)|(资本开支|capex)[^。；]{0,12}(上调|增加)/i, dir: 1, w: 2, scope: 'sector', horizon: '1日-3月',
    chain: ['capex 上调 → 算力/GPU 订单 → 云厂商与芯片链受益'], bull: ['AI/算力', '半导体'], bear: [], watch: ['云厂商季度 capex 指引', 'GPU 交付周期'] },
  { id: 'aiCapexCut', label: 'AI 资本开支削减', re: /(削减|下调|放缓|冻结)[^。；]{0,16}(资本开支|capex|AI 投入|数据中心投资)/i, dir: -1, w: 2, scope: 'sector', horizon: '1日-3月',
    chain: ['capex 削减 → 算力订单下修 → 芯片链估值承压'], bull: [], bear: ['AI/算力', '半导体'], watch: ['订单取消/递延', '云厂商指引'] },
  { id: 'chipSubsidy', label: '芯片补贴/建厂', re: /(芯片法案|CHIPS Act|补贴|subsid)[^。；]{0,24}(建厂|工厂|fab|芯片|semiconductor)|(建厂|新厂|fab)[^。；]{0,16}(补贴|芯片法案)/i, dir: 1, w: 2, scope: 'sector', horizon: '1月-6月',
    chain: ['补贴/扩产 → 设备订单与本土产能 → 中长期供给增加'], bull: ['半导体设备', '本土制造'], bear: [], watch: ['补贴落地金额', '设备招标节奏'] },
  { id: 'delayFiling', label: '财报延期/审计风险', re: /(10-?Q|10-?K|年报|季报|财报)[^。；]{0,16}(延迟|推迟|延期|无法按期|无法按时|延后)|(10-?Q|10-?K|filing|report)[^.]{0,24}delay|delay(s|ed|ing)? (its )?(10-?Q|10-?K|annual report|quarterly report|filing)|material weakness|审计师辞任/i, dir: -1, w: 2, scope: 'stock', horizon: '1日-2周',
    chain: ['披露延期 → 财务可信度受质疑 → 监管与流动性风险上升'], bull: [], bear: ['个股'], watch: ['是否收到交易所警示', '审计师是否辞任'] },
];

/* 重点板块：命中后提升事件权重，并补充板块专属传导链（用户关注半导体/AI） */
const FOCUS = [
  { key: 'semis', label: '半导体', mult: 1.3,
    re: /(半导体|芯片|晶圆|光刻|封测|存储芯片|HBM|DRAM|NAND|EUV|chip|semiconductor|wafer|foundry|TSMC|台积电|Nvidia|英伟达|AMD|Intel|Micron|美光|ASML|Broadcom|博通|Qualcomm|高通|Applied Materials|Lam Research|KLA|SK Hynix|Samsung)/i,
    chain: '半导体：订单/价格 → 设备与代工产能 → 毛利率与资本开支',
    watch: ['晶圆价格与库存周期', '出口管制口径'] },
  { key: 'ai', label: 'AI/算力', mult: 1.35,
    re: /(人工智能|大模型|算力|数据中心|AI\b|artificial intelligence|LLM|inference|data cent(er|re)|OpenAI|Anthropic|Cerebras|Groq|TPU|GPU)/i,
    chain: 'AI：资本开支 → 算力/GPU 需求 → 云厂商与芯片链',
    watch: ['云厂商 capex 指引', 'GPU 供应与交付周期'] },
];

/* 由公司名/代码推断所属板块（用于"受影响板块"） */
function sectorsOf(item) {
  const out = new Set();
  for (const t of item.tickers || []) {
    const s = SECTOR_OF[t] || SECTOR_OF[t.replace('$', '')];
    if (s) out.add(s);
  }
  if (!out.size) {
    const name = (item.raw || '') + ' ' + item.title;
    for (const [re, s] of NAME_SECTOR) { if (re.test(name)) { out.add(s); break; } }
  }
  return [...out];
}

function analyze(item) {
  const text = item.title + ' ' + (item.summary || '');
  let hits = EV.filter((e) => !(e.skipIf && e.skipIf.test(text)) && e.re.test(text))
    .map((e) => (e.flipIf && e.flipIf.test(text) ? { ...e, dir: -e.dir, flipped: true } : e));
  // 同一标题里涨跌同时出现（如"看涨预期跌至新低"）方向不可判定，两条都丢弃
  if (hits.some((h) => h.id === 'moveUp') && hits.some((h) => h.id === 'moveDown')) {
    hits = hits.filter((h) => h.id !== 'moveUp' && h.id !== 'moveDown');
  }
  if (item.kind === 'halt') {
    hits = [{ id: 'haltx', label: '交易停牌', dir: -1, w: 2, scope: 'stock', horizon: '1日-1周',
      chain: ['停牌多因待披露重大信息或波动异常', '复牌后波动通常放大'], bull: [], bear: [], watch: ['复牌时间', '停牌原因公告'] }].concat(hits);
  }
  hits.sort((a, b) => b.w - a.w);
  let top = hits.slice(0, 4);

  const secs = sectorsOf(item);
  // 重点板块加权：半导体 / AI 相关，事件权重放大（只放大板块与个股级事件，宏观事件不动）
  const focus = FOCUS.filter((f) => f.re.test(text + ' ' + (item.tickers || []).join(' ')));
  if (focus.length) {
    const mult = Math.max(...focus.map((f) => f.mult));
    top = top.map((e) => ({ ...e, w: +((e.w) * (e.scope === 'sector' || e.scope === 'stock' ? mult : 1)).toFixed(1) }));
  }

  const an = {
    events: top.map((e) => ({ id: e.id, label: e.label, dir: e.dir, w: e.w })),
    dir: 'neutral', net: 0, strength: 0, scope: 'stock', horizon: '1日',
    chain: [], bull: [], bear: [], watch: [], confidence: 25,
    line: '', basis: '事件规则推演（不含媒体观点）',
  };

  if (!top.length) {
    an.line = '未识别到明确的定价事件，属信息型消息';
    return an;
  }

  let net = 0, pos = 0, neg = 0;
  for (const e of top) {
    net += e.dir * e.w;
    if (e.dir > 0) pos = Math.max(pos, e.w);
    if (e.dir < 0) neg = Math.max(neg, e.w);
  }
  an.net = net;

  const maxW = top[0].w;
  const hasBoth = pos >= 2 && neg >= 2 && Math.abs(net) < 3;
  an.dir = hasBoth ? 'mixed' : net > 0 ? 'bull' : net < 0 ? 'bear' : 'mixed';
  an.strength = Math.abs(net) >= 5 || maxW >= 3 ? 3 : Math.abs(net) >= 2 || maxW >= 2 ? 2 : 1;
  an.scope = top.some((e) => e.scope === 'market') && top[0].w >= 2 ? 'market' : (top[0].scope || 'stock');
  an.horizon = top[0].horizon || '1日';

  const chain = [], bull = new Set(), bear = new Set(), watch = new Set();
  for (const e of top) {
    for (const c of e.chain || []) if (chain.length < 6 && !chain.includes(c)) chain.push(c);
    for (const s of e.bull || []) bull.add(s);
    for (const s of e.bear || []) bear.add(s);
    for (const w of e.watch || []) watch.add(w);
  }
  // 重点板块专属传导链与观察点
  for (const f of focus) {
    if (chain.length < 6 && !chain.includes(f.chain)) chain.push(f.chain);
    for (const w of f.watch || []) watch.add(w);
  }
  // 把这条新闻自身所在板块挂到对应一侧
  if (an.dir !== 'mixed' && secs.length) {
    if (an.dir === 'bull') secs.forEach((s) => bull.add(s));
    else secs.forEach((s) => bear.add(s));
  }
  an.chain = chain.slice(0, 5);
  an.bull = [...bull].slice(0, 5);
  an.bear = [...bear].slice(0, 5);
  an.watch = [...watch].slice(0, 4);

  const hasNum = /\d+(\.\d+)?\s*(%|亿|万|billion|million|bps)/i.test(text);
  an.confidence = Math.min(90, 42 + Math.min(top.length, 2) * 12 + (item.tier === 1 ? 10 : 0) + (hasNum ? 8 : 0) + (top[0].w === 3 ? 8 : 0));

  const dirTxt = an.dir === 'bull' ? '偏多' : an.dir === 'bear' ? '偏空' : '双向影响';
  an.line = `${top.map((e) => e.label.replace('（观点类）', '')).join(' + ')} → ${dirTxt}（${an.strength === 3 ? '强' : an.strength === 2 ? '中' : '弱'}，${an.scope === 'market' ? '大盘' : an.scope === 'sector' ? '板块' : '个股'}${focus.length ? '·' + focus.map((f) => f.label).join('/') : ''}）`;
  return an;
}

/* 客观校准：消息发布后指数实际走了多少 */
function reactionOf(item) {
  const h = state.idxHist;
  if (h.length < 2) return null;
  if (Date.now() - item.ts > 3 * 24 * 3600e3) return null;
  let base = null;
  for (const x of h) { if (x.ts >= item.ts && x.spx > 0) { base = x; break; } }
  if (!base) return null;
  const last = h[h.length - 1];
  if (!(last.spx > 0) || last.ts - base.ts < 3 * 60e3) return null;
  return {
    spx: +(((last.spx - base.spx) / base.spx) * 100).toFixed(2),
    ndx: base.ndx > 0 ? +(((last.ndx - base.ndx) / base.ndx) * 100).toFixed(2) : null,
    mins: Math.round((last.ts - item.ts) / 60000),
  };
}

/* ─────────────────────────── 数据源 ─────────────────────────── */

const SEC_HDR = { 'User-Agent': 'USEquityNews/1.0 (contact: news@example.com)', Accept: 'application/atom+xml,application/xml,text/xml' };

const SOURCES = [
  {
    id: 'sec', name: 'SEC 公告', short: 'SEC', tier: 1, lang: 'en', kind: 'filing', interval: 20000, color: '#f59e0b',
    async fetch() {
      const xml = await httpGet('https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=8-K&company=&dateb=&owner=include&count=40&output=atom', { headers: SEC_HDR });
      return parseAtom(xml).map((e) => {
        // title: "8-K - Apple Inc. (0000320193) (Filer)"
        const m = e.title.match(/^([0-9A-Z][0-9A-Z\-\/ ]*?)\s+-\s+(.+?)\s*\((\d{10})\)/);
        const form = m ? m[1].trim() : '8-K';
        const company = m ? m[2].trim() : e.title;
        return {
          title: `【${form}】${company} 向 SEC 提交 ${form} 文件`,
          summary: `美国证券交易委员会（SEC）最新披露：${company}（CIK ${m ? m[3] : '-'}）提交 ${form} 表格${form === '8-K' ? '，属于对投资者有重大影响的临时披露事项' : ''}。`,
          url: e.link,
          ts: toMs(e.pubDate),
          tickers: [],
          raw: company,
        };
      });
    },
  },
  {
    id: 'gnw', name: 'GlobeNewswire', short: 'GNW', tier: 1, lang: 'en', kind: 'press', interval: 20000, color: '#22c55e',
    async fetch() {
      const xml = await httpGet('https://www.globenewswire.com/RssFeed/orgclass/1/feedTitle/GlobeNewswire%20-%20All%20News');
      return parseRss(xml)
        .filter((e) => relevantNews(e.title, e.desc))
        .map((e) => ({ title: e.title, summary: trim(e.desc, 320), url: e.link, ts: toMs(e.pubDate), tickers: [] }));
    },
  },
  {
    id: 'prn', name: 'PR Newswire', short: 'PRN', tier: 1, lang: 'en', kind: 'press', interval: 30000, color: '#38bdf8',
    async fetch() {
      const xml = await httpGet('https://www.prnewswire.com/rss/news-releases-list.rss');
      return parseRss(xml)
        .filter((e) => TICKER_SIGNAL.test(e.title + ' ' + e.desc) || /earnings|financial results|acquisition|merger|fda|offering|dividend|guidance|contract|award|bankrupt|recall|investigation|lawsuit|stake|buyback|ipo|spac|clinical|approval|partnership|joint venture/i.test(e.title))
        .map((e) => ({ title: e.title, summary: trim(e.desc, 320), url: e.link, ts: toMs(e.pubDate), tickers: [] }));
    },
  },
  {
    id: 'fed', name: '美联储', short: 'FED', tier: 1, lang: 'en', kind: 'paper', interval: 60000, color: '#f472b6',
    async fetch() {
      const xml = await httpGet('https://www.federalreserve.gov/feeds/press_all.xml');
      // 只保留对市场有意义的内容：FOMC/货币政策/监管资本/压力测试，滤掉例行银行牌照批复与执法通报
      const KEEP = /FOMC|monetary policy|interest rate|discount rate|Powell|stress test|capital|countercyclical|financial stability|supervisory|statement|minutes of the Federal Open/i;
      const DROP = /approval of (an? )?application|orders? on banking|enforcement action|termination of enforcement|survey of|revised tentative schedule|pricing, effective|extends comment period/i;
      return parseRss(xml)
        .filter((e) => KEEP.test(e.title) && !DROP.test(e.title))
        .map((e) => ({ title: '美联储：' + e.title, summary: trim(e.desc, 320), url: e.link, ts: toMs(e.pubDate), tickers: [] }));
    },
  },
  {
    id: 'fda', name: 'FDA', short: 'FDA', tier: 1, lang: 'en', kind: 'paper', interval: 120000, color: '#fb923c',
    async fetch() {
      const xml = await httpGet('https://www.fda.gov/about-fda/contact-fda/stay-informed/rss-feeds/press-releases/rss.xml');
      return parseRss(xml).slice(0, 25).map((e) => ({ title: 'FDA：' + e.title, summary: trim(e.desc, 300), url: e.link, ts: toMs(e.pubDate), tickers: [] }));
    },
  },
  {
    id: 'bea', name: 'BEA 经济分析局', short: 'BEA', tier: 1, lang: 'en', kind: 'paper', interval: 180000, color: '#fbbf24',
    async fetch() {
      const xml = await httpGet('https://www.bea.gov/rss/rss.xml');
      return parseRss(xml).slice(0, 20).map((e) => ({ title: 'BEA：' + e.title, summary: trim(e.desc, 300), url: e.link, ts: toMs(e.pubDate), tickers: [] }));
    },
  },
  {
    id: 'halt', name: '纳斯达克停牌', short: 'HALT', tier: 1, lang: 'en', kind: 'halt', interval: 30000, color: '#ef4444',
    async fetch() {
      const xml = await httpGet('https://www.nasdaqtrader.com/rss.aspx?feed=tradehalts');
      return parseRss(xml).slice(0, 12).map((e) => {
        const sym = (e.title.match(/HALT:?\s*([A-Z.\-]{1,6})/i) || [])[1] || '';
        return {
          title: `⛔ 交易停牌 ${sym} — ${trim(e.desc, 120)}`,
          summary: '纳斯达克交易停牌（Trading Halt）实时通告，通常因重大信息待披露、波动异常或监管要求。',
          url: 'https://www.nasdaqtrader.com/rss.aspx?feed=tradehalts',
          ts: toMs(e.pubDate), tickers: sym ? [sym] : [],
        };
      });
    },
  },
  {
    id: 'bz', name: 'Benzinga', short: 'BZ', tier: 2, lang: 'en', kind: 'news', interval: 45000, color: '#60a5fa',
    async fetch() {
      const xml = await httpGet('https://www.benzinga.com/feed');
      return parseRss(xml).slice(0, 40)
        .filter((e) => relevantNews(e.title, e.desc))
        .map((e) => ({ title: e.title, summary: trim(e.desc, 260), url: e.link, ts: toMs(e.pubDate), tickers: [] }));
    },
  },
  {
    id: 'sa', name: 'Seeking Alpha', short: 'SA', tier: 2, lang: 'en', kind: 'news', interval: 40000, color: '#34d399',
    async fetch() {
      const xml = await httpGet('https://seekingalpha.com/market_currents.xml');
      return parseRss(xml).slice(0, 40)
        .filter((e) => relevantNews(e.title, e.desc))
        .map((e) => ({ title: e.title, summary: trim(e.desc, 240), url: e.link, ts: toMs(e.pubDate), tickers: [] }));
    },
  },
  {
    id: 'wsj', name: '华尔街日报', short: 'WSJ', tier: 2, lang: 'en', kind: 'news', interval: 60000, color: '#94a3b8',
    async fetch() {
      const [a, b] = await Promise.all([
        httpGet('https://feeds.a.dj.com/rss/RSSMarketsMain.xml').catch(() => ''),
        httpGet('https://feeds.a.dj.com/rss/WSJcomUSBusiness.xml').catch(() => ''),
      ]);
      return [...parseRss(a), ...parseRss(b)].slice(0, 40)
        .filter((e) => relevantNews(e.title, e.desc))
        .map((e) => ({ title: e.title, summary: trim(e.desc, 260), url: e.link, ts: toMs(e.pubDate), tickers: [] }));
    },
  },
  {
    id: 'cnbc', name: 'CNBC', short: 'CNBC', tier: 2, lang: 'en', kind: 'news', interval: 60000, color: '#e879f9',
    async fetch() {
      const ids = [100003114, 15839069, 19854910, 10000115];
      const parts = await Promise.all(ids.map((id) => httpGet(`https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=${id}`).catch(() => '')));
      return parts.flatMap((x) => parseRss(x)).slice(0, 60)
        .filter((e) => relevantNews(e.title, e.desc))
        .map((e) => ({ title: e.title, summary: trim(e.desc, 260), url: e.link, ts: toMs(e.pubDate), tickers: [] }));
    },
  },
  {
    id: 'mw', name: 'MarketWatch', short: 'MW', tier: 2, lang: 'en', kind: 'news', interval: 60000, color: '#facc15',
    async fetch() {
      const xml = await httpGet('https://feeds.content.dowjones.io/public/rss/mw_topstories');
      return parseRss(xml).slice(0, 40)
        .filter((e) => relevantNews(e.title, e.desc))
        .map((e) => ({ title: e.title, summary: trim(e.desc, 260), url: e.link, ts: toMs(e.pubDate), tickers: [] }));
    },
  },
  {
    id: 'jin10', name: '金十数据', short: '金十', tier: 3, lang: 'zh', kind: 'wire', interval: 12000, color: '#f97316',
    async fetch() {
      const txt = await httpGet('https://flash-api.jin10.com/get_flash_list?channel=-8200&vip=1', {
        headers: { 'x-app-id': 'bVBF4FyRTn5NJF5n', 'x-version': '1.0.0', Referer: 'https://www.jin10.com/' },
      });
      const j = JSON.parse(txt);
      return (j.data || []).map((x) => {
        const d = x.data || {};
        const title = stripHtml(d.title || '');
        const content = stripHtml(d.content || '');
        if (!title && !content) return null;
        return {
          title: title || trim(content, 90),
          summary: trim(title ? content : '', 300),
          url: d.link || 'https://www.jin10.com/',
          ts: cnTime((x.time || '').replace('T', ' ').slice(0, 19)),
          tickers: [],
          important: x.important === 1,
        };
      }).filter(Boolean);
    },
  },
  {
    id: 'em', name: '东方财富', short: '东财', tier: 3, lang: 'zh', kind: 'wire', interval: 15000, color: '#ef4444',
    async fetch() {
      const txt = await httpGet('https://newsapi.eastmoney.com/kuaixun/v1/getlist_102_ajaxResult_50_1_.html');
      const j = JSON.parse(txt.replace(/^var ajaxResult=/, '').replace(/;?\s*$/, ''));
      return (j.LivesList || []).map((x) => ({
        title: stripHtml(x.title),
        summary: trim(stripHtml(x.digest), 300),
        url: x.url_m || x.url_w || '',
        ts: cnTime(x.showtime),
        tickers: [],
        important: false,
      }));
    },
  },
  {
    id: 'ths', name: '同花顺', short: '同花顺', tier: 3, lang: 'zh', kind: 'wire', interval: 15000, color: '#22c55e',
    async fetch() {
      const txt = await httpGet('https://news.10jqka.com.cn/tapp/news/push/stock/?page=1&tag=&track=website');
      const j = JSON.parse(txt);
      return (j.data?.list || []).map((x) => ({
        title: stripHtml(x.title),
        summary: trim(stripHtml(x.digest), 300),
        url: x.url || x.shareUrl || '',
        ts: toMs(x.ctime),
        tickers: [],
        important: false,
      }));
    },
  },
  {
    id: 'futu', name: '富途牛牛', short: '富途', tier: 3, lang: 'zh', kind: 'wire', interval: 20000, color: '#38bdf8',
    async fetch() {
      const txt = await httpGet('https://news.futunn.com/news-site-api/main/get-flash-list?pageSize=20&lang=0');
      const j = JSON.parse(txt);
      return (j.data?.data?.news || []).map((x) => {
        const content = stripHtml(x.content || '');
        const tickers = (x.quote || []).map((q) => String(q.symbol || '').replace(/\.US$/, '')).filter(Boolean);
        return {
          title: stripHtml(x.title || '') || trim(content, 90),
          summary: trim(content, 320),
          url: x.detailUrl || '',
          ts: toMs(x.time),
          tickers,
          important: x.level === 1,
        };
      });
    },
  },
  {
    id: 'sina', name: '新浪财经', short: '新浪', tier: 3, lang: 'zh', kind: 'wire', interval: 20000, color: '#f59e0b',
    async fetch() {
      const txt = await httpGet('https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=20&zhibo_id=152&tag_id=0&dire=f&dpc=1');
      const j = JSON.parse(txt);
      return (j.result?.data?.feed?.list || []).map((x) => {
        const raw = stripHtml(x.rich_text || '');
        const m = raw.match(/^【([^】]{4,40})】([\s\S]*)$/);
        const tickers = [];
        try { for (const s of JSON.parse(x.ext || '{}').stocks || []) if (s.symbol) tickers.push(s.key); } catch {}
        return {
          title: m ? m[1] : trim(raw, 90),
          summary: m ? trim(m[2], 320) : '',
          url: x.docurl || 'https://finance.sina.com.cn/7x24/',
          ts: cnTime(x.create_time),
          tickers: [],
          important: false,
        };
      });
    },
  },
];

/* ─────────────────────────── 存储 & 去重 ─────────────────────────── */

const state = {
  items: [],
  bySig: new Map(),
  byUrl: new Map(),
  seq: 0,
  dirty: true,
  warm: false,
  clients: new Set(),
  indices: null,
  indicesAt: 0,
  idxHist: [],
  startedAt: Date.now(),
  counts: {},
};

function sigOf(s) {
  return String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 110);
}

function sim(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = new Set(a.slice(0, 400).match(/[\u4e00-\u9fa5]{2}|[a-z0-9]{2,}/gi) || []);
  const B = new Set(b.slice(0, 400).match(/[\u4e00-\u9fa5]{2}|[a-z0-9]{2,}/gi) || []);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

function pushItem(src, raw) {
  if (!raw || !raw.title || !raw.title.trim()) return;
  if (!raw.ts || raw.ts <= 0) return;
  if (src.lang === 'zh' && !zhRelevant(raw.title, raw.summary)) return;
  // RSS 描述里常带 HTML 片段，统一清掉，避免正文裸露标签
  if (/<[a-z\/!]/i.test(raw.title || '')) raw.title = stripHtml(raw.title);
  if (/<[a-z\/!]/i.test(raw.summary || '') || /&[a-z]+;|&#\d+;/i.test(raw.summary || '')) raw.summary = stripHtml(raw.summary);
  if (raw.ts > Date.now() + 10 * 60e3) raw.ts = Date.now();
  raw.title = trim(raw.title, 220);
  const item = {
    seq: ++state.seq,
    ts: raw.ts,
    title: raw.title,
    summary: raw.summary || '',
    url: raw.url || '',
    src: src.id,
    srcName: src.name,
    short: src.short,
    color: src.color,
    tier: src.tier,
    lang: src.lang,
    kind: src.kind,
    tickers: raw.tickers && raw.tickers.length ? raw.tickers : extractTickers(raw.title + ' ' + (raw.summary || '')),
    sources: [src.short],
  };
  scoreOf(item);
  if (raw.important) { item.score = Math.min(item.score + 20, 100); item.impact = 'high'; }
  item.an = analyze(item);

  const sig = sigOf(item.title);
  const urlKey = item.url ? item.url.split('?')[0] : '';

  let dup = state.bySig.get(sig);
  if (!dup && urlKey) dup = state.byUrl.get(urlKey);
  if (!dup) {
    const recent = state.items.slice(-260);
    for (let i = recent.length - 1; i >= 0; i--) {
      const c = recent[i];
      if (c.lang !== item.lang) continue;
      if (Math.abs(c.ts - item.ts) > 12 * 3600e3) continue;
      if (sim(c.title, item.title) >= 0.8) { dup = c; break; }
    }
  }

  if (dup) {
    if (!dup.sources.includes(src.short)) dup.sources.push(src.short);
    if (item.summary.length > dup.summary.length + 20) dup.summary = item.summary;
    if (item.ts < dup.ts) dup.ts = item.ts;
    dup.tickers = [...new Set([...dup.tickers, ...item.tickers])].slice(0, 6);
    if (item.impact === 'high') dup.impact = 'high';
    dup.score = Math.max(dup.score, item.score);
    if (!dup.url && item.url) dup.url = item.url;
    state.dirty = true;
    return;
  }

  state.items.push(item);
  state.bySig.set(sig, item);
  if (urlKey) state.byUrl.set(urlKey, item);
  state.counts[src.id] = (state.counts[src.id] || 0) + 1;
  state.dirty = true;

  if (state.warm && item.ts > Date.now() - 120e3) {
    broadcast('news', { items: [item] });
  }

  if (state.items.length > 1400) {
    const drop = state.items.splice(0, state.items.length - 1200);
    for (const d of drop) {
      const s = sigOf(d.title);
      if (state.bySig.get(s) === d) state.bySig.delete(s);
      const u = d.url ? d.url.split('?')[0] : '';
      if (u && state.byUrl.get(u) === d) state.byUrl.delete(u);
    }
  }
}

function sorted() {
  if (state.dirty) {
    state.items.sort((a, b) => b.ts - a.ts || b.seq - a.seq);
    state.dirty = false;
  }
  return state.items;
}

/* ─────────────────────────── 轮询 ─────────────────────────── */

const statuses = {};

function startPoller(src) {
  statuses[src.id] = { id: src.id, name: src.name, ok: 0, fail: 0, lastAt: 0, lastErr: '', interval: src.interval, count: 0 };
  const run = async () => {
    const st = statuses[src.id];
    try {
      const list = await src.fetch();
      for (const raw of list) pushItem(src, raw);
      st.ok++; st.lastAt = Date.now(); st.lastErr = ''; st.fail = 0;
    } catch (e) {
      st.fail++; st.lastErr = String(e.message || e).slice(0, 100);
      if (st.fail <= 2) log(`poll fail ${src.id}: ${st.lastErr}`);
    }
    st.count = state.counts[src.id] || 0;
    const wait = st.fail ? Math.min(src.interval * (1 + st.fail * 2), 180000) : src.interval;
    setTimeout(run, wait);
  };
  run();
}

const IDX_MAP = { DJIA: '道琼斯', NDX: '纳斯达克', SPX: '标普500' };

async function idxFromEastmoney() {
  const txt = await httpGet('https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&secids=100.DJIA,100.NDX,100.SPX&fields=f2,f3,f4,f12,f14', { timeout: 9000 });
  const j = JSON.parse(txt);
  const diff = j?.data?.diff || [];
  if (!diff.length) throw new Error('empty');
  return diff.map((d) => ({ code: d.f12, name: IDX_MAP[d.f12] || d.f14, price: d.f2, change: d.f4, pct: d.f3 }));
}

// 新浪美股（境外可访问，国内也快），字段：名称,现价,涨跌幅,时间,涨跌额,昨收,...
async function idxFromSina() {
  const txt = await httpGet('https://hq.sinajs.cn/list=gb_dji,gb_ixic,gb_inx', {
    timeout: 9000, headers: { Referer: 'https://finance.sina.com.cn' },
  });
  const map = { gb_dji: 'DJIA', gb_ixic: 'NDX', gb_inx: 'SPX' };
  const out = [];
  for (const line of txt.split('\n')) {
    const m = line.match(/hq_str_(\w+)="([^"]*)"/);
    if (!m || !m[2]) continue;
    const code = map[m[1]];
    if (!code) continue;
    const f = m[2].split(',');
    const price = parseFloat(f[1]);
    const pct = parseFloat(f[2]);
    if (!(price > 0) || !Number.isFinite(pct)) continue;
    out.push({ code, name: IDX_MAP[code], price, change: parseFloat(f[4]) || 0, pct });
  }
  if (!out.length) throw new Error('empty');
  return out;
}

// 腾讯美股：v_usDJI="200~名称~代码~现价~昨收~今开~..."
async function idxFromTencent() {
  const txt = await httpGet('https://qt.gtimg.cn/q=usDJI,usIXIC,usINX', { timeout: 9000 });
  const map = { usDJI: 'DJIA', usIXIC: 'NDX', usINX: 'SPX' };
  const out = [];
  for (const line of txt.split('\n')) {
    const m = line.match(/v_(\w+)="([^"]*)"/);
    if (!m) continue;
    const code = map[m[1]];
    if (!code) continue;
    const f = m[2].split('~');
    const price = parseFloat(f[3]);
    const prev = parseFloat(f[4]);
    if (!(price > 0)) continue;
    const pct = prev > 0 ? ((price - prev) / prev) * 100 : 0;
    out.push({ code, name: IDX_MAP[code], price, change: +(price - prev).toFixed(2), pct: +pct.toFixed(2) });
  }
  if (!out.length) throw new Error('empty');
  return out;
}

async function refreshIndices() {
  try {
    let list = null, err = '';
    for (const fn of [idxFromEastmoney, idxFromSina, idxFromTencent]) {
      try { list = await fn(); if (list && list.length) break; } catch (e) { err = e.message; list = null; }
    }
    if (!list || !list.length) throw new Error('all index sources failed: ' + err);
    const order = ['DJIA', 'NDX', 'SPX'];
    list.sort((a, b) => order.indexOf(a.code) - order.indexOf(b.code));
    state.indices = list;
    state.indicesAt = Date.now();
    // 记录指数历史，用于"消息发布后大盘实际反应"的客观校准
    const g = (code) => { const x = state.indices.find((d) => d.code === code); return x && x.price > 0 ? x.price : 0; };
    const snap = { ts: state.indicesAt, dji: g('DJIA'), ndx: g('NDX'), spx: g('SPX') };
    if (snap.spx > 0) {
      const prev = state.idxHist[state.idxHist.length - 1];
      if (!prev || snap.ts - prev.ts > 15000) state.idxHist.push(snap);
      if (state.idxHist.length > 3000) state.idxHist.splice(0, state.idxHist.length - 3000);
    }
    broadcast('indices', { indices: state.indices, at: state.indicesAt });
  } catch (e) { /* 静默 */ }
}

/* ─────────────────────────── SSE ─────────────────────────── */

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of state.clients) {
    try { res.write(payload); } catch { state.clients.delete(res); }
  }
}

/* ─────────────────────────── HTTP ─────────────────────────── */

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

function json(res, obj, code = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}

const TAB_TEST = {
  all: () => true,
  view: (i) => i.an && i.an.dir !== 'neutral' && i.an.strength >= 2,
  first: (i) => i.lang === 'en' && i.tier <= 2,
  filing: (i) => i.kind === 'filing' || i.kind === 'halt',
  zh: (i) => i.lang === 'zh',
  hot: (i) => i.impact === 'high',
  macro: (i) => i.tags.includes('宏观') || i.tags.includes('政策') || i.kind === 'paper',
};

function handleFeed(url, res) {
  const tab = url.searchParams.get('tab') || 'all';
  const since = Number(url.searchParams.get('since') || 0);
  const before = Number(url.searchParams.get('before') || 0);
  const limit = Math.min(Number(url.searchParams.get('limit') || 40), 100);
  const q = (url.searchParams.get('q') || '').trim().toLowerCase();
  const ticker = (url.searchParams.get('ticker') || '').trim().toUpperCase();

  const test = TAB_TEST[tab] || TAB_TEST.all;
  let list = sorted().filter((i) => test(i));
  if (since) list = list.filter((i) => i.seq > since);
  if (before) list = list.filter((i) => i.ts < before);
  if (q) list = list.filter((i) => (i.title + ' ' + i.summary).toLowerCase().includes(q));
  if (ticker) list = list.filter((i) => i.tickers.some((t) => t.replace('$', '').toUpperCase() === ticker));

  const page = list.slice(0, limit).map((i) => {
    const an = i.an || analyze(i);
    return {
      seq: i.seq, ts: i.ts, title: i.title, summary: i.summary, url: i.url,
      src: i.src, srcName: i.srcName, short: i.short, color: i.color,
      tier: i.tier, lang: i.lang, kind: i.kind, tickers: i.tickers, sources: i.sources,
      score: i.score, impact: i.impact, tags: i.tags, sentiment: i.sentiment,
      an, rx: reactionOf(i),
    };
  });
  json(res, {
    items: page,
    serverTime: Date.now(),
    lastSeq: state.seq,
    total: list.length,
    hasMore: list.length > limit,
    counts: { all: state.items.length, high: state.items.filter((i) => i.impact === 'high').length },
  });
}

const transCache = new Map();

async function translate(text) {
  text = trim(text, 480);
  if (!text) return '';
  if (transCache.has(text)) return transCache.get(text);
  const out = await httpGet('https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) + '&langpair=en|zh-CN', { timeout: 12000 });
  const j = JSON.parse(out);
  let t = j?.responseData?.translatedText || '';
  if (!t || /MYMEMORY WARNING|QUOTA|INVALID/i.test(t)) t = '';
  if (t) {
    t = decodeEntities(t).replace(/&#39;/g, "'");
    transCache.set(text, t);
    if (transCache.size > 600) transCache.delete(transCache.keys().next().value);
  }
  return t;
}

async function handleTranslate(req, res) {
  let body = '';
  for await (const chunk of req) body += chunk;
  let text = '';
  try { text = JSON.parse(body || '{}').text || ''; } catch { text = ''; }
  if (!text) return json(res, { ok: false, zh: '' });
  try {
    const zh = await translate(text);
    json(res, { ok: !!zh, zh });
  } catch (e) {
    json(res, { ok: false, zh: '', error: String(e.message).slice(0, 80) });
  }
}

function handleSSE(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  res.write('retry: 3000\n\n');
  res.write(`event: hello\ndata: ${JSON.stringify({ lastSeq: state.seq, serverTime: Date.now(), indices: state.indices })}\n\n`);
  state.clients.add(res);
  const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 20000);
  req.on('close', () => { clearInterval(hb); state.clients.delete(res); });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;

  try {
    if (p === '/api/feed') return handleFeed(url, res);
    if (p === '/api/indices') return json(res, { indices: state.indices, at: state.indicesAt });
    if (p === '/api/stream') return handleSSE(req, res);
    if (p === '/api/translate' && req.method === 'POST') return handleTranslate(req, res);
    if (p === '/api/status') return json(res, {
      uptime: Math.round((Date.now() - state.startedAt) / 1000),
      items: state.items.length, seq: state.seq, clients: state.clients.size, warm: state.warm,
      sources: Object.values(statuses).sort((a, b) => a.id.localeCompare(b.id)),
    });
    if (p === '/api/health') return json(res, { ok: true });

    // static
    let rel = p === '/' ? '/index.html' : decodeURIComponent(p);
    if (rel.includes('..')) return json(res, { error: 'bad path' }, 400);
    const file = path.join(PUB, rel);
    try {
      const st = await stat(file);
      if (!st.isFile()) throw new Error('not file');
      const buf = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': rel === '/index.html' ? 'no-cache' : 'public, max-age=3600' });
      return res.end(buf);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
  } catch (e) {
    json(res, { error: String(e.message || e) }, 500);
  }
});

/* ─────────────────────────── 启动 ─────────────────────────── */

for (const src of SOURCES) startPoller(src);
refreshIndices();
setInterval(refreshIndices, 30000);

setTimeout(() => {
  state.warm = true;
  log(`warm-up done: ${state.items.length} items, ${state.seq} seq`);
}, 12000);

server.listen(PORT, '0.0.0.0', () => {
  log(`美股一线 running: http://127.0.0.1:${PORT}`);
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) log(`局域网访问: http://${a.address}:${PORT}  (${name})`);
    }
  }
  log(`sources: ${SOURCES.length} (一手 ${SOURCES.filter((s) => s.tier === 1).length} / 媒体 ${SOURCES.filter((s) => s.tier === 2).length} / 中文 ${SOURCES.filter((s) => s.tier === 3).length})`);
});
