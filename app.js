import { deriveKey, decryptBundle } from './crypto.js';
import { CUTOFF, EXAM_INFO, KINDS, buildQueue, examLabel, fieldStats, fieldsOf, isOldYear, parseUnit, questionId, recordAnswer, setupError, sourceKinds, toggleFlag, unitsOf, wrongIds } from './stats.js';
import { resolvePage } from './route.js';
import { dotText } from './dotfont.js';
import { LoadError, errorMessage, isStaleKey } from './messages.js';

const RECORDS_KEY = 'study2k.v1';
const FLAGS_KEY = 'study2k.flags.v1';
const KIND_KEY = 'study2k.kind';
const DB_NAME = 'study2k';
const DB_STORE = 'keys';
const TAP_GUARD_MS = 400; // 問題が切り替わった直後のタップは受け付けない
const app = document.getElementById('app');

const state = {
  meta: null,
  key: null,
  records: {},
  flags: [],
  kind: 'c',
  storageOk: true,
  bundles: {},
  setup: null,
  queue: [],
  index: 0,
  results: [],
  answered: false,
  inQuiz: false,
  current: null,
  loading: false,
  readyAt: 0,
};

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// 深緑の帯。pill は右上の丸い印（HTML）。subText はドット文字の小さい行
function hero(subText, pill = '') {
  return `<header class="hero">
    <div><span class="t">${dotText('STUDY 2K', 28)}</span><span class="s">${dotText(subText, 10)}</span></div>
    ${pill}
  </header>`;
}

function loadRecords() {
  try {
    state.records = JSON.parse(localStorage.getItem(RECORDS_KEY)) ?? {};
    localStorage.setItem(RECORDS_KEY, JSON.stringify(state.records));
    const flags = JSON.parse(localStorage.getItem(FLAGS_KEY));
    state.flags = Array.isArray(flags) ? flags : [];
    const kind = localStorage.getItem(KIND_KEY);
    if (kind in KINDS) state.kind = kind;
  } catch {
    state.records = {};
    state.flags = [];
    state.storageOk = false;
  }
}

function saveRecords() {
  try {
    localStorage.setItem(RECORDS_KEY, JSON.stringify(state.records));
  } catch {
    state.storageOk = false;
  }
}

function saveKind() {
  try {
    localStorage.setItem(KIND_KEY, state.kind);
  } catch {
    state.storageOk = false;
  }
}

function saveFlags() {
  try {
    localStorage.setItem(FLAGS_KEY, JSON.stringify(state.flags));
  } catch {
    state.storageOk = false;
  }
}

