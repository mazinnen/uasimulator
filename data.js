'use strict';
/* カードデータの入れ物。cards/*.js から UA_DATA.addTitle(...) で登録される。 */
window.UA_DATA = (() => {
  const COLOR = { R: 'red', B: 'blue', Y: 'yellow', P: 'purple', G: 'green' };
  const TYPE = { C: 'キャラクター', E: 'イベント', F: 'フィールド' };
  const TRIGGER = {
    act: { name: 'アクティブ', text: '自分の場のキャラを1枚選び、アクティブにし、このターン中、BP+3000。' },
    drw: { name: 'ドロー', text: 'カードを1枚引く。' },
    raid: { name: 'レイド', text: 'このカードを手札に加えるか、必要エナジーを満たしている場合、レイドさせる。' },
    col: { name: 'カラー', text: '' },
    get: { name: 'ゲット', text: 'このカードを手札に加える。' },
    fin: { name: 'ファイナル', text: '自分のライフが無い場合、自分の山札の上から1枚を自分のライフエリアに置く。' },
    sp: { name: 'スペシャル', text: '相手のフロントLのキャラを1枚選び、退場させる。' },
  };
  const titles = [];
  const cards = {};
  function addTitle(title, rows, extra = {}) {
    const t = { code: title.code, name: title.name, colTrigger: extra.col || {} };
    titles.push(t);
    for (const r of rows) {
      const [no, name, rarity, type, color, need, ap, bp, gen, trig, kw, attr, images] = r;
      const full = 'UA' + no;
      const id = no.split('/')[1];
      if (cards[id]) continue;
      const kws = {};
      for (const k of String(kw || '').split(',').filter(Boolean)) {
        const [key, val] = k.split('=');
        kws[key] = val === undefined ? true : /^\d+$/.test(val) ? Number(val) : val;
      }
      const img = (n) => `https://www.unionarena-tcg.com/jp/images/cardlist/card/${full.replace('/', '_')}${n ? '_p' + n : ''}.png?v9`;
      cards[id] = {
        id, no: full, title: t.code, name, rarity, type: TYPE[type] || type, typeCode: type,
        color: color, colorName: COLOR[color] || 'none', need, ap, bp,
        gen: String(gen || '').replace(/\+/g, '').split('').filter(Boolean),
        genPlus: String(gen || '').includes('+'),
        trigger: trig || '', triggerName: trig ? TRIGGER[trig]?.name || trig : '',
        triggerText: trig === 'col' ? t.colTrigger[color] || '' : TRIGGER[trig]?.text || '',
        kws, attr: attr || '', effect: '',
        images: [img(0), ...String(images || '').split('').filter(Boolean).map((n) => img(Number(n)))],
      };
    }
  }
  function addText(prefix, map) {
    for (const [k, v] of Object.entries(map)) if (cards[prefix + k]) cards[prefix + k].effect = String(v).replace(/¶/g, '\n');
  }
  return { addTitle, addText, titles, cards, TRIGGER };
})();
