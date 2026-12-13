/* ============================================================
   価格・売り切れ・非表示の上書き
   データの元: Google スプレッドシート「川淀 メニュー設定」（社員がスマホで編集）を
   「ウェブに公開」した CSV。ページを開くたびに読み、menu-data.js の値に上書きする。

   - 読むのは見出しが「ID」「価格…」「売り切れ」「非表示」の4列だけ（列の順番は自由）
   - 価格は「2580」「2,580」「¥2,580」「２５８０円」を数字として読む。それ以外（空欄・時価など）は元の価格のまま
   - 売り切れ・非表示は、何か入っていればオン（○・TRUE など）。空欄・FALSE（チェックなし）はオフ
   - シートにない ID・menu-data.js にない ID は無視する（新メニューは menu-data.js に足してからシートに行を足す）
   - 読めなかったときは、この端末で前回読めた CSV → menu-data.js の値の順で使う（メニューは止めない）
   ============================================================ */

// ファイル → 共有 → ウェブに公開 →（シート）・カンマ区切り形式（.csv）で出た URL。空なら上書きしない
const MENU_SETTINGS_URL = "https://docs.google.com/spreadsheets/d/e/2PACX-1vRpQha8Dsp_SjhEgEj4rPehXhvv0YuKSuQ-fOq0FvcqtBd0FCkTSMobQDJlU5zurzAIn7lCqr0HnynA/pub?gid=1843340724&single=true&output=csv";
const MENU_SETTINGS_TIMEOUT_MS = 3000;
const MENU_SETTINGS_CACHE_KEY = "kawayodo_menu_settings_csv";

// 引用符つきの CSV（"a,b" や "" のエスケープ、改行を含むセル）を2次元配列にする
function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// 全角を半角に、前後の空白を除く
function normalizeCell(s) { return String(s ?? "").normalize("NFKC").trim(); }

// 「2,580」「¥2580」「2580円」→ 2580。読めなければ null
function parsePrice(s) {
  const v = normalizeCell(s).replace(/[,\s¥円]/g, "");
  if (!/^\d+$/.test(v)) return null;
  const n = Number(v);
  return n >= 1 && n <= 1000000 ? n : null;
}

const FLAG_OFF = ["", "false", "0", "no", "off", "いいえ", "なし"];
function parseFlag(s) { return !FLAG_OFF.includes(normalizeCell(s).toLowerCase()); }

function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

// CSV の内容を PRODUCTS（variant）と OPTION_GROUPS に反映する。反映した行数を返す
function applyMenuSettings(csvText) {
  const rows = parseCsv(csvText);
  const headerIndex = rows.findIndex(r => r.some(h => normalizeCell(h).toUpperCase() === "ID"));
  if (headerIndex < 0) return 0;
  const header = rows[headerIndex].map(normalizeCell);
  const col = {
    id: header.findIndex(h => h.toUpperCase() === "ID"),
    price: header.findIndex(h => h.startsWith("価格")),
    soldOut: header.findIndex(h => h.startsWith("売り切れ")),
    hidden: header.findIndex(h => h.startsWith("非表示"))
  };

  const variants = new Map();
  PRODUCTS.forEach(p => p.variants.forEach(v => variants.set(v.id, v)));

  let applied = 0;
  rows.slice(headerIndex + 1).forEach(r => {
    const v = variants.get(normalizeCell(r[col.id]));
    if (!v) return;
    if (col.price >= 0) {
      const price = parsePrice(r[col.price]);
      if (price !== null) v.price = price;
    }
    v.soldOut = col.soldOut >= 0 && parseFlag(r[col.soldOut]);
    v.hidden = col.hidden >= 0 && parseFlag(r[col.hidden]);
    applied++;
  });

  // 有料オプション（きも吸い追加・紙袋）は、店員画面で合算する単独商品（countAs）の価格・売り切れに合わせる
  Object.values(OPTION_GROUPS).forEach(group => {
    if (!group.choices) return;
    group.choices.forEach(choice => {
      const target = choice.countAs && variants.get(choice.countAs.variant);
      if (!target || !choice.price || target.price === choice.price) return;
      // 見出し「きも吸い（+290円）」「Eel liver soup (+¥290)」などの数字も書き換える
      const old = new RegExp(`(\\+¥?)(${escapeRegExp(choice.price.toLocaleString("en-US"))}|${choice.price})(?!\\d)`, "g");
      Object.keys(group.label).forEach(lang => {
        group.label[lang] = group.label[lang].replace(old, `$1${target.price.toLocaleString("en-US")}`);
      });
      group.choices.forEach(c => {
        if (c.countAs && c.countAs.variant === choice.countAs.variant) c.price = target.price;
      });
    });
    group.choices = group.choices.filter(c => {
      const target = c.countAs && variants.get(c.countAs.variant);
      return !(target && target.soldOut);
    });
  });
  return applied;
}

function readCachedSettings() {
  try { return localStorage.getItem(MENU_SETTINGS_CACHE_KEY); } catch (e) { return null; }
}
function writeCachedSettings(text) {
  try { localStorage.setItem(MENU_SETTINGS_CACHE_KEY, text); } catch (e) { /* 保存されないだけ */ }
}

async function fetchSettingsCsv() {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = setTimeout(() => controller && controller.abort(), MENU_SETTINGS_TIMEOUT_MS);
  try {
    const res = await fetch(MENU_SETTINGS_URL, { cache: "no-store", signal: controller ? controller.signal : undefined });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// 失敗しても reject しない（メニューは必ず表示する）
async function loadMenuSettings() {
  if (!MENU_SETTINGS_URL) return;
  let text = null;
  try {
    text = await fetchSettingsCsv();
    if (applyMenuSettings(text) > 0) { writeCachedSettings(text); return; }
  } catch (e) {
    console.warn("メニュー設定を読めませんでした。前回の値か menu-data.js の値で表示します", e);
  }
  const cached = readCachedSettings();
  if (cached && cached !== text) {
    try { applyMenuSettings(cached); } catch (e) { /* menu-data.js の値のまま */ }
  }
}

// ページを開いた瞬間に読み始める（index.html はこれを待ってからメニューを描く）
const MENU_SETTINGS_READY = loadMenuSettings();
