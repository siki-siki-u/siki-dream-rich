const kis = require('../lib/kis');

// ── 한국투자증권(KIS) Open API: 실전투자 계좌 보유종목 ──
async function handleKisHoldings(req, res) {
  var cano = process.env.KIS_CANO;
  var prdtCd = process.env.KIS_ACNT_PRDT_CD;
  if (!cano || !prdtCd) return res.status(400).json({ error: 'KIS_CANO / KIS_ACNT_PRDT_CD 환경변수가 없어요' });
  var body = await kis.inquireBalance(cano, prdtCd);
  var holdings = (body.output1 || []).filter(function(it) { return Number(it.hldg_qty) > 0; }).map(function(it) {
    return {
      name: it.prdt_name, code: it.pdno, qty: Number(it.hldg_qty),
      price: Number(it.prpr), evalAmt: Number(it.evlu_amt),
      plAmt: Number(it.evlu_pfls_amt), plRate: Number(it.evlu_pfls_rt) / 100,
    };
  });
  var summary = (body.output2 && body.output2[0]) || {};
  res.json({
    result: {
      items: holdings,
      totalEvalAmt: Number(summary.tot_evlu_amt || 0),
      cashAmt: Number(summary.dnca_tot_amt || 0),
      totalPlAmt: Number(summary.evlu_pfls_smtl_amt || 0),
    },
  });
}

// ── 한국투자증권(KIS) 주요 지수·금리·환율 (코드는 2026-12 실제 응답으로 확인) ──
var KIS_INDEX = [
  { group: '국내',   id: 'kospi',   name: '코스피',              div: 'U', code: '0001' },
  { group: '국내',   id: 'kosdaq',  name: '코스닥',              div: 'U', code: '1001' },
  { group: '국내',   id: 'kospi200',name: '코스피 200',          div: 'U', code: '2001' },
  { group: '미국',   id: 'spx',     name: 'S&P 500',            div: 'N', code: 'SPX' },
  { group: '미국',   id: 'comp',    name: '나스닥 종합',          div: 'N', code: 'COMP' },
  { group: '미국',   id: 'ndx',     name: '나스닥 100',          div: 'N', code: 'NDX' },
  { group: '미국',   id: 'dji',     name: '다우존스',             div: 'N', code: '.DJI' },
  { group: '미국',   id: 'sox',     name: '필라델피아 반도체',     div: 'N', code: 'SOX' },
  { group: '미국',   id: 'vix',     name: 'VIX 공포지수',         div: 'N', code: 'VIX' },
  { group: '금리',   id: 'us10y',   name: '미국 10년물',          div: 'I', code: 'Y0202', rate: true },
  { group: '금리',   id: 'us30y',   name: '미국 30년물',          div: 'I', code: 'Y0201', rate: true },
  { group: '금리',   id: 'us1y',    name: '미국 1년물',           div: 'I', code: 'Y0203', rate: true },
  { group: '금리',   id: 'kr3y',    name: '국고채 3년',           div: 'I', code: 'Y0101', rate: true },
  { group: '금리',   id: 'jp10y',   name: '일본 10년물',          div: 'I', code: 'Y0207', rate: true },
  { group: '환율',   id: 'usdkrw',  name: '원/달러',              div: 'X', code: 'FX@KRW' },
  { group: '환율',   id: 'usdjpy',  name: '엔/달러',              div: 'X', code: 'FX@JPY' },
  { group: '아시아', id: 'nikkei',  name: '닛케이 225',           div: 'N', code: 'JP#NI225' },
  { group: '아시아', id: 'shanghai',name: '상해종합',             div: 'N', code: 'SHANG' },
  { group: '아시아', id: 'hscei',   name: '홍콩 H지수',           div: 'N', code: 'HSCE' },
];

async function handleKisIndex(req, res) {
  var items = [];
  // KIS 초당 호출 제한 때문에 3개씩 나눠서 조회
  for (var i = 0; i < KIS_INDEX.length; i += 3) {
    var chunk = KIS_INDEX.slice(i, i + 3);
    var got = await Promise.all(chunk.map(async function(it) {
      try {
        var q = it.div === 'U' ? await kis.domesticIndex(it.code, 45) : await kis.overseasIndex(it.div, it.code, 45);
        if (!q.price) throw new Error('값 없음');
        return { id: it.id, group: it.group, name: it.name, rate: !!it.rate, price: q.price, change: q.change, changeP: q.changeP,
          date: q.hist.length ? q.hist[q.hist.length - 1].d : null, hist: q.hist.map(function(h) { return h.v; }) };
      } catch (e) {
        return { id: it.id, group: it.group, name: it.name, rate: !!it.rate, error: e.message };
      }
    }));
    items = items.concat(got);
  }
  // 1분간 CDN 캐시 — 여러 기기/새로고침이 KIS를 매번 때리지 않도록
  // 실패가 섞인 응답은 캐시하지 않음
  var hasErr = items.some(function(x) { return x.error; });
  res.setHeader('Cache-Control', hasErr ? 'no-store' : 's-maxage=60, stale-while-revalidate=300');
  res.json({ source: 'KIS', at: new Date().toISOString(), items: items });
}

// 지수 1개 기간별 차트 (range: 1m 일봉, 3m 일봉, 1y 주봉, 5y 월봉 — KIS는 1회 최대 100개)
var KIS_RANGE = { '1m': { days: 32, p: 'D' }, '3m': { days: 95, p: 'D' }, '1y': { days: 370, p: 'W' }, '5y': { days: 1830, p: 'M' } };
async function handleKisChart(req, res) {
  var it = KIS_INDEX.find(function(x) { return x.id === req.query.id; });
  var rg = KIS_RANGE[req.query.range] || KIS_RANGE['3m'];
  if (!it) return res.status(400).json({ error: '알 수 없는 지수 id' });
  var q = it.div === 'U' ? await kis.domesticIndex(it.code, rg.days, rg.p) : await kis.overseasIndex(it.div, it.code, rg.days, rg.p);
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=900');
  res.json({ id: it.id, name: it.name, rate: !!it.rate, period: rg.p, price: q.price, change: q.change, changeP: q.changeP, hist: q.hist });
}

module.exports = async function(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (req.method === 'OPTIONS') return res.status(200).end();

  var action = (req.query && req.query.action) || '';
  try {
    if (action === 'kis-holdings') return await handleKisHoldings(req, res);
    if (action === 'kis-index') return await handleKisIndex(req, res);
    if (action === 'kis-chart') return await handleKisChart(req, res);
    res.status(400).json({ error: 'action 파라미터 필요 (kis-holdings)' });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
};
