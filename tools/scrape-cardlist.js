// ユニオンアリーナ公式カードリストから、UA対戦テーブル用のカードデータ(cards/○○○.js)を作るスクリプト。
//
// 使い方：
//  1. PCのChromeで https://www.unionarena-tcg.com/jp/cardlist/ を開く
//  2. F12 で開発者ツールを開き「Console（コンソール）」タブへ
//  3. 一番下の行の "ウマ娘 プリティーダービー" を、追加したいタイトル名に書き換える
//     （カードリストの「タイトル」欄に出てくる表記そのまま。例："魔法少女まどか☆マギカ"）
//  4. このファイルの中身をすべて貼り付けて Enter（初回は「allow pasting」と入力が必要なことがあります）
//  5. 1〜2分で「○○○.js」がダウンロードされるので、cards フォルダに入れ、
//     index.html に <script src="cards/○○○.js" defer></script> を1行足す（app.js の行より上）
(async (TITLE) => {
  const COLOR = { 赤: 'R', 青: 'B', 黄: 'Y', 紫: 'P', 緑: 'G', '+': '+' };
  const TYPE = { キャラクター: 'C', イベント: 'E', フィールド: 'F', アクションポイント: 'A' };
  const TRIG = { アクティブ: 'act', ドロー: 'drw', レイド: 'raid', カラー: 'col', ゲット: 'get', ファイナル: 'fin', スペシャル: 'sp' };
  const iconText = (el) => {
    const c = el.cloneNode(true);
    c.querySelectorAll('img').forEach((img) => img.replaceWith(`【${img.alt}】`));
    c.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    return c.textContent.replace(/[ \t]+/g, ' ').replace(/\n /g, '\n').trim();
  };
  const keywords = (effect) => {
    const k = [];
    for (const line of effect.split('\n')) {
      const l = line.trim(); let m;
      if ((m = l.match(/^【レイド】〈([^〉]+)〉/))) k.push('raid=' + m[1]);
      if (/^【インパクト無効】/.test(l)) k.push('noimp');
      if ((m = l.match(/^【インパクト（(\d+)）】/))) k.push('imp=' + m[1]);
      if ((m = l.match(/^【ダメージ（(\d+)）】/))) k.push('dmg=' + m[1]);
      if (/^【ステップ】/.test(l)) k.push('step');
      if (/^【狙い撃ち】/.test(l)) k.push('snipe');
      if (/^【2回アタック】/.test(l)) k.push('atk2');
      if (/^【2回ブロック】/.test(l)) k.push('blk2');
    }
    return k.join(',');
  };
  const fd = new URLSearchParams();
  fd.append('selectTitle', TITLE);
  const list = new DOMParser().parseFromString(await (await fetch('/jp/cardlist/index.php?search=true', { method: 'POST', body: fd })).text(), 'text/html');
  const nos = [...list.querySelectorAll('li.cardImgCol a')].map((a) => new URL(a.getAttribute('href'), location.href).searchParams.get('card_no'));
  if (!nos.length) { console.error(`「${TITLE}」のカードが見つかりません。タイトル名を確認してください`); return; }
  const parse = async (no) => {
    const d = new DOMParser().parseFromString(await (await fetch(`/jp/cardlist/detail_iframe.php?card_no=${encodeURIComponent(no)}`)).text(), 'text/html');
    const val = (s) => d.querySelector(`${s} .cardDataContents`);
    const needAlt = val('.needEnergyData')?.querySelector('img')?.alt || '';
    const need = needAlt.match(/^(\D)(\d+|-)$/);
    const gen = [...(val('.generatedEnergyData')?.querySelectorAll('img') || [])].map((i) => i.alt).join('');
    const trigAlt = val('.triggerData')?.querySelector('img')?.alt || '';
    const trigText = val('.triggerData') ? iconText(val('.triggerData')).replace(/^【[^】]*】/, '') : '';
    const img = d.querySelector('.cardDataImgCol img')?.getAttribute('src') || '';
    return {
      no, name: d.querySelector('.cardNameCol')?.childNodes[0]?.textContent.trim() || '',
      rarity: d.querySelector('.rareData')?.textContent.trim() || '',
      type: TYPE[val('.categoryData')?.textContent.trim()] || 'C',
      color: need ? COLOR[need[1]] || '-' : COLOR[gen[0]] || '-',
      need: need && need[2] !== '-' ? Number(need[2]) : 0,
      ap: parseInt(val('.apData')?.textContent, 10) || 0,
      bp: parseInt(val('.bpData')?.textContent, 10) || 0,
      gen: [...gen].map((g) => COLOR[g] || '').join(''),
      trig: TRIG[trigAlt] || '', trigText,
      kw: val('.effectData') ? keywords(iconText(val('.effectData'))) : '',
      attr: (val('.attributeData')?.textContent.trim() || '').replace(/^-$/, ''),
      hasImg: !!img && !img.includes('comingsoon'),
    };
  };
  const out = [];
  for (let i = 0; i < nos.length; i += 6) {
    out.push(...(await Promise.all(nos.slice(i, i + 6).map(parse))));
    console.log(`${Math.min(i + 6, nos.length)} / ${nos.length}`);
  }
  const rows = []; const seen = {}; const colText = {};
  for (const c of out) {
    if (c.type === 'A') continue;
    const m = c.no.match(/^UA(.+?)(?:_p(\d+))?$/);
    const id = m[1].split('/')[1];
    if (m[2]) { if (c.hasImg && seen[id]) seen[id][12] += m[2]; continue; }
    if (seen[id]) continue;
    if (c.trig === 'col' && c.trigText) colText[c.color] = c.trigText;
    const row = [m[1], c.name, c.rarity, c.type, c.color, c.need, c.ap, c.bp, c.gen, c.trig, c.kw, c.attr, ''];
    seen[id] = row; rows.push(row);
  }
  const code = (rows[0]?.[0].match(/\/([A-Z0-9]+)-/) || [])[1] || 'XXX';
  const js = `// ${TITLE}\n// 公式カードリスト https://www.unionarena-tcg.com/jp/cardlist/ より ${new Date().toISOString().slice(0, 10)} 取得（tools/scrape-cardlist.js で作成）\n`
    + `UA_DATA.addTitle(${JSON.stringify({ code, name: TITLE })}, [\n${rows.map((r) => JSON.stringify(r[12] ? r : r.slice(0, 12))).join(',\n')},\n], ${JSON.stringify({ col: colText }, null, 2)});\n`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([js], { type: 'text/javascript' }));
  a.download = `${code.toLowerCase()}.js`;
  a.click();
  console.log(`cards/${code.toLowerCase()}.js を作成しました（${rows.length}種）。index.html に <script src="cards/${code.toLowerCase()}.js" defer></script> を追加してください`);
})('ウマ娘 プリティーダービー');