function explanationHtml(q) {
  if (!q.explanation) return '<p class="sub">この問題の解説はまだありません。</p>';
  const flagged = state.flags.includes(questionId(q));
  return `<div class="card explain">
      <p class="label">解説（AI作成・公式ではありません）</p>
      ${q.explanation.sure ? '' : '<p class="notice">この解説は自信が低めです。教科書で確かめてください。</p>'}
      <p class="explain-text">${esc(q.explanation.text)}</p>
      <button class="secondary" id="flag" aria-pressed="${flagged}">${flagged ? '要確認の印を外す' : '解説がおかしい？ 要確認の印をつける'}</button>
    </div>`;
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function keyStore(mode, run) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = run(db.transaction(DB_STORE, mode).objectStore(DB_STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const saveKey = (key) => keyStore('readwrite', (s) => s.put(key, 'main'));
const loadKey = () => keyStore('readonly', (s) => s.get('main'));
const forgetKey = () => keyStore('readwrite', (s) => s.delete('main'));

async function fetchBytes(path) {
  const res = await fetch(path, { cache: 'no-cache' });
  if (!res.ok) throw new LoadError(path, res.status);
  return new Uint8Array(await res.arrayBuffer());
}

async function keyWorks(key) {
  const bytes = await fetchBytes('data/check.bin');
  try {
    await decryptBundle(key, bytes);
    return true;
  } catch {
    return false;
  }
}

async function loadUnits(units) {
  for (const unit of units) {
    if (state.bundles[unit]) continue;
    const bundle = await decryptBundle(state.key, await fetchBytes(`data/${unit}.bin`));
    const { exam } = parseUnit(unit);
    state.bundles[unit] = bundle.questions.map((q) => ({ ...q, year: exam }));
  }
}

function renderError(error) {
  app.innerHTML = `${hero('ERROR')}<div class="card narrow">
    <h1>読み込めませんでした</h1>
    <p>${esc(errorMessage(error))}</p>
    <button class="primary full" id="reload">再読み込み</button>
  </div>`;
  document.getElementById('reload').onclick = () => location.reload();
}

function storageNotice() {
  return state.storageOk ? '' : '<p class="notice">このブラウザには記録を保存できません。問題は解けますが、成績は残りません。</p>';
}

function renderLock(message = '') {
  app.innerHTML = `${hero('LOCKED')}<form class="card narrow" id="lock">
    <h1>Study 2K</h1>
    <p class="sub">パスワードを入れてください</p>
    <input type="password" id="pw" autocomplete="current-password" aria-label="パスワード" required>
    <label class="check"><input type="checkbox" id="remember" checked> この機器で覚える</label>
    <p class="error" id="msg" role="alert">${esc(message)}</p>
    <button class="primary full" id="go">開く</button>
  </form>`;
  document.getElementById('lock').onsubmit = async (event) => {
    event.preventDefault();
    const go = document.getElementById('go');
    const msg = document.getElementById('msg');
    go.disabled = true;
    msg.textContent = '';
    try {
      const salt = Uint8Array.from(atob(state.meta.salt), (c) => c.charCodeAt(0));
      const key = await deriveKey(document.getElementById('pw').value, salt, state.meta.iterations);
      if (!(await keyWorks(key))) {
        msg.textContent = 'パスワードが違います';
        go.disabled = false;
        return;
      }
      state.key = key;
      if (document.getElementById('remember').checked) await saveKey(key).catch(() => {});
      location.hash = '#home';
      render();
    } catch (e) {
      renderError(e);
    }
  };
}

function statTile(field, stat) {
  const pct = stat.rate === null ? null : Math.round(stat.rate * 100);
  const num = pct === null ? dotText('-', 32, 'まだ記録なし') : dotText(`${pct}%`, 32, `正答率 ${pct}パーセント`);
  const note = stat.rate === null ? 'まだ解いていません'
    : stat.belowCutoff ? `目安の${Math.round(CUTOFF * 100)}%を下回っています（${stat.attempts}回）` : `${stat.attempts}回解答`;
  return `<button class="card tile ${stat.belowCutoff ? 'warn' : ''}" data-field="${esc(field)}">
    <div class="label">${esc(field)}</div>
    <div class="num">${num}</div>
    <progress class="bar" max="100" value="${pct ?? 0}" aria-hidden="true"></progress>
    <div class="state">${esc(note)}</div>
  </button>`;
}

function flagLabel(id) {
  const [kind, year, round, no] = id.split('-'); // 例: g-R07-2-05
  return `${KINDS[kind] ?? ''} ${examLabel(`${year}-${round}`)} No.${Number(no)}`;
}

function renderHome() {
  const kind = state.kind;
  const fields = fieldsOf(kind);
  const stats = fieldStats(state.records, kind);
  const info = EXAM_INFO[kind];
  const wrongCount = wrongIds(state.records, kind).length;
  const pill = `<span class="pill">${dotText(({ g: 'GASOLINE', d: 'DIESEL', c: 'CHASSIS', s: 'ALL' })[kind], 12, KINDS[kind])}<span class="pill-jp">${esc(KINDS[kind])}</span></span>`;
  app.innerHTML = `${hero('PAST EXAMS', pill)}${storageNotice()}
    <p class="notice">令和9年（2027年）1月から、二級のガソリン・ジーゼル・シャシは「二級（総合）」にまとまります。ここに入っているのは旧制度（ガソリン・ジーゼル・シャシ別）の問題です。旧制度の試験がいつまで続くかは、日整連や各県の自動車整備振興会の最新の案内で確認してください。</p>
    <div class="chips kinds" role="group" aria-label="種類">${Object.entries(KINDS).map(([k, name]) =>
      `<button type="button" class="chip kind ${k === kind ? 'on' : ''}" data-kind="${k}" aria-pressed="${k === kind}">${esc(name)}</button>`).join('')}</div>
    <p class="sub">${info
      ? `二級${esc(KINDS[kind])}：本番は${info.questions}問・${info.minutes}分。分野を選ぶと、その分野の問題に進みます`
      : '総合：旧制度のガソリン・ジーゼル・シャシの問題をまとめて解く枠です。新しい総合試験の問題数や時間はまだ発表されていないので、本番の形ではありません。分野は旧制度の分け方のままです'}</p>
    <div class="bento">
      ${fields.map((f) => statTile(f, stats[f])).join('')}
      <button class="card tile" id="all"><div class="label">全部の分野</div><div class="num">${dotText('ALL >', 32, 'すべて')}</div><div class="state">分野や試験回を選んで解く</div></button>
      <button class="card tile dark span-2" id="review"><div class="label">復習モード</div><div class="num">${dotText(`${wrongCount}`, 32, `${wrongCount}問`)}</div><div class="state">${wrongCount ? '間違えた問題だけを解く（正解すると外れます）' : '間違えた問題はありません'}</div></button>
    </div>
    <p class="error" id="reviewMsg" role="alert"></p>
    <p class="sub">合格点は公式に載っていないため、${Math.round(CUTOFF * 100)}%を目安にしています。</p>
    ${state.flags.length ? `<div class="card">
      <h2>要確認の印をつけた解説</h2>
      <ul class="wrong-list">${state.flags.map((id) => `<li>${esc(flagLabel(id))}</li>`).join('')}</ul>
    </div>` : ''}`;
  app.querySelectorAll('[data-kind]').forEach((el) => {
    el.onclick = () => {
      state.kind = el.dataset.kind;
      saveKind();
      renderHome();
    };
  });
  app.querySelectorAll('[data-field]').forEach((el) => {
    el.onclick = () => openSetup([el.dataset.field]);
  });
  document.getElementById('all').onclick = () => openSetup(fields);
  document.getElementById('review').onclick = startReview;
}

// 復習モード：直近の答えが不正解の問題だけを、試験回をまたいでランダムに出す
async function startReview() {
  if (state.loading) return;
  const msg = document.getElementById('reviewMsg');
  const ids = wrongIds(state.records, state.kind);
  if (ids.length === 0) {
    msg.textContent = '間違えた問題はまだありません。問題を解くと、ここに集まります';
    return;
  }
  const units = [...new Set(ids.map((id) => { const [k, y, r] = id.split('-'); return `${k}_${y}-${r}`; }))]
    .filter((u) => state.meta.years.includes(u));
  const years = [...new Set(units.map((u) => parseUnit(u).exam))];
  state.loading = true;
  msg.textContent = '読み込み中…';
  try {
    await loadUnits(units);
    if (state.current !== 'home') { state.loading = false; return; }
    const setup = { kind: state.kind, fields: fieldsOf(state.kind), years, order: 'random', wrongOnly: true };
    state.queue = buildQueue(units.flatMap((u) => state.bundles[u]), setup, state.records, Math.random);
    state.loading = false;
    if (state.queue.length === 0) {
      msg.textContent = '復習できる問題が見つかりませんでした';
      return;
    }
    state.setup = setup;
    state.index = 0;
    state.results = [];
    state.answered = false;
    state.inQuiz = true;
    location.hash = '#quiz';
    render();
  } catch (e) {
    state.loading = false;
    await handleLoadError(e);
  }
}

function openSetup(fields) {
  state.setup = { kind: state.kind, fields, years: [], order: 'year', wrongOnly: false };
  location.hash = '#setup';
  render();
}

function chips(name, type, items, isChecked, label = (x) => x) {
  return items.map((item) => `<label class="chip"><input type="${type}" name="${name}" value="${esc(item)}" ${isChecked(item) ? 'checked' : ''}>${esc(label(item))}</label>`).join('');
}

function renderSetup(message = '') {
  const s = state.setup;
  const exams = [...new Set(state.meta.years.map(parseUnit).filter((u) => sourceKinds(s.kind).includes(u.kind)).map((u) => u.exam))].sort();
  app.innerHTML = `${hero('SETUP')}<form class="card" id="setup">
    <h1>出題の設定（${s.kind === 's' ? '' : '二級'}${esc(KINDS[s.kind])}）</h1>
    <p class="sub">上から順に選んで、いちばん下の「始める」を押します。</p>
    <fieldset><legend>${dotText('01', 12, '1')}分野</legend><div class="chips">${chips('fields', 'checkbox', fieldsOf(s.kind), (f) => s.fields.includes(f))}</div></fieldset>
    <fieldset><legend>${dotText('02', 12, '2')}試験回</legend>
      <div class="quick"><button class="secondary" type="button" id="allYears">すべて選ぶ</button></div>
      <div class="chips">${chips('years', 'checkbox', exams, (y) => s.years.includes(y), examLabel)}</div></fieldset>
    <fieldset><legend>${dotText('03', 12, '3')}順番</legend><div class="chips">${chips('order', 'radio', ['year', 'random'], (o) => s.order === o, (o) => (o === 'year' ? '年度順' : 'ランダム'))}</div></fieldset>
    <fieldset><legend>${dotText('04', 12, '4')}絞り込み（なくてもOK）</legend><div class="chips">${chips('wrongOnly', 'checkbox', ['yes'], () => s.wrongOnly, () => '間違えた問題だけ')}</div></fieldset>
    <p class="error" id="msg" role="alert">${esc(message)}</p>
    <div class="actions">
      <div class="row">
        <button class="primary" id="start">始める</button>
        <button class="secondary" type="button" id="back">戻る</button>
      </div>
    </div>
  </form>`;
  document.getElementById('back').onclick = () => { location.hash = '#home'; render(); };
  const yearBoxes = [...app.querySelectorAll('input[name="years"]')];
  const allYears = document.getElementById('allYears');
  const updateAllYears = () => {
    allYears.textContent = yearBoxes.every((b) => b.checked) ? 'すべて外す' : 'すべて選ぶ';
  };
  allYears.onclick = () => {
    const on = !yearBoxes.every((b) => b.checked);
    yearBoxes.forEach((b) => { b.checked = on; });
    updateAllYears();
  };
  yearBoxes.forEach((b) => { b.onchange = updateAllYears; });
  updateAllYears();
  document.getElementById('setup').onsubmit = (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    const setup = {
      kind: s.kind,
      fields: form.getAll('fields'),
      years: form.getAll('years'),
      order: form.get('order'),
      wrongOnly: form.has('wrongOnly'),
    };
    const error = setupError(setup);
    if (error) {
      state.setup = setup;
      renderSetup(error);
      return;
    }
    startQuiz(setup);
  };
}

async function startQuiz(setup) {
  if (state.loading) return;
  state.setup = setup;
  state.loading = true;
  const start = document.getElementById('start');
  start.disabled = true;
  start.textContent = '読み込み中…';
  try {
    const units = setup.years.flatMap((y) => unitsOf(setup.kind, y, state.meta.years));
    await loadUnits(units);
    if (state.current !== 'setup') {
      state.loading = false; // 読み込み中に別の画面へ移った
      return;
    }
    const all = units.flatMap((u) => state.bundles[u]);
    state.queue = buildQueue(all, setup, state.records, Math.random);
    state.loading = false;
    if (state.queue.length === 0) {
      renderSetup('該当する問題がありません');
      return;
    }
    state.index = 0;
    state.results = [];
    state.answered = false;
    state.inQuiz = true;
    location.hash = '#quiz';
    render();
  } catch (e) {
    state.loading = false;
    await handleLoadError(e);
  }
}

async function handleLoadError(e) {
  if (isStaleKey(e)) {
    await forgetKey().catch(() => {});
    state.key = null;
    state.bundles = {};
    state.current = 'lock';
    try {
      await loadMeta(); // 新しいデータの鍵づくりの設定に入れ替える
    } catch (err) {
      renderError(err);
      return;
    }
    renderLock('データが更新されました。パスワードをもう一度入れてください。');
    return;
  }
  renderError(e);
}

function renderQuiz() {
  const q = state.queue[state.index];
  const n = state.index + 1;
  const total = state.queue.length;
  app.innerHTML = `<div class="qbar">
      <div class="qhead">
        <span class="qcount">${dotText(`${n}/${total}`, 24, `${total}問中 ${n}問目`)}</span>
        <button class="secondary" id="quit">終わる</button>
      </div>
      <progress class="bar" max="${total}" value="${n}" aria-hidden="true"></progress>
    </div>
    <p class="qmeta">${state.setup?.kind === 's' ? `${esc(KINDS[q.kind])}・` : ''}${esc(q.field)}・${esc(examLabel(q.year))} No.${q.no}</p>
    ${storageNotice()}
    ${isOldYear(q.year) ? '<p class="notice">古い年度の問題です。法改正や技術の変化で、今の正解と違う場合があります。</p>' : ''}
    <div class="paper" id="paper"><img alt="${esc(examLabel(q.year))} No.${q.no} の問題" src="data:image/webp;base64,${q.image}"></div>
    <p class="sub">画像をタップすると拡大します</p>
    <div class="choices">${[1, 2, 3, 4].map((c) => `<button class="choice" data-choice="${c}" aria-label="選択肢 ${c}">${dotText(`${c}`, 28, `${c}`)}</button>`).join('')}</div>
    <div id="after"></div>`;
  state.readyAt = performance.now() + TAP_GUARD_MS;
  document.getElementById('paper').onclick = (e) => e.currentTarget.classList.toggle('zoom');
  document.getElementById('quit').onclick = showResult;
  app.querySelectorAll('.choice').forEach((el) => {
    el.onclick = () => answer(Number(el.dataset.choice));
  });
}

function answer(choice) {
  if (state.answered || performance.now() < state.readyAt) return;
  state.answered = true;
  const q = state.queue[state.index];
  const scored = q.answer !== null;
  const correct = !scored || choice === q.answer;
  state.records = recordAnswer(state.records, q, choice);
  saveRecords();
  state.results.push({ q, scored, correct });
  app.querySelectorAll('.choice').forEach((el) => {
    const n = Number(el.dataset.choice);
    el.disabled = true;
    if (scored && n === q.answer) el.classList.add('correct');
    if (scored && n === choice && !correct) el.classList.add('wrong');
  });
  const text = !scored ? 'この問題は公式で全員正解になったため、採点しません'
    : correct ? '正解' : `不正解（正解は ${q.answer}）`;
  const last = state.index + 1 >= state.queue.length;
  const mark = !scored ? '' : correct ? dotText('OK', 24, '') : dotText('NG', 24, '');
  document.getElementById('after').innerHTML = `<p class="feedback ${correct ? '' : 'ng'}" role="status">${mark}<span>${esc(text)}</span></p>
    ${explanationHtml(q)}
    <button class="primary full" id="next">${last ? '結果を見る' : '次へ'}</button>`;
  const flag = document.getElementById('flag');
  if (flag) {
    flag.onclick = () => {
      state.flags = toggleFlag(state.flags, questionId(q));
      saveFlags();
      const on = state.flags.includes(questionId(q));
      flag.setAttribute('aria-pressed', String(on));
      flag.textContent = on ? '要確認の印を外す' : '解説がおかしい？ 要確認の印をつける';
    };
  }
  document.getElementById('next').onclick = () => {
    if (last) { showResult(); return; }
    state.index += 1;
    state.answered = false;
    renderQuiz();
    window.scrollTo(0, 0);
  };
}

function showResult() {
  state.inQuiz = false;
  location.hash = '#result';
  render();
}

function renderResult() {
  const scored = state.results.filter((r) => r.scored);
  const correct = scored.filter((r) => r.correct).length;
  const wrong = scored.filter((r) => !r.correct);
  const rate = scored.length ? Math.round((correct / scored.length) * 100) : null;
  const rateNum = rate === null ? dotText('-', 40, '採点なし') : dotText(`${rate}%`, 40, `正答率 ${rate}パーセント`);
  app.innerHTML = `${hero('RESULT')}<div class="bento">
      <div class="card tile dark span-2"><div class="label">正答率</div><div class="num">${rateNum}</div></div>
      <div class="card tile span-2"><div class="label">正解数</div><div class="num">${dotText(`${correct}/${scored.length}`, 40, `${scored.length}問中 ${correct}問正解`)}</div></div>
    </div>
    <div class="card">
      <h2>間違えた問題</h2>
      ${wrong.length ? `<ul class="wrong-list">${wrong.map(({ q }) => `<li>${esc(KINDS[q.kind])} ${esc(examLabel(q.year))} No.${q.no}（${esc(q.field)}）</li>`).join('')}</ul>` : '<p class="sub">ありません</p>'}
      <div class="row">
        <button class="primary" id="home">ホームへ</button>
        ${wrong.length ? '<button class="secondary" id="retry">間違えた問題を解き直す</button>' : ''}
      </div>
    </div>`;
  document.getElementById('home').onclick = () => { location.hash = '#home'; render(); };
  const retry = document.getElementById('retry');
  if (retry) {
    retry.onclick = () => {
      state.queue = wrong.map((r) => r.q);
      state.index = 0;
      state.results = [];
      state.answered = false;
      state.inQuiz = true;
      location.hash = '#quiz';
      render();
    };
  }
}

function render() {
  const wanted = location.hash.slice(1);
  const page = resolvePage(wanted, {
    hasKey: Boolean(state.key),
    hasSetup: Boolean(state.setup),
    inQuiz: state.inQuiz,
    hasResults: state.results.length > 0,
  });
  if (page !== state.current) window.scrollTo(0, 0);
  state.current = page;
  if (page === 'lock') { renderLock(); return; }
  if (page !== 'quiz') state.inQuiz = false;
  if (page !== wanted) history.replaceState(null, '', `#${page}`);
  if (page === 'setup') renderSetup();
  else if (page === 'quiz') renderQuiz();
  else if (page === 'result') renderResult();
  else renderHome();
}

async function restoreKey() {
  let key;
  try {
    key = await loadKey();
  } catch {
    return;
  }
  if (!key) return;
  if (await keyWorks(key)) {
    state.key = key;
  } else {
    await forgetKey().catch(() => {});
  }
}

async function loadMeta() {
  const res = await fetch('data/meta.json', { cache: 'no-cache' });
  if (!res.ok) throw new LoadError('data/meta.json', res.status);
  state.meta = await res.json();
}

async function main() {
  loadRecords();
  try {
    await loadMeta();
    await restoreKey();
    render();
  } catch (e) {
    renderError(e);
  }
}

window.addEventListener('hashchange', () => {
  if (state.key && location.hash.slice(1) !== state.current) render();
});

main();
