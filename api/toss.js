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

// 지수 1개 캔들 차트 (period: D 일봉, W 주봉, M 월봉, Y 년봉)
// KIS는 1회 최대 50개라 날짜를 거슬러 올라가며 여러 번 받아 이어붙임 (이동평균 120 계산용)
var KIS_PERIOD = { D: { win: 100, pages: 6 }, W: { win: 400, pages: 4 }, M: { win: 1600, pages: 3 }, Y: { win: 9500, pages: 1 } };
async function handleKisChart(req, res) {
  var it = KIS_INDEX.find(function(x) { return x.id === req.query.id; });
  var period = KIS_PERIOD[req.query.period] ? req.query.period : 'D';
  var cfg = KIS_PERIOD[period];
  if (!it) return res.status(400).json({ error: '알 수 없는 지수 id' });
  var q = null, all = {}, end = new Date();
  for (var pg = 0; pg < cfg.pages; pg++) {
    var r = it.div === 'U' ? await kis.domesticIndex(it.code, cfg.win, period, end) : await kis.overseasIndex(it.div, it.code, cfg.win, period, end);
    if (!q) q = r;
    if (!r.hist.length) break;
    r.hist.forEach(function(h) { all[h.d] = h; });
    var oldest = r.hist[0].d;
    end = new Date(Date.UTC(+oldest.slice(0, 4), +oldest.slice(4, 6) - 1, +oldest.slice(6, 8)) - 86400000 - 9 * 3600000);
    if (r.hist.length < 45) break; // 더 과거 데이터 없음 (KIS는 1회 최대 50개)
  }
  q.hist = Object.keys(all).sort().map(function(k) { return all[k]; });
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=900');
  res.json({ id: it.id, name: it.name, rate: !!it.rate, period: period, price: q.price, change: q.change, changeP: q.changeP, hist: q.hist });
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
