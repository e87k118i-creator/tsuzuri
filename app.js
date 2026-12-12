import { voiceConnection } from './voice-consent.js';
import { diaryMedia } from './media.js';
import { supabaseUrl, supabaseKey } from './config.js';

const byId = id => document.getElementById(id);
const login = byId('login');
const emailForm = byId('email-form');
const codeForm = byId('code-form');
const resendCode = byId('resend-code');
const changeEmail = byId('change-email');
const signOut = byId('sign-out');
const journal = byId('journal');
const searchForm = byId('search-form');
const content = byId('content');
const dialog = byId('day');
const dayContent = byId('day-content');
const photoDialog = byId('photo-dialog');
const photoFull = byId('photo-full');
const chatImport = byId('chat-import');
const todayLabel = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' });
const dateLabel = new Intl.DateTimeFormat('ja-JP', {
  dateStyle: 'full', timeZone: 'UTC',
});
const dayText = date => dateLabel.format(dateAt(date));
const monthLabel = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric', month: 'long', timeZone: 'UTC',
});
const dateAt = date => new Date(date + 'T00:00:00Z');
const dateKey = date => date.toISOString().slice(0, 10);

let month = todayLabel.format(new Date()).slice(0, 7);
let view = 'calendar';
let query = '';
let openDate;
let accountId;
let viewRequest = 0;
let dayRequest = 0;
let swipeStart;
let client;
let media;
let voice;
let pendingEmail = '';

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(text, action, className) {
  const control = node('button', text, className);
  control.type = 'button';
  control.addEventListener('click', action);
  return control;
}

function notice(message, error = false) {
  const status = byId('notice');
  status.textContent = message;
  status.classList.toggle('error', error);
  status.hidden = !message;
}

function shiftMonth(offset) {
  const next = dateAt(month + '-01');
  next.setUTCMonth(next.getUTCMonth() + offset);
  return dateKey(next).slice(0, 7);
}

async function records(name, start, end, dateColumn) {
  const pageSize = 500;
  const rows = [];
  for (let first = 0; ; first += pageSize) {
    const { data, error } = await client.rpc(name, { p_start: start, p_end: end })
      .order(dateColumn, { ascending: name !== 'tsuzuri_read_journal' })
      .range(first, first + pageSize - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < pageSize) return rows;
  }
}

function calendar(rows, first, last) {
  const grid = node('div', '', 'calendar');
  for (const weekday of '日月火水木金土') grid.append(node('span', weekday, 'weekday'));
  const currentDate = todayLabel.format(new Date());
  const byDate = new Map(rows.map(row => [row.entry_date, row]));
  const marks = [
    ['', '記録なし'], ['has-diary', '日記'], ['has-event', '予定'], ['has-both', '日記と予定'],
  ];
  for (let i = 0; i < dateAt(first).getUTCDay(); i++) {
    grid.append(node('span'));
  }
  for (let i = 1; i <= dateAt(last).getUTCDate(); i++) {
    const date = month + '-' + String(i).padStart(2, '0');
    const row = byDate.get(date);
    const mark = Number(Boolean(row?.has_diary)) + 2 * Number(Boolean(row?.has_event));
    const [className, label] = marks[mark];
    const day = button(String(i), () => showDay(date), className);
    day.setAttribute('aria-label', dayText(date) + '、' + label);
    if (date === currentDate) day.setAttribute('aria-current', 'date');
    grid.append(day);
  }
  const legend = node('div', '', 'legend');
  for (const [className, label] of marks.slice(1)) legend.append(node('span', label, className));
  content.replaceChildren(grid, legend);
}

function entries(rows, review) {
  if (!rows.length) {
    content.replaceChildren(node('p', view === 'search' ? '一致する日記はありません。' : 'この月の日記はありません。', 'empty'));
    return;
  }
  const list = node('div', '', review ? 'sheet review' : 'entry-list');
  for (const row of rows) {
    const date = row.entry_date;
    const time = node('time', dayText(date));
    time.dateTime = date;
    const body = node('p', row.body, 'entry-body' + (review ? '' : ' entry-preview'));
    if (review) {
      const article = node('article', '', 'review-entry');
      const heading = node('h3');
      const link = button('', () => showDay(date), 'date-link');
      link.append(time);
      heading.append(link);
      article.append(heading, body);
      list.append(article);
    } else {
      const card = button('', () => showDay(date), 'entry-card');
      card.append(time, body);
      list.append(card);
    }
  }
  content.replaceChildren(list);
}

function finishError(target, retry) {
  const message = node('p', '読み込めませんでした。通信状況をご確認ください。', 'empty error');
  message.setAttribute('role', 'alert');
  target.replaceChildren(message, button('もう一度読み込む', retry));
}

