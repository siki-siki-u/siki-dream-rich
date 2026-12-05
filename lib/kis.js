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

// ── 토큰 공유 캐시 ──
// Vercel 인스턴스마다 메모리가 따로라서, 동시에 뜬 인스턴스끼리 토큰을 각자 발급하면
// KIS의 "토큰 발급 1분당 1회" 제한에 걸린다. 그래서 Supabase settings에 공유 저장하되,
// settings는 공개 키로 읽히는 테이블이므로 KIS_APP_SECRET에서 만든 키로 AES-256-GCM 암호화해서 넣는다.
const crypto = require('crypto');
var SUPA_HOST = 'boyhppqnwtxedicxbfpz.supabase.co';
var SUPA_KEY = 'sb_publishable_Uh-YK_wDgAgQMO_CZwnyRw_SrRyQ-Tq';
var TOKEN_KEY = 'kis_token_enc';

function supa(method, path, body) {
  return new Promise(function(resolve) {
    var data = body ? JSON.stringify(body) : null;
    var headers = { apikey: SUPA_KEY, Authorization: 'Bearer ' + SUPA_KEY, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' };
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    var r = https.request({ hostname: SUPA_HOST, path: path, method: method, headers: headers, timeout: 5000 }, function(res) {
      var c = []; res.on('data', function(x) { c.push(x); }); res.on('end', function() { resolve({ status: res.statusCode, text: Buffer.concat(c).toString('utf8') }); });
    });
    r.on('error', function() { resolve({ status: 0, text: '' }); });
    r.on('timeout', function() { r.destroy(); });
    if (data) r.write(data);
    r.end();
  });
}
function encKey() { return crypto.createHash('sha256').update('kis-token-cache:' + process.env.KIS_APP_SECRET).digest(); }
function encrypt(obj) {
  var iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  var ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), ct].map(function(b) { return b.toString('base64'); }).join('.');
}
function decrypt(s) {
  try {
    var p = String(s).split('.').map(function(x) { return Buffer.from(x, 'base64'); });
    var d = crypto.createDecipheriv('aes-256-gcm', encKey(), p[0]); d.setAuthTag(p[1]);
    return JSON.parse(Buffer.concat([d.update(p[2]), d.final()]).toString('utf8'));
  } catch (e) { return null; }
}
async function readSharedToken() {
  var r = await supa('GET', '/rest/v1/settings?key=eq.' + TOKEN_KEY + '&select=value');
  try { var rows = JSON.parse(r.text); var o = rows && rows[0] && decrypt(rows[0].value); if (o && o.t && o.exp > Date.now() + 60000) return o; } catch (e) {}
  return null;
}
async function writeSharedToken(t, exp) {
  await supa('POST', '/rest/v1/settings?on_conflict=key', { key: TOKEN_KEY, value: encrypt({ t: t, exp: exp }) });
}

// KIS가 점검·장애일 때 보여줄 '마지막으로 성공한 값' (시세는 공개 정보라 평문 저장)
async function snapGet(key) {
  var r = await supa('GET', '/rest/v1/settings?key=eq.' + encodeURIComponent(key) + '&select=value');
  try { var rows = JSON.parse(r.text); var v = rows && rows[0] && rows[0].value; return v ? (typeof v === 'string' ? JSON.parse(v) : v) : null; } catch (e) { return null; }
}
function snapSet(key, obj) { return supa('POST', '/rest/v1/settings?on_conflict=key', { key: key, value: JSON.stringify(obj) }); }

// 동시에 여러 조회가 시작돼도 토큰 발급은 한 번만 (KIS: 토큰 발급 1분당 1회 제한)
let _tokenPromise = null;
async function getToken() {
  if (_token && Date.now() < _tokenExpiresAt - 60000) return _token;
  if (!_tokenPromise) _tokenPromise = obtainToken().finally(function() { _tokenPromise = null; });
  return _tokenPromise;
}

