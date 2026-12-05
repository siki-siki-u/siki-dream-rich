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

module.exports = async function(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (req.method === 'OPTIONS') return res.status(200).end();

  var action = (req.query && req.query.action) || '';
  try {
    if (action === 'kis-holdings') return await handleKisHoldings(req, res);
    if (action === 'kis-probe') {
      // 임시: 해외 지수/국채 코드 확인용 (div=N|X|I, codes=A,B,C)
      var out = {};
      var codes = String(req.query.codes || '').split(',').filter(Boolean).slice(0, 12);
      for (var i = 0; i < codes.length; i++) {
        try {
          var q = req.query.div === 'U' ? await kis.domesticIndex(codes[i], 10) : await kis.overseasIndex(req.query.div || 'N', codes[i], 10);
          out[codes[i]] = { price: q.price, change: q.change, changeP: q.changeP, name: q.name, n: q.hist.length, last: q.hist.slice(-2) };
        } catch (e) { out[codes[i]] = { error: e.message }; }
        await new Promise(function(r) { setTimeout(r, 120); });
      }
      return res.json(out);
    }
    res.status(400).json({ error: 'action 파라미터 필요 (kis-holdings)' });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
};
