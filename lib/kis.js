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

async function getToken() {
  if (_token && Date.now() < _tokenExpiresAt - 60000) return _token;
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

module.exports = { getToken, inquireBalance };