async function render() {
  if (!accountId) return;
  const request = ++viewRequest;
  const currentView = view;
  const currentQuery = query;
  const first = month + '-01';
  const end = dateAt(shiftMonth(1) + '-01');
  end.setUTCDate(0);
  const last = dateKey(end);

  for (const control of byId('views').querySelectorAll('button')) {
    if (control.dataset.view === view) control.setAttribute('aria-current', 'page');
    else control.removeAttribute('aria-current');
  }
  byId('month-controls').hidden = view === 'search';
  byId('month').textContent = monthLabel.format(dateAt(first));
  searchForm.hidden = view !== 'search';
  content.replaceChildren();

  if (view === 'search' && !query) {
    content.setAttribute('aria-busy', 'false');
    return;
  }

  content.setAttribute('aria-busy', 'true');
  content.append(node('p', '読み込み中…', 'empty'));
  try {
    if (currentView === 'calendar') {
      const rows = await records('diary_calendar', first, last, 'entry_date');
      if (request === viewRequest) calendar(rows, first, last);
      return;
    }
    const searching = currentView === 'search';
    const rows = await records('tsuzuri_read_journal', searching ? '0001-01-01' : first, searching ? '9999-12-31' : last, 'entry_date');
    if (request !== viewRequest) return;
    const normalize = value => value.normalize('NFKC').toLocaleLowerCase('ja');
    const matches = searching ? rows.filter(row =>
      [row.body, ...(row.tags ?? [])].some(value => normalize(value).includes(normalize(currentQuery))),
    ) : rows;
    entries(matches, currentView === 'review');
  } catch {
    if (request === viewRequest) finishError(content, render);
  } finally {
    if (request === viewRequest) content.setAttribute('aria-busy', 'false');
  }
}

function zoomPhoto(src, caption) {
  photoFull.src = src;
  photoFull.alt = caption || '日記の写真';
  byId('photo-caption').textContent = caption;
  photoDialog.showModal();
}

async function showDay(date) {
  if (!accountId) return;
  openDate = date;
  media.clear();
  const request = ++dayRequest;
  byId('day-date').textContent = dayText(date);
  dayContent.replaceChildren(node('p', '読み込み中…', 'empty'));
  dayContent.setAttribute('aria-busy', 'true');
  if (!dialog.open) {
    dialog.showModal();
    byId('day-date').focus();
  }
  try {
    const [[entry], events, sections] = await Promise.all([
      records('diary_read', date, date, 'entry_date'),
      records('diary_read_events', date, date, 'event_date'),
      media.sections(date),
    ]);
    if (request !== dayRequest || !dialog.open) return;
    const displayed = [];
    if (entry?.body) displayed.push(node('p', entry.body, 'entry-body'));
    if (!entry?.body && !sections.length) displayed.push(node('p', 'この日の日記はありません。', 'empty'));
    if (entry?.tags?.length) displayed.push(node('p', entry.tags.join(' ・ '), 'tags'));
    const refresh = () => {
      if (request === dayRequest && dialog.open) showDay(date);
      render();
    };
    const articles = sections.map(section => media.daySection(section, refresh, zoomPhoto));
    displayed.push(...articles.map(item => item.article), media.newSection(date, refresh));
    if (events.length) {
      const section = node('section', '', 'events');
      section.append(node('h3', '予定'));
      const list = node('ul');
      for (const event of events) {
        const item = node('li', [event.event_time?.slice(0, 5), event.title].filter(Boolean).join(' '));
        if (event.notes) item.append(node('p', event.notes));
        list.append(item);
      }
      section.append(list);
      displayed.push(section);
    }
    dayContent.replaceChildren(...displayed);
    articles.forEach(item => item.load());
  } catch {
    if (request === dayRequest && dialog.open) finishError(dayContent, () => showDay(date));
  } finally {
    if (request === dayRequest) dayContent.setAttribute('aria-busy', 'false');
  }
}

function moveDay(offset) {
  const date = dateAt(openDate);
  date.setUTCDate(date.getUTCDate() + offset);
  return showDay(dateKey(date));
}

function updateSession(session) {
  const nextId = session?.user.id ?? null;
  if (accountId === nextId) return;
  accountId = nextId;
  ++viewRequest;
  ++dayRequest;
  voice?.sessionChanged(Boolean(accountId));
  if (photoDialog.open) photoDialog.close();
  if (dialog.open) dialog.close();
  media?.clear();
  chatImport.value = '';
  content.replaceChildren();
  dayContent.replaceChildren();
  query = '';
  searchForm.reset();
  login.hidden = Boolean(accountId);
  if (accountId) {
    resetLogin();
    emailForm.reset();
  }
  journal.hidden = !accountId;
  signOut.hidden = !accountId;
  notice('');
  render();
}

