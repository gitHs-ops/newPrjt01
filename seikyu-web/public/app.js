// APLink 請求・入金管理 — single page client. All data comes from the PostgreSQL-backed API.
import { installKb } from './kb.js';
const $ =(s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const yen = v => new Intl.NumberFormat('ja-JP').format(Number(v) || 0);
// テスト期間中の作業日（2026-11-05 固定 → 2026-11-10 実日付に戻した → 2026-11-15 2026-11-30 に固定 → 2026-11-17 2027-05-31 に固定 → 2026-11-17 自社情報の作業日に移した）。固定するときは日付を入れる（server/domain.mjs の TEST_TODAY も）
const TEST_TODAY = '';
let workDay = ''; // 作業日：サーバーの作業日（自社情報の作業日、空欄は実日付）。loadMasters で読み直す
const today = () => TEST_TODAY || workDay || new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
const thisMonth = () => today().slice(0, 7);
// DB timestamps are stored in UTC ("YYYY-MM-DD HH:MM:SS[.ffffff]"); screens show Japan time.
const jst = (v, len = 19) => { if (!v) return ''; const d = new Date(String(v).replace(' ', 'T').replace(/\.\d+$/, '') + 'Z'); return isNaN(d) ? String(v) : new Date(d.getTime() + 9 * 3600e3).toISOString().replace('T', ' ').slice(0, len); };
const addMonths = (m, n) => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo - 1 + n, 1)).toISOString().slice(0, 7); };
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(16).slice(2));
let session, meta, masters = {}, actions = {}, route = { name: 'dashboard', q: {} }, renderSeq = 0;
const canWrite = () => [1, 2, 3, 4].includes(session?.user.role), isAdmin = () => session?.user.role === 1;
// user01 でログインしたとき（2026-11-17 ユーザー指示。ほかの権限は reviewer と同じ）：出荷伝票一覧の［＋ 出荷登録］・出荷伝票の詳細／修正の［伝票発行］を出さない・請求データ作成の「発行済みのため次回締めで請求する得意先」の確認を出さない・請求詳細照会の［発行して Excel］［再発行して Excel］を出さない
const isUser01 = () => session?.user.loginId === 'user01';
const isReviewer = () => session?.user.loginId === 'reviewer';   // 定時請求一覧の「支払状態」（未払／一部支払／支払済）は reviewer だけに出す（2026-11-20 ユーザー指示）
// 一覧の［取消］は詳細／修正画面のフッター（［閉じる］［キャンセル］の前）に置く（2026-11-17 ユーザー指示：UI 統一）
const footFirst = html => html && $('#modal-foot').insertAdjacentHTML('afterbegin', html);

// ---------- API ----------
// DB の読込は検索系のボタン（検索・タブ切替など）と登録・更新の後だけ（2026-10-23）。画面の描画中の GET は apiMode で切り替える：
//  lazy … メニュー・小メニューで開いたとき。読込済みの結果（apiCache）を使い、無ければサーバーに「空の画面」（X-Empty-View：DB を読まず0件）を頼む
//  fresh … DB から読み、結果を apiCache に入れる。登録・更新（GET 以外）の後はキャッシュを捨て、次の描画で読み直す
// 利用者管理（/api/users）・操作履歴（/api/audit）はメニューで開いたときから一覧を表示する（2026-11-07 ユーザー指示）
// 売掛金計上（/api/ar-post）は次の締日・実行済みの印を出すため、メニューで開いたときから読む（2026-11-17）
const apiCache = new Map(), LAZY_FETCH = /^\/api\/(business-date|ar-post|ap-post|pay-post|rc-post|petty\/settings|tax-settings|kb\/meta|kb\/bugyo|coverage|periods(?:\/journals)?|accounting\/link|users|audit)(\?|$)/;
let apiMode = null, apiDirty = false, emptyShown = false;
const fetchJson = async (url, opt) => {
  const res = await fetch(url, { cache: 'no-store', ...opt });
  if (res.status === 401) { location.replace('/login' + location.hash); throw Error('ログインしてください'); }
  return [res, await res.json().catch(() => ({}))];
};
async function api(url, { method = 'GET', body } = {}) {
  if (method === 'GET' && apiMode === 'lazy' && !LAZY_FETCH.test(url)) {
    if (apiCache.has(url)) return structuredClone(apiCache.get(url));
    const mk = url.match(/^\/api\/masters\/(\w+)$/); if (mk && masters[mk[1]]) return structuredClone(masters[mk[1]]);
    const [res, data] = await fetchJson(url, { headers: { 'X-Empty-View': '1' } });
    if (res.ok) { emptyShown = true; return data; } // 形だけ作れない画面は下で通常どおり読む
  }
  const read = method === 'GET' && apiMode !== 'lazy'; if (read) busy(true, 'データを読み込み中…');
  try {
    const [res, data] = await fetchJson(url, { method, headers: body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': session?.csrf || '' } : {}, body: body ? JSON.stringify(body) : undefined });
    if (method !== 'GET') { apiCache.clear(); apiDirty = true; }
    if (!res.ok) throw Error(data.error || `処理に失敗しました (${res.status})`);
    if (method === 'GET' && apiMode === 'fresh') { apiCache.delete(url); apiCache.set(url, structuredClone(data)); if (apiCache.size > 80) apiCache.delete(apiCache.keys().next().value); }
    return data;
  } finally { if (read) busy(false); }
}
// 登録・作成など時間のかかる POST は 0.4 秒を超えたら画面上部に「処理中…」を表示（全画面共通）
let busyCount = 0, busyTimer = null;
const busy = (on, label = '処理中…', now = false) => {
  const b = $('#busy-bar'); if (!b) return;
  if (on) { const l = $('#busy-label'); if (l && busyCount === 0) l.textContent = label; }
  busyCount = Math.max(0, busyCount + (on ? 1 : -1));
  if (busyCount && !busyTimer && !(b.showPopover && b.matches(':popover-open'))) busyTimer = setTimeout(() => { busyTimer = null; if (busyCount && !$('#progress-dialog')?.open) { try { b.showPopover ? b.showPopover() : (b.style.display = 'flex'); } catch {} } }, now ? 0 : 400);
  if (!busyCount) { clearTimeout(busyTimer); busyTimer = null; try { b.showPopover ? b.hidePopover() : (b.style.display = 'none'); } catch {} }
};
const post = async (url, body) => { busy(true); try { return await api(url, { method: 'POST', body }); } finally { busy(false); } };
// 進捗ダイアログ（件数のわかる一括処理）：progress.open(題名, 件数) → progress.step(完了数, 処理中の名称) → progress.close()
const progress = {
  open(title, total) { const d = $('#progress-dialog'); $('#progress-title').textContent = title; this.total = total; this.step(0, ''); if (!d.open) d.showModal(); },
  step(done, label) { const pct = this.total ? Math.round(done * 100 / this.total) : 0; $('#progress-fill').style.width = pct + '%'; $('#progress-count').textContent = `${pct}%`; /* 件数は出さない（2026-10-29） */ $('#progress-label').textContent = label || ''; },
  close() { const d = $('#progress-dialog'); if (d.open) d.close(); },
};
$('#progress-dialog')?.addEventListener('cancel', e => e.preventDefault()); // 処理中は Esc で閉じない
async function loadMasters() { let bd; [masters, bd] = await Promise.all([api('/api/masters'), api('/api/business-date')]); workDay = bd.date || ''; const el = $('#work-date'); if (el) el.textContent = today().replaceAll('-', '/'); }
const qs = o => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && v !== null)).toString();

// ---------- UI helpers ----------
// 全画面共通のポップアップ通知。popover（最前面レイヤー）で出すので、開いているダイアログの上にも表示される。エラーは画面上部中央・赤・長めに表示、クリックで閉じる
// エラーは小さな確認ポップアップ（「確認」で閉じる。右上の×・Esc でも閉じる）。開いている入力ダイアログの上に重ねて表示し、入力内容は残す
document.addEventListener('click', e => { if (e.target.closest('#alert-ok, #alert-x')) $('#alert-dialog').close(); });
// プルダウンでもコードを続けて手入力できる（AS400 の画面に慣れているため。2026-11-23 内部会議 No.6「他の画面も同じ」）：
// 選択欄にフォーカスがあるときに打った文字をコードとしてため、値（コード）が一致する選択肢、無ければ表示がそのコードで始まる選択肢を選ぶ。
// ためた文字は欄の下に小さく出す。フォーカスが移る・Esc でクリア。BackSpace で 1 文字戻す。Tab・Enter はそのまま（次の欄へ）
const selCode = { el: null, buf: '', tip: null };
const selTip = (el, text, ng) => {
  if (!selCode.tip) { selCode.tip = document.createElement('div'); selCode.tip.className = 'sel-code-tip'; }
  const t = selCode.tip, host = el.closest?.('dialog[open]') || document.body; t.hidden = !text; if (!text) return;
  if (t.parentNode !== host) host.appendChild(t);   // ポップアップ（dialog）は最前面の層のため、その中に置く
  const r = el.getBoundingClientRect(); t.textContent = text; t.classList.toggle('ng', !!ng); t.style.background = ng ? '#dc2626' : ''; t.style.left = `${r.left}px`; t.style.top = `${r.bottom + 2}px`;
};
document.addEventListener('focusin', e => { if (selCode.el !== e.target) { selCode.el = e.target instanceof HTMLSelectElement ? e.target : null; selCode.buf = ''; selTip(document.body, ''); } });
document.addEventListener('keydown', e => {
  const el = e.target; if (!(el instanceof HTMLSelectElement) || el.disabled || el.multiple || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
  if (e.key === 'Escape' && selCode.buf) { selCode.buf = ''; selTip(el, ''); e.preventDefault(); return; }
  if (e.key === 'Backspace') { if (!selCode.buf) return; selCode.buf = selCode.buf.slice(0, -1); e.preventDefault(); }
  else if (e.key.length === 1 && e.key !== ' ') { selCode.el = el; selCode.buf += e.key; e.preventDefault(); }
  else return;
  const b = selCode.buf, opts = [...el.options].filter(o => !o.disabled && o.value !== '');
  if (!b) { selTip(el, ''); return; }
  const o = opts.find(x => x.value === b) || opts.find(x => x.text.trim().startsWith(b));
  if (o && el.value !== o.value) { el.value = o.value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); }
  selTip(el, o ? `コード ${b}` : `コード ${b}：該当なし`, !o);
}, true);

// 一覧ヘッダの「すべて選択」（data-pick-all＝行のチェックボックスのクラス）。行を個別に切り替えたらヘッダも合わせる
document.addEventListener('change', e => {
  const all = e.target.dataset?.pickAll; if (all) return $$('.' + all).forEach(x => { x.checked = e.target.checked; });
  const h = [...e.target.classList].map(k => $(`[data-pick-all="${k}"]`)).find(Boolean); if (h) { const xs = $$('.' + h.dataset.pickAll); h.checked = xs.every(x => x.checked); h.indeterminate = !h.checked && xs.some(x => x.checked); }
});
// ok: true で完了報告（緑の ✓・見出し title）。既定はエラー（赤の !・「確認してください」）
function alertBox(msg, { ok = false, title } = {}) {
  const d = $('#alert-dialog');
  if (!d?.showModal) return window.alert(msg);
  d.classList.toggle('ok', ok); $('#alert-title').textContent = title || (ok ? '完了しました' : '確認してください'); d.querySelector('.alert-icon').textContent = ok ? '✓' : '!';
  $('#alert-msg').textContent = msg; $('#alert-msg').hidden = !msg;
  if (!d.open) d.showModal();
  $('#alert-ok').focus();
}
function toast(msg, error = false) {
  if (error) return alertBox(msg);
  const t = $('#toast'), top = !!t.showPopover;
  t.innerHTML = `${error ? '<b class="toast-icon">⚠</b>' : '<b class="toast-icon">✓</b>'}<span>${esc(msg)}</span>`; t.className = error ? 'error' : '';
  if (top) { try { t.hidePopover(); } catch {} t.showPopover(); } else t.style.display = 'flex';
  clearTimeout(toast.t); toast.t = setTimeout(() => (top ? t.hidePopover() : (t.style.display = 'none')), error ? 8000 : 4000);
  t.onclick = () => { clearTimeout(toast.t); top ? t.hidePopover() : (t.style.display = 'none'); };
}
const badge = (label, cls = '') => `<span class="badge ${cls}">${esc(label)}</span>`;
const STATUS = { draft: ['未発行', 'gray'], issued: ['発行済', ''], partial: ['一部入金', 'amber'], credit: ['マイナス請求', 'amber'], paid: ['入金済', 'green'], POSTED: ['計上済', 'green'], REVERSED: ['取消済', 'gray'], DRAFT: ['下書き', 'gray'] };
const status = s => badge(...(STATUS[s] || [s, 'gray']));
const nameOf = (kind, code) => masters[kind]?.find(r => r.code === code)?.name || code || '';
const active = kind => (masters[kind] || []).filter(r => r.active);
// 適用コード（摘要）マスタ（2026-11-04 打合せ No.7・11・13）：コードを入れると摘要の名称を出す。候補は datalist dl-tekiyo
const tekiyoName = code => { const c = String(code || '').trim(); return c ? active('tekiyo').find(x => x.code === c)?.name : undefined; };
// 定時請求の摘要コード欄：桁数で摘要コード（3 桁以内）と工事コード（6～7 桁。2026-11-26）を見分けて欄の下に表示（2026-11-24 打合せ No.15）。4・5 桁は赤
const memoCodeKind = el => {
  const out = el?.parentElement?.querySelector('[data-mck]'); if (!out) return;
  const v = el.value.trim(), nm = tekiyoName(v);
  out.className = 'small'; out.textContent = !v ? '' : /^\d{6,7}$/.test(v) ? '工事コード' : /^\d{1,3}$/.test(v) ? (nm !== undefined ? '摘要コード' : '摘要コード（マスタになし）') : '摘要は 3 桁以内・工事は 6～7 桁';
  if (v && !/^(\d{1,3}|\d{6,7})$/.test(v)) out.className = 'small check-ng'; else if (v && nm === undefined && !/^\d{6,7}$/.test(v)) out.className = 'small muted';
};
const tekiyoList = () => `<datalist id="dl-tekiyo">${active('tekiyo').map(x => `<option value="${esc(x.code)}">${esc(x.name)}</option>`).join('')}</datalist>`;
// 摘要名の欄：摘要コードを選ぶ（マスタにあるコードになる）と、摘要名をそのコードの名称に入れ替える（2026-11-23 ユーザー指示：更新の画面で摘要コードを選んでも摘要が変わらない。
// 以前は手で書いた摘要を上書きしなかった）。あとから摘要名を直接書き換えるのは自由。打ちかけのコードが途中でマスタのコードに当たって入れ替えたときは、
// マスタにないコード（工事コードなど）になったら元の摘要名に戻す
const tekiyoFill = (codeEl, memoEl) => {
  if (!codeEl || !memoEl) return;
  const nm = tekiyoName(codeEl.value), auto = memoEl.dataset.auto, isAuto = auto !== undefined && memoEl.value === auto;
  if (!isAuto) memoEl.dataset.prev = memoEl.value;   // コードの名称で入れ替える前の摘要名
  const v = nm ?? (isAuto && memoEl.dataset.prev !== undefined ? memoEl.dataset.prev : memoEl.value);
  if (nm !== undefined) memoEl.dataset.auto = nm; else if (isAuto && memoEl.dataset.prev !== undefined) delete memoEl.dataset.auto;
  if (v !== memoEl.value) { memoEl.value = v; memoEl.dispatchEvent(new Event('input', { bubbles: true })); }
};
// 摘要名を手入力したとき（2026-11-23 ユーザー指示）：摘要マスタに似た摘要があれば摘要コードを自動で入れる。無ければ摘要マスタに登録するかトーストで尋ねる。
// 似た摘要＝空白・全角半角・大文字小文字を除いて同じ、または一方が他方を含む（2 文字以上。複数あれば文字数の差が最も小さいもの）。
// 摘要コード欄にマスタにないコード（工事コードなど）が入っているときは何もしない。登録するコードはマスタの 6 桁以内のコードの最大＋1（あとで摘要マスタで変えられる）
const tkNorm = s => String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
// 名称が似たマスタの行（摘要マスタ・業者マスタ共通）
const nameMatch = (list, text) => {
  const m = tkNorm(text); if (!m) return null;
  const eq = list.find(x => tkNorm(x.name) === m); if (eq || m.length < 2) return eq || null;
  const near = list.filter(x => { const n = tkNorm(x.name); return n.length >= 2 && (n.includes(m) || m.includes(n)); });
  return near.sort((a, b) => Math.abs(tkNorm(a.name).length - m.length) - Math.abs(tkNorm(b.name).length - m.length))[0] || null;
};
const tekiyoMatch = memo => nameMatch(active('tekiyo'), memo);
// 新しく登録するコード：マスタの数字のコード（re に合うもの）の最大＋1（桁数は最大のコードにそろえる）
const nextCode = (list, re) => {
  const cs = (list || []).map(x => x.code).filter(c => re.test(c)); if (!cs.length) return '1';
  const top = cs.reduce((a, b) => (Number(b) > Number(a) ? b : a)), n = String(Number(top) + 1);
  return n.length < top.length ? n.padStart(top.length, '0') : n;
};
const tekiyoNextCode = () => nextCode(masters.tekiyo, /^\d{1,6}$/);
// 確認のトースト（ボタン付き）：ダイアログの中から出すときはダイアログの中に置き（ダイアログの外は押せないため）、popover で最上位に出す（ダイアログに切られないよう）。15 秒で消える
function toastAsk(host, msg, okLabel, onOk) {
  host.querySelector(':scope > .toast-ask')?.remove();
  const t = document.createElement('div'); t.className = 'toast-ask'; t.setAttribute('role', 'alertdialog'); t.setAttribute('popover', 'manual');
  t.innerHTML = `<span>${esc(msg)}</span><span class="toast-ask-btns"><button type="button" class="primary mini" data-k="ok">${esc(okLabel)}</button><button type="button" class="mini" data-k="no">しない</button></span>`;
  const close = () => { clearTimeout(tm); t.remove(); }, tm = setTimeout(close, 15000);
  t.addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b) return; e.preventDefault(); e.stopPropagation();
    if (b.dataset.k === 'ok') { b.disabled = true; try { await onOk(); } catch (er) { toast(er.message, true); } }
    close();
  });
  host.append(t); try { t.showPopover(); } catch {}
}
// ask：マスタに無いとき登録するか尋ねる（定時請求入力では尋ねない。2026-11-24 ユーザー指示。似た摘要のコードの自動入力はそのまま）
const tekiyoGuess = (memoEl, codeEl, ask = true, short = false) => {   // short：摘要コードは 3 桁以内だけ（定時請求。2026-11-24 打合せ No.15）
  if (!memoEl || !codeEl) return;
  const memo = memoEl.value.trim(), cur = codeEl.value.trim(), curName = tekiyoName(cur);
  if (!memo || (cur && curName === undefined) || (curName !== undefined && tkNorm(curName) === tkNorm(memo))) return;
  const hit = tekiyoMatch(memo);
  if (hit && (!short || /^\d{1,3}$/.test(hit.code))) { codeEl.value = hit.code; return; }
  if (short) return;
  if (!ask || !canWrite() || memo.length > 40) return;   // 摘要マスタの摘要は 40 文字まで
  toastAsk(memoEl.closest('dialog') || document.body, `「${memo}」は摘要マスタにありません。摘要マスタに登録しますか？`, '登録する', async () => {
    const code = tekiyoNextCode();
    await post('/api/masters/tekiyo', { mode: 'create', record: { code, name: memo, active: true } });
    await loadMasters();
    document.querySelectorAll('#dl-tekiyo').forEach(d => { d.outerHTML = tekiyoList(); });
    if (memoEl.isConnected && (!codeEl.value.trim() || tekiyoName(codeEl.value) !== undefined)) codeEl.value = code;
    toast(`摘要マスタに登録しました（摘要コード ${code}）`);
  });
};
// 小口現金の支払先名を手入力したとき（2026-11-23 ユーザー指示：摘要と同じ）：業者マスタに似た業者があれば支払先コードを自動で入れる（名称は業者マスタの業者名になる）。
// 無ければ業者マスタに登録するかトーストで尋ねる。登録は業者コード（マスタの数字のコードの最大＋1）と業者名だけ（振込先などはあとで業者マスタで入れる）
const vendorGuess = (nameEl, codeEl) => {
  if (!nameEl || !codeEl) return;
  const name = nameEl.value.trim(); if (!name || codeEl.value.trim()) return;
  const setCode = code => { codeEl.value = code; codeEl.dispatchEvent(new Event('input', { bubbles: true })); };
  const hit = nameMatch(active('vendors'), name);
  if (hit) return setCode(hit.code);
  if (!canWrite() || name.length > 200) return;   // 業者名は 200 文字まで
  toastAsk(nameEl.closest('dialog') || document.body, `「${name}」は業者マスタにありません。業者マスタに登録しますか？`, '登録する', async () => {
    const code = nextCode(masters.vendors, /^\d{1,12}$/);
    await post('/api/masters/vendors', { mode: 'create', record: { code, name, active: true } });
    await loadMasters();
    document.querySelectorAll('#dl-ex-payees').forEach(d => { d.innerHTML = active('vendors').map(x => `<option value="${esc(x.code)}">${esc(x.name)}</option>`).join(''); });
    if (nameEl.isConnected && !codeEl.value.trim()) setCode(code);
    toast(`業者マスタに登録しました（業者コード ${code}）`);
  });
};
const options = (list, value, { blank, label = r => `${r.code} ${r.name}`, val = r => r.code } = {}) =>
  (blank !== undefined ? `<option value="">${esc(blank)}</option>` : '') + list.map(r => `<option value="${esc(val(r))}" ${String(val(r)) === String(value ?? '') ? 'selected' : ''}>${esc(label(r))}</option>`).join('');
const siteOptions = (customer, value, blank) => options((masters.sites || []).filter(s => s.customer === customer && (s.active || `${s.code}|${s.suffix}` === value)), value, { blank, val: s => `${s.code}|${s.suffix}`, label: s => `${s.code}-${s.suffix} ${s.name}` });
// oneLine：各セルを 1 行表示。文字の項目は幅 20 文字程度で切り、カーソルを当てると全体を表示（2026-11-17 ユーザー指示。同日「全一覧に適用」で既定を on）
// 入力欄・ボタンのあるセルは切らない（1 行表示だけ）
// narrow：その列の左右の余白を詰める（2026-11-17 出荷伝票一覧の運賃）
// w：その列だけ幅を em で狭める（2026-11-17 出荷伝票一覧の現場名など。右端の［詳細］が見えるように）
// tip：切れていなくても常にマウスを乗せると全文を表示（定時請求一覧の業者・摘要。2026-11-20 ユーザー指示）
const clip = (t, w, tip) => { t = String(t ?? ''); return `<span class="clip"${w ? ` style="max-width:${w}em"` : ''}${t && (tip || t.length > (w || 20)) ? ` title="${esc(t)}"` : ''}>${esc(t)}</span>`; };
const clipHtml = h => (/<(input|select|textarea|button)|class="actions"/.test(h) ? h : `<span class="clip">${h}</span>`);
document.addEventListener('mouseover', e => { const c = e.target.closest?.('.one-line .clip'); if (c && !c.title && c.scrollWidth > c.clientWidth) c.title = c.innerText; });
function table(cols, rows, { empty = 'データがありません', foot, rowClass, rowAttr, oneLine = true } = {}) {
  if (!rows.length) return `<div class="empty">${esc(empty)}</div>`;
  return `<div class="table-wrap"><table${oneLine ? ' class="one-line"' : ''}><thead><tr>${cols.map(c => `<th class="${c.num ? 'num' : ''}${c.narrow ? ' narrow' : ''}">${c.head ?? esc(c.label)}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr class="${rowClass ? rowClass(r) : ''}"${rowAttr ? ' ' + rowAttr(r) : ''}>${cols.map(c => `<td class="${c.num ? 'num' : ''} ${c.cls || ''}${c.narrow ? ' narrow' : ''}">${c.html ? (oneLine && !c.num ? clipHtml(c.html(r)) : c.html(r)) : oneLine && !c.num ? clip(c.value(r), c.clipW, c.tip) : esc(c.value(r))}</td>`).join('')}</tr>`).join('')}</tbody>${foot ? `<tfoot><tr>${foot.map(f => `<td class="num">${f ?? ''}</td>`).join('')}</tr></tfoot>` : ''}</table></div>`;
}
const field = (label, input, { req, hint, wide } = {}) => `<label class="field ${req ? 'req' : ''} ${wide ? 'wide' : ''}"><span>${esc(label)}</span>${input}${hint ? `<small>${esc(hint)}</small>` : ''}</label>`;
const monthInput = (name, value) => `<input type="month" name="${name}" value="${esc(value)}" data-filter>`;
const filterSelect = (name, list, value, blank) => `<select name="${name}" data-filter>${options(list, value, { blank })}</select>`;
// 入力した文字の部分一致で候補を出す検索条件（コード・名称のどちらでも）。「検索」でコードに直す（comboCode）。2026-10-27
const comboFilter = (name, kind, value, placeholder, id = '') => { const x = (masters[kind] || []).find(r => r.code === value);
  return `<input name="${name}" ${id ? `id="${id}"` : ''} list="dl-f${name}" data-combo="${kind}" data-filter value="${esc(x ? `${x.code} ${x.name}` : value || '')}" placeholder="${esc(placeholder)}" title="${esc(placeholder)}" autocomplete="off" style="width:220px">
    <datalist id="dl-f${name}">${(masters[kind] || []).filter(r => r.active !== false).map(r => `<option value="${esc(`${r.code} ${r.name}`)}"></option>`).join('')}</datalist>`; };
// 部分一致で検索する得意先の入力欄（サーバーがコード・名称の部分一致で探す）の候補：値＝コード、表示＝名称
const custHints = () => `<datalist id="dl-pcust">${active('customers').map(x => `<option value="${esc(x.code)}">${esc(x.name)}</option>`).join('')}</datalist>`;
const comboCode = el => { const t = el.value.trim(), list = masters[el.dataset.combo] || []; if (!t) return '';
  const hit = list.find(r => r.code === t || `${r.code} ${r.name}` === t), part = hit ? [hit] : list.filter(r => r.code.includes(t) || (r.name || '').includes(t));
  if (part.length === 1) return part[0].code;
  toast(`${el.title}「${t}」は${part.length ? `${part.length}件該当します。候補から選んでください` : '該当がありません'}`, true); el.focus(); return null; };
const page = (title, sub, actionsHtml, body) => `<div class="page"><div class="page-head"><div><h1>${esc(title)}</h1></div><div class="filters">${actionsHtml || ''}</div></div>${body}</div>`;
const csvLink = (kind, q = {}) => `<a class="button" href="/api/export/${kind}?${qs(q)}" download>⇩ CSV</a>`;

// Modal with top-right X and bottom close/cancel button. onSubmit returns truthy to close.
// sample：新規の入力画面に「サンプル入力」アイコンを付け、空欄に見本の値を入れる（関数なら汎用の入力の後に呼ぶ。画面独自のサンプル入力がある画面は sampleButton を直接置く）
function modal({ title, body, submit, onSubmit, wide = false, onOpen, danger = false, sample = false, headExtra = '' }) {
  const d = $('#dialog'), form = $('#modal-form');
  d.classList.toggle('wide', wide); $('#modal-title').textContent = title;
  // headExtra：表題の右に置く入力（定時請求データ入力の組織。2026-11-25 ユーザー指示）。表題はフォームの外なので入力には form="modal-form" を付ける
  { const h = d.querySelector('.modal-head'), old = h.querySelector('.modal-head-extra'); if (old) old.remove(); if (headExtra) h.insertAdjacentHTML('beforeend', `<div class="modal-head-extra">${headExtra}</div>`); } $('#modal-body').innerHTML = (sample ? sampleButton : '') + body + '<p class="form-error" id="form-error"></p>';
  $('#modal-foot').innerHTML = `${submit ? `<button type="submit" class="${danger ? 'danger' : 'primary'}" id="modal-submit">${esc(submit)}</button>` : ''}<button type="button" id="modal-cancel">閉じる</button>`;   // ［キャンセル］→［閉じる］にして最後に置く（2026-11-18 ユーザー指示：UI 統一）
  const close = () => { d.close(); form.onsubmit = null; };
  $('#modal-cancel').onclick = close; $('#modal-x').onclick = close;
  form.onsubmit = async e => {
    e.preventDefault(); if (!onSubmit) return close();
    const btn = $('#modal-submit'); btn.disabled = true; $('#form-error').textContent = '';
    try { if ((await onSubmit(Object.fromEntries(new FormData(form)), form)) !== false) close(); }
    catch (err) { $('#form-error').textContent = err.message; toast(err.message, true); }
    finally { btn.disabled = false; }
  };
  // 登録時のエラーは入力を直したら消す（2026-11-06 ユーザー指摘：一度出たメッセージが残る）
  form.oninput = form.onchange = () => { const fe = $('#form-error'); if (fe?.textContent) fe.textContent = ''; };
  d.showModal(); onOpen?.(form);
  if (sample) form.querySelector('[data-sample]')?.addEventListener('click', () => { fillSampleForm(form); if (typeof sample === 'function') sample(form); });
}
// 汎用のサンプル入力：空欄だけを埋める（入力済み・0 の金額・パスワード・ファイル・チェックは変えない）。明細の表は先頭行だけ
function fillSampleForm(f) {
  const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  for (const el of f.elements) {
    if (!el.name || el.disabled || el.readOnly || ['hidden', 'password', 'file', 'checkbox', 'radio'].includes(el.type) || (el._combo || el).offsetParent === null) continue;
    const tr = el.closest('tbody tr'); if (tr && tr !== tr.parentElement.firstElementChild) continue;
    const label = el.closest('label')?.querySelector('span')?.textContent || el.closest('td')?.dataset.label || '', key = `${el.name} ${label}`.toLowerCase(), max = el.maxLength > 0 ? el.maxLength : 20;
    if (el.tagName === 'SELECT') { if (el.value) continue; const o = [...el.options].filter(x => x.value); if (!o.length) continue; el.value = o[rnd(0, o.length - 1)].value; }
    else if (el.value) continue;
    else if ((el.dataset.fp || el.type) === 'date') el._flatpickr ? el._flatpickr.setDate(today(), true) : (el.value = today()); // カレンダー（datepick.js）に置き換えた入力も
    else if ((el.dataset.fp || el.type) === 'month') el._flatpickr ? el._flatpickr.setDate(thisMonth(), true) : (el.value = thisMonth());
    else if ((el.dataset.fp || el.type) === 'time') continue;
    else if (/税率/.test(key)) el.value = [8, 10][rnd(0, 1)];
    else if (/率|ratio/.test(key)) el.value = rnd(1, 50);
    else if (/表示順|seq|sort/.test(key)) el.value = rnd(1, 99);
    else if (el.type === 'number' || el.classList.contains('num')) {
      const range = (el.closest('label')?.querySelector('small')?.textContent || '').match(/(\d+)\s*[〜~～]\s*(\d+)/); // 入力欄の補足「1〜31」などの範囲
      el.value = range ? rnd(+range[1], +range[2]) : /数量|quantity|qty/.test(key) ? rnd(1, 20) : /単価|price/.test(key) ? rnd(10, 300) * 10 : Math.min(rnd(1, 99) * 1000, 10 ** max - 1);
    }
    else if (el.tagName === 'TEXTAREA') el.value = 'サンプル入力';
    else if (/(\d+)桁/.test(label)) { const n = +label.match(/(\d+)桁/)[1]; el.value = String(rnd(1, 10 ** n - 1)).padStart(n, '0'); } // 「銀行(4桁)」など
    else if (/kana|カナ/.test(key)) el.value = 'サンプル'.slice(0, max);
    else if (/tel|fax|電話/.test(key)) el.value = `052-000-${rnd(1000, 9999)}`.slice(0, max);
    else if (/post|郵便/.test(key)) el.value = '4600000'.slice(0, max);
    else if (/mail/.test(key)) el.value = 'sample@example.com'.slice(0, max);
    else if (/code|コード|番号|枝番|suffix/.test(key)) el.value = String(rnd(1, 10 ** Math.min(max, 4) - 1)).padStart(Math.min(max, 4), '0');
    else el.value = `サンプル${rnd(10, 99)}`.slice(0, max);
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  toast('サンプルの値を入れました（登録はまだです）');
}
const confirmBox = (title, message, run, label = '実行') => modal({ title, body: `<p>${esc(message)}</p>`, submit: label, danger: true, onSubmit: async () => { await run(); } });
async function act(fn, msg) { try { const r = await fn(); if (msg) toast(typeof msg === 'function' ? msg(r) : msg); await render(); return r; } catch (e) { toast(e.message, true); } }

// ---------- マスタの選択リスト：直接入力もできるコンボ（2026-10-29） ----------
// マスタ由来の <select> の前に入力欄（datalist で候補）を置き、select は隠して値・change イベントをそのまま使う。
// コード（例 V002）・「コード 名称」・名称の一部（候補が1件）で決まる。フォーカスすると全候補を出す（入力済みの値は placeholder に退避）
const COMBO_SELECT = ['closing', 'pclosing', 'bclosing', 'customer', 'otherCustomer', 'vendor', 'item', 'product', 'material', 'account', 'sub', 'dept', 'site', 'sitePick', 'operator', 'bankCode', 'payBank', 'invoiceBank', 'deliveryKbn', 'weather', 'unit', 'taxCode']
  .map(n => `select[name="${n}"]`).concat('select[data-pick]', '#pi-dept', '#pr-bank', '#bill-closing', '#rep-closing').join(',');
// 締日の選択は候補（5・10・15・20・25・月末）のほか 1〜31 の日を手入力できる（例 27 → 27日。「末」を含めば月末。2026-11-18 ユーザー指示）
const CLOSING_FREE = 'select[name="closing"], select[name="pclosing"], select[name="bclosing"], #bill-closing, #rep-closing';
const parseClosing = t => { t = String(t ?? '').trim(); if (/末/.test(t)) return 31; const m = t.match(/^(\d{1,2})\s*日?(締)?$/), d = m ? Number(m[1]) : 0; return d >= 1 && d <= 31 ? d : 0; };
const SELECT_VALUE = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value'), SELECT_INDEX = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex');
let comboSeq = 0;
// 入力したときだけ候補を出す欄（フォーカスしただけでは一覧を出さない。2026-11-23 ユーザー指示：定時請求・小口現金の科目）
const COMBO_TYPE_ONLY = '#ex-lines select[name="account"]';
function comboize(sel) {
  if (sel._combo || sel.multiple) return;
  const id = `cmb-${++comboSeq}`, inp = document.createElement('input'), dl = document.createElement('datalist');
  inp.type = 'text'; inp.className = 'combo-input'; inp.autocomplete = 'off'; inp.setAttribute('list', id); inp.dataset.for = sel.name || sel.id; dl.id = id;
  if (sel.title) inp.title = sel.title; if (sel.getAttribute('style')) inp.setAttribute('style', sel.getAttribute('style')); if (sel.getAttribute('aria-label')) inp.setAttribute('aria-label', sel.getAttribute('aria-label'));
  // 欄の幅：.field・帳票入力欄の中は 100%（CSS）、それ以外（表の行・検索条件）は select の表示幅
  const w = sel.getBoundingClientRect().width; if (w && !sel.closest('.field, .sv') && !sel.style.width) inp.style.width = Math.max(w, 90) + 'px';
  if (sel.required) { inp.required = true; sel.required = false; }
  sel._combo = inp; sel.classList.add('combo-select'); sel.before(inp, dl);
  const opts = () => [...sel.options], text = o => o.textContent.trim(), cur = () => sel.options[SELECT_INDEX.get.call(sel)];
  const sync = () => { const o = cur(); inp.value = o && o.value !== '' ? text(o) : ''; inp.placeholder = o && o.value === '' ? text(o) : ''; inp.disabled = sel.disabled; inp.classList.remove('combo-ng'); };
  // option の title（処税率の内容など）は候補一覧に label として並べて表示する（2026-10-31）
  const typeOnly = sel.matches(COMBO_TYPE_ONLY); let all = '';
  const list = () => { dl.innerHTML = !typeOnly || inp.value.trim() ? all : ''; };
  const build = () => { all = opts().map(o => `<option value="${esc(text(o))}"${o.title ? ` label="${esc(o.title)}"` : ''}></option>`).join(''); sync(); list(); };
  const find = t => { t = t.trim(); const os = opts(), lt = t.toLowerCase(); if (!t) return os.find(o => o.value === '') || null;
    const hit = os.find(o => text(o) === t) || os.find(o => o.value === t) || os.find(o => o.value !== '' && text(o).startsWith(t + ' ')); if (hit) return hit;
    if (sel.matches(CLOSING_FREE)) { const d = parseClosing(t); if (d) { let o = os.find(x => x.value === String(d)); if (!o) { o = new Option(d === 31 ? (os.some(x => text(x) === '末日') ? '末日' : '月末') : `${d}日`, String(d)); sel.add(o); } return o; } }
    const part = os.filter(o => o.value !== '' && `${text(o)} ${o.title}`.toLowerCase().includes(lt)); return part.length === 1 ? part[0] : null; };
  const pick = (o, final) => {
    if (!o) { if (!final) return; const blank = opts().find(x => x.value === '');
      if (blank && SELECT_VALUE.get.call(sel) !== '') { SELECT_VALUE.set.call(sel, ''); sel.dispatchEvent(new Event('change', { bubbles: true })); }
      inp.classList.add('combo-ng'); if (!blank) { sync(); toast('候補にありません。一覧から選んでください', true); } return; }
    const changed = SELECT_VALUE.get.call(sel) !== o.value; SELECT_VALUE.set.call(sel, o.value); if (final) sync();
    if (changed) sel.dispatchEvent(new Event('change', { bubbles: true }));
  };
  Object.defineProperty(sel, 'value', { configurable: true, get() { return SELECT_VALUE.get.call(this); }, set(v) { SELECT_VALUE.set.call(this, v); sync(); } });
  Object.defineProperty(sel, 'selectedIndex', { configurable: true, get() { return SELECT_INDEX.get.call(this); }, set(v) { SELECT_INDEX.set.call(this, v); sync(); } });
  sel.addEventListener('change', () => { if (document.activeElement !== inp) sync(); });
  new MutationObserver(build).observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'selected'] });
  // 候補を選んだ（全文一致）ときはすぐ反映。入力途中はフォーカスを外したとき（Tab・Enter で次の項目へ）に確定
  inp.addEventListener('input', () => { if (typeOnly) list(); inp.classList.remove('combo-ng'); const t = inp.value.trim(), o = opts().find(x => text(x) === t); if (o) pick(o, false); });
  inp.addEventListener('focus', () => { if (inp.value) { inp.placeholder = inp.value; inp.value = ''; } if (typeOnly) list(); });
  inp.addEventListener('blur', () => { if (!inp.value && inp.placeholder && cur()?.value !== '') return sync(); pick(find(inp.value), true); });
  // Enter でも確定して表示を直す（「27」→「27日」。次の項目が無くフォーカスが残る場合も。2026-11-20 ユーザー指示）
  inp.addEventListener('keydown', e => { if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return; if (!inp.value && inp.placeholder && cur()?.value !== '') return sync(); pick(find(inp.value), true); });
  build();
}
const comboizeIn = root => { if (root.matches?.(COMBO_SELECT)) comboize(root); root.querySelectorAll?.(COMBO_SELECT).forEach(comboize); };
new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) comboizeIn(n); }).observe(document.documentElement, { childList: true, subtree: true });
// 数量・金額がマイナスのときは赤字（2026-11-17 ユーザー指示：すべての画面）。数値の欄（.num・.amount・KPI）の先頭が「-」＋数字なら is-neg を付ける。
// 描画・書き換えのたびに（MutationObserver）、入力欄は入力のたびに付け直す
const NEG_SEL = '.num, .amount, .kpi b', NEG_RE = /^[-−]\s*[\d.,]*\d/;
const markNeg = el => el.classList.toggle('is-neg', NEG_RE.test(String(el.matches('input, textarea') ? el.value : el.textContent).trim()));
let negQueued = false;
const markNegAll = () => { negQueued = false; document.querySelectorAll(NEG_SEL).forEach(markNeg); };
new MutationObserver(() => { if (!negQueued) { negQueued = true; requestAnimationFrame(markNegAll); } }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
['input', 'change'].forEach(t => document.addEventListener(t, e => { if (e.target.matches?.(NEG_SEL)) markNeg(e.target); }));
// 画面の日付は帳票と同じ yy/mm/dd（2026-11-23 ユーザー指示：現行どおり。表のセルに続き、見出し・締切日・期間・説明文など画面の文字すべて）。
// 文字の中の 2026-12-15（時刻つきの 2026-12-15T10:00 も）を 26/12/15 に書き換える。入力欄（値）はそのまま。データ（API の値）は変えない
const YMD_RE = /(?<![\d/-])\d{2}(\d{2})-(\d{2})-(\d{2})(?:T(?=\d{2}:\d{2})|(?![\d-]))/g;
const YMD_SKIP = 'script, style, textarea, [contenteditable=""], [contenteditable="true"]';
// 年月（2026-11）も 2026/11（2026-11-24 ユーザー指示）
const YM_RE = /(?<![\d/-])(20\d{2})-(0[1-9]|1[0-2])(?![\d-])/g;
const yyText = n => { const t = n.nodeValue; if (t.length < 7 || !/\d{4}-\d{2}/.test(t) || n.parentElement?.closest(YMD_SKIP)) return; const u = t.replace(YMD_RE, (m, y, mo, d) => `${y}/${mo}/${d}${m.length > 10 ? ' ' : ''}`).replace(YM_RE, '$1/$2'); if (u !== t) n.nodeValue = u; };
const yyTree = root => { if (root.nodeType === 3) return yyText(root); if (root.nodeType !== 1) return; const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); for (let n = w.nextNode(); n; n = w.nextNode()) yyText(n); };
let ymdQueue = new Set(), ymdQueued = false;
const yyDateAll = () => { ymdQueued = false; const q = ymdQueue; ymdQueue = new Set(); q.forEach(n => n.isConnected && yyTree(n)); };
new MutationObserver(rs => { rs.forEach(r => (r.type === 'characterData' ? ymdQueue.add(r.target) : r.addedNodes.forEach(n => ymdQueue.add(n)))); if (!ymdQueued && ymdQueue.size) { ymdQueued = true; requestAnimationFrame(yyDateAll); } }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
if (document.body) yyTree(document.body); else document.addEventListener('DOMContentLoaded', () => yyTree(document.body));

// ---------- navigation ----------
// 小メニュー（サイドバー）：#画面/小メニュー で直接開ける。q＝従来のタブ等の条件、tools＝上部の検索・登録ボタンを出すか（既定は先頭と q 付きのみ）
const SUBMENUS = {
  // 出荷予定・納品書発行は機能一覧の範囲外（推定実装）のため小メニューを無効表示（納品書発行は 2026-10-24）（2026-10-23、要否は大西さんに確認。画面・API は残す）
  // 売掛金計上は 2026-11-16 に先頭へ追加（2026-11-17 名称を 売上計上 → 売掛金計上 に訂正。同日、出荷伝票一覧と同じ画面 → 専用画面：締日20日固定・実行・自動仕訳リスト Excel）
  shipments: [{ k: 'sales', l: '売掛金計上', tools: false }, { k: 'slips', l: '出荷伝票一覧', tools: true }, // 10/27 打合せ：画面の題名を「出荷伝票一覧」に。2026-11-18 出荷伝票一覧 → 売掛金計上 の順 → 2026-11-20 ユーザー指示で機能一覧 2-1（11/16）どおり 売掛金計上 を 出荷伝票一覧 の上に戻す
    /* 出荷予定・納品書発行・出荷・売上帳票は 2026-11-17 にメニューから削除（ユーザー指示。画面の部品・API は残す） */
    { k: 'reports', l: '出荷・売上帳票' }],   // 出荷・売上帳票：2026-11-20 user01 だけ表示 → 同日ユーザー指示で全ログインに表示（機能一覧 12-4・12-5 開発対象）
  // 発行前確認一覧は 2026-10-25 非表示 → 2026-10-27 再表示（確認事項 F）→ 2026-10-27 再び非表示（画面・API は残す）
  // 請求書発行は 2026-10-27 に請求一覧照会から分けた（10/26 打合せ・提案書 P13。照会は確認と発行確認表の出力だけ）
  invoices: [{ k: 'precheck', l: '発行前確認一覧', q: { view: 'precheck' }, hidden: true }, { k: 'create', l: '請求データ作成', tools: false }, { k: 'list', l: '請求一覧照会', tools: true }, { k: 'issue', l: '請求書発行', q: { view: 'issue' } }, /* 請求帳票は 2026-11-17 ユーザー指示でメニューから削除（画面の部品・API は残す） */ { k: 'balance', l: '得意先別残高照会', q: { view: 'balance' }, noUser01: true }, { k: 'ledger', l: '請求残高照会', q: { view: 'ledger' }, noUser01: true }],   // noUser01：user01 のときはメニューに出さない（2026-11-17 ユーザー指示）
  // 入金予定一覧は 2026-10-27 削除 → 2026-11-01 復元（確認事項 P の回答③：入金予定一覧で予定日を過ぎた未入金を確認する）
  // 入金一覧・入金予定チェックリストは 2026-10-27 非表示（10/27 打合せ：消込の結果は入金消込の一覧で確認、入金予定チェックリストは不要。画面・API は残す）
  // 入金予定チェックリストは 2026-11-05 再表示（ユーザー指示）
  // 入金予定チェックリストは 2026-11-09 再び非表示（ユーザー指示。帳票設計 D-029「作成しない」に合わせる。画面・API は残す）
  // 入金消込は 2026-11-01 非表示（ユーザー指示。現行入金処理で入金する。画面・API は残す）
  // 入金処理は 2026-11-09 から一覧 →［＋ 新規登録］／［修正］で入力画面（ユーザー指示：他の画面と同じ流れ）
  receipts: [{ k: 'targets', l: '入金消込', q: { tab: 'targets' }, hidden: true }, { k: 'legacy', l: '入金処理', q: { tab: 'legacy' }, tools: true }, { k: 'plan', l: '入金予定一覧', q: { tab: 'plan' } }, { k: 'list', l: '入金一覧', tools: true, hidden: true }, { k: 'schedule', l: '入金予定チェックリスト', hidden: true }, { k: 'post', l: '入金計上', tools: false /* 2026-11-27 ユーザー指示：他の計上と同じ形 */ }],
  // 10/21 打合せの処理順（実在庫登録 → 配合計算 → 材料受払表 → 在庫計上）に並べる
  // 在庫登録リスト・配合計算・材料受払表は 2026-11-02 にそれぞれ小メニューに分けた（ユーザー指示）
  // 配合計算は自分の画面を出す（2026-11-04 ユーザー指示。以前は材料受払表の画面へ移っていた）。現行の配合計算処理は配合マスタ・配合単価と無関係で、結果が材料受払表（2026-11-02 ユーザー回答）
  inventory: [{ k: 'count', l: '実在庫登録', tools: false }, { k: 'register', l: '在庫登録リスト' }, { k: 'mix', l: '配合計算' }, { k: 'mixxl', l: '配合計算結果表', noUser01: true } /* 2026-11-25 ユーザー指示（名前も同日指示）。user01 は非表示（2026-11-26 ユーザー指示） */, { k: 'ledger', l: '材料受払表' }, { k: 'post', l: '在庫計上', tools: false }, { k: 'list', l: '在庫一覧', tools: true, hidden: true /* メニューは非表示（2026-11-26 ユーザー指示。画面は残す） */ }],   // 在庫一覧は 2026-11-08 小メニュー非表示 → 2026-11-20 user01 だけ表示 → 同日ユーザー指示「user01 に出るメニューは全ログインに」で全ログインに表示
  purchases: [{ k: 'list', l: '商品仕入一覧・登録' }, { k: 'reports', l: '商品仕入登録リスト' }, { k: 'itemlist', l: '商品別仕入一覧' } /* 2026-11-24 ユーザー指示：商品別仕入日報の期間版 */], // 2026-10-29 帳票を小メニューに分けた
  payables: [{ k: 'list', l: '定時請求一覧・入力' }, { k: 'reports', l: '定時請求入力明細表' }, { k: 'post', l: '定時請求計上', tools: false }],   // 定時請求計上は 2026-11-21 ユーザー指示
  cash: [{ k: 'list', l: '小口現金出納登録' }, { k: 'book', l: '小口現金出納簿' }],   // 名称「出納簿・定額資金・現金補充」→「小口現金出納簿」（2026-11-20 ユーザー指示）
  // 要件定義の業務順（2026-11-19 ユーザー指示）：振込先一覧（支払予定・口座の確認）→ 支払データ作成（全銀：未払から自動作成 → 全銀、機能一覧 14-1）→ 支払一覧・支払内訳入力（修正、14-7）→ 支払帳票（14-2〜14-5）→ 銀行別随時支払一覧表（14-6）。
  // 一覧の絞り込み（月・状態・CSV）は支払内訳入力の小メニューに出す（tools）
  payments: [{ k: 'transfer', l: '振込先一覧', tools: false }, { k: 'zengin', l: '支払データ作成（全銀）' }, { k: 'list', l: '支払一覧・支払内訳入力', tools: true }, { k: 'reports', l: '支払帳票', noUser01: true /* user01 は出さない（2026-11-20 ユーザー指示） */ }, { k: 'post', l: '支払計上', tools: false /* 2026-11-24 ユーザー指示：定時請求計上と同じ形。銀行別随時支払一覧表の前 */ }, { k: 'bank', l: '銀行別随時支払一覧表', q: { list: 'BANK' } }],   // 銀行別随時支払一覧表は自動仕訳リスト（帳票）の画面を支払メニューのまま表示（2026-11-19 ユーザー指示：メニューは移らない）,
  journals: [{ k: 'list', l: '仕訳一覧', noUser01: true }, { k: 'tb', l: '月次残高試算', q: { tab: 'tb' }, noUser01: true /* 仕訳一覧・月次残高試算は user01 は非表示（2026-11-26 ユーザー指示） */ }, { k: 'journal', l: '月次締め確認' /* 名称 自動仕訳別月次確定 → 月次確定チェック → 月次締め確認（2026-11-28 ユーザー指示）。月次確定 から 自動仕訳リスト（帳票）の前へ移す（2026-11-28 ユーザー指示）。画面は VIEWS.periods を使う */ }, { k: 'lists', l: '自動仕訳リスト（帳票）', q: { tab: 'lists' } }, { k: 'export', l: '会計連携' }, { k: 'link', l: '月次連携確認' /* 月次確定 から 会計連携 の次へ移す（2026-11-28 ユーザー指示）。 出力と取込完了を分ける（2026-11-27 ユーザー指示）。名称 連携取込完了 → 月次連携確認（同日ユーザー指示） */ }],
  external: [{ k: 'gslink', l: 'gsLink' }], // 2026-11-05 ユーザー指示
  // 月次確定の小メニュー（2026-11-27 ユーザー指示）：仕訳別確定（画面）・月次確定履歴照会（従来の月次確定の一覧）
  periods: [{ k: 'close', l: '月次確定' } /* 月全体の一括の月次確定（確定・解除。2026-11-28 ユーザー指示で再表示。管理者だけ、user01 は出さない）。自動仕訳別月次確定・月次連携確認は 仕訳・会計連携 に移した（同日） */],
  reports: [{ k: 'csv', l: 'CSV出力', tools: true, hidden: true /* 機能一覧・決定事項台帳に根拠がないため非表示（削除はしない。2026-11-24 ユーザー指示） */ }, { k: 'ar', l: '売掛金残高一覧', noUser01: true }, { k: 'ap', l: '未払残高一覧', noUser01: true } /* user01 は非表示（2026-11-26 ユーザー指示） */, { k: 'itempu', l: '商品別仕入一覧' } /* 商品仕入のメニューと同じもの（2026-11-24 打合せ No.24） */, { k: 'jv', l: '出資金（JV）帳票' }, { k: 'jvalloc', l: '入金分配端数調整登録' }, { k: 'daily', l: '日報出力' }], // 入金分配端数調整登録は 2026-11-03 に小メニューへ。日報出力は 2026-11-20 ユーザー指示（日報をまとめて出す）
};
// 1:n 入力画面（現場2・内訳科目2、2026-11-06 ／得意先別単価2、2026-11-07 ユーザー指示）は元のマスタの次に置く（元のマスタの画面はそのまま）。定義は ONE_TO_MANY
// マスタ2 のある元のマスタ（現場・内訳科目・得意先別単価・金融機関）は小メニューに出さない（2026-11-24 user01 → 同日 全ユーザー。user01 は URL でも開けない）。小メニューの名前は「…1」（例 現場マスタ1。2026-11-24 ユーザー指示）
// マスタ名の（…）はメニューに出さず「〇〇マスタ」とし、一覧画面の見出しに（…）を付ける（例 メニュー 金融機関マスタ → 見出し 金融機関マスタ（銀行・支店）。user01 の照会のみも見出しだけ。2026-11-24 ユーザー指示）
const masterName = (label, suffix = '', ro = false) => { const m = label.match(/^([^（]+)（(.+)）$/), base = m ? m[1].trim() : label, name = (m && !base.endsWith('マスタ') ? base + 'マスタ' : base) + suffix, note = [m?.[2], ro ? '照会のみ' : ''].filter(Boolean).join('・');
  return { l: name, title: note ? `${name}（${note}）` : name }; };
// user01 には出さないマスタ（現場・得意先別単価は 1:n 画面の方。2026-11-26 ユーザー指示。URL でも開けない。納入区分は同日「必要」で表示に戻した）
// 全ログインで小メニューに出さないマスタ（取引先コード変換表。2026-11-26 ユーザー指示。マスタ・会計連携での置き換えはそのまま）
const MASTER_HIDDEN = new Set(['partnerCodes']);
const MASTER_NO_U01 = new Set(['sites2', 'prices2', 'company', 'jv', 'mixes', 'matPrices', 'genka', 'weathers', 'units', 'operators']);
const subsOf = name => (name === 'masters' && meta?.masters ? Object.entries(meta.masters).flatMap(([k, x], _, __, two = Object.values(ONE_TO_MANY).some(o => o.after === k)) => [{ k, ...masterName(x.label, two ? '1' : '', noEditU01(k)), q: { kind: k }, noUser01: two || MASTER_NO_U01.has(k), hidden: two || MASTER_HIDDEN.has(k) }, ...Object.entries(ONE_TO_MANY).filter(([, x]) => x.after === k).map(([k2, x]) => ({ k: k2, ...masterName(x.label, '', noEditU01(x.child)), q: { kind: k2 }, noUser01: MASTER_NO_U01.has(k2) }))]) : SUBMENUS[name] || null);
const TITLES = {};
// 非表示にするメニュー（2026-10-22 ダッシュボードは使わない）。初期画面は表示メニューの先頭
const HIDDEN_MENUS = new Set(['dashboard']);
// サイドバー最下部に固定表示するメニュー（表示名）と、クリックで開閉するグループ（アイコン）
const PINNED_MENUS = { migration: '前提・確認事項' };
const FOLD_GROUPS = { '財務会計': '¥' };
const USER01_HIDE = new Set(['audit', 'users', 'external', 'migration']);   // user01 は財務会計・操作履歴・利用者管理・外部システム・前提・確認事項のメニューを出さない（2026-11-20 ユーザー指示）
const subHidden = s => (s.hidden && !(s.showUser01 && isUser01())) || (s.noUser01 && isUser01());   // showUser01：非表示の小メニューを user01 には出す（2026-11-20）
const noEditU01 = k => isUser01() && ['accounts', 'subaccounts'].includes(k);   // user01 は勘定科目・内訳科目マスタを照会だけ（編集・新規・CSV取込を出さない。2026-11-20 ユーザー指示）
const foldOpen = new Set((() => { try { return JSON.parse(localStorage.getItem('navFold') || '[]'); } catch { return []; } })());
const home = () => Object.keys(TITLES).find(k => !PINNED_MENUS[k]) || 'shipments';
function nav() {
  const list = session.menus.filter(m => !HIDDEN_MENUS.has(m.url.slice(1)) && !(m.url === '#periods' && (!isAdmin() || isUser01())) /* 月次確定は管理者だけ・user01 は出さない（2026-11-28） */ && !(isUser01() && (m.grp === '財務会計' || USER01_HIDE.has(m.url.slice(1))))), groups = [];
  const link = m => `<a class="nav-link" href="${esc(m.url)}" data-nav="${esc(m.url.slice(1))}"><i>${esc(m.icon)}</i>${esc(m.title)}${subsOf(m.url.slice(1)) ? '<b class="nav-caret">▸</b>' : ''}</a>`;
  for (const m of list) {
    const k = m.url.slice(1); TITLES[k] = m.title; if (PINNED_MENUS[k]) continue;
    let g = groups[groups.length - 1]; if (!g || g.name !== m.grp) groups.push(g = { name: m.grp, items: [] }); g.items.push(m);
  }
  $('#navigation').innerHTML = groups.map(g => FOLD_GROUPS[g.name]
    ? `<button type="button" class="nav-link nav-fold" data-fold="${esc(g.name)}"><i>${esc(FOLD_GROUPS[g.name])}</i>${esc(g.name)}<b class="nav-caret">▸</b></button><div class="nav-fold-body" data-fold-body="${esc(g.name)}" hidden>${g.items.map(link).join('')}</div>`
    : `${g.items.length === 1 && g.items[0].title === g.name ? '<div class="nav-group"></div>' : `<div class="nav-group">${esc(g.name)}</div>`}${g.items.map(link).join('')}`).join(''); // 見出しとメニュー名が同じ（外部システム）なら見出しの文字は出さない
  const pin = $('#nav-pin'); if (pin) pin.innerHTML = list.filter(m => PINNED_MENUS[m.url.slice(1)]).map(m => `<a class="nav-link nav-pin" href="${esc(m.url)}" data-nav="${esc(m.url.slice(1))}"><i>${esc(m.icon)}</i>${esc(PINNED_MENUS[m.url.slice(1)])}</a>`).join('');
  const foot = $('.sidebar-foot'); if (foot) foot.hidden = isUser01();   // 「PostgreSQL 業務テーブル接続 v…」も user01 は出さない（2026-11-20）
  const brand = $('.brand'); if (brand) brand.href = '#' + home();
}
// 開閉グループ：開いている画面がグループ内なら開く。それ以外は利用者の開閉を記憶
function navFolds() {
  $$('.nav-fold').forEach(b => {
    const name = b.dataset.fold, body = $(`.nav-fold-body[data-fold-body="${CSS.escape(name)}"]`), hasActive = !!body?.querySelector(`.nav-link[data-nav="${route.name}"]`);
    const open = foldOpen.has(name) || hasActive; if (body) body.hidden = !open; b.classList.toggle('open', open); b.classList.toggle('has-active', hasActive);
  });
}
document.addEventListener('click', e => {
  const b = e.target.closest('.nav-fold'); if (!b) return;
  const name = b.dataset.fold, body = $(`.nav-fold-body[data-fold-body="${CSS.escape(name)}"]`), opening = body?.hidden;
  if (opening) foldOpen.add(name); else foldOpen.delete(name);
  try { localStorage.setItem('navFold', JSON.stringify([...foldOpen])); } catch {}
  if (body) body.hidden = !opening; b.classList.toggle('open', !!opening);
});
// 開いている画面の小メニューをその下に展開
function navSubs() {
  $$('.nav-subs').forEach(x => x.remove());
  $$('.nav-link').forEach(a => a.classList.toggle('open', false));
  const subs = subsOf(route.name), link = $(`.nav-link[data-nav="${route.name}"]`);
  if (!subs || !link) return;
  link.classList.add('open');
  link.insertAdjacentHTML('afterend', `<div class="nav-subs">${subs.filter(s => !subHidden(s)).map(s => (s.disabled ? `<span class="nav-sub disabled" aria-disabled="true" title="現在は使用できません">${esc(s.l)}</span>` : `<a class="nav-sub ${s.k === route.sub ? 'active' : ''}" href="#${route.name}/${s.to || s.k}">${esc(s.l)}</a>`)).join('')}</div>`);
}
function parseHash() {
  const [path, q] = location.hash.slice(1).split('?'), [name, sub] = (path || '').split('/');
  return { name: name || '', sub: sub || '', q: Object.fromEntries(new URLSearchParams(q || '')) };
}
// 小メニューの決定：明示 → 条件（従来タブのURL）一致 → 先頭。小メニューの q を条件に足す
function resolveSub(r) {
  const subs = subsOf(r.name); if (!subs) return r;
  const usable = subs.filter(s => !s.disabled && !(s.noUser01 && isUser01())), hit = usable.find(s => s.k === r.sub), item = (hit?.to && usable.find(s => s.k === hit.to)) || hit || (!r.sub && usable.find(s => s.q && Object.entries(s.q).every(([k, v]) => r.q[k] === v))) || usable.find(s => !subHidden(s));
  return { ...r, sub: item.k, subItem: item, subTools: item.tools ?? (item === subs[0] || !!item.q), q: { ...r.q, ...(item.q || {}) } };
}
// freshNext：次の描画で DB を読む。画面のボタン（検索・タブ切替など）から go() したときは読み、サイドバーのメニュー・小メニューは読まない
let freshNext = false;
const takeFresh = () => { const f = freshNext; freshNext = false; return f; };
const go = (name, q = {}) => { freshNext = true; const path = name === route.name && route.sub ? `${name}/${route.sub}` : name, h = '#' + path + (Object.keys(q).length ? '?' + qs(q) : ''); if (location.hash === h) render({ fresh: takeFresh() }); else location.hash = h; };
// 一覧（1 行表示の表）の高さを「画面の下端まで」にする（2026-11-17 ユーザー指示：横にあふれても横スクロールバーが見えない → 表の最下部にあったため）。
// 表の上端が画面の下の方にある（ほかの表の下など）ときは画面の高さ−100px（ページを少し送れば表全体とスクロールバーが入る）
function fitTables() {
  for (const t of $$('#content .table-wrap')) {
    if (!t.querySelector(':scope > table.one-line') || !t.offsetParent) continue;
    const top = t.getBoundingClientRect().top + scrollY, room = innerHeight - top - 20;
    t.style.maxHeight = Math.max(room >= 260 ? room : innerHeight - 100, 200) + 'px';
  }
}
addEventListener('resize', () => requestAnimationFrame(fitTables));
async function render({ fresh = false } = {}) {
  route = parseHash();
  if (!TITLES[route.name] || !VIEWS[route.name]) route = { name: home(), sub: '', q: {} };
  route = resolveSub(route); navSubs(); navFolds();
  const fn = VIEWS[route.name];
  $$('.nav-link').forEach(a => a.classList.toggle('active', a.dataset.nav === route.name));
  $('#crumb').textContent = (TITLES[route.name] || '') + (route.subItem ? ' › ' + route.subItem.l : ''); document.body.classList.remove('nav-open');
  const token = ++renderSeq, own = { go: d => go(d.to) }, prev = actions;
  let html, pending;
  const mode = fresh || apiDirty ? 'fresh' : 'lazy'; if (mode === 'fresh') apiDirty = false;
  // DB から読む描画（検索など）は、読込から一覧の表示が終わるまで「データを読み込み中…」のバーを出す（出荷伝票など件数の多い一覧）
  const reading = mode === 'fresh'; if (reading) { $('#content').classList.add('busy'); busy(true, 'データを読み込み中…', true); }
  apiMode = mode; emptyShown = false; actions = own; try { pending = fn(route.q); } finally { actions = prev; } // view captures `own` synchronously; old page stays usable while loading
  try { html = await pending; if (reading && token === renderSeq) await new Promise(r => requestAnimationFrame(() => setTimeout(r))); } // バーを描いてから一覧を組み立てる
  catch (e) { html = `<div class="card glass"><h2>読み込みエラー</h2><p class="check-ng">${esc(e.message)}</p></div>`; toast(e.message, true); }
  finally { if (token === renderSeq) apiMode = null; }
  if (token !== renderSeq) { if (reading) busy(false); return; } // a newer navigation finished first
  try {
    const content = $('#content');
    actions = own; content.innerHTML = html; content.dataset.view = route.name; content.classList.remove('busy');
    requestAnimationFrame(fitTables);   // 一覧の高さを画面に合わせ、横スクロールバーを画面内に出す
    // 小メニュー：該当する区画だけ表示（data-sub はスペース区切りで複数可）。先頭以外では上部の検索・登録を隠す
    if (route.sub) { content.querySelectorAll('[data-sub]').forEach(el => (el.hidden = !el.dataset.sub.split(' ').includes(route.sub))); const tools = content.querySelector('.page-head > .filters'); if (tools) tools.hidden = !route.subTools; }
    // 右下に固定するボタン（.float-save）は body 直下の層へ移す（カードの backdrop-filter・.page の transform の中では position:fixed が画面に固定されないため。2026-11-26）
    { let L = $('#float-layer'); if (!L) { L = document.createElement('div'); L.id = 'float-layer'; document.body.appendChild(L); } L.replaceChildren(); for (const b of $$('.float-save', content)) { if (b.closest('[hidden]')) b.remove(); else L.appendChild(b); } }
    // 画面の見出しは開いている小メニュー名（大メニュー名はパンくずに表示）
    const h1 = content.querySelector('.page-head h1'); if (h1 && route.subItem) h1.textContent = route.subItem.title || route.subItem.l;
    // カードの見出しが小メニュー名と同じなら出さない（より下位の名称のカードはそのまま）
    if (route.subItem) {
      const norm = t => t.replace(/[\s（）()・、,]|NO/g, ''), base = t => t.split(/[（(]/)[0].trim(), sub = norm(route.subItem.l);
      const heads = $$('.card-head > h2, section.card > h2', content).filter(h => h.offsetParent), one = heads.length === 1;
      for (const h2 of heads) {
        const t = norm(h2.textContent), b1 = base(h2.textContent), b2 = base(route.subItem.l);
        // 複数カードの小メニューでは同じ名称だけ、カード1枚なら前方一致・先頭の語の一致も同じとみなす
        const same = t === sub || b1 === b2 || (one && (sub.startsWith(t) || t.startsWith(sub) || b1.split('・')[0] === b2.split('・')[0]));
        if (!t || !same) continue;
        h2.hidden = true; const head = h2.parentElement; if (head.classList.contains('card-head') && ![...head.children].some(x => !x.hidden)) head.hidden = true;
      }
    }
    // 検索条件（data-filter）の並びの後ろに「検索」ボタン。条件を変えただけでは読み込まない
    for (const g of new Set($$('[data-filter]', content).map(el => el.closest('.filters') || (el.closest('label') || el).parentElement))) {
      // data-after-search の条件は「検索」の右に置く（2026-11-21 自動仕訳リストの状態）
      const last = $$('[data-filter]:not([data-after-search])', g).pop(); if (!last) continue; (last.closest('label') && g.contains(last.closest('label')) ? last.closest('label') : last).insertAdjacentHTML('afterend', '<button type="button" class="primary" data-search>検索</button>');
    }
    // メニューで開いただけ（DB 未読込）の一覧：検索系ボタンで表示する旨を出す。画面に検索ボタンが無いときはここに置く
    if (emptyShown) {
      const visible = el => el.offsetParent !== null, hasSearch = $$('[data-search], [data-act="search"], [data-act="preview"]', content).some(visible);
      for (const el of $$('.empty', content)) el.innerHTML = `検索条件を指定して「検索」を押すと表示します${hasSearch ? '' : ' <button type="button" class="primary mini" data-search>検索</button>'}`;
    }
    document.dispatchEvent(new CustomEvent('view:rendered', { detail: route.name }));
  } finally { if (reading) busy(false); }
}
// サイドバーの［入金処理］から開くと入力画面（2026-11-17 ユーザー指示。一覧は入力画面の［一覧］）
document.addEventListener('click', e => { if (!e.target.closest?.('a.nav-sub[href^="#receipts/legacy"], a.nav-link[data-nav="receipts"]') || lr.editId || lr.open) return; lr.open = true; if (route.name === 'receipts' && route.sub === 'legacy') setTimeout(() => render(), 0); }, true);   // 一覧を表示中に押したときはハッシュが変わらないので描き直す
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b || !actions[b.dataset.act]) return;
  e.preventDefault(); actions[b.dataset.act](b.dataset, b);
});
// 検索条件を変えたら「検索」ボタンを目立たせる。読込は「検索」（入力欄で Enter）を押したとき
const search = () => { const q = { ...route.q }; for (const el of $$('[data-filter]')) { const v = el.dataset.combo ? comboCode(el) : el.value; if (v === null) return; q[el.name] = v; } freshNext = true; go(route.name, q); };
document.addEventListener('change', e => { if (e.target.matches('[data-filter]')) $$('[data-search]').forEach(b => b.classList.add('pending')); });
document.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('input[data-filter]')) { e.preventDefault(); search(); } });
// Enter で次の入力項目へ（Tab と同じ。Shift+Enter で前へ）。最後の項目からは登録ボタンへ移り、もう一度 Enter で登録（2026-10-29）
// 対象外：日本語の変換中・テキストエリア（改行）・ボタン・検索条件（Enter＝検索）。移動先は入力欄だけ（無効・読取専用・行削除などのボタンは飛ばす）
document.addEventListener('keydown', e => {
  const t = e.target;
  if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229 || e.ctrlKey || e.altKey || e.metaKey || !t.matches?.('input, select') || t.matches('[data-filter], [type=button], [type=submit], [type=reset], [type=file]')) return;
  const root = t.closest('dialog') || t.closest('main') || document;
  const list = [...root.querySelectorAll('input, select, textarea')].filter(el => !el.disabled && !el.readOnly && el.type !== 'hidden' && el.tabIndex >= 0 && !el.matches('[data-filter]') && el.getClientRects().length);
  e.preventDefault();
  const next = list[list.indexOf(t) + (e.shiftKey ? -1 : 1)];
  if (next) { next.focus(); if (next.select && /^(text|search|tel|number|email|)$/.test(next.type) && !next.classList.contains('combo-input')) next.select(); }
  else if (!e.shiftKey) root.querySelector('#modal-submit, button[type=submit]')?.focus();
});
document.addEventListener('click', e => {
  if (e.target.closest('[data-search]')) { e.preventDefault(); search(); }
});

// ---------- views ----------
const VIEWS = {};
VIEWS.dashboard = async () => {
  const A = actions;
  const d = await api('/api/dashboard'), k = d.kpi;
  const max = Math.max(1, ...d.trend.flatMap(t => [t.sales, t.received])), W = 640, H = 200, bw = 30, gap = W / d.trend.length;
  const bars = d.trend.map((t, i) => { const x = i * gap + gap / 2, hs = t.sales / max * (H - 40), hr = t.received / max * (H - 40);
    return `<g><rect x="${x - bw - 2}" y="${H - 20 - hs}" width="${bw}" height="${hs}" rx="5" fill="#6366f1"><title>${t.month} 売上(税込) ${yen(t.sales)}円</title></rect>
      <rect x="${x + 2}" y="${H - 20 - hr}" width="${bw}" height="${hr}" rx="5" fill="#22d3ee"><title>${t.month} 入金 ${yen(t.received)}円</title></rect>
      <text x="${x}" y="${H - 4}" text-anchor="middle">${t.month.slice(2).replace('-', '/')}</text></g>`; }).join('');
  const kpi = (label, v, sub, cls = '') => `<div class="kpi card glass ${cls}"><span>${label}</span><b>${v}</b><small>${sub}</small></div>`;
  return page('ダッシュボード', `${d.month} の状況 · 請求・入金・支払の要対応事項`, `<button data-act="go" data-to="shipments">＋ 出荷登録</button><button class="primary" data-act="go" data-to="receipts">入金消込へ</button>`, `
    <div class="kpis">${kpi('当月売上(税抜)', yen(k.salesMonth) + '<small> 円</small>', '出荷日基準')}${kpi('未請求の掛売上', yen(k.unbilledAmount) + '<small> 円</small>', `${k.unbilledCount}件`, k.unbilledCount ? 'warn' : '')}
      ${kpi('売掛金残高', yen(k.arBalance) + '<small> 円</small>', '開始残高＋請求−消込', 'accent')}${kpi('当月入金', yen(k.receivedMonth) + '<small> 円</small>', '受領額（手数料等除く）')}
      ${kpi('未払残高', yen(k.apBalance) + '<small> 円</small>', '定時請求−支払')}${kpi('未発行の請求書', d.draftInvoices + '<small> 件</small>', '請求締め後に発行', d.draftInvoices ? 'warn' : '')}</div>
    <div class="grid2">
      <section class="card glass"><div class="card-head"><h2>売上と入金の推移（6か月）</h2><div class="legend"><span><i style="background:#6366f1"></i>売上(税込)</span><span><i style="background:#22d3ee"></i>入金(消込額)</span></div></div>
        <svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="売上と入金の推移">${[0.25, .5, .75, 1].map(f => `<line x1="0" x2="${W}" y1="${H - 20 - f * (H - 40)}" y2="${H - 20 - f * (H - 40)}" stroke="rgba(148,163,184,.25)"/>`).join('')}${bars}</svg>
        </section>
      <section class="card glass"><div class="card-head"><h2>期日超過の請求</h2><a href="#invoices?status=open">すべて →</a></div>
        ${table([{ label: '得意先', value: r => r.customerName }, { label: '締日', value: r => r.closing }, { label: '支払期日', html: r => `<span class="check-ng">${esc(r.due)}</span>` }, { label: '残高', num: 1, value: r => yen(r.balance) }], d.overdue, { empty: '期日超過の請求はありません' })}</section>
      <section class="card glass"><div class="card-head"><h2>14日以内の支払予定</h2><a href="#payments">支払へ →</a></div>
        ${table([{ label: '業者', value: r => r.vendorName }, { label: '伝票', value: r => r.no }, { label: '支払予定日', value: r => r.due }, { label: '未払残高', num: 1, value: r => yen(r.balance) }], d.dueSoon, { empty: '予定はありません' })}</section>
      <section class="card glass"><div class="card-head"><h2>最近の操作</h2><a href="#audit">履歴 →</a></div>
        ${table([{ label: '日時', value: r => jst(r.occurred_at, 16) }, { label: '利用者', value: r => r.actor_id }, { label: '操作', value: r => ACTIONS[r.action] || r.action }, { label: '対象', value: r => `${r.entity_type} ${r.entity_id}` }], d.recent)}</section>
    </div>`);
};
const ACTIONS = { 'shipment.create': '出荷登録', 'shipment.update': '出荷修正', 'shipment.delete': '出荷取消', 'shipment.correct': '出荷伝票訂正', 'billing.create': '請求作成', 'billing.cancel': '請求取消', 'invoice.issue': '請求書発行', 'invoice.reissue': '請求書再発行',
  'receipt.create': '入金消込', 'receipt.reverse': '入金取消', 'purchase.create': '仕入登録', 'purchase.delete': '仕入取消', 'inventory.create': '在庫計上', 'inventory.delete': '在庫取消', 'payable.create': '定時請求登録', 'payable.update': '定時請求修正', 'payable.delete': '定時請求削除', 'pettycash.create': '小口現金登録',
  'expense.reverse': '経費取消', 'payment.create': '支払登録', 'payment.reverse': '支払取消', 'period.close': '月次確定', 'period.annual': '年次更新', 'period.reopen': '確定解除', 'master.create': 'マスタ登録', 'master.update': 'マスタ更新', 'user.create': '利用者登録', 'user.update': '利用者更新', 'user.login': 'ログイン', 'user.password': 'パスワード変更' };

// ----- 出荷・売上 -----
// 決済方法（現行 Java A0001）：1 現金 / 2 掛売 / 3 カード。伝票区分 5＝訂正（赤黒）。
const CREDIT = 2;
// 出荷伝票一覧の現場の候補（部分一致）：得意先の現場マスタ（コード）＋表示中の伝票の納入場所名。得意先を選ぶと絞る（2026-10-27）
let shipNames = [];
const shipSiteOptions = (customer, rows = null) => { if (rows) shipNames = rows;
  const sites = (masters.sites || []).filter(x => x.active && (!customer || x.customer === customer)).map(x => [x.code, `${x.suffix} ${x.name} ${x.name2 || ''}`]);
  const names = [...new Set(shipNames.filter(r => !customer || r.customer === customer).map(r => r.siteName).filter(Boolean))].map(n => [n, '']);
  return [...sites, ...names].map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join(''); };
document.addEventListener('change', e => { if (e.target.id !== 'ship-cust') return; const t = e.target.value.trim(), x = (masters.customers || []).find(r => `${r.code} ${r.name}` === t || r.code === t); $('#dl-fsite').innerHTML = shipSiteOptions(x ? x.code : ''); });
// 売掛金計上（2026-11-17 ユーザー指示）：締日は毎月20日固定（前月21日〜当月20日）。次に会計連携する締日を出す。［実行］は確認・完了のメッセージを出さず、何度でもできる（漏れた伝票があれば押し直す）。
// 売掛金計上自動仕訳リスト（Excel）はその締日で一度も実行していなければ押せない。会計連携を作成すると元に戻せず、次は翌月20日の締日になる（11/20 → 12/20）
// 締日は月だけ選べる（日は20日固定。2026-11-17 ユーザー指示）。初めは次に会計連携する締日。会計連携済みの月は［実行］できない
// ［検索］は出さず、年月を変えたらすぐ切り替える（2026-11-17 ユーザー指示）
// 対象期間の欄と実行結果の合計金額は表示しない（2026-11-17 ユーザー指示）
// 締日は年月日で表示（2026-11-18 ユーザー指示）。日を変えても締日は その月の20日（日は20日固定）
document.addEventListener('change', e => { if (e.target.id === 'ar-month' && /^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) go('shipments', { month: e.target.value.slice(0, 7) }); });
async function arPostView(q = {}) {
  const A = actions, d = await api('/api/ar-post?' + qs({ month: q.month || '' })), nx = d.sel, run = d.run; // actions は await の前に受け取る
  A.arRun = async (_, btn) => { if (btn) btn.disabled = true; try { await post('/api/ar-post/run', { month: nx.month }); await render({ fresh: true }); alertBox('', { ok: true, title: '売掛金計上を完了しました' }) /* 実行後に完了のポップアップ（2026-11-27 ユーザー指示） */; } catch (e) { alertBox(e.message) /* 未請求の得意先の一覧が長いためポップアップ（2026-11-28） */; if (btn) btn.disabled = false; } };
  A.arXlsx = () => run && saveXlsx('/api/reports/journal-list?' + qs({ pattern: 'A01', from: nx.from, to: nx.to, format: 'xlsx' })).catch(e => toast(e.message, true));
  return page('出荷・売上', '', '', `<section class="card glass" data-sub="sales"><div class="card-head"><h2>売掛金計上</h2></div>
    <div class="filters"><label class="field">年月日<input type="date" id="ar-month" value="${esc(nx.to)}" style="width:160px"></label>
      ${canWrite() ? `<button class="primary" data-act="arRun" ${nx.linked ? 'disabled title="会計連携済みの締日は実行できません"' : ''}>実行</button>` : ''}<button data-act="arXlsx" ${run ? '' : 'disabled title="実行すると出力できます"'}>⇩ 売掛金計上自動仕訳リスト（Excel）</button></div>
    ${'' /* user01 は案内・実行結果のメッセージを出さない（2026-11-17 ユーザー指示） */}
    ${isUser01() ? '' : `<p class="small muted" style="margin-top:8px">対象は選んだ年月の前月21日〜当月20日です。［実行］は何度でもできます（漏れた伝票があれば押し直してください）。仕訳・会計連携 → 会計連携 を作成すると元に戻せず、次回は翌月20日の締日になります。</p>`}
    ${isUser01() ? '' : `<p class="small ${run ? '' : 'muted'}" id="ar-status">${run ? `実行：${esc(run.at)}（${esc(run.by)}）　${run.slips}伝票` : '未実行'}${d.pending?.count ? `　／　<b>未計上 ${d.pending.count}件（${yen(d.pending.amount)} 円）</b>：［実行］で計上します` : ''}${d.linked ? `　／　会計連携済み：締日 ${esc(d.linked.to)} まで` : ''}</p>`}</section>`);
}
let invSort = { k: '', dir: 1 }; // 請求一覧照会の並び（'' はサーバーの並び）
// 一覧の並べ替え（2026-11-17 ユーザー指示：請求書発行・入金処理・入金予定一覧）。key＝画面、k＝項目、dir＝1 昇順／-1 降順（同じボタンをもう一度で逆順）。
// 検索済みの結果を並べるだけで DB は読まない。最初はサーバーの並び
const listSort = {};
const jaCmp = (a, b) => String(a ?? '').localeCompare(String(b ?? ''), 'ja', { numeric: true });
const sortedBy = (key, rows, fns) => { const st = listSort[key]; return st && fns[st.k] ? rows.slice().sort((a, b) => fns[st.k](a, b) * st.dir) : rows; };
const sortBarOf = (key, items) => { const st = listSort[key] || {}; return `<div class="sort-bar small" style="display:flex;gap:6px;align-items:center;margin-bottom:8px"><span class="muted">ソート順</span>${items.map(([k, l]) => `<button type="button" class="mini${st.k === k ? ' primary' : ''}" data-act="listSort" data-key="${key}" data-k="${k}">${l}${st.k === k ? (st.dir > 0 ? ' ▲' : ' ▼') : ''}</button>`).join('')}</div>`; };
const listSortAct = d => { const st = listSort[d.key]; listSort[d.key] = st?.k === d.k ? { k: d.k, dir: -st.dir } : { k: d.k, dir: 1 }; render(); };
// 請求（得意先単位）：締日順（同じ締日は得意先コード順）・得意先順（同じ得意先は締日順）
// 請求書発行のソート順は 得意先コード・得意先名 の 2 つ（2026-11-17 ユーザー指示。締日は外した）
const INV_SORT_FNS = { cust: (a, b) => jaCmp(a.customer, b.customer) || jaCmp(a.closing, b.closing), name: (a, b) => jaCmp(a.customerName, b.customerName) || jaCmp(a.customer, b.customer) || jaCmp(a.closing, b.closing) };
let shipSort = { k: 'date', dir: -1 }; // 出荷伝票一覧の並び（既定はサーバーの並び：出荷日の新しい順）
VIEWS.shipments = async q => {
  const A = actions;
  A.shipTab = d => go('shipments', d.tab === 'plans' ? { tab: 'plans' } : {});
  A.notes = () => deliveryNoteDialog(); A.notesIssue = () => issueDeliveryNotes({ date: $('#dn-date').value }).catch(e => toast(e.message, true));
  if (q.tab === 'plans' && SUBMENUS.shipments.some(x => x.k === 'plans' && !x.disabled)) return planView(q);
  if (route.sub === 'sales') return arPostView(q);
  // 10/23 打合せ：売上日 From〜To・得意先・現場で伝票を特定。既定は当月
  // 既定の期間は締日を毎月20日に固定：前月21日〜当月20日（2026-11-17 ユーザー指示）
  const month = q.month || thisMonth(), from = q.from || `${addMonths(month, -1)}-21`, to = q.to || `${month}-20`, kind = SHIP_KINDS[q.kind] ? q.kind : '', list = await api('/api/shipments?' + qs({ from, to, customer: q.customer, site: q.site, ...(SHIP_KINDS[kind]?.q || {}) }));
  const bd = (await api('/api/business-date')).date;
  A.misc = d => miscReport(d.kind, d.src).catch(e => toast(e.message, true));
  // 業務日付（現行 MA057 出荷日変更・自社情報の取引日）：出荷日の初期値。変更は自社情報で行う（現行どおり出荷伝票画面には出さない）
  A.new = () => shipmentForm(null, bd);
  // 類似登録（提案書 スライド7・17）は 2026-10-23 に画面から外した（A.copy は残す）
  A.copy = d => { const r = list.find(x => x.orderNo === d.id); shipmentForm({ ...r, orderNo: undefined, date: bd, copyOf: r.orderNo }, bd); };
  // 2026-11-17 ユーザー指示：「詳細」は照会だけ（［更新する］を削除、［キャンセル］→［閉じる］）。変更は 赤黒訂正・取消 で行う
  // 2026-11-18 ユーザー指示：［赤黒訂正］［取消］が詳細の画面に入ったので、変更できる伝票（請求前・訂正伝票でない・訂正済でない）は詳細の画面で入力項目を修正できる（［更新する］）。変更できない伝票は照会だけ
  A.detail = d => { const r = list.find(x => x.orderNo === d.id), why = canWrite() && isUser01() ? '' : slipLock(r);   /* 2026-11-18 ユーザー指示：user01 は請求済・訂正伝票・訂正済も詳細画面で修正できる */ if (why) return slipInquiry(r, why); shipmentForm(r, bd); slipFootActs(r, true); }; A.correct = d => correctionForm(list.find(r => r.orderNo === d.id));
  A.del = d => confirmBox('出荷の取消', `売上No ${d.id} を取消します。請求前の伝票のみ取消できます（赤黒は組で取消）。`, () => post('/api/shipments/delete', { orderNo: d.id }).then(() => { toast('取消しました'); render(); }), '取消する');
  // 赤黒訂正のある伝票：元伝票・赤・黒を常に並べて出す（10/26 打合せ「元のがあって、打ち消された赤伝があって、黒伝がある」）。
  // 赤・黒は元伝票のすぐ下（伝票No 元No－枝番の順）。元伝票・赤も取消線を付けず、3 行とも有効な伝票として表示（2026-11-02）
  const root = r => String(r.slipNo || '').split('-')[0], has = new Set(list.map(r => String(r.orderNo)));
  const linked = r => r.shipKb === 5 && root(r) !== String(r.orderNo) && has.has(root(r)), kids = new Map();
  for (const r of list) if (linked(r)) { if (!kids.has(root(r))) kids.set(root(r), []); kids.get(root(r)).push(r); }
  const tree = r => [r, ...(kids.get(String(r.orderNo)) || []).sort((a, b) => String(a.slipNo).localeCompare(String(b.slipNo), 'ja', { numeric: true })).flatMap(tree)];
  // 並べ替えボタン（売上No・出荷日・得意先。2026-11-17 ユーザー指示）：同じボタンをもう一度押すと昇順／降順を切り替える。赤黒は元伝票の下のまま。DB は読み直さない
  const noKey = r => String(r.slipNo || r.orderNo).split('-')[0], byNo = (a, b) => noKey(a).localeCompare(noKey(b), 'ja', { numeric: true }), byDate = (a, b) => String(a.date).localeCompare(String(b.date)) || byNo(a, b);
  const SORTS = { no: byNo, date: byDate, cust: (a, b) => String(a.customer).localeCompare(String(b.customer), 'ja', { numeric: true }) || byDate(a, b) };
  A.shipSort = d => { shipSort = shipSort.k === d.k ? { k: d.k, dir: -shipSort.dir } : { k: d.k, dir: 1 }; render(); };
  const shown = list.filter(r => !linked(r)).sort((a, b) => SORTS[shipSort.k](a, b) * shipSort.dir).flatMap(tree);
  const sortBar = `<div class="sort-bar small" style="display:flex;gap:6px;align-items:center;margin-bottom:8px"><span class="muted">ソート順</span>${[['no', '売上No'], ['date', '出荷日'], ['cust', '得意先']].map(([k, l]) => `<button type="button" class="mini${shipSort.k === k ? ' primary' : ''}" data-act="shipSort" data-k="${k}">${l}${shipSort.k === k ? (shipSort.dir > 0 ? ' ▲' : ' ▼') : ''}</button>`).join('')}</div>`;
  const net = shown.reduce((n, r) => n + r.net, 0), tax = shown.reduce((n, r) => n + r.tax, 0);
  const acts = r => {
    const b = [`<button class="mini" data-act="detail" data-id="${esc(r.orderNo)}">詳細</button>`];
    if (!canWrite()) return `<div class="actions">${b.join('')}</div>`;
    // ［赤黒訂正］も 2026-11-17 ユーザー指示で詳細の画面へ移動（一覧は 詳細 だけ）
    // ［取消］は 2026-11-17 ユーザー指示で詳細の画面へ移動（一覧は 詳細・赤黒訂正 だけ）
    return `<div class="actions">${b.join('')}</div>`;
  };
  return page('出荷・売上', '出荷伝票（shipment_slip）と売上（sales_trn）を同時に登録します。請求済みの伝票は「赤黒訂正」で、元伝票のマイナス（赤）と訂正後（黒）を起票します（NO11、10/14 打合せ）。',
    `<input type="date" name="from" value="${esc(from)}" data-filter title="売上日（から）"><span>〜</span><input type="date" name="to" value="${esc(to)}" data-filter title="売上日（まで）">${comboFilter('customer', 'customers', q.customer || '', '得意先（コード・名称）', 'ship-cust')}<input name="site" list="dl-fsite" value="${esc(q.site || '')}" placeholder="現場（コード・名称）" title="現場（コード・名称）" autocomplete="off" data-filter style="width:200px"><datalist id="dl-fsite">${shipSiteOptions(q.customer, list)}</datalist><select name="kind" data-filter title="決済方法">${options(Object.entries(SHIP_KINDS).map(([code, x]) => ({ code, name: x.name })), kind, { blank: 'すべて', label: r => r.name })}</select>
     ${canWrite() && !isUser01() ? '<button class="primary" data-act="new">＋ 出荷登録</button>' : ''}`,
    `<section class="card glass" data-sub="slips">${sortBar}${table([{ label: '売上No', value: r => r.slipNo || r.orderNo } /* 赤黒は「元伝票No－枝番」だけ（内部の売上Noは出さない。指摘 No.6） */, { label: '出荷日', value: r => r.date }, { label: '得意先', value: r => r.customerName, clipW: 5, narrow: 1 } /* 2026-11-18 ユーザー指示：横スクロールが出ないよう 9→5 文字分（全文はマウスを乗せると表示） */, { label: '現場', value: r => r.siteName, clipW: 5 }, { label: '商品', value: r => r.itemName, clipW: 6 },
      // 累計は一覧に出さず、数量にカーソルを当てると表示（2026-11-17 ユーザー指示：横スクロールを減らす）
      { label: '数量', num: 1, html: r => `<span${r.cumulativeCount ? ` title="累計 ${r.cumulativeQty}／${r.cumulativeCount}台（同日・同現場・同商品・同納入区分）"` : ''}>${Math.abs(r.quantity)} ${esc(r.unit)}</span>` },
      { label: '担当・納入', narrow: 1, html: r => `<span class="small">${clip([r.operatorName || r.operator, r.deliveryKbnName].filter(Boolean).join('／'), 7)}</span>` },   // 区切りの空白を詰め、幅 7em（2026-11-17 ユーザー指示）
      { label: '単価', num: 1, value: r => yen(r.price) }, { label: '運賃', num: 1, narrow: 1, value: r => (r.freight ? yen(r.freight) : '') }, { label: '金額', num: 1, html: r => (r.net < 0 ? `<span class="check-ng">${yen(r.net)}</span>` : yen(r.net)) }, { label: '税', num: 1, value: r => `${r.taxRate}%` },   // 数量は黒のまま、金額だけマイナス表示（2026-11-17 ユーザー指示）
      { label: '決済', html: r => r.method === CREDIT ? esc(r.methodName) : badge(r.methodName, 'amber') },
      { label: '状態', narrow: 1, html: r => [r.billed ? badge('請求済', 'green') : r.method === CREDIT ? badge('未請求', 'gray') : badge('請求対象外', 'amber'), r.shipKb !== 5 && r.shipKb !== 1 ? badge(r.shipKbName, 'gray') : ''].filter(Boolean).join(' ') },   // 並び：請求状況 → 伝票区分（「赤」「訂正済」バッジは 2026-11-18 ユーザー指示で削除）
      { label: '', html: acts }],
      shown, { empty: 'この条件の出荷はありません', foot: ['合計', '', '', '', '', '', '', '', '', yen(net), '', `税 ${yen(tax)}`, ''] })}</section><div data-sub="reports">${shipmentReportsCard()}${shipDailyCard()}</div>
     <section class="card glass" data-sub="notes"><div class="card-head"><h2>納品書発行</h2></div>
       <div class="filters"><label class="field">出荷日<input type="date" id="dn-date" value="${esc(bd)}"></label>${canWrite() ? '<button class="primary" data-act="notesIssue">伝票発行</button>' : ''}</div>
       </section>`);
};
const myOperator = () => active('operators').find(o => Number(o.userId) === Number(session.user.id))?.code || active('operators')[0]?.code || '';
const opFields = r => `${field('担当者', `<select name="operator">${options(active('operators'), r?.operator || myOperator(), { blank: '選択してください' })}</select>`, { req: 1 })}
    ${field('納入区分', `<select name="deliveryKbn">${options(active('deliveryKinds'), r?.deliveryKbn || active('deliveryKinds')[0]?.code, { blank: '選択してください', label: x => `${x.code} ${x.name}${x.pickup ? '（運賃なし）' : ''}` })}</select>`, { req: 1 })}`;
const kindFields = r => `${field('伝票区分', `<select name="shipKb">${[1, 2, 3, 4].map(k => `<option value="${k}" ${Number(r?.shipKb || 1) === k ? 'selected' : ''}>${k} ${esc(meta.shipKinds[k])}</option>`).join('')}</select>`)}
    ${field('他社得意先', `<select name="otherCustomer">${options(active('customers'), r?.otherCustomer || '', { blank: '（なし）' })}</select>`, { hint: '伝票区分 2・4（他社納入）のときは必須' })}`;
// 提案書 スライド7・17：出荷伝票照会（全項目）
// 提案書 スライド7・17（出荷伝票確認／照会）と同じ並び：ラベル＋値を4組／行
const SL = (label, html, { span = 1, req = false, cls = '' } = {}) => `<div class="sl ${req ? 'req' : ''}">${esc(label)}</div><div class="sv span${span * 2 - 1} ${cls}">${html}</div>`;
const RO = (v, num) => `<div class="ro ${num ? 'num' : ''}">${v === '' || v === null || v === undefined ? '&nbsp;' : v}</div>`;
const SEP = '<hr class="sep">';
// 得意先・商品などは「コード＋名称」の2枠（提案書の画面どおり）
const CODE_NAME = (codeHtml, nameHtml, after = '<div class="span2c fill"></div>') => `<div class="sv">${codeHtml}</div><div class="sv span4c">${nameHtml}</div>${after}`;
const SITE_ROW = (a, b, c, d) => `<div class="sv span7"><div class="sv-site">${a}<span>—</span>${b}${c}<span>—</span>${d}</div></div>`;
// 照会の現場CD：登録画面と同じ現場マスタの選択リスト（「コード-枝番　名称」）で、変更はできない（2026-10-27）
const siteSelectRO = (customer, code, suffix) => { const cur = code ? `${code}|${suffix || '000'}` : '', list = (masters.sites || []).filter(x => x.customer === customer && (x.active || `${x.code}|${x.suffix}` === cur)).map(x => ({ v: `${x.code}|${x.suffix}`, l: `${x.code}-${x.suffix}　${x.name} ${x.name2 || ''}` }));
  if (cur && !list.some(x => x.v === cur)) list.unshift({ v: cur, l: `${cur.replace('|', '-')}（マスタなし）` });
  return `<select disabled title="現場（得意先の現場マスタ）"><option value="">${list.length ? '（現場の指定なし）' : '（現場マスタなし）'}</option>${list.map(x => `<option value="${esc(x.v)}"${x.v === cur ? ' selected' : ''}>${esc(x.l)}</option>`).join('')}</select>`; };
// 出荷伝票を変更できない理由（無ければ変更可）
const slipLock = r => (!canWrite() ? '参照権限のため変更できません' : r.billed ? '請求済みのため変更できません（「赤黒訂正」で訂正）' : r.shipKb === 5 ? '訂正伝票（赤・黒）は変更できません（取消して再登録）' : r.corrected ? '赤黒訂正済みのため変更できません' : '');
function slipInquiry(r, why = '') {
  const n2 = v => Number(v || 0).toFixed(2), [sc = '', ss = ''] = r.site.split('|');
  modal({ title: `出荷伝票の詳細（${r.slipNo || r.orderNo}）`, wide: true, body: `${'' /* 「照会のみ：…」のメッセージは 2026-11-17 ユーザー指示で削除 */}<div class="slip-sheet">
    ${SL('伝票番号', RO(esc(r.slipNo || r.orderNo)))}${SL('伝票区分', RO(esc(r.shipKbName)))}<div class="span4c sv right muted small status-cell">${r.billed ? '請求済' : '未請求'}・伝票 ${r.printed ? (r.printed >= 2 ? '再発行済' : '発行済') : '未発行'}</div>
    ${SL('出荷日', RO(esc(r.date.replaceAll('-', '/')) + (r.correctionDate ? `<span class="muted small">（訂正日 ${esc(r.correctionDate.replaceAll('-', '/'))}）</span>` : '')))}${SL('天候', RO(esc(r.weatherName)))}${SEP}
    <div class="sl">得意先</div>${CODE_NAME(RO(esc(r.customer)), RO(esc(r.customerName)))}
    <div class="sl">他社得意先</div>${CODE_NAME(RO(esc(r.otherCustomer)), RO(esc(r.otherCustomerName)))}
    <div class="sl">納入場所</div>${SITE_ROW(siteSelectRO(r.customer, sc, ss), RO(esc(ss)), RO(esc(r.siteName1)), RO(esc(r.siteName2)))}${SEP}
    <div class="sl">商品</div>${CODE_NAME(RO(esc(r.item)), RO(esc(r.itemName)), SL('納入区分', RO(esc(r.deliveryKbnName))))}
    ${SL('数量', RO(n2(r.quantity), 1))}${SL('単位', RO(esc(r.unit)))}${SL('累計数量', RO(n2(r.cumulativeQty), 1))}${SL('予定数量', RO(n2(r.planQty), 1))}${SEP}
    ${SL('決済方法', RO(esc(r.methodName)))}${SL('単価', RO(yen(r.price), 1))}${SL('運賃', RO(yen(r.freight), 1))}<div class="span2c fill"></div>
    ${SL('金額', RO(yen(r.net), 1))}${SL('税率', RO(Number(r.taxRate).toFixed(1), 1))}${SL('消費税', RO(yen(r.tax), 1))}${SL('決済金額', RO(yen(r.paymentMoney || r.net + r.tax), 1))}${SEP}
    ${SL('車両番号', RO(esc(r.vehicle), 1))}${SL('累計台数', RO(String(r.cumulativeCount), 1))}<div class="span4c fill"></div>
    ${SL('出発時間', RO(esc(r.startTime)))}${SL('予定時間', RO(esc(r.planTime)))}${SL('出発温度', RO(r.startTemp === '' ? '' : esc(r.startTemp) + ' ℃', 1))}${SL('担当者', RO(esc(r.operatorName || r.operator)))}
    ${SL('伝票備考', RO(esc(r.remarks)), { span: 4 })}</div>
    ${canWrite() && !isUser01() && r.shipKb !== 5 ? '<div class="filters right" style="margin-top:12px"><button type="button" class="primary" id="dn-one">伝票発行</button></div>' : ''}`,
    onOpen: () => { $('#dn-one')?.addEventListener('click', () => issueDeliveryNotes({ orderNo: r.orderNo }).catch(e => toast(e.message, true)));
      slipFootActs(r); } });
}
// ［赤黒訂正］［取消］はフッターの先頭（［閉じる］／［キャンセル］の前）に並べる（2026-11-17 ユーザー指示）。詳細（照会）と詳細（修正できる伝票）で共通
// user01 は伝票の状態にかかわらず 2 つとも出す（2026-11-17 ユーザー指示。できない操作はサーバーが拒否してメッセージを出す）
// 2026-11-18 ユーザー指示：［取消］は取消できる伝票（請求前・訂正されていない）だけに出す（user01 も同じ）
// 詳細で修正できるとき（edit）：［キャンセル］→［閉じる］にしてフッターの最後へ。商品・数量・単価を変えたときだけ［赤黒訂正］（変えた内容で赤黒を登録）、それ以外を変えたときだけ［更新する］
function slipFootActs(r, edit = false) {
  const u1 = isUser01(), fixable = !(r.shipKb === 5 && r.quantity < 0) && !r.corrected;
  footFirst([canWrite() && (edit || u1 || fixable) ? `<button type="button" id="slip-correct"${edit ? ' hidden' : ''}>赤黒訂正</button>` : '', canWrite() && !r.billed && !r.corrected ? '<button type="button" class="danger" id="slip-del">取消</button>' : ''].join(''));
  if (edit) slipEditFoot(r, fixable);
  else $('#slip-correct')?.addEventListener('click', () => correctionForm(r));   // ［赤黒訂正］（2026-11-17 一覧の行から移動）
  // ［取消］（2026-11-17 一覧の行から移動）：請求前の伝票のみ。赤黒は組で取消
  $('#slip-del')?.addEventListener('click', () => confirmBox('出荷の取消', `売上No ${r.slipNo || r.orderNo} を取消します。請求前の伝票のみ取消できます（赤黒は組で取消）。`, () => post('/api/shipments/delete', { orderNo: r.orderNo }).then(() => { toast('取消しました'); render(); }), '取消する'));
}
function slipEditFoot(r, fixable) {
  const f = $('#modal-form'), foot = $('#modal-foot'), cancel = $('#modal-cancel'), submit = $('#modal-submit'), corr = $('#slip-correct');
  cancel.textContent = '閉じる'; foot.append(cancel);
  const ac = new AbortController(), on = { signal: ac.signal }; $('#dialog').addEventListener('close', () => ac.abort(), { once: true });   // フォームは使い回しのため閉じたら外す
  const n = v => Number(String(v ?? '').replace(/,/g, '').trim()), KEYS = ['item', 'quantity', 'price'];
  const snap = () => JSON.stringify([...new FormData(f)].filter(([k]) => !KEYS.includes(k)));
  let base = null;   // 修正前の値：画面の初期表示（現場の選択肢など）が終わってから、最初の操作の直前に取る
  const take = () => { base ??= snap(); };
  f.addEventListener('pointerdown', take, { capture: true, ...on }); f.addEventListener('keydown', take, { capture: true, ...on });
  const keyChanged = () => String(f.item.value).trim() !== String(r.item || '') || n(f.quantity.value) !== n(r.quantity) || n(f.price.value) !== n(r.price);
  const live = () => submit.isConnected || (ac.abort(), false);   // 確認画面など別の内容に替わったら外す
  const upd = () => { if (!live()) return; const k = keyChanged(), o = base !== null && snap() !== base, viaCorr = k && fixable;
    corr.hidden = !viaCorr; submit.hidden = viaCorr || !(k || o); };
  f.addEventListener('input', upd, on); f.addEventListener('change', upd, on); upd();
  f.addEventListener('submit', e => { if (live() && submit.hidden) { e.preventDefault(); e.stopImmediatePropagation(); } }, { capture: true, ...on });   // ［更新する］が出ていないとき Enter で更新しない
  corr.addEventListener('click', async () => {
    corr.disabled = true; $('#form-error').textContent = '';
    try { const res = await post('/api/shipments/correct', { orderNo: r.orderNo, date: today(), item: f.item.value.trim(), quantity: f.quantity.value, price: f.price.value });
      toast(`赤 ${res.redSlip}${res.blackSlip ? '・黒 ' + res.blackSlip : ''} を登録しました（差額 ${yen(res.net)}円）`); $('#dialog').close(); f.onsubmit = null; render(); }
    catch (err) { $('#form-error').textContent = err.message; toast(err.message, true); }
    finally { corr.disabled = false; }
  });
}
const siteFields = (cust, r) => `${field('現場', `<select name="site">${siteOptions(cust, r?.site, '（マスタ外・自由入力）')}</select>`)}
    ${field('現場名1', `<input name="siteName1" maxlength="20" value="${esc(r?.siteName1 || '')}">`)}${field('現場名2', `<input name="siteName2" maxlength="20" value="${esc(r?.siteName2 || '')}">`)}`;
// 赤黒訂正（2026-10-23）：入力画面は出荷伝票登録と同じ様式。伝票区分＝訂正・元伝票No を持ち、元伝票の内容を初期値にする。
// 登録すると 赤（元伝票の全量マイナス）を自動作成し、画面の内容を 黒（訂正後）として起票（数量 0 なら赤のみ＝取消）
function correctionForm(r) { shipmentForm({ ...r, orderNo: undefined, correctOf: r, date: today(), remarks: r.remarks || '', shipKb: 5 }); } // 黒の備考は元伝票の備考を引き継ぐ（指摘 No.26）
// 確認用：入力欄に架空のサンプル値を入れる（登録はしない）
const SAMPLE_SITES = ['東名高速 豊田管内舗装補修工事', '市道3号線 舗装工事', '南町 駐車場整備工事', '北区 造成工事'];
// サンプル入力：ダイアログ右上（× の左）の小さなアイコン（2026-10-24）
const SAMPLE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="8" cy="8" r="1.6" fill="currentColor"/><circle cx="16" cy="8" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="8" cy="16" r="1.6" fill="currentColor"/><circle cx="16" cy="16" r="1.6" fill="currentColor"/></svg>';
const sampleButton = `<div class="sample-bar"><button type="button" class="sample-btn" data-sample title="サンプル入力" aria-label="サンプル入力">${SAMPLE_ICON}</button></div>`;
function fillSample(f, { plan = false } = {}) {
  const pick = list => list[Math.floor(Math.random() * list.length)], cus = active('customers'), items = active('items');
  if (cus.length) { f.customer.value = pick(cus).code; if (!f.siteCode) f.customer.dispatchEvent(new Event('change')); }
  if (f.siteCode) { f.siteCode.value = ''; f.siteSuffix.value = ''; f.siteName1.readOnly = f.siteName2.readOnly = false; } else f.site.value = '';
  f.siteName1.value = pick(SAMPLE_SITES); f.siteName2.value = '';
  if (items.length) f.item.value = pick(items).code;
  f.quantity.value = (Math.floor(Math.random() * 1900) / 100 + 1).toFixed(2);
  f.vehicle.value = String(1000 + Math.floor(Math.random() * 9000));
  f.startTime.value = `${String(7 + Math.floor(Math.random() * 10)).padStart(2, '0')}:${pick(['00', '15', '30', '45'])}`;
  if (f.weather && active('weathers').length) f.weather.value = pick(active('weathers')).code;
  if (f.startTemp) f.startTemp.value = String(140 + Math.floor(Math.random() * 30));
  if (plan) f.remarks.value = 'サンプル予定';
  else f.remarks.value = 'サンプル';
}
function shipmentForm(r, bizDate) {
  const cust = r?.customer || '', n2 = v => Number(v || 0).toFixed(2), [sc0 = '', ss0 = ''] = (r?.site || '').split('|');
  const opt = (list, v, blank) => options(list, v, { blank });
  const dl = (id, list) => `<datalist id="${id}">${list.map(x => `<option value="${esc(x.code)}">${esc(x.name)}</option>`).join('')}</datalist>`;
  const methodOpts = options(Object.entries(meta.methods).map(([code, name]) => ({ code, name })), r?.method || CREDIT, { label: x => `${x.code} ${x.name}` });
  // 伝票区分 5 訂正は新規登録のみ（元伝票No を指定して赤伝票を起票、2026-10-23）
  const co = r?.correctOf, kbOpts = (co ? [5] : [1, 2, 3, 4, ...(r?.orderNo && r.shipKb !== 5 ? [] : [5])]).map(k => `<option value="${k}" ${Number(r?.shipKb || 1) === k ? 'selected' : ''}>${esc(meta.shipKinds[k])}</option>`).join('');
  const kbnOpts = options(active('deliveryKinds'), r?.deliveryKbn || active('deliveryKinds')[0]?.code, { blank: '選択', label: x => x.name + (x.pickup ? '（運賃なし）' : '') });
  modal({ title: co ? `出荷伝票の赤黒訂正（元 ${co.orderNo}）` : r?.orderNo ? `出荷伝票の詳細（${r.slipNo || r.orderNo}）` : r?.fromPlan ? `出荷伝票登録（出荷予定 ${r.fromPlan} から）` : r?.copyOf ? `出荷伝票登録（類似登録：元 ${r.copyOf}）` : '出荷伝票登録', submit: co ? '赤黒伝票を登録' : r?.orderNo ? '更新する' : '登録する', wide: true, body: `${co ? `<div class="note" style="margin-bottom:10px">元伝票：${esc(co.date)} ${esc(co.customerName)} ／ ${esc(co.siteName)} ／ ${esc(co.itemName)} ${co.quantity} ${esc(co.unit)} × ${yen(co.price)}${co.freight ? '＋運賃' + yen(co.freight) : ''} ＝ ${yen(co.net)} 円（${esc(co.methodName)}）</div>
      <div class="corr-fixed"><div class="corr-fixed-h">変更できない項目（元伝票のまま）</div><table><tr><th>得意先</th><td>${esc(co.customer)}</td><td colspan="2">${esc(co.customerName || '')}</td></tr><tr><th>現場</th><td>${esc((co.site || '').replace('|', '-'))}</td><td>${esc(co.siteName1 || '')}</td><td>${esc(co.siteName2 || '')}</td></tr></table></div>` : sampleButton}<div class="slip-sheet">
    ${SL('伝票番号', RO(r?.orderNo ? esc(r.slipNo || r.orderNo) : '<span class="muted">登録時に採番</span>'))}${SL('伝票区分', `<select name="shipKb">${kbOpts}</select>`)}${co ? `${SL('元伝票No', RO(esc(co.orderNo)))}<div class="span2c fill"></div>` : r?.orderNo ? '<div class="span4c fill"></div>' : `${SL('元伝票No', '<input name="originalNo" maxlength="12" class="num" placeholder="区分 訂正のとき" autocomplete="off" disabled>')}<div class="span2c sv muted small" id="sf-orig"></div>`}
    ${SL(co ? '訂正日' : '出荷日', `<input type="date" name="date" value="${esc(r?.date || bizDate || today())}" required>`, { req: 1 })}${SL('天候', `<select name="weather">${opt(active('weathers'), r?.weather || '', '　')}</select>`)}${SEP}
    <div class="sl req">得意先</div>${CODE_NAME(`<input name="customer" list="dl-cust" maxlength="5" value="${esc(cust)}" autocomplete="off" required>`, '<div class="ro" id="sf-cname">&nbsp;</div>')}
    <div class="sl">他社得意先</div>${CODE_NAME(`<input name="otherCustomer" list="dl-cust" maxlength="5" value="${esc(r?.otherCustomer || '')}" autocomplete="off" placeholder="伝票区分 2・4 のとき">`, '<div class="ro" id="sf-oname">&nbsp;</div>')}
    <div class="sl">納入場所</div>${SITE_ROW(`<select name="sitePick" title="現場（得意先の現場マスタから選択）"></select><input type="hidden" name="siteCode" value="${esc(sc0)}">`, `<input name="siteSuffix" maxlength="3" value="${esc(ss0 || (sc0 ? '000' : ''))}" placeholder="000" readonly tabindex="-1">`, `<input name="siteName1" maxlength="20" value="${esc(r?.siteName1 || '')}" placeholder="納入場所名1">`, `<input name="siteName2" maxlength="20" value="${esc(r?.siteName2 || '')}" placeholder="納入場所名2">`)}${SEP}
    <div class="sl req">商品</div>${CODE_NAME(`<input name="item" list="dl-item" maxlength="5" value="${esc(r?.item || '')}" autocomplete="off" required>`, '<div class="ro" id="sf-iname">&nbsp;</div>', SL('納入区分', `<select name="deliveryKbn">${kbnOpts}</select>`, { req: 1 }))}
    ${SL('数量', `<input name="quantity" class="num" inputmode="decimal" value="${esc(r?.quantity ?? '')}" required>`, { req: 1 })}${SL('単位', '<div class="ro" id="sf-unit">&nbsp;</div>')}${SL('累計数量', '<div class="ro num" id="sf-cq">0.00</div>')}${SL('予定数量', '<div class="ro num" id="sf-pq">0.00</div>')}${SEP}
    ${SL('決済方法', `<select name="method">${methodOpts}</select>`)}${SL('単価', `<input name="price" class="num" inputmode="numeric" value="${esc(r?.price ?? '')}" required>`, { req: 1 })}${SL('運賃', `<input name="freight" class="num" inputmode="numeric" value="${esc(r?.freight ?? 0)}">`)}<div class="span2c fill"></div>
    ${SL('金額', '<div class="ro num" id="sf-net">0</div>')}${SL('税率', `<input name="taxRate" class="num" value="${esc(r?.taxRate ?? '')}" readonly tabindex="-1">`)}${SL('消費税', '<div class="ro num" id="sf-tax">0</div>')}${SL('決済金額', '<div class="ro num" id="sf-pay">0</div>')}${SEP}
    ${SL('車両番号', `<input name="vehicle" maxlength="15" class="num" value="${esc(r?.vehicle || '')}">`)}${SL('累計台数', '<div class="ro num" id="sf-cn">0</div>')}<div class="span4c fill"></div>
    ${SL('出発時間', `<input type="time" name="startTime" value="${esc(r?.startTime || '')}">`)}${SL('予定時間', '<div class="ro" id="sf-pt">&nbsp;</div>')}${SL('出発温度', `<input name="startTemp" class="num" inputmode="numeric" maxlength="3" value="${esc(r?.startTemp ?? '')}">`)}${SL('担当者', `<select name="operator">${opt(active('operators'), r?.operator || myOperator(), '選択')}</select>`, { req: 1 })}
    ${SL('伝票備考', `<input name="remarks" maxlength="20" value="${esc(r?.remarks || '')}">`, { span: 4 })}</div>
    ${co ? '<div class="corr-sum" id="corr-preview"></div>' : ''}${r?.orderNo && !co && r.shipKb !== 5 && !isUser01() ? '<div class="filters right" style="margin-top:12px"><button type="button" id="dn-one">伝票発行</button></div>' : ''}
    ${dl('dl-cust', active('customers'))}${dl('dl-item', active('items'))}
    `,
    onOpen: f => {
      const nameOf = (list, code) => (masters[list] || []).find(x => x.code === code)?.name;
      const show = (id, list, code) => { const n = code ? nameOf(list, code) : ''; $(id).innerHTML = code && !n ? '<span class="check-ng">該当なし</span>' : esc(n || '') || '&nbsp;'; };
      const siteVal = () => (f.siteCode.value.trim() ? `${f.siteCode.value.trim()}|${(f.siteSuffix.value.trim() || '000')}` : '');
      const unitOf = () => { const it = masters.items.find(i => i.code === f.item.value); $('#sf-unit').innerHTML = it ? esc(active('units').find(u => u.code === it.unit)?.name || it.unit || '') : '&nbsp;'; };
      const preview = () => { const qn = Number(f.quantity.value), p = Number(f.price.value) + Number(f.freight.value || 0), rate = Number(f.taxRate.value);
        const net = qn ? Math.round(Math.round(qn * 100) * p / 100) : 0, tx = Math.floor(net * (rate || 0) / 100);
        $('#sf-net').textContent = yen(net); $('#sf-tax').textContent = yen(tx); $('#sf-pay').textContent = yen(net + tx); };
      let seq = 0;
      const cumulative = async () => { const my = ++seq, d = await api('/api/shipments/preview?' + qs({ date: f.date.value, customer: f.customer.value, site: siteVal(), siteName1: f.siteName1.value, siteName2: f.siteName2.value, item: f.item.value, deliveryKbn: f.deliveryKbn.value, quantity: f.quantity.value, shipKb: f.shipKb.value, orderNo: r?.orderNo || '' })).catch(() => null);
        if (!d || my !== seq) return; $('#sf-cq').textContent = n2(d.cumulativeQty); $('#sf-cn').textContent = d.cumulativeCount; $('#sf-pq').textContent = n2(d.planQty); $('#sf-pt').innerHTML = esc(d.planTime) || '&nbsp;'; };
      const pickup = () => active('deliveryKinds').find(k => k.code === f.deliveryKbn.value)?.pickup;
      let masterFreight = null, wasPickup = !!pickup(); // 単価マスタの運賃（引取→運賃ありに戻したとき戻す。2026-11-15）
      const price = async () => { if (!nameOf('items', f.item.value) || !nameOf('customers', f.customer.value)) return; const p = await api('/api/price?' + qs({ item: f.item.value, customer: f.customer.value, site: siteVal(), date: f.date.value })); masterFreight = p.freight; f.price.value = p.price; if (!co) f.freight.value = pickup() ? 0 : p.freight; f.taxRate.value = p.taxRate; f.price.dispatchEvent(new Event('input')); preview(); /* 赤黒訂正の運賃は元伝票のまま（サーバーと同じ）。単価を変えたら差額の表示も直す */ toast(`単価: ${p.source} ${yen(p.price)}円${p.freight ? '・運賃 ' + yen(p.freight) + '円' : ''}`); };
      // 現場CD は得意先の現場マスタから選ぶ（2026-10-27）。マスタに無い現場の伝票（移行データ等）はその現場を選択肢に残す
      const siteList = () => { const cur = siteVal(), list = (masters.sites || []).filter(x => x.customer === f.customer.value && x.active).map(x => ({ v: `${x.code}|${x.suffix}`, l: `${x.code}-${x.suffix}　${x.name} ${x.name2 || ''}` }));
        if (cur && !list.some(x => x.v === cur)) list.unshift({ v: cur, l: `${cur.replace('|', '-')}（マスタなし）` });
        f.sitePick.innerHTML = `<option value="">${list.length ? '（現場を選択）' : '（現場マスタなし）'}</option>` + list.map(x => `<option value="${esc(x.v)}">${esc(x.l)}</option>`).join(''); f.sitePick.value = cur; };
      // keep：伝票（修正・赤黒訂正・元伝票の写し）の現場名をそのまま残す（移行データは現場マスタに名称2が無いことがある）
      const siteNames = (keep = false) => { const code = f.siteCode.value.trim(); if (code && !f.siteSuffix.value.trim()) f.siteSuffix.value = '000';
        const s = (masters.sites || []).find(x => x.customer === f.customer.value && x.code === code && x.suffix === (f.siteSuffix.value.trim() || '000'));
        if (s && !(keep && (f.siteName1.value || f.siteName2.value))) { f.siteName1.value = s.name || ''; f.siteName2.value = s.name2 || ''; } f.siteName1.readOnly = f.siteName2.readOnly = !!s || !!co; }; // 赤黒訂正は現場名も元伝票のまま（入力させない）
      f.customer.onchange = () => { show('#sf-cname', 'customers', f.customer.value); siteList(); siteNames(); price(); cumulative(); };
      f.otherCustomer.onchange = () => show('#sf-oname', 'customers', f.otherCustomer.value);
      f.item.onchange = () => { show('#sf-iname', 'items', f.item.value); unitOf(); price(); cumulative(); };
      f.sitePick.onchange = () => { const [code = '', suffix = ''] = f.sitePick.value.split('|'); f.siteCode.value = code; f.siteSuffix.value = suffix; siteNames(); price(); cumulative(); };
      f.date.onchange = () => { price(); cumulative(); };
      f.deliveryKbn.onchange = () => { const pk = !!pickup(); if (pk) f.freight.value = 0; else if (wasPickup && masterFreight != null) f.freight.value = masterFreight; wasPickup = pk; preview(); cumulative(); };
      // 区分 5 訂正：元伝票No を入れると元伝票の内容を写し、数量を逆符号（全量）にする。数量は元の数量以内で減らせる
      const origInfo = t => { const e = $('#sf-orig'); if (e) e.innerHTML = t; };
      f.shipKb.onchange = () => { if (f.originalNo) { const on = f.shipKb.value === '5'; f.originalNo.disabled = !on; if (on) f.originalNo.focus(); else { f.originalNo.value = ''; origInfo(''); } } cumulative(); };
      if (f.originalNo) f.originalNo.onchange = async () => {
        const no = f.originalNo.value.trim(); origInfo(''); if (!no) return;
        const o = (await api('/api/shipments?' + qs({ orderNo: no })))[0];
        if (!o) return origInfo(`<span class="check-ng">元伝票No ${esc(no)} はありません</span>`);
        if (o.shipKb === 5 && o.quantity < 0) return origInfo('<span class="check-ng">赤伝票は元伝票にできません</span>');
        if (o.corrected) return origInfo('<span class="check-ng">この伝票は訂正済みです</span>');
        const [sc, ss] = (o.site || '|').split('|');
        Object.assign(f.customer, { value: o.customer }); f.siteCode.value = sc || ''; f.siteSuffix.value = ss || ''; f.siteName1.value = o.siteName1; f.siteName2.value = o.siteName2;
        f.item.value = o.item; f.deliveryKbn.value = o.deliveryKbn || f.deliveryKbn.value; f.method.value = o.method; f.price.value = o.price; f.freight.value = o.freight; f.quantity.value = -o.quantity; f.taxRate.value = o.taxRate;
        if (!f.remarks.value) f.remarks.value = `赤 ${o.orderNo}`;
        show('#sf-cname', 'customers', f.customer.value); show('#sf-iname', 'items', f.item.value); siteList(); siteNames(true); unitOf(); preview(); cumulative();
        origInfo(`元 ${esc(o.date)} ${esc(o.customerName || o.customer)}／${esc(o.itemName)} ${o.quantity}${esc(o.unit)}${o.billed ? '（請求済）' : ''}`);
      };
      f.siteName1.onchange = f.siteName2.onchange = cumulative;
      for (const n of ['quantity', 'price', 'freight']) f[n].oninput = preview; f.quantity.onchange = cumulative;
      // 赤黒訂正は 単価・数量・訂正日 だけ入力可（2026-10-27 制限）。ほかの項目は元伝票のまま表示
      // 赤黒訂正で変えられるのは 訂正日・商品・数量・単価（商品は 2026-11-17 ユーザー指示で追加）
      if (co) [...f.elements].forEach(el => { if (!el.name || ['quantity', 'price', 'date', 'item'].includes(el.name) || el.type === 'hidden') return; if (el.tagName === 'SELECT' || el.type === 'checkbox' || el.type === 'button') el.disabled = true; else el.readOnly = true; });
      if (co) { $('#modal-foot').prepend($('#corr-preview')); // 赤・黒・差額は下部の［キャンセル］［赤黒伝票を登録］の前（2026-11-09 ユーザー指示）
        const pv = () => { const qn = Number(f.quantity.value) || 0, black = Math.round(Math.round(qn * 100) * (Number(f.price.value) + Number(f.freight.value || 0)) / 100); $('#corr-preview').innerHTML = `赤 ${yen(-co.net)} 円 ＋ 黒 ${yen(black)} 円 ＝ 差額 <b>${yen(black - co.net)}</b> 円（税抜）`; };
        for (const n of ['quantity', 'price', 'freight']) f[n].addEventListener('input', pv); pv(); }
      show('#sf-cname', 'customers', f.customer.value); show('#sf-oname', 'customers', f.otherCustomer.value); show('#sf-iname', 'items', f.item.value);
      siteList(); unitOf(); siteNames(true); preview(); cumulative(); if (!r || r.fromPlan) price();
      f.querySelector('[data-sample]')?.addEventListener('click', () => { fillSample(f); f.customer.onchange(); f.item.onchange(); });
      $('#dn-one')?.addEventListener('click', () => issueDeliveryNotes({ orderNo: r.orderNo }).catch(e => toast(e.message, true)));
    },
    onSubmit: async v => { const { siteCode, siteSuffix, sitePick, ...rest } = v; const site = siteCode.trim() ? `${siteCode.trim()}|${(siteSuffix.trim() || '000')}` : '';
      if (co) { const res = await post('/api/shipments/correct', { ...rest, site, orderNo: co.orderNo }); toast(`赤 ${res.redSlip}${res.blackSlip ? '・黒 ' + res.blackSlip : ''} を登録しました（差額 ${yen(res.net)}円）`); render(); return; }
      const res = await post('/api/shipments', { ...rest, site, orderNo: r?.orderNo }); toast(`${r?.orderNo ? '更新' : '登録'}しました（伝票番号 ${res.orderNo}）`); render(); },
  });
}

// ----- 出荷予定（現行 NS001001 登録・NS005001 検索・NS002002 照会・NS003003 修正、推定実装）-----
async function planView(q) {
  const A = actions, bd = (await api('/api/business-date')).date, from = q.from || bd, to = q.to || from;
  const list = await api('/api/plans?' + qs({ from, to, customer: q.customer, site: q.site }));
  A.newPlan = () => planForm(null, bd);
  A.editPlan = d => { const r = list.find(x => x.orderNo === d.id); if (!r) return; planForm(r); if (canWrite()) footFirst(`<button type="button" class="danger" data-act="delPlan" data-id="${esc(r.orderNo)}">取消</button>`); };   // ［削除］は修正画面へ（2026-11-17 UI 統一）
  A.copyPlan = d => { const r = list.find(x => x.orderNo === d.id); planForm({ ...r, orderNo: undefined, cumulativeCount: '', cumulativeQty: '', copyOf: r.orderNo }, bd); };
  A.slipFromPlan = d => { const r = list.find(x => x.orderNo === d.id), now = new Date(Date.now() + 9 * 3600e3).toISOString().slice(11, 16);
    shipmentForm({ customer: r.customer, site: r.site, siteName1: r.siteName1, siteName2: r.siteName2, item: r.item, quantity: r.quantity, deliveryKbn: r.deliveryKbn, vehicle: r.vehicle, shipKb: r.shipKb, otherCustomer: r.otherCustomer, method: r.method, remarks: r.remarks.slice(0, 20), startTime: now, fromPlan: r.orderNo, date: bd }, bd); };
  A.delPlan = d => confirmBox('出荷予定の取消', `予定 ${d.id} を取消します（現行と同じく物理削除）。`, () => post('/api/plans/delete', { orderNo: d.id }).then(() => { toast('取消しました'); render(); }), '取消する');
  const acts = r => `<div class="actions">${canWrite() ? `<button class="mini primary" data-act="slipFromPlan" data-id="${esc(r.orderNo)}">伝票登録</button><button class="mini" data-act="editPlan" data-id="${esc(r.orderNo)}">詳細</button>` : ''}</div>`;
  return page('出荷・売上', '出荷予定（shipment_plan）は1台＝1行の予定伝票です。出荷伝票の「予定数量・予定時間」は、同じ出荷日・得意先・納入場所名・商品・納入区分で累計台数が同じ予定の累計数量・出発時間です。予定から伝票登録もできます。',
    `<input type="date" name="from" value="${esc(from)}" data-filter><span>〜</span><input type="date" name="to" value="${esc(to)}" data-filter>${comboFilter('customer', 'customers', q.customer || '', '得意先（コード・名称）')}<input name="site" placeholder="納入場所名" value="${esc(q.site || '')}" data-filter>${canWrite() ? '<button class="primary" data-act="newPlan">＋ 出荷予定登録</button>' : ''}`,
    `<section class="card glass">${table([{ label: '予定No', html: r => esc(r.orderNo) + (r.shipKb !== 1 ? ` <span class="small muted">${esc(meta.shipKinds[r.shipKb] || '')}</span>` : '') }, { label: '出荷日', value: r => r.date }, { label: '出発', value: r => r.startTime },
      { label: '得意先', value: r => r.customerName }, { label: '納入場所', value: r => r.siteName }, { label: '商品', value: r => r.itemName }, { label: '納入区分', value: r => r.deliveryKbnName },
      { label: '数量', num: 1, value: r => `${r.quantity} ${r.unit}` }, { label: '累計（台／数量）', num: 1, value: r => `${r.cumulativeCount}台／${r.cumulativeQty}` }, { label: '車番', value: r => r.vehicle }, { label: '担当', value: r => r.operatorName },
      { label: '実績', html: r => (r.shippedNo ? badge('出荷 ' + r.shippedNo, 'green') : badge('未出荷', 'gray')) }, { label: '', html: acts }], list, { empty: 'この条件の出荷予定はありません', foot: ['合計', '', '', '', '', '', '', list.reduce((n, r) => n + r.quantity, 0).toFixed(2), `${list.length}台`, '', '', '', ''] })}</section>`);
}
function planForm(r, bizDate) {
  const cust = r?.customer || active('customers')[0]?.code || '';
  modal({ title: r?.orderNo ? `出荷予定の詳細（${r.orderNo}）` : r?.copyOf ? `出荷予定登録（類似登録：元 ${r.copyOf}）` : '出荷予定登録', submit: r?.orderNo ? '更新する' : '登録する', wide: true, body: `<div class="form-grid">${r?.orderNo ? '' : sampleButton}
    ${field('出荷日', `<input type="date" name="date" value="${esc(r?.date || bizDate || today())}" required>`, { req: 1 })}${kindFields(r)}${opFields(r)}
    ${field('決済方法', `<select name="method">${options(Object.entries(meta.methods).map(([code, name]) => ({ code, name })), r?.method || CREDIT, { label: x => `${x.code} ${x.name}` })}</select>`)}
    ${field('得意先', `<select name="customer" required>${options(active('customers'), cust)}</select>`, { req: 1 })}${siteFields(cust, r)}
    ${field('商品', `<select name="item" required>${options(active('items'), r?.item, { blank: '選択してください' })}</select>`, { req: 1 })}
    ${field('数量', `<input name="quantity" class="num" inputmode="decimal" value="${esc(r?.quantity ?? '')}" required>`, { req: 1 })}
    ${field('累計台数', `<input name="cumulativeCount" class="num" inputmode="numeric" value="${esc(r?.cumulativeCount ?? '')}" placeholder="自動">`, { hint: '空欄は同じ出荷日・得意先・納入場所・商品・納入区分の予定件数＋1' })}
    ${field('累計数量', `<input name="cumulativeQty" class="num" inputmode="decimal" value="${esc(r?.cumulativeQty ?? '')}" placeholder="自動">`, { hint: '空欄は直前の台数の累計＋数量' })}
    ${field('出発時間', `<input type="time" name="startTime" value="${esc(r?.startTime || '')}">`)}${field('車両番号', `<input name="vehicle" maxlength="15" value="${esc(r?.vehicle || '')}">`)}
    ${field('伝票備考', `<input name="remarks" maxlength="128" value="${esc(r?.remarks || '')}">`, { wide: 1 })}</div>`,
    onOpen: f => { f.customer.onchange = () => (f.site.innerHTML = siteOptions(f.customer.value, '', '（マスタ外・自由入力）')); f.querySelector('[data-sample]')?.addEventListener('click', () => fillSample(f, { plan: true })); },
    onSubmit: async v => { const res = await post('/api/plans', { ...v, orderNo: r?.orderNo }); toast(`${r?.orderNo ? '更新' : '登録'}しました（予定 ${res.orderNo}・${res.cumulativeCount}台目・累計 ${res.cumulativeQty}）`); render(); } });
}

// ----- 納品書発行（現行 NI0060：出荷日単位、1伝票＝1ページ、単価・金額は印字しない、推定実装）-----
async function deliveryNoteDialog() {
  const bd = (await api('/api/business-date')).date;
  modal({ title: '納品書発行', submit: '伝票発行', body: `<div class="form-grid">${field('出荷日', `<input type="date" name="date" value="${esc(bd)}">`, { req: 1 })}</div>`,
    onSubmit: async v => { await issueDeliveryNotes({ date: v.date }); } });
}
// 伝票発行は Excel で出力（2026-11-09 ユーザー指示。1伝票＝1シート。以前の印刷用 HTML は廃止）
async function issueDeliveryNotes(p) {
  const res = await fetch('/api/delivery-notes', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session?.csrf || '' }, body: JSON.stringify({ ...p, format: 'xlsx' }) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `出力できません（HTTP ${res.status}）`);
  const name = p.orderNo ? `納品書_${p.orderNo}.xlsx` : `納品書_${p.date}.xlsx`, url = URL.createObjectURL(await res.blob()), el = document.createElement('a');
  el.href = url; el.download = name; el.click(); setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast(`伝票（納品書）を Excel で出力しました：${name}`);
  if (route.name === 'shipments') render();
}

// 請求書発行：発行状況の絞込（検索済みの結果を使い、DB は読まない）
document.addEventListener('change', e => { if (e.target.id !== 'inv-state') return; freshNext = false; location.hash = '#invoices/issue?' + qs({ ...route.q, istate: e.target.value }); });
// 請求残高照会：請求書状況の絞込（検索済みの結果を使い、DB は読まない）
document.addEventListener('change', e => { if (e.target.id !== 'lg-state') return; freshNext = false; location.hash = '#invoices/ledger?' + qs({ ...route.q, lstate: e.target.value }); });
// 得意先別残高照会：請求書状況の絞込（検索済みの結果を使い、DB は読まない）
document.addEventListener('change', e => { if (e.target.id !== 'bal-state') return; freshNext = false; location.hash = '#invoices/balance?' + qs({ ...route.q, bstate: e.target.value }); });
// 入金一覧・消込：「計上済のみ」（既定は取消も含めてすべて。検索済みの結果を使い、DB は読まない）
document.addEventListener('change', e => { if (e.target.id !== 'rec-state') return; freshNext = false; location.hash = '#receipts/list?' + qs({ ...route.q, rstate: e.target.value }); });
// 入金消込：「消込対象のみ」・締日の絞込（検索済みの結果を使い、DB は読まない）
document.addEventListener('change', e => { if (!['rt-only', 'rt-cl', 'rt-ym'].includes(e.target.id)) return; freshNext = false; location.hash = '#receipts/targets?' + qs({ ...route.q, all: $('#rt-only').checked ? '' : '1', cl: $('#rt-cl').value, ym: $('#rt-ym').value || '-' }); });
// 出荷伝票一覧の決済方法の絞込（10/26 打合せ：出荷伝票は請求前の段階なので 掛売（振込）・カード・現金 の3種だけ。未請求・請求済は出さない）
const SHIP_KINDS = { credit: { name: '掛売', q: { method: 2 } }, card: { name: 'カード', q: { method: 3 } }, cash: { name: '現金', q: { method: 1 } } };
const monthEnd = m => { const [y, mo] = m.split('-').map(Number); return new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10); };
// ----- 請求締め・発行 -----
const closingLabel = c => (Number(c) === 31 ? '月末' : c + '日');
// 締日の選択肢は 5・10・15・20・25・月末（25日は 2026-11-18 追加）。ほかの日（例 27日）は手入力（CLOSING_FREE）。
// cur：今の値が候補に無い日（手入力の締日）なら候補に足す
const STD_CLOSINGS = [5, 10, 15, 20, 25, 31];
const closingList = cur => { const d = parseClosing(cur); return d && !STD_CLOSINGS.includes(d) ? [...STD_CLOSINGS, d].sort((a, b) => a - b) : STD_CLOSINGS; };
const closingName = closingLabel;
VIEWS.invoices = async q => {
  const A = actions;
  A.view = d => go('invoices', { view: d.view });
  if (q.view === 'precheck') return precheckView(q);
  if (q.view === 'balance') return invoiceBalanceView(q);
  if (q.view === 'ledger') return arLedgerView(q); // await より前に呼ぶ（画面のボタン actions は描画開始時に同期で受け取る）
  if (q.view === 'issue') return invoiceIssueView(q);
  if (!q.month && q.closing === undefined) q = { ...q, closing: '20' }; // 請求一覧照会の締日の初期値は20日（2026-11-17 ユーザー指示。検索した後は選んだ締日のまま：「すべての締日」は空）
  const month = q.month || thisMonth(); // 請求年月の既定は当月（2026-10-27）
  const list = await api('/api/invoices?' + qs({ month, closing: q.closing, customer: q.customer }));
  const closings = closingList();
  // 請求データ作成（10/23 打合せ：年月・締日だけ指定し「請求データ作成」。得意先の選択一覧は出さない）。
  // 対象＝その締日の得意先のうち未請求の掛売があるもの。未作成は新規作成、作成済み（未発行・消込なし）は後から入力した分を追加（2026-10-27）。
  // 発行済み・消込ありの請求の得意先は対象外（未請求分は次回締めで請求）。得意先ごとに作成して進捗を表示し、終わったら請求一覧照会へ
  A.run = async (_, btn) => {
    const month = $('#bill-month').value, closing = $('#bill-closing').value; if (!month) return toast('請求年月を入力してください', true);
    const p = await api('/api/billing/preview?' + qs({ month, closing }));
    // 締日が来ていない締めは作成できない（サーバーも拒否する）。得意先ごとに失敗させず、ここで止める（2026-10-27）
    if (p.end > today()) return alertBox(`締日（${p.end}）が到来していないため、${month} ${closingLabel(closing)}締の請求データは作成できません。`);
    const targets = p.customers.filter(r => r.count && !(r.created && r.locked));
    const held = p.customers.filter(r => r.count && r.created && r.locked);
    // メッセージに件数は出さない（2026-10-29）
    const heldNote = held.length && !isUser01() ? `発行済みのため次回締めで請求する得意先：${held.map(r => `${r.customer} ${r.name}`).join('、')}` : '';
    // 作成する分が無いとき（作成済み）も完了のメッセージは出さず、請求一覧照会へ（2026-11-17 ユーザー指示：漏れた伝票があれば押し直せば作られる。何度でも実行できる）
    if (!targets.length) { if (heldNote) alertBox(heldNote); freshNext = true; location.hash = '#invoices/list?' + qs({ month, closing }); return; }
    // 確認のポップアップは出さずにそのまま作成し、終わったら請求書発行確認表（未発行を含む）の Excel を出す（2026-10-27。10/27 打合せ「メッセージはいらない、処理中→終了でよい」）
    const sum = { created: 0, appended: 0, skipped: [], failed: [] }; let slip = ''; // 売掛金計上の伝票番号（1伝票45得意先まで同じ番号、Q08）
    if (btn) btn.disabled = true;
    progress.open(`請求データ作成（${month} ${closingLabel(closing)}締）`, targets.length);
    for (const [k, r] of targets.entries()) {
      progress.step(k, `${r.customer} ${r.name} を作成中…`);
      try { const x = await post('/api/billing/run', { month, closing, customers: [r.customer], slip }); slip = x.slip || slip; sum.created += x.created || 0; sum.appended += x.appended || 0; sum.skipped.push(...(x.skipped || [])); }
      catch (e) { sum.failed.push(`${r.customer} ${r.name}：${e.message}`); }
    }
    progress.step(targets.length, '完了'); progress.close(); if (btn) btn.disabled = false;
    // 作成できなかった得意先・次回締めに回る得意先があるときだけ知らせる
    if (sum.failed.length || heldNote) alertBox([sum.failed.length ? `作成できなかった得意先：\n${sum.failed.join('\n')}` : '', heldNote].filter(Boolean).join('\n\n'));
    freshNext = true; location.hash = '#invoices/list?' + qs({ month, closing });
    if (sum.created || sum.appended) await billingReport('confirm', month, closing, true, '', true).catch(e => toast(e.message, true)); // 完了のメッセージは出さない（2026-11-17）
  };
  // 10/26 打合せ：［詳細］は現場の行ごと。その現場の明細だけを出す
  A.detail = d => { const x = lines[Number(d.k)]; if (x) invoiceDetail(x.inv.id, x.site || x.siteName ? x : null); };
  // 帳票は一覧を画面に出さない：0件ならその旨、あれば Excel をダウンロード（2026-10-27 選択のポップアップを廃止）
  // 請求一覧照会の［請求書発行確認表出力］（指摘 No.14）：検索条件の請求年月・締日・得意先で、未発行も含めて出す（発行前の確認用）
  A.confirmBook = async (_, btn) => {
    if (!q.closing) return toast('請求年月と締日を指定して検索してください', true);
    btn.disabled = true; try { await billingReport('confirm', month, q.closing, true, q.customer || ''); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; }
  };
  // 請求一覧照会の［請求一覧表出力］（10/29 打合せ No.2「請求一覧表を Excel で出力」）：現行 HAR431。検索条件の請求年月・締日の全得意先
  A.listBook = async (_, btn) => {
    if (!q.closing) return toast('請求年月と締日を指定して検索してください', true);
    btn.disabled = true; try { await billingReport('list', month, q.closing); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; }
  };
  A.report = async (d, btn) => { btn.disabled = true; try { await billingReport(d.kind, $('#rep-month').value, $('#rep-closing').value, $('#rep-unissued')?.checked); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; } };
  // 請求一覧照会（10/23 打合せ：提案書 P11＋現場名）：行は 得意先×現場。発行状況は表示だけ（発行・一括ダウンロードは請求書発行。10/26 打合せ）
  // 並べ替え（2026-11-17 ユーザー指示：締日順・得意先順。もう一度押すと逆順）。検索済みの結果を並べ替えるだけ（DB は読まない）
  const INV_SORTS = { closing: (a, b) => String(a.closing).localeCompare(String(b.closing)) || String(a.customer).localeCompare(String(b.customer), 'ja', { numeric: true }),
    cust: (a, b) => String(a.customer).localeCompare(String(b.customer), 'ja', { numeric: true }) || String(a.closing).localeCompare(String(b.closing)) };
  A.invSort = d => { invSort = invSort.k === d.k ? { k: d.k, dir: -invSort.dir } : { k: d.k, dir: 1 }; render(); };
  if (invSort.k === 'closing') invSort = { k: '', dir: 1 };   // ソート順「締日」は 2026-11-17 ユーザー指示で削除
  const lines = invoiceLines(invSort.k ? list.slice().sort((a, b) => INV_SORTS[invSort.k](a, b) * invSort.dir) : list);
  const invSortBar = `<div class="sort-bar small" style="display:flex;gap:6px;align-items:center;margin-bottom:8px"><span class="muted">ソート順</span>${[['cust', '得意先']].map(([k, l]) => `<button type="button" class="mini${invSort.k === k ? ' primary' : ''}" data-act="invSort" data-k="${k}">${l}${invSort.k === k ? (invSort.dir > 0 ? ' ▲' : ' ▼') : ''}</button>`).join('')}</div>`;
  const sum = k => lines.reduce((n, r) => n + r[k], 0);
  const closeSel = id => `<select id="${id}">${closings.map(c => `<option value="${c}"${String(c) === '20' ? ' selected' : ''}>${closingName(c)}</option>`).join('')}</select>`; // 締日の既定は20日（2026-11-17 ユーザー指示）
  return page('請求締め・発行', '得意先単位・締日ごとの請求を、得意先×現場の行で照会します。請求書の発行は「請求書発行」で行います。',
    `${invoiceSearch({ ...q, month })}<button data-act="listBook" title="検索条件（請求年月・締日）の請求一覧表（現行 HAR431）を Excel で出力">請求一覧表出力</button><button data-act="confirmBook" title="検索条件（請求年月・締日・得意先）の請求書発行確認表（未発行を含む）">請求書発行確認表出力</button>`,
    `<div>${canWrite() ? `<section class="card glass" data-sub="create"><div class="card-head"><h2>請求データ作成</h2></div>
      <div class="filters"><label class="field">請求年月<input type="month" id="bill-month" value="${thisMonth()}"></label><label class="field">締日${closeSel('bill-closing')}</label><button class="primary" data-act="run">請求データ作成</button></div></section>` : ''}
    <section class="card glass" data-sub="reports"><div class="card-head"><h2>請求帳票</h2></div>
      <div class="filters"><label class="field">請求年月<input type="month" id="rep-month" value="${q.month || thisMonth()}"></label><label class="field">締日${closeSel('rep-closing')}</label>
      <label class="small" title="発行前に全得意先の明細を確認するときに使う（現行 HAR430 は請求書発行の前に出力）"><input type="checkbox" id="rep-unissued" checked> 未発行を含む</label>
      <button data-act="report" data-kind="confirm">請求書発行確認表</button></div>
      </section></div>
    <section class="card glass" data-sub="list">${invSortBar}
    ${table([{ label: '締日', value: r => (r.first ? r.inv.closing : '') }, { label: '得意先コード', value: r => (r.first ? r.inv.customer : '') }, { label: '得意先名', value: r => (r.first ? r.inv.customerName : '') },
      { label: '現場名', html: siteCell }, { label: '決済区分', value: r => r.method || '' },
      { label: '売上額', num: 1, value: r => yen(r.net) }, { label: '消費税', num: 1, value: r => yen(r.tax) }, { label: '今回請求額', num: 1, value: r => yen(r.total) },
      // 発行状況は現場の行ごと（請求書発行と同じ 未発行／発行済／再発行。2026-10-28）。入金・クレジットの状況は得意先の先頭行に並べる
      { label: '請求書発行状況', html: r => issueCell(r) + (r.first && ['partial', 'paid', 'credit'].includes(r.inv.status) ? ' ' + status(r.inv.status) : '') },
      // 再作成区分（D-004）：赤黒などの未請求の出荷がある未発行の請求。請求データ作成で作り直す（2026-11-12 結合テスト IT-02）
      // user01 は再作成区分の列を出さない（2026-11-17 ユーザー指示）
      ...(isUser01() ? [] : [{ label: '再作成区分', html: r => (r.first && r.inv.rebuild ? `<span title="未請求の出荷（赤黒など）があります。請求データ作成で作り直してください">${badge('1 再作成', 'amber')}</span>` : '') }]),
      { label: '', html: r => `<button class="mini" data-act="detail" data-k="${r.k}">詳細</button>` }], lines, { rowClass: r => (r.first && r.k ? 'grp-top' : ''), empty: '請求がありません', foot: ['合計', '', '', '', '', yen(sum('net')), yen(sum('tax')), yen(sum('total')), '', ...(isUser01() ? [] : ['']), ''] })}</section>`);
};
// 請求一覧照会・請求書発行で共通：検索条件（請求年月・締日・得意先。得意先は任意）と 得意先×現場 の行
const invoiceSearch = (q, all = true) => `${monthInput('month', q.month || '')}<select name="closing" data-filter title="締日">${options(closingList(q.closing).map(x => ({ code: String(x), name: closingName(x) })), q.closing, { blank: all ? 'すべての締日' : undefined, label: x => x.name })}</select>${comboFilter('customer', 'customers', q.customer || '', '得意先（コード・名称）')}`;
const invoiceLines = list => list.flatMap(r => (r.sites?.length ? r.sites : [{ site: '', siteName: '', method: '', net: r.net, tax: r.tax, total: r.total }]).map((x, k) => ({ ...x, inv: r, first: k === 0 }))).map((x, k) => ({ ...x, k }));
const siteCell = r => (r.siteName ? esc(r.siteName) : '<span class="muted small">（現場なし）</span>');
// 請求書発行（10/26 打合せ・提案書 P13）：請求年月・締日・得意先（任意）で検索 → 得意先×現場の行と発行状況（未発行／発行済／再発行）。
// 請求書は現場ごとに1枚。チェック・発行状況は現場の行ごと（2026-10-27）。見出しのチェックで全件、行のチェックで選択した現場だけ（訂正後の再発行）
const ISSUE_STATES = { unissued: '未発行', issued: '発行済', reissued: '再発行' };
const REV_KIND = { new: '③ 初回発行版', diff: '④ 訂正分', all: '⑤ 修正版' };   // ⑤ は「修正版」（お客様に渡して前の請求書と差し替える。2026-11-18 ユーザー指示） // 発行の後に赤黒を追加した現場の 3 行（2026-11-18 現行 帳票③④⑤。名称 新規→初回発行版・全部→統合版 は同日ユーザー指示）
// 現場名の表記（請求書の「現場：」・現場別発行の単位。サーバーの siteLabel と同じ）
const siteLabel = n => (n && String(n).trim() ? String(n) : '（現場なし）');
// 現場ごとの発行回数（現場別発行より前の発行分は請求の発行回数）
const siteNo = s => s.pageIssueNo ?? s.siteIssueNo?.[siteLabel(s.siteName)] ?? s.issueNo; // pageIssueNo＝請求書1枚の発行回数（invoicePage）
const issueState = r => (!r.issues ? 'unissued' : r.issues > 1 ? 'reissued' : 'issued'); // r＝現場の行（issues＝その現場の発行回数）
const issueCell = r => badge(ISSUE_STATES[issueState(r)], r.issues ? 'green' : 'gray'); // 発行回数（N回）は出さない（2026-11-17 ユーザー指示）
async function invoiceIssueView(q) {
  const A = actions;
  A.view = d => go('invoices', { view: d.view });
  // 発行状況の既定は「すべて」（2026-11-18 ユーザー指示。11-17 の「未発行」既定を変更）
  // 請求書発行は「すべての締日」を出さない。締日の既定は20日（2026-11-18 ユーザー指示）
  q = { ...q, closing: String(parseClosing(q.closing) || 20) };   // 手入力の締日（1〜31）もそのまま使う（2026-11-18）
  const ist = ISSUE_STATES[q.istate] ? q.istate : '', month = q.month || thisMonth(); // 請求年月の既定は当月（2026-10-27）
  const list = await api('/api/invoices?' + qs({ month, closing: q.closing, customer: q.customer, revisions: 1 }));
  // 行＝得意先×現場。発行状況・チェックは現場の行ごと（請求書は現場ごとに1枚。訂正した現場だけを再発行できる。2026-10-27）
  // 発行の後に赤黒を追加した現場は ③ 新規（発行済みの金額）・④ 訂正分（赤黒の差額）・⑤ 全部（今の金額）の 3 行（2026-11-18 ユーザー指示：現行 帳票③④⑤）。
  // ③ はチェックなしで［⇩］だけ、④⑤ はチェックして［請求書発行］。合計は ⑤ の金額で数える
  A.listSort = listSortAct;
  const revLines = ls => ls.flatMap(x => (!x.rev ? [x] : [{ ...x, kind: 'new', ...x.rev.base, issues: 1 }, { ...x, kind: 'diff', ...x.rev.diff, issues: x.rev.diff.issued ? 1 : 0 }, { ...x, kind: 'all', ...x.rev.all, issues: x.rev.all.issued ? 1 : 0 }]));
  const lines = revLines(invoiceLines(sortedBy('issue', list, INV_SORT_FNS))).filter(r => !ist || issueState(r) === ist).map((x, k, a) => ({ ...x, k, first: k === 0 || a[k - 1].inv.id !== x.inv.id }));
  const sum = k => lines.filter(r => r.kind !== 'new' && r.kind !== 'diff').reduce((n, r) => n + r[k], 0);
  const picks = rows => { const m = {}; for (const r of rows) (m[r.inv.id] ||= []).push(siteLabel(r.siteName)); return m; };
  const checked = () => $$('.inv-pick:checked').map(x => lines[Number(x.value)]).filter(Boolean);
  // 発行した現場の Excel（現場ごとに最新の発行分を1シート）をダウンロード。kind＝③④⑤ の行の区分（その区分の最後の発行分）
  const book = async (rows, kind = '') => {
    const sites = picks(rows), ids = Object.keys(sites);
    const res = await fetch('/api/invoices/book', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session?.csrf || '' }, body: JSON.stringify({ ids: ids.map(Number), sites, kind }) });
    if (!res.ok) return toast((await res.json().catch(() => ({}))).error || `ダウンロードできません（HTTP ${res.status}）`, true);
    const url = URL.createObjectURL(await res.blob()), el = document.createElement('a'); el.href = url; el.download = `請求書${kind ? '_' + REV_KIND[kind].replace(' ', '') : ''}_${today()}_${rows.length}現場.xlsx`; el.click(); setTimeout(() => URL.revokeObjectURL(url), 2000);
    return true;
  };
  A.revBook = d => { const r = lines[Number(d.k)]; if (r) book([r], r.kind).catch(e => toast(e.message, true)); };
  // 確認ポップアップは出さずにそのまま発行して Excel をダウンロードし、結果だけ知らせる（2026-10-27）。③④⑤ の行は区分ごとに発行・ダウンロード
  A.issue = async (_, btn) => { const rows = checked(); if (!rows.length) return toast('発行する現場を選択してください（見出しのチェックで全件）', true);
    const re = rows.filter(r => r.issues).length, groups = ['', 'diff', 'all'].map(kind => [kind, rows.filter(r => (r.kind || '') === kind)]).filter(([, g]) => g.length);
    if (btn) btn.disabled = true;
    try {
      for (const [kind, g] of groups) {
        const sites = picks(g), ids = Object.keys(sites).map(Number);
        await post('/api/invoices/issue', { ids, sites, ...(kind ? { kind } : {}) });
        if (!(await book(g, kind))) return;
      }
      toast(`${new Set(rows.map(r => r.inv.id)).size}得意先・${rows.length}現場（請求額合計 ${yen(rows.reduce((n, r) => n + r.total, 0))} 円）の請求書を発行し、Excel をダウンロードしました${re ? `（うち再発行 ${re}現場）` : ''}`);
    } catch (e) { toast(e.message, true); } finally { if (btn) btn.disabled = false; }
    await render();
  };
  // ［⇩ 一括ダウンロード］は 2026-10-27 削除（10/27 打合せ：［請求書発行］で Excel が出るためボタンは1つ。再出力は再発行）
  return page('請求締め・発行', '請求年月・締日・得意先（任意）で検索し、請求書を発行します。請求書は現場ごとに1枚で、見出しのチェックで全件、行のチェックで選択した現場だけを発行します（訂正後の再発行）。発行すると Excel（1現場＝1シート）をダウンロードします。',
    `${invoiceSearch({ ...q, month }, false)}<select id="inv-state" title="発行状況">${options([{ code: 'all', name: 'すべて' }, ...Object.entries(ISSUE_STATES).map(([code, name]) => ({ code, name }))], ist || 'all', { label: x => x.name })}</select>${canWrite() ? '<button class="primary" data-act="issue">請求書発行</button>' : ''}`,
    `<section class="card glass" data-sub="issue">${sortBarOf('issue', [['cust', '得意先コード'], ['name', '得意先名']])}
    ${table([{ label: '', head: '<input type="checkbox" data-pick-all="inv-pick" title="すべて選択／解除">', html: r => (r.kind === 'new' ? '' : `<input type="checkbox" class="inv-pick" value="${r.k}">`) }, /* 締日の列は 2026-11-17 ユーザー指示で削除 */ { label: '得意先コード', value: r => (r.first ? r.inv.customer : '') }, { label: '得意先名', value: r => (r.first ? r.inv.customerName : '') },
      { label: '現場名', html: r => siteCell(r) + (r.kind ? ` ${badge(REV_KIND[r.kind], r.kind === 'new' ? 'gray' : r.kind === 'diff' ? 'amber' : 'blue')}` : '') }, { label: '売上額', num: 1, value: r => yen(r.net) }, { label: '消費税', num: 1, value: r => yen(r.tax) }, { label: '今回請求額', num: 1, value: r => yen(r.total) },
      { label: '発行状況', html: r => issueCell(r) + (r.kind && r.issues ? ` <button type="button" class="mini" data-act="revBook" data-k="${r.k}" title="この区分の最後の発行分の Excel">⇩</button>` : '') }],
      lines, { empty: ist ? 'この発行状況の現場はありません' : '請求がありません', foot: ['', '合計', '', '', yen(sum('net')), yen(sum('tax')), yen(sum('total')), ''] })}</section>`);
}
// 発行前確認一覧（2026-10-25）：請求データ作成の前に、その締日で請求される未請求の掛売上（出荷伝票）を得意先ごとに確認する。
// 現行 HAR430（メニュー 11）と同じ明細項目。請求データは作らない（読み取りのみ）
const PRECHECK_PLAN = { new: ['新規作成', 'green'], append: ['作成済みの請求に追加', 'amber'], correct: ['発行済みの請求に赤黒を追加', 'amber'], next: ['発行済みのため次回締め', 'gray'] };
async function precheckView(q) {
  const A = actions;
  A.view = d => go('invoices', { view: d.view });
  const closings = closingList(q.pclosing), month = q.pmonth || thisMonth(), closing = q.pclosing || closings[closings.length - 1];
  const d = await api('/api/reports/billing-precheck?' + qs({ month, closing, customer: q.pcust || '' })), all = String(closing) === 'all'; // すべて＝5・10・15・20・月末（2026-10-27）
  const ymd = iso => String(iso).slice(2).replaceAll('-', '/'), kb = l => (Number(l.shipKb) === 5 ? (l.quantity < 0 ? '赤' : '黒') : '売上');
  const lineTable = r => table([{ label: '売上日', value: l => ymd(l.date) }, { label: '伝票No', value: l => l.orderNo }, { label: '区分', value: kb }, { label: '商品名', value: l => `${l.item} ${l.itemName}` },
    { label: '数量', num: 1, value: l => Number(l.quantity).toLocaleString('ja-JP', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) }, { label: '単位', value: l => l.unit }, { label: '単価', num: 1, value: l => yen(l.price) },
    { label: '金額', num: 1, value: l => yen(l.net) }, { label: '処税率', num: 1, value: l => l.taxRate + '%' }, { label: '運送', value: l => l.carry }, { label: '現場名', value: l => l.siteName }], r.lines);
  const block = r => `<div class="har430-cust"><div class="filters"><b>${esc(r.customer)} ${esc(r.name)}</b>${badge(PRECHECK_PLAN[r.plan][0], PRECHECK_PLAN[r.plan][1])}</div>${lineTable(r)}
    <p class="small har430-sum">（売上額 <b>${yen(r.net)}</b>）（消費税額 <b>${yen(r.tax)}</b>）（今回請求額 <b>${yen(r.current)}</b>）</p>   ${'' /* 値引額は出さない（値引は入金のときだけ。請求で減らすときは単価を直す。2026-11-18 ユーザー指示） */}
    ${(r.byRate || []).map(x => `<p class="small har430-rate"><span>${x.rate} %</span><span>${yen(x.net)}</span><span>${yen(x.tax)}</span></p>`).join('')}</div>`;
  A.lines = dd => { const r = d.rows.find(x => x.customer === dd.id); if (r) modal({ title: `発行前確認 ${r.customer} ${r.name}（${month} ${closingLabel(r.closing)}締　請求期間 ${r.start}〜${r.end}）`, wide: true, body: block(r) }); };
  A.print = () => { $('#print-area').innerHTML = `<section class="invoice-doc report-doc"><h2>発行前確認一覧</h2><p>${all ? `締日 すべて（${esc(month)}）` : `締日 ${closingLabel(closing)} ／ 請求期間 ${esc(d.start)}〜${esc(d.end)}`} ／ 出力日 ${today()}</p>${d.rows.map(r => (all ? `<h3>${closingLabel(r.closing)}締（請求期間 ${esc(r.start)}〜${esc(r.end)}）</h3>` : '') + block(r)).join('')}</section>`; setTimeout(() => window.print(), 100); };
  A.tocreate = () => { location.hash = '#invoices/create'; setTimeout(() => { if ($('#bill-month')) $('#bill-month').value = month; if ($('#bill-closing') && !all) $('#bill-closing').value = String(closing); }, 400); };
  const s = k => d.rows.reduce((n, r) => n + r[k], 0);
  return page('請求締め・発行', '発行前確認一覧：請求データ作成の前に、その締日で請求される未請求の掛売上（出荷伝票）を得意先ごとに確認します。請求データは作成しません。',
    `<input type="month" name="pmonth" value="${esc(month)}" data-filter title="請求年月"><select name="pclosing" data-filter title="締日"><option value="all" ${all ? 'selected' : ''}>すべて</option>${closings.map(c => `<option value="${c}" ${String(c) === String(closing) ? 'selected' : ''}>${closingName(c)}</option>`).join('')}</select>
    <input name="pcust" list="dl-pcust" autocomplete="off" value="${esc(q.pcust || '')}" placeholder="得意先（コード・名称の一部）" data-filter>${custHints()}
    ${d.rows.length ? `<a class="button" href="/api/reports/billing-precheck?${qs({ month, closing, customer: q.pcust || '', format: 'xlsx' })}" download>⇩ Excel</a>` : ''}
    ${canWrite() ? '<button type="button" data-act="tocreate">請求データ作成へ →</button>' : ''}`,
    `<section class="card glass"><div class="card-head"><h2>${all ? `${esc(month)} すべての締日（5日・10日・15日・20日・月末）` : `${esc(month)} ${closingLabel(closing)}締（請求期間 ${esc(d.start)}〜${esc(d.end)}）`}</h2></div>
    ${table([...(all ? [{ label: '締日', value: r => closingLabel(r.closing) }] : []), { label: '得意先', value: r => `${r.customer} ${r.name}` }, { label: '請求データ作成で', html: r => badge(PRECHECK_PLAN[r.plan][0], PRECHECK_PLAN[r.plan][1]) }, { label: '伝票数', num: 1, value: r => r.count },
      { label: 'うち訂正（赤黒）', num: 1, value: r => r.corrections || '' }, { label: 'うち前回締め以前の日付', num: 1, value: r => r.late || '' }, { label: '現場数', num: 1, value: r => r.sites },
      { label: '売上額', num: 1, value: r => yen(r.net) }, { label: '消費税', num: 1, value: r => yen(r.tax) }, { label: '今回請求額', num: 1, value: r => yen(r.current) },
      { label: '', html: r => `<button class="mini" data-act="lines" data-id="${esc(r.customer)}">明細</button>` }],
      d.rows, { empty: all ? 'この請求年月で請求データ作成の対象となる未請求の掛売上はありません' : 'この締日で請求データ作成の対象となる未請求の掛売上はありません', foot: [...(all ? [''] : []), '合計', '', String(s('count')), String(s('corrections') || ''), String(s('late') || ''), '', yen(s('net')), yen(s('tax')), yen(s('current')), ''] })}
    <p class="muted small" style="margin-top:8px">対象＝締日の得意先の 掛売・未請求 で売上日が締日以前の出荷伝票（請求データ作成と同じ条件）。「発行済みのため次回締め」は、同じ締日の請求が発行済み（または入金消込あり）のため、請求データ作成では次回締めに回るもの。</p></section>`);
}
// NO9・NO15 得意先別残高照会（請求一覧照会で請求残高照会を兼ねる：削減案3）
async function invoiceBalanceView(q) {
  const A = actions;
  A.view = d => go('invoices', { view: d.view });
  A.detail = d => invoiceDetail(d.id);
  const closings = closingList(q.bclosing);
  const month = q.bmonth || thisMonth(), closing = q.bclosing || closings[0] || 31;
  // 請求書状況で絞込（検索結果をそのまま絞るので DB は読み直さない）
  const st = ['none', 'draft', 'issued'].includes(q.bstate) ? q.bstate : '', all = await api('/api/reports/billing-list?' + qs({ month, closing })), d = { ...all, rows: all.rows.filter(r => !st || r.state === st) };
  const s = k => d.rows.reduce((n, r) => n + r[k], 0);
  return page('請求締め・発行', '得意先ごとの前回請求額・入金・繰越・今回請求額を締日単位で照会します（請求一覧表と同じ計算）。', `<input type="month" name="bmonth" value="${month}" data-filter><select name="bclosing" data-filter>${closings.map(c => `<option value="${c}" ${String(c) === String(closing) ? 'selected' : ''}>${closingName(c)}</option>`).join('')}</select><input type="hidden" name="view" value="balance" data-filter>
    <select id="bal-state" title="請求書状況">${options([{ code: 'none', name: '未作成' }, { code: 'draft', name: '未発行' }, { code: 'issued', name: '発行済' }], st, { blank: 'すべての請求書状況', label: x => x.name })}</select>
    <a class="button" href="/api/reports/billing-list?${qs({ month, closing, state: st, format: 'xlsx', layout: 'balance' })}" download>⇩ Excel</a>`,
    `<section class="card glass"><div class="card-head"><h2>${esc(month)} ${closingLabel(closing)}締（${esc(d.end)}）</h2></div>${table([{ label: '得意先', value: r => `${r.customer} ${r.name}` }, { label: '前回請求額', num: 1, value: r => yen(r.prevBalance) }, { label: '御入金額', num: 1, value: r => yen(r.received) },
      { label: '差引繰越額', num: 1, value: r => yen(r.carried) }, { label: '今回お買上額', num: 1, value: r => yen(r.net) }, { label: '消費税', num: 1, value: r => yen(r.tax) }, { label: '今回請求額', num: 1, value: r => yen(r.total) }, { label: '支払期日', value: r => r.due },
      { label: '請求書状況', html: r => badge(r.stateName, r.state === 'issued' ? 'green' : r.state === 'draft' ? '' : 'gray') }, { label: '', html: r => r.invoiceIds.map(id => `<button class="mini" data-act="detail" data-id="${id}">詳細</button>`).join('') }],
      d.rows, { empty: st ? 'この請求書状況の得意先はありません' : 'この締日の得意先はありません', foot: ['合計', yen(s('prevBalance')), yen(s('received')), yen(s('carried')), yen(s('net')), yen(s('tax')), yen(s('total')), '', '', ''] })}</section>`);
}
// NO12 / NO13 report viewer with print and Excel download.
async function billingReport(kind, month, closing, unissued = false, customer = '', quiet = false) { // quiet：請求データ作成の後の自動出力（出力・該当なしのメッセージを出さない）
  const url = `/api/reports/${kind === 'list' ? 'billing-list' : 'billing-confirm'}?${qs({ month, closing, customer, ...(kind !== 'list' && unissued ? { unissued: '1' } : {}) })}`, d = await api(url);
  const title = kind === 'list' ? '請求一覧表（確認用）' : '請求書発行確認表'   /* 「（未発行を含む）」は付けない（2026-11-18） */;
  let body;
  if (kind === 'list') {
    // 現行 HAR431：得意先・現場名・売上額・税額・値引額・請求額、得意先計・会社合計。得意先×現場ごとに 1 行（2026-11-17 から全得意先。以前は現場別発行の得意先だけ）、得意先計は 2 行以上のときだけ、状態は出さない
    let html = '';
    for (const r of d.rows) {
      r.bookRows.forEach((x, i) => { html += `<tr><td>${i ? '' : `${esc(r.customer)} ${esc(r.name)}`}</td><td>${i ? i + 1 : ''}</td><td>${esc(x.siteName)}</td><td class="num">${yen(x.net)}</td><td class="num">${yen(x.tax)}</td><td class="num">${yen(x.discount)}</td><td class="num">${yen(x.total)}</td></tr>`; });
      if (r.bookRows.length > 1) html += `<tr class="subtotal"><td></td><td colspan="2" class="right">得意先合計</td><td class="num">${yen(r.net)}</td><td class="num">${yen(r.tax)}</td><td class="num">0</td><td class="num">${yen(r.current)}</td></tr>`;
    }
    const sum = k => d.rows.reduce((n, r) => n + r[k], 0);
    body = d.rows.length ? `<div class="table-wrap"><table><thead><tr><th>得意先名</th><th></th><th>現場名</th><th class="num">売上額</th><th class="num">税額</th><th class="num">値引額</th><th class="num">請求額</th></tr></thead><tbody>${html}</tbody>
      <tfoot><tr><td colspan="3" class="right">会社　合計</td><td class="num">${yen(sum('net'))}</td><td class="num">${yen(sum('tax'))}</td><td class="num">0</td><td class="num">${yen(sum('current'))}</td></tr></tfoot></table></div>
      ` : '<div class="empty">対象の得意先がありません</div>';
  } else {
    // 現行 HAR430（提案書 帳票②）：締日・請求日付・売上締切日、売上日・伝票No・区分・商品名・数量・単位・単価・金額・税率・運送・備考、（売上額）（消費税額）（値引額）（今回請求額）と税率別
    const ymd = iso => String(iso).slice(2).replaceAll('-', '/'), kb = l => (l.shipKb === 5 ? (l.quantity < 0 ? '赤' : '黒') : '売上');
    body = d.rows.length ? `<div class="har430-head"><span>締日 <b>${esc(String(d.closing))}</b></span><span>請求日付 <b>${ymd(d.end)}</b></span><span>売上締切日 <b>${ymd(d.end)}</b></span><span>作成日 <b>${ymd(today())}</b></span><span class="right">${esc(d.company)}</span></div>` + d.rows.flatMap(r => r.sites.map(g => ({ ...g, customer: r.customer, name: r.name, siteName: g.name }))).map(r => `<div class="har430-cust"><div class="filters"><b>${esc(r.customer)} ${esc(r.name)}${r.no > 1 ? `　${r.no}　${esc(r.siteName)}` : ''}</b></div>
      ${table([{ label: '売上日', value: l => ymd(l.date) }, { label: '伝票No.', value: l => l.orderNo }, { label: '', value: kb }, { label: '商品名', value: l => `${l.item} ${l.itemName}` }, { label: '数量', num: 1, value: l => Number(l.quantity).toFixed(2) }, { label: '', value: l => l.unit },
        { label: '単価', num: 1, value: l => yen(l.price) }, { label: '金額', num: 1, value: l => yen(l.net) }, { label: '', num: 1, value: l => l.taxRate + '%' }, { label: '運送', value: l => l.carry }, { label: '備考', value: l => l.siteName }], r.lines)}
      <p class="small har430-sum">（売上額 <b>${yen(r.net)}</b>）（消費税額 <b>${yen(r.tax)}</b>）（今回請求額 <b>${yen(r.current)}</b>）</p>
      ${(r.byRate || []).map(x => `<p class="small har430-rate"><span>${x.rate} %</span><span>${yen(x.net)}</span><span>${yen(x.tax)}</span></p>`).join('')}</div>`).join('') + ''
      : `<div class="empty">${unissued ? 'この請求年月・締日の請求はありません' : 'この請求年月・締日の発行済み請求書はありません'}</div>${d.available?.length ? `<p class="small">発行済みの請求がある年月・締日：${d.available.map(a => `<button type="button" class="mini" data-period="${a.month}|${a.closing}">${a.month} ${closingLabel(a.closing)}締</button>`).join(' ')}</p>` : ''}`;
  }
  // データがあれば選択のポップアップを出さず Excel をダウンロード（2026-10-27）。無いときだけ理由を出す
  const n = d.rows.length, total = d.rows.reduce((t, r) => t + (r.current || 0), 0);
  if (n) { await saveXlsx(url + '&format=xlsx'); return quiet || toast(`${title}（${n}得意先・今回請求額 ${yen(total)} 円）を Excel で出力しました`); }
  if (quiet) return;
  const head = `<p><b>データがありません。</b>（${esc(month)} ${esc(closingLabel(closing))}締）</p>`;
  modal({ title: `${title} ${month} ${closingLabel(closing)}締`, body: `${head}<div id="rep-body"${n ? ' hidden' : ''}>${n ? body : body.replace(/<div class="empty">[^<]*<\/div>/, '')}</div>`,
    onOpen: () => {
      // 該当なしのとき：発行済みがある年月・締日を押すとその条件で出し直す
      $$('#rep-body [data-period]').forEach(b => (b.onclick = () => { const [m, cl] = b.dataset.period.split('|'), sel = $('#rep-closing');
        if ($('#rep-month')) $('#rep-month').value = m; if (sel && ![...sel.options].some(o => o.value === cl)) sel.insertAdjacentHTML('beforeend', `<option value="${cl}">${closingLabel(cl)}</option>`); if (sel) sel.value = cl;
        billingReport(kind, m, cl, unissued, customer).catch(e => toast(e.message, true)); }));
    } });
}
// site：請求一覧照会の現場の行（10/26 打合せ）。その現場の明細・金額だけを出し、発行は請求書発行で行う
async function invoiceDetail(id, site = null) {
  const inv = await api('/api/invoices/' + id);
  const mine = l => (!site.site || l.site === site.site) && (l.siteName || '') === (site.siteName || ''), pick = ls => (site ? ls.filter(mine) : ls);
  // 明細：まとめずに伝票ごとの全行（請求書・請求書発行確認表と同じ。2026-10-27 内部会議 No.3）
  // 明細の列は請求書発行確認表と同じ（運送＝納入区分の名称（11/04 打合せ No.26）、備考＝現場名。2026-10-27、10/27 打合せ）
  const lineTable = () => table([{ label: '日付', value: r => r.date }, { label: '売上No', value: r => r.orderNo }, { label: '区分', html: r => r.shipKb === 5 ? badge('訂正', 'amber') : '売上' }, { label: '商品', value: r => r.itemName }, { label: '数量', num: 1, value: r => r.quantity }, { label: '単価', num: 1, value: r => yen(r.price) }, { label: '金額', num: 1, value: r => yen(r.net) }, { label: '処税率', num: 1, value: r => r.taxRate + '%' },
    { label: '運送', value: r => r.carry || '' }, { label: '備考', value: r => r.siteName }], pick(inv.lines));
  modal({ title: `請求詳細照会 ${inv.customerName}`, wide: true,   /* 2026-11-17 見出し 請求 → 請求詳細照会（ユーザー指示）。見出しの請求No（システム連番）と現場名は出さない（2026-11-17 ユーザー指示。現場は本文に表示） */ body: `
    <div class="grid3"><div><div class="muted small">${site ? '現場' : '請求単位'}</div><b>${esc(site ? site.siteName || '（現場なし）' : inv.siteName)}</b></div><div><div class="muted small">締日 / 支払期日</div><b>${esc(inv.closing)} / ${esc(inv.due)}</b></div><div><div class="muted small">状態</div>${status(inv.status)}</div></div>
    <div class="grid3" style="margin:12px 0"><div class="sum-line"><span>税抜金額</span><b>${yen(site ? site.net : inv.net)}</b></div><div class="sum-line"><span>消費税</span><b>${yen(site ? site.tax : inv.tax)}</b></div>${site ? `<div class="sum-line"><span>今回請求額</span><b>${yen(site.total)}</b></div>` : `<div class="sum-line"><span>請求額 / 残高</span><b>${yen(inv.total)} / ${yen(inv.balance)}</b></div>`}</div>
    <h3>明細</h3><div id="inv-lines">${lineTable()}</div>
    ${/* 発行履歴・入金消込の表は 2026-10-27 に削除（10/27 打合せ：詳細は請求書発行確認表と同じ明細だけ） */ ''}
    <div class="filters" style="margin-top:14px">${(site ? site.issues : inv.issues) && !isUser01() /* user01 は Excel 出力ボタンを出さない（2026-11-17） */ ? '<button type="button" id="inv-copy">⇩ 最新発行分の Excel（控え）</button>' : ''}${canWrite() && !site && !isUser01() ? `<button type="button" class="primary" id="inv-issue">${inv.issues ? '再発行して Excel' : '発行して Excel'}</button>` : ''}</div>`, /* ［請求取消］は 2026-11-17 ユーザー指示で詳細画面から削除（API・下の処理は残す） */
    onOpen: () => {
      // 控え・発行は印刷せず Excel（現場ごとに最新の発行分を1シート）をダウンロード（2026-10-27 Excel に統一）
      const book = () => saveXlsx('/api/invoices/book', { ids: [inv.id], sites: site ? { [inv.id]: [siteLabel(site.siteName)] } : {} });
      $('#inv-copy')?.addEventListener('click', async () => { try { await book(); toast('最新発行分の請求書（控え）を Excel で出力しました'); } catch (e) { toast(e.message, true); } });
      $('#inv-issue')?.addEventListener('click', async () => { try { await post('/api/invoices/issue', { ids: [inv.id] }); $('#dialog').close(); await book(); toast('請求書を発行し、Excel をダウンロードしました'); render(); } catch (e) { $('#form-error').textContent = e.message; toast(e.message, true); } });
      // 現場の行から開いたときはその現場の明細だけを取消す（2026-10-28）。最後の現場なら請求ごと取消
      $('#inv-cancel')?.addEventListener('click', async () => { try { const x = await post('/api/invoices/cancel', site ? { id: inv.id, site: site.site || '', siteName: site.siteName || '' } : { id: inv.id }); $('#dialog').close();
        toast(x.site ? `現場「${x.site}」の請求を取消しました（売上${x.orders}件は未請求に戻り、請求額は ${yen(x.net + x.tax)} 円に再計算）` : '請求を取消しました（売上は未請求に戻り、仕訳は逆仕訳）'); render(); } catch (e) { $('#form-error').textContent = e.message; toast(e.message, true); } });
    } });
}
// 提案書 スライド14 の請求書様式：請求書番号・取引銀行（2行）・前回残高／今回入金額／今回請求額(税抜)／今回消費税／今回消費税(軽減)／今回請求額(税込)／今回残高、明細（月日・伝票NO・区分・品名・数量・単位・単価・金額）
const jpDate = d => (d ? `${d.slice(0, 4)}年${d.slice(5, 7)}月${d.slice(8, 10)}日` : '');
// 請求書の明細を現場ごとにまとめる（現場コード＋現場名。コードの無い自由入力の現場は名称で分ける）。現場が2つ以上なら各現場の先頭に「現場：名称」、末尾に現場小計
const siteGroups = lines => { const m = new Map(); for (const l of lines) { const k = `${l.site || ''}|${l.siteName || ''}`; if (!m.has(k)) m.set(k, { name: l.siteName || '（現場なし）', lines: [], net: 0 }); const g = m.get(k); g.lines.push(l); g.net += l.net; } return [...m.values()]; };
// 請求書は現場ごとに1枚（指摘 No.18：10/23 打合せ「得意先に3つの現場があれば3枚」。小計は現場計）。
// 前回残高・今回入金額・繰越は1枚目だけに載せ、各枚の今回請求額の合計が得意先の請求額になる。消費税は税率ごとに得意先の税額を現場の金額で按分（端数は金額の大きい現場）
const splitBySite = s => {
  const gs = siteGroups(s.lines); if (gs.length <= 1) return [{ ...s, siteName: gs[0]?.name || '', page: 1, pages: 1 }];
  const bk = gs.map(() => []);
  for (const b of s.buckets) {
    const nets = gs.map(g => g.lines.filter(l => l.taxRate === b.rate).reduce((n, l) => n + l.net, 0)), taxes = nets.map(n => (b.net ? Math.floor(b.tax * n / b.net) : 0));
    taxes[nets.indexOf(Math.max(...nets))] += b.tax - taxes.reduce((a, t) => a + t, 0);
    nets.forEach((n, k) => { if (n || taxes[k]) bk[k].push({ rate: b.rate, net: n, tax: taxes[k] }); });
  }
  return gs.map((g, k) => { const tax = bk[k].reduce((n, b) => n + b.tax, 0), total = g.net + tax;
    return { ...s, lines: g.lines, buckets: bk[k], net: g.net, tax, total, discount: 0, prevBalance: 0, received: 0, carried: 0, grandTotal: total, siteName: g.name, page: k + 1, pages: gs.length }; });
};
// 2026-11-08 ユーザー指示：請求額の枠は 当月御買上額（税抜）・今回消費税（税率の合計）・当月御請求額（税込）の3つ。前回残高・今回入金額・今回消費税(軽減)・今回残高は載せない。税率ごとの内訳は末尾の税率区分
function proposalInvoice(s) {
  const kind = l => (l.shipKb === 5 ? (l.quantity < 0 ? '赤' : '黒') : '売上');
  const no = s.invoiceNo || 'K' + String(s.closing).slice(0, 7).replace('-', '') + String(s.invoiceId).padStart(5, '0');
  const banks = s.company.banks || (s.company.bankText ? [s.company.bankText] : []);
  return `<section class="invoice-doc prop-inv">
    <div class="inv-top"><div style="flex:1"></div><h1 style="flex:0 0 auto">請 求 書${editionTag(s)}</h1><div style="flex:1;text-align:right"><p>請求書番号: ${esc(no)}${s.copy ? `<br><span class="reissue">控え（${siteNo(s)}回目の発行分）</span>` : ''}</p><p>${esc(jpDate(s.issuedOn || today()))}</p><p>得意先コード: ${esc(s.customer.code)}　締日 ${Number(String(s.closing).slice(8)) >= 28 ? 31 : Number(String(s.closing).slice(8))}</p></div></div>
    <div class="inv-top"><div><p>${esc(s.customer.address)}</p><p class="to">${esc(s.customer.name)} 御中</p>
        <p>毎度ありがとうございます。<br>下記のとおり御請求申し上げます。</p><p>${esc(jpDate(s.periodStart))} 〜 ${esc(jpDate(s.closing))}</p>${s.siteName ? `<p class="site-name">現場：<b>${esc(s.siteName)}</b>${s.pages > 1 ? `（${s.page}/${s.pages}）` : ''}</p>` : ''}</div>
      <div><p><b>${esc(s.company.name)}</b><br>${esc(s.company.address)}<br>TEL ${esc(s.company.tel)}${s.company.fax ? ' FAX ' + esc(s.company.fax) : ''}${s.company.invoiceNo ? `<br>登録番号: ${esc(s.company.invoiceNo)}` : ''}</p>
        ${banks.length ? `<p>取引銀行 ${banks.map(esc).join('<br>')}</p>` : ''}<p>お支払期日 ${esc(s.due)}</p></div></div>
    <table class="totals"><tr><th class="hi">当月御買上額</th><th>今回消費税</th><th class="hi">当月御請求額</th></tr>
      <tr><td class="num big">${yen(s.net)}</td><td class="num">${yen(s.tax)}</td><td class="num big">${yen(s.total)}</td></tr></table>
    <table><tr><th>年月日</th><th>伝票NO</th><th>区分</th><th>品名</th><th>数量</th><th>単位</th><th>単価</th><th>金額</th></tr>
      ${s.lines.map(l => `<tr><td>${esc(String(l.date).slice(2, 10).replaceAll('-', '/'))}</td><td>${esc(l.orderNo)}</td><td>${kind(l)}</td><td>${esc(l.itemName)}</td><td class="num">${l.quantity}</td><td>${esc(l.unit || '')}</td><td class="num">${yen(l.price)}</td><td class="num">${yen(l.net)}</td></tr>`).join('')}
      <tr class="subtotal"><td colspan="7" class="right">現場計</td><td class="num"><b>${yen(s.net)}</b></td></tr></table>
    <table class="inv-rates"><tr><th>税率区分</th><th>対象額(税抜)</th><th>消費税</th></tr>${s.buckets.map(b => `<tr><td>${b.rate}%対象</td><td class="num">${yen(b.net)}</td><td class="num">${yen(b.tax)}</td></tr>`).join('')}</table>
    </section>`;
}
// 現行の請求書（帳票③④⑤、2026-11-04）：A4 横。左に得意先の〒・住所・名称 御中、右に発行元（〒・住所・会社名・登録番号・共同企業体・TEL・振込先・口座名義）、
// 請求年月日・得意先コード・締日、工事名・当月御買上額・消費税額・当月御請求額（当月値引額の欄は設けない。D-022・D-006、2026-11-16）、明細（年月日・伝票番号・商品名・数量・単位・単価・金額・備考）、末尾に税率別の金額と税
const zipOf = z => (z ? `〒 ${String(z).replace(/^(\d{3})-?(\d{4})$/, '$1-$2')}` : '');
// 版の表示（2026-11-20 ユーザー指示）：④ 訂正分・⑤ 修正版は表題の横に【訂正分】【修正版】（③ 初回発行版は出さない）
const editionTag = s => ({ diff: '訂正分', all: '修正版' }[s.kind] ? `<span style="font-size:.6em;margin-left:.6em;letter-spacing:0">【${{ diff: '訂正分', all: '修正版' }[s.kind]}】</span>` : '');
// 現行 帳票③④⑤ の明細右端の区分（見出しなし）＝税率区分（処税率の 3 桁目。10%＝1。2026-11-25）
const rateKb = r => ({ 10: '1', 3: '2', 6: '3', 2.8: '4', 5: '5', 8: '8' })[Number(r)] ?? '';
function legacyInvoice(s) {
  const c = s.company, u = s.customer, ymd = d => String(d || '').slice(2).replaceAll('-', '/'), day = Number(String(s.closing).slice(8)), banks = c.banks || (c.bankText ? [c.bankText] : []);
  const uAddr = [[u.pref, u.addr1].filter(Boolean).join('　'), u.addr2].filter(x => x !== undefined), cAddr = [c.pref, c.addr1].filter(Boolean).join('') + (c.addr2 ? ' ' + c.addr2 : '');
  return `<section class="invoice-doc legacy-inv">
    <h1>請　求　書${editionTag(s)}</h1>${s.copy ? `<p style="text-align:right"><span class="reissue">控え（${siteNo(s)}回目の発行分）</span></p>` : ''}
    <div class="inv-top"><div class="lg-to"><p>${esc(zipOf(u.postcode))}</p>${u.postcode === undefined ? `<p>${esc(u.address || '')}</p>` : uAddr.map(x => `<p>${esc(x)}</p>`).join('')}<p class="lg-name">${esc(u.name)}<span>御中</span></p></div>
      <div class="lg-from"><p>${esc(zipOf(c.postcode))}</p><p>${esc(cAddr || c.address || '')}</p><p>${esc(c.name1 || c.name)}</p>${c.invoiceNo ? `<p>${esc(c.invoiceNo)}</p>` : ''}${c.name2 ? `<p class="lg-jv"><span>${esc(c.name2)}</span><span>TEL. ${esc(c.tel)}</span></p>` : `<p>TEL. ${esc(c.tel)}</p>`}
        ${banks.length ? `<p class="lg-bank">${banks.map(esc).join('<br>')}</p><p class="lg-holder">${esc(c.name1 || c.name)}</p>` : ''}</div></div>
    <table class="lg-key"><tr><th>請求年月日</th><th>得意先コード</th><th>締日</th></tr><tr><td>${ymd(s.closing)}</td><td>${esc(u.code)}</td><td>${day >= 28 ? 31 : day}</td></tr></table>
    <table class="lg-sum"><tr><th class="lg-site">工　事　名</th><th>当月御買上額</th><th>消費税額</th><th>当月御請求額</th></tr>
      <tr><td>${esc(s.siteName || '')}</td><td class="num">${yen(s.net)}</td><td class="num">${yen(s.tax)}</td><td class="num">${yen(s.total)}</td></tr></table>
    <table class="lg-lines"><tr><th>年月日</th><th>伝票番号</th><th>商品名</th><th class="num">数量</th><th>単位</th><th class="num">単価</th><th class="num">金額</th><th>備考</th><th></th></tr>
      ${s.lines.map(l => `<tr><td>${ymd(l.date)}</td><td>${esc(l.orderNo)}</td><td>${esc(l.itemName)}</td><td class="num">${Number(l.quantity).toFixed(2)}</td><td>${esc(l.unit || '')}</td><td class="num">${yen(l.price)}</td><td class="num">${yen(l.net)}</td><td>${esc(l.siteName || '')}${l.remarks ? ' ' + esc(l.remarks) : ''}</td><td>${rateKb(l.taxRate)}</td></tr>`).join('')}
      ${s.buckets.map(b => `<tr class="lg-rate"><td colspan="6"></td><td class="num">${yen(b.net)}</td><td>${b.rate}%</td><td></td></tr><tr class="lg-rate"><td colspan="6"></td><td class="num">${yen(b.tax)}</td><td>税</td><td></td></tr>`).join('')}</table>
    </section>`;
}
// 2026-11-04 請求書は請求現場（明細の現場CD・枝番）ごとに1枚（現行 帳票③④⑤）。現場CD の無い明細は現場名ごとに1枚（2026-11-12）。納入先（明細の現場名）は備考に出すだけ。工事名は請求現場の名称（現場マスタ。s.siteNames）。
// 一部の納入先だけを発行した回（現場別発行）は、その納入先の明細・金額だけ。消費税は splitBySite と同じ按分（納入先ごと）を請求現場ごとに足す。want＝納入先の名前（無ければ全部）
const invoicePages = (s, want) => {
  const parts = splitBySite(s), mine = want ? parts.filter(p => want.includes(siteLabel(p.siteName))) : parts, g = new Map();
  // 現場CD の無い明細は現場名（納入先）ごとに 1 枚（請求一覧照会と同じ単位。2026-11-12 テスト指摘 STEP⑥ 得意先 1057）。コード無しの現場が先、出てきた順
  const keyOf = p => { const st = p.lines[0]?.site || ''; return st && st !== '|' ? st : '|' + siteLabel(p.siteName); }, noCode = k => k.startsWith('|');
  for (const p of mine) { const k = keyOf(p); if (!g.has(k)) g.set(k, []); g.get(k).push(p); }
  const keys = [...g.keys()].sort((a, b) => (noCode(a) || noCode(b) ? noCode(b) - noCode(a) : a < b ? -1 : a > b ? 1 : 0)), whole = keys.length === 1 && mine.length === parts.length;
  return keys.map((k, i) => {
    const ps = g.get(k), buckets = []; for (const p of ps) for (const b of p.buckets) { const x = buckets.find(y => y.rate === b.rate); if (x) { x.net += b.net; x.tax += b.tax; } else buckets.push({ ...b }); }
    const net = whole ? s.net : ps.reduce((n, p) => n + p.net, 0), tax = whole ? s.tax : ps.reduce((n, p) => n + p.tax, 0), total = net + tax, keep = new Set(ps.flatMap(p => p.lines));
    const no = Math.max(...ps.map(p => p.siteIssueNo?.[siteLabel(p.siteName)] ?? p.issueNo ?? 0));
    return { ...s, lines: s.lines.filter(l => keep.has(l)), buckets: whole ? s.buckets : buckets, net, tax, total, discount: 0, prevBalance: 0, received: 0, carried: 0, grandTotal: total, siteName: noCode(k) ? (g.get(k)[0].siteName === '（現場なし）' ? '' : g.get(k)[0].siteName) : s.siteNames?.[k] || '', page: i + 1, pages: keys.length, pageIssueNo: no || undefined };
  });
};
// site：請求一覧照会の現場の行から控えを出すとき、その現場の明細だけの1枚
function printDocs(docs, site = null) {
  // 現行の請求書（帳票一覧③）と同じ構成：当月御買上額・消費税額・当月御請求額、明細（年月日・伝票番号・商品名・数量・単位・単価・金額・備考）、税率別合計
  const pages = docs.flatMap(d => invoicePages(d, site ? [siteLabel(site.siteName)] : d.sites));
  $('#print-area').innerHTML = pages.map(s => {
    return (s.company.layout || 'legacy') === 'proposal' ? proposalInvoice(s) : legacyInvoice(s); }).join('');
  toast(docs.some(d => d.copy) ? `請求書の控え ${pages.length}枚を印刷します` : `請求書 ${pages.length}枚を印刷します`);
  setTimeout(() => window.print(), 300);
}

// ----- 入金消込 (NO17) -----
const RC_KEYS = [['bank', 'BANK'], ['cash', 'CASH'], ['notes', 'NOTE'], ['fee', 'FEE'], ['coop', 'COOP'], ['deposit', 'DEPOSIT'], ['discount', 'DISCOUNT'], ['loss', 'LOSS']];
// 提案書 スライド19・21：得意先×請求年月の 前回残高・当月請求金額・今回請求金額・消込金額・消込残高（得意先は部分一致）
// 請求年月の「最新」＝得意先の最新の請求（実際の請求の行だけ。対象年月の請求が無い得意先の対象年月の行には付けない）。確認用のデモ表示で本番では消す（2026-10-30 ユーザー指示）
const ledgerTable = (d, { clear = false } = {}) => table([{ label: '得意先', value: r => `${r.customer} ${r.name}` }, { label: '請求年月', html: r => `${r.from ? `<span title="この年月の請求なし（直近の請求 ${esc(r.from)} の残高）">${esc(r.month)}</span>` : esc(r.month)}${(r.latest && !r.from) || r.latestInv ? ' <span class="badge">最新</span>' : ''}` }, { label: '前回残高', num: 1, html: r => (r.prev ? `<b class="${r.prev > 0 ? 'check-ng' : ''}">${yen(r.prev)}</b>` : '0') },
  { label: '当月請求金額', num: 1, value: r => yen(r.current) }, { label: '今回請求金額', num: 1, value: r => yen(r.claim) }, { label: '消込金額', num: 1, value: r => yen(r.cleared) }, { label: '消込残高', num: 1, html: r => (r.remain ? `<b class="${r.latest ? '' : 'check-ng'}">${yen(r.remain)}</b>` : '0') },
  // 消込済みでも月次確定前は［修正］で選び直して入金を更新できる（2026-10-27）
  ...(clear ? [{ label: '', html: r => (r.latest && (r.remain > 0 || r.receipt) && canWrite() ? `<button class="mini ${r.receipt ? 'edit' : 'primary'}" data-act="clear" data-customer="${esc(r.customer)}" data-receipt="${r.receipt || ''}">${r.receipt ? '詳細' : '消込'}</button>` : '') }] : [])], d.rows,
  { empty: '該当する請求はありません', rowClass: r => (r.latest ? '' : 'muted'), foot: ['合計', '', '', yen(d.totals.current), '', yen(d.totals.cleared), yen(d.totals.remain), ...(clear ? [''] : [])] });
async function arLedgerView(q) {
  const A = actions; A.view = d => go('invoices', { view: d.view });
  // 請求書状況で絞込（検索結果を絞るだけで DB は読まない）。合計は絞込後の行で計算
  const LG_STATES = ['draft', 'issued', 'partial', 'paid', 'credit'], st = LG_STATES.includes(q.lstate) ? q.lstate : '';
  const month = q.ledgerMonth === 'all' ? '' : q.ledgerMonth || thisMonth(); // 請求年月の既定は当月、空欄で検索するとすべての年月（2026-10-27）
  const all = await api('/api/ar-ledger?' + qs({ customer: q.ledgerCustomer, month })), rows = all.rows.filter(r => !st || r.status === st);
  const d = { rows, totals: { current: rows.reduce((n, r) => n + r.current, 0), cleared: rows.reduce((n, r) => n + r.cleared, 0), remain: rows.filter(r => r.latest).reduce((n, r) => n + r.remain, 0) } };
  A.search = () => go('invoices', { view: 'ledger', ledgerCustomer: $('#lg-cust').value, ledgerMonth: $('#lg-month').value || 'all', lstate: st });
  return page('請求締め・発行', '請求残高照会：得意先×請求年月で 前回残高 → 当月請求金額 → 今回請求金額 → 消込金額（締日翌日〜次の締日の入金）→ 消込残高。',
    `<input type="month" id="lg-month" value="${esc(month)}"><input id="lg-cust" list="dl-pcust" autocomplete="off" placeholder="得意先（部分一致）" value="${esc(q.ledgerCustomer || '')}" style="width:200px">${custHints()}<button class="primary" data-act="search">検索</button><select id="lg-state" title="請求書状況">${options(LG_STATES.map(code => ({ code, name: STATUS[code][0] })), st, { blank: 'すべての請求書状況', label: x => x.name })}</select><a class="button" href="/api/ar-ledger?${qs({ customer: q.ledgerCustomer, month, state: st, format: 'xlsx' })}" download>⇩ Excel</a>`,
    `<section class="card glass">${ledgerTable(d)}</section>`);
}
VIEWS.receipts = async q => {
  const A = actions;
  if (route.sub === 'post') return rcPostView(q);   // 小メニュー「入金計上」（2026-11-27）
  A.misc = d => miscReport(d.kind, d.src).catch(e => toast(e.message, true));
  const tab = ['targets', 'legacy', 'plan'].includes(q.tab) ? q.tab : 'list';
  if (tab === 'legacy') return legacyReceiptView(q);
  A.tab = d => go('receipts', { tab: d.tab });
  A.clear = d => receiptForm(d.customer, Number(d.receipt) || 0);
  if (tab === 'plan') {
    // 2026-11-01 復元（2026-10-27 に削除）：確認事項 P の回答③「入金予定一覧で予定日を過ぎたものを確認」
    // 提案書 スライド18：得意先（部分一致）。10/14 打合せ：範囲（過去年月〜現在）で指定し、予定日を過ぎても未入金の請求を表示
    // 範囲は請求年月（2026-11-20 ユーザー指示：11/18 打合せ No.26。以前は入金予定月）
    // r=1 は利用者が条件を指定した印（「から」を空欄＝過去すべて にできるようにするため）。旧リンクの planMonth は単月として扱う
    const cur = thisMonth(), set = q.r === '1', from = set ? q.from || '' : q.planMonth || cur, to = set ? q.to || '' : q.planMonth || cur, overdue = q.overdue === '1';
    const d = await api('/api/receipt-plan?' + qs({ from, to, customer: q.customer, overdue: overdue ? '1' : '' }));
    A.search = () => go('receipts', { tab, r: '1', from: $('#rp-from').value, to: $('#rp-to').value, customer: $('#rp-cust').value, overdue: $('#rp-over').checked ? '1' : '' });
    A.late = () => go('receipts', { tab, r: '1', from: '', to: cur, customer: $('#rp-cust').value, overdue: '1' });
    // 画面に入っている検索条件のまま Excel を出力
    A.planXlsx = async (_, btn) => {
      btn.disabled = true; busy(true, '入金予定一覧を作成中…');
      try {
        const res = await fetch('/api/receipt-plan?' + qs({ from: $('#rp-from').value, to: $('#rp-to').value, customer: $('#rp-cust').value, overdue: $('#rp-over').checked ? '1' : '', format: 'xlsx' }), { cache: 'no-store' });
        if (!res.ok) return toast((await res.json().catch(() => ({}))).error || '出力できません', true);
        const href = URL.createObjectURL(await res.blob()), el = document.createElement('a');
        el.href = href; el.download = `入金予定一覧_${$('#rp-from').value || '過去'}_${$('#rp-to').value || '指定なし'}.xlsx`; el.click(); setTimeout(() => URL.revokeObjectURL(href), 2000);
        toast('入金予定一覧を出力しました');
      } finally { busy(false); btn.disabled = false; }
    };
    A.listSort = listSortAct;   // 並べ替え：得意先順・請求年月（締日）順・入金予定日順
    const prow = sortedBy('plan', d.rows, { cust: (a, b) => jaCmp(a.customer, b.customer) || jaCmp(a.closing, b.closing), closing: (a, b) => jaCmp(a.closing, b.closing) || jaCmp(a.customer, b.customer), due: (a, b) => jaCmp(a.due, b.due) || jaCmp(a.customer, b.customer) });
    const tt = d.totals, range = `${d.from || '過去すべて'} 〜 ${d.to || '指定なし'}`;
    const summary = `<div class="filters small" style="margin-bottom:8px"><span>請求年月 <b>${esc(range)}</b>${d.overdueOnly ? '（予定日経過・未入金のみ）' : ''}</span></div>`;
    return page('入金・消込', '入金予定一覧：請求年月の範囲・得意先で請求の入金状況（消込漏れ）を確認します。入金予定日を過ぎても未入金の請求は赤で表示します。',
      `<label class="field">請求年月（から）<input type="month" id="rp-from" value="${esc(from)}"></label><label class="field">（まで）<input type="month" id="rp-to" value="${esc(to)}"></label><input id="rp-cust" list="dl-pcust" autocomplete="off" placeholder="得意先（部分一致）" value="${esc(q.customer || '')}" style="width:200px">${custHints()}
       <label class="small"><input type="checkbox" id="rp-over" ${overdue ? 'checked' : ''}> 予定日経過・未入金のみ</label><button class="primary" data-act="search">検索</button><button data-act="late" title="請求年月：過去すべて〜今月">予定日経過・未入金（過去〜現在）</button><button data-act="planXlsx" title="画面の検索条件のまま出力">⇩ Excel</button>`,
      `<section class="card glass plan-list">${summary}${sortBarOf('plan', [['cust', '得意先'], ['closing', '請求年月'], ['due', '入金予定日']])}${table([{ label: '得意先', value: r => `${r.customer} ${r.name}` }, { label: '請求年月', value: r => r.closing }, { label: '請求金額', num: 1, value: r => yen(r.total) }, { label: 'サイト', value: r => r.site } /* 見出しは「サイト」（2026-11-17） */,
        { label: '入金予定日', html: r => (r.overdue ? `<span class="check-ng">${esc(r.due)} 超過</span>` : esc(r.due)) }, /* 経過日数の列は 2026-11-17 ユーザー指示で削除 */ { label: '入金予定金額', num: 1, value: r => yen(r.planned) }, { label: '入金金額', num: 1, value: r => yen(r.paid) }, { label: '残高', num: 1, value: r => yen(r.balance) }],
        prow, { empty: 'この条件で入金予定の請求はありません', rowClass: r => (r.overdue ? 'overdue' : ''), foot: ['入金予定合計', '', '', '', '', yen(tt.planned), yen(tt.paid), yen(tt.balance)] })}</section>`);
  }
  if (tab === 'targets') {
    // 提案書 スライド19：得意先（部分一致）で検索し、残高のある請求年月の行から「消込」へ
    const all = await api('/api/ar-ledger?' + qs({ customer: q.customer }));
    // 絞込（検索結果を絞るだけで DB は読まない）：「消込対象のみ」（既定オン）＝得意先ごとの最新の請求年月で残高のある行、締日（5・10・15・20・月末）
    // 消込済み（消込残高 0）でも月次確定前の入金がある行は残す（2026-10-27。［修正］で選び直す）
    const only = q.all !== '1', cl = parseClosing(q.cl);
    const dayOf = c => (c === monthEnd(c.slice(0, 7)) ? 31 : Number(c.slice(8, 10)));
    // デモ版：前回残高 0 の行は出さない（10/27 打合せ。実システムでの扱いは別途確認）
    // 請求年月（2026-10-28 追加）：指定時はその年月の請求の行（「消込対象のみ」は残高か入金のある行）。空欄は従来どおり得意先ごとの最新の請求年月
    // 請求年月の初期値＝直近の締め（20日）の年月（2026-10-29）。空欄で検索したときは '-' を渡して空欄のまま
    const ym0 = q.ym === undefined ? lastClosing().slice(0, 7) : q.ym, ym = /^\d{4}-\d{2}$/.test(ym0 || '') ? ym0 : '';
    // 前残（10-29 画面レビュー No.4「10月をやる時に9月に請求残があれば9月・10月を出す」）：請求年月の指定時は、前月の消込残高が残っている行も同じ得意先の上に表示（前々月以前は確認事項No.18 で検討中のため出さない）
    const pm = ym ? new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7) - 2, 1)).toISOString().slice(0, 7) : '';
    // 「消込対象のみ」＝［消込］／［修正］できる行（得意先の最新の請求年月で残高か入金がある行）だけ。前残の行は出さない（2026-10-30 ユーザー指摘。チェックを外すと前残も表示）
    const ymOf = r => String(r.closing).slice(0, 7), canClear = r => r.latest && (r.remain > 0 || r.receipt);
    const tg = all.rows.filter(r => r.prev && (ym ? ymOf(r) === ym : true) && (!only || canClear(r)) && (ym || !only || r.latest) && (!cl || dayOf(r.closing) === cl)), tgc = new Set(tg.map(r => r.customer));
    // 対象年月の請求が無い得意先も、対象年月より前の直近の請求に消込残高があればその1行を表示（2026-10-30 ユーザー指摘「当月の請求が無くても未収金は回収（消込）できる」。
    // 最新の請求なら［消込］できる。「消込対象のみ」では消込できる行だけ）
    const ymc = new Set(all.rows.filter(r => ymOf(r) === ym).map(r => r.customer)), lastBefore = new Map();
    if (ym) for (const r of all.rows) if (ymOf(r) < ym && !ymc.has(r.customer)) lastBefore.set(r.customer, r);
    // その行は対象年月の行として表示：前回残高＝直近の請求の今回請求金額、当月請求金額 0（2026-10-30 ユーザー指示 C案。直近の請求の当月分を対象年月の出荷と見誤らないように）
    // 「消込対象のみ」を外したときは、直近の請求の実際の行も前残と同じく上に出す（［消込］は対象年月の行で）
    const asYm = r => ({ ...r, from: r.month, month: ym, closing: dayOf(r.closing) === 31 ? monthEnd(ym) : `${ym}-${String(r.closing).slice(8, 10)}`, prev: r.claim, current: 0 });
    const rows = all.rows.filter(r => (tg.includes(r) || (!only && ym && ymOf(r) === pm && r.remain > 0 && tgc.has(r.customer)) || (lastBefore.get(r.customer) === r && r.remain > 0 && (!only || canClear(r)))) && (!cl || tg.includes(r) || dayOf(r.closing) === cl)).flatMap(r => (lastBefore.get(r.customer) !== r ? [r] : only ? [asYm(r)] : [{ ...r, latest: false, latestInv: r.latest }, asYm(r)])), sum = k => rows.reduce((n, r) => n + r[k], 0);
    const ymLabel = m => `${m.slice(0, 4)}年${Number(m.slice(5, 7))}月`, months = [...new Set(rows.map(r => String(r.closing).slice(0, 7)))].sort();
    const prior = months.filter(m => m < ym), target = ym ? `${ymLabel(ym)}${prior.length ? `（前残 ${prior.length === 1 ? ymLabel(prior[0]) : `${ymLabel(prior[0])}〜${ymLabel(prior[prior.length - 1])}`} を含む）` : ''}` : !months.length ? '該当なし' : months.length === 1 ? ymLabel(months[0]) : `${ymLabel(months[0])}〜${ymLabel(months[months.length - 1])}（得意先ごとの最新）`;
    const d = { rows, totals: { current: sum('current'), cleared: sum('cleared'), remain: rows.filter(r => r.latest).reduce((n, r) => n + r.remain, 0) } };
    A.search = () => go('receipts', { tab, customer: $('#rt-cust').value, all: q.all, cl: q.cl, ym: $('#rt-ym').value || '-' });
    return page('入金消込', '対象年月の請求と、前月に消込残高が残っている請求（前残）を得意先ごとに表示します。対象年月の請求が無い得意先も、直近の請求に消込残高があれば対象年月の行（前回残高＝その残高、当月請求金額 0）として表示し、［消込］できます。［消込］を押すと、その得意先の入金消込画面を開きます（請求の古い順に消し込みます）。消込済みでも月次確定前は［修正］で入金を更新できます。', `<input id="rt-cust" list="dl-pcust" autocomplete="off" placeholder="得意先（部分一致）" value="${esc(q.customer || '')}" style="width:200px">${custHints()}<label class="field">請求年月<input type="month" id="rt-ym" value="${esc(ym)}" title="空欄＝得意先ごとの最新の請求年月"></label><select id="rt-cl" title="締日">${options(STD_CLOSINGS.map(x => ({ code: String(x), name: closingLabel(x) })), cl ? String(cl) : '', { blank: 'すべての締日', label: x => x.name })}</select>
       <button class="primary" data-act="search">検索</button><label class="small"><input type="checkbox" id="rt-only" ${only ? 'checked' : ''}> 消込対象のみ</label>`,
      `<section class="card glass"><div class="card-head"><h2>消込対象 ${esc(target)}</h2><span class="muted small" style="flex-basis:100%">${ym ? (only ? '［消込］できる行（得意先の最新の請求）だけを表示します。対象年月の請求が無い得意先は、直近の請求の消込残高を前回残高として対象年月の行に表示します（当月請求金額は 0）。' : '対象年月の請求と、前月の消込残高（前残）の行を表示します。対象年月の請求が無い得意先は、直近の請求の行と、その消込残高を前回残高とした対象年月の行（当月請求金額は 0）を表示します。') : '請求年月が空欄のため、得意先ごとの最新の請求年月を表示'}${cl ? `・締日 ${esc(closingLabel(cl))}` : ''}</span></div>${ledgerTable(d, { clear: true })}</section>`);
  }
  const month = q.month || thisMonth(), all = await api('/api/receipts?' + qs({ month, customer: q.customer }));
  // 状態の絞込（すべて／計上済／取消済。2026-10-27 チェック「計上済のみ」から変更）
  const RSTATES = { POSTED: '計上済', REVERSED: '取消済' }, rst = RSTATES[q.rstate] ? q.rstate : q.posted === '1' ? 'POSTED' : '', list = rst ? all.filter(r => r.status === rst) : all;
  A.rev = d => confirmBox('入金の取消', `入金No ${d.no} を取消します。消込が解除され、逆仕訳を計上します。`, () => post('/api/receipts/reverse', { id: Number(d.id) }).then(() => { toast('取消しました'); render(); }), '取消する');
  return page('入金消込', '得意先ごとに、請求（得意先×請求年月）に対する入金を消し込みます。当座預金・現金・手形・振込手数料・協力会費・預り金充当・値引を処理します（receipt / receipt_component / receipt_allocation）。',
    `${monthInput('month', month)}${comboFilter('customer', 'customers', q.customer || '', '得意先（コード・名称）')}<select id="rec-state" title="状態">${options(Object.entries(RSTATES).map(([code, name]) => ({ code, name })), rst, { blank: 'すべて', label: x => x.name })}</select>${''/* ⇩CSV は機能一覧・決定事項台帳に根拠がないため出さない（2026-11-24 ユーザー指示） */}`,
    `<section class="card glass" data-sub="list">${table([{ label: '入金No', value: r => r.no }, { label: '入金日', value: r => r.date }, { label: '得意先', value: r => r.customerName }, { label: '振込', num: 1, value: r => yen(r.bank) }, { label: '銀行', value: r => nameOf('banks', r.bankCode) },
      { label: '現金', num: 1, value: r => yen(r.cash) }, { label: '手形', num: 1, value: r => yen(r.notes) }, { label: '手数料', num: 1, value: r => yen(r.fee) }, { label: '協力会費', num: 1, value: r => yen(r.coop) }, { label: '預り金', num: 1, value: r => yen(r.deposit) }, { label: '値引', num: 1, value: r => yen(r.discount) }, { label: '雑損失', num: 1, value: r => yen(r.loss) }, { label: '消込額', num: 1, value: r => yen(r.settlement) },
      { label: '消込先(請求No)', value: r => r.allocations.map(a => `${a.invoiceId}`).join(', ') }, { label: '状態', html: r => status(r.status) },
      { label: '', html: r => canWrite() && r.status === 'POSTED' ? `<button class="mini danger" data-act="rev" data-id="${r.id}" data-no="${esc(r.no)}">取消</button>` : '' }], list, { empty: 'この条件の入金はありません', rowClass: r => r.status === 'REVERSED' ? 'reversed' : '' })}</section><div data-sub="schedule">${receiptScheduleCard()}</div>`);
};
// 入金消込（提案書 スライド20「消込画面」の並び）：消込対象（得意先×請求年月）→ 仕訳明細入力（当座預金・振込手数料・協力金・預り金・雑損失・値引き・現金）→ 消込金額 → 登録
// 消込対象は最新の請求年月の1行に、請求残高（前月までの未入金）・当月請求金額・今回請求金額をまとめる。消込金額は請求No の古い順に自動配分（内訳で変更可）
const RC_ROWS = [['bank', '当座預金（振込）', '当座預金 1112・入金口座の内訳'], ['fee', '振込手数料', '先方差引・雑費 8330-101（B-02）'], ['coop', '協力金', '協力会費・災防協会費の差引・雑費 8330-107（B-03）'],
  ['deposit', '預り金', '預り金 4170 から充当（B-06）'], ['loss', '雑損失', '端数等・8850・対象外'], ['discount', '値引き', '8850（B-04）'], ['cash', '現金', '現金 1111']];
// 入金消込の入力（「入金消込」一覧の「消込」から得意先を決めて開く。得意先の選び直しはしない）
// receiptId＝修正する入金（月次確定前。元の入金を取り消して登録し直す。2026-10-27）
function receiptForm(customer, receiptId = 0) {
  const key = uuid(), cu = masters.customers.find(c => c.code === customer);
  const rcRow = ([k, l, h]) => `<tr><th>${esc(l)}</th><td><input name="${k}" class="num" value="0" style="width:150px"></td><td class="small muted">${esc(h)}${k === 'bank' ? `<br><select name="bankCode" aria-label="入金口座">${options(active('banks'), active('banks')[0]?.code)}</select>` : ''}${k === 'deposit' ? '<br><span id="rc-dep">預り金残高: -</span>' : ''}</td></tr>`;
  modal({ title: receiptId ? '入金消込の詳細' : '入金消込', wide: true, submit: receiptId ? '更新' : '登録', body: `${receiptId ? '<p class="small" id="rc-edit">読み込み中…</p>' : sampleButton}<div class="form-grid">
    ${field('得意先', `<input value="${esc(customer)} ${esc(cu?.name || '')}" readonly><input type="hidden" name="customer" value="${esc(customer)}">`)}
    ${/* 入金日は入力しない（10/27 内部会議 No.22：振込は月1回まとめて入る）。値は従来の初期値（直近の締日）、修正は元の入金の日付のまま */ ''}<input type="hidden" name="date" value="${lastClosing()}"></div>
    <h3 style="margin-top:14px">消込画面</h3><div id="rc-open" class="muted small">読み込み中…</div>
    <h3 style="margin-top:14px">仕訳明細入力</h3>
    <div class="table-wrap"><table class="rc-journal"><thead><tr><th>科目</th><th class="num">金額</th><th>補足</th></tr></thead><tbody>${RC_ROWS.map(rcRow).join('')}
      <tr class="muted"><th>手形</th><td><input name="notes" class="num" value="0" style="width:150px"></td><td class="small">受取手形 1120<label class="rc-inline">手形期日 <input type="date" name="noteDue"></label></td></tr></tbody>
      <tfoot><tr><th>消込金額</th><td class="num"><b id="rc-sum">0</b></td><td id="rc-diff" class="small"></td></tr></tfoot></table></div>
    <label class="field wide" style="margin-top:8px"><span>差額の扱い</span><span><input type="checkbox" name="overpayToDeposit"> 今回請求金額を超えた分（過入金）を預り金として受け入れる（貸方 預り金 4170）</span></label>
    <details id="rc-detail" hidden><summary>請求No 別の消込内訳</summary><div id="rc-alloc" class="small muted" style="margin-top:6px"></div></details>`,
    onOpen: f => {
      let ctx = { invoices: [], deposit: 0 }, manual = false;
      const total = () => RC_KEYS.reduce((n, [k]) => n + (Number(f[k].value) || 0), 0);
      const invs = () => ctx.invoices, latest = () => invs().length ? invs()[invs().length - 1].month : '';
      const auto = () => { let rest = total(); for (const x of $$('.rc-amt')) { const b = Number(x.dataset.balance), v = Math.min(b, Math.max(rest, 0)); x.value = v; rest -= v; } };
      const refresh = () => {
        if (!manual) auto();
        const t = total(), a = $$('.rc-amt').reduce((n, x) => n + (Number(x.value) || 0), 0), open = invs().reduce((n, r) => n + r.balance, 0);
        $('#rc-sum').textContent = yen(t);
        $('#rc-dep').innerHTML = `預り金残高: ${yen(ctx.deposit)} 円${Number(f.deposit.value) > ctx.deposit ? ' <span class="check-ng">残高超過</span>' : ''}`;
        $('#rc-diff').innerHTML = t === a ? `<span class="check-ok">消込金額 ${yen(a)} 円を配分済み</span>`
          : t > a && a >= open ? `<span class="${f.overpayToDeposit.checked ? 'check-ok' : 'check-ng'}">今回請求金額を ${yen(t - a)} 円超えています${f.overpayToDeposit.checked ? '（預り金で受入）' : '（「差額の扱い」を選ぶか金額を見直してください）'}</span>`
          : t > a ? `<span class="check-ng">未配分 ${yen(t - a)} 円（内訳を見直すか「古い順に自動配分に戻す」を押してください）</span>` : `<span class="check-ng">内訳の合計 ${yen(a)} 円が消込金額を超えています</span>`;
        const cell = $('#rc-cleared'), left = $('#rc-left'); if (cell) cell.textContent = yen(a); if (left) left.textContent = yen(open - a);
        $$('.rc-amt').forEach(x => { const l = $(`#rc-left-${x.dataset.id}`); if (l) l.textContent = yen(Number(x.dataset.balance) - (Number(x.value) || 0)); });
      };
      const load = async () => {
        manual = false;
        ctx = await api('/api/receipt-context?' + qs({ customer, exclude: receiptId || '' }));
        const m = latest(), prior = invs().filter(r => r.month !== m), cur = invs().filter(r => r.month === m), sum = (l, k) => l.reduce((n, r) => n + r[k], 0);
        const partly = sum(cur, 'paid');
        $('#rc-open').innerHTML = !invs().length ? '<span class="muted">残高のある請求はありません</span>'
          : `<div class="table-wrap"><table><thead><tr><th>得意先</th><th>請求年月</th><th class="num">請求残高</th><th class="num">当月請求金額</th><th class="num">今回請求金額</th><th class="num">消込金額</th><th class="num">消込残高</th></tr></thead>
            <tbody><tr><td>${esc(customer)} ${esc(cu?.name || '')}</td><td>${esc(m)}</td><td class="num">${yen(sum(prior, 'balance'))}</td><td class="num">${yen(sum(cur, 'balance'))}${partly ? `<br><span class="small muted">（一部入金済 ${yen(partly)}）</span>` : ''}</td>
            <td class="num"><b>${yen(sum(invs(), 'balance'))}</b></td><td class="num" id="rc-cleared">0</td><td class="num" id="rc-left">${yen(sum(invs(), 'balance'))}</td></tr></tbody></table></div>
            `;
        $('#rc-alloc').innerHTML = !invs().length ? '' : table([{ label: '請求年月', value: r => r.month }, { label: '締日', value: r => r.closing }, { label: '請求No', value: r => r.id }, { label: '状態', html: r => status(r.status) }, { label: '請求金額', num: 1, value: r => yen(r.total) }, { label: '入金済', num: 1, value: r => yen(r.paid) },
          { label: '請求残高', num: 1, value: r => yen(r.balance) }, { label: '消込金額', html: r => `<input class="num rc-amt" data-id="${r.id}" data-balance="${r.balance}" value="0" style="width:130px">` }, { label: '消込残高', num: 1, html: r => `<span id="rc-left-${r.id}">${yen(r.balance)}</span>` }], invs())
          + '<p><button type="button" class="mini" id="rc-auto">古い順に自動配分に戻す</button></p>';
        $$('.rc-amt').forEach(x => (x.oninput = () => { manual = true; refresh(); }));
        const b = $('#rc-auto'); if (b) b.onclick = () => { manual = false; refresh(); };
        refresh();
      };
      RC_KEYS.forEach(([k]) => (f[k].oninput = refresh)); f.overpayToDeposit.onchange = refresh;
      // 修正：元の入金の内容（入金日・仕訳明細・口座・消込内訳）を入れて開く
      const edit = async () => {
        const old = (await api('/api/receipts?' + qs({ customer }))).find(r => r.id === receiptId);
        if (!old) return ($('#rc-edit').textContent = '修正する入金が見つかりません');
        $('#rc-edit').innerHTML = `入金No <b>${esc(old.no)}</b>（${esc(String(old.date).slice(0, 10))}）を修正します。「更新」で元の入金を取り消し（逆仕訳）、この内容で登録し直します。`;
        f.date.value = String(old.date).slice(0, 10); for (const [k, kind] of RC_KEYS) f[k].value = old[k] || 0;
        if (old.bankCode) f.bankCode.value = old.bankCode; if (old.noteDue) f.noteDue.value = String(old.noteDue).slice(0, 10); f.overpayToDeposit.checked = old.overpay > 0;
        await load(); manual = true;
        $$('.rc-amt').forEach(x => (x.value = old.allocations.filter(a => a.invoiceId === Number(x.dataset.id)).reduce((n, a) => n + a.amount, 0)));
        RC_KEYS.forEach(([k]) => (f[k].oninput = () => { manual = false; refresh(); })); // 金額を直したら古い順に配分し直す
        refresh();
      };
      if (receiptId) edit().catch(e => toast(e.message, true)); else load();
      // サンプル入力：振込（手数料差引）で今回請求金額の全額を消し込む値を入れる（登録はしない）
      f.querySelector('[data-sample]')?.addEventListener('click', () => {
        if (!invs().length) return toast('この得意先には残高のある請求がありません', true);
        const due = invs().reduce((n, r) => n + r.balance, 0), fee = due > 10000 ? 660 : 0;
        for (const [k] of RC_KEYS) f[k].value = 0;
        f.fee.value = fee; f.bank.value = due - fee;
        refresh();
      });
    },
    onSubmit: async v => {
      const allocations = $$('.rc-amt').map(x => ({ invoiceId: Number(x.dataset.id), amount: Number(x.value) || 0 })).filter(a => a.amount > 0);
      const body = { ...v, overpayToDeposit: v.overpayToDeposit === 'on', allocations, idempotencyKey: key };
      if (receiptId) { const r = await post('/api/receipts/update', { ...body, id: receiptId }); toast(`入金を修正しました（新しい入金No ${r.no}。元の入金は取消・逆仕訳）`); return render(); }
      const r = await post('/api/receipts', body); toast(`入金 ${r.no} を登録しました（仕訳 B01）`); render();
    } });
}

// ----- 現行入金処理（AS400 HAW110 入金登録の流れ。2026-10-31 ユーザー指示。出典：山田様資料 システム移行.xlsx「入金処理」）-----
// ① 入金日・得意先 → ② 借方（科目・内訳・入金額）→ ③ 請求ごとの今回入金額 → 登録。登録は入金消込と同じ API（receipt・仕訳 B01）。
// 工種は 2026-11-04 打合せ No.8「使わないため入力なし」で入力欄を削除（サーバーの work_type は残し空で保存）
// 入力できるのは科目・内訳1・内訳2（手形は手形期日）・入金額・処税率・消費税額・摘要2（2026-10-31・11-01 現行画面に合わせて追加。摘要2の初期値は内訳の名称（手数料など）。処税率の初期値は createReceipt の仕訳と同じ、消費税額は入金額から自動計算）。部門・摘要は表示するだけ。
const LR_MAX_LINES = 8;
const LR_ACC = {
  1112: { name: '当座預金', kind: () => 'bank', tax: '9', dept: '' }, 1111: { name: '現金', kind: () => 'cash', tax: '9', dept: '' }, 1120: { name: '受取手形', kind: () => 'notes', tax: '9', dept: '' },
  8330: { name: '雑費', subs: [['101', '各種手数料', 'fee', ''],   // 各種手数料に摘要2 の初期値を付けない（2026-11-17 ユーザー指示）
    ['107', 'その他雑品', 'coop', '協力費']], tax: '141', dept: '063' }, 4170: { name: '預り金', kind: () => 'deposit', tax: '9', dept: '' },
  8850: { name: '値引・雑損失', subs: [['D', '値引き', 'discount', '値引き'], ['L', '雑損失', 'loss', '雑損失']], dept: '063' },
};
const lrBlank = () => ({ acc: '', sub: '', amount: '', due: '', tax: '', sub2: '', work: '', taxAmt: '', memo1: '', memo2: '', tcode: '' });
// 借方の明細は最初 3 行（足りなければ［＋ 行追加］）。入金日の初期値は今日（いずれも 2026-11-01）
// open＝入力画面を表示中（false は一覧）。editId・editNo＝［修正］する入金、editPays＝元の入金の今回入金額（3 画面目を最初に開いたときに入れる）（2026-11-09）
// 1 行目の科目の初期値は当座預金（D-071。2026-11-12 結合テスト IT-04）
// 入金日の初期値は当月 20 日（変更可。2026-11-17 ユーザー指示）。メニューから開くと入力画面（open: true）、［一覧］で入金の一覧
const lr20 = () => `${today().slice(0, 7)}-20`;
const lrNew = () => ({ step: 1, date: lr20(), customer: '', lines: [{ ...lrBlank(), acc: '1112', sub: '041' /* 口座の初期値は 041 名古屋銀行 刈谷支店（2026-11-20 ユーザー指示） */ }, lrBlank(), lrBlank()],   /* 初期表示は 3 行（2026-11-18 ユーザー指示で 2 行→3 行。足りなければ［＋ 行追加］） */ billTo: '', billInput: '', invoices: [], deposit: 0, from: '', to: '', key: uuid(), open: true, editId: 0, editNo: '', editPays: null });
let lr = lrNew();
const lrNum = v => { const n = Number(String(v ?? '').replace(/,/g, '').trim()); return Number.isFinite(n) ? n : NaN; };
const lrSub = l => LR_ACC[l.acc]?.subs?.find(s => s[0] === l.sub);
const lrKind = l => (LR_ACC[l.acc]?.subs ? lrSub(l)?.[2] : LR_ACC[l.acc]?.kind?.());
const lrTaxCode = l => (l.acc === '8850' ? (l.sub === 'D' ? '141' : l.sub === 'L' ? '9' : '') : LR_ACC[l.acc]?.tax || '');
// 処税率：入力が無ければ既定値（'9' は対象外 090）。入金額は税込なので、税額は内税・外税とも入金額から割り戻す（外税は登録時に仮払消費税 1465 へ分ける）
const lrTaxDef = l => { const c = lrTaxCode(l); return c === '9' ? '090' : c; };
const lrTaxEff = l => l.tax || lrTaxDef(l);
const lrTaxAuto = l => { const s = String(lrTaxEff(l)).padStart(3, ' ').replace(/ /g, '0'), rate = { 1: 10, 2: 3, 3: 6, 4: 2.8, 5: 5, 8: 8 }[s[2]] || 0, r = Math.round(rate * 10), a = lrNum(l.amount) || 0;
  return s.length === 3 && r && [1, 4, 5, 6].includes(Number(s[1])) && s !== '041' && !(s[0] === '0' && [4, 5, 6].includes(Number(s[1]))) /* 空白は 0、041・仕入の 1 桁目空白は非課税（server/taxcode.mjs と同じ。2026-11-24 打合せ No.16） */ ? Math.floor(a * r / (1000 + r)) : 0; };
// 消費税額：入力があればその額、なければ自動計算（課税の処税率のときだけ）。入金額は税込なので外税でも 入金額×税率/(1+税率)（2026-11-01 決定）
// 資金の科目（当座預金・現金・受取手形・預り金）は課税の処税率を使えない（2026-11-23 ユーザー指示。サーバも同じ）
const LR_FUND = new Set(['bank', 'cash', 'notes', 'deposit']), lrCodeTaxable = l => lrTaxAuto({ ...l, amount: 1000 }) > 0, lrFundNg = l => LR_FUND.has(lrKind(l)) && lrCodeTaxable(l);
const LR_FUND_MSG = l => `${l.acc} ${LR_ACC[l.acc]?.name || ''} は資金の科目のため、課税の処税率（${l.tax}）は使えません。空欄（対象外）か 090 などにしてください`;
const lrTaxable = l => !LR_FUND.has(lrKind(l)) && lrCodeTaxable(l);
const lrTax = l => (!lrTaxable(l) ? 0 : l.taxAmt !== '' ? lrNum(l.taxAmt) || 0 : lrTaxAuto(l));
const lrUsed = () => lr.lines.filter(l => l.acc);
const lrSum = () => lrUsed().reduce((n, l) => n + (lrNum(l.amount) || 0), 0);
const lrNameOf = code => masters.customers.find(c => c.code === code)?.name || '';
const lrName = () => lrNameOf(lr.customer);
// ボタンは名称だけ表示（F キーの表示は 2026-11-02 に外した。キー操作は残す）。画面名は「入金処理」（2026-11-02。旧「現行入金処理」）
const lrKeys = keys => `<div class="lr-keys">${keys.map(([act, label, primary]) => `<button type="button" class="${primary ? 'primary' : ''}" data-act="${act}">${esc(label)}</button>`).join('')}</div>`;
function lrStep1() {
  // 入金日・得意先（コード＋名称）は1行に並べる。「実行」で次画面（借方）の内容をこの下に出す。最初の画面にはファンクションキーのボタンを置かない（2026-10-31）
  // 「実行」の後は現行 HAW110 と同じく入金日・得意先は表示だけ（直すときは F12 前画面）
  // 3画面目は 請求日（絞込）を入金日・得意先の行の後ろに置く（2026-11-01）
  // 入金予定照会（3 画面目）はポップアップ（2026-11-17）。この画面は借方の明細のまま
  // 2026-11-17 ユーザー指示：［実行］の後も入金日・得意先は入力できるまま、借方の明細はこの下に出す（表示だけの行にしない）
  return `<div class="inline-fields lr-step1">${field('入金日', `<input type="date" id="lr-date" value="${esc(lr.date)}">`, { req: 1 })}${field('得意先', `<input id="lr-cust" list="dl-pcust" autocomplete="off" value="${esc(lr.customer)}" placeholder="得意先コード" style="width:140px" ${lr.editId ? 'readonly title="修正では得意先は変えられません"' : ''}>${custHints()}<b id="lr-cname" class="lr-cname">${esc(lrName())}</b>`, { req: 1 })}<button type="button" data-act="lrSearch">実行</button><button type="button" data-act="lrEnd">一覧</button></div>
    <div id="lr-detail">${lr.step > 1 ? lrStep2() : ''}</div>`;
}
// 得意先はコードのほか「コード＋名称」・名称の一部（1件に決まるとき）でも受け付ける
const lrResolve = t => { t = String(t || '').trim(); if (!t) return ''; const cs = masters.customers;
  const hit = cs.find(c => c.code === t) || cs.filter(c => t.startsWith(c.code)).sort((a, b) => b.code.length - a.code.length)[0]; if (hit) return hit.code;
  const part = cs.filter(c => c.name.includes(t)); return part.length === 1 ? part[0].code : ''; };
function lrLine(l, i) {
  const a = LR_ACC[l.acc], kind = lrKind(l);
  const sub = l.acc === '1112' ? `<select data-lr="sub" data-i="${i}" aria-label="内訳1">${options(active('banks'), l.sub, { blank: '口座を選択' })}</select>`
    : a?.subs ? `<select data-lr="sub" data-i="${i}" aria-label="内訳1"><option value="">選択</option>${a.subs.map(s => `<option value="${s[0]}" ${s[0] === l.sub ? 'selected' : ''}>${esc(s[0].length > 1 ? s[0] + ' ' + s[1] : s[1])}</option>`).join('')}</select>` : '';
  return `<tbody class="lr-line"><tr><td class="line-no" rowspan="3">${String(i + 1).padStart(3, '0')}</td><td class="lr-dept" title="部門は科目から自動で入ります（表示のみ）">${esc(a?.dept || '')}</td>
      <td><select data-lr="acc" data-i="${i}" aria-label="科目"><option value=""></option>${Object.entries(LR_ACC).map(([k, x]) => `<option value="${k}" ${k === l.acc ? 'selected' : ''}>${k} ${esc(x.name)}</option>`).join('')}</select></td>
      <td>${sub}</td><td>${kind === 'notes' ? `<input type="date" data-lr="due" data-i="${i}" value="${esc(l.due)}" title="手形期日" aria-label="手形期日">` : `<input data-lr="sub2" data-i="${i}" value="${esc(l.sub2)}" maxlength="20" aria-label="内訳2" ${l.acc ? '' : 'disabled'}>`}</td>
      <td><input class="num" data-lr="amount" data-i="${i}" value="${esc(l.amount)}" inputmode="numeric" aria-label="入金額" ${l.acc ? '' : 'disabled'}></td><td>${l.acc ? tax3(l.tax, `data-lrtax="${i}"`) /* 1 桁ずつの入力欄 3 つ（2026-11-23 ユーザー指示。初期値なし。空欄は科目の既定の処税率で計算・登録） */ : ''}</td><td><input class="num" data-lr="taxamt" data-i="${i}" value="${l.acc && lrTaxable(l) ? esc(l.taxAmt !== '' ? l.taxAmt : String(lrTax(l))) : ''}" inputmode="numeric" aria-label="消費税額" ${l.acc && lrTaxable(l) ? '' : 'disabled'}></td></tr>
    <tr><th>摘要1</th><td colspan="6">${l.acc ? `<input data-lr="memo1" data-i="${i}" value="${esc(l.memo1 || lrName())}" maxlength="100" aria-label="摘要1" style="width:100%">` : ''}</td></tr>
    <tr><th>摘要2</th><td colspan="6">${l.acc ? `<div style="display:flex;gap:6px"><select data-lr="tcode" data-i="${i}" aria-label="摘要コード" style="width:220px;flex:none" title="摘要マスタから選ぶと摘要2に名称が入ります"><option value="">${active('tekiyo').length ? '摘要コードを選択' : '摘要コード未登録（マスタ管理）'}</option>${active('tekiyo').map(x => `<option value="${esc(x.code)}" ${x.code === l.tcode ? 'selected' : ''}>${esc(x.code)} ${esc(x.name)}</option>`).join('')}</select><input data-lr="memo2" data-i="${i}" value="${esc(l.memo2 || lrSub(l)?.[3] || '')}" data-auto="${esc(l.memo2Auto ?? (l.memo2 ? '' : lrSub(l)?.[3] || ''))}" maxlength="100" placeholder="${kind === 'notes' ? '空欄なら「手形 期日…」' : ''}" aria-label="摘要2" style="width:100%"></div>` : ''}</td></tr></tbody>`;
}
const lrTotals = () => { const used = lrUsed(), fund = used.filter(l => ['bank', 'cash'].includes(lrKind(l))).reduce((n, l) => n + (lrNum(l.amount) || 0), 0), tax = used.reduce((n, l) => n + lrTax(l), 0); return `<div class="lr-totals"><span>借方合計 <b>${yen(lrSum())}</b></span><span>仮払消費税 <b>${yen(tax)}</b></span><span>資金残高 <b>${yen(fund)}</b></span></div>`; };
function lrStep2() {
  return `<div class="table-wrap lr-detail"><table class="lr-grid"><thead><tr><th>行</th><th>部門</th><th>科目</th><th>内訳1</th><th>内訳2</th><th class="num">入金額</th><th>処税率</th><th class="num">消費税額</th></tr></thead>${lr.lines.map(lrLine).join('')}</table></div>
    <p>${lr.lines.length < LR_MAX_LINES ? '<button type="button" class="mini" data-act="lrAddLine">＋ 行追加</button>' : ''}</p><div id="lr-totals">${lrTotals()}</div>
    ${lrKeys([['lrNext', '入金予定照会', 1]])}`;   // 登録は入金予定照会の画面だけ（借方の画面の［登録］は 2026-11-17 お客様の要望で削除）
}
// 今回入金額は自動で入り、手で直せる（2026-11-18 ユーザー指示。10-31〜は表示のみだった）。自動は 入金額を表示中の請求へ請求No の古い順に配分する（入金消込の自動配分と同じ）
const lrShown = () => lr.invoices.filter(r => (!lr.from || r.closing >= lr.from) && (!lr.to || r.closing <= lr.to)).sort((a, b) => a.id - b.id);
// 預り金（過入金）の相殺・受入（2026-11-08 ユーザー指示）。預り金残高は入金予定額の欄にマイナスで表示し、次回の請求入金で相殺する（預り金充当 4170）。
// 第一画面で科目 4170 預り金を入力したときは、その金額で充当する（自動の相殺はしない）
const lrDepLine = () => lrUsed().some(l => lrKind(l) === 'deposit');
const lrDepAuto = () => (lrDepLine() ? 0 : Math.min(lr.deposit || 0, Math.max(0, lrShown().reduce((n, r) => n + r.balance, 0) - lrSum())));
const lrAlloc = () => { let rest = lrSum() + lrDepAuto(); return lrShown().map(r => { const n = Math.min(rest, r.balance); rest -= n; return { r, n }; }); };
// 今回入金額の行（2026-11-05 ユーザー指示：行追加。11/04 打合せ No.10「複数の請求日の分が 1 回で入金される。多くても 3〜4 行」）
// lr.pays が null のあいだは古い請求から自動で割り当て（従来どおり）。［＋ 行追加］か金額・請求を変えると手入力の行（lr.pays）に切り替わる
const lrPays = () => (lr.pays ? lr.pays.map(p => ({ r: lr.invoices.find(x => String(x.id) === String(p.id)), n: lrNum(p.amount) || 0, p })) : lrAlloc());
const lrManual = () => { if (!lr.pays) lr.pays = lrAlloc().filter(x => x.n > 0).map(x => ({ id: String(x.r.id), amount: String(x.n) })); };
const lrPayTotal = () => lrPays().reduce((a, x) => a + (Number.isFinite(x.n) ? x.n : 0), 0);
// 相殺する預り金＝今回入金額の合計のうち入金額で足りない分（預り金残高まで）
const lrDepUse = () => (lrDepLine() ? 0 : Math.min(lr.deposit || 0, Math.max(0, lrPayTotal() - lrSum())));
// 過入金＝入金予定額をすべて入金しても余る入金額。預り金（貸方 4170）で受け入れる。請求日の範囲外に残高のある請求があるときは受け入れない
const lrFull = () => lr.invoices.length > 0 && lr.invoices.every(r => lrPays().some(x => x.r && x.r.id === r.id && x.n === r.balance));
const lrOver = () => { const d = lrSum() + lrDepUse() - lrPayTotal(); return d > 0 && lrFull() ? d : 0; };
const lrPayFoot = () => `<tr><th colspan="5">合計</th><th class="num"><b>${yen(lrPayTotal() - lrDepUse())}</b></th></tr>`   /* 金額も th にして「合計」と同じ罫線・背景（2026-11-18） */
  + (lrOver() ? `<tr class="lr-deprow"><th colspan="4">過入金（預り金 4170 で受入）</th><td class="num neg"><b>${yen(-lrOver())}</b></td><td></td></tr>` : '');   // 過入金は入金予定額の欄にマイナス（D-077。2026-11-12 結合テスト IT-06）
const lrDepRow = who => (lr.deposit > 0 ? `<tr class="lr-deprow"><td>${who}</td><td></td><td>預り金</td><td></td><td class="num neg">${yen(-lr.deposit)}</td><td class="num neg" id="lr-depuse">${lrDepUse() ? yen(-lrDepUse()) : ''}</td></tr>` : '');
const lrFootPaint = () => { const f = $('#lr-foot'); if (f) f.innerHTML = lrPayFoot(); const d = $('#lr-depuse'); if (d) d.textContent = lrDepUse() ? yen(-lrDepUse()) : ''; };
const lrRows = () => {
  const shown = lrAlloc();
  if (!lr.billTo) return '<tr><td colspan="6" class="muted">請求先を選択してください</td></tr>';
  if (!shown.length) return `<tr><td colspan="6" class="muted">${lr.invoices.length ? 'この請求日の請求はありません' : 'この入金日までに締めた、残高のある請求がありません'}</td></tr>`;
  const who = `${esc(lr.billTo)} ${esc(lrNameOf(lr.billTo))}`, u1 = isUser01();   // user01 は請求No・今回入金額を表示だけ（2026-11-18 ユーザー指示）
  if (lr.pays) return lrDepRow(who) + lr.pays.map((p, i) => { const r = lr.invoices.find(x => String(x.id) === String(p.id)), used = new Set(lr.pays.filter((_, k) => k !== i).map(x => String(x.id)));
    return `<tr><td>${who}</td><td>${esc(r?.closing || '')}</td><td>${u1 ? `<span class="lr-ro">${r ? `${esc(r.closing)}（No.${r.id}）` : '&nbsp;'}</span>` : `<select data-lp="id" data-i="${i}" aria-label="請求No"><option value="">請求を選択</option>${lrShown().filter(x => !used.has(String(x.id))).map(x => `<option value="${x.id}" ${String(x.id) === String(p.id) ? 'selected' : ''}>${esc(x.closing)}（No.${x.id}）</option>`).join('')}</select>`}</td><td>${esc(r?.due || '')}</td><td class="num">${r ? yen(r.balance) : ''}</td>`
      + `<td class="num"><input class="num" data-lp="amount" data-i="${i}" value="${esc(p.amount)}" inputmode="numeric" aria-label="今回入金額" style="width:120px">${u1 ? '' : ` <button type="button" class="mini" data-act="lrDelPay" data-i="${i}" title="この行を削除">✕</button>`}</td></tr>`; }).join('');   // 今回入金額は user01 も手で直せる（2026-11-18）
  return lrDepRow(who) + shown.map(({ r, n }) => `<tr><td>${who}</td><td>${esc(r.closing)}</td><td>${r.id}</td><td>${esc(r.due || '')}</td><td class="num">${yen(r.balance)}</td><td class="num"><input class="num" data-lp="auto" data-id="${r.id}" value="${n || ''}" inputmode="numeric" aria-label="今回入金額" style="width:120px"></td></tr>`).join('');   // 今回入金額は自動で入るが手で直せる（直すと手入力の行に切り替わる。2026-11-18 ユーザー指示）
};
const lrDepNote = () => (lrUsed().some(l => lrKind(l) === 'deposit') && lr.billTo ? `請求先の預り金残高 ${yen(lr.deposit)} 円` : '');
// 請求日の範囲（任意の絞込）。初期値は 自＝空欄・至＝入金日（2026-11-07 変更：至が今日だと未来日付の入金で当月の請求が隠れる。至を手で変えるまで入金日に追随）
// user01 は請求日・請求先・請求No・今回入金額を入力欄にせず表示だけ（2026-11-18 ユーザー指示）
// 請求日の範囲は user01 も入力できる（2026-11-18 ユーザー指示。11-18 午前の「表示のみ」から戻す）
const lrRange = () => `<div class="filters lr-range"><label class="field">請求日<input type="date" id="lr-from" value="${esc(lr.from)}"></label><span>〜</span><label class="field">　<input type="date" id="lr-to" value="${esc(lr.to)}" aria-label="請求日（至）"></label></div>`;
// 入金予定照会：user01 は［＋ 行追加］と行の［✕］を出さない（2026-11-17 ユーザー指示）
const lrAddPayBtn = () => (canWrite() && !isUser01() && lr.billTo && lrShown().length > (lr.pays ? lr.pays.length : 0) ? '<button type="button" class="mini" data-act="lrAddPay">＋ 行追加</button>' : '');
function lrStep3() {
  return `<div class="lr-detail"><div class="lr-amount">入金額 <b>${yen(lrSum())}</b></div>
    <div class="inline-fields lr-bill">${field('請求先', `${isUser01() ? `<div class="lr-ro" style="min-width:140px">${esc(lr.billInput) || '&nbsp;'}</div>` : `<input id="lr-bill" list="dl-pcust" autocomplete="off" value="${esc(lr.billInput)}" placeholder="請求先コード" style="width:140px" ${lr.editId ? 'readonly title="修正では請求先は変えられません"' : ''}>`}<small id="lr-bname" class="muted">${esc(lrNameOf(lr.billInput))}</small><small id="lr-dep" class="muted">${esc(lrDepNote())}</small>`, { req: 1 })}</div>
    <div class="table-wrap"><table class="lr-pay"><thead><tr><th>請求先</th><th>請求日</th><th>請求No</th><th>予定日</th><th class="num">入金予定額</th><th class="num">今回入金額</th></tr></thead>
      <tbody id="lr-rows">${lrRows()}</tbody>
      <tfoot id="lr-foot">${lrPayFoot()}</tfoot></table></div>
    <p id="lr-addpay">${lrAddPayBtn()}</p>
    ${canWrite() ? '' : '<p class="check-ng small">この利用者は登録できません</p>'}</div>`;   /* ［登録］［更新］はフッター（閉じるの前）。lrOpenPop */
}
const lrEditNote = () => (lr.editId ? `<p class="small lr-editnote">入金No <b>${esc(lr.editNo)}</b> を修正します。［更新］で元の入金を取り消し（逆仕訳）、この内容で登録し直します（入金No は新しい番号になります）。</p>` : '');
const lrBodyHtml = () => lrEditNote() + lrStep1() + tekiyoList();
const lrPopHtml = () => lrRange() + lrStep3();
const lrDraw = () => { const b = $('#lr-body'); if (!b) return; b.innerHTML = lrBodyHtml(); const p = $('#lr-pop'); if (p && lr.step === 3) p.innerHTML = lrPopHtml(); };
// 入金予定照会のポップアップ。閉じると借方の画面に戻る（Enter で閉じないようにフォームの送信は止める）
// ［取消］（修正のときだけ）・［更新］／［登録］は［閉じる］の前（2026-11-17 ユーザー指示）
const lrOpenPop = () => modal({ title: '入金予定照会', wide: true, body: `<div id="lr-pop">${lrPopHtml()}</div>`, onOpen: () => {
  $('#modal-form').onsubmit = e => e.preventDefault();
  if (canWrite()) footFirst(`${lr.editId ? '<button type="button" class="danger" data-act="lrDel">取消</button>' : ''}<button type="button" class="primary" data-act="lrNext">${lr.editId ? '更新' : '登録'}</button>`);
  $('#dialog').addEventListener('close', () => { if (lr.step === 3) { lr.step = 2; lrDraw(); } }, { once: true });
} });
function lrCheckLines() {
  const used = lrUsed(); if (!used.length) throw Error('科目と入金額を入力してください');
  const kinds = new Set();
  for (const l of used) {
    const n = lrNum(l.amount), name = LR_ACC[l.acc].name;
    if (!Number.isInteger(n) || n <= 0) throw Error(`${name}の入金額を正しく入力してください`);
    if (LR_ACC[l.acc].subs && !lrSub(l)) throw Error(`${name}の内訳を選択してください`);
    if (l.acc === '1112' && !l.sub) throw Error('当座預金の口座を選択してください');
    if (lrKind(l) === 'notes' && !l.due) throw Error('手形期日を入力してください');
    if (lrTaxable(l) && l.taxAmt !== '') { const t = lrNum(l.taxAmt); if (!Number.isInteger(t) || t < 0 || t > n) throw Error(`${name}の消費税額は 0〜入金額の整数で入力してください`); }
    if (kinds.has(lrKind(l))) throw Error(`${lrSub(l)?.[1] || name}は 1 行にまとめて入力してください`);
    kinds.add(lrKind(l));
  }
}
async function lrRegister() {
  lrCheckLines();
  if (!lr.billTo) throw Error('請求先を選択してください');
  if (lr.pays) lr.pays.forEach((p, i) => { const x = lrPays()[i]; if (!p.id && !String(p.amount).trim()) return; if (!x.r) throw Error(`${i + 1}行目の請求を選択してください`); if (!Number.isInteger(x.n) || x.n <= 0) throw Error(`${i + 1}行目の今回入金額を正しく入力してください`); if (x.n > x.r.balance) throw Error(`請求No ${x.r.id} の今回入金額が入金予定額（${yen(x.r.balance)}円）を超えています`); });
  const pays = lrPays().filter(x => x.r && x.n > 0);
  if (!pays.length) throw Error('入金できる請求がありません');
  const total = pays.reduce((a, x) => a + x.n, 0), sum = lrSum(), dep = lrDepUse(), over = lrOver();
  if (over && lrDepLine()) throw Error('預り金充当と過入金の預り金受入は同時に処理できません');
  if (total - dep !== sum && !over) {
    const hidden = sum > total && lr.invoices.some(r => !lrShown().includes(r));
    throw Error(hidden ? `入金額（${yen(sum)}円）が入金予定額の合計（${yen(total)}円）を超えています。請求日の範囲外に残高のある請求があるため、過入金として受け入れできません（請求日の範囲を広げてください）`
      : lr.pays ? `今回入金額の合計（${yen(total - dep)}円）が入金額（${yen(sum)}円）と一致しません${sum > total ? '（過入金を預り金で受け入れるのは、すべての請求を入金予定額どおり入金したときです）' : ''}` : `入金額（${yen(sum)}円）と入金予定額の合計（${yen(total)}円）が一致しません`);
  }
  const ng = lrUsed().find(lrFundNg); if (ng) throw Error(LR_FUND_MSG(ng));
  const body = { idempotencyKey: lr.key, date: lr.date, customer: lr.billTo, allocations: pays.map(x => ({ invoiceId: x.r.id, amount: x.n })), ...(dep ? { deposit: dep } : {}), ...(over ? { overpayToDeposit: true } : {}) };
  const PART = { bank: 'BANK', cash: 'CASH', notes: 'NOTE', fee: 'FEE', coop: 'COOP', deposit: 'DEPOSIT', discount: 'DISCOUNT', loss: 'LOSS' };
  for (const l of lrUsed()) { const k = lrKind(l); body[k] = lrNum(l.amount); if (k === 'bank') body.bankCode = l.sub; if (k === 'notes') body.noteDue = l.due; if (l.tax && l.tax !== lrTaxDef(l)) (body.tax ||= {})[PART[k]] = l.tax;
    (body.detail ||= {})[PART[k]] = { sub2: k === 'notes' ? '' : l.sub2, work: l.work, memo1: l.memo1 && l.memo1 !== lrName() ? l.memo1 : '', memo2: l.memo2 && l.memo2 !== lrSub(l)?.[3] ? l.memo2 : '', ...(lrTaxable(l) ? { taxAmt: lrTax(l) } : {}) }; }
  // 登録・更新の後は一覧に戻る（2026-11-09）。修正は元の入金を取り消して登録し直す（入金消込の［修正］と同じ API）
  const edit = lr.editId, r = await post(edit ? '/api/receipts/update' : '/api/receipts', edit ? { ...body, id: edit } : body);
  toast(`入金 ${r.no} を${edit ? `登録し直しました（元の入金No ${lr.editNo} は取消・逆仕訳。` : '登録しました（'}請求先 ${lr.billTo}・仕訳 B01${dep ? `・預り金相殺 ${yen(dep)}円` : ''}${over ? `・預り金受入 ${yen(over)}円` : ''}）`); lr = lrNew(); $('#dialog').close(); render();   // 登録の後は新しい入力画面
}
// 請求先の残高のある請求を読む（入金日以前の締めだけ。入金日より後の締めの請求は登録できない）
let lrLoadSeq = 0;
async function lrLoadBill(code) {
  const seq = ++lrLoadSeq, ctx = await api('/api/receipt-context?' + qs({ customer: code, exclude: lr.editId || '' }));   // 修正は元の入金を除いた残高
  if (seq !== lrLoadSeq) return false;
  lr.billTo = code; lr.invoices = ctx.invoices.filter(r => r.closing <= lr.date); lr.deposit = ctx.deposit;
  // 入金予定照会の請求日（自）・（至）は空欄（年-月-日）で開く。空欄なら絞り込まない（2026-11-17 ユーザー指示）
  return true;
}
const lrPaintRows = () => { const b = $('#lr-rows'); if (!b) return; b.innerHTML = lrRows(); $('#lr-foot').innerHTML = lrPayFoot(); $('#lr-dep').textContent = lrDepNote(); const ap = $('#lr-addpay'); if (ap) ap.innerHTML = lrAddPayBtn(); };
async function lrNext() {
  if (lr.step === 1) {
    if (!lr.date) throw Error('入金日を入力してください');
    const code = lrResolve(lr.customer); if (!code) throw Error('得意先コードを正しく入力してください');
    if (code !== lr.customer) { lr.customer = code; lr.billInput = ''; lr.billTo = ''; lr.invoices = []; }
    lr.step = 2; lrDraw(); return $('#lr-detail [data-lr=acc]')?.focus();
  }
  if (lr.step === 2) {
    // 入金予定照会は借方の入力が途中でも開く（確認の画面は出さない。借方の確認は［登録］のとき。2026-11-17 ユーザー指示）
    // 請求先の初期値は得意先。前画面から戻ったときは選んだ請求先のまま
    if (!lr.billInput) lr.billInput = lr.customer;
    if (lr.billTo || masters.customers.some(c => c.code === lr.billInput)) await lrLoadBill(lr.billTo || lr.billInput);
    lr.key = uuid(); lr.step = 3; lr.pays = lr.editPays; lr.editPays = null; lrDraw(); return lrOpenPop();   // 入金額が変わることがあるので行は自動割り当てに戻す（修正の最初だけ元の入金の今回入金額）
  }
  await lrRegister();
}
const lrBack = () => { if (lr.step > 1) { lr.step -= 1; lrDraw(); } };
const lrEnd = () => { lr = { ...lrNew(), open: false }; render({ fresh: true }); };   // ［一覧］＝入金の一覧（2026-11-17 ［終了］から変更）
const lrFind = () => { const i = $('#lr-cust'); if (!i) return; i.focus(); try { i.showPicker(); } catch {} };
const lrRun = fn => Promise.resolve().then(fn).catch(e => toast(e.message, true));
// 編集中の確認（2026-11-17 ユーザー指示）：［実行］の後に明細・今回入金額を入力し、登録しないまま画面の外のボタン・メニュー（［一覧］も）を押したら確認する。
// 画面の中の操作（［実行］・［入金予定照会］・［登録］・行追加など）とダイアログの中は対象外。［移動する］で入力を捨てて、押した操作を続ける
const lrDirty = () => !!(lr.open && lr.step >= 2 && lr.dirty && $('#lr-body'));
// 明細を捨てる（入金日・得意先と、修正なら元の入金はそのまま）
const lrDiscard = (o = {}) => { const date = o.date ?? lr.date; lr = { ...lrNew(), editId: lr.editId, editNo: lr.editNo, editPays: lr.editPays, date, customer: lr.customer, billInput: lr.editId ? lr.customer : '', ...o }; };
const lrLeave = go => confirmBox('編集中の入金があります', '登録していない入金の入力があります。登録せずに移動すると、入力した内容は消えます。移動しますか？', () => { lr = { ...lrNew(), open: false }; setTimeout(go, 0); }, '移動する');
window.addEventListener('click', e => {
  if (!lrDirty()) return;
  const el = e.target.closest?.('a[href], button, [data-act]'); if (!el || el.closest('#dialog, #alert-dialog, #toast, .flatpickr-calendar, #menu-toggle')) return; // 確認メッセージ（#alert-dialog）の［確認］・×も対象外（2026-11-17 押しても閉じられなかった）
  // ［実行］も確認する（2026-11-17 ユーザー指示）。［実行する］で明細を捨て、入金日・得意先はそのままで実行し直す
  const rerun = el.dataset.act === 'lrSearch';
  if (el.closest('#lr-body') && el.dataset.act !== 'lrEnd' && !rerun) return;
  e.preventDefault(); e.stopImmediatePropagation();
  if (rerun) return confirmBox('編集中の入金があります', '登録していない入金の入力があります。［実行］すると、入力した明細は消えます。実行しますか？', () => { lrDiscard(); setTimeout(() => el.click(), 0); }, '実行する');
  lrLeave(() => el.click());
}, true);
// ［修正］：元の入金（借方の明細・口座・手形期日・処税率・消費税額・摘要2、今回入金額）を入れて入力画面を開く
const LR_KIND_LINE = { BANK: ['bank', '1112'], CASH: ['cash', '1111'], NOTE: ['notes', '1120'], FEE: ['fee', '8330', '101'], COOP: ['coop', '8330', '107'], DEPOSIT: ['deposit', '4170'], DISCOUNT: ['discount', '8850', 'D'], LOSS: ['loss', '8850', 'L'] };
function lrFromReceipt(r) {
  const lines = Object.entries(LR_KIND_LINE).filter(([, [k]]) => r[k] > 0).map(([K, [k, acc, sub]]) => {
    const d = r.detail?.[K] || {}, l = { ...lrBlank(), acc, sub: K === 'BANK' ? r.bankCode || '' : sub || '', amount: String(r[k]), due: K === 'NOTE' ? String(r.noteDue || '').slice(0, 10) : '', sub2: d.sub2 || '', memo1: d.memo1 || '', memo2: d.memo2 || '' };
    if (d.tax) l.tax = d.tax === '9' ? '090' : d.tax;   // 登録済みの処税率は 3 つの入力欄に出す（2026-11-23）
    if (d.taxAmt !== null && d.taxAmt !== undefined && lrTaxable(l) && d.taxAmt !== lrTaxAuto(l)) l.taxAmt = String(d.taxAmt);
    return l; });
  while (lines.length < 3) lines.push(lrBlank());   // 修正も 3 行まで空行で埋める（2026-11-18）
  const date = String(r.date).slice(0, 10);
  return { ...lrNew(), open: true, editId: r.id, editNo: r.no, date, customer: r.customer, billInput: r.customer, lines, editPays: r.allocations.map(a => ({ id: String(a.invoiceId), amount: String(a.amount) })) };
}
// 入金処理：最初は入金の一覧（他の画面と同じ）。［＋ 新規登録］・［修正］で入力画面（入金日・得意先 → 借方 → 今回入金額）を開く（2026-11-09 ユーザー指示）
async function legacyReceiptView(q = {}) {
  const A = actions;
  A.lrNext = () => lrRun(lrNext); A.lrDel = () => lr.editId && confirmBox('入金の取消', `入金No ${lr.editNo} を取消します。消込が解除され、逆仕訳を計上します。`, async () => { await post('/api/receipts/reverse', { id: Number(lr.editId) }); toast('取消しました'); lrEnd(); }, '取消する'); A.lrSearch = () => lrRun(() => { lr.step = 1; return lrNext(); }); A.lrBack = lrBack; A.lrEnd = lrEnd; A.lrFind = lrFind;
  A.lrAddPay = () => { lrManual(); if (lr.pays.length >= lrShown().length) { lrPaintRows(); return toast('ほかに入金できる請求（入金日までに締めた残高のある請求）がありません', true); } lr.pays.push({ id: '', amount: '' }); lrPaintRows(); };
  A.lrDelPay = d => { lrManual(); lr.pays.splice(Number(d.i), 1); lrPaintRows(); };
  A.lrAddLine = () => { if (lr.lines.length < LR_MAX_LINES) { lr.lines.push(lrBlank()); lrDraw(); } };
  A.lrNew = () => { lr = { ...lrNew(), open: true }; render(); };
  A.lrEdit = d => lrRun(async () => { lr = lrFromReceipt(await api('/api/receipt-detail?' + qs({ id: d.id }))); await render(); await lrNext(); });   // ［修正］から入ったら［実行］を押さなくても入力内容を表示（2026-11-17 ユーザー指示）
  if (lr.open) return page('入金処理', '', '', `<section class="card glass lr" id="lr-body">${lrBodyHtml()}</section>`);
  const month = q.month || thisMonth(), all = await api('/api/receipts?' + qs({ month, customer: q.customer }));
  const RSTATES = { POSTED: '計上済', REVERSED: '取消済' }, rst = RSTATES[q.rstate] ? q.rstate : '', list = rst ? all.filter(r => r.status === rst) : all;
  const sum = k => list.filter(r => r.status === 'POSTED').reduce((n, r) => n + (r[k] || 0), 0);
  A.listSort = listSortAct;   // 並べ替え：入金日順・得意先順・銀行順（銀行コード順。銀行の無い入金は先頭）
  const rows = sortedBy('receipts', list, { date: (a, b) => jaCmp(String(a.date).slice(0, 10), String(b.date).slice(0, 10)) || jaCmp(a.no, b.no), cust: (a, b) => jaCmp(a.customer, b.customer) || jaCmp(String(a.date).slice(0, 10), String(b.date).slice(0, 10)), bank: (a, b) => jaCmp(a.bankCode, b.bankCode) || jaCmp(String(a.date).slice(0, 10), String(b.date).slice(0, 10)) });
  return page('入金処理', '入金の一覧です。［＋ 新規登録］で入金を登録し、［修正］で登録済みの入金を直します（月次確定前。元の入金を取り消して登録し直します）。',
    `${monthInput('month', month)}${comboFilter('customer', 'customers', q.customer || '', '得意先（コード・名称）')}<select name="rstate" data-filter title="状態">${options(Object.entries(RSTATES).map(([code, name]) => ({ code, name })), rst, { blank: 'すべての状態', label: x => x.name })}</select>${canWrite() ? '<button class="primary" data-act="lrNew">＋ 新規登録</button>' : ''}`,
    `<section class="card glass rcpt-list">${sortBarOf('receipts', [['date', '入金日'], ['cust', '得意先'], ['bank', '銀行']])}${table([{ label: '入金No', value: r => r.no }, { label: '入金日', value: r => String(r.date).slice(0, 10) }, { label: '得意先', clipW: 7, value: r => `${r.customer} ${r.customerName || ''}` }, { label: '振込', num: 1, value: r => yen(r.bank) }, { label: '銀行', clipW: 6, value: r => nameOf('banks', r.bankCode) },
      { label: '現金', num: 1, value: r => yen(r.cash) }, { label: '手形', num: 1, value: r => yen(r.notes) }, { label: '手数料', num: 1, value: r => yen(r.fee) }, { label: '協力会費', num: 1, value: r => yen(r.coop) }, { label: '預り金', num: 1, value: r => yen(r.deposit) }, { label: '値引', num: 1, value: r => yen(r.discount) }, { label: '雑損失', num: 1, value: r => yen(r.loss) }, { label: '消込額', num: 1, value: r => yen(r.settlement) },
      { label: '消込先（請求日）', clipW: 6, value: r => r.allocations.map(a => a.closing).join(', ') }, { label: '状態', html: r => status(r.status) },
      { label: '', html: r => (canWrite() && r.status === 'POSTED' ? `<button class="mini" data-act="lrEdit" data-id="${r.id}">詳細</button>` : '') }], rows,
      { empty: 'この条件の入金はありません', rowClass: r => (r.status === 'REVERSED' ? 'reversed' : ''), foot: ['合計（計上済）', '', '', yen(sum('bank')), '', yen(sum('cash')), yen(sum('notes')), yen(sum('fee')), yen(sum('coop')), yen(sum('deposit')), yen(sum('discount')), yen(sum('loss')), yen(sum('settlement')), '', '', ''] })}</section>`);
}
document.addEventListener('input', e => {
  const t = e.target; if (!t.closest?.('#lr-body, #lr-pop')) return;
  // 入金日・得意先を変えたときも確認（2026-11-17 ユーザー指示）。［キャンセル］で元の値に戻し、［変更する］で明細を捨てて入金日・得意先の入力に戻る（［実行］で明細を出し直す）
  if ((t.id === 'lr-date' || t.id === 'lr-cust') && lrDirty()) {
    const key = t.id === 'lr-date' ? 'date' : 'customer', v = key === 'date' ? t.value : t.value.trim();
    t._flatpickr ? (t._flatpickr.close(), t._flatpickr.setDate(lr[key], false)) : (t.value = lr[key]); t.blur();
    return confirmBox('編集中の入金があります', '登録していない入金の入力があります。入金日・得意先を変えると、入力した明細は消えます。変更しますか？',
      () => { lrDiscard({ [key]: v }); setTimeout(() => { lrDraw(); const i = $('#' + t.id); if (i) { i.focus(); if (key === 'customer') i.setSelectionRange(i.value.length, i.value.length); } }, 0); }, '変更する');
  }
  if (t.closest('#lr-detail, #lr-pop')) lr.dirty = true;
  if (t.id === 'lr-date') lr.date = t.value;
  else if (t.id === 'lr-cust') { lr.customer = t.value.trim(); lr.billInput = ''; lr.billTo = ''; lr.invoices = []; $('#lr-cname').textContent = lrName(); }
  else if (t.id === 'lr-bill') {
    // 1 回の登録で請求先は 1 つ
    lr.billInput = t.value.trim(); lr.key = uuid(); lr.invoices = []; lr.billTo = ''; lr.pays = null; lrLoadSeq++;
    $('#lr-bname').textContent = lrNameOf(lr.billInput); lrPaintRows();
    if (masters.customers.some(c => c.code === lr.billInput)) lrRun(() => lrLoadBill(lr.billInput).then(ok => { if (ok) lrPaintRows(); }));
  }
  else if (t.dataset.lr === 'amount') { const l = lr.lines[t.dataset.i], c = $(`[data-lr="taxamt"][data-i="${t.dataset.i}"]`); l.amount = t.value; if (c && l.taxAmt === '') c.value = lrTaxable(l) ? String(lrTax(l)) : ''; $('#lr-totals').innerHTML = lrTotals(); }
  // 消費税額を空にすると自動計算に戻す
  else if (t.dataset.lp === 'amount') { lrManual(); lr.pays[t.dataset.i].amount = t.value; lrFootPaint(); }
  else if (t.dataset.lp === 'auto') { lrManual(); let p = lr.pays.find(x => x.id === t.dataset.id); if (!p) lr.pays.push(p = { id: t.dataset.id, amount: '' }); p.amount = t.value; lrFootPaint(); }
  else if (t.dataset.lr === 'taxamt') { lr.lines[t.dataset.i].taxAmt = t.value.trim(); $('#lr-totals').innerHTML = lrTotals(); }
  else if (t.matches('.tx3 [data-tx]')) { const h = t.closest('.tx3').querySelector('[data-lrtax]'); if (h) { const i = h.dataset.lrtax, l = lr.lines[i], c = $(`[data-lr="taxamt"][data-i="${i}"]`); l.tax = h.value; l.taxAmt = '';
    if (c) { c.disabled = !lrTaxable(l); c.value = lrTaxable(l) ? String(lrTax(l)) : ''; } $('#lr-totals').innerHTML = lrTotals(); if (lrFundNg(l)) toast(LR_FUND_MSG(l), true); } }
  else if (['due', 'sub2', 'work', 'memo1', 'memo2'].includes(t.dataset.lr)) lr.lines[t.dataset.i][t.dataset.lr] = t.value;
  // 適用コード → 摘要2 に名称（11/04 打合せ No.7）。コードは保存しない（摘要2 の文字だけ）。2026-11-05 ユーザー指示で入力欄をマスタから選ぶ select に変更
  else if (t.dataset.lr === 'tcode') { const l = lr.lines[t.dataset.i], m = $(`[data-lr="memo2"][data-i="${t.dataset.i}"]`); l.tcode = t.value; tekiyoFill(t, m); if (m?.dataset.auto) l.memo2Auto = m.dataset.auto; }
});
document.addEventListener('change', e => {
  const t = e.target; if (!t.closest?.('#lr-body, #lr-pop')) return;
  if (t.closest('#lr-detail, #lr-pop')) lr.dirty = true;
  if (t.dataset.lr === 'acc') { const l = lr.lines[t.dataset.i]; l.acc = t.value; l.sub = ''; l.due = ''; l.tax = ''; l.taxAmt = ''; l.memo2 = ''; if (!t.value) Object.assign(l, { amount: '', sub2: '', work: '' }); lrDraw(); }
  else if (t.dataset.lr === 'sub') { const l = lr.lines[t.dataset.i]; l.sub = t.value; l.tax = ''; l.taxAmt = ''; lrDraw(); }
  else if (t.dataset.lr === 'tax') { const l = lr.lines[t.dataset.i]; l.tax = t.value; l.taxAmt = ''; lrDraw(); }
  else if (t.id === 'lr-from' || t.id === 'lr-to') { lr[t.id === 'lr-from' ? 'from' : 'to'] = t.value; lr.pays = null; lrDraw(); }
  else if (t.dataset.lp === 'id') { lrManual(); lr.pays[t.dataset.i].id = t.value; lrPaintRows(); }
});
// ファンクションキーはこの画面だけ
document.addEventListener('keydown', e => {
  if (route.name !== 'receipts' || route.sub !== 'legacy' || !$('#lr-body') || $('dialog[open]')) return;
  const k = e.key;
  // F2 貸方：現行の F2 の画面は資料に無いため、当面は F10 と同じ請求ごとの今回入金額の画面を開く（2026-10-31 ユーザー指示）
  const map = { F2: () => { if (lr.step === 2) lrRun(lrNext); }, F9: () => { if (lr.step < 3) lrFind(); }, F10: () => { if (lr.step < 3 || canWrite()) lrRun(lrNext); }, F12: lrBack };
  if (!map[k]) return;
  e.preventDefault(); map[k]();
});

// ----- 明細行の入力表（仕入・定時請求・小口現金で共用） -----
// cols: [{ name, label, cell: row => input html, sum?: true }]。行の値は readLines で読む（ヘッダー項目と name が重ならないこと）。
// lineNo：先頭に行番号（01, 02 …）の列を付け、行追加・削除のたびに連番を振り直す（2026-10-29 商品仕入）
// 登録前に予定の伝票No を出す（採番はしない。日付の年度で変わるので日付の変更でも取り直す。2026-11-23 ユーザー指示）
const previewDocNo = (el, kind, dateEl) => {
  if (!el) return;
  const upd = async () => { try { const r = await api('/api/next-doc-no?' + qs({ kind, date: dateEl?.value })); if (el.isConnected) { el.value = `${r.no}（予定）`; el.title = '登録時に確定します（同時に他の登録があると番号が変わります）'; } } catch { /* 表示だけなので失敗しても登録はできる */ } };
  dateEl?.addEventListener('change', upd); upd();
};
const lineGrid = (id, cols, rowsIn = [{}, {}, {}], { lineNo = false } = {}) => {
  const tr = (r, i = 0) => `<tr>${lineNo ? `<td class="line-no">${String(i + 1).padStart(2, '0')}</td>` : ''}${cols.map(c => `<td>${c.cell(r)}</td>`).join('')}<td><button type="button" class="mini quiet" data-line="del" aria-label="行を削除">×</button></td></tr>`;
  lineGrid.row[id] = () => tr({});
  return `<div class="table-wrap"><table class="line-grid" id="${id}"><thead><tr>${lineNo ? '<th class="line-no">行</th>' : ''}${cols.map(c => `<th class="${c.sum ? 'num' : ''}">${esc(c.label)}</th>`).join('')}<th></th></tr></thead><tbody>${rowsIn.map(tr).join('')}</tbody>
    <tfoot>${cols.some(c => c.foot) ? `<tr class="line-foot">${lineNo ? '<td></td>' : ''}${cols.map(c => `<td>${c.foot || ''}</td>`).join('')}<td></td></tr>` : ''}<tr><td colspan="${cols.length + 1 + (lineNo ? 1 : 0)}"><button type="button" class="mini" data-line="add" data-grid="${id}">＋ 行追加</button><span class="right" style="float:right">合計 <b id="${id}-total">0</b> 円</span></td></tr></tfoot></table></div>`;
};
lineGrid.row = {};
const readLines = id => $$(`#${id} tbody tr`).map(tr => Object.fromEntries($$('[name]', tr).map(el => [el.name, el.value])));
const lineTotal = (id, field = 'amount', calc) => { const t = $(`#${id}-total`); if (t) t.textContent = yen($$(`#${id} tbody tr`).reduce((n, tr) => n + (calc ? calc(tr) : Number(String(tr.querySelector(`[name=${field}]`)?.value || '').replace(/,/g, '')) || 0), 0)); };
document.addEventListener('click', e => {
  const b = e.target.closest('[data-line]'); if (!b) return; e.preventDefault();
  const tbody = b.dataset.line === 'add' ? $(`#${b.dataset.grid} tbody`) : b.closest('tbody');
  if (b.dataset.line === 'add') tbody.insertAdjacentHTML('beforeend', lineGrid.row[b.dataset.grid]());
  else if (tbody.rows.length > 1) b.closest('tr').remove();
  $$('td.line-no', tbody).forEach((td, i) => (td.textContent = String(i + 1).padStart(2, '0')));
  tbody.dispatchEvent(new Event('input', { bubbles: true }));
});
// 処税率は3桁のコードだけ表示（10-29 画面レビュー No.15b「解説は不要、241 などコードだけ」）。名称はマウスを重ねると表示
const taxLabel = c => { const t = meta.taxCodes.find(x => x.code === String(c ?? '')); return t ? `${t.code} ${t.name}` : (c ?? ''); };
// 幅は固定（コンボの入力欄は select の幅を写す。表の中で測ると前の行の幅が次の行に積み重なって行ごとに広がっていた。2026-11-01）
const taxSelect = (name, value) => `<select name="${name}" style="width:130px">${meta.taxCodes.map(t => `<option value="${t.code}" title="${esc(t.name)}" ${t.code === value ? 'selected' : ''}>${esc(t.code)}</option>`).join('')}</select>`;
// 処税率を 1 桁ずつ入れる入力欄 3 つ（定時請求データ入力。2026-11-23 ユーザー指示）。保存形の 0（1・3 桁目）は空白で表示。入力すると次の欄へ進む
const tax3Show = c => { const s = String(c ?? ''); return s.length === 3 ? [s[0] === '0' ? '' : s[0], s[1].trim(), s[2] === '0' ? '' : s[2].trim()] : ['', '', '']; };
// 3 つの入力欄の右に各桁の意味（server/taxcode.mjs と同じ。2026-11-23 ユーザー指示）。1桁目 1=内税・空白=非課税（仕入。2026-11-24 打合せ No.16。2=外税は使わない）、2桁目 税区分、3桁目 税率区分（空白=0%）
const TX3_KIND = { 1: '課税売上', 2: '非課税売上', 3: '輸出売上', 4: '課税売上対応仕入', 5: '非課税売上対応仕入', 6: '共通対応仕入', 7: '非課税仕入', 9: '対象外' }, TX3_RATE = { 0: 0, 1: 10, 2: 3, 3: 6, 4: 2.8, 5: 5, 8: 8 };
const tax3Note = c => { if (/^[ 0]*0$/.test(String(c ?? '')) && String(c ?? '').length === 3) return '<span>空白・空白・0 消費税なし</span>';   /* 商品仕入の既定（2026-11-24 打合せ No.22） */
  const s = String(c ?? '').padEnd(3, ' ').replace(/0/g, ' '), [a, b, r] = s, ng = '<span class="check-ng">不正</span>';
  const one = a === '1' ? '1 税込（内税）' : a === '2' ? '2 外税' : a === ' ' ? (['4', '5', '6'].includes(b) ? '空白 非課税' : '空白 外税') : `${esc(a)} ${ng}`;   /* 仕入（2 桁目 4〜6）の 1 桁目空白は非課税（2026-11-24 打合せ No.16） */
  const two = b === ' ' ? '空白 <span class="check-ng">要入力</span>' : TX3_KIND[b] ? `${b} ${TX3_KIND[b]}` : `${esc(b)} ${ng}`;
  const three = r === ' ' ? '空白 0%' : r in TX3_RATE ? `${r} ${TX3_RATE[r]}%` : `${esc(r)} ${ng}`;
  return String(c ?? '').trim() ? `<span>1桁 ${one}</span><span>2桁 ${two}</span><span>3桁 ${three}</span>` : '<span>1桁 1=内税・空白=非課税</span><span>2桁 4=課税仕入・9=対象外</span><span>3桁 1=10%・8=8%・空白=0%</span>'; };
const tax3 = (value, attrs = '') => `<div class="tx3${String(value ?? '').trim() ? ' tx3-on' : ''}" title="処税率（1桁目 税込区分・2桁目 税区分・3桁目 税率区分。空白可）"><input type="hidden" name="taxCode" ${attrs} value="${esc(value)}">${tax3Show(value).map((d, k) => `<input class="num" data-tx="${k}" value="${d}" inputmode="numeric" autocomplete="off" aria-label="処税率 ${k + 1}桁目">`).join('')}<span class="tx3-note">${tax3Note(value)}</span></div>`;
const tax3Sync = tr => { const w = tr?.querySelector('.tx3'); if (!w) return; const v = tax3Show(w.querySelector('[name=taxCode]').value); w.querySelectorAll('[data-tx]').forEach((el, k) => { el.value = v[k]; }); w.querySelector('.tx3-note').innerHTML = tax3Note(w.querySelector('[name=taxCode]').value); if (w.querySelector('[name=taxCode]').value.trim()) w.classList.add('tx3-on'); };
// 入っている桁に打っても、打った数字に置き換える
document.addEventListener('input', e => { const el = e.target; if (!el.matches?.('.tx3 [data-tx]')) return; el.value = (/^\d$/.test(e.data ?? '') ? e.data : el.value.replace(/[^\d]/g, '')).slice(-1); const w = el.closest('.tx3'), ds = [...w.querySelectorAll('[data-tx]')].map(x => x.value || ' ').join('');
  w.querySelector('[name=taxCode]').value = ds.trim() ? ds : ''; w.querySelector('.tx3-note').innerHTML = tax3Note(ds); w.classList.add('tx3-on'); if (el.value) el.nextElementSibling?.focus(); }, true);
document.addEventListener('focusin', e => { if (!e.target.matches?.('.tx3 [data-tx]')) return; e.target.select(); if (e.target.dataset.tx === '0') e.target.closest('.tx3').classList.add('tx3-on'); });   // 各桁の説明は 1 桁目に入ったとき（または入力・値があるとき）に出す（2026-11-23 ユーザー指示）   // 入っている桁は上書きで入れ直せる
document.addEventListener('keydown', e => { const el = e.target; if (e.key === 'Backspace' && !el.value && el.matches?.('.tx3 [data-tx]') && el.previousElementSibling?.matches('[data-tx]')) el.previousElementSibling.focus(); });

// ----- 商品仕入（10/19 打合せ・帳票⑭）-----
VIEWS.purchases = async q => {
  const A = actions;
  A.misc = d => miscReport(d.kind, d.src).catch(e => toast(e.message, true));
  const month = q.month || thisMonth(), list = await api('/api/purchases?' + qs({ month, vendor: q.vendor }));
  // 明細は現行の商品仕入登録リスト（帳票⑭）と同じ並び：行・商品コード・商品名・数量・単位・単価・金額・処税率（2026-10-29。消費税率→処税率に戻す）。商品コードは入力（候補は商品マスタ）
  // 2026-10-29 画面・帳票処理イメージ一覧の指摘：種別は置かず商品コードで決める（運賃の商品コードなら金額だけ入力）・摘要は現行の入力画面にないので置かない・単位にガイダンス
  // 運賃（30001）も一般の商品コードと同じ扱い（数量×単価。数量を空欄にすれば金額のみ）。特別入力はやめた（2026-11-06 ユーザー指示）。isFreight はサンプル入力の除外だけに使う
  const isFreight = it => /運賃/.test(it?.name || '');
  // 値引き（88888 等）は商品仕入では使わない：候補に出さず、入力しても選べない（2026-10-29）
  const noPurchase = it => /値引/.test(it?.name || ''), puItems = () => active('items').filter(i => i.purchaseFlag && !noPurchase(i));   // 商品マスタの「商品仕入に使用」が使用の商品だけ（機能一覧 No.11、2026-11-20）
  // 単位のガイダンスは明細の単位の列の下に縦に並べる（現行 HAW010 と同じ位置。2026-11-03）
  const PU_UNITS = meta.purchaseUnits || {}, unitGuide = `<div class="small" style="line-height:1.5">${Object.entries(PU_UNITS).map(([k, v]) => `${k}: ${esc(v)}`).join('<br>')}</div>`;
  const cols = [{ name: 'item', label: '商品コード', cell: () => '<input name="item" list="dl-pu-items" maxlength="12" style="width:90px" autocomplete="off">' }, { name: 'iname', label: '商品名', cell: () => '<span data-iname class="muted small">商品コードを入力</span>' },
    { name: 'quantity', label: '仕入数量', cell: () => '<input name="quantity" class="num" style="width:90px">' }, { name: 'unit', label: '単位', cell: () => '<input name="unit" maxlength="1" inputmode="numeric" style="width:36px" title="1: t　2: 袋　3:"> <span data-unit class="muted small"></span>', foot: unitGuide },
    { name: 'price', label: '仕入単価', cell: () => '<input name="price" class="num" style="width:100px" inputmode="decimal" placeholder="マスタ単価" title="小数2桁まで（例 2267.40）">' }, { name: 'amount', label: '仕入金額', sum: 1, cell: () => '<input name="amount" class="num" style="width:120px" placeholder="自動">' },
    { name: 'taxCode', label: '処税率', cell: () => tax3('') /* 定時請求・小口現金と同じ 1 桁ずつの入力欄 3 つ（2026-11-23 ユーザー指示。全部空白はサーバの既定 空白・空白・0＝消費税なし。2026-11-24 打合せ No.22） */ }];
  // 単位は現行画面（HAW010）の下のガイダンスどおり 1〜3 で入力し、右に単位名（単位マスタからの取得は保留。2026-11-03）
  const calc = tr => { const f = n => tr.querySelector(`[name=${n}]`), code = f('item').value.trim(), hit = masters.items.find(i => i.code === code && !noPurchase(i)), fr = false, nm = tr.querySelector('[data-iname]'), un = tr.querySelector('[data-unit]');
    nm.innerHTML = code && !hit ? `<span class="check-ng">${masters.items.some(i => i.code === code) ? '仕入では使えない商品' : '該当なし'}</span>` : hit ? esc(hit.name) : '商品コードを入力'; nm.classList.toggle('muted', !hit);
    // 運賃「1: 運賃の登録」（現行 HAW010。2026-11-20 ユーザー指示）：全行 金額だけ入力（数量・単位・単価は入力しない）。商品コードは任意（空欄は「運賃」）
    // 運賃の登録では処税率を入力できない（2026-11-24 ユーザー指示）。値は変えない（新しい行は空欄＝サーバの既定 空白・空白・0＝消費税なし、修正は登録済みの値のまま）
    { const frH = tr.closest('form')?.querySelector('[name=freight]')?.value === '1'; tr.querySelectorAll('.tx3 [data-tx]').forEach(el => { el.disabled = frH; }); }
    if (tr.closest('form')?.querySelector('[name=freight]')?.value === '1') { for (const n of ['quantity', 'unit', 'price']) { f(n).value = ''; f(n).disabled = true; } un.textContent = ''; if (f('amount').readOnly) f('amount').value = ''; f('amount').readOnly = false; f('amount').placeholder = '運賃の金額'; f('amount').title = ''; if (!code) { nm.textContent = '運賃'; nm.classList.remove('muted'); } return Number(String(f('amount').value).replace(/,/g, '') || 0); }
    // 材料の運賃（現行⑭「10900 アスファルト 0.00 t 0.00 1,108,214- 運賃」）：数量を空欄（0）にすると金額を直接入力でき、その行は運賃（2026-11-01）
    const byAmt = !fr && hit && !Number(f('quantity').value || 0);
    // 商品コードなし・数量 0 は運賃：金額だけ入力し、商品名は「運賃」（2026-11-03）
    if (!code && f('quantity').value.trim() !== '' && !Number(f('quantity').value.replace(/,/g, ''))) { if (f('amount').readOnly) f('amount').value = ''; f('amount').readOnly = false; f('amount').placeholder = '運賃の金額'; f('price').value = ''; f('price').disabled = true; f('unit').value = ''; f('unit').disabled = true; un.textContent = ''; nm.textContent = '運賃'; nm.classList.remove('muted'); }
    else if (byAmt) { if (f('amount').readOnly) f('amount').value = ''; f('amount').readOnly = false; f('amount').placeholder = '金額のみ（マイナス可）'; f('amount').title = '数量を空欄にすると金額だけ入力できる（運賃・単価調整。単価調整の差額はマイナスで入力。11/04 打合せ No.17・18）'; f('quantity').disabled = false; f('price').disabled = false; f('unit').disabled = !!f('amount').value; un.textContent = f('amount').value ? '（金額のみ）' : PU_UNITS[f('unit').value] ?? ''; }
    else if (!fr) { const it = hit, qn = Number(f('quantity').value || 0), pr = f('price').value === '' ? Number(it?.price || 0) : Number(f('price').value.replace(/,/g, ''));
      f('unit').disabled = false; un.textContent = PU_UNITS[f('unit').value] ?? ''; f('amount').value = qn && pr ? Math.trunc(Math.round(qn * 100) * Math.round(pr * 100) / 10000) : ''; f('amount').readOnly = true; f('amount').placeholder = '自動'; f('quantity').disabled = false; f('price').disabled = false; }
    else { f('amount').readOnly = false; f('amount').placeholder = '運賃の金額'; f('quantity').disabled = true; f('price').disabled = true; f('unit').disabled = true; un.textContent = '（金額のみ）'; }
    return Number(f('amount').value || 0); };
  // 伝票No.：P＋処理年度4桁＋5桁連番＋行番号2桁の枝番（例 P202600001-01）。サーバの purchaseNo と同じ
  const pNo = (no, line) => String(no || '') + (line ? '-' + String(line).padStart(2, '0') : '');
  // ヘッダー：伝票No（キー。2026-10-29 指摘で先頭に）→ 仕入日（納入日）→ 仕入先（業者）→ 区分（10-29 画面レビュー No.11）。伝票摘要は根拠がないため置かない。4項目は1行に並べる（2026-10-31）
  // サンプル入力は通常の商品から選ぶ（値引き・運賃は選ばない）
  const pickItem = f => { const it = puItems().filter(i => !isFreight(i)), tr = f.querySelector('#pu-lines tbody tr'), el = tr?.querySelector('[name=item]'); if (el && it.length && !hit(el.value)) { el.value = it[Math.floor(Math.random() * it.length)].code; const un = tr.querySelector('[name=unit]'); if (un && !un.value) un.value = '1'; el.dispatchEvent(new Event('input', { bubbles: true })); } };
  const hit = code => puItems().some(i => i.code === String(code || '').trim());
  // 修正：全明細が金額だけ・摘要「運賃」の伝票は「1: 運賃の登録」で開く
  const frOld = old => !!old && old.lines.length > 0 && old.lines.every(l => l.lineKind === '2' && l.memo === '運賃');
  // 登録と修正は同じ画面（2026-11-08 ユーザー指示「一覧で、あれば修正、なければ新規」）。修正は伝票No そのままで明細をすべて入れ替える
  const puForm = old => modal({ title: old ? '商品仕入詳細' : '商品仕入登録' /* 題名は「の」なし・項目名は現行どおり 仕入数量・仕入単価・仕入金額（2026-11-23 内部会議 No.15） */, submit: old ? '更新する' : '登録する', wide: true, sample: old ? undefined : pickItem, body: `<div class="form-grid pu-head">${field('伝票No', `<input id="pu-docno" value="${old ? esc(old.no) : '（登録時に自動採番）'}" disabled>`)}${field('仕入日（納入日）', `<input type="date" name="date" value="${esc(old ? String(old.date).slice(0, 10) : today())}">`, { req: 1 })}${field('仕入先（業者）', `<select name="vendor">${options(old ? masters.vendors.filter(x => x.active || x.code === old.vendor) : active('vendors'), old?.vendor || '', { blank: '選択してください' })}</select>`, { req: 1 })}
      ${field('区分', `<select name="kind">${Object.entries(meta.purchaseKinds).map(([k, v]) => `<option value="${k}" ${old && old.kind === k ? 'selected' : ''}>${k} ${esc(v)}</option>`).join('')}</select>`)}${field('運賃', `<select name="freight"><option value="">（なし）</option><option value="1" ${frOld(old) ? 'selected' : ''}>1 運賃の登録</option></select>`)}</div>
      <datalist id="dl-pu-items">${puItems().map(i => `<option value="${esc(i.code)}">${esc(i.name)}</option>`).join('')}</datalist>
      ${lineGrid('pu-lines', cols, Array.from({ length: Math.max(8, old ? old.lines.length : 0) }, () => ({})) /* 現行どおり 8 行（［＋ 行追加］で増やせる。2026-11-20 ユーザー指示） */, { lineNo: true })}`,
    onOpen: f => { if (!old) previewDocNo($('#pu-docno'), 'purchase', f.querySelector('[name=date]')); const g = $('#pu-lines'); f.querySelector('[name=freight]').addEventListener('change', () => lineTotal('pu-lines', 'amount', calc)); g.addEventListener('input', e => { if (e.target.name === 'unit') e.target.value = e.target.value.replace(/[^123]/g, '').slice(0, 1); }, true); g.addEventListener('input', () => lineTotal('pu-lines', 'amount', calc)); g.addEventListener('change', () => lineTotal('pu-lines', 'amount', calc));
      if (!old) return;
      const trs = $$('#pu-lines tbody tr'), put = (tr, n, v) => { const el = tr.querySelector(`[name=${n}]`); if (el) el.value = v; };
      old.lines.forEach((l, i) => { const tr = trs[i], amt = l.lineKind === '2'; put(tr, 'item', l.item); put(tr, 'quantity', amt ? (l.item ? '' : '0') : String(l.quantity)); put(tr, 'unit', amt ? '' : l.unitCode); put(tr, 'price', amt ? '' : Number(l.price).toFixed(2)); put(tr, 'taxCode', l.taxCode); tax3Sync(tr); });
      lineTotal('pu-lines', 'amount', calc);
      old.lines.forEach((l, i) => { if (l.lineKind === '2') put(trs[i], 'amount', String(l.net)); });
      if (frOld(old)) old.lines.forEach((l, i) => put(trs[i], 'quantity', ''));
      lineTotal('pu-lines', 'amount', calc); },
    onSubmit: async v => { const fr = v.freight === '1', lines = readLines('pu-lines').map(l => { const item = String(l.item || '').trim(), byAmt = !Number(l.quantity || 0) && String(l.amount || '').trim() !== '';
        return fr ? { item, amount: l.amount, taxCode: l.taxCode, quantity: '', unit: '', price: '', lineKind: '2', memo: '運賃' } : { ...l, item, lineKind: byAmt ? '2' : '1' }; });   // 運賃の登録は全行 金額だけ・摘要「運賃」
      const body = { date: v.date, vendor: v.vendor, kind: v.kind, memo: v.memo, lines }, r = await post(old ? '/api/purchases/update' : '/api/purchases', old ? { ...body, id: old.id } : body);
      toast(`仕入 ${pNo(r.no)}（${r.lines}行・${yen(r.net)}円）を${old ? '修正' : '登録'}しました`); render(); } });
  A.new = () => puForm(null);
  A.edit = d => { const ls = list.filter(r => r.no === d.no).sort((a, b) => a.line - b.line); if (ls.length) { puForm({ id: ls[0].id, no: ls[0].no, date: ls[0].date, vendor: ls[0].vendor, kind: ls[0].kind, lines: ls }); if (!ls[0].locked) footFirst(`<button type="button" class="danger" data-act="del" data-id="${ls[0].id}" data-no="${esc(ls[0].no)}">取消</button>`); } };   // 取消できない伝票（月次確定済み・在庫計上済み）は［取消］を出さない（2026-11-23）
  A.del = d => confirmBox('仕入の取消', `仕入伝票 ${pNo(d.no)} の全明細を削除します。`, () => post('/api/purchases/delete', { id: Number(d.id) }).then(() => { toast('取消しました'); render(); }), '取消する');
  // 並べ替え（2026-11-20 ユーザー指示）：仕入日・区分・業者（コード順）。同じなら伝票No.・行番号
  A.listSort = listSortAct;
  const puTie = (x, y) => jaCmp(x.no, y.no) || x.line - y.line;
  const puRows = sortedBy('purchases', list, { date: (x, y) => jaCmp(x.date, y.date) || jaCmp(x.vendor, y.vendor) || puTie(x, y), kind: (x, y) => jaCmp(x.kind, y.kind) || jaCmp(x.date, y.date) || puTie(x, y), vendor: (x, y) => jaCmp(x.vendor, y.vendor) || jaCmp(x.date, y.date) || puTie(x, y) });
  return page('商品仕入', '業者からの商品仕入を伝票（複数明細）で記録します（purchase）。区分 1=仕入／2=他社納入、運賃行あり。', `${monthInput('month', month)}${filterSelect('vendor', masters.vendors, q.vendor, 'すべての業者')}${''/* ⇩CSV は機能一覧・決定事項台帳に根拠がないため出さない（2026-11-24 ユーザー指示） */}${canWrite() ? '<button class="primary" data-act="new">＋ 仕入登録</button>' : ''}<a class="button" href="#purchases/reports">商品仕入登録リスト</a>${/* メニュー「商品仕入登録リスト」を開く（2026-11-20 ユーザー指示） */ ''}`,
    `<section class="card glass" data-sub="list">${list.length ? sortBarOf('purchases', [['date', '仕入日'], ['kind', '区分'], ['vendor', '業者']]) : ''}${table([{ label: '伝票No.', value: r => pNo(r.no, r.line) }, { label: '仕入日', value: r => r.date }, { label: '区分', value: r => r.kindName }, { label: '仕入先', value: r => [r.vendor, r.vendorName].filter(Boolean).join(' ') } /* 業者コード＋業者名（2026-11-20） */,
      { label: '商品', value: r => `${r.itemName || r.item}${r.lineKind === '2' && !/運賃/.test(r.itemName || '') ? (r.memo === '運賃' ? '（運賃）' : '（金額のみ）') : ''}` }, { label: '仕入数量', num: 1, value: r => (r.lineKind === '2' ? '' : `${r.quantity} ${r.unit || ''}`) },
      { label: '仕入単価', num: 1, value: r => (r.lineKind === '2' ? '' : Number(r.price).toLocaleString('ja-JP', { minimumFractionDigits: 2, maximumFractionDigits: 2 })) }, { label: '仕入金額', num: 1, value: r => yen(r.net) }, { label: '処税率', value: r => r.taxCode },
      { label: '', html: r => canWrite() && r.line === 1 ? `<button class="mini" data-act="edit" data-no="${esc(r.no)}">詳細</button>` : '' }], puRows, { foot: ['合計', '', '', '', '', '', '', yen(list.reduce((n, r) => n + r.net, 0)), '', ''] })}</section>
    <div data-sub="reports">${miscCard('商品仕入登録リスト', '仕入先別・仕入日ごと', `<label class="field">対象月（前月21日〜当月20日）<input type="month" id="pl-month" value="${thisMonth()}"></label>`, '<button data-act="misc" data-kind="purchase-register" data-src="pl">⇩ Excel</button>')}${isUser01() ? '' : dailyCard('商品別仕入日報', 'pd', '<button data-act="misc" data-kind="item-purchase-daily" data-src="pd">商品別仕入日報</button>')}</div>
    <div data-sub="itemlist">${miscCard('商品別仕入一覧', '', rangeInputs('pu', '仕入日'), '<button data-act="misc" data-kind="item-purchase-list" data-src="pu">⇩ Excel</button>') /* 商品別仕入日報と同じ並びで、期間の数量・金額（2026-11-24 ユーザー指示） */}</div>`);   // 2026-11-17 に user01 は非表示 → 2026-11-20 user01 にも表示（機能要件 帳6）→ 2026-11-23 ユーザー指示で再び user01 は非表示
};

// ----- 在庫計上 -----
// 10/21 打合せ：実在庫登録（調査日＝毎月20日、商品マスタの品目ごとに棚卸の在庫数量）→ 配合計算 → 材料受払表 → 在庫計上（月次1回・洗い替え仕訳 C01）
const lastClosing = () => { const [y, m, d] = today().split('-').map(Number); return new Date(Date.UTC(y, m - 1 + (d >= 20 ? 0 : -1), 20)).toISOString().slice(0, 10); };
VIEWS.inventory = async q => {
  const A = actions;
  A.misc = d => miscReport(d.kind, d.src).catch(e => toast(e.message, true)); A.mix = () => mixDialog().catch(e => toast(e.message, true));
  A.mixXl = d => saveXlsx(`/api/reports/misc/mix?${qs(miscParams('mix', d.src))}&format=xlsx`).then(() => toast('配合計算結果表を Excel で出力しました')).catch(e => toast(e.message, true));
  A.icSort = d => { const st = listSort.ic; listSort.ic = st?.k === d.k ? { k: d.k, dir: -st.dir } : { k: d.k, dir: 1 }; icApplySort(); };   // 入力中の数量を消さないよう再描画せずに行を並べ替える（2026-11-21）
  // 計上月度・実在庫の初期は他の計上と同じ「次に会計連携する締日」（取込完了の翌月の20日。2026-11-28 ユーザー指示。以前は直近の20日）
  const invDate = q.date || (await api('/api/ar-post')).next.to;
  const [list, cnt] = await Promise.all([api('/api/inventory?' + qs({ month: q.month || thisMonth() })), api('/api/inventory/counts?' + qs({ date: invDate }))]);
  A.countSave = async (_, btn) => {
    const lines = $$('.ic-qty').filter(x => x.value.trim() !== x.dataset.orig).map(x => ({ item: x.dataset.item, quantity: x.value.trim().replace(/,/g, '') }));
    if (!lines.length) return toast(`変更された在庫数量がありません。「在庫数量」欄に数量を入力・変更してから［登録］してください（${cnt.items.filter(r => qtyOf(r.quantity) !== '').length}件は登録済みで、そのまま有効です）`, true);
    // サーバのエラー（在庫計上済み・月次確定済み・数量の誤り 等）は確認ポップアップで表示する（以前は何も出ず、登録されたか分からなかった）
    if (btn) btn.disabled = true;
    try { const r = await post('/api/inventory/counts', { date: $('#ic-date').value, lines }); icSaved.add(r.month); toast(`${r.month} 月度の実在庫を登録しました（${r.saved}件${r.cleared ? `・取消 ${r.cleared}件` : ''}）`); await render(); }
    catch (e) { alertBox(e.message); } finally { if (btn) btn.disabled = false; }
  };
  // 完了のポップアップは見出しと［確認］ボタンだけ（計上月度・品目数・評価額・仕訳日付・伝票番号は出さない。2026-11-03）
  // 在庫計上自動仕訳リスト（C01）：計上月度の仕訳日付（月度の締日）はその月の中なので、期間はその月の 1 日〜末日（2026-11-26 ユーザー指示）
  A.invJl = () => { const m = $('#ip-month').value; if (!/^\d{4}-\d{2}$/.test(m)) return toast('計上月度を入力してください', true); go('journals', { tab: 'lists', list: 'C01', closing: m }); };   // 締日（20日）の年月で開く（2026-11-27）
  // 実行前の確認ポップアップは出さず、他の計上と同じく実行後に完了のポップアップだけ（2026-11-27 ユーザー指示）
  A.post = async (_, btn) => { const month = $('#ip-month').value; if (btn) btn.disabled = true; try { await post('/api/inventory/post', { month }); await render(); alertBox('', { ok: true, title: '在庫計上を完了しました' }); } catch (e) { toast(e.message, true); if (btn) btn.disabled = false; } };
  // ［模擬実行］（2026-11-19 ユーザー指示：user01 のテスト用。何度でも）：在庫計上と同じ計算の結果を表示するだけで、DB は変えない（計上済みの月度でも可）
  A.simulate = async (_, btn) => {
    const month = $('#ip-month').value; if (btn) btn.disabled = true;
    try {
      const r = await post('/api/inventory/simulate', { month });
      modal({ title: '在庫計上（模擬実行）', wide: true, submit: '', body: `<p class="note small">${esc(r.month)} 月度（仕訳日付 ${esc(r.date)}）の在庫計上を計算した結果です。保存していません（在庫・仕訳は変わりません）。${r.posted ? 'この月度は在庫計上済みです。' : ''}</p>
        ${table([{ label: '商品', value: x => `${x.item} ${x.name}` }, { label: '数量', num: 1, value: x => `${x.quantity} ${x.unit}` }, { label: '評価単価', num: 1, value: x => yen(x.price) }, { label: '評価額（月末在庫）', num: 1, value: x => yen(x.value) }, { label: '前月末在庫', num: 1, value: x => yen(x.previous) }],
          r.items, { foot: ['合計', '', '', yen(r.value), yen(r.previous)] })}` });
    } catch (e) { alertBox(e.message); } finally { if (btn) btn.disabled = false; }
  };
  // ［在庫計上の取消］ボタンは画面から削除（2026-11-03 ユーザー指示）。2026-11-06：テスト用として管理者だけに再表示（ボタン名に「テスト用」）
  // 2026-11-19 ユーザー指示：計上後に実在庫を追加・修正するときは 取消 → 実在庫登録で修正 → 再計上。［テスト用］を外して正式の［在庫計上の取消］に。同日：user01 だけに表示
  A.unpost = () => { const month = $('#ip-month').value; confirmBox('在庫計上の取消', `${month} 月度の在庫計上を取消し、洗い替え仕訳を逆仕訳します。実在庫の数量は残ります。`, async () => { const r = await post('/api/inventory/unpost', { month }); render(); alertBox(`計上月度　${r.month}
逆仕訳の日付　${r.date}
逆仕訳の伝票番号　${r.slipNo || 'なし（取り消す仕訳がありませんでした）'}
実在庫の数量は残っています。「実在庫登録」で修正できます。`, { ok: true, title: '在庫計上を取消しました' }); }, '取消する'); };
  const ro = cnt.linked || !canWrite(), qtyOf = v => (v === null || v === undefined ? '' : String(v));
  const countCard = `<section class="card glass" data-sub="count"><div class="card-head"><h2>実在庫登録</h2></div>
    <div class="filters"><label class="field">調査日<input type="date" id="ic-date" name="date" data-filter value="${esc(cnt.date)}"></label><span>月度 <b>${esc(cnt.month)}</b></span>${'' /* 伝票No（V 番号）は画面に出さない（2026-11-21 ユーザー指示。自動仕訳リストの伝票No には出す） */}${cnt.posted ? badge('在庫計上済', 'green') : badge(`登録 ${cnt.registered}品目`, cnt.registered ? '' : 'gray')}
      <label class="field">区分<select id="ic-kind"><option value="">すべて</option><option>製品</option><option>商品・材料</option></select></label>${!canWrite() ? '' : cnt.linked ? '<button class="primary" disabled title="この月度は会計連携済みです">登録</button><span class="muted small">（会計連携済みのため登録できません）</span>' : '<button class="primary float-save" data-act="countSave">登録</button>' /* ［登録］は画面の右下に固定（スクロールしても動かない。2026-11-26 ユーザー指示） */}<button type="button" data-act="misc" data-kind="inventory-register" data-src="ir" ${icSaved.has(cnt.month) ? '' : 'disabled'} title="［登録］すると使えます。この月度の在庫登録リストを表示">在庫登録リスト</button></div>
    ${cnt.linked ? '<p class="note small">この月度は会計連携済みのため変更できません（入力欄はロック）。</p>' : cnt.posted ? '<p class="note small">この月度は在庫計上済みです。［登録］すると在庫計上をやり直します（会計連携前のみ。2026-11-25）。</p>' : isUser01() ? '' /* user01 は案内文を出さない（2026-11-17） */ : '<p class="note small">表示するのは商品マスタの「実在庫登録に表示」に○がある商品だけです（この月度に登録済みの商品は○が無くても表示）。<br>① ここで品目ごとの在庫数量を入力して［登録］ → ② <a href="#inventory/mix">配合計算</a>・<a href="#inventory/ledger">材料受払表</a> → ③ <a href="#inventory/post">在庫計上</a> で［在庫計上］（月度ごとに1回）。</p>'}
    <div id="ic-sort">${icSortBar()}</div>
    <div class="table-wrap" style="max-height:60vh;overflow:auto"><table id="ic-grid"><thead><tr><th>区分</th><th>コード</th><th>商品名／製品名</th><th class="num">在庫数量</th><th>単位</th><th style="width:40%"></th></tr></thead><tbody>
    ${cnt.items.length || emptyShown ? '' : '<tr><td colspan="6" class="muted">表示する商品がありません。商品マスタで「実在庫登録に表示」に○を付けてください。</td></tr>'}${sortedBy('ic', cnt.items, IC_SORT_FNS).map(r => `<tr data-text="${esc((r.code + ' ' + r.name).toLowerCase())}" data-kind="${esc(r.kind)}" data-code="${esc(r.code)}" data-name="${esc(r.name)}"><td class="small muted">${esc(r.kind)}</td><td>${esc(r.code)}</td><td>${esc(r.name)}</td><td class="num"><input class="num ic-qty" data-item="${esc(r.code)}" data-orig="${esc(qtyOf(r.quantity))}" value="${esc(qtyOf(r.quantity))}" inputmode="decimal" style="width:130px" ${ro ? 'disabled' : ''}></td><td>${esc(r.unit)}</td><td></td></tr>`).join('')}
    </tbody></table></div>
    </section>`;   // 下の案内文「空欄は未登録。…数量は小数2桁まで。」は削除（2026-11-21 ユーザー指示）
  const postCard = `<section class="card glass" data-sub="post"><div class="card-head"><h2>在庫計上（月次1回）</h2></div>
    <div class="filters"><label class="field">計上月度<input type="month" id="ip-month" value="${esc(cnt.month)}"></label>${canWrite() ? '<button class="primary" data-act="post">在庫計上</button>' : ''}${false /* ［模擬実行］は user01 にも出さない（2026-11-26 ユーザー指示。以前は user01 だけ表示。機能は残す） */ ? '<button data-act="simulate" title="テスト用：在庫計上と同じ計算をして結果を表示します。保存しないので何度でも実行できます">模擬実行</button>' : ''}${isReviewer() ? '<button data-act="unpost" title="模擬デモ用：この計上月度の在庫計上を取消し、洗い替え仕訳を逆仕訳します（実在庫の数量は残ります）">逆計上（模擬デモ用）</button>' : '' /* ［逆計上］（在庫計上の取消）は reviewer だけに表示（2026-11-21 ユーザー指示） */}<button data-act="invJl">在庫計上自動仕訳リスト</button>${'' /* ［在庫一覧］→［在庫計上自動仕訳リスト］（計上月度の C01 を開く。2026-11-26 ユーザー指示。［在庫一覧］は 2026-11-21 ユーザー指示） */}${'' /* ［在庫計上の取消］は設けない（2026-11-20 ユーザー指示：user01 にも出さない） */}</div>
    </section>`;
  return page('在庫', '実在庫登録 → 配合計算 → 材料受払表 → 在庫計上（月次1回）の順に処理します（10/21 打合せ）。', `${monthInput('month', q.month || thisMonth())}${''/* ⇩CSV は機能一覧・決定事項台帳に根拠がないため出さない（2026-11-24 ユーザー指示） */}`,
    `${countCard}${postCard}<section class="card glass" data-sub="list"><h2>在庫一覧</h2>${table([{ label: '月度', value: r => r.month }, { label: '調査日', value: r => String(r.countedOn || '').slice(0, 10) }, { label: '商品', value: r => `${r.item} ${r.itemName}` }, { label: '数量', num: 1, value: r => `${r.quantity} ${r.unit || ''}` },
      { label: '評価単価', num: 1, value: r => (r.status === 'POSTED' ? yen(r.price) : '') }, { label: '評価額', num: 1, value: r => (r.status === 'POSTED' ? yen(r.value) : '') }, { label: '状態', html: r => (r.status === 'POSTED' ? badge('計上済', 'green') : badge('未計上', 'gray')) }], list, { empty: 'この条件の在庫はありません' })}</section>
    <div data-sub="register">${miscCard('在庫登録リスト', '実在庫登録のチェックリスト。画面で確認しにくいため一覧・Excel で確認', `<label class="field">月度<input type="month" id="ir-month" value="${esc(cnt.month)}"></label>`, '<button data-act="misc" data-kind="inventory-register" data-src="ir">⇩ Excel</button>')}</div><div data-sub="mix">${mixCard()}</div><div data-sub="mixxl">${mixXlCard()}</div><div data-sub="ledger">${ledgerCard()}</div>`);
};
// 実在庫登録の「在庫登録リスト」ボタン（登録の右。2026-11-03）は小メニュー「在庫登録リスト」と同じ出力（#ir-month＝この月度）。初めは使えず、［登録］した月度だけ使える
const icSaved = new Set();
// 実在庫登録の絞込（区分・コード・名称、入力済みのみ）。区分は 2026-11-03 追加（製品が先に並び、商品・材料は下までスクロールしないと見えないため）
// コード・名称の絞込と「入力済みのみ」は 2026-11-03 ユーザー指示で非表示（区分のみ残す）
document.addEventListener('input', e => { if (e.target.id === 'ic-search') icFilter(); });
document.addEventListener('change', e => { if (e.target.id === 'ic-only' || e.target.id === 'ic-kind') icFilter(); });
// 実在庫登録のソート（区分・コード・商品名／製品名。2026-11-21 ユーザー指示）
const IC_SORT_FNS = { kind: (a, b) => jaCmp(a.kind, b.kind) || jaCmp(a.code, b.code), code: (a, b) => jaCmp(a.code, b.code), name: (a, b) => jaCmp(a.name, b.name) || jaCmp(a.code, b.code) };
const icSortBar = () => sortBarOf('ic', [['kind', '区分'], ['code', 'コード'], ['name', '商品名／製品名']]).replace(/data-act="listSort"/g, 'data-act="icSort"');
function icApplySort() { const tb = $('#ic-grid tbody'); if (!tb) return; const trs = [...tb.querySelectorAll('tr[data-code]')], of = tr => ({ kind: tr.dataset.kind, code: tr.dataset.code, name: tr.dataset.name }); sortedBy('ic', trs, Object.fromEntries(Object.entries(IC_SORT_FNS).map(([k, f]) => [k, (x, y) => f(of(x), of(y))]))).forEach(tr => tb.appendChild(tr)); const bar = $('#ic-sort'); if (bar) bar.innerHTML = icSortBar(); }
function icFilter() { const t = ($('#ic-search')?.value || '').trim().toLowerCase(), only = $('#ic-only')?.checked, kind = $('#ic-kind')?.value; $$('#ic-grid tbody tr').forEach(tr => { const v = tr.querySelector('.ic-qty')?.value.trim(); tr.hidden = (t && !tr.dataset.text.includes(t)) || (only && !v) || (kind && tr.dataset.kind !== kind); }); }

// 当月度の締切日（20日締め：21日以降は翌月20日）
// 業者マスタの支払繰延区分（「1 15」＝翌月15日、「3 31」＝3か月後の月末）と支払予定日。サーバの vendorDue と同じ計算
// 営業日（サーバ domain.mjs と同じ）：土日とカレンダーマスタ（休日）の有効な日付は休日。休日なら翌営業日（2026-10-31）
const isHoliday = iso => { const w = new Date(iso + 'T00:00:00Z').getUTCDay(); return w === 0 || w === 6 || active('holidays').some(h => h.code === iso); };
const nextBusinessDay = iso => { const d = new Date(iso + 'T00:00:00Z'); for (let i = 0; i < 60 && isHoliday(d.toISOString().slice(0, 10)); i++) d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
// 繰延最低限度額：定時請求 1 件の合計 amount が限度額以上なら業者マスタの「繰延時の支払条件」（2026-11-26。例「3 31」）、未設定なら支払繰延区分の支払日を 1 か月後ろへ（例「1 15」→ 翌々月15日）
// 2026-11-23 ユーザー指示で「一律 翌々月末」から変更
function vendorTerms(v, date, amount) {
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return { label: '', due: '' };
  const defer = v.deferMin !== '' && v.deferMin !== undefined && amount >= Number(v.deferMin);
  // 繰延時の支払条件（業者マスタ。2026-11-26）があればその条件。無ければ支払繰延区分の 1 か月後
  const own = defer && v.deferMonths !== '' && v.deferMonths !== undefined && v.deferMonths !== null;
  const set = v.payMonths !== '' || v.payDay !== '', months = own ? Number(v.deferMonths) : (v.payMonths === '' ? 1 : Number(v.payMonths)) + (defer ? 1 : 0), day = own ? Number(v.deferDay) || 31 : v.payDay === '' ? 31 : Number(v.payDay), [y, mo] = date.split('-').map(Number);
  const last = new Date(Date.UTC(y, mo - 1 + months + 1, 0)).getUTCDate(), raw = new Date(Date.UTC(y, mo - 1 + months, Math.min(day, last))).toISOString().slice(0, 10), due = nextBusinessDay(raw);
  const when = `${months === 0 ? '当月' : months === 1 ? '翌月' : months === 2 ? '翌々月' : months + 'か月後の'}${day >= 31 ? '月末' : day + '日'}`, moved = due !== raw ? `（${raw} は休日のため翌営業日）` : '';
  if (defer) return { due, label: `${months}　${day}　日（${when}支払。繰延：合計 ${amount.toLocaleString('ja-JP')}円 ≥ 繰延最低限度額 ${Number(v.deferMin).toLocaleString('ja-JP')}円のため${own ? '繰延時の支払条件' : '支払繰延区分の 1 か月後'}）${moved}` };
  const min = v.deferMin !== '' && v.deferMin !== undefined ? `（繰延最低限度額 ${Number(v.deferMin).toLocaleString('ja-JP')}円未満）` : '';
  // 表示は現行 HAW050 の「3 31 日」の形（2026-11-04）。支払予定日は隣の欄
  return { due, label: (set ? `${months}　${day}　日（${when}支払）` : '未設定（翌月末支払）') + `${min}${moved}` };
}
// ----- 定時請求 / 小口現金（10/19 打合せ：ヘッダー＋複数明細、合計自動、請求No＝業者ごと4桁連番、支払予定日＝業者マスタの支払繰延区分）-----
// 小口現金出納登録で先頭に出す科目（一般管理費 → 製造経費の順、2026-10-28）
const PETTY_ACCOUNTS = ['8310', '8317', '8318', '8319', '8331', '8323', '8315', '8327', '83181', '8332', '8316', '8328', '8330',
  '8254', '8255', '8257', '8256', '8258', '8253', '8260'];
function expenseView(kind) {
  return async q => {
    const A = actions;
    A.fund = () => pettyFundDialog().catch(e => toast(e.message, true)); A.refill = () => pettyRefillDialog().catch(e => toast(e.message, true));
    A.misc = d => miscReport(d.kind, d.src).catch(e => toast(e.message, true));
    // 小口現金出納登録の一覧には取消済の伝票を出さない（2026-11-03 ユーザー指示）
    // 定時請求一覧の検索条件は締切日（定時請求データ入力の入力項目と同じ。既定は当月 20 日、ほかの日も指定できる。2026-11-20 ユーザー指示）。前月の同じ締日の翌日〜締切日を出す
    const pdate = kind === 'PAYABLE' ? (/^\d{4}-\d{2}-\d{2}$/.test(q.date || '') ? q.date : `${thisMonth()}-20`) : '';
    const month = q.month || thisMonth(), list = await api('/api/expenses?' + qs({ kind, vendor: q.vendor, ...(pdate ? { date: pdate } : { month }) })), payable = kind === 'PAYABLE';
    // 状態：計上済は会計連携の後（会計連携済みの期間の伝票）。それまでは未計上（2026-11-20 ユーザー指示。定時請求・小口現金）
    const acctState = r => (r.status !== 'POSTED' ? status(r.status) : r.linked ? badge('計上済', 'green') : badge('未計上', 'gray'));
    const accs = active('accounts').filter(a => !['1111', '1112', '1120', '1131', '1431', '4121', '4415'].includes(a.code)),   /* 1431 業者立替金は選べない（2026-11-21） */ top = payable ? [] : PETTY_ACCOUNTS.map(c => accs.find(a => a.code === c)).filter(Boolean);
    const accOpts = top.length ? `<option value="">（科目）</option><optgroup label="小口現金でよく使う科目">${options(top, '')}</optgroup><optgroup label="その他の科目">${options(accs.filter(a => !top.includes(a)), '')}</optgroup>` : options(accs, '', { blank: '（科目）' });
    const hwCols = [{ name: 'account', label: '科目', cell: () => `<select name="account">${accOpts}</select>` },
      { name: 'sub', label: '内訳／摘要コード', cell: () => '<div class="l2"><select name="sub"><option value="">（なし）</option></select><input name="memoCode" maxlength="7" inputmode="numeric" list="dl-tekiyo" autocomplete="off" placeholder="摘要3桁／工事6桁" title="摘要コードは 3 桁以内（摘要マスタの名称が摘要名に入ります）、工事コードは 6 桁（摘要名は直接入力）。桁数で見分けます"><small data-mck class="small"></small></div>' },   /* 工事コード（6 桁）と摘要コード（3 桁）は桁数で見分ける（2026-11-24 打合せ No.15） */
      { label: '科目名・内訳名／摘要', cell: () => '<div class="l2"><span class="hw-names muted small">科目を選択</span><input name="lmemo" maxlength="500" placeholder="摘要（自由入力）"></div>' },
      // 処税率は 1 桁ずつの数字の入力欄 3 つ（税込区分・税区分・税率区分。どの桁も空白可。2026-11-23 ユーザー指示）。送る値は hidden の taxCode（例 141・「 41」）
      { name: 'amount', label: '支払金額／処税率', sum: 1, cell: () => `<div class="l2"><input name="amount" class="num" inputmode="numeric">${tax3('')}</div>` }];
    // 小口現金：支払先は明細の行ごと。1支払日＝1伝票（画面レビュー No.9）
    // 2026-10-29 画面・帳票処理イメージ一覧 v4 の指摘：支払先は自由入力ではない（業者マスタのコード）・支払先名を表示・「金額」でなく「支払額」・右は科目名・内訳名と摘要名（内訳は科目の補助で摘要コード（工事）とは別。摘要名は手入力。2026-10-29 列名を「内訳」に訂正）
    const vendorName = code => active('vendors').find(x => x.code === String(code || '').trim())?.name;
    const cols = [{ name: 'lvendor', label: '支払先コード', cell: () => '<input name="lvendor" list="dl-ex-payees" maxlength="12" placeholder="コード" style="width:120px" autocomplete="off">' }, { label: '支払先名', cell: () => '<span data-vname></span><input name="lpayee" maxlength="100" placeholder="支払先名（手入力）" style="width:150px">' }, // コードが無い支払先は名称を手入力（2026-11-03）
      // 2026-11-03 ユーザー指示：科目・内訳コードの横に名称、摘要名は科目・内訳の下、支払額・処税率は右側
      { name: 'account', label: '科目・内訳／摘要名', cell: () => `<div class="l2"><div style="display:flex;gap:6px;align-items:center"><select name="account" style="width:170px;flex:none">${accOpts}</select><span data-accname class="muted small" style="width:8em;flex:none"></span><select name="sub" style="width:150px;flex:none"><option value="">（なし）</option></select><span data-subname class="muted small" style="width:8em;flex:none"></span></div><div style="display:flex;gap:6px"><input name="memoCode" maxlength="7" list="dl-tekiyo" inputmode="numeric" autocomplete="off" placeholder="摘要コード" style="width:100px;flex:none"><input name="lmemo" maxlength="500" placeholder="摘要名（コードが無ければ手入力）"></div></div>` },
      { name: 'amount', label: '支払額（税込）', sum: 1, cell: () => '<input name="amount" class="num" style="width:120px">' }, { name: 'taxCode', label: '処税率', cell: () => tax3('') /* 定時請求と同じ 1 桁ずつの入力欄 3 つ（2026-11-23 ユーザー指示） */ }];
    // 定時請求データ入力は現行 HAW050（10/21 打合せ資料 スライド5）の並び：組織・締切日／請求No／業者／支払繰延区分・合計金額 → 明細（2段）→ 対象外・内税・外税・外税消費税・合計
    const deptSel = `<select name="dept" form="modal-form">${options(active('depts').length ? active('depts') : [{ code: '063', name: '部門063' }], '063')}</select>`;
    // 小口現金の組織（部門）は表示のみ。現行 HAW150 に入力欄がなく、HAR733 の部は 063（登録時はサーバーの既定値 063）
    const deptLabel = (code = '063') => { const d = (masters.depts || []).find(x => x.code === code); return d ? `${d.code} ${d.name}` : code; };
    const head = payable ? `<div class="hw-head">
        ${field('伝票No', '<input name="docNo" value="（登録時に自動採番）" disabled>')}${field('業者', '<div style="display:flex;gap:12px;align-items:center"><input name="vendor" list="dl-hw-vendors" maxlength="7" autocomplete="off" placeholder="業者コード" style="width:140px;min-width:0"><output id="hw-vname" style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></output></div>', { req: 1 })}${field('締切日', `<input type="date" name="date" value="${lastClosing()}">`, { req: 1 })}${'' /* 業者は伝票No の右、締切日も同じ行（2026-11-25 ユーザー指示） */}
        ${tekiyoList()}<datalist id="dl-hw-vendors">${active('vendors').map(x => `<option value="${esc(x.code)}">${esc(x.name)}</option>`).join('')}</datalist>
        ${field('支払繰延区分', '<output id="ex-defer" class="muted">業者コードを入力すると業者マスタから表示</output>')}${field('支払予定日', '<input type="date" name="due" title="業者マスタの支払繰延区分から自動計算（休日は翌営業日）。手入力で修正できます">', { hint: '業者マスタから自動・修正可' })}${field('合計金額', '<input name="total" class="num" inputmode="numeric"><span id="hw-check" class="small"></span>' /* 一致チェックは合計金額の欄のすぐ上（2026-11-24 ユーザー指示。11/23 内部会議 No.7 は下。位置は styles.css） */, { req: 1, hint: '明細の合計と一致させる' })}
      </div>` : `<div class="inline-fields">
      ${field('支払日' /* 「（領収書の日付）」は削除（2026-11-23 内部会議 No.12） */, `<input type="date" name="date" value="${today()}">`, { req: 1 })}${isUser01() ? '' /* user01 は組織を出さない（2026-11-20 ユーザー指示） */ : field('組織（部門）', `<output id="ex-dept">${esc(deptLabel())}</output>`)}
</div>
      ${tekiyoList()}<datalist id="dl-ex-payees">${active('vendors').map(x => `<option value="${esc(x.code)}">${esc(x.name)}</option>`).join('')}</datalist>`;
    const sumBar = payable ? `<div class="hw-sum"><span>対象外 <b id="hw-out">0</b></span><span>内税 <b id="hw-in">0</b></span><span>外税 <b id="hw-ex">0</b></span>
      <label>外税消費税 <input name="extTax" class="num" value="0" inputmode="numeric" style="width:110px"></label><span>合計 <b id="hw-total">0</b> 円</span></div>` : '';
    // 処税率の区分（1桁目 1＝内税、2・空白＝外税、税率0や対象外は対象外）
    const RATE = { 0: 0, 1: 10, 2: 3, 3: 6, 4: 2.8, 5: 5, 8: 8 }, taxClass = code => { const s3 = (String(code ?? '').trim() ? String(code) : '141').padStart(3, ' ').replace(/ /g, '0'), rate = RATE[s3[2]] || 0, taxable = rate > 0 && [1, 4, 5, 6].includes(Number(s3[1])) && s3 !== '041' && !(s3[0] === '0' && [4, 5, 6].includes(Number(s3[1])));   /* 仕入の 1 桁目空白は非課税（2026-11-24 打合せ No.16） */ return { kind: !taxable ? 'out' : s3[0] === '1' ? 'in' : 'ex', rate }; };
    const num = v => Number(String(v || '').replace(/[,，\s]/g, '')) || 0;
    // 登録画面と詳細（R：登録済みの伝票）は同じ様式。詳細は値を入れて全項目を入力不可にする（2026-10-29）
    const form = (R, edit = false) => modal({ title: R ? `${R.no} の詳細` : payable ? '定時請求データ入力' : '小口現金出納登録', submit: R && !edit ? '' : edit ? '更新' : payable ? '登録' : '登録する', wide: true, headExtra: payable ? `<label class="field"><span>組織</span>${deptSel}</label>` /* 組織は表題の右（2026-11-25 ユーザー指示） */ : '', sample: R ? false : payable ? f => { const vs = active('vendors'); if (vs.length && !vendorName(f.vendor.value)) { f.vendor.value = vs[Math.floor(Math.random() * vs.length)].code; f.vendor.dispatchEvent(new Event('input', { bubbles: true })); } f.total.value = $('#hw-total').textContent.replace(/[^\d-]/g, ''); f.total.dispatchEvent(new Event('input', { bubbles: true })); } : f => { const el = f.querySelector('#ex-lines tbody tr [name=lvendor]'), vs = active('vendors'); if (el && vs.length && !vendorName(el.value)) { el.value = vs[Math.floor(Math.random() * vs.length)].code; el.dispatchEvent(new Event('input', { bubbles: true })); } }, body: `${head}${lineGrid('ex-lines', payable ? hwCols : cols, R ? R.lines.map(() => ({})) : payable ? [{}, {}, {}, {}] /* 定時請求は現行どおり 4 行（［＋ 行追加］で増やせる。2026-11-20） */ : Array.from({ length: 8 }, () => ({})) /* 小口現金出納登録は 8 行（2026-11-23 内部会議 No.12、ユーザー指示） */)}${sumBar}
      `,
      onOpen: () => { const g = $('#ex-lines'), f = $('#modal-body'); if (payable && !R) previewDocNo(f.querySelector('[name=docNo]'), 'payable', f.querySelector('[name=date]'));
        const recalc = () => {
          lineTotal('ex-lines'); if (!payable) return;
          const t = { out: 0, in: 0, ex: 0 }; let calc = 0;
          $$('#ex-lines tbody tr').forEach(tr => { const a = num(tr.querySelector('[name=amount]')?.value), c = taxClass(tr.querySelector('[name=taxCode]')?.value); t[c.kind] += a; if (c.kind === 'ex') calc += Math.sign(a) * Math.floor(Math.abs(a) * c.rate / 100); });
          const ext = f.querySelector('[name=extTax]'); if (!ext.dataset.manual) ext.value = calc;
          const total = t.out + t.in + t.ex + num(ext.value), head = f.querySelector('[name=total]').value.trim();
          $('#hw-out').textContent = yen(t.out); $('#hw-in').textContent = yen(t.in); $('#hw-ex').textContent = yen(t.ex); $('#hw-total').textContent = yen(total);
          $('#hw-check').innerHTML = !head ? '<span class="muted">合計金額を入力してください</span>' : num(head) === total ? '<span class="check-ok">合計金額と一致</span>' : `<span class="check-ng">明細の合計が合計金額より ${yen(Math.abs(num(head) - total))} 円${num(head) > total ? '少ない' : '多い'}${t.in && num(head) > total ? '（内税の明細は金額に消費税を含む）' : ''}</span>`; // 2026-11-06 ユーザー指摘：差の向きが分からない
          // 繰延最低限度額は合計金額で判定（未入力なら明細の合計）。登録時に合計金額＝明細の合計を確認するのでサーバと同じ結果になる
          f.dataset.total = head ? num(head) : total; f._terms?.();
          return total;
        };
        const names = tr => { const n = tr.querySelector('.hw-names'), an = tr.querySelector('[data-accname]'); if (!n && !an) return; const acc = masters.accounts.find(a => a.code === tr.querySelector('[name=account]').value), sub = active('subaccounts').find(x => x.account === acc?.code && x.code === tr.querySelector('[name=sub]').value); 
          // 上段は科目名・内訳名、下段の摘要名は手入力（小口現金も定時請求と同じ）
          if (an) { an.textContent = acc?.name || ''; tr.querySelector('[data-subname]').textContent = sub?.name || ''; return; }
          n.textContent = acc ? `${acc.name}${sub ? '　' + sub.name : ''}` : '科目を選択'; };
        // 支払先コードを入れたら業者名を表示、空欄なら支払先名の手入力欄を出す（2026-11-03）
        const vname = tr => { const el = tr.querySelector('[name=lvendor]'), s = tr.querySelector('[data-vname]'), inp = tr.querySelector('[name=lpayee]'); if (!el || !s) return; const t = el.value.trim(), nm = vendorName(t); s.innerHTML = !t ? '' : nm ? esc(nm) : '<span class="check-ng">該当なし</span>'; if (inp) inp.hidden = !!t; };
        g.addEventListener('input', e => { if (e.target.name === 'lvendor') vname(e.target.closest('tr')); if (e.target.name === 'memoCode') { const tr = e.target.closest('tr'); tekiyoFill(e.target, tr.querySelector('[name=lmemo]')); if (payable) memoCodeKind(e.target); } });
        g.addEventListener('change', e => { if (e.target.name === 'lmemo') { const ce = e.target.closest('tr').querySelector('[name=memoCode]'); tekiyoGuess(e.target, ce, !payable, payable); if (payable) memoCodeKind(ce); } if (e.target.name === 'lpayee') vendorGuess(e.target, e.target.closest('tr').querySelector('[name=lvendor]')); });   // 摘要名・支払先名の手入力 → コード（2026-11-23）
        if (payable) {
          $('#ex-lines-total')?.parentElement && ($('#ex-lines-total').parentElement.hidden = true);
          // 支払予定日は業者マスタの支払繰延区分から計算し、手入力で修正できる（D-044。2026-11-12 結合テスト IT-12）。
          // 手で直した日（dataset.manual）は合計金額が変わっても上書きしない。業者・締切日を変えたら計算し直す
          const due = f.querySelector('[name=due]');
          const manual = () => { due.dataset.manual = due.value ? '1' : ''; };
          due.addEventListener('input', manual); due.addEventListener('change', manual);
          const terms = () => { const code = f.querySelector('[name=vendor]').value.trim(), v = (masters.vendors || []).find(x => x.code === code), t = vendorTerms(v, f.querySelector('[name=date]').value, num(f.dataset.total || 0));
            $('#hw-vname').innerHTML = !code ? '' : v ? esc(v.name) : '<span class="check-ng">該当なし</span>'; $('#hw-vname').title = v ? v.name : '';   /* 欄に入らない業者名は … で省略し、マウスを重ねると全体（2026-11-25） */
            $('#ex-defer').textContent = v ? t.label : '業者コードを入力すると業者マスタから表示'; if (!due.dataset.manual) due.value = v && t.due ? t.due : ''; };
          const reterms = () => { due.dataset.manual = ''; terms(); };
          f._terms = terms; f.querySelector('[name=vendor]').addEventListener('input', reterms); f.querySelector('[name=vendor]').addEventListener('change', reterms); f.querySelector('[name=date]').addEventListener('change', reterms);
          const ext = f.querySelector('[name=extTax]'); ext.addEventListener('input', () => { ext.dataset.manual = ext.value.trim() === '' ? '' : '1'; recalc(); });
          f.querySelector('[name=total]').addEventListener('input', recalc);
        }
        g.addEventListener('change', e => { if (e.target.name === 'account') { const tr = e.target.closest('tr'), acc = masters.accounts.find(a => a.code === e.target.value); tr.querySelector('[name=sub]').innerHTML = '<option value="">（なし）</option>' + options(active('subaccounts').filter(s => s.account === e.target.value), ''); if (acc?.tax && meta.taxCodes.some(t => t.code === acc.tax)) { tr.querySelector('[name=taxCode]').value = acc.tax; tax3Sync(tr); } }
          if (e.target.name === 'taxCode') tax3Sync(e.target.closest('tr'));
          if (['account', 'sub'].includes(e.target.name)) names(e.target.closest('tr')); recalc(); });
        g.addEventListener('input', recalc); g.addEventListener('click', () => setTimeout(recalc)); recalc();
        if (R) showDoc(R, f, edit); },
      onSubmit: async v => {
        const lines = readLines('ex-lines').map(({ lvendor, lpayee, ...l }) => ({ ...l, memo: l.lmemo, ...(payable ? {} : { vendor: String(lvendor || '').trim(), payee: String(lvendor || '').trim() ? '' : String(lpayee || '').trim() }) }));
        let total, extTax;
        if (payable) {
          const raw = String(v.total || '').replace(/[,，\s]/g, ''); if (!raw) throw Error('合計金額を入力してください');
          total = Number(raw); if (!Number.isInteger(total)) throw Error('合計金額は整数で入力してください');
          extTax = num(v.extTax);
          const t = lines.reduce((n, l) => n + num(l.amount), 0) + extTax;
          if (total !== t) throw Error(`合計金額（${yen(total)}円）と明細の合計（対象外＋内税＋外税＋外税消費税 ${yen(t)}円）が一致しません`);
        }
        const body = { kind, date: v.date, dept: v.dept, vendor: v.vendor, payee: v.payee, due: v.due, memo: v.memo, total, extTax, lines };
        if (edit && R.lineNo) { if (lines.filter(l => l.account || l.amount).length !== 1) throw Error('行ごとの修正では 1 行だけ入力してください'); await post('/api/expenses/line', { id: R.id, line: R.lineNo, data: lines.find(l => l.account || l.amount) }); toast(`${R.no} を更新しました（仕訳 E01 を作り直しました）`); render(); return; }
        if (edit) { const r = await post('/api/expenses/update', { ...body, id: R.id }); toast(`${r.no} を更新しました${r.due ? '・支払予定日 ' + r.due : ''}`); render(); return; }   // 「（仕訳 D01 を作り直しました）」は出さない（2026-11-24 ユーザー指示。仕訳は定時請求計上で作る）
        const r = await post('/api/expenses', body);
        toast(`${r.no}${r.docs > 1 ? `（支払先ごとに ${r.docs} 伝票）` : ''} を登録しました${r.due ? '・支払予定日 ' + r.due : ''}${payable ? '' /* 定時請求は「（仕訳 D01）」を出さない（2026-11-24 ユーザー指示） */ : '（仕訳 E01）'}`); render(); } });
    A.new = () => form();
    const revBtn = r => (r && canWrite() && r.status === 'POSTED' && !r.paid ? `<button type="button" class="danger" data-act="rev" data-id="${r.id}" data-no="${esc(r.no)}">取消</button>` : '');
    // 定時請求：一覧のボタンは［詳細］だけ。修正できる伝票（計上済・支払なし）は詳細の画面で入力でき［取消］［更新］を出す（2026-11-18 ユーザー指示）
    // 2026-11-21 ユーザー指示：計上は「定時請求計上」で行うため、ここは照会・更新だけ（［取消］は出さない）
    A.detail = d => { const r = list.find(x => x.id === Number(d.id)), ok = payable && !!revBtn(r); form(r, ok); if (!payable) footFirst(revBtn(r));
      if (payable && !ok) { const b = $('#modal-body'); document.querySelectorAll('#dialog .modal-head-extra select').forEach(e => { e.disabled = true; }); b.querySelectorAll('input, select, textarea').forEach(e => { e.disabled = true; }); b.querySelectorAll('button').forEach(e => { e.style.display = 'none'; }); b.querySelectorAll('label.field > small').forEach(e => { e.hidden = true; }); } };   // 修正できない伝票（支払あり等）は照会だけ。入力の説明（「修正可」等）も出さない（2026-11-20）
    A.edit = d => { const r = list.find(x => x.id === Number(d.id)); form(r, true); if (!payable) footFirst(revBtn(r)); };
    const showDoc = (R, f, edit) => {
      const set = (el, v, ev = 'change') => { if (!el) return; if (el._flatpickr) el._flatpickr.setDate(v || '', false); el.value = v ?? ''; el.dispatchEvent(new Event(ev, { bubbles: true })); };
      const q = n => f.querySelector(`[name=${n}]`);
      set(q('date'), R.date); set(q('dept') || $('#dialog .modal-head [name=dept]'), R.dept);
      const deptOut = f.querySelector('#ex-dept'); if (deptOut) deptOut.textContent = deptLabel(R.dept || undefined);
      const docNo = f.querySelector('[name=docNo]'); if (docNo) docNo.value = R.no;   // 請求No は表示しない（11/04 打合せ No.12）
      if (payable) { set(q('vendor'), R.vendor); set(q('due'), R.due, 'input'); set(q('total'), R.amount, 'input'); }
      $$('#ex-lines tbody tr').forEach((tr, i) => { const l = R.lines[i], t = n => tr.querySelector(`[name=${n}]`);
        // 行に支払先が無い旧データ（伝票の見出しに支払先）は見出しの業者・支払先を出す。自由入力の支払先は名称だけ
        if (!payable) { set(t('lvendor'), l.vendor || (!l.payee && R.vendor) || '', 'input'); if (!t('lvendor').value) set(t('lpayee'), l.payee || R.payee || '', 'input'); } set(t('account'), l.account); set(t('sub'), l.sub); set(t('taxCode'), l.taxCode);
        set(t('amount'), taxClass(l.taxCode).kind === 'ex' ? l.net : l.amount, 'input'); set(t('memoCode'), l.memoCode, 'input'); set(t('lmemo'), l.memo, 'input'); });
      if (payable) { const ext = q('extTax'); ext.dataset.manual = '1'; set(ext, R.lines.filter(l => taxClass(l.taxCode).kind === 'ex').reduce((n, l) => n + l.tax, 0), 'input'); }
      // 値を入れ終えてから（候補入力の欄は後から作られるため次の順番で）全項目を入力不可にし、行追加・行削除を隠す
      if (!edit) setTimeout(() => { $('input, select, textarea', f).forEach(el => (el.disabled = true)); $$('[data-line]', f).forEach(b => (b.style.display = 'none')); });
      if (edit && R.lineNo) setTimeout(() => { const dt = q('date'); if (dt) { dt.disabled = true; dt.title = '支払日は伝票（同じ支払日の行）共通のため、変えるときは行を削除して登録し直してください'; } $$('[data-line]', f).forEach(b => (b.style.display = 'none')); });
    };
    // 小口現金は逆仕訳を作らず伝票と仕訳を削除（2026-11-03）。定時請求は従来どおり逆仕訳
    A.rev = d => confirmBox('伝票の取消', `${d.no} を取消します（伝票を削除）。自動仕訳（${payable ? 'D01' : 'E01'}）も削除し、逆仕訳は計上しません。`, () => post('/api/expenses/reverse', { id: Number(d.id) }).then(() => { toast('取消しました'); render(); }), '取消する');
    A.lines = d => { const r = list.find(x => x.id === Number(d.id)); modal({ title: `${r.no} の明細`, wide: true, body: table([{ label: '行', value: l => l.no }, { label: '科目', value: l => `${l.account} ${l.accountName}` }, { label: '内訳', value: l => (l.sub ? `${l.sub} ${l.subName}` : '') },
      ...(payable ? [] : [{ label: '支払先', value: l => l.payee }]), { label: '処税率', value: l => taxLabel(l.taxCode) }, { label: payable ? '金額' : '支払額', num: 1, value: l => yen(l.amount) }, { label: 'うち消費税', num: 1, value: l => yen(l.tax) }, { label: '摘要', value: l => [l.memoCode, l.memo].filter(Boolean).join(' ') /* 摘要コード＋摘要名を 1 列に（2026-11-23 ユーザー指示） */ }], r.lines) }); };
    // 定時請求一覧は入力した明細の行ごとに 1 行（11/24 打合せ No.17「明細画面は入力単位で行を出し、修正は上書き」）。伝票の項目（伝票No・締切日・業者・支払予定日・状態・［詳細］）は伝票の 1 行目だけに出す。修正は［詳細］で伝票ごと上書き
    const d1 = f => r => (r.first ? f(r) : ''), Lof = r => r.L || r;
    const cols2 = [{ label: '伝票No', value: d1(r => r.no) }, { label: payable ? '締切日' : '支払日', value: d1(r => r.date) }, ...(payable ? [{ label: '業者', clipW: 11, tip: 1, value: d1(r => (r.vendor ? `${r.vendor} ${r.vendorName}` : r.vendorName)) /* コード＋業者名（2026-11-20 ユーザー指示） */ }, { label: '支払予定日', value: d1(r => r.due) }] : [{ label: '支払先', value: d1(r => r.payee) }]),
      { label: '科目・内訳', html: r => `${esc(Lof(r).account)} ${esc(Lof(r).accountName || '')}${Lof(r).sub ? `／${esc(Lof(r).sub)} ${esc(Lof(r).subName || '')}` : ''}` }, payable ? { label: '処税率', narrow: 1, html: r => `<span title="${esc(taxLabel(Lof(r).taxCode))}">${esc(Lof(r).taxCode ?? '')}</span>` } /* 定時請求はコードだけ（名称はマウスを乗せると表示。横スクロールを出さない。2026-11-18 ユーザー指示） */ : { label: '処税率', clipW: 8, value: r => taxLabel(Lof(r).taxCode) }, { label: payable ? '金額' : '支払額', num: 1, value: r => yen(Lof(r).amount) }, // 小口現金は「支払額」（2026-11-03）
      /* 支払済・未払残高は入力時点では不要のため出さない（2026-11-20 ユーザー指示） */ { label: '摘要', clipW: payable ? 4 : undefined, narrow: payable, tip: payable, value: r => [Lof(r).memoCode, Lof(r).memo].filter(Boolean).join(' ') } /* 定時請求は 4 文字分で切り左右の余白も詰める（全文はマウスを乗せると表示。横スクロールを出さない。2026-11-18 ユーザー指示） */, { label: '状態', narrow: payable && isReviewer(), html: r => (r.first ? acctState(r) : '') }, ...(payable && isReviewer() ? [{ label: '支払状態', narrow: 1, html: d1(r => (r.status !== 'POSTED' ? '' : r.balance === 0 ? badge('支払済', 'green') : r.paid === 0 ? badge('未払', 'gray') : badge('一部支払', 'amber'))) }] : []), // 小口現金は登録＝現金で支払済み（2026-11-03 計上済→支払済）
      { label: '', html: d1(r => `<button class="mini" data-act="detail" data-id="${r.id}">詳細</button>`) }];
    const payRows = docs => docs.flatMap(r => (r.lines.length ? r.lines : [null]).map((L, i) => ({ ...r, L, first: i === 0 })));
    // 小口現金一覧（11/04 打合せ No.14）：入力した行ごとに 1 行で表示し、行ごとに［修正］［削除］（行どうしは独立。伝票No は 伝票No－行番号）
    const pettyRows = payable ? [] : list.filter(r => r.status !== 'REVERSED').flatMap(r => r.lines.map(L => ({ ...r, L })));
    const pettyTo = r => (r.L.vendor ? `${r.L.vendor} ${r.L.payee}` : r.L.payee || r.payee || '');
    // 小口現金の並べ替え（2026-11-20 ユーザー指示）：支払日・支払先（表示のとおりコード→名称）。同じなら伝票No－行番号
    const pettyNo = r => `${r.no}-${String(r.L.no).padStart(2, '0')}`;
    const PT_SORT_FNS = { date: (x, y) => jaCmp(x.date, y.date) || jaCmp(pettyTo(x), pettyTo(y)) || jaCmp(pettyNo(x), pettyNo(y)), to: (x, y) => jaCmp(pettyTo(x), pettyTo(y)) || jaCmp(x.date, y.date) || jaCmp(pettyNo(x), pettyNo(y)) };
    const colsP = [{ label: '伝票No', value: r => `${r.no}-${String(r.L.no).padStart(2, '0')}` }, { label: '支払日', value: r => r.date },
      { label: '支払先', clipW: 9, value: pettyTo }, { label: '科目・内訳', clipW: 8, value: r => `${r.L.account} ${r.L.accountName}${r.L.sub ? `／${r.L.sub} ${r.L.subName}` : ''}` },
      { label: '処税率', clipW: 4, value: r => taxLabel(r.L.taxCode) }, { label: '支払額', num: 1, value: r => yen(r.L.amount) }, { label: '摘要', value: r => [r.L.memoCode, r.L.memo].filter(Boolean).join(' ') /* 摘要コード＋摘要名を 1 列に（2026-11-23 ユーザー指示） */ },
      { label: '状態', html: acctState },   // 「支払済」→ 定時請求と同じく 計上済（会計連携の後）／未計上（2026-11-20 ユーザー指示）   // D-065：小口現金は登録＝支払済（取消済は一覧に出さない。2026-11-12 結合テスト IT-08）
      { label: '', html: r => canWrite() && r.status === 'POSTED' ? `<button class="mini" data-act="lineEdit" data-id="${r.id}" data-ln="${r.L.no}">詳細</button>` : '' }];
    const lineOf = d => { const R = list.find(x => x.id === Number(d.id)); return [R, R?.lines.find(l => l.no === Number(d.ln))]; };
    A.lineEdit = d => { const [R, L] = lineOf(d); if (!L) return toast('再表示してください', true); form({ ...R, no: `${R.no}-${String(L.no).padStart(2, '0')}`, lines: [L], lineNo: L.no }, true); footFirst(`<button type="button" class="danger" data-act="lineDel" data-id="${R.id}" data-ln="${L.no}">取消</button>`); };   // ［削除］は修正画面へ（2026-11-17 UI 統一）
    A.lineDel = d => { const [R, L] = lineOf(d); if (!L) return toast('再表示してください', true);
      confirmBox('行の取消', `${R.no}-${String(L.no).padStart(2, '0')}（${L.payee || ''} ${yen(L.amount)}円）を取消します。${R.lines.length === 1 ? '伝票の最後の行のため伝票ごと削除します。' : '同じ支払日の他の行はそのままです。'}自動仕訳（E01）を作り直します。`,
        () => post('/api/expenses/line', { id: R.id, line: L.no, remove: true }).then(() => { toast('取消しました'); render(); })); };
    // 定時請求一覧の並べ替え（2026-11-20 ユーザー指示）：業者（コード順）・支払予定日・支払状態（reviewer だけ。未払→一部支払→支払済→取消済）。同じボタンをもう一度で逆順。検索済みの結果を並べるだけ
    A.listSort = listSortAct;
    const payState = r => (r.status !== 'POSTED' ? 3 : r.balance === 0 ? 2 : r.paid === 0 ? 0 : 1);
    const PY_SORT_FNS = { vendor: (x, y) => jaCmp(x.vendor, y.vendor) || jaCmp(x.due, y.due) || jaCmp(x.no, y.no), due: (x, y) => jaCmp(x.due, y.due) || jaCmp(x.vendor, y.vendor) || jaCmp(x.no, y.no), pst: (x, y) => payState(x) - payState(y) || jaCmp(x.due, y.due) || jaCmp(x.no, y.no) };
    return page(payable ? '定時請求' : '小口現金出納登録', payable ? '業者からの請求（買掛金）を伝票＋明細で計上します（expense_document / expense_line、仕訳 D01）。' : '小口現金での経費支出を伝票＋明細で計上します（仕訳 E01）。',
      `${payable ? `<label class="small muted" style="display:inline-flex;align-items:center;gap:6px">締切日<input type="date" name="date" value="${esc(pdate)}" data-filter title="締切日"></label>` : monthInput('month', month)}${payable ? filterSelect('vendor', masters.vendors, q.vendor, 'すべての業者') : ''}${''/* ⇩CSV は機能一覧・決定事項台帳に根拠がないため出さない（2026-11-24 ユーザー指示） */}${canWrite() ? '<button class="primary" data-act="new">＋ 登録</button>' : ''}${payable ? '<a class="button" href="#payables/reports">定時請求入力明細表</a>' /* メニュー「定時請求入力明細表」を開く（2026-11-20 ユーザー指示） */ : '<a class="button" href="#cash/book">小口現金出納簿</a>' /* メニュー「小口現金出納簿」を開く（2026-11-20） */}`,
      `<section class="card glass" data-sub="list">${payable ? (list.length ? sortBarOf('payables', [['vendor', '業者'], ['due', '支払予定日'], ...(isReviewer() ? [['pst', '支払状態']] : [])]) : '') + table(cols2, payRows(sortedBy('payables', list, PY_SORT_FNS)), { rowClass: r => [r.status === 'REVERSED' ? 'reversed' : '', r.first ? 'grp-top' : ''].filter(Boolean).join(' ') }) : (pettyRows.length ? sortBarOf('petty', [['date', '支払日'], ['to', '支払先']]) : '') + table(colsP, sortedBy('petty', pettyRows, PT_SORT_FNS))}</section><div data-sub="${payable ? 'reports' : 'book'}">${payable ? payableReportsCard() : pettyReportsCard()}</div>`);
  };
}
// 定時請求計上（2026-11-21 ユーザー指示）：締切日を指定して［実行］。期間の未計上の定時請求に仕訳 D01 を作る（C-2 案 B：登録では作らない。支払は計上済みの伝票だけ）。実行は何度でもでき、確認・完了のメッセージは出さない。
// 実行した締切日は定時請求自動仕訳リスト（Excel）を出せる。会計連携済みの期間の締切日は実行できない
document.addEventListener('change', e => { if (e.target.id === 'ap-date' && /^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) go('payables', { date: e.target.value }); });
async function apPostView(q = {}) {
  const A = actions, d = await api('/api/ap-post?' + qs({ date: q.date || '' })), s = d.sel, run = d.run;
  A.apRun = async (_, btn) => { if (btn) btn.disabled = true; try { await post('/api/ap-post/run', { date: s.date }); await render({ fresh: true }); alertBox('', { ok: true, title: '定時請求計上を完了しました' }) /* 実行後に完了のポップアップ（2026-11-27 ユーザー指示） */; } catch (e) { toast(e.message, true); if (btn) btn.disabled = false; } };
  A.apXlsx = () => run && saveXlsx('/api/reports/journal-list?' + qs({ pattern: 'D01', from: s.from, to: s.to, format: 'xlsx' })).catch(e => toast(e.message, true));
  return page('定時請求', '', '', `<section class="card glass" data-sub="post"><div class="card-head"><h2>定時請求計上</h2></div>
    <div class="filters"><label class="field">締切日<input type="date" id="ap-date" value="${esc(s.date)}" style="width:160px"></label>
      ${canWrite() ? `<button class="primary" data-act="apRun" ${s.linked ? 'disabled title="会計連携済みの締切日は実行できません"' : ''}>実行</button>` : ''}<button data-act="apXlsx" ${run ? '' : 'disabled title="実行すると出力できます"'}>⇩ 定時請求自動仕訳リスト（Excel）</button></div>
    ${isUser01() ? '' : `<p class="small muted" style="margin-top:8px">対象は前月の同じ締日の翌日〜締切日（${esc(s.from)}〜${esc(s.to)}）です。［実行］は何度でもできます（漏れた伝票があれば押し直してください）。</p>`}
    ${isUser01() ? '' : `<p class="small ${run ? '' : 'muted'}" id="ap-status">${run ? `実行：${esc(run.at)}（${esc(run.by)}）　${run.slips}伝票` : '未実行'}${d.pending?.count ? `　／　<b>未計上 ${d.pending.count}伝票（${yen(d.pending.amount)} 円）</b>：［実行］で計上します。未計上の伝票は支払の対象になりません` : ''}${s.linked ? '　／　会計連携済み' : ''}</p>`}</section>`);
}
VIEWS.payables = async q => (route.sub === 'post' ? apPostView(q) : expenseView('PAYABLE')(q));
// 支払計上（2026-11-24 ユーザー指示）：定時請求計上と同じ形。締切日を指定して［実行］で期間の未計上の支払に仕訳 F01 を作る（支払の登録では作らない）。
// 実行した締切日は支払内訳自動仕訳リスト（Excel）を出せる。会計連携済みの期間の締切日は実行できない
document.addEventListener('change', e => { if (e.target.id === 'pp-date' && /^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) go('payments', { date: e.target.value }); });
async function payPostView(q = {}) {
  const A = actions, d = await api('/api/pay-post?' + qs({ date: q.date || '' })), s = d.sel, run = d.run;
  A.ppRun = async (_, btn) => { if (btn) btn.disabled = true; try { await post('/api/pay-post/run', { date: s.date }); await render({ fresh: true }); alertBox('', { ok: true, title: '支払計上を完了しました' }) /* 実行後に完了のポップアップ（2026-11-27 ユーザー指示） */; } catch (e) { toast(e.message, true); if (btn) btn.disabled = false; } };
  A.ppXlsx = () => run && saveXlsx('/api/reports/journal-list?' + qs({ pattern: 'F01', from: s.from, to: s.to, format: 'xlsx' })).catch(e => toast(e.message, true));
  return page('支払', '', '', `<section class="card glass" data-sub="post"><div class="card-head"><h2>支払計上</h2></div>
    <div class="filters"><label class="field">締切日<input type="date" id="pp-date" value="${esc(s.date)}" style="width:160px"></label>
      ${canWrite() ? `<button class="primary" data-act="ppRun" ${s.linked ? 'disabled title="会計連携済みの締切日は実行できません"' : ''}>実行</button>` : ''}<button data-act="ppXlsx" ${run ? '' : 'disabled title="実行すると出力できます"'}>⇩ 支払内訳自動仕訳リスト（Excel）</button></div>
    ${isUser01() ? '' : `<p class="small muted" style="margin-top:8px">対象は支払日が前月の同じ締日の翌日〜締切日（${esc(s.from)}〜${esc(s.to)}）の支払です。［実行］は何度でもできます（漏れた支払があれば押し直してください）。</p>`}
    ${isUser01() ? '' : `<p class="small ${run ? '' : 'muted'}" id="pp-status">${run ? `実行：${esc(run.at)}（${esc(run.by)}）　${run.slips}伝票` : '未実行'}${d.pending?.count ? `　／　<b>未計上 ${d.pending.count}件（${yen(d.pending.amount)} 円）</b>：［実行］で計上します` : ''}${s.linked ? '　／　会計連携済み' : ''}</p>`}</section>`);
}
VIEWS.cash = expenseView('PETTY_CASH');
// 入金計上（2026-11-27 ユーザー指示：他の計上の画面と同じ形）：締切日を指定して［実行］で期間の未計上の入金に仕訳 B01 を作る（入金の登録では作らない。同日ユーザー指示）。実行した締切日は入金自動仕訳リスト（Excel）を出せる
document.addEventListener('change', e => { if (e.target.id === 'rp-date' && /^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) go('receipts', { date: e.target.value }); });
async function rcPostView(q = {}) {
  const A = actions, d = await api('/api/rc-post?' + qs({ date: q.date || '' })), s = d.sel, run = d.run;
  A.rpRun = async (_, btn) => { if (btn) btn.disabled = true; try { await post('/api/rc-post/run', { date: s.date }); await render({ fresh: true }); alertBox('', { ok: true, title: '入金計上を完了しました' }) /* 実行後に完了のポップアップ（2026-11-27 ユーザー指示） */; } catch (e) { toast(e.message, true); if (btn) btn.disabled = false; } };
  A.rpXlsx = () => run && saveXlsx('/api/reports/journal-list?' + qs({ pattern: 'B01', from: s.from, to: s.to, format: 'xlsx' })).catch(e => toast(e.message, true));
  return page('入金', '', '', `<section class="card glass" data-sub="post"><div class="card-head"><h2>入金計上</h2></div>
    <div class="filters"><label class="field">締切日<input type="date" id="rp-date" value="${esc(s.date)}" style="width:160px"></label>
      ${canWrite() ? `<button class="primary" data-act="rpRun" ${s.linked ? 'disabled title="会計連携済みの締切日は実行できません"' : ''}>実行</button>` : ''}<button data-act="rpXlsx" ${run ? '' : 'disabled title="実行すると出力できます"'}>⇩ 入金自動仕訳リスト（Excel）</button></div>
    ${isUser01() ? '' : `<p class="small muted" style="margin-top:8px">対象は入金日が前月の同じ締日の翌日〜締切日（${esc(s.from)}〜${esc(s.to)}）の入金です。［実行］は何度でもできます（漏れた入金があれば押し直してください）。</p>`}
    ${isUser01() ? '' : `<p class="small ${run ? '' : 'muted'}" id="rp-status">${run ? `実行：${esc(run.at)}（${esc(run.by)}）　${run.slips}伝票` : '未実行'}${d.pending?.count ? `　／　<b>未計上 ${d.pending.count}件（${yen(d.pending.amount)} 円）</b>：［実行］で計上します` : ''}${s.linked ? '　／　会計連携済み' : ''}</p>`}</section>`);
}

// ----- 支払 -----
VIEWS.payments = async q => {
  const A = actions;
  if (route.sub === 'post') return payPostView(q);   // 小メニュー「支払計上」（2026-11-24）
  if (q.list === 'BANK') return journalListsView(q, true);   // 小メニュー「銀行別随時支払一覧表」
  A.misc = d => miscReport(d.kind, d.src).catch(e => toast(e.message, true));
  const month = q.month || thisMonth(), [list, open] = await Promise.all([api('/api/payments?' + qs({ month })), api('/api/expenses?' + qs({ kind: 'PAYABLE', open: 1 }))]);
  // 未払の定時請求も一覧に出す（2026-11-19 ユーザー指示）：計上日がこの月までで未払残高のある伝票。支払No は空、支払日の欄は支払予定日、支払額は未払残高
  const unpaid = open.filter(d => String(d.date).slice(0, 7) <= month).sort((a, b) => String(a.due || a.date).localeCompare(String(b.due || b.date)) || String(a.no).localeCompare(String(b.no)))
    .map(d => ({ unpaid: true, id: 'u' + d.id, no: '', date: d.due ? `予定 ${String(d.due).slice(0, 10)}` : '', vendor: d.vendor, vendorName: d.vendorName, amount: d.balance, docNo: d.no }));
  // 登録と修正は同じ画面（2026-11-08 ユーザー指示「一覧で、あれば修正、なければ新規」）。修正は元の支払を取り消して（逆仕訳）同じ業者で登録し直す（支払No は新しくなる。入金の修正と同じ）
  const pyForm = (old, vendor0 = '') => { const key = uuid(); let sum = null, open = []; const H = {}; modal({ title: old ? `支払内訳入力（修正）　${old.no}` : '支払の登録', wide: true, submit: old ? '更新' : '支払を登録', sample: !old, body: `<div class="py-form">${old?.exported ? `<p class="check-ng small">⚠ 支払 ${esc(old.no)} は全銀データ作成済みです（${esc(old.exported.slice(0, 16))}）。銀行へ送信済みなら振込の組戻しが必要です。修正すると元の支払を取り消して登録し直します。</p>` : old ? `<p class="small muted">修正すると支払 ${esc(old.no)} を取り消し（逆仕訳）、新しい支払No で登録し直します。</p>` : ''}<div class="form-grid">${field('業者', `<select name="vendor">${old ? options(masters.vendors.filter(x => x.code === old.vendor), old.vendor) : options(active('vendors'), vendor0, { blank: '選択してください' })}</select>`, { req: 1 }).replace('class="field', 'class="field py-w2')}
      ${field('支払日', `<input type="date" name="date" value="${esc(old ? String(old.date).slice(0, 10) : today())}">`, { req: 1 })}</div>
      ${/* 現行 HJW200 支払内訳入力の並び（2026-11-08）：支払内訳 → 支払合計 → 振込銀行 → 振込方法・手数料 → 支払銀行 → 前々々月〜前月の繰越。
           現金・小切手・手形は 10/19 打合せ「振込のみ」で置かない。立替金（相殺）は定時請求データ入力の明細（科目 1431、マイナス）で入力する（10/28 回答②）ので支払の画面では入力しない。
           前払金・その他は仕訳の実績（仕訳パターン分析 F-01〜F-03）にないため置かない（要確認） */ ''}
      <h3>支払内訳</h3><div class="form-grid py-stack">${field('振込', '<input id="py-bank" class="num" readonly value="0" tabindex="-1">')}${field('手数料', `<input name="fee" class="num" value="${old ? old.fee : 0}">`)}${field('安全協力費（差引）', `<input name="safety" class="num" value="${old ? old.safety : 0}">`)}${/* D-049（11/11 回答）：支払調整は支払内訳入力で振込金額を立替金に置き換える。残高の上限なし（現行 HJW200 どおり、2026-11-16）。仕訳 F01 貸方 1431 */ ''}${field('立替金（支払調整）', `<input name="offset" class="num" value="${old ? old.offset : 0}">`, { hint: '振込金額のうち立替金に置き換える額（構成員の出資金請求との相殺など）' })}${field('支払合計', '<input id="py-total" class="num" readonly value="0" tabindex="-1">')}</div><p id="py-advwarn" class="check-ng small" hidden></p>
      <div class="form-grid py-stack">${field('振込方法', `<select name="transferMethod">${options([{ code: '0', name: '電信' }, { code: '1', name: '文書' }], old?.transferMethod || '0', { label: x => `${x.code}: ${x.name}` })}</select>`)}${field('手数料', `<select name="feeKbn">${options([{ code: '0', name: 'とらない' }, { code: '1', name: 'とる' }], old ? old.feeKbn || (old.fee ? '1' : '0') : '0', { label: x => `${x.code}: ${x.name}` })}</select>`)}${field('支払銀行（支払元口座）', `<select name="bankCode">${options(active('banks'), old?.fromBank || active('banks')[0]?.code)}</select>`, { req: 1 }).replace('class="field', 'class="field py-w2')}</div>
      <div class="note" id="py-payee">振込銀行: -</div>${/* 振込銀行の表示は入力項目（振込方法・手数料・支払銀行）の下（2026-11-08 ユーザー指示） */ ''}
      <div${isUser01() ? ' hidden' : ''}>${/* user01 は出さない（支払残高の管理は今回やらない。2026-11-23 内部会議 No.20）。今回支の値は隠したまま使う（修正時は元の割当のまま） */ ''}<h3>繰越と今回支（月別）</h3><div id="py-carry"></div></div>
      </div>`,
    onOpen: f => {   // sum・open・H は onSubmit からも使う（2026-11-09 修正：onOpen の中だけで宣言していたため登録時に「sum is not defined」）
      // 現行 HJW200 の今回支（2026-11-08）：伝票は選ばず、月（前々々月以前／前々月／前月以降）ごとに今回支を入力する。
      // 登録時に、その月の未払の定時請求へ計上日の古い順に割り当てる（payment_allocation。帳票の繰越・未払残高はこれまでどおり）
      const num = x => Number(String(x ?? '').replace(/,/g, '')) || 0;
      const bucket = d => { const m = String(d.date || '').slice(0, 7); return !sum ? 2 : m <= sum.months[0] ? 0 : m === sum.months[1] ? 1 : 2; };
      const openOf = i => open.filter(d => bucket(d) === i).sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id - b.id);
      const nowVals = () => [0, 1, 2].map(i => num($(`#py-now${i}`)?.value));
      H.nowVals = nowVals; H.openOf = openOf;
      const recalc = () => {
        f.fee.disabled = f.feeKbn.value !== '1'; if (f.fee.disabled) f.fee.value = 0;
        const now = nowVals(), total = now[0] + now[1] + now[2];
        $('#py-total').value = yen(total); $('#py-bank').value = yen(total - num(f.fee.value) - num(f.safety.value) - num(f.offset.value));
        // 立替金が業者立替金の残高を超えたら赤で警告（登録はできる。2026-11-19 ユーザー指示）
        const adv = num(f.offset.value), aw = $('#py-advwarn'), over = !!sum && adv > 0 && adv > (sum.advance || 0);
        if (aw) { aw.hidden = !over; aw.textContent = over ? `⚠ 立替金（${yen(adv)}円）が業者立替金の残高（${yen(sum.advance || 0)}円）を超えています。このまま登録できます。` : ''; }
        if ($('#py-nowsum')) { $('#py-nowsum').textContent = yen(total); $('#py-diff').textContent = yen(sum.buckets.reduce((n, x) => n + x.carry, 0) - total); }
        [0, 1, 2].forEach(i => { const x = $(`#py-now${i}`), ds = openOf(i), neg = ds.reduce((n, d) => n + Math.min(Number(d.balance), 0), 0); if (x) x.classList.toggle('check-ng', now[i] > ds.reduce((n, d) => n + Number(d.balance), 0) || (now[i] !== 0 && now[i] < neg) || (now[i] < 0 && !neg)); }); };
      const drawCarry = () => {
        if (!sum) { $('#py-carry').innerHTML = f.vendor.value ? '<p class="check-ng small">繰越を取得できません</p>' : '<p class="muted small">業者を選択してください</p>'; return recalc(); }
        const b = sum.buckets, row = (l, g) => `<tr><th>${l}</th>${[0, 1, 2].map(i => `<td class="num">${yen(g(i))}</td>`).join('')}<td class="num">${yen(g(0) + g(1) + g(2))}</td></tr>`;
        // 今回支の初期値：新規＝その月の未払残高、修正＝元の支払の割当をその月で合計
        const init = i => (old ? openOf(i).reduce((n, d) => n + (old.allocations.find(a => a.expenseId === d.id)?.amount || 0), 0) : openOf(i).reduce((n, d) => n + Number(d.balance), 0));
        $('#py-carry').innerHTML = `<div class="table-wrap"><table><thead><tr><th></th><th class="num">前々々月以前（${sum.months[0]}）</th><th class="num">前々月（${sum.months[1]}）</th><th class="num">前月以降（${sum.months[2]}〜）</th><th class="num">合計</th></tr></thead><tbody>${row('請求額', i => b[i].billed + (b[i].before || 0))}${row('支払済', i => b[i].paid)}${row('繰越額', i => b[i].carry)}
          <tr><th>今回支</th>${[0, 1, 2].map(i => `<td class="num py-nowcell"><input id="py-now${i}" class="num" value="${init(i)}"${openOf(i).length ? '' : ' disabled'}></td>`).join('')}<td class="num" id="py-nowsum"></td></tr></tbody>
          <tfoot><tr><th colspan="4" style="text-align:right">差引支払（繰越額－今回支）</th><td class="num" id="py-diff"></td></tr></tfoot></table></div><p class="muted small" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">請求額は計上月で集計（前々々月以前は過去の未払を含む）・支払済はこの支払を除く・今回支は古い伝票から割当（価格調整のマイナスは先に全額）</p>`;
        [0, 1, 2].forEach(i => { const x = $(`#py-now${i}`); if (x) x.oninput = recalc; }); recalc(); };
      f.feeKbn.onchange = recalc; f.fee.oninput = recalc; f.safety.oninput = recalc; f.offset.oninput = recalc;
      f.date.onchange = () => { if (f.vendor.value) f.vendor.onchange(true); };
      f.vendor.onchange = async keepBank => {
      const v = masters.vendors.find(x => x.code === f.vendor.value); $('#py-payee').textContent = v?.bank ? `振込銀行: ${v.bank}-${v.branch} ${({ 1: '普通', 2: '当座', 4: '貯蓄' })[v.accountType] || ''} ${v.account} ${v.holder}` : '振込銀行: 未登録（マスタ管理で登録できます）';
      // 支払銀行の初期値は業者マスタの振込元口座（新規のとき）
      if (!old && keepBank !== true && v?.payBank && [...f.bankCode.options].some(o => o.value === v.payBank)) f.bankCode.value = v.payBank;
      sum = f.vendor.value && f.date.value ? await api('/api/payments/summary?' + qs({ vendor: f.vendor.value, date: f.date.value, payment: old?.id || '' })).catch(() => null) : null;
      open = f.vendor.value ? await api('/api/expenses?' + qs({ kind: 'PAYABLE', vendor: f.vendor.value, open: 1, payment: old?.id })) : [];
      drawCarry(); };
      drawCarry(); if (old || f.vendor.value) f.vendor.onchange(); },
    onSubmit: async v => {
      if (!sum) throw Error('業者・支払日を選択してください');
      const now = H.nowVals(), allocations = [];
      for (const i of [0, 1, 2]) {
        let rest = now[i]; const docs = H.openOf(i), bal = docs.reduce((n, d) => n + Number(d.balance), 0), label = ['前々々月以前', '前々月', '前月以降'][i];
        // 価格調整（マイナスの請求、D-041）：今回支を入れた月は、その月のマイナスの請求を先に全額充当し、残りをプラスの請求へ古い順に割り当てる
        const neg = docs.filter(d => Number(d.balance) < 0), negSum = neg.reduce((n, d) => n + Number(d.balance), 0);
        if (!rest) continue;
        if (rest > bal) throw Error(`今回支（${label}）が未払残高 ${yen(bal)} を超えています`);
        if (rest < Math.min(negSum, 0) || (rest < 0 && !negSum)) throw Error(`今回支（${label}）が${negSum ? `価格調整（マイナス）の合計 ${yen(negSum)}` : '0'} を下回っています`);
        for (const d of neg) { allocations.push({ expenseId: d.id, amount: Number(d.balance) }); rest -= Number(d.balance); }
        for (const d of docs.filter(x => Number(x.balance) > 0)) { if (rest <= 0) break; const a = Math.min(rest, Number(d.balance)); allocations.push({ expenseId: d.id, amount: a }); rest -= a; }
      }
      if (!allocations.length) throw Error('今回支を入力してください');
      if (allocations.reduce((n, a) => n + a.amount, 0) <= 0) throw Error('今回支の合計が0以下です（価格調整のマイナスは、同じ業者のプラスの請求と一緒に支払ってください）');
      if (old) { const r = await post('/api/payments/update', { ...v, id: old.id, force: !!old.exported, allocations, idempotencyKey: key }); toast(`支払 ${old.no} を取り消し、${r.no} で登録し直しました`); return render(); }
      const r = await post('/api/payments', { ...v, allocations, idempotencyKey: key }); toast(`支払 ${r.no} を登録しました`); /* 仕訳は支払計上で作る（2026-11-24） */ render(); } }); };
  // 支払は［＋ 支払登録］で手入力せず、支払データ作成（全銀）のときに未払から自動作成する（2026-11-19 ユーザー指示：現行 HJW200 の流れ）。画面では［詳細］で修正だけ
  A.newFor = d => (isUser01() ? undefined : pyForm(null, d.vendor));   /* user01 は［支払］ボタンを出さない（2026-11-20） */   // 未払の行の［支払］・行クリック → その業者で新規の支払登録（2026-11-19 ユーザー指示「다시 붙여줘요」で復活）
  A.edit = d => { const p = list.find(r => String(r.id) === String(d.id)); if (p) { pyForm(p); footFirst(`<button type="button" class="danger" data-act="rev" data-id="${p.id}" data-no="${esc(p.no)}" data-exported="${esc(p.exported || '')}">取消</button>`); } };
  // 取消済の支払の［詳細］：照会のみ（入力欄はすべて入力不可、ボタンは［閉じる］だけ。2026-11-23 ユーザー指示）
  A.view = d => { const p = list.find(r => String(r.id) === String(d.id)); if (!p) return; const ro = (l, v, n) => field(l, `<input value="${esc(v)}"${n ? ' class="num"' : ''} disabled>`);
    modal({ title: `支払内訳（照会）　${p.no}`, wide: true, submit: '', body: `<p class="small check-ng">この支払は取消済です（照会のみ）</p>
      <div class="form-grid">${ro('支払日', p.date)}${ro('業者', `${p.vendor} ${p.vendorName || ''}`)}${ro('支払元', nameOf('banks', p.fromBank) || p.fromBank)}${ro('振込方法', p.transferMethod === '1' ? '1 文書' : '0 電信')}${ro('振込先', p.payee ? `${p.payee.bank}-${p.payee.branch} ${p.payee.account}` : '未登録')}</div>
      <h3>支払内訳</h3><div class="form-grid">${ro('振込', yen(p.amount), 1)}${ro('手数料', yen(p.fee), 1)}${ro('安全協力費（差引）', yen(p.safety), 1)}${ro('立替金（支払調整）', yen(p.offset), 1)}${ro('支払合計', yen(p.amount + p.fee + p.safety + p.offset), 1)}</div>
      <h3>対象伝票</h3>${table([{ label: '定時請求No', value: a => a.no }, { label: '今回支', num: 1, value: a => yen(a.amount) }], p.allocations)}` }); };
  A.rev = d => confirmBox('支払の取消', d.exported ? `⚠ 支払 ${d.no} は全銀データ作成済みです（${d.exported.slice(0, 16)}）。銀行へ送信済みなら振込の組戻しが必要です。それでも取消し、逆仕訳を計上しますか？` : `支払 ${d.no} を取消し、逆仕訳を計上します。`, () => post('/api/payments/reverse', { id: Number(d.id), force: !!d.exported }).then(() => { toast('取消しました'); render(); }), '取消する');
  A.prep = d => paymentReport(d.kind).catch(e => toast(e.message, true)); A.zengin = () => zenginDialog().catch(e => toast(e.message, true));
  A.tlSearch = () => miscReport('transfer-list', 'tl', 'tl-result').catch(e => toast(e.message, true));
  A.tlSort = () => { tlSort = { k: 'code', dir: tlSort.k ? -tlSort.dir : 1 }; A.tlSearch(); };   // 振込先一覧の並べ替え：業者（2026-11-20 ユーザー指示）   // 振込先一覧：［検索］は画面に表示、［Excel］は出力（2026-11-19 ユーザー指示）
  // 状態で絞り込み（2026-11-19 ユーザー指示）：未払（定時請求）・計上済・取消済
  // user01 は未払の行を出さない（2026-11-20 ユーザー指示）
  const PY_ST = [...(isUser01() ? [] : [{ code: 'unpaid', name: '未払' }]), { code: 'POSTED', name: '計上済' }, { code: 'REVERSED', name: '取消済' }];
  const shown = [...(isUser01() ? [] : unpaid), ...list].filter(r => !q.status || (q.status === 'unpaid' ? r.unpaid : !r.unpaid && r.status === q.status));
  // 並べ替え：支払日順・業者順（2026-11-20 ユーザー指示）。同じ支払日は業者→支払No、同じ業者は支払日→支払No
  A.listSort = listSortAct;
  const pyDay = r => String(r.date || '').replace(/^予定\s*/, '');   // 未払の行は「予定 日付」→ 日付で比べる
  const pyRows = sortedBy('pays', shown, { date: (x, y) => jaCmp(pyDay(x), pyDay(y)) || jaCmp(x.vendor, y.vendor) || jaCmp(x.no, y.no), vendor: (x, y) => jaCmp(x.vendor, y.vendor) || jaCmp(pyDay(x), pyDay(y)) || jaCmp(x.no, y.no) });
  return page('支払', '定時請求（買掛金）の支払の一覧です。支払はメニュー「支払データ作成（全銀）」で支払日・振込元口座の未払から自動作成し、立替金・手数料・安全協力費は［詳細］の支払内訳入力（修正）で直します（現行 HJW200）。未払の行の［支払］で業者ごとに登録することもできます。', `${monthInput('month', month)}<select name="status" data-filter>${options(PY_ST, q.status || '', { blank: 'すべての状態', label: r => r.name })}</select>${''/* ⇩CSV は機能一覧・決定事項台帳に根拠がないため出さない（2026-11-24 ユーザー指示） */}`,
    `<section class="card glass" data-sub="list">${shown.length ? sortBarOf('pays', [['date', '支払日'], ['vendor', '業者']]) : ''}${table([{ label: '支払No', value: r => r.no }, { label: '支払日', value: r => r.date }, { label: '業者', value: r => [r.vendor, r.vendorName].filter(Boolean).join(' ') }, { label: '支払額', num: 1, value: r => yen(r.amount) }, { label: '支払元', value: r => (r.unpaid ? '' : nameOf('banks', r.fromBank)) }, { label: '振込方法', value: r => (r.unpaid ? '' : r.transferMethod === '1' ? '1 文書' : '0 電信') },
      { label: '振込先', value: r => (r.unpaid ? '' : r.payee ? `${r.payee.bank}-${r.payee.branch} ${r.payee.account}` : '未登録') }, { label: '対象伝票', value: r => (r.unpaid ? r.docNo : r.allocations.map(a => a.no).join(', ')) }, { label: '状態', html: r => (r.unpaid ? badge('未払', 'amber') : status(r.status)) },
      { label: '', html: r => !canWrite() ? '' : r.unpaid ? (isUser01() ? '' : `<button class="mini primary" data-act="newFor" data-vendor="${esc(r.vendor)}">支払</button>`) : r.status === 'POSTED' ? `<button class="mini" data-act="edit" data-id="${r.id}">詳細</button>` : r.status === 'REVERSED' ? `<button class="mini" data-act="view" data-id="${r.id}">詳細</button>` /* 取消済は照会のみ（2026-11-23 ユーザー指示） */ : '' }], pyRows, { rowClass: r => r.status === 'REVERSED' ? 'reversed' : r.unpaid && canWrite() ? 'row-link' : '', rowAttr: r => r.unpaid && canWrite() ? `data-act="newFor" data-vendor="${esc(r.vendor)}" title="クリックでこの業者の支払を登録"` : '' })}</section><div data-sub="zengin">${paymentZenginCard()}</div><div data-sub="reports">${paymentReportsCard()}</div><div data-sub="transfer">${miscCard('振込先一覧', '業者マスタの振込サイクル（15日／月末）・振込元口座・振込先口座（10/19 打合せ）', `<label class="field">支払予定日（まで）<input type="date" id="tl-to" value="${today()}"></label>`, '<button class="primary" data-act="tlSearch">検索</button><button data-act="misc" data-kind="transfer-list" data-src="tl">Excel</button>')}<div id="tl-result"></div></div>`);
};

// ③ 支払帳票（NO37 全銀データ・NO45〜48）
// 帳票は一覧を画面に出さない（2026-10-23）。データがあれば Excel を直接ダウンロード（2026-10-27）、0件のときだけ「データがありません」を出す
// 帳票の件数（通知書の枚数または明細の行数）
const reportCount = body => { const t = document.createElement('div'); t.innerHTML = body; return t.querySelectorAll('.notice-doc').length || [...t.querySelectorAll('tr')].filter(tr => tr.querySelector('td') && !tr.closest('thead, tfoot') && !tr.matches('.subtotal, .kb-group')).length; };
// 出力は Excel だけ：選択のポップアップを出さずにダウンロードする（2026-10-27。10/27 打合せ「請求書以外は全部 Excel」）
async function saveXlsx(href, body = null) { // body があれば POST（請求書：現場の指定が長くなるため）
  const res = await fetch(href, body ? { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session?.csrf || '' }, body: JSON.stringify(body) } : { cache: 'no-store' });
  if (!res.ok) throw Error((await res.json().catch(() => ({}))).error || `ダウンロードできません（HTTP ${res.status}）`);
  const cd = res.headers.get('Content-Disposition') || '', name = decodeURIComponent((cd.match(/filename\*=UTF-8''([^;]+)/) || [])[1] || '') || 'report.xlsx';
  const url = URL.createObjectURL(await res.blob()), a = document.createElement('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 2000);
  return name;
}
function reportConfirm(body, id, sub, buttons) {
  const t = document.createElement('div'); t.innerHTML = body;
  const docs = t.querySelectorAll('.notice-doc').length, n = reportCount(body);
  if (!n) { const e = t.querySelector('.empty'); return `<p><b>データがありません。</b>${sub ? `（${esc(sub)}）` : ''}</p>${e ? `<p class="muted small">${esc(e.textContent)}</p>` : ''}`; }
  return `<p>対象 <b>${n}</b> ${docs ? '件' : '行'}${sub ? `　<span class="muted small">${esc(sub)}</span>` : ''}</p><div class="filters" style="margin-top:10px">${buttons}</div><div id="${id}" hidden>${body}</div>`;
}
// 支払データ作成（全銀）と支払帳票は小メニューを分ける（2026-11-19 ユーザー指示：振込元口座は全銀データだけに使う）
function paymentZenginCard() {
  return `<section class="card glass"><div class="card-head"><h2>支払データ作成（全銀）</h2></div>
    <div class="filters"><label class="field">支払日<input type="date" id="zg-date" value="${today()}"></label>
      <label class="field">振込元口座<select id="pr-bank">${options(active('banks'), active('banks')[0]?.code)}</select></label>
      <button class="primary" data-act="zengin">支払データ作成（全銀）</button></div>
    </section>`;
}
function paymentReportsCard() {
  const lastDay = new Date(Date.UTC(+thisMonth().slice(0, 4), +thisMonth().slice(5, 7), 0)).toISOString().slice(0, 10);
  return `<section class="card glass"><div class="card-head"><h2>支払帳票</h2></div>
    <div class="filters"><label class="field">支払日／基準日<input type="date" id="pr-date" value="${today()}"></label><label class="field">期間（開始）<input type="date" id="pr-from" value="${thisMonth()}-01"></label><label class="field">期間（終了）<input type="date" id="pr-to" value="${lastDay}"></label></div>
    <div class="filters" style="margin-top:8px"><button data-act="prep" data-kind="vendor-payments">業者別支払内訳表</button>
      <button data-act="prep" data-kind="transfer-request">振込依頼書</button><button data-act="prep" data-kind="carryover">支払繰越一覧表</button><button data-act="prep" data-kind="notices">支払案内書</button></div>
    </section>`;
}
const acctText = p => (p ? `${esc(p.bank)}-${esc(p.branch)} ${esc(p.typeName)} ${esc(p.account)}` : '<span class="check-ng">振込先未登録</span>');
async function paymentReport(kind) {
  const date = $('#pr-date').value, from = $('#pr-from').value, to = $('#pr-to').value;
  const params = kind === 'vendor-payments' ? { from, to } : kind === 'carryover' ? { date, from, to } : { date };   // 繰越は期間も送る（照合シート、2026-11-20）
  const url = `/api/reports/payments/${kind}?${qs(params)}`, d = await api(url);
  let body = '';
  if (kind === 'vendor-payments') body = d.vendors.length ? d.vendors.map(v => `<h3 style="margin:10px 0 4px">${esc(v.vendor)} ${esc(v.name)}</h3>` + table([{ label: '支払日', value: r => r.date }, { label: '支払No', value: r => r.no }, { label: '支払方法', value: r => r.method },
    { label: '振込額', num: 1, value: r => yen(r.bank) }, { label: '手数料', num: 1, value: r => yen(r.fee) }, { label: '相殺（前払金・立替金）', num: 1, value: r => yen(r.offset) }, { label: '安全協力費', num: 1, value: r => yen(r.safety) }, { label: '支払額', num: 1, value: r => yen(r.paid) }, { label: '振込先', html: r => acctText(r.payee) }, { label: '対象伝票', value: r => r.docs }],
    v.rows, { foot: ['業者計', '', '', '', '', '', '', yen(v.total), '', ''] })).join('') + `<p class="right"><b>総合計 ${yen(d.total)} 円</b></p>` : '<div class="empty">期間内の支払はありません</div>';
  if (kind === 'transfer-request') body = d.groups.length ? `<p>依頼人: ${esc([].concat(d.company).join(' '))} ／ 振込指定日: <b>${esc(d.date)}</b></p>` + d.groups.map(g => `<h3 style="margin:10px 0 4px">振込元口座 ${esc(g.fromBank)} ${esc(g.fromBankName)}</h3>` + table([{ label: '業者CD', value: r => r.vendor }, { label: '業者名', value: r => r.name },
    { label: '振込銀行', html: r => r.payee ? esc(r.payee.bank) : '<span class="check-ng">未登録</span>' }, { label: '支店', value: r => r.payee?.branch || '' }, { label: '種目', value: r => r.payee?.typeName || '' }, { label: '口座番号', value: r => r.payee?.account || '' }, { label: '受取人', value: r => r.payee?.holder || '' }, { label: '金額', num: 1, value: r => yen(r.amount) }],
    g.rows, { foot: ['件数 ' + g.rows.length, '', '', '', '', '', '合計', yen(g.total)] })).join('') : '<div class="empty">この振込指定日の支払はありません</div>';
  if (kind === 'carryover') { const m = d.months, t = d.totals; body = `<p>基準日 <b>${esc(d.date)}</b> 時点の未払残高（定時請求の計上月で区分）</p>` + table([{ label: '業者', value: r => `${r.vendor} ${r.name}` }, { label: m.m3, num: 1, value: r => yen(r.m3) }, { label: m.m2, num: 1, value: r => yen(r.m2) }, { label: m.m1, num: 1, value: r => yen(r.m1) }, { label: m.m0, num: 1, value: r => yen(r.m0) },
    { label: '支払繰越合計', num: 1, value: r => yen(r.total) }, { label: '相殺繰越額', num: 1, value: r => yen(r.offset) }, { label: '差引繰越額', num: 1, value: r => yen(r.net) }], d.vendors, { empty: '未払残高はありません', foot: ['合計', yen(t.m3), yen(t.m2), yen(t.m1), yen(t.m0), yen(t.total), yen(t.offset), yen(t.net)] }); }
  if (kind === 'notices') { const m = d.months; body = d.notices.length ? d.notices.map(n => `<div class="notice-doc"><h3>支払案内書</h3><p><b>${esc(n.name)} 御中</b>（${esc(n.vendor)}）</p><p class="right">${esc(d.company.name)}<br>${esc(d.company.address)}　TEL ${esc(d.company.tel)}</p>
      <p>下記のとおりお支払いいたしましたのでご案内申し上げます。</p>
      <table><tr><th>支払日</th><th>支払合計額</th><th>振込額</th><th>振込手数料</th><th>振込先</th></tr><tr><td>${esc(d.date)}</td><td class="num">${yen(n.total)}</td><td class="num">${yen(n.bank)}</td><td class="num">${yen(n.fee)}</td><td>${acctText(n.payee)}</td></tr></table>
      ${table([{ label: '伝票No', value: x => x.no }, { label: '計上日', value: x => x.date }, { label: '摘要', value: x => x.memo }, { label: '請求額', num: 1, value: x => yen(x.gross) }, { label: '今回支払額', num: 1, value: x => yen(x.paid) }], n.docs)}
      <p class="small"><b>支払繰越（支払後の未払残高）</b></p><table><tr><th>${esc(m.m3)}</th><th>${esc(m.m2)}</th><th>${esc(m.m1)}</th><th>${esc(m.m0)}</th><th>合計</th></tr><tr><td class="num">${yen(n.carry.m3)}</td><td class="num">${yen(n.carry.m2)}</td><td class="num">${yen(n.carry.m1)}</td><td class="num">${yen(n.carry.m0)}</td><td class="num">${yen(n.carry.total)}</td></tr></table></div>`).join('')
    : '<div class="empty">この支払日の支払はありません</div>'; }
  if (reportCount(body)) { await saveXlsx(url + '&format=xlsx'); return toast(`${d.title} を Excel で出力しました`); } // 選択のポップアップは出さない（2026-10-27）
  modal({ title: `${d.title}`, body: reportConfirm(body, 'pr-body', d.sub || (d.from ? `${d.from} 〜 ${d.to}` : d.date || ''), '') });
}
async function zenginDialog(date = $('#zg-date').value, bank = $('#pr-bank').value) {
  const url = '/api/reports/zengin?' + qs({ date, bank });
  const [d, au] = await Promise.all([api(url), api('/api/payments/auto?' + qs({ date, bank }))]);
  // ① 未作成の支払（支払予定日がこの支払日以前の未払・振込元がこの口座の業者）→［支払を自動作成］ ② 作成済みの支払で全銀データ（2026-11-19 ユーザー指示：現行 HJW200 の流れ）
  actions.autoPay = async (_, btn) => { if (btn) btn.disabled = true;
    try { const r = await post('/api/payments/auto', { date, bank }); toast(`${r.created.length}業者の支払を作成しました（${r.created.map(x => x.no).join(' ')}、合計 ${yen(r.total)} 円）。立替金・手数料は支払の［詳細］で修正できます`); $("#dialog").close(); await render(); await zenginDialog(date, bank); }
    catch (e) { toast(e.message, true); if (btn) btn.disabled = false; } };
  const autoHtml = `<h3>① 支払の自動作成（未払 → 支払）</h3>${au.holiday ? `<p class="check-ng small">支払日 ${esc(date)} は休日です（翌営業日は ${esc(au.holiday)}）</p>` : ''}
    ${au.targets.length ? table([{ label: '業者', value: r => `${r.vendor} ${r.name}` }, { label: '対象伝票', value: r => r.docs.join(', ') }, { label: '今回支（未払残高）', num: 1, value: r => yen(r.total) }], au.targets, { foot: ['合計 ' + au.targets.length + '業者', '', yen(au.total)] })
      + (canWrite() && !au.holiday ? '<div class="filters" style="margin-top:6px;justify-content:flex-end"><span class="muted small">振込＝未払残高の全額で作成します。立替金・手数料・安全協力費は作成後に支払の［詳細］で修正</span><button class="primary" data-act="autoPay">支払を自動作成</button></div>' /* ボタンは右寄せ（2026-11-23 ユーザー指示） */ : '')
      : '<p class="muted small">自動作成する未払はありません（支払予定日がこの支払日以前・振込元がこの口座の業者）</p>'}
    ${au.skipped.length ? `<p class="small" style="margin-top:6px">作成しない業者：${au.skipped.map(x => `${esc(x.vendor)} ${esc(x.name)}（${esc(x.reason)}）`).join('、')}</p>` : ''}
    <h3 style="margin-top:14px">② 全銀データ（作成済みの支払）</h3>`;
  modal({ title: `支払データ作成（全銀・総合振込）${date}`, wide: true, body: `${autoHtml}
    <div class="grid3"><div class="sum-line"><span>振込元口座</span><b>${esc(d.bank)} ${esc(d.bankName)}</b></div><div class="sum-line"><span>件数</span><b>${d.count}</b></div><div class="sum-line"><span>合計金額</span><b>${yen(d.total)}</b></div></div>
    ${d.errors.length ? `<div class="note warn" style="margin:10px 0"><b>作成できません</b><ul class="list">${d.errors.map(e => `<li>${esc(e)}</li>`).join('')}</ul></div>` : ''}
    ${table([{ label: '業者', value: r => r.label }, { label: '振込先', value: r => `${r.bank || '-'}-${r.branch || '-'} ${r.typeName} ${r.account || ''}` }, { label: '受取人名', value: r => r.holder }, { label: '金額', num: 1, value: r => yen(r.amount) }, { label: '支払No', value: r => r.nos.join(' ') }], d.transfers, { empty: '対象の支払がありません' })}
    <h3 style="margin-top:12px">レコードプレビュー</h3><pre class="zengin-pre">${d.records.map(r => esc(r)).join('\n')}</pre>
    <div class="filters" style="margin-top:10px">${!d.errors.length && canWrite() ? `<a class="button primary" href="${url}&format=file" download title="全銀協規定形式（120 バイト固定長・改行なし）。名古屋銀行は固定長でやり取り（2026-11-21 ユーザー指示：固定長を主に）">⇩ 全銀データ（固定長）をダウンロード</a><a class="button" href="${url}&format=csv" download>⇩ CSV</a>` : ''}</div>` });
}

// ④ 出荷集計（NO41〜43）・材料受払表（NO26）・配合計算（NO25）・出資金（NO35・36）
const monthLastDay = m => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).toISOString().slice(0, 10);
const rangeInputs = (id, label = '期間', from = `${thisMonth()}-01`, to = monthLastDay(thisMonth())) => `<label class="field">${label}（開始）<input type="date" id="${id}-from" value="${from}"></label><label class="field">${label}（終了）<input type="date" id="${id}-to" value="${to}"></label>`;
// 直近の締日の月度（前月21日〜当月20日）
// 小口現金出納簿の期間の初期値：直近の締日の月度（前月21日〜当月20日）。毎月20日締め・翌月1〜3日に出力する運用（10/19・10/21 打合せ）に合わせる
// （2026-10-29 に今日を含む月度へ変えたが、翌月1〜3日の出力で進行中の月度が出るため 2026-11-01 に戻した）
const closingRange = () => { const to = lastClosing(), [y, m] = to.split('-').map(Number); return [new Date(Date.UTC(y, m - 2, 21)).toISOString().slice(0, 10), to]; };
// ボタンは入力欄と同じ行に並べる（2026-11-02 ユーザー指示。2行目に分けない）
function miscCard(title, sub, inputs, buttons, note = '') {
  return `<section class="card glass"><div class="card-head"><h2>${title}</h2></div><div class="filters">${inputs}${buttons || ''}</div></section>`;
}
const shipmentReportsCard = () => miscCard('出荷・売上帳票', 'Excel で出力', rangeInputs('ms', '出荷日'),
  '<button data-act="misc" data-kind="shipment-summary" data-src="ms">商品・製品別出荷集計表</button><button data-act="misc" data-kind="customer-items" data-src="ms">得意先別商品別出荷累計表</button><button data-act="misc" data-kind="cash-sales" data-src="ms">現金売上明細表</button><button data-act="misc" data-kind="sales-register" data-src="ms">商品売上登録リスト</button>',
  '期間は締日単位（例: 前月21日〜当月20日）で指定できます。<span id="ms-range"></span>');
// ㉖㉗㉘ 日報（現行 MEN120 日次業務 16・17・18。2026-11-08 追加）：指定日の 前日累計・当日・累計（月度は前月21日〜）
// 日報のカードは上のカードと間を空ける（daily-card。2026-11-21 ユーザー指示）
const dailyCard = (title, id, buttons) => miscCard(title, '指定日の前日累計・当日・累計', `<label class="field">日付<input type="date" id="${id}-date" value="${today()}"></label>`, buttons).replace('class="card glass"', 'class="card glass daily-card"');
// 日報出力（2026-11-20 ユーザー指示）：帳票・データ出力 → 日報出力 に日報をまとめる（出荷・売上帳票、商品仕入登録リストの日報カードはそのまま）
const dailyReportsCard = () => dailyCard('日報出力', 'dr', '<button data-act="misc" data-kind="item-ship-daily" data-src="dr">商品別出荷日報</button><button data-act="misc" data-kind="customer-ship-daily" data-src="dr">得意先別出荷日報</button><button data-act="misc" data-kind="item-purchase-daily" data-src="dr">商品別仕入日報</button>');
const shipDailyCard = () => dailyCard('出荷日報', 'sd', '<button data-act="misc" data-kind="item-ship-daily" data-src="sd">商品別出荷日報</button><button data-act="misc" data-kind="customer-ship-daily" data-src="sd">得意先別出荷日報</button>');
const invPeriod = p => `<label class="field">処理年月（計算年月）<input type="month" id="${p}-month" value="${lastClosing().slice(0, 7)}"></label><label class="field">締日<select id="${p}-closing"><option value="20" selected>20日</option><option value="10">10日</option><option value="31">月末（暦月）</option></select></label>`;
// 配合計算の画面（2026-11-04）。2026-11-12 から［配合計算を実行］で結果を保存し（材料受払の計算結果・原価）、材料受払表はその結果を出力する（D-072・機能一覧 9-3・10-3）
const mixCard = () => miscCard('配合計算', '月次（実在庫登録・商品仕入登録の後に実行）。計算年月を指定して実行し、結果を保存して材料受払表に使う', invPeriod('mx'), `${canWrite() ? '<button class="primary" data-act="mix">配合計算を実行</button>' : ''}<a class="button is-disabled" id="mx-ledger" href="#inventory/ledger">材料受払表</a>${isUser01() ? '' /* user01 は［配合計算結果表］を出さない（2026-11-26 ユーザー指示） */ : '<button id="mx-xl" data-act="mixXl" data-src="mx" disabled title="配合計算を実行すると出力できます">⇩ 配合計算結果表</button>'}<span id="mx-stale" class="small check-ng" hidden>実行後に実在庫登録・商品仕入・在庫計上で変更があったため、結果は無効です。配合計算をやり直してください</span>`);   // 実行前も押せない状態で出す（2026-11-25 ユーザー指示）   // ［材料受払表］（メニュー画面を開く）は［配合計算を実行］の右（2026-11-21 ユーザー指示）
const mixXlCard = () => miscCard('配合計算結果表', '配合計算の結果を Excel で出力（2026-11-25 ユーザー指示：小メニューに追加）', invPeriod('mr'), '<button id="mr-xl" data-act="mixXl" data-src="mr" disabled title="配合計算を実行すると出力できます">⇩ 配合計算結果表</button>');
const ledgerCard = () => miscCard('材料受払表', '配合計算で保存した結果を出力（先に 在庫 → 配合計算 を実行）', invPeriod('mi'), '<button id="mi-xl" data-act="misc" data-kind="material-ledger" data-src="mi" disabled title="配合計算を実行すると出力できます">⇩ Excel</button>' /* 配合計算の実行前は押せない（2026-11-26 ユーザー指示） */); // 「現行の配合計算処理＋材料受払表印刷」の注記は削除（2026-11-03）
// 10/19 打合せ：出力指示＝締切日・部門コード（組織マスタ）・区分（ブランク＝工事、1＝組織）・業者コード From〜To（ブランク〜9999999＝全業者）
const payableReportsCard = () => miscCard('定時請求入力明細表', '部門（工事）→業者→請求明細', `<label class="field">締切日<input type="date" id="pi-date" value="${lastClosing()}"></label>${/* 締日→締切日（定時請求データ入力の入力項目と同じ。2026-11-20 ユーザー指示） */ ''}
  <label class="field">部門コード<select id="pi-dept">${options(masters.depts || [], '', { blank: '全部門' })}</select></label>${/* 区分（工事／組織）は外し、工事コード From〜To を加える（2026-11-24 ユーザー指示）。部門別で出す */ ''}
  <div class="filters-break"></div><label class="field">業者コード（From）<input id="pi-vfrom" list="pi-vlist" maxlength="7" style="width:110px"></label><label class="field">業者コード（To）<input id="pi-vto" list="pi-vlist" maxlength="7" style="width:110px" value="9999999"></label><label class="field">工事コード（From）<input id="pi-mfrom" maxlength="7" style="width:110px"></label><label class="field">工事コード（To）<input id="pi-mto" maxlength="7" style="width:110px"></label><datalist id="pi-vlist">${(masters.vendors || []).map(v => `<option value="${esc(v.code)}">${esc(v.name)}</option>`).join('')}</datalist>`,
  '<button data-act="misc" data-kind="payable-input" data-src="pi" id="pi-btn">定時請求データ入力明細表</button>', '業者コード：ブランク＝出力しない／From〜To＝範囲の業者／To に 9999999＝全業者（10/21 打合せ）。削減案6では画面照会で代用可とされていますが、帳票としても出力できます。');
const pettyReportsCard = () => miscCard('小口現金出納簿', '定額資金前渡制（推定）', rangeInputs('pc', '期間', ...closingRange()),
  '<button data-act="misc" data-kind="petty-book" data-src="pc">小口現金出納簿</button>' + (canWrite() && !isUser01() /* user01 は出さない（2026-11-20） */ ? '<button data-act="fund">定額資金の設定</button><button data-act="refill">現金補充を登録</button>' : ''), '期首に定額資金を受入、支払ごとに残高を表示し、支払合計を次期補充額とします。JV構成員が登録済みなら出資比率で配分列を表示します。');
const receiptScheduleCard = () => miscCard('入金予定チェックリスト', '得意先別・工事（現場）別', `<label class="field">入金予定日（から）<input type="date" id="rs-from" value="${addMonths(thisMonth(), -6)}-01"></label><label class="field">入金予定日（まで）<input type="date" id="rs-to" value="${today()}"></label><label class="field"><span>超過分のみ</span><span><input type="checkbox" id="rs-over"> 予定日を過ぎた未入金</span></label><button data-act="misc" data-kind="receipt-schedule" data-src="rs">入金予定チェックリスト</button>`,
  '', '残高のある請求が対象（未発行を含み、発行の有無を表示）。入金方法・入金先は過去の入金実績から推定します。'); // 条件とボタンを1行に（2026-10-27）
// 仕訳（年月指定）のカードを先に、マスタのカードを 2 番目に分ける。ボタンの ⇩⇧ は付けない。マスタの見出しは黒字（2026-11-26 ユーザー指示）
// 仕訳は 対象年月（20日締めのサイクル：前月21日〜当月20日）。初期表示は次に処理する月（会計連携済みの月の翌月。未連携なら今日を含むサイクルの月）。マスタは随時なので日付は出さない（11/26 内部会議・2026-11-27 ユーザー指示）
const acRange = m => ({ from: `${addMonths(m, -1)}-21`, to: `${m}-20` });
const acRangeText = m => (/^\d{4}-\d{2}$/.test(m || '') ? (r => `${r.from} 〜 ${r.to}`)(acRange(m)) : '');
// 仕訳のカードの見出しは 仕訳データ（仕訳データ連携 → 仕訳データ。2026-11-27 ユーザー指示）、ボタンは「勘定奉行への連携」（CSV の表示は出さない。2026-11-27 ユーザー指示。勘定奉行 受入 → 勘定奉行への連携 2026-11-28 ユーザー指示）
const accountingCard = () => miscCard('仕訳データ', '会計システムは勘定奉行（奉行クラウド）。受入は CSV／Excel（QA回答 2026-10-08）', `<label class="field">対象年月<input type="month" id="ac-month" value=""></label><label class="field">〜<input type="month" id="ac-month-to" value=""></label><span class="small" id="ac-range"></span>` /* 何か月分かをまとめて出力（開始は取込完了の次の月で固定、終わりの月を選ぶ。2026-11-27 打合せ・ユーザー指示） */,
// 仕訳の出力は勘定奉行 受入CSV だけ（汎用CSV・弥生会計形式のボタンは外す。要件定義 最終版 No.32、2026-11-20 ユーザー指示。サーバの形式は残す）
  '<button class="primary" data-act="acct" data-format="bugyo">会計連携</button>') + miscCard('マスタ（勘定奉行）', '', '',
  '<span class="small">マスタ（勘定奉行へ送る）</span><button data-act="acctMaster" data-kind="partners">取引先</button><button data-act="acctMaster" data-kind="depts">部門</button><button data-act="acctMaster" data-kind="tekiyo">摘要</button><div class="filters-break"></div><span class="small">マスタ（勘定奉行から受け取る）</span><button data-act="acctMasterIn" data-kind="accounts">勘定科目 受入</button><button data-act="acctMasterIn" data-kind="subaccounts">補助科目 受入</button>',
  '開始の月は取込完了した月の翌月（固定）で、終わりの月を選ぶと何か月分かをまとめて出力できます。出力は何度でもでき、勘定奉行への取込が終わったら「仕訳・会計連携 → 月次連携確認」で［取込完了］にします（まとめて出力した月はまとめて取込完了。元に戻せません。2026-11-27）。マスタは 取引先・部門・摘要 を勘定奉行へ送り、勘定科目・補助科目は勘定奉行から受け取ります（11/11 打合せ No.3）。補助科目は内訳科目だけ、得意先・業者は取引先コードで連携します（カナを含むコードは「マスタ管理 → 取引先コード変換表」で会計の取引先コードを登録。未登録があると勘定奉行CSVは出力しません）。勘定奉行CSVの見出しは「財務会計 → 会計設定 → 勘定奉行連携」で登録した OBC受入記号（未登録は項目名）、税区分は処税率→奉行税区分の対応表で変換します。受入記号・税区分コードは「データ受入形式一覧表」で確定予定（Q14/Q19）。出力は操作履歴に記録されます。');
// マスタの勘定奉行形式（取引先・部門・勘定科目・補助科目）。取引先コードは取引先コード変換表で置き換え（2026-11-12 結合テスト IT-13）
async function accountingMasterDownload(kind) {
  const res = await fetch('/api/accounting/masters?' + qs({ kind }), { cache: 'no-store' });
  if (!res.ok) return toast((await res.json().catch(() => ({}))).error || '出力できません', true);
  const href = URL.createObjectURL(await res.blob()), el = document.createElement('a');
  el.href = href; el.download = `会計連携_勘定奉行_${{ partners: '取引先', depts: '部門', tekiyo: '摘要' }[kind]}マスタ.csv`; el.click(); setTimeout(() => URL.revokeObjectURL(href), 2000);
  toast('マスタを出力しました');
}
// 勘定奉行から勘定科目・補助科目を受け取る（11/11 打合せ No.3、2026-11-20）。勘定奉行のマスタ出力 CSV を取り込む
function accountingMasterUpload(kind) {
  const label = { accounts: '勘定科目', subaccounts: '補助科目' }[kind];
  modal({ title: `${label} 受入（勘定奉行から）`, submit: '取込む', body: `<p class="small">勘定奉行から出力した${label}の CSV（Shift_JIS／UTF-8）を選んでください。1 行目は列名（${kind === 'accounts' ? '勘定科目コード、勘定科目名' : '勘定科目コード、補助科目コード、補助科目名'}）。<b>1 件でもエラーがあれば全件取消</b>します。既存コードは更新、新しいコードは登録します。${kind === 'subaccounts' ? '上位の勘定科目は先に受け入れてください。' : ''}</p><input type="file" name="file" accept=".csv,text/csv" required>`,
    onSubmit: async (v, f) => { const file = f.file.files[0]; if (!file) throw Error('ファイルを選択してください'); const buf = await file.arrayBuffer();
      let csv; try { csv = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { csv = new TextDecoder('shift_jis').decode(buf); }
      const r = await post('/api/accounting/masters/import', { kind, csv }); toast(`${label}：登録 ${r.created}件・更新 ${r.updated}件`); await loadMasters(); setTimeout(() => masterImportResult(kind, label, r), 0); } });
}
// 受入の結果の一覧（2026-11-21 ユーザー指示）：CSV の行ごとに 登録／更新（名称変更・有効化）／変更なし
function masterImportResult(kind, label, r) {
  const sub = kind === 'subaccounts', rows = r.rows || [], cnt = st => rows.filter(x => x.state.startsWith(st)).length;
  const color = st => (st === '登録' ? 'green' : st.startsWith('更新') ? '' : 'gray');
  modal({ title: `${label} 受入の結果`, wide: true, submit: '', body: `<p class="small">CSV ${rows.length} 行：登録 ${cnt('登録')} 件・更新 ${cnt('更新')} 件・変更なし ${cnt('変更なし')} 件</p>
    ${table([{ label: '結果', html: x => badge(x.state, color(x.state)) }, { label: '勘定科目コード', value: x => x.account }, ...(sub ? [{ label: '勘定科目名', value: x => x.accountName }, { label: '補助科目コード', value: x => x.code }, { label: '補助科目名', value: x => x.name }] : [{ label: '勘定科目名', value: x => x.name }]),
      { label: '変更前の名称', value: x => x.oldName }], rows, { empty: '取込んだ行はありません' })}` });
}
// 勘定奉行 受入CSV は月次確定済みの月だけ・未出力の仕訳だけ（2026-11-25）。すべて出力済みなら確認して再出力（again=1）
async function accountingDownload(format, again) {
  const m = $('#ac-month').value; if (!/^\d{4}-\d{2}$/.test(m)) return toast('対象年月を入力してください', true);
  const mt = /^\d{4}-\d{2}$/.test($('#ac-month-to')?.value || '') ? $('#ac-month-to').value : m; if (mt < m) return toast('終わりの月は開始の月より後にしてください', true);
  const { from } = acRange(m), { to } = acRange(mt);   // 開始の月の前月21日〜終わりの月の20日（まとめて出力。2026-11-27）
  const url = '/api/accounting/export?' + qs({ from, to, format, ...(again ? { again: 1 } : {}) }), res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) { const msg = (await res.json().catch(() => ({}))).error || '出力できません';
    if (msg.startsWith('ALREADY:')) return confirmBox('出力済みの仕訳の再出力', msg.slice(8), () => accountingDownload(format, true), '再出力する');
    return toast(msg, true); }
  const blob = await res.blob(), href = URL.createObjectURL(blob), el = document.createElement('a');
  el.href = href; el.download = `会計連携_${{ yayoi: '弥生', bugyo: '勘定奉行' }[format] || '汎用'}_${from}_${to}.csv`; el.click(); setTimeout(() => URL.revokeObjectURL(href), 2000);
  toast('勘定奉行への連携データを出力しました');
}
const jvReportsCard = () => miscCard('出資金（JV）帳票', 'JV構成員・出資比率で配分（10/21 打合せ：締切日＝対象月20日で指示）', `<label class="field">締切日<input type="date" id="jv-closing" value="${lastClosing()}"></label>`,
// 出資金請求合計表のボタンを戻す（要件定義 最終版：画面から合計表を単独で出力。明細表の Excel の 2 枚目の合計表は残す。2026-11-20 ユーザー指示）
  '<button data-act="misc" data-kind="jv-expenses" data-src="jv">出資金請求明細表（定時請求分）</button>' + /* 合計表：2026-11-20 user01 は非表示 → 同日ユーザー指示で user01 にも表示（機能一覧 9-2 開発対象） */ '<button data-act="misc" data-kind="jv-expenses" data-src="jvs">出資金請求合計表（定時請求分）</button>' + '<button data-act="misc" data-kind="jv-receipts" data-src="jv">入金明細及び配分表</button>',
  '構成員と出資比率は「マスタ管理 → JV構成員・出資比率」で登録します（適用開始月度ごと。有効な構成員の合計100%）。帳票は締切日の月度で有効な比率で配分します。配分は各社切捨て、端数は第1構成員。出資金請求明細表の Excel には同じシートの明細の下に合計表が付きます。端数を調整するときは小メニュー「入金分配端数調整登録」で入金ごとに構成員別の金額を直し、入金明細及び配分表はその金額で出力します。');
const jvAllocCard = () => miscCard('入金分配端数調整登録', '現行 HJW030：締切日の月度の入金ごとに構成員別の配分額を調整', `<label class="field">締切日<input type="date" id="jva-closing" value="${lastClosing()}"></label>`,
  canWrite() ? '<button class="primary" data-act="jvAlloc">入金分配端数調整登録</button>' : '');
// 入金額配賦登録（現行 HJW030）：締切日の月度の NO36 対象行ごとに構成員別の配分額（青字欄）を調整。行の合計＝入金額で登録
// ソート順のボタンは設けない（2026-11-26 ユーザー指示で削除）
async function jvAllocDialog() {
  const closing = $('#jva-closing').value, d = await api('/api/reports/misc/jv-receipts?' + qs({ closing })), ms = d.members;
  if (!d.lines.length) return alertBox(`データがありません（締切日 ${closing} の月度 ${d.from}〜${d.to} の入金・現金売上はありません）`);
  const row = (l, i) => `<tr data-i="${i}"><td style="white-space:nowrap">${esc(l.date)}</td><td>${esc(l.account)}</td><td class="small">${esc(l.billed || '').replace('〜', '〜<br>')}</td><td>${esc(l.customer || '')}</td><td class="num">${yen(l.amount)}</td>
    ${ms.map((m, k) => `<td><input class="num jv-part" style="width:100px;color:#0369a1" data-k="${k}" value="${l.parts[k]}"></td>`).join('')}<td class="small jv-st">${l.adjusted ? badge('調整済', 'amber') : ''}</td><td><button type="button" class="mini quiet" data-auto="${i}" title="出資比率で自動配分に戻す">自動</button></td></tr>`;
  const foot = `<tr><td colspan="4"><b>入金計</b></td><td class="num" id="jva-total"></td>${ms.map((_, k) => `<td class="num" id="jva-t${k}"></td>`).join('')}<td colspan="2"></td></tr>`;
  modal({ title: `入金分配端数調整登録　締切日 ${closing}（${d.from}〜${d.to}）`, wide: true, submit: '登録',
    body: `
      <div class="table-wrap" style="max-height:60vh;overflow:auto"><table id="jva" style="width:auto"><thead><tr><th>入金日</th><th>入金科目</th><th title="消し込んだ請求の締日">請求締日</th><th>得意先</th><th class="num">入金額</th>${ms.map(m => `<th>${esc(m.name || m.code)}<br><span class="small muted">${m.ratio.toFixed(2)}%</span></th>`).join('')}<th></th><th></th></tr></thead>
      <tbody>${d.lines.map(row).join('')}</tbody><tfoot>${foot}</tfoot></table></div>`,
    onOpen: () => {
      const t = $('#jva'), val = x => Number(String(x.value).replace(/[,\s]/g, ''));
      const sums = () => {
        let ok = true;
        for (const tr of $$('tbody tr', t)) { const l = d.lines[tr.dataset.i], s = $$('.jv-part', tr).reduce((n, x) => n + val(x), 0), bad = s !== l.amount; tr.classList.toggle('check-ng', bad); if (bad) ok = false; }
        $('#jva-total').textContent = yen(d.lines.reduce((n, l) => n + l.amount, 0));
        ms.forEach((_, k) => ($(`#jva-t${k}`).textContent = yen($$(`.jv-part[data-k="${k}"]`, t).reduce((n, x) => n + val(x), 0))));
        return ok;
      };
      t.addEventListener('input', sums);
      t.addEventListener('click', e => { const b = e.target.closest('[data-auto]'); if (!b) return; const l = d.lines[b.dataset.auto]; $$(`tr[data-i="${b.dataset.auto}"] .jv-part`, t).forEach((x, k) => (x.value = l.auto[k])); sums(); });
      sums();
    },
    onSubmit: async () => {
      const t = $('#jva'), val = x => Number(String(x.value).replace(/[,\s]/g, '')), changed = [];
      // 11/04 打合せ No.24：直した結果の合計が入金額と合わない行があればエラー（どの行か示す）
      const ng = $$('tbody tr', t).map(tr => d.lines[tr.dataset.i]).filter((l, i) => $$('.jv-part', $$('tbody tr', t)[i]).reduce((n, x) => n + val(x), 0) !== l.amount);
      if (ng.length) throw Error(`配分の合計が入金額と合わない行があります（${ng.length}行。赤い行）：${ng.slice(0, 3).map(l => `${l.date} ${l.customer || ''} 入金額 ${yen(l.amount)}`).join('／')}${ng.length > 3 ? ' ほか' : ''}`);
      for (const tr of $$('tbody tr', t)) {
        const l = d.lines[tr.dataset.i], parts = $$('.jv-part', tr).map(val);
        if (parts.some((v, k) => v !== l.parts[k])) changed.push({ key: l.key, parts: Object.fromEntries(ms.map((m, k) => [m.code, parts[k]])) });
      }
      if (!changed.length) { toast('変更はありません'); return; }
      const r = await post('/api/jv/allocations', { closing, rows: changed });
      toast(`入金分配の端数調整を登録しました（調整 ${r.saved}行${r.cleared ? `・自動配分に戻した行 ${r.cleared}行` : ''}）`);
    } });
}
function miscParams(kind, src) {
  if (src === 'mi' || src === 'mx' || src === 'mr') return { month: $(`#${src}-month`).value, closing: $(`#${src}-closing`).value };
  if (src === 'pi') return { date: $('#pi-date').value, dept: $('#pi-dept').value, kb: '1' /* 区分は外した：部門別（2026-11-24） */, vendorFrom: $('#pi-vfrom').value.trim().toUpperCase(), vendorTo: $('#pi-vto').value.trim().toUpperCase(), memoFrom: $('#pi-mfrom').value.trim().toUpperCase(), memoTo: $('#pi-mto').value.trim().toUpperCase() };
  if (src === 'jv') return { closing: $('#jv-closing').value };
  if (src === 'jvs') return { closing: $('#jv-closing').value, layout: 'summary' };
  if (src === 'pc') return { from: $('#pc-from').value, to: $('#pc-to').value };
  if (src === 'rs') return { from: $('#rs-from').value, to: $('#rs-to').value, overdue: $('#rs-over').checked ? '1' : '' };
  if (src === 'ir') return { month: $('#ir-month').value };
  if (src === 'pl') return { month: $('#pl-month').value };
  if (src === 'sd' || src === 'pd' || src === 'dr') return { date: $(`#${src}-date`).value };
  if (src === 'tl') return { to: $('#tl-to').value };
  return { from: $(`#${src}-from`).value, to: $(`#${src}-to`).value };
}
let tlSort = { k: '', dir: 1 };   // 振込先一覧（画面）の並び：'' はサーバーの並び、code は業者コード順（振込サイクルの中で並べる）
async function miscReport(kind, src, showIn) {
  const params = miscParams(kind, src), url = `/api/reports/misc/${kind}?${qs(params)}`, d = await api(url);
  let body = '';
  if (kind === 'transfer-list' && tlSort.k) d.groups.forEach(g => g.rows.sort((a, b) => jaCmp(a.code, b.code) * tlSort.dir));
  // 現行 HAR031 の並び：商品／製品の区分ごとに計、他社納入分は別の表、最後に総合計（2026-11-04）
  if (kind === 'shipment-summary') body = d.sections.length ? d.sections.map((sc, k) => (sc.other ? `<h3 style="margin:10px 0 4px">${esc(d.title + sc.title)}</h3>` : '') + `<div class="table-wrap"><table><thead><tr><th></th><th colspan="2">商品名・製品名</th><th class="num">数量</th><th class="num">金額</th></tr></thead><tbody>`
    + sc.groups.map(g => g.items.map((x, i) => `<tr><td>${i ? '' : esc(g.label)}</td><td>${esc(x.item)}</td><td>${esc(x.name)}</td><td class="num">${x.qty.toFixed(2)} ${esc(x.unit)}</td><td class="num">${yen(x.net)}</td></tr>`).join('') + `<tr class="subtotal"><td></td><td></td><td>【${esc(g.label)}計】</td><td></td><td class="num">${yen(g.net)}</td></tr>`).join('')
    + `</tbody><tfoot><tr><td></td><td></td><td>【合　計】</td><td></td><td class="num">${yen(sc.net)}</td></tr>${k === d.sections.length - 1 && sc.other ? `<tr><td></td><td></td><td>【総合計】</td><td></td><td class="num">${yen(d.total)}</td></tr>` : ''}</tfoot></table></div>`).join('') : '<div class="empty">期間内の出荷はありません</div>';
  // 現行 HAR536 の並び：得意先は 1 行目だけ、得意先計・総合計・値引、他社納入分は別の表（2026-11-04）
  if (kind === 'customer-items') body = d.sections.length ? d.sections.map(sc => (sc.other ? `<h3 style="margin:10px 0 4px">${esc(sc.title)}</h3>` : '') + `<div class="table-wrap"><table><thead><tr><th>得意先</th><th colspan="2">品名</th><th>単位</th><th class="num">累計数量</th><th class="num">累計金額</th></tr></thead><tbody>`
    + sc.customers.map(cu => cu.items.map((x, i) => `<tr><td>${i ? '' : `${esc(cu.customer)} ${esc(cu.name)}`}</td><td>${esc(x.item)}</td><td>${esc(x.name)}</td><td>${esc(x.unit)}</td><td class="num">${x.qty.toFixed(2)}</td><td class="num">${yen(x.net)}</td></tr>`).join('') + `<tr class="subtotal"><td></td><td></td><td>得意先計</td><td></td><td class="num">${cu.qty.toFixed(2)}</td><td class="num">${yen(cu.net)}</td></tr>`).join('')
    + `</tbody><tfoot><tr><td></td><td></td><td>総合計</td><td></td><td class="num">${sc.qty.toFixed(2)}</td><td class="num">${yen(sc.net)}</td></tr><tr><td></td><td></td><td>値引</td><td></td><td class="num">${sc.discount.qty.toFixed(2)}</td><td class="num">${yen(sc.discount.net)}</td></tr></tfoot></table></div>`).join('') : '<div class="empty">期間内の出荷はありません</div>';
  // 現行 HAR551 の並び：得意先は 1 行目だけ、得意先ごとに「*** 得意先計 ***」（2026-11-04）
  if (kind === 'cash-sales') body = d.customers.length ? `<div class="table-wrap"><table><thead><tr><th>得意先</th><th></th><th>売上日</th><th>伝票No</th><th colspan="2">商品名</th><th class="num">数量</th><th class="num">単価</th><th class="num">金額</th><th>処税率</th><th>運送</th><th>備考</th></tr></thead><tbody>`
    + d.customers.map(cu => cu.rows.map((r, i) => `<tr><td>${i ? '' : `${esc(cu.customer)} ${esc(cu.name)}`}</td><td>${esc(r.site)}</td><td>${esc(r.date)}</td><td>${esc(r.no)}</td><td>${esc(r.item)}</td><td>${esc(r.itemName)}</td><td class="num">${r.qty.toFixed(2)} ${esc(r.unit)}</td><td class="num">${yen(r.price)}</td><td class="num">${yen(r.net)}</td><td>${esc(r.tax)}</td><td>${esc(r.carry)}</td><td>${esc(r.remarks)}</td></tr>`).join('')
      + `<tr class="subtotal"><td colspan="8" class="right">*** 得意先計 ***</td><td class="num">${yen(cu.net)}</td><td colspan="3"></td></tr>`).join('') + `<tr class="subtotal"><td colspan="8" class="right">総　合　計</td><td class="num">${yen(d.total)}</td><td colspan="3"></td></tr>` + '</tbody></table></div>' : '<div class="empty">期間内の現金売上はありません</div>';
  if (kind === 'material-ledger') { const q = (o, k = 'qty') => (o ? (k === 'qty' ? o.qty : yen(o.value)) : ''); body = `<p class="muted small">対象月 ${esc(d.month)}（期首 ${esc(d.fiscalStart)}）</p>` + table([{ label: '材料', value: r => `${r.item} ${r.name}` },
    { label: '期首 数量', num: 1, value: r => q(r.opening) }, { label: '期首 金額', num: 1, value: r => q(r.opening, 'v') }, { label: '前月来 数量', num: 1, value: r => q(r.prev) }, { label: '前月来 金額', num: 1, value: r => q(r.prev, 'v') }, { label: '当月仕入 数量', num: 1, value: r => q(r.purchase) }, { label: '当月仕入 金額', num: 1, value: r => q(r.purchase, 'v') },
    { label: '当月使用 数量', num: 1, value: r => q(r.used) }, { label: '当月使用 金額', num: 1, value: r => q(r.used, 'v') }, { label: '当月末 数量', num: 1, value: r => q(r.end) }, { label: '当月末 金額', num: 1, value: r => q(r.end, 'v') }, { label: '単価', num: 1, value: r => (r.price ?? '') === '' ? '' : yen(r.price) }],
    d.items, { empty: '対象の材料がありません', foot: ['【合計】', '', yen(d.totals.opening), '', yen(d.totals.prev), '', yen(d.totals.purchase), '', yen(d.totals.used), '', yen(d.totals.end), ''] }); }
  if (kind === 'jv-expenses') {
    // 見出しは現行の出資金請求明細表と同じ（税率・支払金額・支払額本体・支払消費税・構成員名／出資金額。2026-11-02）
    const detail = d.layout === 'detail', mcols = d.members.map(m => `<th class="num">${esc(m.name)}<br>出資金額</th>`).join(''), money = v => `<td class="num">${yen(v)}</td>`;
    const m3 = x => x.parts.map((v, k) => money(v) + money(x.netParts[k]) + money(x.taxParts[k])).join(''); // 合計表：出資金額・出資本体・出資消費税
    // 明細表は現行 HJR011 の並び（2026-11-04）：1 つの表に 支払日・科目名（各 1 行目だけ）・支払先・摘要・税率…。＊科目計＊・＊支払日計＊・＊合計＊・税率別
    const sumRow = (label, x) => `<tr class="subtotal"><td></td><td>${label}</td><td colspan="3"></td>${money(x.gross)}${money(x.net)}${money(x.tax)}${x.parts.map(money).join('')}</tr>`;
    body = `` + (!d.accounts.length ? '<div class="empty">この締切日の月度の定時請求はありません</div>' : detail
      ? `<div class="table-wrap"><table><thead><tr><th>支払日</th><th>科目名</th><th>支払先</th><th>摘要</th><th>税率</th><th class="num">支払金額</th><th class="num">支払額本体</th><th class="num">支払消費税</th>${mcols}</tr></thead><tbody>`
        + d.days.map(day => d.accounts.filter(a => a.due === day.due).map((a, i) => a.rows.map((r, k) => `<tr><td>${!i && !k ? esc(day.due) : ''}</td><td>${k ? '' : esc(`${a.account} ${a.name}`)}</td><td>${esc(r.vendor)}</td><td>${esc(r.memo)}</td><td>${esc(r.rate)}</td>${money(r.gross)}${money(r.net)}<td class="num">${r.tax ? yen(r.tax) : ''}</td>${r.parts.map(money).join('')}</tr>`).join('') + sumRow('＊科目計＊', a)).join('') + sumRow('＊支払日計＊', day)).join('')
        + `</tbody><tfoot>${sumRow('＊合　計＊', d.totals)}${d.rates.map(g => `<tr><td colspan="4"></td><td class="right">${esc(g.rate)}</td>${money(g.gross)}${money(g.net)}${money(g.tax)}${g.parts.map(money).join('')}</tr>`).join('')}</tfoot></table></div>`
      // 合計表は現行 HJR011 の並び（2026-11-04）：1 つの表に 支払日・科目名。支払日計は出さず ＊合計＊ と税率別（10%・0%）。構成員は「** 構成員名 **」
      : `<div class="table-wrap"><table><thead><tr>`
      + `<th rowspan="2">支払日</th><th rowspan="2">科目名</th><th class="num" rowspan="2">件数</th><th class="num" rowspan="2">支払金額</th><th class="num" rowspan="2">支払本体</th><th class="num" rowspan="2">支払消費税</th>${d.members.map(m => `<th colspan="3" style="text-align:center">**　${esc(m.name)}　**</th>`).join('')}</tr><tr>${d.members.map(() => '<th class="num">出資金額</th><th class="num">出資本体</th><th class="num">出資消費税</th>').join('')}</tr></thead><tbody>`
      + d.accounts.map(a => `<tr><td>${esc(a.due)}</td><td>${esc(a.name)}</td><td class="num">${a.count}</td>${money(a.gross)}${money(a.net)}${money(a.tax)}${m3(a)}</tr>`).join('')
      + `</tbody><tfoot><tr class="subtotal"><td></td><td>＊合計＊</td><td></td>${money(d.totals.gross)}${money(d.totals.net)}${money(d.totals.tax)}${m3(d.totals)}</tr>${d.rates.map(g => `<tr><td></td><td class="right">${esc(g.rate)}</td><td></td>${money(g.gross)}${money(g.net)}${money(g.tax)}${m3(g)}</tr>`).join('')}</tfoot></table></div>`);
  }
  // 入金明細及び配分表：現行 HJR031 の見出し（入金日・入金科目・入金先・入金額・構成員名／配分額。入金科目は科目＋摘要。2026-11-02）
  // 現行 HJR031：構成員の欄は 5 つ固定、末尾は 配分する／配分しない／合計（2026-11-04）
  if (kind === 'jv-receipts') { const pad = 0 /* 空きの配分額の列は出さない（2026-11-21） */, blanks = n => '<td></td>'.repeat(n), tr = (label, x) => `<tr><td colspan="3" class="right">${label}</td><td class="num">${yen(x.amount)}</td>${x.parts.map(v => `<td class="num">${yen(v)}</td>`).join('')}${blanks(pad)}</tr>`;
    body = !d.lines.length ? '<div class="empty">この締切日の月度の入金・現金売上はありません</div>' : `<div class="table-wrap"><table><thead><tr><th>入金日</th><th>入金科目</th><th>入金先</th><th class="num">入金額</th>${d.members.map(m => `<th class="num">${esc(m.name)}<br>配分額</th>`).join('')}${'<th class="num">配分額</th>'.repeat(pad)}</tr></thead><tbody>`
    + d.lines.map(l => `<tr><td>${esc(l.date)}</td><td>${esc(l.memo && l.memo !== l.account ? `${l.account}　${l.memo}`.trim() : l.account)}</td><td>${esc(l.customer)}</td><td class="num">${yen(l.amount)}</td>${l.parts.map(v => `<td class="num">${yen(v)}</td>`).join('')}${blanks(pad)}</tr>`).join('')
    + `</tbody><tfoot>${tr('＊配分する入金額＊', d.alloc)}${tr('＊配分しない入金額＊', d.noAlloc)}${tr('＊入金額　合計＊', d.totals)}</tfoot></table></div>`; }
  // 現行 HAR021 の並び：得意先は小見出し、明細の売上日・区分は前の行と同じなら空白。小計・合計なし（2026-11-04）
  if (kind === 'sales-register') body = d.customers.length ? d.customers.map(cu => `<h3 style="margin:10px 0 4px">${esc(cu.customer)} ${esc(cu.name)}</h3>` + table([{ label: '売上日', value: r => r.showDate ? r.date : '' }, { label: '区分', value: r => r.showKind ? r.kind : '' }, { label: '伝票No', value: r => r.no }, { label: '商品名', value: r => `${r.item} ${r.itemName}` },
    { label: '数量', num: 1, value: r => `${r.qty.toFixed(2)} ${r.unit}` }, { label: '売上単価', num: 1, value: r => yen(r.price) }, { label: '売上金額', num: 1, value: r => yen(r.net) }, { label: '処税率', value: r => r.tax }, { label: '運送区分', value: r => r.carry }, { label: '運賃', num: 1, value: r => yen(r.freight) },
    { label: '現場', value: r => `${r.site}${r.site2 ? '　' + r.site2 : ''}` }, { label: '在庫品コード', value: r => r.stock }], cu.rows)).join('') : '<div class="empty">期間内の売上はありません</div>';
  // 現行 HAR136 の並び（2026-11-20 ユーザー指示）：業者の行（住所）→ 伝票ごとに 明細・計・支払条件 → 業者計・内消費税 → 部門計（工事計）→ 総　合　計。相殺・支払率は出さない
  if (kind === 'payable-input') { const sub = (label, a, t) => `<tr class="subtotal"><td colspan="5"></td><td>${label}</td><td class="num">${a}</td><td colspan="2"></td></tr><tr class="subtotal"><td colspan="5"></td><td>（内消費税</td><td class="num">${t}</td><td>）</td><td></td></tr>`;   // 金額は 1 回だけ（2026-11-21）
    body = `<p class="small">部門 ${esc(d.dept)}${d.allVendors ? '' : ' ／ 業者 ' + esc(d.vendor)}${d.memo ? ' ／ 工事コード ' + esc(d.memo) : ''}</p>` + (d.depts.length ? d.depts.map(dp => `<h3 style="margin:10px 0 4px">${esc(d.groupLabel)} : ${esc(dp.dept)} ${esc(dp.name)}</h3><div class="table-wrap"><table><thead><tr><th rowspan="2">業者</th><th>業者名</th><th rowspan="2">科目</th><th rowspan="2">内訳</th><th rowspan="2">科目名</th><th rowspan="2">内訳名</th><th rowspan="2" class="num">請求金額</th><th rowspan="2">摘要</th><th rowspan="2">処税率</th></tr><tr><th>伝票No</th></tr></thead><tbody>`
      + dp.vendors.map(v => `<tr style="background:#fff2cc"><td colspan="9">${esc(v.vendor)}　${esc(v.name)}　${esc(v.address)}</td></tr>` + v.docs.map(x => x.rows.map(r => `<tr><td></td><td>${esc(r.docNo)}</td><td>${esc(r.account)}</td><td>${esc(r.sub)}</td><td>${esc(r.accountName)}</td><td>${esc(r.subName)}</td><td class="num">${yen(r.amount)}</td><td>${esc(r.memo)}</td><td>${esc(r.tax)}</td></tr>`).join('')
        + `<tr><td colspan="6"></td><td class="num">${yen(x.total)}</td><td>（ ${esc(x.term)} ）</td><td></td></tr>`).join('') + sub('業者合計', yen(v.total), yen(v.tax))).join('')
      + `</tbody><tfoot>${sub(esc(d.groupLabel) + '計', yen(dp.total), yen(dp.tax))}</tfoot></table></div>`).join('')
      + `<div class="table-wrap"><table><tfoot>${sub('総　合　計', yen(d.total), yen(d.tax))}</tfoot></table></div>` : '<div class="empty">この条件の定時請求はありません</div>'); }
  // 現行 HJR051 と同じ並び・表示（2026-10-29）。前期繰越・受入・残高は出さない
  if (kind === 'petty-book') { const ms = d.members || [], pay = d.rows.filter(r => r.amount); body = `<div class="table-wrap"><table><thead><tr><th>支払日</th><th>支払先</th><th>摘要</th><th>科目</th><th>内訳</th><th>科目名</th><th>税率</th><th class="num">支払額</th>${ms.map(m => `<th class="num">${esc(m.name)}</th>`).join('')}</tr></thead><tbody>`
    + pay.map(r => `<tr><td>${esc(r.date)}</td><td>${esc(r.payee)}</td><td>${esc(r.memo)}</td><td>${esc(r.account)}</td><td>${esc(r.sub)}</td><td>${esc(r.accountName)}</td><td>${esc(r.rate)}</td><td class="num">${yen(r.amount)}</td>${(r.parts || []).map(v => `<td class="num">${yen(v)}</td>`).join('')}</tr>`).join('')
    + `</tbody><tfoot><tr><td colspan="7">合計</td><td class="num">${yen(d.spent)}</td>${ms.map(() => '<td></td>').join('')}</tr></tfoot></table></div>`; }
  if (kind === 'receipt-schedule') body = `` + (d.customers.length ? d.customers.map(cu => `<h3 style="margin:10px 0 4px">${esc(cu.customer)} ${esc(cu.name)} <span class="muted small">入金方法: ${esc(cu.method)} ／ 入金先: ${esc(cu.bank)}</span></h3>` + table([{ label: '工事（現場）', value: r => `${r.site} ${r.siteName}` }, { label: '請求締日', value: r => r.closing }, { label: '請求No', value: r => r.invoiceId }, { label: '発行', value: r => (r.issued ? '発行済' : '未発行') },
    { label: '請求金額', num: 1, value: r => yen(r.billed) }, { label: '入金予定日', html: r => `${r.overdue ? `<span class="check-ng">${esc(r.dueDate)} 超過</span>` : esc(r.dueDate)}${r.computed ? ' <span class="muted small" title="支払期日がないため得意先マスタの回収条件から計算">※</span>' : ''}` }, { label: '入金予定額', num: 1, value: r => yen(r.due) }], cu.rows, { foot: ['得意先計', '', '', '', yen(cu.billed), '', yen(cu.due)] })).join('') + `<p class="right"><b>入金予定合計 ${yen(d.total)} 円</b></p>` : '<div class="empty">入金予定（残高あり）の請求はありません</div>');
  // 共通形式（server/new-reports.mjs）：columns＋groups
  if (d.columns) { const cell = (col, v) => (col.num && typeof v === 'number' ? (col.dec ? v.toLocaleString('ja-JP', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : yen(v)) : esc(v ?? '')); const tot = (label, t) => `<tr class="subtotal">${d.columns.map((col, i) => `<td class="${col.num ? 'num' : ''}">${i === 0 ? esc(label) : t[col.key] !== undefined ? yen(t[col.key]) : ''}</td>`).join('')}</tr>`;
    body = d.groups.length ? `<div class="table-wrap"><table class="jl"><thead><tr>${d.columns.map(col => `<th class="${col.num ? 'num' : ''}">${esc(col.label)}</th>`).join('')}</tr></thead><tbody>${d.groups.map(g => (g.gap ? `<tr><td colspan="${d.columns.length}">&nbsp;</td></tr>` /* 区分の区切りの空行（商品別仕入日報 2026-11-28） */ : '') + (g.head ? `<tr class="kb-group"><td colspan="${d.columns.length}" style="font-size:1.05em;padding-top:10px"><b>${esc(g.head)}</b></td></tr>` : '') + (g.title ? `<tr class="kb-group"><td colspan="${d.columns.length}"><b>${esc(g.title)}</b></td></tr>` : '')
      + g.rows.map(r => `<tr>${d.columns.map(col => `<td class="${col.num ? 'num' : ''}">${cell(col, r[col.key])}</td>`).join('')}</tr>`).join('') + (g.totals ? tot(g.label || '計', g.totals) : '') + (g.foot ? tot(g.foot.label, g.foot.totals) : '')).join('')}${d.totals ? tot('総合計', d.totals) : ''}</tbody></table></div>` : '<div class="empty">対象データがありません</div>'; }
  const tlBar = kind === 'transfer-list' && d.groups?.length ? `<div class="sort-bar small" style="display:flex;gap:6px;align-items:center;margin-bottom:8px"><span class="muted">ソート順</span><button type="button" class="mini${tlSort.k ? ' primary' : ''}" data-act="tlSort">業者${tlSort.k ? (tlSort.dir > 0 ? ' ▲' : ' ▼') : ''}</button></div>` : '';
  if (showIn) { $('#' + showIn).innerHTML = `<section class="card glass">${tlBar}${body}</section>`; return; }   // ［検索］：画面に表示（Excel は出さない）
  if (reportCount(body)) { await saveXlsx(url + '&format=xlsx'); return toast(`${d.title} を Excel で出力しました`); } // 選択のポップアップは出さない（2026-10-27）
  modal({ title: `${d.title}`, body: reportConfirm(body, 'mr-body', d.sub || (d.from ? `${d.from} 〜 ${d.to}` : d.month), '') });
}
// 実行後は［配合計算を実行］の右に結果の Excel を出す（2026-11-17 ユーザー指示）。年月・締日を変えたら消す（別条件の結果と取り違えないため）
// 2026-11-25 から：ボタンは常に出し、その処理年月・締日で配合計算が未実行なら押せない（ユーザー指示）
function mixResultLink() { mixXlState('mx'); mixXlState('mr'); mixXlState('mi'); }
// 結果が無効（実行後に実在庫・仕入・在庫計上を変更）なら「やり直し」を表示する（2026-11-26 ユーザー指示）。user01 はボタンが無いので表示だけ
async function mixXlState(src) {
  const b = $(`#${src}-xl`), st = $(`#${src}-stale`), m = $(`#${src}-month`), cl = $(`#${src}-closing`), el = b || st; if (!el || !m || !cl) return;
  if (b) b.disabled = true; if (st) st.hidden = true; if (src === 'mx') $('#mx-ledger')?.classList.add('is-disabled'); if (!m.value) return;
  const key = `${m.value}|${cl.value}`; el.dataset.key = key;
  const r = await api(`/api/mix/status?${qs({ month: m.value, closing: cl.value })}`).catch(() => null);
  if (el.dataset.key !== key) return;   // 待つ間に条件が変わった
  if (b) { b.disabled = !r?.ran; b.title = r?.ran ? '' : r?.stale ? '実行後に実在庫登録・商品仕入・在庫計上で変更があったため無効です。配合計算をやり直すと出力できます' : '配合計算を実行すると出力できます'; }
  if (st) st.hidden = !r?.stale;
  // ［材料受払表］は配合計算の実行前は押せない（2026-11-26 ユーザー指示。user01 だけ → 同日 全員に）
  const lg = src === 'mx' && $('#mx-ledger'); if (lg) lg.classList.toggle('is-disabled', !r?.ran);
}
document.addEventListener('change', e => { const m = /^(mx|mr|mi)-(month|closing)$/.exec(e.target.id); if (m) mixXlState(m[1]); });
// 画面を描いたら（ボタンが現れたら）実行済みかを確かめる
// 会計連携：対象年月の初期表示＝次に処理する月（2026-11-27）。期間（前月21日〜当月20日）を横に出す
async function acMonthInit(el) {
  let m = '';
  let linked = false;
  try { const d = await api('/api/ar-post'); m = d.linked ? addMonths(d.linked.month, 1) : ''; linked = !!d.linked; } catch { /* 読めなければ今日から */ }
  if (!m) { const t = today(); m = Number(t.slice(8, 10)) > 20 ? addMonths(t.slice(0, 7), 1) : t.slice(0, 7); }
  if (!el.value) el.value = m;
  if (linked) { el.readOnly = true; el.title = '取込完了した月の翌月（順番どおり。変更できません）'; }   // 対象年月は表示項目（2026-11-27 打合せ 01:28）
  const t = $('#ac-month-to'); if (t && !t.value) t.value = el.value;
  acRangeShow();
}
const acRangeShow = () => { const a = $('#ac-month')?.value, b = $('#ac-month-to')?.value || a, r = $('#ac-range'); if (r) r.textContent = /^\d{4}-\d{2}$/.test(a || '') && /^\d{4}-\d{2}$/.test(b || '') ? `${acRange(a).from} 〜 ${acRange(b).to}${b > a ? `（${(+b.slice(0, 4) - +a.slice(0, 4)) * 12 + +b.slice(5) - +a.slice(5) + 1}か月）` : ''}` : ''; };
document.addEventListener('change', e => { if (e.target.id === 'ac-month' || e.target.id === 'ac-month-to') acRangeShow(); });
new MutationObserver(() => { const el = document.getElementById('ac-month'); if (el && !el.dataset.init) { el.dataset.init = '1'; acMonthInit(el); } }).observe(document.body, { childList: true, subtree: true });
new MutationObserver(() => { for (const src of ['mx', 'mr', 'mi']) { const b = document.getElementById(src + '-xl') || document.getElementById(src + '-stale'); if (b && !b.dataset.key) { b.dataset.key = '-'; mixXlState(src); } } }).observe(document.body, { childList: true, subtree: true });
// 配合計算モーダル（配合マスタ×材料単価＋経費単価 → 原価）は 2026-11-02 から画面から開かない（現行の配合計算処理とは別物。API は残す）
async function mixDialog() {
  const month = $('#mx-month').value, closing = $('#mx-closing').value, d = await api('/api/reports/misc/mix?' + qs({ month, closing }));
  const s0 = d.products.find(p => p.saved)?.saved || { denki: d.suggest.denki, touyu: d.suggest.touyu, seizou: d.suggest.seizou, ippann: d.suggest.ippann };
  // user01 はポップアップを出さずにそのまま実行して保存する（経費単価はポップアップの初期値と同じ：前回保存の値、なければ推定値。2026-11-26 ユーザー指示）
  if (isUser01()) {
    if (!canWrite()) return;
    const r = await post('/api/mix/save', { month, closing, denki: s0.denki, touyu: s0.touyu, seizou: s0.seizou, ippann: s0.ippann });
    mixResultLink(); toast(`配合計算を実行しました（材料受払の結果を保存${r.saved ? `・原価 ${r.saved} 製品` : ''}）`); return;
  }
  const body = (isUser01() ? '' : `<p class="note warn small">${esc(d.note)}</p>`) + (d.products.length ? d.products.map(p => `<h3 style="margin:10px 0 4px">${esc(p.item)} ${esc(p.name)} ${p.missing ? badge(`材料単価なし：${p.lines.filter(l => l.price === null).map(l => l.material).join('・')}`, 'red') : ''} ${p.ratio !== 100 ? badge(`配合率計 ${p.ratio}%`, 'amber') : ''}</h3>`
    + table([{ label: '材料', value: l => `${l.material} ${l.name}` }, { label: '配合率', num: 1, value: l => l.ratio + '%' }, { label: '材料単価', num: 1, value: l => (l.price === null ? '—' : yen(l.price)) }, { label: '単価根拠', value: l => l.source }, { label: '配合金額', num: 1, value: l => (l.cost === null ? '—' : yen(l.cost)) }], p.lines, { foot: ['配合単価', '', '', '', yen(p.haigo)] })
    + (p.saved ? `<p class="small muted">保存済（マスタ管理 → 原価（配合計算の結果・照会のみ））: 配合 ${yen(p.saved.haigo)} ＋ 電気 ${yen(p.saved.denki)} ＋ 灯油 ${yen(p.saved.touyu)} ＋ 製造 ${yen(p.saved.seizou)} ＋ 一般 ${yen(p.saved.ippann)} ＝ <b>${yen(p.saved.total)}</b> 円/単位</p>` : '')).join('')
    : '<div class="empty">配合マスタが登録されていないため原価は計算しません（マスタ管理 → 配合（製品の材料構成））。実行すると材料受払の計算結果だけを保存します</div>');
  // サンプル入力：経費単価を推定値（推定が 0 なら見本の値）にする（2026-11-01）
  const mixSample = f => [['denki', 110], ['touyu', 220], ['seizou', 330], ['ippann', 40]].forEach(([k, v]) => { if (f[k]) f[k].value = d.suggest[k] || v; });
  modal({ title: `配合計算 ${month}`, wide: true, submit: canWrite() ? '実行して保存' : undefined, sample: canWrite() && d.products.length ? mixSample : false, body: `${isUser01() ? '' : `<p class="small">［実行して保存］で材料受払の計算結果${d.products.length ? 'と原価（マスタ管理 → 原価（配合計算の結果・照会のみ））' : ''}を保存します。材料受払表はこの結果を出力します（同じ処理年月・締日でやり直すと上書き）。</p>`}${body}
    ${d.products.length ? `<h3 style="margin-top:12px">材料使用量の比較（理論＝製品出荷×配合率 ／ 実際＝材料受払）</h3>${table([{ label: '材料', value: u => `${u.material} ${u.name}` }, { label: '理論使用量', num: 1, value: u => u.theoretical }, { label: '実使用量', num: 1, value: u => u.actual ?? '—' }, { label: '差異', num: 1, html: u => u.diff === null ? '—' : `<span class="${Math.abs(u.diff) > Math.max(1, u.theoretical * 0.05) ? 'check-ng' : ''}">${u.diff}</span>` }], d.usage)}
    <h3 style="margin-top:12px">経費単価（推定・手修正可）</h3><p class="small muted">製品出荷数量 ${d.suggest.tons}／推定: 電気 ${yen(d.suggest.denki)}・灯油 ${yen(d.suggest.touyu)}・製造 ${yen(d.suggest.seizou)}・一般 ${yen(d.suggest.ippann)} 円/単位。${esc(d.suggest.basis)}</p><div class="form-grid">${[['denki', '電気'], ['touyu', '灯油'], ['seizou', '製造'], ['ippann', '一般']].map(([k, l]) => field(l + '（円）', `<input name="${k}" class="num" value="${s0[k]}">`)).join('')}</div>` : ''}`,
    onSubmit: async v => { const r = await post('/api/mix/save', { month, closing, ...v }); mixResultLink(month, closing); toast(`配合計算を実行しました（材料受払の結果を保存${r.saved ? `・原価 ${r.saved} 製品` : ''}）${r.skipped?.length && !isUser01() ? `。材料単価が無いため原価を保存しなかった製品：${r.skipped.join('、')}（マスタ管理 → 材料単価（配合計算用・手入力））` : ''}`, !!r.skipped?.length && !isUser01()); } });   // user01 は「確認してください」を出さず完了の通知だけ（2026-11-17）
  footFirst(`<a class="button" href="/api/reports/misc/mix?${qs({ month })}&format=xlsx" download>⇩ Excel</a>`);   // ［Excel］は下部（キャンセルの前）へ（2026-11-17 ユーザー指示）
}

async function pettyFundDialog() {
  const s = await api('/api/petty/settings');
  modal({ title: '小口現金 定額資金の設定', submit: '保存する', body: `<div class="form-grid">${field('定額資金（円）', `<input name="fund" class="num" value="${s.fund}">`, { req: 1 })}</div>`,
    onSubmit: async v => { await post('/api/petty/fund', v); toast('定額資金を保存しました'); } });
}
async function pettyRefillDialog() {
  const s = await api('/api/petty/settings');
  modal({ title: '小口現金の補充（受入）', submit: '補充を登録', sample: true, body: `<div class="form-grid">${field('補充日', `<input type="date" name="date" value="${today()}">`, { req: 1 })}${field('補充額（円）', '<input name="amount" class="num">', { req: 1 })}
    ${field('引出口座', `<select name="bankCode">${options(active('banks'), (active('banks').find(b => b.code === '041') || active('banks')[0])?.code)}</select>`, { req: 1 })}</div>
    ${table([{ label: '補充日', value: r => r.date }, { label: '補充額', num: 1, value: r => yen(r.amount) }, { label: '引出口座', value: r => r.bank }], s.refills, { empty: '補充の履歴はありません' })}`,
    onSubmit: async v => { await post('/api/petty/refill', v); toast('現金補充を登録しました'); } });
}
// ----- 仕訳・会計連携 -----
VIEWS.journals = async q => {
  const A = actions;
  A.acct = d => accountingDownload(d.format).catch(e => toast(e.message, true)); A.acctMaster = d => accountingMasterDownload(d.kind).catch(e => toast(e.message, true)); A.acctMasterIn = d => accountingMasterUpload(d.kind);
  const month = q.month || thisMonth(), tab = q.tab || 'list';
  A.tab = d => go('journals', { ...route.q, tab: d.tab });
  let body;
  if (route.sub === 'journal' || route.sub === 'link') return VIEWS.periods(q);   // 自動仕訳別月次確定・月次連携確認（2026-11-28 月次確定から移す）
  if (tab === 'lists') return journalListsView(q);
  if (tab === 'tb') {
    const tb = await api('/api/trial-balance?month=' + month);
    body = table([{ label: '科目', value: r => r.account }, { label: '科目名', value: r => r.name }, { label: '借方', num: 1, value: r => yen(r.debit) }, { label: '貸方', num: 1, value: r => yen(r.credit) }, { label: '差額(借-貸)', num: 1, value: r => yen(r.debit - r.credit) }], tb,
      { foot: ['合計', '', yen(tb.reduce((n, r) => n + r.debit, 0)), yen(tb.reduce((n, r) => n + r.credit, 0)), ''] });
  } else {
    // user01 は逆計上ができないため、取消された仕訳と逆仕訳は出さない（有効な仕訳だけ。2026-11-21 ユーザー指示）
    const list = (await api('/api/journals?' + qs({ month, pattern: q.pattern }))).filter(j => !isUser01() || (j.status !== 'REVERSED' && !j.reversalOf));
    // 並べ替え：日付・業務（パターン）・科目（先頭行の科目）。同順位は元の並び（2026-11-21 ユーザー指示）
    A.listSort = listSortAct;
    const ord = new Map(list.map((j, i) => [j, i])), acc = j => j.lines?.[0]?.account || '';
    const JN_SORT_FNS = { date: (a, b) => jaCmp(a.date, b.date) || ord.get(a) - ord.get(b), pattern: (a, b) => jaCmp(a.pattern, b.pattern) || ord.get(a) - ord.get(b), account: (a, b) => jaCmp(acc(a), acc(b)) || ord.get(a) - ord.get(b) };
    body = list.length ? sortBarOf('jn', [['date', '日付'], ['pattern', '業務'], ['account', '科目']]) + sortedBy('jn', list, JN_SORT_FNS).map(j => `<div style="margin-bottom:12px" class="${j.status === 'REVERSED' || j.reversalOf ? 'muted' : ''}"><div class="filters small"><b>#${j.id}</b><span>${esc(j.date)}</span>${badge(j.pattern + ' ' + j.patternName)}${isUser01() ? '' /* user01 は「元伝票 billing_head:… 版…」を出さない（2026-11-21 ユーザー指示） */ : `<span class="muted">元伝票 ${esc(j.source)}:${esc(j.sourceId)} 版${j.revision}</span>`}${j.reversalOf ? badge('逆仕訳 ← #' + j.reversalOf, 'amber') : ''}${j.status === 'REVERSED' ? badge('取消済', 'gray') : ''}</div>
      ${table([{ label: '貸借', value: l => l.side === 'D' ? '借方' : '貸方' }, { label: '科目', value: l => `${l.account} ${l.accountName || ''}` }, { label: '内訳', value: l => l.sub ? `${l.sub} ${l.subName}` : '' }, { label: '部門', value: l => l.dept }, { label: '税区分', value: l => l.tax },
        { label: '取引先', value: l => l.partner }, { label: '借方金額', num: 1, value: l => l.side === 'D' ? yen(l.amount) : '' }, { label: '貸方金額', num: 1, value: l => l.side === 'C' ? yen(l.amount) : '' }], j.lines)}</div>`).join('') : '<div class="empty">仕訳がありません</div>';
  }
  return page('仕訳・会計連携', '業務処理から自動作成された仕訳（journal_entry / journal_line）。取消は原仕訳を残し逆仕訳で記録します。会計システムの受入形式は確認待ちです（Q14/Q19）。',
    `${monthInput('month', month)}${tab === 'tb' ? '' /* ⇩CSV は機能一覧・決定事項台帳に根拠がないため出さない（2026-11-24 ユーザー指示） */ : `<select name="pattern" data-filter>${options(Object.entries(meta.patterns).map(([code, name]) => ({ code, name })), q.pattern, { blank: 'すべてのパターン' })}</select>${csvLink('journals', { month, pattern: q.pattern, ...(isUser01() ? { valid: 1 } : {}) })}`}`,
    `<section class="card glass" data-sub="list tb">${body}</section><div data-sub="export" style="display:grid;gap:16px">${accountingCard()}</div>`);
};
// ② 自動仕訳リスト 7種（帳票形式：借方・貸方併記、伝票合計・日付合計）
const monthStart = () => thisMonth() + '-01';
// 売掛金計上自動仕訳リスト（A01）は 売掛金計上 の画面と同じく 締日・対象期間（前月21日〜当月20日）で出す（2026-11-17 ユーザー指示）。　画面の「対象期間」欄は表示しない（2026-11-17 ユーザー指示）
// 締日は毎月20日（選んだ日の月の20日にそろえる）、初めは 売掛金計上 の次の締日。対象期間（前月21日〜当月20日）の A01 をすべて出す（20日締め以外の請求も含む。2026-11-17 ユーザー指示）
// bankOnly：支払メニューの「銀行別随時支払一覧表」から（帳票の選択は銀行別随時支払一覧表だけ。メニューは支払のまま）
async function journalListsView(q, bankOnly = false) {
  const A = actions, kind = meta.journalLists[q.list] && (bankOnly || q.list !== 'BANK') ? q.list : 'A01';   // 仕訳・会計連携からは銀行別随時支払一覧表を開かない（2026-11-24）
  // 期間はすべての自動仕訳リストで 締日（毎月20日）の年月を選び 前月21日〜当月20日（日付は入力させない。2026-11-27 ユーザー指示。以前は売掛金計上だけ）。銀行別随時支払一覧表は支払日の期間のまま
  const closing = kind === 'BANK' ? '' : /^\d{4}-\d{2}/.test(q.closing || '') ? q.closing.slice(0, 7) + '-20' : (await api('/api/ar-post')).next.to;
  const pFrom = closing ? addMonths(closing.slice(0, 7), -1) + '-21' : '', from = pFrom || q.from || monthStart(), to = closing || q.to || today();
  A.tab = d => go('journals', { tab: d.tab });
  A.print = () => { $('#print-area').innerHTML = `<section class="invoice-doc report-doc journal-doc"><h2>${esc(meta.journalLists[kind].title)}</h2><p>${closing ? `締日 ${closing} ／ ` : kind === 'B01' ? '' : `期間 ${from} 〜 ${to} ／ `}出力日 ${today()}</p>${$('#jl-body').innerHTML}</section>`; setTimeout(() => window.print(), 200); };
  // 状態の絞込（2026-11-21 ユーザー指示：在庫計上 → 取消 → 再計上 の履歴がすべて並び、見たい有効な仕訳が最後になるため）。既定は すべて
  const JL_STATUS = [['', 'すべて'], ['valid', '有効（取消・逆仕訳を除く）'], ['void', '取消済'], ['rev', '逆仕訳']], jst = isUser01() ? 'valid' : JL_STATUS.some(([k]) => k === q.status) ? q.status || '' : '';   // user01 は逆計上ができないため 状態 を出さず、有効な仕訳だけ（2026-11-21 ユーザー指示）
  const url = kind === 'BANK' ? '/api/reports/bank-payments?' + qs({ from, to }) : '/api/reports/journal-list?' + qs({ pattern: kind, from, to, ...(jst ? { status: jst } : {}) });
  const d = await api(url);
  let body;
  if (kind === 'BANK') {
    // 現行 HAR321 の並び（2026-11-04）：銀行名・支店名は支払元。銀行計・日付計は金額 4 列と支払方法計
    // 画面も帳票（Excel）と同じく支払日ごとに 1 つの表：見出しは 1 回、銀行ごとの明細の後に「銀行計」、最後に「日付計」の行（2026-11-24 ユーザー指示）
    const S = r => r._sum, amt = k => r => yen(r[k]);
    const cols = [{ label: 'ｺｰﾄﾞ', value: r => (S(r) ? '' : r.vendor) }, { label: '業者名', value: r => (S(r) ? '' : r.vendorName) }, { label: '伝票No.', value: r => (S(r) ? '' : r.no) }, { label: '日付', value: r => (S(r) ? '' : r.date.slice(2).replaceAll('-', '/')) },
      { label: '請求金額', num: 1, value: amt('billed') }, { label: '相殺金額', num: 1, value: amt('offset') }, { label: '安全協力費', num: 1, value: amt('safety') }, { label: '手数料', num: 1, value: amt('fee') }, { label: '業者計', num: 1, value: r => (S(r) ? '' : yen(r.vendorTotal)) },
      { label: '支払方法計', num: 1, value: r => (S(r) ? yen(r.total) : r.methodTotal == null ? '' : yen(r.methodTotal)) }, { label: '支払方法', value: r => (S(r) ? r._sum : r.method) }, { label: '銀行名', value: r => (S(r) ? r.bankName || '' : r.fromBankName) }, { label: '支店名', value: r => (S(r) ? r.branchName || '' : r.fromBranchName) }];
    body = d.days.length ? d.days.map(day => { const [y, m, dd] = day.date.split('-');
      const rows = [...day.banks.flatMap(g => [...g.rows, { ...g, _sum: '銀行計' }]), { ...day.sums, _sum: '日付計' }];
      return `<h3 style="margin:10px 0 6px">${y.slice(2)} 年 ${Number(m)} 月 ${Number(dd)} 日支払</h3>` + table(cols, rows, { rowClass: r => (S(r) ? 'subtotal' : '') }); }).join('') : '<div class="empty">対象期間の支払はありません</div>';
  } else {
    // 現行の自動仕訳リスト（HAR363・HAR413・HAR152・HAR733・CS5785）と同じ 2 段の並び（Excel の JOURNAL_HEAD と同じ 18 列。2026-11-04）。総合計の行は無い
    const yy = x => (x ? `${x.slice(2, 4)}/${x.slice(5, 7)}/${x.slice(8, 10)}` : ''), amt = x => (x?.account ? x.amount : '');
    const tr = (cells, cls = '', tag = 'td') => `<tr class="${cls}">${Array.from({ length: 18 }, (_, k) => { const v = cells[k] ?? ''; return `<${tag} class="${typeof v === 'number' ? 'num' : ''}">${typeof v === 'number' ? yen(v) : esc(v)}</${tag}>`; }).join('')}</tr>`;
    const head = tr({ 0: '日付', 1: '部', 2: '科目', 3: '内訳1', 4: '内訳2', 5: '処税率', 6: '借方金額', 7: '工種CD', 8: '摘要1', 9: '摘要1（借方）', 10: '摘要2（借方）', 11: '部', 12: '科目', 13: '内訳1', 14: '内訳2', 15: '処税率', 17: '元伝票' }, '', 'th')
      + tr({ 0: '伝票No', 1: '科目名', 3: '内訳1名', 7: '工種CD', 8: '摘要1', 9: '摘要1（貸方）', 10: '摘要2（貸方）', 11: '科目名', 13: '内訳1名', 16: '貸方金額', 17: '状態' }, '', 'th');
    const total = (label, v) => tr({ 6: v, 9: label, 16: v }, 'subtotal');
    let html = '', last = null;
    for (const sl of d.slips) {
      if (last && sl.date !== last) html += total('日付合計', d.dates.find(x => x.date === last).total); last = sl.date;
      const cls = sl.status && !sl.status.endsWith('を含む') ? 'muted' : '';
      sl.pairs.forEach((p, k) => { const dr = p.dr || {}, cr = p.cr || {};
        html += tr({ 0: k ? '' : yy(sl.date), 1: dr.dept, 2: dr.account, 3: dr.sub, 4: dr.sub2, 5: dr.tax, 6: amt(dr), 8: dr.memo1Code, 9: dr.memo1, 10: dr.memo2, 11: cr.dept, 12: cr.account, 13: cr.sub, 14: cr.sub2, 15: cr.tax, 17: k || kind === 'A01' ? '' : sl.sourceNo }, cls)   /* A01 は元伝票（C…〜C…（N件））を出さない（Excel と同じ。2026-11-17） */
          + tr({ 0: k ? '' : sl.slipNo, 1: dr.accountName, 3: dr.subName, 8: cr.memo1Code, 9: cr.memo1, 10: cr.memo2, 11: cr.accountName, 13: cr.subName, 16: amt(cr), 17: k ? '' : sl.status }, cls); });
      html += total('伝票合計', sl.total);
    }
    if (last) html += total('日付合計', d.dates.find(x => x.date === last).total);
    body = d.slips.length ? `<div class="table-wrap"><table class="jl"><thead>${head}</thead><tbody>${html}</tbody></table></div>` : '<div class="empty">対象期間の仕訳はありません</div>';
  }
  const kinds = Object.entries(meta.journalLists).filter(([code]) => (bankOnly ? code === 'BANK' : code !== 'BANK' /* 仕訳・会計連携のメニューには置かない（2026-11-24 ユーザー指示。支払 → 銀行別随時支払一覧表だけ） */)).map(([code, v]) => ({ code, name: v.title }));
  return page('仕訳・会計連携', '自動仕訳リストは現行帳票（⑥⑦⑨・資料ア〜エ）と同じ項目・2段の並びで表示・Excel出力します（削減案5：同一フォーマット）。',
    `${bankOnly ? '<input type="hidden" name="list" value="BANK" data-filter>' /* 選択肢が 1 つだけのプルダウンは出さない（2026-11-24 ユーザー指示） */ : `<select name="list" data-filter>${options(kinds, kind, { label: r => r.name })}</select>`}${closing ? `<label class="field">締日<span style="display:flex;align-items:center;gap:4px"><input type="month" name="closing" value="${closing.slice(0, 7)}" data-filter style="width:140px">20日</span></label>`
       : bankOnly ? `<label class="field">支払日（開始）<input type="date" name="from" value="${from}" data-filter></label><label class="field">支払日（終了）<input type="date" name="to" value="${to}" data-filter></label>` /* 期間のラベル（2026-11-24 ユーザー指示） */
       : `<input type="date" name="from" value="${from}" data-filter><input type="date" name="to" value="${to}" data-filter>`}${bankOnly ? '' : '<input type="hidden" name="tab" value="lists" data-filter>'}${kind === 'BANK' || isUser01() ? '' : `<label class="field">状態<select name="status" data-filter data-after-search>${JL_STATUS.map(([k, l]) => `<option value="${k}"${k === jst ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`}
     <a class="button" href="${url}&format=xlsx" download>⇩ Excel</a>`,
    `<section class="card glass"><div class="card-head"><h2>${esc(d.title)}</h2><span class="muted small">${closing ? `締日 ${closing}（${pFrom} 〜 ${to}）` : `${from} 〜 ${to}`}</span></div><div id="jl-body">${body}</div></section>`);
}

// ----- 帳票・データ出力 -----
const AR_SORT_FNS = { cust: (a, b) => jaCmp(a.customer, b.customer), closing: (a, b) => (Number(a.closing) - Number(b.closing)) || jaCmp(a.customer, b.customer), opening: (a, b) => (Number(a.opening) - Number(b.opening)) || jaCmp(a.customer, b.customer) };
// 未払残高一覧の並べ替え：業者（コードの数字順。2026-11-21 ユーザー指示。Excel の並びは変えない）
const AP_SORT_FNS = { vendor: (a, b) => jaCmp(a.vendor, b.vendor) };
VIEWS.reports = async q => {
  const A = actions;
  A.acct = d => accountingDownload(d.format).catch(e => toast(e.message, true)); A.acctMaster = d => accountingMasterDownload(d.kind).catch(e => toast(e.message, true)); A.acctMasterIn = d => accountingMasterUpload(d.kind);
  A.misc = d => miscReport(d.kind, d.src).catch(e => toast(e.message, true)); A.jvAlloc = () => jvAllocDialog().catch(e => toast(e.message, true));
  A.listSort = listSortAct;   // 売掛金残高一覧の並べ替え：得意先・締日・開始残高（2026-11-21 ユーザー指示。Excel の並びは変えない）
  // 売掛金残高一覧・未払残高一覧：「検索」は Excel と同じ行に置く（2026-11-06 ユーザー指示。以前は空欄の案内文の横に出ていた）
  const month = q.month || thisMonth(), [ar, ap] = await Promise.all([api('/api/reports/ar'), api('/api/reports/ap')]);
  const exp = [['shipments', '売上明細'], ['invoices', '請求一覧'], ['receipts', '入金一覧'], ['journals', '仕訳（会計連携用）'], ['payments', '支払・振込データ'], ['expenses', '定時請求・小口'], ['purchases', '仕入'], ['inventory', '在庫']];
  return page('帳票・データ出力', 'CSVはExcelで開けるUTF-8(BOM付き)形式です。', monthInput('month', month), `
    <section class="card glass" data-sub="csv"><div class="card-head"><h2>CSV出力（${esc(month)}）</h2></div><div class="filters">${exp.map(([k, l]) => `<a class="button" href="/api/export/${k}?month=${month}" download>⇩ ${l}</a>`).join('')}<a class="button" href="/api/export/ar" download>⇩ 売掛金残高</a><a class="button" href="#journals?tab=lists">自動仕訳リスト（帳票7種）→</a><a class="button" href="/api/export/ap" download>⇩ 未払残高</a></div></section>
    <section class="card glass" data-sub="ar"><div class="card-head"><h2>売掛金残高一覧</h2></div><div class="filters" style="margin-bottom:10px"><button type="button" class="primary" data-search>検索</button><a class="button" href="/api/reports/ar?format=xlsx" download>⇩ Excel</a></div>${ar.length ? sortBarOf('ar', [['cust', '得意先'], ['closing', '締日'], ['opening', '開始残高']]) : ''}${table([{ label: '得意先', value: r => `${r.customer} ${r.name}` }, { label: '締日', num: 1, value: r => r.closing === 31 ? '月末' : r.closing + '日' }, { label: '開始残高', num: 1, value: r => yen(r.opening) },
      { label: '請求累計', num: 1, value: r => yen(r.billed) }, { label: '消込累計', num: 1, value: r => yen(r.received) }, { label: '売掛残高', num: 1, value: r => yen(r.balance) }, { label: '期日超過', num: 1, html: r => r.overdue ? `<span class="check-ng">${yen(r.overdue)}</span>` : '0' }, { label: '未請求(税抜)', num: 1, value: r => yen(r.unbilled) }], sortedBy('ar', ar, AR_SORT_FNS),
      { foot: ['合計', '', yen(ar.reduce((n, r) => n + r.opening, 0)), yen(ar.reduce((n, r) => n + r.billed, 0)), yen(ar.reduce((n, r) => n + r.received, 0)), yen(ar.reduce((n, r) => n + r.balance, 0)), yen(ar.reduce((n, r) => n + r.overdue, 0)), yen(ar.reduce((n, r) => n + r.unbilled, 0))] })}</section>
    <div data-sub="itempu">${miscCard('商品別仕入一覧', '', rangeInputs('rpu', '仕入日'), '<button data-act="misc" data-kind="item-purchase-list" data-src="rpu">⇩ Excel</button>') /* 商品仕入 › 商品別仕入一覧と同じ（2026-11-24 打合せ No.24） */}</div>
    <section class="card glass" data-sub="ap"><div class="card-head"><h2>未払残高一覧</h2></div><div class="filters" style="margin-bottom:10px"><button type="button" class="primary" data-search>検索</button><a class="button" href="/api/reports/ap?format=xlsx" download>⇩ Excel</a></div>${ap.length ? sortBarOf('ap', [['vendor', '業者']]) : ''}${table([{ label: '業者', clipW: 40 /* 業者名を … で切らない（2026-11-21 ユーザー指示） */, value: r => `${r.vendor}　　${r.name}` /* コードと業者名の間を広く（全角 2 文字。2026-11-21 ユーザー指示） */ }, { label: '計上累計', num: 1, value: r => yen(r.billed) }, { label: '支払累計', num: 1, value: r => yen(r.paid) }, { label: '未払残高', num: 1, value: r => yen(r.balance) }], sortedBy('ap', ap, AP_SORT_FNS))}</section><div data-sub="csv">${accountingCard()}</div><div data-sub="jv">${jvReportsCard()}</div><div data-sub="jvalloc">${jvAllocCard()}</div><div data-sub="daily">${dailyReportsCard()}</div>`);
};

// ----- 月次確定 -----
// 日時の列は 月/日 だけ出し、日時・実行者はマウスを重ねて表示（横スクロールを出さない。2026-11-27 ユーザー指示）
const tsCell = full => full ? `<span class="small" style="white-space:nowrap;cursor:help;border-bottom:1px dotted currentColor" title="${esc(full)}">${esc(String(full).slice(5, 10).replace('-', '/'))}</span>` : '';
VIEWS.periods = async (q = {}) => {
  const A = actions;
  const p = await api('/api/periods');
  A.check = async d => { const issues = await api('/api/periods/check?month=' + d.month); $(`#chk-${d.month}`).innerHTML = issues.length ? `<div style="display:flex;align-items:center;gap:12px"><ul class="list check-ng small" style="margin:0">${issues.map(i => `<li>${esc(i)}</li>`).join('')}</ul><button class="mini" data-act="checkDetail" data-month="${d.month}">詳細</button></div>` : '<span class="check-ok small">確定可能です</span>'; };
  // 確定前チェックの結果を明細で表示（未請求の出荷がある得意先・未発行の請求書。2026-11-21 ユーザー指示）
  A.checkDetail = async d => {
    const k = await api('/api/periods/check?' + qs({ month: d.month, detail: 1 }));
    modal({ title: `確定前チェック 詳細（${d.month}）`, wide: true, body: `
      ${k.unbilled.length ? `<h3>未請求の出荷がある得意先（${k.unbilled.length}社・${yen(k.unbilledCount)}件）</h3><div class="table-wrap" style="max-height:30vh;overflow:auto">${table([{ label: '得意先', value: r => `${r.customer}　${r.name}` }, { label: '締日', value: r => r.closing }, { label: '未請求出荷', num: 1, value: r => r.count + '件' }], k.unbilled)}</div>` : ''}
      ${k.draftList.length ? `<h3 style="margin-top:12px">未発行の請求書（${k.draftList.length}件）</h3><div class="table-wrap" style="max-height:40vh;overflow:auto">${table([{ label: '締日', value: r => r.closing }, { label: '得意先', value: r => `${r.customer}　${r.name}` }, { label: '現場', value: r => `${r.field}　${r.fieldName}` }, { label: '請求額（税込）', num: 1, value: r => yen(r.amount) }], k.draftList, { foot: ['合計', '', '', yen(k.draftList.reduce((n, r) => n + r.amount, 0))] })}</div>` : ''}
      ${k.unbilled.length || k.draftList.length ? '<p class="small muted" style="margin-top:8px">「請求締め・発行」で請求を作成・発行してから確定します。</p>' : '<p class="check-ok">確定可能です</p>'}` });
  };
  // 確定：先にチェックし、未請求・未発行があれば一覧（得意先・締日・件数）を見せて「それでも確定する」を選べるようにする
  A.close = async d => {
    const k = await api('/api/periods/check?' + qs({ month: d.month, detail: 1 })), open = k.unbilled.length || k.drafts;
    if (!open) return confirmBox('月次確定', `${d.month} を確定します。確定後はこの月の日付で登録・変更・取消ができません。`, () => post('/api/periods/close', { month: d.month }).then(() => { toast('確定しました'); render(); }), '確定する');
    modal({ title: `月次確定（${d.month}）`, submit: '確定する', danger: true, wide: true, body: `<p>${esc(d.month)} を確定します。確定後はこの月の日付で登録・変更・取消ができません。</p>
      <div class="note" style="margin:10px 0"><b class="check-ng">確定前チェックで未処理があります</b>：未請求の出荷がある得意先 <b>${k.unbilled.length}社（${yen(k.unbilledCount)}件）</b>${k.drafts ? `・未発行の請求書 <b>${k.drafts}件</b>` : ''}。<br>通常は「請求締め・発行」で請求を作成・発行してから確定します。</div>
      ${k.unbilled.length ? `<details><summary>未請求の出荷がある得意先（${k.unbilled.length}社）</summary><div style="max-height:260px;overflow:auto;margin-top:6px">${table([{ label: '得意先', value: r => `${r.customer} ${r.name}` }, { label: '締日', value: r => r.closing }, { label: '未請求出荷', num: 1, value: r => r.count + '件' }], k.unbilled)}</div></details>` : ''}
      <label class="field wide" style="margin-top:12px"><span><input type="checkbox" name="force"> 未請求・未発行があっても確定する（テスト・移行データ用。操作履歴に記録します）</span></label>`,
      onSubmit: async v => { if (v.force !== 'on') throw Error('未請求・未発行があるため確定できません。確定する場合は「未請求・未発行があっても確定する」にチェックしてください'); await post('/api/periods/close', { month: d.month, force: true }); toast('確定しました'); render(); } });
  };
  // 仮更新（更新区分 2）・年次更新の選択は設けない（D-057：月次整理→自動仕訳→会計システムへ取込。会計の月次更新は会計システム側。2026-11-12 結合テスト IT-11）
  A.reopen = d => confirmBox('確定解除', `${d.month} の確定を解除します。`, () => post('/api/periods/reopen', { month: d.month }).then(() => { toast('解除しました'); render(); }), '解除する');
  // 仕訳別確定（2026-11-26 ユーザー指示）：月次確定（月全体）のほかに、自動仕訳 4 種（入金・支払内訳は対象外、2026-11-27）ごとに月を確定・解除するポップアップ。
  // 確定した仕訳を作る業務（例 定時請求自動仕訳＝定時請求の登録・修正・取消・定時請求計上）は、その月の日付で止まる
  const jcHtml = (month, k) => (k.linked ? `<p class="note small">${esc(month)} は取込完了済み（会計連携済み。${esc(String(k.linked.at))} / ${esc(k.linked.by)}）のため、確定・解除はできません。</p>` : '') + (k.monthClosed ? `<p class="note small">${esc(month)} は月次確定済みです（${jst(k.monthClosed.at, 16)} / ${esc(k.monthClosed.by)}）。すべての仕訳が確定しています。仕訳別に解除するには、先に月次確定を解除してください。</p>` : '')
      + table([{ label: '自動仕訳', value: r => r.name }, { label: '状態', html: r => k.monthClosed || r.closed ? badge('確定済', 'green') : badge('未確定', 'gray') },
        { label: '確定日時 / 実行者', value: r => r.closed ? `${jst(r.closedAt, 16)} / ${r.closedBy}` : k.monthClosed ? '（月次確定）' : '' },
        { label: '', html: r => !isAdmin() || k.monthClosed || k.linked /* 取込完了の後は［解除］を出さない（2026-11-29 ユーザー指示） */ ? '' : r.closed ? `<button type="button" class="mini danger" data-act="jcDo" data-op="reopen" data-month="${esc(month)}" data-pattern="${r.pattern}">解除</button>` : r.auto ? `<span class="small">${esc(r.auto)}の［実行］で確定</span>` /* 実行＝自動確定、解除だけ手で（2026-11-27 打合せ） */ : `<button type="button" class="mini primary" data-act="jcDo" data-op="close" data-month="${esc(month)}" data-pattern="${r.pattern}">確定</button>` }], k.items);
  const jcRender = async month => { const k = await api('/api/periods/journals?' + qs({ month })), box = $('dialog[open] #jc-body'); if (box) box.innerHTML = jcHtml(month, k); };
  A.jclose = d => {
    const def = d?.month || (p.months.find(m => !m.closed) || p.months[0])?.month || today().slice(0, 7);   // 行の［仕訳別確定］はその月を開く（2026-11-26）
    // 月は一覧の行で決まっているので選択欄は出さず、表題に月を出す（2026-11-26 ユーザー指示）
    modal({ title: `月次締め確認　${def.replace('-', '/')}`, wide: true, body: '<div id="jc-body"></div>', onOpen: () => { jcRender(def).catch(err => toast(err.message, true)); } });
  };
  A.jcDo = async d => {
    try { await post(`/api/periods/journals/${d.op}`, { month: d.month, pattern: d.pattern }); toast(d.op === 'close' ? '確定しました' : '解除しました'); if ($('dialog[open] #jc-body')) await jcRender(d.month); else render(); }
    catch (e) { toast(e.message, true); }
  };
  // 小メニュー 仕訳別確定：対象年月（初期は未確定の月）を変えるとその月を表示（2026-11-27 ユーザー指示）
  const jm = /^\d{4}-\d{2}$/.test(q.month || '') ? q.month : ((p.months.find(m => m.closed || m.allJournals) ? { month: addMonths(p.months.find(m => m.closed || m.allJournals).month, 1) } : null) /* 初期は月次確定した最後の月の翌月（次に確定する月。2026-11-27 ユーザー指摘：12 月が出て 11 月の確定が見えない） */ || p.months.find(m => !m.closed) || p.months[0])?.month || today().slice(0, 7);
  const jk = route.sub === 'journal' ? await api('/api/periods/journals?' + qs({ month: jm })) : null;
  // 連携取込完了（2026-11-27 ユーザー指示）：勘定奉行に取り込んだ月に［取込完了］。月の順番どおり、戻せない
  const lk = route.sub === 'link' ? await api('/api/accounting/link') : null;
  A.linkDone = d => confirmBox('取込完了', `${d.month === d.end ? d.month : `${d.month}〜${d.end}`}（${d.from}〜${d.to}）を取込完了にします。勘定奉行への取込が終わっていることを確認してください。取込完了にすると元に戻せず、この期間の計上・登録・修正ができなくなります。${lk.unposted ? `　【注意】入金計上・支払計上をしていない入金・支払があります：${lk.unposted}。取込完了にすると、この期間はもう計上できません（入金計上・支払計上 で先に［実行］してください）。` : ''}`,
    () => post('/api/accounting/link/complete', { month: d.month, force: !!lk.unposted }).then(() => { toast('取込完了にしました'); render(); }), '取込完了にする');
  const linkHtml = !lk ? '' : `<p class="note small">勘定奉行 受入CSV の出力（会計連携）は何度でもできます。勘定奉行への取込が終わった月に［取込完了］を押してください。［取込完了］は、自動仕訳 4 種がすべて確定済みで受入CSV を出力した月に出ます。取込完了は月の順番どおりで、元に戻せません。</p>`
    + table([{ label: '月', value: r => r.month }, { label: '期間', value: r => `${r.from.slice(5).replace('-', '/')}〜${r.to.slice(5).replace('-', '/')}` },
      ...Object.entries(lk.journalNames).map(([k, name]) => ({ label: name, html: r => r.journals[k] ? '<span class="check-ok">✓</span>' : '<span class="small">－</span>' })),
      // 確定の状態・確定日時（月次確定履歴照会から移す。月次確定済み、または自動仕訳 4 種がすべて確定済みなら確定済。2026-11-27 ユーザー指示）
      { label: '確定状態', html: r => (pm => pm?.closed || pm?.allJournals || r.allClosed ? badge('確定済', 'green') : badge('未確定', 'gray'))(p.months.find(x => x.month === r.month)) },
      { label: '確定日', html: r => tsCell((pm => pm?.closed ? `${jst(pm.closedAt, 16)} / ${pm.closedBy}` : pm?.allJournals ? `${jst(pm.journalsAt, 16)} / ${pm.journalsBy}` : '')(p.months.find(x => x.month === r.month))) },
      { label: 'CSV出力日', html: r => tsCell(r.exported ? `${String(r.exported.at).slice(0, 16)} / ${r.exported.by}（${r.exported.slips}件${r.exported.again ? '・再出力' : ''}）` : '') },
      { label: '送信状態', html: r => r.linked ? badge('取込完了', 'green') : r.exported ? badge('出力済', 'amber') : badge('未出力', 'gray') },
      { label: '取込完了日', html: r => tsCell(r.linked ? `${r.linked.at} / ${r.linked.by}` : '') },
      { label: '', html: r => !isAdmin() || r.linked ? '' : !r.allClosed ? '<span class="small">未確定あり</span>' : !r.exported ? '<span class="small">CSV未出力</span>' : r.withNext ? `<span class="small">${esc(lk.next)} と一緒に取込完了</span>` : !r.next ? '<span class="small">前の月の取込完了の後</span>'
        : `<button type="button" class="mini primary" data-act="linkDone" data-month="${r.month}" data-end="${r.doneTo || r.month}" data-from="${r.from}" data-to="${r.doneTo ? `${r.doneTo}-20` : r.to}">取込完了${r.doneTo && r.doneTo !== r.month ? `（〜${r.doneTo}）` : ''}</button>` } /* ボタンが出ない月は理由を出す（2026-11-27 ユーザー指摘「ボタンが見えない」） */], lk.months);
  return page(route.name === 'journals' ? '仕訳・会計連携' : '月次確定', `確定した月の伝票は登録・変更・取消ができなくなります。確定・解除は管理者のみ実行できます。${route.name === 'journals' ? '［月次締め確認］で自動仕訳の種類ごとにも確定できます。' : ''}`, '' /* ［仕訳別確定］は各月の［確定］の前（2026-11-26 ユーザー指示。以前は画面右上） */, `<section class="card glass" data-sub="journal"><div class="filters"><label class="field">対象年月<input type="month" id="jc-month" value="${jm}"></label></div>${jk ? jcHtml(jm, jk) : ''}</section>
    <section class="card glass" data-sub="link">${linkHtml}</section>
    <section class="card glass" data-sub="close">${route.sub !== 'close' ? '' : table([{ label: '月', value: r => r.month + (r.fiscalEnd ? '（決算月）' : '') }, { label: '期間', value: r => `${r.from.slice(5).replace('-', '/')}〜${r.to.slice(5).replace('-', '/')}` },
      { label: '状態', html: r => r.closed ? badge('確定済', 'green') : badge('未確定', 'gray') }, { label: '確定日時 / 実行者', value: r => r.closed ? `${jst(r.closedAt, 16)} / ${r.closedBy}` : '' },
      /* 一括の月次確定（2026-11-28 ユーザー指示：以前の画面に戻す）。［確定］は確定前チェックをして未請求・未発行があれば一覧を出す。解除は後の月から順に */
      { label: '', html: r => !isAdmin() ? '' : r.closed ? (r.kind === '1' ? '' : `<button class="mini danger" data-act="reopen" data-month="${r.month}">解除</button>`) : `<button class="mini primary" data-act="close" data-month="${r.month}">確定</button>` }], p.months)}</section>
    `);
};

// ----- マスタ管理 -----
// マスタの「有効のみ」は切り替えたらすぐ表示し直す
document.addEventListener('change', e => { if (e.target.id === 'm-active' && route.name === 'masters') actions.search?.(); });
document.addEventListener('change', e => { if (e.target.id === 'jc-month' && ['periods', 'journals'].includes(route.name) && /^\d{4}-\d{2}$/.test(e.target.value)) go(route.name, { month: e.target.value }); });
// 一覧のページ分け（マスタ・現場2 共通。2026-11-06 ユーザー指示：件数が多いと表の下の横スクロールバーが見えない）。15件ごと、ナビゲーションは表の上・右寄せ。ボタンは data-act="mpage"
function pageNav(list, page, per = 15) {
  const pages = Math.max(1, Math.ceil(list.length / per)), pg = Math.min(pages, Math.max(1, Number(page) || 1)), shown = list.slice((pg - 1) * per, pg * per);
  if (pages <= 1) return { shown, html: '' };
  const from = Math.max(1, Math.min(pg - 4, pages - 9)), nums = Array.from({ length: Math.min(10, pages) }, (_, i) => from + i);
  const b = (p, label, title, dis) => `<button type="button" class="mini ${p === pg && !title ? 'primary' : ''}" data-act="mpage" data-page="${p}" ${dis ? 'disabled' : ''} ${title ? `title="${title}"` : ''}>${label}</button>`;
  return { shown, html: `<div class="pager">${b(1, '«', '最初', pg === 1)}${b(pg - 1, '‹', '前へ', pg === 1)}${nums.map(p => b(p, p)).join('')}${b(pg + 1, '›', '次へ', pg === pages)}${b(pages, '»', '最後', pg === pages)}<span class="muted small">${list.length} 件中 ${(pg - 1) * per + 1}〜${Math.min(pg * per, list.length)} 件（${pg} / ${pages} ページ）</span></div>` };
}
// 1:n 入力画面（2026-11-06 ユーザー指示）：①親マスタの一覧（子の件数）→ ②選んだ親の子一覧 → ［編集］で子マスタの編集、［＋ 新規登録］で空欄の登録画面（親だけ入れておく）
// 現場2 = 得意先 → 現場、内訳科目2 = 勘定科目 → 内訳科目、得意先別単価2 = 商品 → 得意先別単価（商品ごとの得意先の単価、2026-11-07 ユーザー指示）。データは元のマスタと同じ
const priceSite = r => { if (!r.site) return '（得意先共通）'; const s = (masters.sites || []).find(x => x.customer === r.customer && `${x.code}|${x.suffix}` === r.site); return `${r.site.replace('|', '-')} ${s?.name || ''}`; };
// 小メニューの名前は元のマスタと同じ（「2」を付けない。元のマスタは「…1」。2026-11-24 ユーザー指示）。user01 で照会だけのマスタ（勘定科目・内訳科目）は名前に「（照会のみ）」
const ONE_TO_MANY = {
  sites2: { label: '現場マスタ', after: 'sites', parent: 'customers', child: 'sites', ref: 'customer', pLabel: '得意先', cLabel: '現場', cCode: '現場コード', cKey: r => [r.code, `${r.code}-${r.suffix}`, `${r.code}${r.suffix}`],
    cols: [['現場コード', r => r.code], ['枝番', r => r.suffix], ['現場名1', r => r.name], ['現場名2', r => r.name2 || '']] },
  subaccounts2: { label: '内訳科目マスタ', after: 'subaccounts', parent: 'accounts', child: 'subaccounts', ref: 'account', pLabel: '勘定科目', cLabel: '内訳科目', cCode: '内訳コード', cKey: r => [r.code],
    cols: [['内訳コード', r => r.code], ['内訳名', r => r.name]] },
  prices2: { label: '得意先別単価', after: 'prices', parent: 'items', child: 'prices', ref: 'item', pLabel: '商品', cLabel: '得意先別単価', cCode: '得意先コード', cKey: r => [r.customer],
    cols: [['得意先', r => `${r.customer} ${nameOf('customers', r.customer)}`], ['現場', priceSite], ['単価', r => yen(r.price), 1], ['運賃', r => yen(r.freight), 1],
      ['適用単価', r => r.applyPrice ? yen(r.applyPrice) : '', 1], ['適用運賃', r => r.applyFreight ? yen(r.applyFreight) : '', 1], ['適用期間', r => r.start ? `${r.start}〜${r.end}` : '']] },
  // 金融機関2 = 銀行 → 支店（2026-11-19 ユーザー指示）。金融機関マスタは銀行と支店が同じマスタ（支店番号が空欄＝銀行）なので split で親子に分ける
  bankdir2: { label: '金融機関（銀行・支店）', after: 'bankdir', parent: 'bankdir', child: 'bankdir', ref: 'bank', pLabel: '銀行', cLabel: '支店', split: true, cCode: '支店番号', cKey: r => [r.branch],
    cols: [['支店番号', r => r.branch], ['支店名', r => r.name], ['カナ（全銀用）', r => r.kana || '']] },
};
async function oneToManyView(q) {
  const A = actions, kind = q.kind, d = ONE_TO_MANY[kind];
  let parents, children;
  if (d.split) { const all = masters[d.child] = await api('/api/masters/' + d.child); parents = all.filter(r => !r.branch).map(r => ({ ...r, code: r[d.ref] })); children = all.filter(r => r.branch); }
  else { [parents, children] = await Promise.all([api('/api/masters/' + d.parent), api('/api/masters/' + d.child)]); masters[d.parent] = parents; masters[d.child] = children; }
  A.mpage = x => go('masters', { ...q, page: x.page });
  const desc = `${d.pLabel}ごとの${d.cLabel}数を一覧し、${d.pLabel}を選ぶとその${d.pLabel}の${d.cLabel}を一覧・編集・新規登録します（${d.cLabel}マスタと同じデータ）。`;
  const state = r => r.active ? badge('有効', 'green') : badge('無効', 'gray');
  if (!q.parent) {
    const term = (q.search || '').trim().toLowerCase(), count = {};
    for (const x of children) count[x[d.ref]] = (count[x[d.ref]] || 0) + 1;
    const list = term ? parents.filter(c => `${c.code} ${c.name}`.toLowerCase().includes(term)) : parents, { shown, html } = pageNav(list, q.page);
    // 親コード・子コードの入力欄（2026-11-24 ユーザー指示）：両方空欄＝親の一覧（従来どおり）、親コードだけ＝その親の子の一覧、親・子コード＝その子の編集画面。
    // 親コードが一致しないときは従来どおりコード・名称の部分一致で親を絞り込む
    A.search = () => { const p = $('#s2-search').value.trim(), c = $('#s2-child').value.trim(), hit = p && parents.find(x => x.code === p);
      if (!p && c) return toast(`${d.pLabel}コードを入力してください`, true);
      if (!hit) { if (c) return toast(`${d.pLabel}コード「${p}」はありません`, true); return go('masters', { kind, search: p }); }
      go('masters', { kind, parent: p, ...(c ? { edit: c } : {}) }); };
    A.pick = x => go('masters', { kind, parent: x.code, back: q.search || '' });
    // 親の新規登録ボタンは設けない（2026-11-24 いったん追加 → 同日ユーザー指示で削除。親の一覧は子が 0 件の親も出すので、親は元のマスタで登録）
    return page('マスタ管理', desc, `<input id="s2-search" placeholder="${d.pLabel}コード（名称の一部でも可）" title="${d.pLabel}コード" value="${esc(q.search || '')}" style="width:200px"><input id="s2-child" placeholder="${d.cCode}" title="${d.cCode}（${d.pLabel}コードと両方入れると編集画面）" style="width:140px"><button class="primary" data-act="search">検索</button>`,
      `<section class="card glass master-list">${term ? `<p class="muted small">「${esc(q.search)}」の検索結果 ${list.length} / ${parents.length} 件</p>` : ''}${html}${table([{ label: '', html: r => `<button class="mini" data-act="pick" data-code="${esc(r.code)}">選択</button>` },
        { label: d.pLabel + 'コード', value: r => r.code }, { label: d.pLabel + '名', value: r => r.name }, { label: d.cLabel + '数', num: 1, value: r => (count[r.code] || 0).toLocaleString('ja-JP') }, { label: '状態', html: state }],
        shown, { rowClass: r => r.active ? '' : 'muted' })}</section>`);
  }
  const code = q.parent, par = parents.find(c => c.code === code), all = children.filter(x => x[d.ref] === code);
  // 親・子コードで検索したとき（q.edit）：1 件ならその子の編集画面、複数（得意先別単価で現場・期間違い等）はその行だけ、無ければメッセージ。URL から edit は外す（登録後の再表示で開き直さない）
  const want = q.edit ? all.filter(x => d.cKey(x).includes(q.edit)) : null, canEd = canWrite() && !noEditU01(d.child);
  if (q.edit) { history.replaceState(null, '', location.hash.replace(/([?&])edit=[^&]*(&|$)/, (m, p1, p2) => (p2 ? p1 : '')));
    if (!want.length) toast(`${d.cCode}「${q.edit}」はありません`, true); else if (want.length === 1 && canEd) setTimeout(() => masterForm(d.child, want[0]), 0); }
  const list = want?.length > 1 || (want?.length === 1 && !canEd) ? want : all, { shown, html } = pageNav(list, q.page);
  A.back = () => go('masters', { kind, search: q.back || '' });
  A.new = () => masterForm(d.child, null, { [d.ref]: code }); A.edit = x => masterForm(d.child, list.find(r => r.key === x.key));
  return page('マスタ管理', desc, `<button data-act="back">← 戻る</button>${canWrite() && !noEditU01(d.child) ? '<button class="primary" data-act="new">＋ 新規登録</button>' : ''}`,
    `<section class="card glass master-list"><p style="margin:0 0 10px">${d.pLabel} <b class="lr-cname" style="margin-left:6px">${esc(code)}　${esc(par?.name || '')}</b>　<span class="muted small">${d.cLabel} ${all.length} 件${list !== all ? `（${d.cCode}「${esc(q.edit)}」の ${list.length} 件を表示）` : ''}</span></p>${html}${table([...(canWrite() && !noEditU01(d.child) ? [{ label: '', html: r => `<button class="mini" data-act="edit" data-key="${esc(r.key)}">編集</button>` }] : []),
      ...d.cols.map(([label, value, num]) => ({ label, value, num })), { label: '状態', html: state }],
      shown, { empty: `この${d.pLabel}の${d.cLabel}はありません。［＋ 新規登録］で登録できます`, rowClass: r => r.active ? '' : 'muted' })}</section>`);
}
VIEWS.masters = async q => {
  const A = actions;
  if (ONE_TO_MANY[q.kind]) return oneToManyView(q);
  const kind = meta.masters[q.kind] ? q.kind : 'customers', m = meta.masters[kind], all = masters[kind] = await api('/api/masters/' + kind);
  // 「有効のみ」（2026-11-06 ユーザー指示）：チェックすると無効のマスタを出さない
  const hasActive = m.fields.some(f => f.name === 'active');
  const term = (q.search || '').trim().toLowerCase(), byMonth = (q.month ? all.filter(r => r.month === q.month) : all).filter(r => q.active !== '1' || !hasActive || r.active), list = term ? byMonth.filter(r => Object.values(r).some(v => String(v ?? '').toLowerCase().includes(term))) : byMonth;
  // 照会のみのマスタ（原価）は年月で絞り込む
  const months = m.fields.some(f => f.name === 'month') ? [...new Set(all.map(r => r.month))] : [];
  A.tab = d => go('masters', { kind: d.kind });
  A.search = () => go('masters', { kind, search: $('#m-search').value.trim(), active: $('#m-active')?.checked ? '1' : '', ...(months.length ? { month: $('#m-month').value } : {}) });
  A.new = () => masterForm(kind); A.edit = d => masterForm(kind, list.find(r => r.key === d.key));
  // 消費税の設定（2026-11-09 ユーザー指示：現行の 申告方法・端数処理・消費税自動対応区分・期首開始月 を消費税率の画面に。コードと説明は現行の画面どおり）
  const ts = kind === 'taxRates' ? await api('/api/tax-settings') : null;
  const TS = [['method', '申告方法', [['1', '税抜き'], ['2', '税込み']]], ['round', '端数処理', [['', '四捨五入'], ['1', '切り捨て'], ['2', '切り上げ']]], ['auto', '消費税自動対応区分', [['1', '自動対応する'], ['2', '自動対応しない']]]];
  const tsHint = opts => `（ ${opts.map(([k, v]) => `${k || 'ブランク'}：${v}`).join('　')} ）`;
  const tsCard = ts ? `<section class="card glass"><h3>消費税の設定</h3><table class="tax-set"><tbody>${TS.map(([k, l, opts]) => `<tr><th>${l}</th><td><b>${esc(ts[k] || '')}</b></td><td class="muted small">${tsHint(opts)}</td></tr>`).join('')}
      <tr><th>期首開始月</th><td><b>${esc(ts.startMonth)}</b></td><td class="muted small">（ 自社情報の決算月 ${ts.closingMonth}・月度締日 ${ts.closingDay} から求める。変更すると決算月も変わる ）</td></tr></tbody></table>
      ${canWrite() ? '<p style="margin-top:8px"><button data-act="taxset">消費税の設定を変更</button></p>' : ''}</section>` : '';
  A.taxset = () => modal({ title: '消費税の設定', submit: '更新する', body: `<div class="form-grid">${TS.map(([k, l, opts]) => field(l, `<select name="${k}">${opts.map(([c, v]) => `<option value="${c}" ${String(ts[k]) === c ? 'selected' : ''}>${c || 'ブランク'}：${v}</option>`).join('')}</select>`)).join('')}
      ${field('期首開始月', `<select name="startMonth">${Array.from({ length: 12 }, (_, i) => String(i + 1)).map(m => `<option ${m === ts.startMonth ? 'selected' : ''}>${m}</option>`).join('')}</select>`, { hint: '変更すると自社情報の決算月も変わります' })}</div>`,
    onSubmit: async v => { await post('/api/tax-settings', v); toast('消費税の設定を更新しました'); await loadMasters(); render(); } });
  // 一覧はページ分け（2026-11-06 ユーザー指示：得意先など件数が多いと表の下の横スクロールバーが見えない）。ナビゲーションは表の上
  const { shown, html: pagerHtml } = pageNav(list, q.page);
  A.mpage = d => go('masters', { ...q, kind, page: d.page });
  A.jvBatch = () => jvBatchForm();
  const jvCard = kind === 'jv' && canWrite() ? '<section class="card glass"><p class="small">月度ごとに有効な構成員の出資比率の合計は 100% にします（合計が 100% でなければ保存できません）。比率を変える・構成員が増減するときは、同じ月度の構成員をまとめて登録します。</p><p style="margin-top:8px"><button class="primary" data-act="jvBatch">出資比率の一括登録</button></p></section>' : '';
  A.import = () => modal({ title: `${m.label} CSV取込`, submit: '取込む', body: `<p class="small">1行目は列名（${m.fields.map(f => f.label).join('、')}）です。<b>1件でもエラーがあれば全件取消</b>します。既存コードは更新、新規コードは登録します。</p>
      <input type="file" name="file" accept=".csv,text/csv" required><p class="muted small"><a href="/api/export/master-${kind}" download>現在のデータをCSVで出力</a></p>`,
    onSubmit: async (v, f) => { const file = f.file.files[0]; if (!file) throw Error('ファイルを選択してください'); const buf = await file.arrayBuffer();
      let csv; try { csv = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { csv = new TextDecoder('shift_jis').decode(buf); }
      const r = await post(`/api/masters/${kind}/import`, { csv }); toast(`登録 ${r.created}件・更新 ${r.updated}件`); await loadMasters(); render(); } });
  // 一覧はマスタの全項目を表示する（2026-10-29：list:false の非表示項目も表示。未設定は空欄）
  // 「編集」は行の先頭（2026-11-06 ユーザー指示：項目が多く右端だと横スクロールしないと見えない）
  const show = f => r => r[f.name] === null || r[f.name] === undefined || (r[f.name] === '' && f.type !== 'bool') ? '' : f.type === 'bool' ? (r[f.name] ? '○' : '') : f.type === 'ref' ? `${r[f.name]} ${nameOf(f.ref, r[f.name])}` : f.type === 'select' ? (f.options.find(o => o[0] === String(r[f.name]))?.[1] || r[f.name]) : f.type === 'int' ? yen(r[f.name]) : f.type === 'dec' ? Number(r[f.name]).toLocaleString('ja-JP', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : r[f.name];
  return page('マスタ管理', `${Object.keys(meta.masters).length}種類のマスタを業務テーブルで直接管理します。登録後のコード・所属は変更できません（新規登録して旧マスタを無効化）。使われていないコードは編集画面から削除できます。`, `${months.length ? `<select id="m-month" name="month" data-filter><option value="">全年月</option>${months.map(x => `<option ${x === q.month ? 'selected' : ''}>${x}</option>`).join('')}</select>` : ''}<input id="m-search" placeholder="コード・名称などで検索" value="${esc(q.search || '')}" style="width:220px">${hasActive ? `<label class="small"><input type="checkbox" id="m-active" ${q.active === '1' ? 'checked' : ''}> 有効のみ</label>` : ''}<button class="primary" data-act="search">検索</button>${csvLink('master-' + kind)}${canWrite() && !m.readOnly && !noEditU01(kind) ? '<button data-act="import">⇧ CSV取込</button><button class="primary" data-act="new">＋ 新規登録</button>' : ''}`,
    `${tsCard}${jvCard}<section class="card glass master-list">${term ? `<p class="muted small">「${esc(q.search)}」の検索結果 ${list.length} / ${all.length} 件</p>` : ''}${pagerHtml}${table([...(canWrite() && !m.readOnly && !noEditU01(kind) ? [{ label: '', html: r => `<button class="mini" data-act="edit" data-key="${esc(r.key)}">編集</button>` }] : []), ...m.fields.filter(f => f.name !== 'active').map(f => ({ label: f.label, num: f.type === 'int' || f.type === 'dec', value: show(f) })), { label: '状態', html: r => r.active ? badge('有効', 'green') : badge('無効', 'gray') }], shown, { rowClass: r => r.active ? '' : 'muted' })}</section>`);
};
// 新規でも最初から入っている値（現場2 で選んだ得意先）は無効のマスタでも選択肢に残す（2026-11-06）
function masterInput(f, r, isNew) {
  const v = r?.[f.name] ?? (f.type === 'bool' ? f.def ?? true : ''), dis = f.key && !isNew ? 'disabled' : '';
  // チェックの文言と項目名が同じ（「有効」）なら上の項目名は出さない（2026-11-06 ユーザー指示）。実在庫登録に表示・商品仕入に使用・引取 は項目名を残す
  if (f.type === 'bool') { const txt = f.check || '有効'; return `<label class="field">${txt === f.label ? '' : `<span>${esc(f.label)}</span>`}<span><input type="checkbox" name="${f.name}" ${v ? 'checked' : ''}> ${esc(txt)}</span></label>`; }
  let input;
  if (f.readonly) return field(f.label, `<input value="${esc(v)}" disabled>`, { hint: f.hint });
  // 参照先にないコード（商品マスタ差し替え前の登録など）もそのまま表示する
  if (f.type === 'ref') input = `<select name="${f.name}" data-pick ${dis}>${v && !(masters[f.ref] || []).some(x => x.code === v) ? `<option value="${esc(v)}" selected>${esc(v)}（マスタ未登録）</option>` : ''}${options(isNew ? active(f.ref).concat(v && !active(f.ref).some(x => x.code === v) ? (masters[f.ref] || []).filter(x => x.code === v) : []) : masters[f.ref], v, { blank: '選択してください' })}</select>`;
  else if (f.type === 'site') input = `<select name="${f.name}" data-pick ${dis}>${siteOptions(r?.customer || '', v, '（得意先共通）')}</select>`;
  // 選択肢に無い登録済みの値（移行データの規定外の締日など）は「（規定外）」として残し、黙って先頭の選択肢に変わらないようにする
  else if (f.type === 'select') { const opts = f.options.map(([code, name]) => ({ code, name })); if (v !== undefined && v !== null && v !== '' && !opts.some(o => o.code === String(v))) opts.push({ code: String(v), name: `${v}（規定外）` }); input = `<select name="${f.name}" ${dis}>${options(opts, v || f.options[0][0], { label: x => x.name })}</select>`; }
  else input = `<input name="${f.name}" type="${f.type === 'date' || f.type === 'month' ? f.type : 'text'}" class="${f.type === 'int' || f.type === 'dec' ? 'num' : ''}" value="${esc(v)}" ${f.max ? `maxlength="${f.max}"` : ''} ${dis}>`;
  return field(f.label, input, { req: !f.optional, hint: f.hint, wide: f.wide });
}
// JV構成員・出資比率（2026-11-05 ユーザー指示、11/04 打合せ No.16）：編集中の値で「有効な構成員の出資比率の合計」を月度ごとに計算し、100% でなければ画面に赤字で出す。
// 合計が 100% でなければ保存できない（D-050。2026-11-12 から「合計が100%でなくても保存する」は無し）。比率の変更は［出資比率の一括登録］で同じ月度の構成員をまとめて登録する。帳票の出力時も合計100%を確認する
function jvSumCheck(f, r) {
  let box = $('#jv-sum');
  if (!box) { $('#modal-body').insertAdjacentHTML('beforeend', '<div id="jv-sum" style="margin-top:10px"></div>'); box = $('#jv-sum'); ['ratio', 'start', 'active', 'code'].forEach(n => f[n]?.addEventListener(n === 'active' ? 'change' : 'input', () => jvSumCheck(f, r))); f.code?.addEventListener('change', () => jvSumCheck(f, r)); }
  const code = f.code?.value || r?.code || '', start = f.start?.value || '', ratio = Number(String(f.ratio?.value || '').trim()) || 0, act = !!f.active?.checked;
  const rows = (masters.jv || []).filter(x => !(r && x.code === r.code && (x.start || '') === (r.start || '')) && !(x.code === code && (x.start || '') === start)).concat(code ? [{ code, start, ratio, active: act }] : []);
  const asOf = m => { const o = {}; for (const x of rows) if ((x.start || '') <= m && (!o[x.code] || (o[x.code].start || '') < (x.start || ''))) o[x.code] = x; return Object.values(o).filter(x => x.active); };
  const months = [...new Set([start, ...rows.map(x => x.start || '').filter(m => m >= start)])].sort();
  let bad = '';
  for (const m of months) { const sum = Math.round(asOf(m).reduce((n, x) => n + Number(x.ratio || 0) * 100, 0)); if (sum !== 10000) { bad = `${m || '最初'}の月度：有効な構成員の出資比率の合計が ${(sum / 100).toFixed(2)}% です（100% にしてください）`; break; } }
  box.innerHTML = bad ? `<p class="check-ng small">${esc(bad)}。比率を変えるときは［出資比率の一括登録］で同じ月度の構成員をまとめて登録してください</p>` : '<p class="check-ok small">有効な構成員の出資比率の合計は 100% です</p>';
  return bad;
}
// 出資比率の一括登録（D-050。2026-11-12）：適用開始月度を選ぶとその月度で有効な比率を入れておき、構成員をまとめて登録する。合計が 100% でなければ登録できない
function jvBatchForm() {
  const all = masters.jv || [], codes = [...new Set(all.map(x => x.code))], nm = cd => all.find(x => x.code === cd)?.name || nameOf('vendors', cd);
  const asOf = (cd, m) => all.filter(x => x.code === cd && (x.start || '') <= m).sort((a, b) => (a.start || '').localeCompare(b.start || '')).pop();
  const rowsHtml = codes.map(cd => `<tr><td>${esc(cd)} ${esc(nm(cd))}</td><td><input name="r_${esc(cd)}" class="num jvb" style="width:90px"></td><td><label><input type="checkbox" name="a_${esc(cd)}" class="jvb"> 有効</label></td></tr>`).join('');
  modal({ title: '出資比率の一括登録', submit: '登録する', body: `<div class="form-grid">${field('適用開始月度', `<input type="month" name="start" value="${thisMonth()}">`, { hint: '空欄＝最初から' })}</div>
      <table class="small" style="margin-top:10px"><thead><tr><th>構成員</th><th>出資比率(%)</th><th>有効</th></tr></thead><tbody>${rowsHtml}
      <tr><td><input name="newCode" list="dl-jvb-vendors" autocomplete="off" placeholder="追加する構成員（業者コード）" style="width:200px" class="jvb"></td><td><input name="newRatio" class="num jvb" style="width:90px"></td><td class="muted">追加</td></tr></tbody></table>
      <datalist id="dl-jvb-vendors">${active('vendors').map(x => `<option value="${esc(x.code)}">${esc(x.name)}</option>`).join('')}</datalist><p id="jvb-sum" class="small" style="margin-top:8px"></p>`,
    onOpen: f => {
      const sum = () => { const n = Math.round(codes.reduce((t, cd) => t + (f['a_' + cd].checked ? Number(f['r_' + cd].value || 0) * 100 : 0), 0) + (f.newCode.value.trim() ? Number(f.newRatio.value || 0) * 100 : 0));
        $('#jvb-sum').innerHTML = n === 10000 ? '<span class="check-ok">有効な構成員の合計は 100% です</span>' : `<span class="check-ng">有効な構成員の合計が ${(n / 100).toFixed(2)}% です（100% にしてください）</span>`; return n; };
      const fill = () => { for (const cd of codes) { const x = asOf(cd, f.start.value || ''); f['r_' + cd].value = x ? x.ratio : ''; f['a_' + cd].checked = !!x?.active; } sum(); };
      // ［この月度の登録を削除］：選んだ適用開始月度に登録した行をまとめて削除（管理者だけ。1 行ずつは合計 100% にならず削除できないため）
      const del = () => { const st = f.start.value || '', b = $('#jvb-del'); if (b) b.hidden = !(st && all.some(x => (x.start || '') === st)); };
      if (isAdmin() && !isUser01()) { $('#modal-foot').insertAdjacentHTML('afterbegin', '<button type="button" class="danger" id="jvb-del" style="margin-right:auto">この月度の登録を削除</button>');
        $('#jvb-del').onclick = () => { const st = f.start.value; confirmBox('出資比率の削除', `適用開始月度 ${st} に登録した構成員・出資比率（${all.filter(x => (x.start || '') === st).length}件）を削除します。元に戻せません。`, async () => { await post('/api/jv-members/delete-month', { start: st }); toast(`${st} の月度の出資比率を削除しました`); await loadMasters(); render(); }, '削除する'); }; }
      f.start.addEventListener('change', () => { fill(); del(); }); f.addEventListener('input', e => { if (e.target.classList.contains('jvb')) sum(); }); f.addEventListener('change', e => { if (e.target.classList.contains('jvb')) sum(); });
      f._jvSum = sum; fill(); del();
    },
    onSubmit: async (v, f) => {
      const n = f._jvSum(); if (n !== 10000) throw Error(`有効な構成員の出資比率の合計が ${(n / 100).toFixed(2)}% です。100% にしてください`);
      const start = v.start || '', rows = codes.filter(cd => f['a_' + cd].checked || asOf(cd, start)?.active).map(cd => ({ code: cd, ratio: f['a_' + cd].checked ? v['r_' + cd] : '', active: f['a_' + cd].checked, seq: asOf(cd, start)?.seq ?? all.find(x => x.code === cd)?.seq ?? 0 }));
      if (v.newCode.trim()) rows.push({ code: v.newCode.trim(), ratio: v.newRatio, active: true, seq: Math.max(0, ...all.map(x => x.seq || 0)) + 1 });
      await post('/api/jv-members/batch', { start, rows }); toast(`出資比率を登録しました（${start || '最初'}の月度・${rows.length}社）`); await loadMasters(); render();
    } });
}
// init：新規登録で最初から入れておく値（現場2 の得意先。2026-11-06）
function masterForm(kind, r, init) {
  const m = meta.masters[kind];
  // サンプル入力は新規・編集・自社情報のすべてに付ける（2026-10-29。空欄だけを埋めるので入力済みの値は変わらない）
  modal({ title: `${m.label}の${r ? '編集' : '新規登録'}`, submit: r ? '更新する' : '登録する', sample: true, body: `<div class="form-grid">${m.fields.map(f => masterInput(f, r || init, !r)).join('')}</div>${r?.system ? '<p class="note small">自動仕訳で使用する科目のため無効化できません。</p>' : ''}`,
    onOpen: f => {
      if (kind === 'jv') jvSumCheck(f, r);
      // 出資比率は編集画面では変えられない（1 行だけ変えると合計 100% にならないため。比率の変更は［出資比率の一括登録］。2026-11-24 ユーザー指示）
      if (kind === 'jv' && r && f.ratio) { f.ratio.disabled = true; const h = f.ratio.closest('.field')?.querySelector('small'); if (h) h.textContent = '比率の変更は［出資比率の一括登録］で同じ月度の構成員をまとめて登録'; }
      // 「有効」も同じ理由で編集画面では変えられない（構成員の増減は［出資比率の一括登録］。2026-11-24 ユーザー指示）
      if (kind === 'jv' && r && f.active) { f.active.disabled = true; f.active.closest('label').title = '構成員の有効・無効は［出資比率の一括登録］で同じ月度の構成員をまとめて登録'; }
      if (f.site && f.customer) f.customer.onchange = () => (f.site.innerHTML = siteOptions(f.customer.value, '', '（得意先共通）'));
      // 削除：使用中のコードはサーバーが拒否し、無効化を案内する。管理者だけに表示し、項目が多くても見えるよう下のボタン列の左端に置く（2026-11-06 ユーザー指示）
      // user01 はマスタの［削除］を出さない（2026-11-24 ユーザー指示。無効化で対応）
      if (r && kind !== 'company' && !r.system && isAdmin() && !isUser01()) { $('#modal-foot').insertAdjacentHTML('afterbegin', '<button type="button" class="danger" id="m-del" style="margin-right:auto" title="取引などで使われているコードは削除できません（「有効」を外して無効化）">削除</button>');
        $('#m-del').onclick = () => confirmBox(`${m.label}の削除`, `「${r.key.split('|').filter(Boolean).join('-')}」を削除します。元に戻せません。`, async () => { await post(`/api/masters/${kind}/delete`, { record: r }); toast('削除しました'); await loadMasters(); render(); }, '削除する'); }
    },
    onSubmit: async (v, f) => {
      if (kind === 'jv') { const bad = jvSumCheck(f, r); if (bad) throw Error(`${bad}。比率を変えるときは［出資比率の一括登録］で同じ月度の構成員をまとめて登録してください`); }
      const rec = { ...(r || {}), ...v }; for (const x of m.fields) if (x.type === 'bool') rec[x.name] = f[x.name].checked;
      await post('/api/masters/' + kind, { mode: r ? 'update' : 'create', record: rec }); toast(r ? '更新しました' : '登録しました'); await loadMasters(); render();
    } });
}

// ----- 移行・確認事項 -----
// 外部システム（2026-11-05 ユーザー指示）：gsLink を画面内の枠で開く
VIEWS.external = async () => page('gsLink', '', '<a class="button" href="/gs-link.html" target="_blank" rel="noopener">別タブで開く</a>', '<iframe class="ext-frame" src="/gs-link.html" title="gsLink"></iframe>');
VIEWS.migration = async () => {
  const A = actions;
  const [cov, req] = await Promise.all([api('/api/coverage'), fetch('/requirements.json').then(r => r.json())]);
  const used = cov.filter(t => t.use.startsWith('使用')).length;
  return page('移行・確認事項', 'AS400 業務の Web 移行における本システムの前提と、確認が必要な事項です（2026-10-23 更新）。', '', `
    <div class="grid2"><section class="card glass"><div class="card-head"><h2>本システムの前提（仮決定）</h2></div><ol class="list small">
      <li>出荷1件＝1商品＝売上1行（sales_trn.order_suffix=1）。請求明細（billing_detail）は売上No単位で作成し、請求ヘッダとは得意先・請求年月・締日で結び付けます。<b>billing_detail と sales_trn 枝番の正式な関係は確認待ち</b>です。</li><li>出荷伝票訂正は<b>赤黒</b>（10/14 打合せ）：元伝票は変更せず、赤＝元伝票の全量マイナス、黒＝訂正後の内容（日付・得意先・現場・商品・数量・単価・運賃すべて変更可）を伝票区分5で起票（sales_no＝元売上No）。次回の請求締めに含めます。</li>
      <li>請求は<b>得意先×締日の単位</b>（NO6：現場単位から得意先単位へ変更、2026-10-15決定）。現場は明細に保持し、<b>請求書は得意先1枚で現場ごとに小計</b>（2026-10-24 決定、10/23 打合せの確認事項 A）。掛売のみ対象とし、現金・カード売上は請求対象外（Q16/Q17）。値引は請求時点では行わず、入金消込で処理します（Q18 回答済）。</li>
      <li>消費税は請求書単位で税率ごとに合計し、円未満切り捨て。支払期日は締日の翌月末（仮）。</li>
      <li>入金は振込・現金・手形・振込手数料・協力会費等・預り金充当・値引の内訳で記録し、得意先×請求年月の請求へ消込できます（仕訳 B-01〜B-06）。協力会費の処税率は141で仮置き（Q04）、預り金の受入は開始残高のみ（Q11）。</li>
      <li>仕訳パターン A01〜G03 は仕訳パターン分析と現行の仕訳帳（ハーツ＆ソウル AC2205）に合わせています。伝票番号は現行の系列（R 売掛計上・B 入金・S 定時請求・K 小口現金・U 支払・6桁 在庫計上/小口補充）を引き継ぎます。会計システムは勘定奉行、受入形式は 10/26 打合せで確定予定（Q14/Q19）。</li>
      <li>銀行マスタ（code_m BANK）は当座預金 1112・普通預金 1113 の内訳科目として同期します。支払の振込手数料差引は雑収入 8790-001（処税率9）、相殺は業者立替金 1431 で仕訳します（Q03）。</li>
      <li>月次確定はアプリ用テーブル app_period_close で管理。利用者・権限は users / roles / menus を使用し、ロールは現行 Java と同じ 1 管理者／2 担当者（受付）／3 担当者（事務）／4 担当者（出荷のみ）／5 参照者です。</li>
      <li>運用環境は Render（アプリ）＋ Supabase（PostgreSQL）です（2026-10-21、Railway の障害により移行）。データは現行システムのテストデータを移行したもので、2022年の月度分（2021-12-21〜2022-12-31）だけを残し、4年後ろへずらして 2026年として表示しています（出荷 2025-12-21〜2026-10-20、請求 2026-01〜03・締日20日）。実取引のデータではありません。</li></ol><h3 style="margin-top:12px">2026-10-21 再構成（議事メモ 10/14・10/19、QA回答、消費税区分、現行 Java ソース）</h3><ul class="list small">
      <li>現行 Java とコードを統一：決済方法 1 現金／2 掛売／3 カード、伝票区分 2 他社納入（訂正は 5）、製品・材料区分 2 製品／1 材料、ロール 1〜5、採番キー 101〜105。既存データは起動時に一度だけ変換。</li>
      <li>単価は現行と同じ選び方（現場別→得意先共通、出荷日が適用期間内なら適用単価・適用運賃）。金額＝数量×(単価＋運賃) を自社情報の端数処理（金額 四捨五入・税 切捨）で計算。現場はマスタ外の自由入力も可。</li>
      <li>売掛金計上（A01）は締日単位で一括し、請求締め1回分を得意先コード順に<b>1伝票最大45得意先</b>で分割して同じ伝票番号（R）を振ります（Q08 指定 2026-10-23：R00829→R00830 が45得意先目で分割）。1請求＝1伝票ではありません。自動仕訳リスト・会計連携・会計の仕訳受入も伝票番号単位で1伝票。逆仕訳は別の伝票番号です。</li>
      <li>税区分は処税率（3桁）をそのまま使用。1桁目は 1=内税、2・空白=外税で確定（2026-10-22、Q01・Q26）。</li>
      <li>定時請求・小口現金・商品仕入は伝票＋複数明細。請求No は業者ごと4桁、支払予定日は業者マスタの支払繰延区分。仕入は区分（仕入／他社納入）と運賃行。帳票⑭⑰・振込先一覧を追加。</li>
      <li>JV構成員は業者マスタ参照（最大7社）。按分端数の規則は現行帳票と一致しない行があり確認中（Q27）。</li></ul>
      <h3 style="margin-top:12px">2026-10-21〜22 追加（見積提案書・現行 Java・仕訳帳）</h3><ul class="list small">
      <li>出荷：伝票番号 YYMM＋5桁、伝票区分・他社得意先、担当者・納入区分は必須、天候・出発時間・出発温度、累計数量・累計台数・予定数量。画面は提案書 スライド7・17 の配置。</li>
      <li>出荷予定と納品書発行（NI0060）を推定で実装（機能一覧の範囲外）。</li>
      <li>会計月度は 21日〜20日、決算は 10月20日（期首 10月21日）。財務会計（勘定奉行相当）も同じ月度で集計します。</li>
      <li>請求書は現行様式（帳票③④⑤：当月御買上額・消費税額・当月御請求額。2026-11-04、当月値引額の欄は 11-16 に削除）が既定、提案書様式は会社マスタの請求書様式で選択。請求書発行確認表は現行 HAR430 の項目。</li>
      <li>マスタは使用中のコードを削除せず無効化を案内。画面はサイドバーの小メニューで機能ごとに表示します。</li></ul>
      <h3 style="margin-top:12px">2026-10-23 反映（議事メモ 10/22 版・入金配賦登録）</h3><ul class="list small"><li>出資金：現行の端数調整画面「入金額配賦登録」（HJW030）に合わせ、帳票・データ出力 → 出資金（JV）帳票に「入金額配賦登録（端数調整）」を追加。締切日の月度の入金ごとに構成員別の配分額を直して登録し、入金明細及び配分表はその金額で出力（Q27・Q36）。</li><li>定時請求の締切日：初期値は直近の締日、手入力で変更できる（決算月は更新処理が遅れるため）。</li><li>定時請求入力明細表は請求書登録後のチェック用（月末〜翌月3日頃に出力）。小口現金出納簿は20日締め・翌月1〜3日頃に出力（Q31）。</li><li>現行メニューの「出資金支払日別明細表印刷」は要否を確認（Q37）。</li></ul>
      <h3 style="margin-top:12px">2026-10-22 反映（10/21 打合せ・再検証）</h3><ul class="list small"><li>在庫：実在庫登録（調査日の月度に品目ごとの数量）と在庫計上を分離。在庫計上は月度ごとに1回、単価＝(前月末在庫金額＋当月仕入)÷(前月末在庫数＋当月仕入数)で評価し洗い替え仕訳。修正は「在庫計上の取消」（逆仕訳）後に再実行（Q07）。</li><li>定時請求データ入力：現行 HAW050 の並び（組織・締切日・請求No・業者・支払繰延区分・支払予定日・合計金額、明細2段）。合計金額は手入力で、明細合計（対象外＋内税＋外税＋外税消費税）と一致しないと登録不可。外税消費税は自動計算（端数は手修正、仮払消費税 1465）。締切日の初期値は直近の締日。</li><li>処税率の1桁目は 1=内税、2・空白=外税で確定（Q01・Q26）。</li><li>定時請求入力明細表：部門・区分（1 組織／ブランク 工事）・業者コード From〜To（ブランク＝出力しない、To 9999999＝全業者、From＞To はエラー、英字は大文字にそろえて比較）。月度の初期値は直近の締日。</li><li>出資金帳票：締切日で指示。明細表・合計表は支払日別・科目別。入金明細は当座預金への入金（振込・手形）・入金時手数料・現金売上（Q36）。</li><li>配合計算：材料単価の手入力（マスタ管理 → 材料単価（配合計算用・手入力）、月別）と原価の照会画面（マスタ管理 → 原価（配合計算の結果・照会のみ）、照会のみ）を追加。配合マスタのサンプルは削除し、配合表の受領待ち（Q34）。</li></ul>
      <h3 style="margin-top:12px">資料未着のため推定で実装した項目（2026-10-15）</h3><ul class="list small"><li>会計連携: 勘定奉行受入CSV（OBC受入記号・税区分は会計設定で登録）・汎用CSV・弥生形式。処税率は3桁を分解して変換（消費税区分.xlsx）。</li><li>配合計算: 配合率は配合マスタ、材料単価は材料単価マスタ（手入力・月別）を優先し無ければ移動平均、経費単価は当月経費（電気8242／製造8244・8243／一般管理費系）÷製品出荷数量で自動算出。灯油は材料「灯油」の使用高。結果は原価（genka_m）に保存（Q34）。</li><li>定時請求入力明細表: 発注残・相殺は0。現比は振込のみのため出力しない（10/19）。</li><li>小口現金出納簿: 定額資金前渡制（期首受入・支払後残高・次期補充額）を仮定。期間は20日締め（初期値は直近の締日の月度、Q31）。</li><li>入金予定チェックリスト: 予定日＝支払期日、予定額＝残高の現場別売上比按分、入金方法・入金先は過去実績から推定。</li><li>一括ダウンロード: Excel（1請求書＝1シート）。は得意先別残高照会タブで請求残高照会を兼ねる（削減案3）。</li></ul></section>
    <section class="card glass"><div class="card-head"><h2>テーブル使用状況</h2>${badge(`${used} / ${cov.length} 表を使用`, 'green')}</div>${table([{ label: 'テーブル', value: r => r.table }, { label: '内容', value: r => r.label }, { label: '区分', value: r => r.origin }, { label: '本システム', html: r => r.use.startsWith('使用') ? badge(r.use, 'green') : badge(r.use, 'gray') }, { label: '件数', num: 1, value: r => yen(r.rows) }], cov)}</section></div>
    ${questionsSection(req)}`);
};
// 確認事項（2026-10-23 整理）：回答済みは「解決済み」に分け、同じ論点の質問はグループ（G1〜）にまとめてお客様に1問として確認する
function questionsSection(req) {
  const qs = req.questions, byId = Object.fromEntries(qs.map(q => [q.id, q])), groups = req.groups || [];
  const stBadge = s => badge(s || '未回答', s === '回答済' ? 'green' : s === '一部回答' ? 'amber' : 'gray');
  const done = qs.filter(q => q.status === '回答済'), grouped = new Set(groups.flatMap(g => g.members));
  const rank = { '未回答': 0, '一部回答': 1, '回答済': 2 };
  const ask = [...groups.map(g => { const ms = g.members.map(id => byId[id]).filter(Boolean); return { group: g, ms, status: ms.reduce((s, q) => (rank[q.status] < rank[s] ? q.status : s), '回答済'), key: ms[0]?.id || '' }; }),
    ...qs.filter(q => q.status !== '回答済' && !grouped.has(q.id)).map(q => ({ q, status: q.status, key: q.id }))];
  const lines = (ms, f) => ms.map(q => `<div><b>${esc(q.id)}</b> ${esc(f(q) || '—')}</div>`).join('');
  const askTable = table([
    { label: 'No', html: r => (r.group ? `<b>${esc(r.group.id)}</b> <span class="small muted">${r.ms.map(q => esc(q.id)).join('・')}</span>` : esc(r.q.id)) },
    { label: '状態', html: r => stBadge(r.status) },
    { label: '確認事項', html: r => (r.group ? `<b>${esc(r.group.title)}</b>：${esc(r.group.point)}<div class="small" style="margin-top:4px">${lines(r.ms, q => q.question)}</div>` : esc(r.q.question)) },
    { label: '回答・根拠（現状）', html: r => (r.group ? `<div class="small">${lines(r.ms, q => q.answer)}</div>` : esc(r.q.answer || '')) },
    { label: '影響', html: r => (r.group ? esc([...new Set(r.ms.map(q => q.impact))].join(' ／ ')) : esc(r.q.impact)) }], ask);
  const doneTable = table([{ label: 'No', value: r => r.id }, { label: '状態', html: r => stBadge(r.status) }, { label: '確認事項', value: r => r.question }, { label: '回答・根拠', value: r => r.answer || '' }, { label: '影響', value: r => r.impact }], done);
  return `<section class="card glass"><div class="card-head"><h2>確認事項（${qs.length}件：お客様確認 ${qs.length - done.length}件＝${ask.length}問／解決済み ${done.length}件）</h2></div>
      <p class="muted small">${req.reviewed ? `${esc(req.reviewed)} 整理。` : ''}同じ論点の質問は G1〜G${groups.length} にまとめて1問として確認します。状態はまとめた質問のうち最も進んでいないもの。</p>${askTable}
      <details style="margin-top:12px"><summary><b>解決済み（${done.length}件）</b> <span class="muted small">お客様確認から外したもの</span></summary>${doneTable}</details></section>`;
}

// ----- 操作履歴 -----
VIEWS.audit = async q => {
  const A = actions;
  const list = await api('/api/audit?' + qs({ entity: q.entity }));
  const entities = [...new Set(list.map(r => r.entity))].map(code => ({ code, name: code }));
  return page('操作履歴', '登録・変更・取消・ログインの記録（audit_event）。口座番号やパスワードは記録しません。', filterSelect('entity', entities, q.entity, 'すべての対象'),
    `<section class="card glass">${table([{ label: '日時', value: r => jst(r.at) }, { label: '利用者', value: r => r.actor }, { label: '操作', value: r => ACTIONS[r.action] || r.action }, { label: '対象', value: r => `${r.entity} ${r.ref ?? ''}` },
      { label: '内容', cls: 'small muted', value: r => JSON.stringify(r.summary).slice(0, 160) }], list)}</section>`);
};

// ----- 利用者管理 -----
VIEWS.users = async () => {
  const A = actions;
  const list = await api('/api/users');
  const form = u => modal({ title: u ? `利用者の編集（${u.loginId}）` : '利用者の追加', submit: u ? '更新する' : '追加する', body: `<div class="form-grid">
      ${field('ログインID', `<input name="loginId" value="${esc(u?.loginId || '')}" ${u ? 'disabled' : ''} maxlength="64">`, { req: 1 })}${field('氏名', `<input name="name" value="${esc(u?.name || '')}" maxlength="60">`, { req: 1 })}
      ${field('ロール', `<select name="role">${options(Object.entries(meta.roles).map(([code, name]) => ({ code, name })), u?.role || 2, { label: x => x.name })}</select>`, { hint: '参照者は閲覧のみ' })}
      ${field(u ? '新しいパスワード（変更時のみ）' : 'パスワード', '<input name="password" type="password" autocomplete="new-password">', { req: !u, hint: '12文字以上' })}
      <label class="field"><span><input type="checkbox" name="enabled" ${u?.enabled === false ? '' : 'checked'}> 有効</span></label></div>`,
    onSubmit: async (v, f) => { await post('/api/users', { ...v, id: u?.id, enabled: f.enabled.checked }); toast('保存しました'); render(); } });
  A.new = () => form(); A.edit = d => form(list.find(u => u.id === Number(d.id)));
  return page('利用者管理', '利用者ごとにログインIDとロールを設定します（users / user_role_ts / roles）。初期管理者のパスワードは環境変数で管理しています。', '<button class="primary" data-act="new">＋ 利用者追加</button>',
    `<section class="card glass">${table([{ label: 'ID', value: r => r.id }, { label: 'ログインID', value: r => r.loginId }, { label: '氏名', value: r => r.name }, { label: 'ロール', html: r => badge(r.roleName) }, { label: '状態', html: r => r.enabled ? badge('有効', 'green') : badge('無効', 'gray') },
      { label: '', html: r => `<button class="mini" data-act="edit" data-id="${r.id}">編集</button>` }], list)}</section>`);
};

// 財務会計（勘定奉行相当）の画面は kb.js
installKb({ VIEWS, api, post, page, table, esc, yen, badge, modal, confirmBox, toast, today, addMonths, qs, go, $, $$, canWrite, isAdmin, jst, loadMasters, render, SAMPLE_ICON,
  acts: () => actions, route: () => route, masters: () => masters });

// ---------- boot ----------
async function boot() {
  try { session = await api('/api/session'); meta = await api('/api/meta'); await loadMasters(); }
  catch (e) { $('#content').innerHTML = `<div class="card glass"><h2>接続できません</h2><p class="check-ng">${esc(e.message)}</p></div>`; return; }
  nav(); $('#user-name').textContent = session.user.name; $('#user-role').textContent = session.user.roleName; $('#avatar').textContent = (session.user.name || 'A').slice(0, 1); $('#app-version').textContent = 'v' + meta.version;
  $('#logout').onclick = async () => { await post('/api/logout', {}).catch(() => {}); location.replace('/login'); };
  $('#refresh').onclick = async () => { await loadMasters(); await render({ fresh: true }); toast('最新の状態を読み込みました'); };
  $('#menu-toggle').onclick = () => document.body.classList.toggle('nav-open');
  $('#change-password').onclick = () => modal({ title: 'パスワード変更', submit: '変更する', body: `<div class="form-grid">${field('現在のパスワード', '<input type="password" name="current" autocomplete="current-password">', { req: 1, wide: 1 })}${field('新しいパスワード', '<input type="password" name="password" autocomplete="new-password">', { req: 1, wide: 1, hint: '12文字以上' })}</div>`,
    onSubmit: async v => { await post('/api/password', v); toast('パスワードを変更しました'); } });
  window.addEventListener('hashchange', () => render({ fresh: takeFresh() }));
  await render();
}
boot();

// 出荷・売上帳票：登録済みの出荷日の範囲を表示し、押すとその最終月を期間に入れる（移行データは過去日付のため）
document.addEventListener('view:rendered', async () => {
  const el = $('#ms-range'); if (!el) return;
  const r = await api('/api/shipments/range').catch(() => null); if (!r?.to) return;
  el.innerHTML = ` 登録済みの出荷日：${esc(r.from)}〜${esc(r.to)} <button type="button" class="mini" id="ms-last">最終月を指定</button>`;
  $('#ms-last').onclick = () => { $('#ms-from').value = r.to.slice(0, 8) + '01'; $('#ms-to').value = r.to; };
}); // shipmentRangeHint
