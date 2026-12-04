// ユニオンアリーナ公式カードリストから、1タイトル分のカード画像を自分のPCに保存するスクリプト（自分用）。
// 画像はZIPファイル1つにまとめてダウンロードされます。対戦テーブルの「画像」→「ZIPを読み込む」でそのまま使えます。
//
// 使い方：
//  1. PCのChromeで https://www.unionarena-tcg.com/jp/cardlist/ を開く
//  2. F12 で開発者ツールを開き「Console（コンソール）」タブへ
//  3. 一番下の行の "ウマ娘 プリティーダービー" を、保存したいタイトル名に書き換える
//     （カードリストの「タイトル」欄の表記そのまま）
//  4. このファイルの中身をすべて貼り付けて Enter（初回は「allow pasting」と入力が必要なことがあります）
//  5. 1〜2分で「ua-images-○○○.zip」がダウンロードされます
//
// ※ 保存した画像は自分で使うだけにしてください（GitHubなどに公開しないでください）。
(async (TITLE) => {
  // --- 圧縮なしのZIPを作る（ライブラリ不要） ---
  const crcTable = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = (u8) => { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = crcTable[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const makeZip = (files) => {
    const enc = new TextEncoder(); const parts = []; const central = []; let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name); const crc = crc32(f.data); const size = f.data.length;
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
      lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true); lh.setUint16(26, name.length, true);
      parts.push(new Uint8Array(lh.buffer), name, f.data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
      ch.setUint32(16, crc, true); ch.setUint32(20, size, true); ch.setUint32(24, size, true); ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), name);
      offset += 30 + name.length + size;
    }
    const csize = central.reduce((a, b) => a + b.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, csize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
  };
  // --- カード一覧を取得 ---
  const fd = new URLSearchParams();
  fd.append('selectTitle', TITLE);
  const list = new DOMParser().parseFromString(await (await fetch('/jp/cardlist/index.php?search=true', { method: 'POST', body: fd })).text(), 'text/html');
  const targets = [];
  const seen = new Set();
  for (const a of list.querySelectorAll('li.cardImgCol a')) {
    const no = new URL(a.getAttribute('href'), location.href).searchParams.get('card_no') || '';
    const src = a.querySelector('img')?.dataset.src || '';
    if (!src || src.includes('comingsoon')) continue;
    const m = no.match(/\/([A-Z0-9]+-\d+-[A-Z0-9]+)(_p\d+)?$/);
    if (!m || /-AP\d+$/.test(m[1])) continue;
    const name = m[1] + (m[2] || '') + '.png';
    if (seen.has(name)) continue;
    seen.add(name);
    targets.push({ name, url: new URL(src, location.href).href });
  }
  if (!targets.length) { console.error(`「${TITLE}」のカード画像が見つかりません。タイトル名を確認してください`); return; }
  // --- 画像を取得 ---
  const files = [];
  for (let i = 0; i < targets.length; i += 6) {
    const got = await Promise.all(targets.slice(i, i + 6).map(async (t) => {
      try { const r = await fetch(t.url); if (!r.ok) return null; return { name: t.name, data: new Uint8Array(await r.arrayBuffer()) }; } catch { return null; }
    }));
    files.push(...got.filter(Boolean));
    console.log(`${Math.min(i + 6, targets.length)} / ${targets.length}`);
  }
  const code = (targets[0].name.match(/^([A-Z0-9]+)-/) || [])[1] || 'cards';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(makeZip(files));
  a.download = `ua-images-${code.toLowerCase()}.zip`;
  a.click();
  console.log(`ua-images-${code.toLowerCase()}.zip を保存しました（${files.length}枚）。対戦テーブルの「画像」から読み込んでください`);
})('ウマ娘 プリティーダービー');