async function obtainToken() {
  var shared = await readSharedToken();
  if (shared) { _token = shared.t; _tokenExpiresAt = shared.exp; return _token; }
  try {
    return await issueToken();
  } catch (e) {
    // 다른 인스턴스가 방금 발급한 경우(1분당 1회 제한) — 공유 저장소에 올라올 때까지 잠깐 기다림
    if (e.status !== 403) throw e;
    for (var i = 0; i < 6; i++) {
      await new Promise(function(r) { setTimeout(r, 1000); });
      shared = await readSharedToken();
      if (shared) { _token = shared.t; _tokenExpiresAt = shared.exp; return _token; }
    }
    throw e;
  }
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
  // expires_in(초) 기준, 없으면 23시간 — 만료 1분 전 갱신
  _tokenExpiresAt = Date.now() + Math.min((Number(r.json.expires_in) || 86400) * 1000, 23 * 3600000);
  await writeSharedToken(_token, _tokenExpiresAt);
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
async function domesticIndex(code, days, period, endDate) {
  var end = endDate || new Date(), start = new Date(end.getTime() - (days || 45) * 86400000);
  var j = await quote('/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice', 'FHKUP03500100', {
    FID_COND_MRKT_DIV_CODE: 'U', FID_INPUT_ISCD: code,
    FID_INPUT_DATE_1: ymd(start), FID_INPUT_DATE_2: ymd(end), FID_PERIOD_DIV_CODE: period || 'D',
  });
  var o = j.output1 || {};
  var hist = (j.output2 || []).filter(function(x) { return x && x.stck_bsop_date; })
    .map(function(x) { return { d: x.stck_bsop_date, v: num(x.bstp_nmix_prpr), o: num(x.bstp_nmix_oprc), h: num(x.bstp_nmix_hgpr), l: num(x.bstp_nmix_lwpr), vol: num(x.acml_vol) }; })
    .filter(function(x) { return x.v != null; }).reverse();
  return {
    price: num(o.bstp_nmix_prpr),
    change: signed(o.bstp_nmix_prdy_vrss, o.prdy_vrss_sign),
    changeP: signed(o.bstp_nmix_prdy_ctrt, o.prdy_vrss_sign),
    hist: hist,
  };
}

// 해외 지수/환율/국채 (div: N 해외지수, X 환율, I 국채, S 금선물) — 일봉 포함
async function overseasIndex(div, code, days, period, endDate) {
  var end = endDate || new Date(), start = new Date(end.getTime() - (days || 45) * 86400000);
  var j = await quote('/uapi/overseas-price/v1/quotations/inquire-daily-chartprice', 'FHKST03030100', {
    FID_COND_MRKT_DIV_CODE: div, FID_INPUT_ISCD: code,
    FID_INPUT_DATE_1: ymd(start), FID_INPUT_DATE_2: ymd(end), FID_PERIOD_DIV_CODE: period || 'D',
  });
  var o = j.output1 || {};
  var hist = (j.output2 || []).filter(function(x) { return x && x.stck_bsop_date; })
    .map(function(x) { return { d: x.stck_bsop_date, v: num(x.ovrs_nmix_prpr), o: num(x.ovrs_nmix_oprc), h: num(x.ovrs_nmix_hgpr), l: num(x.ovrs_nmix_lwpr), vol: num(x.acml_vol) }; })
    .filter(function(x) { return x.v != null && x.v !== 0; }).reverse();
  return {
    price: num(o.ovrs_nmix_prpr),
    change: signed(o.ovrs_nmix_prdy_vrss, o.prdy_vrss_sign),
    changeP: signed(o.prdy_ctrt, o.prdy_vrss_sign),
    name: o.hts_kor_isnm || null,
    hist: hist,
  };
}

module.exports = { getToken, inquireBalance, domesticIndex, overseasIndex, snapGet, snapSet };