byId('views').addEventListener('click', event => {
  const control = event.target.closest('button[data-view]');
  if (!control || control.dataset.view === view) return;
  view = control.dataset.view;
  render();
});
byId('previous').addEventListener('click', () => { month = shiftMonth(-1); render(); });
byId('next').addEventListener('click', () => { month = shiftMonth(1); render(); });
byId('today').addEventListener('click', () => {
  month = todayLabel.format(new Date()).slice(0, 7);
  render();
});
searchForm.addEventListener('submit', event => {
  event.preventDefault();
  query = byId('search').value.trim();
  render();
});
byId('day-back').addEventListener('click', () => moveDay(-1));
byId('day-next').addEventListener('click', () => moveDay(1));
photoDialog.addEventListener('close', () => photoFull.removeAttribute('src'));
dialog.addEventListener('close', () => {
  ++dayRequest;
  media.clear();
  dayContent.replaceChildren();
});
dayContent.addEventListener('touchstart', event => {
  const touch = event.touches.length === 1 ? event.touches[0] : null;
  swipeStart = touch ? [touch.clientX, touch.clientY] : null;
}, { passive: true });
dayContent.addEventListener('touchend', event => {
  if (!swipeStart || event.touches.length) return;
  const touch = event.changedTouches[0];
  const dx = touch.clientX - swipeStart[0];
  const dy = touch.clientY - swipeStart[1];
  swipeStart = null;
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) moveDay(dx > 0 ? -1 : 1);
}, { passive: true });
dayContent.addEventListener('touchcancel', () => { swipeStart = null; });

function resetLogin() {
  pendingEmail = '';
  codeForm.reset();
  byId('code-instructions').textContent = '';
  codeForm.hidden = true;
  emailForm.hidden = false;
}

function setLoginBusy(busy) {
  for (const control of login.querySelectorAll('input, button')) control.disabled = busy;
}

async function sendCode(email) {
  setLoginBusy(true);
  notice('確認コードを送信しています…');
  try {
    const { error } = await client.auth.signInWithOtp({
      email,
      options: { shouldCreateUser: false },
    });
    if (error) throw error;
    pendingEmail = email;
    codeForm.reset();
    byId('code-instructions').textContent = email + ' に届いた確認コードを入力してください。';
    emailForm.hidden = true;
    codeForm.hidden = false;
    notice('確認コードを送信しました。');
  } catch {
    notice('確認コードを送信できませんでした。登録済みのアドレスを確認し、少し待ってからお試しください。', true);
  } finally {
    setLoginBusy(false);
    if (!codeForm.hidden) codeForm.elements.code.focus();
  }
}

emailForm.addEventListener('submit', event => {
  event.preventDefault();
  sendCode(emailForm.elements.email.value.trim());
});

resendCode.addEventListener('click', () => {
  if (pendingEmail) sendCode(pendingEmail);
});

changeEmail.addEventListener('click', () => {
  resetLogin();
  notice('');
  emailForm.elements.email.focus();
});

codeForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!pendingEmail) return;
  const token = codeForm.elements.code.value.trim().normalize('NFKC');
  if (!/^\d{6,8}$/.test(token)) {
    notice('メールに届いた6〜8桁の確認コードを入力してください。', true);
    return;
  }
  setLoginBusy(true);
  notice('確認コードを照合しています…');
  try {
    const { data, error } = await client.auth.verifyOtp({ email: pendingEmail, token, type: 'email' });
    if (error) throw error;
    if (!data.session) throw new Error('Missing session');
    updateSession(data.session);
  } catch {
    notice('ログインできませんでした。確認コードを見直すか、新しいコードを送信してください。', true);
  } finally {
    setLoginBusy(false);
  }
});

chatImport.addEventListener('change', async () => {
  const file = chatImport.files[0];
  if (!accountId || !file) return;
  const owner = accountId;
  chatImport.disabled = true;
  signOut.disabled = true;
  notice('会話の記録を取り込んでいます…');
  try {
    const date = await media.importChat(file);
    if (owner !== accountId) return;
    notice('会話の記録を取り込みました。');
    month = date.slice(0, 7);
    await Promise.all([render(), showDay(date)]);
  } catch (error) {
    if (owner === accountId) {
      notice('取り込みを完了できませんでした。同じ会話記録ファイルで再試行できます。', true);
    }
  } finally {
    chatImport.value = '';
    chatImport.disabled = false;
    signOut.disabled = false;
  }
});

signOut.addEventListener('click', async () => {
  signOut.disabled = true;
  try {
    const { error } = await client.auth.signOut({ scope: 'local' });
    if (error) throw error;
    updateSession(null);
  } catch {
    notice('ログアウトできませんでした。もう一度お試しください。', true);
  } finally {
    signOut.disabled = false;
  }
});

if (globalThis.supabase) {
  client = globalThis.supabase.createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, detectSessionInUrl: false },
  });
  media = diaryMedia(client, () => accountId);
  voice = voiceConnection(client, supabaseUrl);
  client.auth.onAuthStateChange((_event, session) => {
    // Schedule reads outside the auth callback.
    setTimeout(() => updateSession(session), 0);
  });
} else {
  notice('ログイン機能を読み込めませんでした。通信状況を確認してページを再読み込みしてください。', true);
}
