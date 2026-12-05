const https = require('https');

var BASE = 'https://openapi.koreainvestment.com:9443'; // 실전투자 도메인

let _token = null;
let _tokenExpiresAt = 0;

function req(method, path, opts) {
  opts = opts || {};
  return new Promise(function(resolve, reject) {
    var u = new URL(BASE + path);
    var headers = Object.assign({ 'Content-Type': 'application/json', 'Accept': 'text/plain', 'charset': 'UTF-8' }, opts.headers || {});
    var bodyStr = opts.body || null;
    if (bodyStr) headers['Content-Length'] = Buffer.byteLength(bodyStr);
    var r = https.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      method: method, headers: headers, timeout: 12000,
    }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() {
        var text = Buffer.concat(chunks).toString('utf8');
        var json = null;
        try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode, json: json, text: text });
      });
    });
    r.on('error', reject);
    r.on('timeout', function() { r.destroy(); reject(new Error('timeout')); });
    if (bodyStr) r.write(bodyStr);
    r.end();
  });
}

// 동시에 여러 조회가 시작돼도 토큰 발급은 한 번만 (KIS: 토큰 발급 1분당 1회 제한)
let _tokenPromise = null;
async function getToken() {
  if (_token && Date.now() < _tokenExpiresAt - 60000) return _token;
  if (!_tokenPromise) _tokenPromise = issueToken().finally(function() { _tokenPromise = null; });
  return _tokenPromise;
}

async function issueToken() {
  var appkey = process.env.KIS_APP_KEY;
  var appsecret = process.env.KIS_APP_SECRET;
  if (!appkey || !appsecret) throw new Error('KIS_APP_KEY / KIS_APP_SECRET 환경변수가 없어요');

  var r = await req('POST', '/oauth2/tokenP', {
    body: JSON.stringify({ grant_type: 'client_credentials', appkey: appkey, appsecret: appsecret }),
  });
  if (r.status !== 200 || !r.json || !r.json.access_token) {
    var err = new Error('KIS 토큰 발급 실패 (HTTP ' + r.status + '): ' + (r.json && (r.json.error_description || r.json.msg1) || r.text.slice(0, 300)));
    err.status = r.status;
    throw err;
  }
  _token = r.json.access_token;
  // access_token_token_expired: "YYYY-MM-DD HH:MM:SS" (KST) — 여유있게 하루 캐시, 만료 1분 전 갱신
  _tokenExpiresAt = Date.now() + 23 * 3600000;
  return _token;
}

async function inquireBalance(cano, acntPrdtCd) {
  var appkey = process.env.KIS_APP_KEY;
  var appsecret = process.env.KIS_APP_SECRET;
  var token = await getToken();
  var qs = new URLSearchParams({
    CANO: cano, ACNT_PRDT_CD: acntPrdtCd,
    AFHR_FLPR_YN: 'N', OFL_YN: '', INQR_DVSN: '02', UNPR_DVSN: '01',
    FUND_STTL_ICLD_YN: 'N', FNCG_AMT_AUTO_RDPT_YN: 'N', PRCS_DVSN: '01',
    CTX_AREA_FK100: '', CTX_AREA_NK100: '',
  });
  var r = await req('GET', '/uapi/domestic-stock/v1/trading/inquire-balance?' + qs.toString(), {
    headers: {
      authorization: 'Bearer ' + token, appkey: appkey, appsecret: appsecret,
      tr_id: 'TTTC8434R', custtype: 'P', tr_cont: '',
    },
  });
  if (r.status !== 200 || !r.json || r.json.rt_cd !== '0') {
    var err = new Error('KIS 잔고조회 실패: ' + ((r.json && r.json.msg1) || r.text.slice(0, 300)));
    err.status = r.status;
    throw err;
  }
  return r.json;
}

