const kis = require('../lib/kis');
const https = require('https');

// ── 오너 확인: 브라우저가 보낸 Supabase 로그인 토큰을 Supabase에 직접 검증 ──
// user_metadata.role은 사용자가 스스로 바꿀 수 있는 값이라, 이메일 허용 목록과 둘 다 맞아야 통과
var SUPA_HOST = 'boyhppqnwtxedicxbfpz.supabase.co';
var SUPA_KEY = 'sb_publishable_Uh-YK_wDgAgQMO_CZwnyRw_SrRyQ-Tq';
var OWNER_EMAILS = ['yoonsik0926@naver.com', '96uzz@naver.com'];
function verifyOwner(req) {
  var auth = req.headers.authorization || '';
  if (!/^Bearer\s+\S+/.test(auth)) return Promise.resolve(false);
  return new Promise(function(resolve) {
    var r = https.request({ hostname: SUPA_HOST, path: '/auth/v1/user', method: 'GET', timeout: 6000,
      headers: { apikey: SUPA_KEY, Authorization: auth } }, function(res) {
      var c = []; res.on('data', function(x) { c.push(x); });
      res.on('end', function() {
        try {
          var u = JSON.parse(Buffer.concat(c).toString('utf8'));
          resolve(res.statusCode === 200 && u && OWNER_EMAILS.indexOf(String(u.email || '').toLowerCase()) !== -1 &&
            u.user_metadata && u.user_metadata.role === 'owner');
        } catch (e) { resolve(false); }
      });
    });
    r.on('error', function() { resolve(false); });
    r.on('timeout', function() { r.destroy(); resolve(false); });
    r.end();
  });
}

// ── 한국투자증권(KIS) Open API: 실전투자 계좌 보유종목 (오너 전용) ──
async function handleKisHoldings(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!(await verifyOwner(req))) return res.status(401).json({ error: '오너 로그인이 필요해요' });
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
  { group: '미국',   id: 'spx',     name: 'S&P 500',            div: 'N', code: 'SPX' },
  { group: '미국',   id: 'ndx',     name: '나스닥 100',          div: 'N', code: 'NDX' },
  { group: '미국',   id: 'dji',     name: '다우존스',             div: 'N', code: '.DJI' },
  { group: '미국',   id: 'sox',     name: '필라델피아 반도체',     div: 'N', code: 'SOX' },
  { group: '금리',   id: 'us10y',   name: '미국 10년물',          div: 'I', code: 'Y0202', rate: true },
  { group: '금리',   id: 'us30y',   name: '미국 30년물',          div: 'I', code: 'Y0201', rate: true },
  { group: '금리',   id: 'us1y',    name: '미국 1년물',           div: 'I', code: 'Y0203', rate: true },
  { group: '환율',   id: 'usdkrw',  name: '원/달러',              div: 'X', code: 'FX@KRW' },
];

async function handleKisIndex(req, res) {
  // 10개 동시 조회 (KIS 실전 계좌 초당 20건 — 넘치면 kis.quote가 잠깐 쉬고 재시도)
  var items = await Promise.all(KIS_INDEX.map(async function(it) {
    try {
      var q = it.div === 'U' ? await kis.domesticIndex(it.code, 45) : await kis.overseasIndex(it.div, it.code, 45);
      if (!q.price) throw new Error('값 없음');
      return { id: it.id, group: it.group, name: it.name, rate: !!it.rate, price: q.price, change: q.change, changeP: q.changeP,
        date: q.hist.length ? q.hist[q.hist.length - 1].d : null, hist: q.hist.map(function(h) { return h.v; }) };
    } catch (e) {
      return { id: it.id, group: it.group, name: it.name, rate: !!it.rate, error: e.message };
    }
  }));
  // CDN 캐시: 1분은 신선, 그 뒤 하루 동안은 저장된 응답을 즉시 주고 뒤에서 새로 받아옴 (기다림 없음)
  // 실패가 섞인 응답은 캐시하지 않음
  var hasErr = items.some(function(x) { return x.error; });
  if (hasErr) {
    // KIS 장애·점검: 실패한 항목은 마지막으로 성공한 값으로 채움
    var snap = (await kis.snapGet('kis_snap_index')) || {};
    items = items.map(function(x) { return x.error && snap[x.id] ? Object.assign({}, snap[x.id], { stale: true }) : x; });
  }
  var fresh = items.filter(function(x) { return !x.error && !x.stale; });
  if (fresh.length) {
    var next = {};
    items.forEach(function(x) { if (!x.error) { var c = Object.assign({}, x); delete c.stale; next[x.id] = c; } });
    await kis.snapSet('kis_snap_index', next);
  }
  var stillErr = items.some(function(x) { return x.error; }), anyStale = items.some(function(x) { return x.stale; });
  res.setHeader('Cache-Control', stillErr ? 'no-store' : anyStale ? 's-maxage=20, stale-while-revalidate=600' : 's-maxage=60, stale-while-revalidate=86400');
  res.json({ source: 'KIS', at: new Date().toISOString(), items: items });
}

// 지수 1개 캔들 차트 (period: D 일봉, W 주봉, M 월봉, Y 년봉)
// KIS는 1회 최대 50개라 기간을 겹치지 않는 구간으로 쪼개 "동시에" 받아 이어붙임 (이동평균 120 계산용)
// 구간 길이는 한 구간 봉 수가 50개를 넘지 않게: 일봉 63일(평일 45일), 주봉 336일(48주), 월봉 1460일(48개월)
var KIS_PERIOD = { D: { win: 63, pages: 7 }, W: { win: 336, pages: 4 }, M: { win: 1460, pages: 3 }, Y: { win: 9500, pages: 1 } };
async function handleKisChart(req, res) {
  var it = KIS_INDEX.find(function(x) { return x.id === req.query.id; });
  var period = KIS_PERIOD[req.query.period] ? req.query.period : 'D';
  var cfg = KIS_PERIOD[period];
  if (!it) return res.status(400).json({ error: '알 수 없는 지수 id' });
  var now = Date.now(), wins = [];
  for (var k = 0; k < cfg.pages; k++) wins.push(new Date(now - k * cfg.win * 86400000));
  var snapKey = 'kis_snap_chart_' + it.id + '_' + period, out;
  try {
    var parts = await Promise.all(wins.map(function(end) {
      return it.div === 'U' ? kis.domesticIndex(it.code, cfg.win - 1, period, end) : kis.overseasIndex(it.div, it.code, cfg.win - 1, period, end);
    }));
    var q = parts[0], all = {};
    parts.forEach(function(r) { r.hist.forEach(function(h) { all[h.d] = h; }); });
    q.hist = Object.keys(all).sort().map(function(k) { return all[k]; });
    out = { id: it.id, name: it.name, rate: !!it.rate, period: period, price: q.price, change: q.change, changeP: q.changeP, hist: q.hist };
    await kis.snapSet(snapKey, out);
    // 5분 신선, 그 뒤 일주일 동안은 저장된 응답을 즉시 주고 뒤에서 갱신
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=604800');
  } catch (e) {
    // KIS 장애·점검: 마지막으로 성공한 차트로 대신 (없으면 에러)
    out = await kis.snapGet(snapKey);
    if (!out) throw e;
    out.stale = true;
    res.setHeader('Cache-Control', 's-maxage=20, stale-while-revalidate=600');
  }
  res.json(out);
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