// ── 시세 조회 공통 (GET + tr_id) ──
async function quote(path, trId, params) {
  var token = await getToken();
  var r;
  // EGW00201(초당 거래건수 초과)는 잠깐 쉬었다가 재시도 — 여러 기기가 동시에 열어도 버티도록
  for (var attempt = 0; attempt < 5; attempt++) {
    r = await req('GET', path + '?' + new URLSearchParams(params).toString(), {
      headers: {
        authorization: 'Bearer ' + token, appkey: process.env.KIS_APP_KEY, appsecret: process.env.KIS_APP_SECRET,
        tr_id: trId, custtype: 'P',
      },
    });
    if (!(r.json && r.json.msg_cd === 'EGW00201')) break;
    await new Promise(function(res) { setTimeout(res, 300 * (attempt + 1) + Math.random() * 200); });
  }
  if (r.status !== 200 || !r.json || r.json.rt_cd !== '0') {
    throw new Error((r.json && (r.json.msg_cd + ' ' + r.json.msg1)) || ('HTTP ' + r.status + ' ' + r.text.slice(0, 200)));
  }
  return r.json;
}

function ymd(d) {
  // KST 기준 YYYYMMDD
  var k = new Date(d.getTime() + 9 * 3600000);
  return k.toISOString().slice(0, 10).replace(/-/g, '');
}
function num(v) { var n = Number(String(v == null ? '' : v).replace(/,/g, '')); return isFinite(n) ? n : null; }
// prdy_vrss_sign: 1 상한 2 상승 3 보합 4 하한 5 하락 — 전일대비 값이 부호 없이 올 때 보정
function signed(v, sign) { var n = num(v); if (n == null) return null; return (sign === '4' || sign === '5') ? -Math.abs(n) : n; }

// 국내 업종지수 (코스피 0001, 코스닥 1001, 코스피200 2001) — 일봉 포함
async function domesticIndex(code, days, period) {
  var end = new Date(), start = new Date(Date.now() - (days || 45) * 86400000);
  var j = await quote('/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice', 'FHKUP03500100', {
    FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: code,
    FID_INPUT_DATE_1: ymd(start), FID_INPUT_DATE_2: ymd(end), FID_PERIOD_DIV_CODE: period || 'D',
  });
  var o = j.output1 || {};
  var hist = (j.output2 || []).filter(function(x) { return x && x.stck_bsop_date; })
    .map(function(x) { return { d: x.stck_bsop_date, v: num(x.bstp_nmix_prpr) }; })
    .filter(function(x) { return x.v != null; }).reverse();
  return {
    price: num(o.bstp_nmix_prpr),
    change: signed(o.bstp_nmix_prdy_vrss, o.prdy_vrss_sign),
    changeP: signed(o.bstp_nmix_prdy_ctrt, o.prdy_vrss_sign),
    hist: hist,
  };
}

// 해외 지수/환율/국채 (div: N 해외지수, X 환율, I 국채, S 금선물) — 일봉 포함
async function overseasIndex(div, code, days, period) {
  var end = new Date(), start = new Date(Date.now() - (days || 45) * 86400000);
  var j = await quote('/uapi/overseas-price/v1/quotations/inquire-daily-chartprice', 'FHKST03030100', {
    FID_COND_MRKT_DIV_CODE: div, FID_INPUT_ISCD: code,
    FID_INPUT_DATE_1: ymd(start), FID_INPUT_DATE_2: ymd(end), FID_PERIOD_DIV_CODE: period || 'D',
  });
  var o = j.output1 || {};
  var hist = (j.output2 || []).filter(function(x) { return x && x.stck_bsop_date; })
    .map(function(x) { return { d: x.stck_bsop_date, v: num(x.ovrs_nmix_prpr) }; })
    .filter(function(x) { return x.v != null && x.v !== 0; }).reverse();
  return {
    price: num(o.ovrs_nmix_prpr),
    change: signed(o.ovrs_nmix_prdy_vrss, o.prdy_vrss_sign),
    changeP: signed(o.prdy_ctrt, o.prdy_vrss_sign),
    name: o.hts_kor_isnm || null,
    hist: hist,
  };
}

module.exports = { getToken, inquireBalance, domesticIndex, overseasIndex };
