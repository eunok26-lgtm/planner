/* ============================================================
   플래너 — 구글 캘린더 / 구글 Tasks 연동

   설계 원칙 : 저장소는 한 곳(구글)뿐이고 월간·위클리·오늘 화면은
   모두 같은 store 를 읽어서 그립니다. 그래서 어느 화면에서 고쳐도
   나머지 화면이 저절로 같은 값을 보여줍니다.
   ============================================================ */

const CFG = window.APP_CONFIG;

/* 위클리 전용 캘린더를 새로 만들어야 해서 캘린더 관리 권한이 필요합니다.
   (예전 calendar.events 권한만으로는 캘린더를 만들 수 없습니다) */
const SCOPES = [
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/tasks',
  /* 육아일기의 글·그림·사진·문서를 드라이브에 담습니다.
     drive.file 은 "이 앱이 만든 파일"에만 닿는 가장 좁은 권한입니다. */
  'https://www.googleapis.com/auth/drive.file'
].join(' ');

const CAL_API   = 'https://www.googleapis.com/calendar/v3';
const TASK_BASE = 'https://tasks.googleapis.com/tasks/v1';

/** 캘린더별 일정 주소 */
const calBase = calId => `${CAL_API}/calendars/${encodeURIComponent(calId)}/events`;

let CAL_M = CFG.CALENDAR_ID;        // 월간 = 기본 캘린더

/* 위클리 분류 — 분류 하나가 구글 캘린더 하나입니다.
   캘린더 설명란에 아래 표시를 넣어두고, 그 표시로 분류 캘린더를 찾아냅니다.
   (기기마다 따로 관리할 필요 없이 구글 쪽에 정보가 남습니다) */
const WCAL_TAG = '#planner-weekly';
const WCAL_DESC = `플래너 위클리 분류 ${WCAL_TAG}`;

let WCATS = JSON.parse(localStorage.getItem('planner.wcats') || '[]');  // [{id,name}]
let wcatsFresh = false;

/* 함께 볼 캘린더 — 공유받은 가족 캘린더, 구독한 달력 등.
   위클리 분류 캘린더는 여기 들어가지 않습니다 (그쪽은 '분류'로 따로 관리). */
let MYCAL  = JSON.parse(localStorage.getItem('planner.mycal') || 'null')
             || { id: 'primary', name: '내 캘린더', color: '#5b7c99', role: 'owner' };
let EXCALS = JSON.parse(localStorage.getItem('planner.excals') || '[]');   // [{id,name,color,role}]
let EXON   = new Set(JSON.parse(localStorage.getItem('planner.excals.on') || 'null') || ['primary']);

const saveExOn = () => localStorage.setItem('planner.excals.on', JSON.stringify([...EXON]));

/* 구글이 기본으로 넣어주는 휴일·생일 달력 — 처음에는 꺼 둡니다 */
const isSystemCal = c =>
  /holiday@group\.v\.calendar\.google\.com$/.test(c.id) ||
  /#contacts@|#weeknum@|birthday/i.test(c.id);

/** 색이 이상한 값이면 기본색으로 (구글에서 온 값을 그대로 화면에 쓰기 전에) */
const safeColor = c => /^#[0-9a-f]{3,8}$/i.test(String(c || '')) ? c : '#5b7c99';

const calInfo    = id => (id === 'primary' || id === MYCAL.id) ? MYCAL : EXCALS.find(c => c.id === id);
/** 공유받기만 한 캘린더는 여기서 고칠 수 없습니다 */
const isReadOnly = id => {
  const c = calInfo(id);
  return !!c && (c.role === 'reader' || c.role === 'freeBusyReader');
};

const isWeeklyCal = id => WCATS.some(c => c.id === id);
const catNameOf   = id => (WCATS.find(c => c.id === id) || {}).name || '';
/* 분류를 찾지 못하면 -1. 예전에 기본 캘린더에 넣어 아직 분류되지 않은 일정이 여기 해당합니다.
   이때 0 을 돌려주면 엉뚱하게 첫 번째 분류 색으로 보이므로 반드시 구분해야 합니다. */
const catIndexOf  = id => WCATS.findIndex(c => c.id === id);
/** 분류 색 클래스 (분류가 6개를 넘으면 색을 돌려 씁니다) */
const catCls = i => (i < 0 ? 'cnone' : 'c' + (i % 6));
/* 기본 분류 = config 에 적어둔 이름의 캘린더.
   이름순 첫 번째로 잡으면 새 분류를 만들 때 기본이 바뀌어 버려서, 이름으로 찾습니다. */
const defaultWCal = () => {
  const named = WCATS.find(c => c.name === CFG.WEEKLY_CALENDAR);
  return (named || WCATS[0] || { id: CAL_M }).id;
};

/** 출처에 맞는 기본 캘린더 id */
const calOf = src => (src === 'w') ? defaultWCal() : CAL_M;

function saveCats() {
  WCATS.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  localStorage.setItem('planner.wcats', JSON.stringify(WCATS));
}

async function createCategoryCal(name) {
  return api(`${CAL_API}/calendars`, {
    method: 'POST',
    body: JSON.stringify({
      summary: name, description: WCAL_DESC,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
    })
  });
}

/** 새 분류(=새 캘린더)를 만듭니다. */
async function addCategory(name) {
  await ensureCalendars();
  const already = WCATS.find(c => c.name === name);
  if (already) return already;
  const made = await createCategoryCal(name);
  const cat = { id: made.id, name };
  WCATS.push(cat); saveCats();
  return cat;
}

/** 분류 캘린더 목록을 확보합니다. 없으면 기본 분류를 하나 만듭니다. */
async function ensureCalendars() {
  if (wcatsFresh) return WCATS;

  const j = await api(`${CAL_API}/users/me/calendarList?maxResults=250`);
  const items = j.items || [];
  let found = items.filter(c => (c.description || '').includes(WCAL_TAG));

  // 예전에 만들어 둔 '위클리' 캘린더를 한 번만 정리합니다
  // (요청하신 대로 이름을 바꾸고, 분류 표시를 달아 줍니다)
  if (!localStorage.getItem('planner.wmigrated')) {
    const legacy = items.find(c => !(c.description || '').includes(WCAL_TAG) &&
                                   (c.summary === '위클리' || c.summary === CFG.WEEKLY_CALENDAR));
    if (legacy) {
      await api(`${CAL_API}/calendars/${encodeURIComponent(legacy.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ summary: CFG.WEEKLY_CALENDAR, description: WCAL_DESC })
      });
      found.push({ id: legacy.id, summary: CFG.WEEKLY_CALENDAR });
    }
    localStorage.setItem('planner.wmigrated', '1');
  }

  if (!found.length) {
    const made = await createCategoryCal(CFG.WEEKLY_CALENDAR);
    found = [{ id: made.id, summary: CFG.WEEKLY_CALENDAR }];
  }

  WCATS = found.map(c => ({ id: c.id, name: c.summary }));
  saveCats();

  /* 내 기본 캘린더와, 함께 볼 수 있는 다른 캘린더들 */
  const prim = items.find(c => c.primary);
  if (prim) {
    MYCAL = { id: prim.id, name: prim.summary || '내 캘린더',
              color: safeColor(prim.backgroundColor), role: 'owner' };
    localStorage.setItem('planner.mycal', JSON.stringify(MYCAL));
  }
  const wids = new Set(WCATS.map(c => c.id));
  EXCALS = items
    .filter(c => !c.primary && !wids.has(c.id))
    .map(c => ({ id: c.id, name: c.summary || c.id,
                 color: safeColor(c.backgroundColor), role: c.accessRole || 'reader' }));
  localStorage.setItem('planner.excals', JSON.stringify(EXCALS));

  // 처음 켤 때 : 내 캘린더와 공유받은 캘린더는 켜고, 구글 기본 휴일·생일 달력은 끕니다
  if (!localStorage.getItem('planner.excals.on')) {
    EXON = new Set(['primary', ...items
      .filter(c => !c.primary && !wids.has(c.id) && !isSystemCal(c)).map(c => c.id)]);
    saveExOn();
  }

  wcatsFresh = true;
  return WCATS;
}

const $  = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

/* ============================================================
   1. 인증
   ============================================================ */
let tokenClient = null;
let accessToken = null;
let tokenExpiry = 0;

function waitForGsi() {
  return new Promise((resolve, reject) => {
    let n = 0;
    (function poll() {
      if (window.google?.accounts?.oauth2) return resolve();
      if (++n > 100) return reject(new Error('gsi_load_failed'));
      setTimeout(poll, 100);
    })();
  });
}

async function initAuth() {
  await waitForGsi();
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CFG.GOOGLE_CLIENT_ID,
    scope: SCOPES,
    callback: () => {}
  });
}

function requestToken(prompt) {
  return new Promise((resolve, reject) => {
    tokenClient.callback = resp => {
      if (resp.error) return reject(new Error(resp.error));
      accessToken = resp.access_token;
      tokenExpiry = Date.now() + (Number(resp.expires_in || 3600) - 60) * 1000;
      localStorage.setItem('planner.consented', '1');
      resolve(accessToken);
    };
    tokenClient.error_callback = err => reject(new Error(err?.type || 'oauth_error'));
    tokenClient.requestAccessToken({ prompt });
  });
}

async function ensureToken() {
  if (accessToken && Date.now() < tokenExpiry) return accessToken;
  return requestToken('');
}

async function api(url, opts = {}, retried = false) {
  const token = await ensureToken();
  const res = await fetch(url, {
    ...opts,
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
      ...(opts.headers || {})
    }
  });
  if (res.status === 401 && !retried) {
    accessToken = null;
    return api(url, opts, true);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${res.status} ${body.slice(0, 200)}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

/* ============================================================
   2. 데이터 저장소 (모든 화면의 단일 출처)
   ============================================================ */
const store = {
  events: new Map(),      // 'YYYY-MM-DD' → [event]
  loadedMonths: new Set(),// 'YYYY-MM'
  todo: [],
  shop: [],
  lists: JSON.parse(localStorage.getItem('planner.lists') || 'null') || {}
};

/* 오프라인에서도 마지막 화면이 보이도록 캐시 */
function saveCache() {
  try {
    localStorage.setItem('planner.cache', JSON.stringify({
      events: [...store.events], todo: store.todo, shop: store.shop, at: Date.now()
    }));
  } catch (e) { /* 용량 초과는 무시 */ }
}
function loadCache() {
  try {
    const c = JSON.parse(localStorage.getItem('planner.cache') || 'null');
    if (!c) return;
    store.events = new Map(c.events);
    store.todo = c.todo || [];
    store.shop = c.shop || [];
  } catch (e) {}
}

const monthKey = d => d.getFullYear() + '-' + pad2(d.getMonth() + 1);

/** 구글 일정 → 앱 내부 형식. 여러 날짜에 걸친 종일 일정은 날짜별로 펼칩니다. */
/** 이 일정이 '내 기본 캘린더도, 위클리 분류도 아닌' 다른 캘린더에서 왔는지 */
const exOf = calId =>
  (calId && calId !== CAL_M && calId !== MYCAL.id && !isWeeklyCal(calId))
    ? EXCALS.find(c => c.id === calId) : null;

/** 다른 캘린더 일정 앞에 붙는 색 점 */
const exDot = e => e.excolor ? `<i class="exdot" style="background:${e.excolor}"></i>` : '';

function normalizeEvent(g, calId) {
  const allDay = !!g.start?.date;
  const rows = [];
  // 정렬 기준: 사용자가 끌어서 정한 순서(plannerOrder)가 있으면 그 값,
  // 없으면 만들어진 시각 → 기본이 "추가한 순서"가 됩니다.
  const rawOrder = g.extendedProperties?.private?.plannerOrder;
  const order   = rawOrder != null && rawOrder !== '' ? Number(rawOrder) : null;
  const created = g.created ? Date.parse(g.created) : 0;
  // 어느 화면에서 넣었는지: 'w' = 위클리, 그 외(없음 포함) = 월간
  // 구글 캘린더 앱에서 직접 넣은 일정은 표시가 없으므로 월간에 보입니다.
  // 어느 캘린더에서 왔는지로 판단합니다.
  // 예전에 기본 캘린더에 저장된 위클리 일정도 계속 위클리로 보이도록 표시를 함께 봅니다.
  const srcTag = g.extendedProperties?.private?.plannerSrc;
  const src = srcTag === 'b' ? 'b'                        // 양쪽에 표시하기로 한 일정
            : (calId && isWeeklyCal(calId)) ? 'w'
            : (srcTag === 'w' ? 'w' : 'm');
  // 반복 일정이면 원본(마스터) id 가 함께 옵니다
  const meta = { order: Number.isFinite(order) ? order : null, created, src,
                 seriesId: g.recurringEventId || null,
                 color: GCAL_TO_COLOR[g.colorId] || '',
                 cal: calId || CAL_M,
                 cat: calId ? catNameOf(calId) : '',
                 // 다른 캘린더에서 온 일정이면 그 캘린더의 이름·색을 함께 담습니다
                 exname: exOf(calId) ? exOf(calId).name : '',
                 excolor: exOf(calId) ? exOf(calId).color : '',
                 pin: g.extendedProperties?.private?.plannerPin === '1',
                 lunar: g.extendedProperties?.private?.plannerLunar || '' };
  if (allDay) {
    const from = parseYmd(g.start.date);
    const to   = parseYmd(g.end.date);              // end 는 제외 경계
    const sd   = g.start.date;
    const ed   = ymd(addDays(to, -1));              // 마지막 날 (포함)
    // 이어지는 날짜에 걸친 일정인지 — 월간에서 한 줄 막대로 그릴 때 씁니다
    const span = { sd, ed, multi: ed > sd, days: Math.max(1, Math.round((to - from) / 86400000)) };

    for (let d = new Date(from); d < to; d = addDays(d, 1)) {
      rows.push({ ...meta, ...span, id: g.id, date: ymd(d), allDay: true, time: null,
                  text: g.summary || '(제목 없음)', note: g.description || '' });
    }
    if (!rows.length) {
      rows.push({ ...meta, ...span, id: g.id, date: sd, allDay: true, time: null,
                  text: g.summary || '(제목 없음)', note: g.description || '' });
    }
  } else {
    /* 시간이 정해진 일정도 여러 날에 걸칠 수 있습니다 (23일 오후 2시 ~ 24일 오후 4시).
       예전에는 시작일 하루만 넣어서 월간에 하루짜리로 보였습니다. */
    const s = new Date(g.start.dateTime);
    const e = g.end?.dateTime ? new Date(g.end.dateTime) : new Date(s.getTime() + 3600000);
    const sd = ymd(s);
    // 끝나는 순간이 자정이면 그 날은 포함하지 않으므로 1밀리초 앞을 봅니다
    const ed = ymd(new Date(Math.max(e.getTime() - 1, s.getTime())));
    const span = { sd, ed, multi: ed > sd,
                   days: Math.max(1, Math.round((parseYmd(ed) - parseYmd(sd)) / 86400000) + 1) };
    const time = pad2(s.getHours()) + ':' + pad2(s.getMinutes());
    for (let d = parseYmd(sd); ymd(d) <= ed; d = addDays(d, 1)) {
      rows.push({ ...meta, ...span, id: g.id, date: ymd(d), allDay: false, time,
                  text: g.summary || '(제목 없음)', note: g.description || '',
                  startISO: g.start.dateTime, endISO: g.end?.dateTime });
    }
  }
  return rows;
}

function indexEvents(list, fromKey, toKey) {
  // 해당 구간의 기존 항목을 비우고 새로 채웁니다 (삭제 반영을 위해)
  for (const k of [...store.events.keys()]) {
    if (k >= fromKey && k <= toKey) store.events.delete(k);
  }
  for (const [g, calId] of list) {
    for (const ev of normalizeEvent(g, calId)) {
      if (ev.date < fromKey || ev.date > toKey) continue;
      if (!store.events.has(ev.date)) store.events.set(ev.date, []);
      store.events.get(ev.date).push(ev);
    }
  }
  // 맨 위 고정이 먼저, 그다음 정해진 순서대로
  for (const arr of store.events.values())
    arr.sort((a, b) => (b.pin ? 1 : 0) - (a.pin ? 1 : 0) || orderKey(a) - orderKey(b));
}

/** 한 달치(앞뒤 여유 7일 포함) 일정을 불러옵니다. */
async function loadMonth(anchor, force = false) {
  const mk = monthKey(anchor);
  if (!force && store.loadedMonths.has(mk)) return;
  const from = addDays(new Date(anchor.getFullYear(), anchor.getMonth(), 1), -7);
  const to   = addDays(new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1), 7);
  const qs = new URLSearchParams({
    timeMin: from.toISOString(), timeMax: to.toISOString(),
    singleEvents: 'true', orderBy: 'startTime', maxResults: '2500'
  });
  await ensureCalendars();
  const cals = [...new Set([
    ...(EXON.has('primary') ? [CAL_M] : []),
    ...WCATS.map(c => c.id),                                   // 위클리 분류는 항상
    ...EXCALS.filter(c => EXON.has(c.id)).map(c => c.id)
  ])];
  // 캘린더 하나가 실패해도(공유가 끊긴 경우 등) 나머지는 그대로 보이게 합니다
  const res = await Promise.all(cals.map(c =>
    api(`${calBase(c)}?${qs}`).catch(() => ({ items: [] }))));
  const rows = [];
  res.forEach((j, i) => (j.items || []).forEach(x => rows.push([x, cals[i]])));
  indexEvents(rows, ymd(from), ymd(addDays(to, -1)));
  store.loadedMonths.add(mk);
  saveCache();
}

const eventsOn = dateStr => store.events.get(dateStr) || [];

/** 정렬값. 끌어서 정한 순서가 있으면 그것, 없으면 만들어진 시각(=추가한 순서) */
const orderKey = e => (e.order != null ? e.order : e.created);

/* 화면별로 보여줄 일정의 범위.
   월간과 위클리는 서로 겹치지 않게 나눠 가집니다.
   구글 캘린더 앱에서 직접 넣어 출처 표시가 없는 일정은 월간에 들어갑니다. */
/* 출처 표시 : 'm' 월간 / 'w' 위클리 / 'b' 양쪽에 함께 */
const SCOPE = {
  m:  e => e.src !== 'w',                  // 월간 : 월간 것 + 외부에서 들어온 것 + 양쪽
  w:  e => e.src === 'w' || e.src === 'b', // 위클리 : 위클리 것 + 양쪽
  m1: e => e.src !== 'w' && !e.multi,      // 월간에서 끌어 옮길 수 있는 것 = 하루짜리만
  /* 월간의 W 단추용 — 위클리에만 있는 것.
     양쪽 일정은 월간에 알약으로 이미 보이므로 W 안에 또 넣지 않습니다. */
  wonly: e => e.src === 'w'
};
const eventsFor = (dateStr, scope) => eventsOn(dateStr).filter(SCOPE[scope]);

/* ---------------- 일정 색상 ----------------
   구글 캘린더의 색상 필드(colorId)에 저장합니다. 그래서 아이폰 기본 캘린더나
   구글 캘린더 앱에서도 같은 일정이 다른 색으로 구분되어 보입니다.
   화면에 그릴 때는 아래 파스텔 조합을 씁니다. */
const EV_COLORS = {
  blue:     { name: '블루',     gcal: '1' },
  sage:     { name: '세이지',   gcal: '2' },
  lavender: { name: '라벤더',   gcal: '3' },
  apricot:  { name: '애프리콧', gcal: '6' },
  rose:     { name: '로즈',     gcal: '4' }
};
const GCAL_TO_COLOR = Object.fromEntries(
  Object.entries(EV_COLORS).map(([k, v]) => [v.gcal, k]));

/** 화면 요소에 붙일 색상 클래스 (기본색이면 빈 문자열) */
const colorCls = e => (e.color ? ' c-' + e.color : '');

/* ---------------- 반복 규칙 ---------------- */
const RR_DAYS = ['SU','MO','TU','WE','TH','FR','SA'];
const RR_KO   = { SU:'일', MO:'월', TU:'화', WE:'수', TH:'목', FR:'금', SA:'토' };

/** 편집창 입력 → 구글이 쓰는 RRULE 문자열 */
function buildRecurrence(f) {
  if (!f.rep) return null;
  const d = parseYmd(f.date);
  let r;
  switch (f.rep) {
    case 'DAILY':       r = 'FREQ=DAILY'; break;
    case 'WEEKLY':      r = 'FREQ=WEEKLY;BYDAY=' +
                            (f.repDays && f.repDays.length ? f.repDays.join(',') : RR_DAYS[d.getDay()]); break;
    case 'MONTHLY_DAY': r = 'FREQ=MONTHLY;BYMONTHDAY=' + d.getDate(); break;
    case 'MONTHLY_NTH': r = 'FREQ=MONTHLY;BYDAY=' +
                            (Math.floor((d.getDate() - 1) / 7) + 1) + RR_DAYS[d.getDay()]; break;
    case 'YEARLY':      r = 'FREQ=YEARLY'; break;
    default: return null;
  }
  if (f.repEnd === 'count' && f.repCount > 0) {
    r += ';COUNT=' + f.repCount;
  } else if (f.repEnd === 'until' && f.repUntil) {
    const u = parseYmd(f.repUntil); u.setHours(23, 59, 59, 0);
    r += ';UNTIL=' + u.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  }
  return ['RRULE:' + r];
}

/** RRULE → 사람이 읽는 문장 ("매주 월·수요일 · 10회") */
function recurrenceText(recurrence) {
  const rule = (recurrence || []).find(x => x.startsWith('RRULE'));
  if (!rule) return '반복';
  const get = k => (rule.match(new RegExp('[;:]' + k + '=([^;]+)')) || [])[1];
  const freq = get('FREQ');
  let t = { DAILY: '매일', WEEKLY: '매주', MONTHLY: '매월', YEARLY: '매년' }[freq] || '반복';

  const byday = get('BYDAY');
  if (freq === 'WEEKLY' && byday) {
    t += ' ' + byday.split(',').map(x => RR_KO[x.slice(-2)] || x).join('·') + '요일';
  }
  if (freq === 'MONTHLY') {
    const bmd = get('BYMONTHDAY');
    if (bmd) t += ' ' + bmd + '일';
    else if (byday) t += ` ${parseInt(byday, 10) || ''}번째 ${RR_KO[byday.slice(-2)] || ''}요일`;
  }
  const cnt = get('COUNT');
  if (cnt) t += ` · ${cnt}회`;
  const until = get('UNTIL');
  if (until) t += ` · ${until.slice(0,4)}.${until.slice(4,6)}.${until.slice(6,8)}까지`;
  return t;
}

/* ---------------- 일정 쓰기 ---------------- */
/* ============================================================
   음력 일정

   구글 캘린더에는 '음력으로 매년' 이라는 반복 규칙이 없습니다.
   그래서 음력 날짜를 해마다 양력으로 바꿔서 그 날짜 목록(RDATE)을
   일정에 붙여 둡니다. 구글이 보기에는 평범한 반복 일정이라
   아이폰 캘린더에서도 그대로 보이고, 수정·삭제도 기존과 똑같이 됩니다.
   ============================================================ */
const LUNAR_YEARS = 30;                 // 몇 해치를 만들어 둘지

/** 음력 날짜를 담아두는 표시. 'M-D' 또는 윤달이면 'M-D-L' */
const lunarTag = f => f.luM + '-' + f.luD + (f.luLeap ? '-L' : '');
const parseLunarTag = t => {
  const a = String(t || '').split('-');
  return a.length >= 2 ? { m: Number(a[0]), d: Number(a[1]), leap: a[2] === 'L' } : null;
};

/** 그 음력 날짜가 오는 양력 날짜들 (올해부터 LUNAR_YEARS 해치) */
function lunarDates(m, d, leap, fromYear) {
  const out = [];
  for (let y = fromYear; y < fromYear + LUNAR_YEARS && y <= LUNAR_Y1; y++) {
    let s = lunarToSolar(y, m, d, leap);
    // 윤달은 몇 해에 한 번만 옵니다 — 없는 해는 평달로 대신합니다
    if (!s && leap) s = lunarToSolar(y, m, d, false);
    // 30일이 없는 작은달이면 그 달 마지막 날로
    if (!s && d === 30) s = lunarToSolar(y, m, 29, leap) || lunarToSolar(y, m, 29, false);
    if (s) out.push(s);
  }
  return out;
}

const RDATE_FMT = d => ymd(d).replace(/-/g, '');

/** 반복 정보에서 날짜 목록(RDATE)만 뽑아 'YYYY-MM-DD' 로 돌려줍니다 */
const rdatesOf = rec => (rec || [])
  .filter(l => l.startsWith('RDATE'))
  .flatMap(l => l.split(':').pop().split(','))
  .map(x => x.trim().slice(0, 8))
  .filter(x => /^\d{8}$/.test(x))
  .map(x => `${x.slice(0, 4)}-${x.slice(4, 6)}-${x.slice(6, 8)}`)
  .sort();

const rdateLine = list => 'RDATE;VALUE=DATE:' + list.map(d => d.replace(/-/g, '')).join(',');

/** 규칙(RRULE) 없이 날짜 목록만으로 반복하는 일정인지 — 음력 일정이 여기 해당합니다 */
const isDateListSeries = rec => !!(rec || []).length && !(rec || []).some(l => l.startsWith('RRULE'));

function eventBody(f) {
  const body = { summary: f.text, description: f.note || '' };
  // 색을 고르지 않았으면 null 로 보내 기본색으로 되돌립니다
  body.colorId = EV_COLORS[f.color] ? EV_COLORS[f.color].gcal : null;
  if (f.allDay) {
    // 여러 날에 걸친 일정은 기간을 유지합니다 (수정할 때 하루로 줄어들지 않도록)
    body.start = { date: f.date };
    body.end   = { date: ymd(addDays(parseYmd(f.date), Math.max(1, f.spanDays || 1))) };
  } else {
    // 시간이 정해진 일정도 여러 날에 걸칠 수 있으므로 기간을 유지합니다
    const [h, m] = (f.time || '09:00').split(':').map(Number);
    const s = parseYmd(f.date); s.setHours(h, m, 0, 0);
    const e = addDays(s, Math.max(1, f.spanDays || 1) - 1);
    e.setHours(h, m, 0, 0);
    e.setTime(e.getTime() + 60 * 60 * 1000);
    body.start = { dateTime: s.toISOString() };
    body.end   = { dateTime: e.toISOString() };
  }
  return body;
}

/** 구글에 함께 저장하는 부가정보. 한 번에 다 써야 기존 값이 지워지지 않습니다. */
function privateProps(ev, f) {
  const p = { plannerSrc: f.both ? 'b' : (f.src === 'w' ? 'w' : 'm') };
  if (ev && ev.order != null) p.plannerOrder = String(ev.order);
  if (f.pin) p.plannerPin = '1';
  // 음력 일정이면 어떤 음력 날짜였는지 함께 적어 둡니다
  const tag = f.lunar ? lunarTag(f) : (ev && ev.lunar);
  if (tag) p.plannerLunar = tag;
  return p;
}

async function createEvent(f) {
  const body = eventBody(f);
  body.extendedProperties = { private: privateProps(null, f) };
  if (f.lunar) {
    const rest = f.lunarDates.slice(1);
    body.recurrence = (f.luYearly && rest.length)
      ? ['RDATE;VALUE=DATE:' + rest.map(RDATE_FMT).join(',')] : undefined;
    if (!body.recurrence) delete body.recurrence;
  } else {
    const rec = buildRecurrence(f);
    if (rec) body.recurrence = rec;
  }
  await ensureCalendars();
  await api(calBase(f.cal || calOf(f.src)), { method: 'POST', body: JSON.stringify(body) });
  await refreshAround(parseYmd(f.date));
}
async function updateEvent(id, f, cal, ev) {
  // PATCH 는 건드리지 않은 필드(참석자·알림 등)를 그대로 보존합니다
  const body = eventBody(f);
  body.extendedProperties = { private: privateProps(ev, f) };
  if (f.repEditable) {
    const rec = buildRecurrence(f);
    body.recurrence = rec || [];        // 빈 배열 = 반복 해제
  }
  await api(`${calBase(cal || calOf(f.src))}/${encodeURIComponent(id)}`,
            { method: 'PATCH', body: JSON.stringify(body) });
  await refreshAround(parseYmd(f.date));
}

/* 반복 일정의 '맨 위 고정'은 회차가 아니라 원본에 기록합니다.
   구글이 회차를 돌려줄 때 부가정보를 함께 주지 않는 경우가 있어,
   회차에만 적어두면 다시 불러왔을 때 표시가 사라집니다. */
const seriesPin = new Map();      // seriesId → true/false

/** 반복 원본에 고정 여부를 기록합니다 (다른 부가정보는 그대로 둡니다). */
/** 반복 원본의 '맨 위 고정' 을 읽어와 열려 있는 편집창에 반영합니다.
    (회차에는 그 표시가 없어 원본을 봐야 정확합니다) */
async function loadSeriesPin(ev) {
  const mine = ev.id;
  try {
    const m = await api(`${calBase(ev.cal || CAL_M)}/${encodeURIComponent(ev.seriesId)}`);
    const on = m.extendedProperties?.private?.plannerPin === '1';
    seriesPin.set(ev.seriesId, on);
    // 그 사이 창을 닫았거나 다른 일정을 열었으면 건드리지 않습니다
    if (editing && editing.id === mine && !$('#sheet').hidden) {
      $('#ev-pin').checked = on;
      editPin0 = on;
    }
  } catch (e) { /* 못 읽으면 지금 값을 그대로 둡니다 */ }
}

async function setSeriesPin(seriesId, cal, pin) {
  const m = await api(`${calBase(cal || CAL_M)}/${encodeURIComponent(seriesId)}`);
  const priv = { ...(m.extendedProperties?.private || {}) };
  if (pin) priv.plannerPin = '1'; else delete priv.plannerPin;
  await api(`${calBase(cal || CAL_M)}/${encodeURIComponent(seriesId)}`,
            { method: 'PATCH', body: JSON.stringify({ extendedProperties: { private: priv } }) });
  seriesPin.set(seriesId, !!pin);
}

/** 화면에 있는 반복 일정들의 고정 여부를 원본에서 확인해 맞춰 줍니다.
    원본당 한 번만 읽고 기억합니다. */
async function applySeriesPins() {
  const need = new Map();
  for (const arr of store.events.values())
    for (const e of arr)
      if (e.seriesId && !seriesPin.has(e.seriesId)) need.set(e.seriesId, e.cal);

  for (const [sid, cal] of need) {
    try {
      const m = await api(`${calBase(cal || CAL_M)}/${encodeURIComponent(sid)}`);
      seriesPin.set(sid, m.extendedProperties?.private?.plannerPin === '1');
    } catch (e) { seriesPin.set(sid, false); }
  }

  let changed = false;
  for (const arr of store.events.values()) {
    let touched = false;
    for (const e of arr) {
      if (!e.seriesId || !seriesPin.has(e.seriesId)) continue;
      const v = seriesPin.get(e.seriesId);
      if (e.pin !== v) { e.pin = v; touched = true; }
    }
    if (touched) {
      arr.sort((a, b) => (b.pin ? 1 : 0) - (a.pin ? 1 : 0) || orderKey(a) - orderKey(b));
      changed = true;
    }
  }
  return changed;
}

/** 일정을 다른 분류(=다른 캘린더)로 옮깁니다. */
async function moveEventToCal(id, fromCal, toCal) {
  await api(`${calBase(fromCal)}/${encodeURIComponent(id)}/move?destination=${encodeURIComponent(toCal)}`,
            { method: 'POST' });
}

/** 반복 일정 전체(원본)를 지웁니다. */
async function deleteSeries(seriesId, dateStr, cal) {
  await api(`${calBase(cal || CAL_M)}/${encodeURIComponent(seriesId)}`, { method: 'DELETE' });
  store.loadedMonths.clear();
  await loadMonth(parseYmd(dateStr), true);
}

/** 이 회차 앞에 실제로 몇 번 반복됐는지 셉니다 (COUNT 로 끝나는 반복을 나눌 때 필요). */
async function countInstancesBefore(seriesId, cutDateStr, cal) {
  const qs = new URLSearchParams({
    timeMax: parseYmd(cutDateStr).toISOString(), maxResults: '2500'
  });
  const j = await api(`${calBase(cal || CAL_M)}/${encodeURIComponent(seriesId)}/instances?${qs}`);
  return (j.items || []).length;
}

/** [이 일정 이후 모두] 수정.
    원래 반복은 직전까지로 자르고, 이 회차부터 새 반복을 만들어 바뀐 내용을 넣습니다. */
async function updateSeriesAfter(seriesId, fromDate, f, ev) {
  const cal = ev.cal || CAL_M;
  const master = await api(`${calBase(cal)}/${encodeURIComponent(seriesId)}`);

  /* 반복을 나누면 뒤쪽은 '새 일정' 으로 다시 만들어집니다.
     이때 맨 위 고정은 원본에 적힌 값을 그대로 물려받아야 합니다.
     회차에는 그 표시가 없어서, 편집창에서 읽은 값만 믿으면 고정이 풀려 버립니다.
     (고정을 사용자가 직접 바꿨다면 이 함수가 불리기 전에 원본에 이미 기록됩니다) */
  const keepPin = master.extendedProperties?.private?.plannerPin === '1';
  const withPin = { ...f, src: ev.src, pin: keepPin };

  /* 음력 일정처럼 날짜 목록으로 반복하는 경우.
     예전에는 규칙이 없으면 '매주'로 치고 새로 만들어서,
     음력 생일이 매주 반복 일정으로 바뀌어 버렸습니다. */
  if (isDateListSeries(master.recurrence)) {
    const mStart = master.start?.date || (master.start?.dateTime ? ymd(new Date(master.start.dateTime)) : null);
    const all = [...new Set([mStart, ...rdatesOf(master.recurrence)].filter(Boolean))].sort();
    const rest = all.filter(d => d >= fromDate);

    await truncateSeries(seriesId, fromDate, cal);      // 앞쪽은 원래대로 남깁니다

    const body = eventBody({ ...f, date: rest[0] || fromDate });
    const tail = rest.slice(1);
    if (tail.length) body.recurrence = [rdateLine(tail)];
    body.extendedProperties = { private: privateProps(ev, withPin) };
    await api(calBase(cal), { method: 'POST', body: JSON.stringify(body) });

    store.loadedMonths.clear();
    await loadMonth(parseYmd(rest[0] || fromDate), true);
    return;
  }

  const rrule = (master.recurrence || []).find(x => x.startsWith('RRULE')) || 'RRULE:FREQ=WEEKLY';

  // 횟수로 끝나는 반복이면, 남은 횟수를 계산해 새 반복에 넘겨줍니다
  let newRule = rrule;
  const cnt = (rrule.match(/COUNT=(\d+)/) || [])[1];
  if (cnt) {
    const before = await countInstancesBefore(seriesId, fromDate, cal);
    newRule = rrule.replace(/COUNT=\d+/, 'COUNT=' + Math.max(1, Number(cnt) - before));
  }

  await truncateSeries(seriesId, fromDate, cal);   // 앞쪽은 원래대로 남깁니다

  const body = eventBody(f);
  body.recurrence = [newRule];
  // 반복을 나눌 때도 출처·고정 표시를 새 반복에 그대로 물려줍니다
  body.extendedProperties = { private: privateProps(ev, withPin) };
  await api(calBase(cal), { method: 'POST', body: JSON.stringify(body) });

  store.loadedMonths.clear();
  await loadMonth(parseYmd(f.date), true);
}

/** [반복 전체] 수정. 제목·메모와 시각을 원본에 적용합니다.
    날짜를 옮기는 것은 반복 시작일 자체가 흔들리므로 여기서는 다루지 않습니다. */
async function updateSeriesAll(seriesId, f, cal) {
  cal = cal || CAL_M;
  const master = await api(`${calBase(cal)}/${encodeURIComponent(seriesId)}`);
  const body = { summary: f.text, description: f.note || '' };
  body.colorId = EV_COLORS[f.color] ? EV_COLORS[f.color].gcal : null;

  // 며칠짜리인지(기간)는 전체에 적용합니다.
  // 시작 날짜만은 건드리지 않습니다 — 반복 시작일이 통째로 밀려 버리기 때문입니다.
  if (f.allDay && master.start?.date) {
    const s = master.start.date;
    body.start = { date: s };
    body.end   = { date: ymd(addDays(parseYmd(s), Math.max(1, f.spanDays || 1))) };
  }

  if (!f.allDay && master.start?.dateTime) {
    const [h, m] = (f.time || '09:00').split(':').map(Number);
    const s = new Date(master.start.dateTime);
    s.setHours(h, m, 0, 0);
    const dur = master.end?.dateTime
      ? new Date(master.end.dateTime) - new Date(master.start.dateTime)
      : 60 * 60 * 1000;
    body.start = { dateTime: s.toISOString() };
    body.end   = { dateTime: new Date(s.getTime() + dur).toISOString() };
  }

  await api(`${calBase(cal)}/${encodeURIComponent(seriesId)}`,
            { method: 'PATCH', body: JSON.stringify(body) });
  store.loadedMonths.clear();
  await loadMonth(parseYmd(f.date), true);
}

/** 이 회차부터 뒤쪽 반복을 잘라냅니다 (앞쪽 지난 일정은 그대로 남습니다).
    반복 규칙의 종료 조건을 "바로 앞 회차까지"로 다시 써서 처리합니다. */
async function truncateSeries(seriesId, fromDateStr, cal) {
  cal = cal || CAL_M;
  const master = await api(`${calBase(cal)}/${encodeURIComponent(seriesId)}`);
  const allDay = !!master.start?.date;
  const masterStart = allDay
    ? master.start.date
    : (master.start?.dateTime ? ymd(new Date(master.start.dateTime)) : null);

  // 첫 회차부터 지우는 것이면 남는 게 없으므로 반복 자체를 삭제합니다
  if (!masterStart || fromDateStr <= masterStart) {
    await deleteSeries(seriesId, fromDateStr, cal);
    return 'all';
  }

  // 종료 시점 = 이 회차 바로 직전
  // 종일 일정은 날짜 형식(YYYYMMDD), 시간 있는 일정은 UTC 시각 형식이어야 합니다
  let until;
  if (allDay) {
    until = ymd(addDays(parseYmd(fromDateStr), -1)).replace(/-/g, '');
  } else {
    const cut = new Date(parseYmd(fromDateStr).getTime() - 1000);   // 전날 23:59:59
    until = cut.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  }

  /* 음력 일정처럼 날짜 목록으로 반복하는 것은 UNTIL 이 통하지 않습니다.
     목록에서 그 날 이후를 덜어내야 합니다.
     (이 처리가 없을 때는 아무 일도 일어나지 않아 '이후 삭제'가 먹히지 않았습니다) */
  const recurrence = isDateListSeries(master.recurrence)
    ? (dl => dl.length ? [rdateLine(dl)] : [])(
        rdatesOf(master.recurrence).filter(d => d < fromDateStr))
    : (master.recurrence || []).map(line =>
        line.startsWith('RRULE')
          ? line.replace(/;?(UNTIL|COUNT)=[^;]*/g, '') + ';UNTIL=' + until
          : line
      );

  await api(`${calBase(cal)}/${encodeURIComponent(seriesId)}`,
            { method: 'PATCH', body: JSON.stringify({ recurrence }) });
  store.loadedMonths.clear();
  await loadMonth(parseYmd(fromDateStr), true);
  return 'after';
}

/** 캘린더에 있는 모든 반복 일정(원본)을 모아옵니다. */
async function listRecurringSeries() {
  await ensureCalendars();
  const out = [];
  for (const cal of [CAL_M, ...WCATS.map(c => c.id)]) {
    let pageToken = null;
    do {
      const qs = new URLSearchParams({ singleEvents: 'false', maxResults: '250', showDeleted: 'false' });
      if (pageToken) qs.set('pageToken', pageToken);
      const j = await api(`${calBase(cal)}?${qs}`);
      for (const it of (j.items || [])) {
        if (!it.recurrence || !it.recurrence.length) continue;
        out.push({
          id: it.id, cal,
          where: isWeeklyCal(cal) ? catNameOf(cal) : '월간',
          text: it.summary || '(제목 없음)',
          start: it.start?.date || (it.start?.dateTime ? ymd(new Date(it.start.dateTime)) : ''),
          rule: recurrenceText(it.recurrence)
        });
      }
      pageToken = j.nextPageToken || null;
    } while (pageToken);
  }
  out.sort((a, b) => (a.start || '').localeCompare(b.start || '') || a.text.localeCompare(b.text));
  return out;
}
async function deleteEvent(id, dateStr, cal) {
  await api(`${calBase(cal || CAL_M)}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  await refreshAround(parseYmd(dateStr));
}

/** 끌어서 놓은 위치를 구글에 저장합니다.
    앞뒤 항목의 정렬값 사이 중간값을 새 순서로 써서, 한 번에 한 건만 고치면 됩니다. */
async function reorderEvent(id, fromDate, toDate, index, scope = 'm', pinned = false) {
  // 분류마다 캘린더가 다르므로 그 일정이 실제로 들어있는 캘린더를 씁니다
  const moving0 = eventsOn(fromDate).find(e => e.id === id);
  const cal = (moving0 && moving0.cal) || calOf(scope === 'w' ? 'w' : 'm');
  // 놓은 위치(index)는 그 화면에 보이는 것들 기준이므로, 이웃도 같은 범위에서 찾습니다
  const rest = eventsFor(toDate, scope)
                 .filter(e => e.id !== id && !!e.pin === !!pinned);
  const prev = index > 0            ? orderKey(rest[index - 1]) : null;
  const next = index < rest.length  ? orderKey(rest[index])     : null;

  let val;
  if      (prev == null && next == null) val = Date.now();
  else if (prev == null)                 val = next - 60000;
  else if (next == null)                 val = prev + 60000;
  else                                   val = (prev + next) / 2;

  // 중간값을 만들 자리가 없을 만큼 촘촘해지면 그 날짜 전체를 다시 번호 매깁니다
  if (prev != null && next != null && Math.abs(next - prev) < 2) {
    await renumberDay(toDate, scope);
    return reorderEvent(id, fromDate, toDate, index, scope, pinned);
  }

  // private 맵은 통째로 교체되므로 출처 표시도 함께 다시 써 줍니다
  const moving = eventsOn(fromDate).find(e => e.id === id) || {};
  const body = { extendedProperties: { private: {
    plannerOrder: String(Math.round(val)),
    plannerSrc: moving.src === 'b' ? 'b' : (moving.src === 'w' ? 'w' : 'm'),
    ...(moving.pin ? { plannerPin: '1' } : {})
  } } };

  // 다른 요일로 옮긴 경우 날짜도 함께 바꿉니다
  if (toDate !== fromDate) {
    const ev = eventsOn(fromDate).find(e => e.id === id);
    if (ev) Object.assign(body, eventBody({
      date: toDate, allDay: ev.allDay, time: ev.time, text: ev.text, note: ev.note
    }));
    delete body.summary; delete body.description;   // 내용은 건드리지 않습니다
  }

  await api(`${calBase(cal)}/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) });
  await refreshAround(parseYmd(toDate));
  if (toDate !== fromDate) await refreshAround(parseYmd(fromDate));
}

/** 한 날짜의 정렬값을 넉넉한 간격으로 다시 매깁니다. */
async function renumberDay(dateStr, scope = 'm') {
  const list = eventsFor(dateStr, scope);
  const base = Date.now();
  for (let i = 0; i < list.length; i++) {
    await api(`${calBase(list[i].cal || CAL_M)}/${encodeURIComponent(list[i].id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ extendedProperties: { private: {
        plannerOrder: String(base + i * 60000),
        plannerSrc: list[i].src === 'b' ? 'b' : (list[i].src === 'w' ? 'w' : 'm'),
        ...(list[i].pin ? { plannerPin: '1' } : {})
      } } })
    });
  }
  await refreshAround(parseYmd(dateStr));
}

/** 바뀐 날짜가 속한 달(과 인접 달)을 다시 불러와 모든 화면을 맞춥니다. */
async function refreshAround(d) {
  const months = new Set([monthKey(d), monthKey(state.anchor)]);
  for (const mk of months) {
    const [y, m] = mk.split('-').map(Number);
    await loadMonth(new Date(y, m - 1, 1), true);
  }
}

/* ============================================================
   3. 구글 Tasks (할 일 · 쇼핑)
   ============================================================ */
async function ensureLists() {
  if (store.lists.todo && store.lists.shop) return store.lists;
  const j = await api(`${TASK_BASE}/users/@me/lists?maxResults=100`);
  const items = j.items || [];
  const find = title => items.find(x => x.title === title);

  async function getOrCreate(title) {
    const hit = find(title);
    if (hit) return hit.id;
    const made = await api(`${TASK_BASE}/users/@me/lists`,
                           { method: 'POST', body: JSON.stringify({ title }) });
    return made.id;
  }
  store.lists = {
    todo: await getOrCreate(CFG.TASKLIST_TODO),
    shop: await getOrCreate(CFG.TASKLIST_SHOPPING)
  };
  localStorage.setItem('planner.lists', JSON.stringify(store.lists));
  return store.lists;
}

async function loadTasks() {
  const l = await ensureLists();
  const q = 'showCompleted=true&showHidden=true&maxResults=100';
  const [a, b] = await Promise.all([
    api(`${TASK_BASE}/lists/${l.todo}/tasks?${q}`),
    api(`${TASK_BASE}/lists/${l.shop}/tasks?${q}`)
  ]);
  const map = t => ({ id: t.id, title: t.title || '', done: t.status === 'completed',
                      notes: t.notes || '', pos: t.position || '' });
  store.todo = (a.items || []).map(map).filter(t => t.title);
  store.shop = (b.items || []).map(map).filter(t => t.title);
  saveCache();
}

async function addTask(which, title, notes) {
  const l = await ensureLists();
  await api(`${TASK_BASE}/lists/${l[which]}/tasks`,
            { method: 'POST', body: JSON.stringify({ title, notes: notes || '' }) });
  await loadTasks();
}
async function toggleTask(which, task) {
  const l = await ensureLists();
  const body = task.done
    ? { status: 'needsAction', completed: null }
    : { status: 'completed' };
  await api(`${TASK_BASE}/lists/${l[which]}/tasks/${task.id}`,
            { method: 'PATCH', body: JSON.stringify(body) });
  await loadTasks();
}
async function updateTask(which, id, patch) {
  const l = await ensureLists();
  await api(`${TASK_BASE}/lists/${l[which]}/tasks/${id}`,
            { method: 'PATCH', body: JSON.stringify(patch) });
  await loadTasks();
}

async function removeTask(which, id) {
  const l = await ensureLists();
  await api(`${TASK_BASE}/lists/${l[which]}/tasks/${id}`, { method: 'DELETE' });
  await loadTasks();
}

/* ============================================================
   4. 화면 상태
   ============================================================ */
const state = { view: 'month', anchor: new Date() };

const MONTH_TITLE = d => d.getFullYear() + '년 ' + (d.getMonth() + 1) + '월';

function setSync(text, cls = '') {
  const el = $('#sync');
  el.textContent = text;
  el.className = 'sync ' + cls;
}
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
}

async function guard(fn, busyMsg = '동기화 중…') {
  try {
    setSync(busyMsg, 'busy');
    await fn();
    setSync('');
  } catch (e) {
    console.error(e);
    setSync('연결 실패', 'err');
    toast(navigator.onLine ? '구글 연결에 실패했습니다' : '오프라인 — 저장된 내용을 보는 중');
  }
}

/* ============================================================
   5. 월간
   ============================================================ */
let MONTH_ROWS = 4;            // 한 칸에 보여줄 일정 줄 수 (화면 높이에 맞춰 자동 조정)

/** 화면 높이를 재서 한 칸에 몇 줄까지 넣을 수 있는지 계산합니다.
    폰처럼 세로가 짧으면 줄 수를 줄여 월 전체가 한 화면에 들어오게 합니다. */
function fitMonthRows(weekRows, grid = $('#month-grid')) {
  const view = $('#view-month'), dow = $('#month-dow');
  const h = view.clientHeight - (dow.offsetHeight || 0);
  if (!h || h < 60) return MONTH_ROWS;              // 아직 화면에 없으면 이전 값 유지
  const cs = getComputedStyle(grid);
  const rowh  = parseFloat(cs.getPropertyValue('--rowh'))  || 17;
  const headh = parseFloat(cs.getPropertyValue('--headh')) || 33;
  const cell = h / weekRows;

  // 한 줄도 못 넣을 만큼 낮은 화면(폰 가로모드 등)에서는
  // 절기·기념일 줄을 접어서 일정 한 줄이라도 들어가게 합니다.
  grid.classList.remove('tight');
  let n = Math.floor((cell - headh) / rowh);
  if (n < 1) {
    grid.classList.add('tight');
    const tight = parseFloat(getComputedStyle(grid).getPropertyValue('--headh-tight')) || 18;
    n = Math.floor((cell - tight) / rowh);
  }
  return Math.max(1, Math.min(12, n));   // 칸이 크면 더 많이 보여줍니다
}

/** 한 주(7칸) 안에서 여러 날짜에 걸친 일정에 줄 번호를 배정합니다.
    같은 일정이 모든 칸에서 같은 높이에 와야 막대가 끊기지 않고 이어져 보입니다. */
function layoutWeek(days) {
  const ds0 = ymd(days[0]), ds6 = ymd(days[6]);

  const seen = new Map();
  for (const d of days) {
    for (const e of eventsFor(ymd(d), 'm')) {
      if (e.multi && !seen.has(e.id)) seen.set(e.id, e);
    }
  }
  // 먼저 시작한 것, 더 긴 것부터 위쪽 줄을 차지합니다
  const list = [...seen.values()].sort((a, b) =>
    a.sd.localeCompare(b.sd) || b.ed.localeCompare(a.ed) || a.created - b.created);

  const lanes = [];                       // lanes[i] = [{from,to}, ...]
  const laneOf = new Map();
  for (const e of list) {
    const from = e.sd < ds0 ? ds0 : e.sd;
    const to   = e.ed > ds6 ? ds6 : e.ed;
    let ln = 0;
    while (lanes[ln] && lanes[ln].some(s => !(to < s.from || from > s.to))) ln++;
    (lanes[ln] = lanes[ln] || []).push({ from, to });
    laneOf.set(e.id, ln);
  }

  const laneCount  = lanes.length;
  const shownLanes = Math.min(laneCount, MONTH_ROWS);

  return {
    shownLanes,
    /** 그 날짜의 ln 번째 줄에 오는 일정 (없으면 null) */
    at(ds, ln) {
      for (const e of seen.values()) {
        if (laneOf.get(e.id) === ln && e.sd <= ds && ds <= e.ed) return e;
      }
      return null;
    },
    /** 줄이 모자라 못 그린 여러 날 일정 수 */
    hiddenAt(ds) {
      let n = 0;
      for (const e of seen.values()) {
        if (laneOf.get(e.id) >= shownLanes && e.sd <= ds && ds <= e.ed) n++;
      }
      return n;
    }
  };
}

/* 달력(월간·일기의 작은 달력)이 시작하는 요일.
   위클리와 인쇄물은 종이 양식이 월~일이라 CFG.WEEK_START 를 그대로 씁니다. */
const CAL_START = CFG.MONTH_WEEK_START === undefined ? 0 : CFG.MONTH_WEEK_START;
/** 요일 머리글 순서 (일요일 시작이면 일~토) */
const dowOrder = start => (start === 1 ? [1,2,3,4,5,6,0] : [0,1,2,3,4,5,6]);

/** 그 달을 그리는 데 필요한 주 수 (5주 또는 6주) */
function weekRowsOf(a) {
  const first = new Date(a.getFullYear(), a.getMonth(), 1);
  const gridStart = startOfWeek(first, CAL_START);
  const daysInMonth = new Date(a.getFullYear(), a.getMonth() + 1, 0).getDate();
  const lead = Math.round((first - gridStart) / 86400000);
  return Math.ceil((lead + daysInMonth) / 7);
}

/** 한 달치 칸의 HTML 을 만듭니다. 화면에 붙이지는 않습니다.
    좌우로 밀 때 옆 달을 미리 그려두는 데도 같은 함수를 씁니다. */
function monthCellsHTML(a) {
  const first = new Date(a.getFullYear(), a.getMonth(), 1);
  const gridStart = startOfWeek(first, CAL_START);
  const today = new Date();
  const cells = weekRowsOf(a) * 7;

  let html = '';
  for (let w = 0; w * 7 < cells; w++) {
    const days = [];
    for (let i = 0; i < 7; i++) days.push(addDays(gridStart, w * 7 + i));
    const lay = layoutWeek(days);            // 여러 날 일정에 줄(lane)을 배정

    // "+N" 표시도 한 줄을 차지하므로, 넘치는 날이 있으면 한 줄을 미리 비워 둡니다.
    // 막대 높이가 어긋나지 않도록 이 판단은 날짜별이 아니라 주 단위로 합니다.
    // 여러 날 막대가 차지하는 줄 수는 주 전체가 같아야 막대가 어긋나지 않습니다.
    // 반면 "+N" 자리는 실제로 넘치는 날에만 빼서, 여유가 있는 날은 전부 보여줍니다.
    const laneShow = Math.min(lay.shownLanes, MONTH_ROWS);

    days.forEach((d, i) => {
      const ds = ymd(d);
      const kind = dayKind(d);
      const label = holidayOf(d) || termOf(d) || '';
      const weekly = eventsFor(ds, 'wonly');   // 양쪽 일정은 이미 알약으로 보입니다

      // ① 여러 날 막대 — 주 안에서 같은 줄에 오도록 빈 자리는 자리표로 채웁니다
      let rows = '';
      for (let ln = 0; ln < laneShow; ln++) {
        const e = lay.at(ds, ln);
        if (!e) { rows += '<span class="evspacer"></span>'; continue; }
        const contL = e.sd < ds, contR = e.ed > ds;
        const cls = ['pill', 'bar'];
        if (contL) cls.push('cl');
        if (contR) cls.push('cr');
        if (contL && i > 0) cls.push('bl');    // 왼쪽 칸과 붙이기
        if (contR && i < 6) cls.push('br');    // 오른쪽 칸과 붙이기
        // 제목은 시작한 칸에서 한 번만. 주가 넘어가면 그 줄 첫 칸에 다시 보여줍니다.
        const showText = (e.sd === ds) || (i === 0);
        if (e.color) cls.push('c-' + e.color);
        rows += `<span class="${cls.join(' ')}" data-id="${e.id}"
                       title="${esc(e.text)}">${showText ? exDot(e) + esc(e.text) : ''}</span>`;
      }

      // ② 하루짜리 일정 — 남는 줄을 최대한 씁니다
      const singles = eventsFor(ds, 'm1');
      const room = Math.max(0, MONTH_ROWS - laneShow);           // 이 칸에서 쓸 수 있는 줄
      const extra = lay.hiddenAt(ds) + Math.max(0, lay.shownLanes - laneShow);  // 못 그린 막대

      let shown, hidden;
      if (extra === 0 && singles.length <= room) {
        shown = singles; hidden = 0;                             // 다 들어가면 "+N" 없이 전부
      } else {
        const k = Math.max(0, room - 1);                         // 한 줄은 "+N" 몫
        shown = singles.slice(0, k);
        hidden = (singles.length - k) + extra;
      }
      shown.forEach(e => {
        rows += `<span class="pill ${e.allDay ? '' : 'timed'}${colorCls(e)}" data-id="${e.id}"
                       ${e.time ? `data-t="${e.time}"` : ''}>${exDot(e)}${esc(e.text)}</span>`;
      });
      const wbtn = weekly.length
        ? `<button class="wbtn" data-date="${ds}" title="위클리에 적은 일정 ${weekly.length}건">W${
            weekly.length > 1 ? `<sup>${weekly.length}</sup>` : ''}</button>`
        : '';

      html += `<div class="mcell ${kind} ${d.getMonth() !== a.getMonth() ? 'other' : ''}
                          ${sameDay(d, today) ? 'is-today' : ''}" data-date="${ds}">
          <div class="dhead"><span class="dn">${d.getDate()}</span>${wbtn}</div>
          <div class="dt">${esc(label)}</div>
          <div class="evs">${rows}${hidden > 0
              ? `<button class="more" data-date="${ds}" title="이 날 일정 모두 보기">+${hidden}</button>`
              : ''}</div>
        </div>`;
    });
  }
  return html;
}

function renderMonth(pass = 0) {
  const a = state.anchor;
  $('#title').textContent = MONTH_TITLE(a);
  $('#subtitle').textContent = '';

  const dowHead = $('#month-dow');
  if (!dowHead.childElementCount) {
    dowHead.innerHTML = dowOrder(CAL_START).map(i =>
      `<div class="${i===0?'sun':i===6?'sat':''}">${DOW_KR[i]}</div>`).join('');
  }

  const weekRows = weekRowsOf(a);
  MONTH_ROWS = fitMonthRows(weekRows);
  $('#month-grid').style.setProperty('--rows', weekRows);
  $('#month-grid').innerHTML = monthCellsHTML(a);

  // 그린 뒤 실제 높이로 다시 확인합니다. 처음 계산이 어긋났으면(화면 회전·주소창
  // 접힘 등) 한 번만 다시 그려 맞춥니다. 이벤트가 안 와도 스스로 바로잡힙니다.
  if (pass === 0) {
    const again = fitMonthRows(weekRows);
    if (again !== MONTH_ROWS) { MONTH_ROWS = again; return renderMonth(1); }
  }
  scheduleMonthSides();
}

/** 좌우 패널은 이번 달을 먼저 보여준 뒤에 그립니다 (달 넘김이 느려지지 않게). */
let sidesKey = '', sidesTimer = 0;
function scheduleMonthSides() {
  clearTimeout(sidesTimer);
  sidesTimer = setTimeout(renderMonthSides, 40);
}

/** 좌우에 대기시켜 둘 지난달·다음달 패널.
    미는 순간 바로 보여야 하므로 미리 그려 둡니다. */
function renderMonthSides() {
  clearTimeout(sidesTimer);
  const a = state.anchor;
  sidesKey = monthKey(a);
  const save = MONTH_ROWS;
  for (const [sel, delta] of [['#month-prev', -1], ['#month-next', 1]]) {
    const el = $(sel);
    const d = new Date(a.getFullYear(), a.getMonth() + delta, 1);
    const wr = weekRowsOf(d);
    MONTH_ROWS = fitMonthRows(wr, el);
    el.style.setProperty('--rows', wr);
    el.innerHTML = monthCellsHTML(d);
  }
  MONTH_ROWS = save;
}

/** 옆 달 일정을 미리 받아 둡니다. 밀었을 때 빈 칸이 보이지 않게. */
let sidesFetched = '';
function prefetchMonthSides() {
  const a = state.anchor, key = monthKey(a);
  if (sidesFetched === key) return;
  sidesFetched = key;
  (async () => {
    try {
      await loadMonth(new Date(a.getFullYear(), a.getMonth() - 1, 1));
      await loadMonth(new Date(a.getFullYear(), a.getMonth() + 1, 1));
      if (state.view === 'month' && monthKey(state.anchor) === key) renderMonthSides();
    } catch (_) { sidesFetched = ''; }
  })();
}

/* ============================================================
   6. 위클리 (인쇄본과 같은 구성)
   ============================================================ */
const LINES = 7;

/* 폰에서의 위클리 보기 방식 : 'stack' 요일 카드 세로 스택 / 'day' 하루씩 넘겨보기 */
let weekMode   = localStorage.getItem('planner.weekmode') || 'stack';
let weekDayIdx = null;          // 'day' 방식에서 고른 요일 (0~6)
let weekScrollToday = false;    // 이번 주를 열 때 오늘로 스크롤할지

const isPhone = () => window.matchMedia('(max-width: 600px)').matches;

function renderWeek() {
  const mon = startOfWeek(state.anchor, CFG.WEEK_START);
  const sun = addDays(mon, 6);
  $('#title').textContent =
    `${mon.getMonth() + 1}.${pad2(mon.getDate())} – ${sun.getMonth() + 1}.${pad2(sun.getDate())}`;
  $('#subtitle').textContent = mon.getFullYear() + '년';

  const today = new Date();
  const phone = isPhone();

  // 'day' 방식에서 볼 요일 정하기 — 이번 주면 오늘, 아니면 첫날
  if (weekDayIdx === null || weekDayIdx < 0 || weekDayIdx > 6) {
    const t = Math.round((startOfWeek(today, CFG.WEEK_START) - mon) / 86400000);
    weekDayIdx = (t === 0) ? today.getDay() === 0 && CFG.WEEK_START === 1 ? 6
                           : (today.getDay() - CFG.WEEK_START + 7) % 7 : 0;
  }

  $('#view-week').className = 'view' + (phone ? ' m-' + weekMode : '');
  $$('#week-mode button').forEach(b => b.classList.toggle('on', b.dataset.m === weekMode));

  // 날짜 칩 ('day' 방식에서만 보입니다)
  $('#week-chips').innerHTML = Array.from({ length: 7 }, (_, i) => {
    const d = addDays(mon, i), ds = ymd(d);
    const n = eventsFor(ds, 'w').length;
    return `<button class="chip-d ${dayKind(d)} ${i === weekDayIdx ? 'on' : ''}" data-i="${i}">
        <span class="cd">${DOW_KR[d.getDay()]}</span><span class="cn">${d.getDate()}</span>
        <span class="cdot" ${n ? '' : 'hidden'}></span></button>`;
  }).join('');

  let html = '';
  for (let i = 0; i < 7; i++) {
    const d = addDays(mon, i);
    const ds = ymd(d);
    const label = holidayOf(d) || termOf(d) || '';
    const evs = eventsFor(ds, 'w');      // 월간에서 넣은 일정은 위클리에 나오지 않습니다

    // 줄은 항상 7개를 만들어 둡니다 (인쇄본과 같은 구성).
    // 세로로 쌓아 볼 때만 남는 빈 줄에 xline 을 붙여 화면에서 감춥니다.
    const keep = Math.max(3, evs.length + 2);
    let lines = '';
    for (let k = 0; k < Math.max(LINES, evs.length); k++) {
      const e = evs[k];
      lines += e
        ? `<button class="wline${colorCls(e)}${e.pin ? ' pinned' : ''}" data-id="${e.id}" data-date="${ds}">
             ${e.pin
               // 고정된 일정은 자리가 정해져 있으니 끌기 손잡이 대신 고정 표시만 둡니다
               ? '<span class="wpin" title="맨 위 고정">📌</span>'
               : '<span class="grip" aria-hidden="true"></span>'}
             ${WCATS.length > 1 ? `<span class="wdot ${catCls(catIndexOf(e.cal))}"
                    title="${esc(e.cat || '분류 없음 — ⋯ 메뉴에서 모으기')}"></span>` : ''}
             ${e.time ? `<span class="wt">${e.time}</span>` : ''}
             <span class="wx">${esc(e.text)}</span></button>`
        : `<button class="wline empty${k >= keep ? ' xline' : ''}" data-date="${ds}"></button>`;
    }

    html += `<div class="wcol ${dayKind(d)} ${sameDay(d, today) ? 'is-today' : ''}
                        ${i === weekDayIdx ? 'is-sel' : ''}" data-date="${ds}" data-i="${i}">
        <div class="wh">
          <div class="wdow">${DOW_KR[d.getDay()]}</div>
          <div class="wrow"><span class="wnum">${d.getDate()}</span>
            <span class="wtag">${esc(label)}</span></div>
        </div>
        ${lines}
      </div>`;
  }
  $('#week-grid').innerHTML = html;
  renderHw(mon);                        // 아래쪽 '이번 주 아이 할 일'
  renderMeal(mon);                      // 그 아래 '이번 주 식단'

  // 분류가 둘 이상이면 무슨 색이 무슨 분류인지 알려줍니다
  if (WCATS.length > 1) {
    // 이번 주에 아직 분류되지 않은 일정이 있으면 범례에도 알려줍니다
    let hasNone = false;
    for (let i = 0; i < 7; i++) {
      if (eventsFor(ymd(addDays(mon, i)), 'w').some(e => catIndexOf(e.cal) < 0)) { hasNone = true; break; }
    }
    $('#cat-legend').innerHTML =
      WCATS.map((c, i) => `<span class="catchip"><i class="wdot ${catCls(i)}"></i>${esc(c.name)}</span>`).join('')
      + (hasNone ? '<span class="catchip"><i class="wdot cnone"></i>미분류</span>' : '');
    $('#cat-legend').hidden = false;
  } else {
    $('#cat-legend').innerHTML = '';
    $('#cat-legend').hidden = true;
  }

  // 세로 스택에서는 오늘 칸이 바로 보이도록 한 번 스크롤합니다
  if (weekScrollToday && phone && weekMode === 'stack') {
    weekScrollToday = false;
    const el = $('#week-grid .wcol.is-today');
    if (el) requestAnimationFrame(() => el.scrollIntoView({ block: 'start' }));
  }
}

/* ============================================================
   7. 오늘
   ============================================================ */
/* 할 일 화면. 일정은 월간·위클리·아이일정에서 보므로 여기서는 할 일만 다룹니다. */
function renderToday() {
  const d = new Date();
  $('#title').textContent = '할 일';
  $('#subtitle').textContent =
    `${d.getMonth() + 1}월 ${d.getDate()}일 (${DOW_KR[d.getDay()]})`;

  const sorted = [...store.todo].sort((a, b) => a.done - b.done);
  $('#todo-list').innerHTML = sorted.length
    ? sorted.map(t => taskRow('todo', t)).join('')
    : '<div class="empty-note">할 일이 없습니다.</div>';
}

function taskRow(which, t) {
  return `<div class="task ${t.done ? 'done' : ''}" data-list="${which}" data-id="${t.id}">
      <button class="box" data-act="toggle">✓</button>
      <button class="lbl" data-act="edit">${esc(t.title)}</button>
      <button class="del" data-act="del" aria-label="삭제">×</button>
    </div>`;
}

/* ============================================================
   8. 쇼핑
   ============================================================ */
function renderShop() {
  $('#title').textContent = '쇼핑 리스트';
  $('#subtitle').textContent = '';

  const sel = $('#shop-cat');
  if (!sel.childElementCount) {
    sel.innerHTML = CFG.SHOP_CATEGORIES.map(c => `<option>${esc(c)}</option>`).join('');
  }

  const cats = [...CFG.SHOP_CATEGORIES];
  const groups = new Map(cats.map(c => [c, []]));
  for (const t of store.shop) {
    const c = groups.has(t.notes) ? t.notes : cats[cats.length - 1];
    groups.get(c).push(t);
  }

  let html = '';
  for (const [cat, items] of groups) {
    if (!items.length) continue;
    items.sort((a, b) => a.done - b.done);
    html += `<div><div class="shop-cat-h">${esc(cat)} · ${items.filter(i => !i.done).length}</div>
        <div class="task-list">${items.map(t => taskRow('shop', t)).join('')}</div></div>`;
  }
  $('#shop-list').innerHTML = html || '<div class="empty-note">담아둔 항목이 없습니다.</div>';
}

/* ============================================================
   9. 일정 편집 시트
   ============================================================ */
let editing  = null;   // { id, date } | null
let sheetSrc = 'm';   // 새로 만들 때 기록할 출처 : 'm' 월간 / 'w' 위클리

function openSheet(dateStr, id, src) {
  sheetSrc = src || (state.view === 'week' ? 'w' : 'm');
  const evs = eventsOn(dateStr);
  const ev = id ? evs.find(e => e.id === id) : null;
  editing = ev ? { id: ev.id, date: dateStr } : null;

  $('#ev-title').textContent = ev ? '일정 수정' : '새 일정';
  $('#ev-text').value  = ev ? ev.text : '';
  // 여러 날 일정은 어느 칸을 눌렀든 시작일과 종료일을 함께 보여줍니다
  $('#ev-date').value    = ev ? ev.sd : dateStr;
  $('#ev-enddate').value = ev ? ev.ed : dateStr;
  editNote = ev ? (ev.note || '') : '';
  /* 분류 — 위클리에서 열었거나, 이미 분류 캘린더에 들어 있는 일정이면 보여줍니다.
     월간에서 연 '양쪽 표시' 일정도 여기서 분류를 확인하고 바꿀 수 있어야 합니다. */
  const isW = (sheetSrc === 'w');
  const showCat = isW || !!(ev && isWeeklyCal(ev.cal));
  $('#ev-cat-wrap').hidden = !showCat;
  if (showCat) {
    // 아직 분류되지 않은 일정(기본 캘린더에 남아 있는 옛날 것)은
    // 있는 그대로 '(분류 없음)' 으로 보여줍니다.
    // 예전에는 기본 분류를 대신 골라 보여줘서, 점 색깔과 어긋나 보였습니다.
    const known = !!(ev && WCATS.some(c => c.id === ev.cal));
    const opts = WCATS.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
    $('#ev-cat').innerHTML =
      (ev && !known ? '<option value="__none__">(분류 없음)</option>' : '')
      + opts + '<option value="__new__">+ 새 분류 만들기…</option>';
    $('#ev-cat').value = known ? ev.cal : (ev ? '__none__' : defaultWCal());
    /* 반복 일정도 분류를 바꿀 수 있습니다.
       다만 구글은 회차 하나만 옮기는 것을 막으므로 반복 전체가 함께 옮겨집니다. */
    $('#ev-cat').disabled = false;
    const catNote = $('#ev-cat-note');
    catNote.hidden = !(ev && ev.seriesId);
    catNote.textContent = '분류를 바꾸면 반복 전체가 함께 옮겨집니다.';
  }

  /* 음력 — 새 일정에서만 정할 수 있고, 이미 만든 것은 무엇이었는지 보여만 줍니다 */
  const luTag = ev ? parseLunarTag(ev.lunar) : null;
  $('#ev-lunar').checked  = !!luTag;
  $('#ev-lunar').disabled = !!ev;
  $('#ev-lunar-wrap').hidden = !!(ev && !luTag);
  fillLunarSelects();
  if (luTag) {
    $('#lu-m').value = luTag.m;
    $('#lu-d').value = luTag.d;
    $('#lu-leap').value = luTag.leap ? '1' : '';
  } else {
    const base = parseYmd(ev ? ev.sd : dateStr);
    const l = solarToLunar(base);
    if (l) { $('#lu-m').value = l.m; $('#lu-d').value = l.d; $('#lu-leap').value = l.leap ? '1' : ''; }
  }
  $('#lu-yearly').checked  = luTag ? !!(ev && ev.seriesId) : true;
  $('#lu-yearly').disabled = !!ev;
  $$('#lunar-box select').forEach(x => { x.disabled = !!ev; });

  /* 양쪽에 함께 표시 — 월간에서 열면 "위클리에도", 위클리에서 열면 "월간에도" */
  const bothNow = !!(ev && ev.src === 'b');
  $('#ev-both').checked = bothNow;
  $('#ev-both-lbl').textContent = isW ? '월간에도 함께 표시' : '위클리에도 함께 표시';
  $('#ev-both-wrap').hidden = false;

  // 고정은 위클리에 보이는 일정에만 (양쪽 일정도 위클리에 나오므로 함께)
  $('#ev-pin-wrap').hidden = !(isW || bothNow);
  const pin0 = ev ? (ev.seriesId && seriesPin.has(ev.seriesId) ? seriesPin.get(ev.seriesId) : !!ev.pin) : false;
  $('#ev-pin').checked = pin0;
  editPin0 = pin0;
  /* 반복 '회차' 에는 맨 위 고정 표시가 실려오지 않습니다.
     아직 원본을 읽지 않았다면 지금 읽어와 체크 상태를 바로잡습니다.
     이게 없으면 고정된 일정인데도 꺼진 채로 보이고,
     그대로 저장하면 고정이 풀린 것으로 처리될 수 있습니다. */
  if (ev && ev.seriesId && !seriesPin.has(ev.seriesId)) loadSeriesPin(ev);

  setColorPick(ev ? ev.color : '');
  $('#ev-allday').checked = ev ? ev.allDay : true;
  $('#ev-time').value  = ev && ev.time ? ev.time : '09:00';
  syncDateFields();

  // 반복 : 새 일정과 반복이 아닌 일정은 설정 가능,
  //        반복 중 하나면 규칙을 고칠 수 없으므로 '무슨 규칙인지' 를 보여줍니다.
  const inSeries = !!(ev && ev.seriesId);
  $('#ev-repend').value = 'none';
  $('#ev-repcount').value = 10;
  $('#ev-repuntil').value = '';
  $('#ev-rep').disabled = inSeries;
  $('#rep-note').hidden = !inSeries;

  $('#ev-until-wrap').hidden = !inSeries;
  $('#ev-seriesuntil').value = '';
  seriesUntil0 = '';

  if (inSeries) {
    // 회차 정보에는 반복 규칙이 들어있지 않아, 원본을 읽어와 사람이 읽는 문장으로 보여줍니다
    $('#ev-rep').innerHTML = '<option>반복 규칙 확인 중…</option>';
    $('#rep-note').textContent =
      '반복 종료일을 비워두면 계속 반복합니다. 종료일은 반복 전체에 적용됩니다. ' +
      '반복 규칙과 분류는 여기서 바꿀 수 없습니다.';
    showSeriesRule(ev);
  } else {
    $('#ev-rep').innerHTML = REP_OPTIONS;
    $('#ev-rep').value = '';
  }
  syncRepFields();

  syncLunarBox();          // 다른 칸을 다 정한 뒤에 음력 칸을 맞춥니다

  $('#ev-del-wrap').hidden = !ev;
  $('#ev-delete').textContent = inSeries ? '이 날짜만 삭제' : '이 일정 삭제';
  $('#ev-delete-after').hidden = !inSeries;
  $('#ev-delete-all').hidden   = !inSeries;

  /* 공유받기만 한 캘린더의 일정은 여기서 고칠 수 없습니다 */
  const ro = !!(ev && isReadOnly(ev.cal));
  $('#sheet .sheet-card').classList.toggle('ro', ro);
  $('#ev-save').hidden = ro;
  $('#ev-ro').hidden = !ro;
  if (ro) {
    $('#ev-del-wrap').hidden = true;
    $('#ev-ro').textContent =
      ((calInfo(ev.cal) || {}).name || '공유받은') + ' 캘린더의 일정입니다. ' +
      '여기서는 볼 수만 있고, 고치려면 구글 캘린더에서 해주세요.';
  }

  $('#sheet').hidden = false;
  if (!ro) setTimeout(() => $('#ev-text').focus(), 60);
}
function closeSheet() { $('#sheet').hidden = true; editing = null; }

/** 반복 일정을 저장할 때 "어디까지 적용할지" 묻습니다.
    'one' | 'after' | 'all' 을 돌려주고, 취소하면 null 을 돌려줍니다. */
function askScope() {
  return new Promise(resolve => {
    const box = $('#scopeask');
    box.hidden = false;
    const done = v => { box.hidden = true; box.onclick = null; resolve(v); };
    box.onclick = e => {
      const b = e.target.closest('[data-scope]');
      if (b) return done(b.dataset.scope || null);
      if (e.target.id === 'scopeask') done(null);      // 바깥을 누르면 취소
    };
  });
}

/** 음력 월·일 고르는 칸을 처음 한 번 만들어 둡니다 */
function fillLunarSelects() {
  if ($('#lu-m').childElementCount) return;
  $('#lu-m').innerHTML = Array.from({ length: 12 }, (_, i) =>
    `<option value="${i + 1}">${i + 1}월</option>`).join('');
  $('#lu-d').innerHTML = Array.from({ length: 30 }, (_, i) =>
    `<option value="${i + 1}">${i + 1}일</option>`).join('');
}

/** 음력을 켜고 끌 때 화면을 맞춥니다 */
function syncLunarBox() {
  const on = $('#ev-lunar').checked;
  $('#lunar-box').hidden = !on;
  if (!on) { syncDateFields(); syncRepFields(); return; }
  // 음력일 때는 양력 날짜·하루종일·반복 칸을 감춥니다 (음력 쪽에서 정하므로)
  $('#ev-date').closest('.fld').hidden = true;
  $('#ev-end-wrap').hidden  = true;
  $('#ev-time-wrap').hidden = true;
  $('#ev-allday').closest('.chk').hidden = true;
  $('#ev-rep').closest('.fld').hidden = true;
  $('#ev-enddate').value = $('#ev-date').value;   // 남아 있던 종료일이 끼어들지 않도록
  $('#rep-days').hidden = true;
  $('#rep-end').hidden = true;
  $('#ev-until-wrap').hidden = true;
  $('#rep-note').hidden = true;
  showLunarPreview();
}

/** 고른 음력 날짜가 양력으로 언제인지 보여줍니다 */
function showLunarPreview() {
  const m = Number($('#lu-m').value), d = Number($('#lu-d').value);
  const leap = $('#lu-leap').value === '1';
  const y0 = new Date().getFullYear();
  const list = lunarDates(m, d, leap, y0);
  const note = $('#lu-note');
  if (!list.length) { note.textContent = '그 음력 날짜를 찾지 못했습니다.'; note.hidden = false; return; }
  const f = list[0], g = list[1];
  note.innerHTML = `올해는 <b>${f.getFullYear()}년 ${f.getMonth() + 1}월 ${f.getDate()}일 ` +
    `(${DOW_KR[f.getDay()]})</b>` +
    ($('#lu-yearly').checked && g
      ? ` · 다음 해 ${g.getMonth() + 1}월 ${g.getDate()}일` +
        ` · ${list.length}년치를 만들어 둡니다`
      : '');
  note.hidden = false;

  /* 윤달은 몇 해에 한 번만 오고, 음력 30일은 없는 해가 있습니다.
     그런 해에는 어떻게 잡는지 알려 줍니다. */
  if (leap) {
    const has = [];
    for (let y = y0; y < y0 + LUNAR_YEARS && y <= LUNAR_Y1; y++) if (leapMonthOf(y) === m) has.push(y);
    note.innerHTML += has.length
      ? `<br>윤${m}월이 오는 해는 ${has.slice(0, 4).join(' · ')}${has.length > 4 ? ' …' : ''} 뿐이라,` +
        ' 나머지 해는 평달 날짜로 잡습니다.'
      : '<br>앞으로 이 달의 윤달이 오지 않아, 평달 날짜로 잡습니다.';
  } else if (d === 30) {
    let miss = 0;
    for (let y = y0; y < y0 + LUNAR_YEARS && y <= LUNAR_Y1; y++) if (!lunarToSolar(y, m, 30, false)) miss++;
    if (miss) note.innerHTML +=
      `<br>${m}월이 29일까지인 해가 ${miss}번 있어, 그 해에는 29일로 잡습니다.`;
  }
}

/** 고른 반복 종류에 따라 요일 선택·종료 조건 칸을 보여주거나 숨깁니다. */
function syncRepFields() {
  // 반복 규칙을 못 고치는 일정(반복 중 한 회차)에서는 요일·종료조건 칸을 숨깁니다
  const locked = $('#ev-rep').disabled;
  const rep = locked ? '' : $('#ev-rep').value;
  $('#rep-days').hidden = locked || (rep !== 'WEEKLY');
  $('#rep-end').hidden  = locked || !rep;
  const mode = $('#ev-repend').value;
  $('#rep-count-wrap').hidden = (mode !== 'count');
  $('#rep-until-wrap').hidden = (mode !== 'until');
}

/* 반복 선택지 원본 — 반복 일정을 열면 잠시 규칙 문장으로 바꿔 끼우므로 보관해 둡니다 */
let REP_OPTIONS = '';
let seriesUntil0 = '';      // 편집창을 열 때의 반복 종료일 (바뀌었는지 비교용)
let editNote = '';          // 편집창에 메모 칸은 없지만, 구글에 적힌 메모는 지우지 않고 그대로 둡니다
let editPin0 = false;       // 편집창을 열 때의 고정 상태 (바뀌었는지 비교용)

/** 반복 규칙에서 종료일(UNTIL)을 'YYYY-MM-DD' 로 꺼냅니다. 없으면 빈 문자열. */
function untilOfRule(recurrence) {
  const rule = (recurrence || []).find(x => x.startsWith('RRULE'));
  const m = rule && rule.match(/UNTIL=(\d{4})(\d{2})(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

/** 반복을 언제까지 할지 다시 정합니다. 빈 값이면 '계속 반복'. */
async function setSeriesUntil(seriesId, cal, untilDate) {
  const master = await api(`${calBase(cal || CAL_M)}/${encodeURIComponent(seriesId)}`);
  const allDay = !!master.start?.date;

  const recurrence = (master.recurrence || []).map(line => {
    if (!line.startsWith('RRULE')) return line;
    let r = line.replace(/;?(UNTIL|COUNT)=[^;]*/g, '');
    if (untilDate) {
      let until;
      if (allDay) {
        until = untilDate.replace(/-/g, '');                 // 종일 일정은 날짜 형식
      } else {
        const d = parseYmd(untilDate); d.setHours(23, 59, 59, 0);
        until = d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
      }
      r += ';UNTIL=' + until;
    }
    return r;
  });

  await api(`${calBase(cal || CAL_M)}/${encodeURIComponent(seriesId)}`,
            { method: 'PATCH', body: JSON.stringify({ recurrence }) });
  store.loadedMonths.clear();
}

/** 반복 일정의 원본을 읽어와 '매주 목요일 · 10회' 같은 문장으로 보여줍니다. */
async function showSeriesRule(ev) {
  const mine = ev.id;
  const lu = parseLunarTag(ev.lunar);
  if (lu) {                                   // 음력 일정은 RRULE 이 아니라 날짜 목록입니다
    $('#ev-rep').innerHTML =
      `<option>매년 음력 ${lu.leap ? '윤' : ''}${lu.m}월 ${lu.d}일</option>`;
    $('#ev-seriesuntil').value = '';
    seriesUntil0 = '';
    return;
  }
  let text = '반복 일정', until = '';
  try {
    const master = await api(`${calBase(ev.cal || CAL_M)}/${encodeURIComponent(ev.seriesId)}`);
    text  = recurrenceText(master.recurrence || []);
    until = untilOfRule(master.recurrence);
  } catch (e) { /* 못 읽으면 기본 문구 */ }
  // 그 사이 창을 닫았거나 다른 일정을 열었으면 건드리지 않습니다
  if (editing && editing.id === mine && !$('#sheet').hidden) {
    $('#ev-rep').innerHTML = `<option>${esc(text)}</option>`;
    $('#ev-seriesuntil').value = until;
    seriesUntil0 = until;
  }
}

/** '하루 종일' 여부에 따라 종료일 / 시간 칸을 바꿔 보여줍니다. */
function syncDateFields() {
  const allDay = $('#ev-allday').checked;
  $('#ev-date').closest('.fld').hidden = false;
  $('#ev-allday').closest('.chk').hidden = false;
  $('#ev-rep').closest('.fld').hidden = false;
  // 종료일은 시간이 정해진 일정에도 필요합니다 (23일 오후 2시 ~ 24일 처럼)
  $('#ev-end-wrap').hidden  = false;
  $('#ev-time-wrap').hidden = allDay;
  $('#ev-date-lbl').textContent = '시작일';
  // 종료일이 시작일보다 앞서면 시작일에 맞춥니다
  if ($('#ev-enddate').value < $('#ev-date').value) {
    $('#ev-enddate').value = $('#ev-date').value;
  }
}

/** 색상 고르는 칸을 만듭니다. 미리보기 글자로 대비를 바로 확인할 수 있게 합니다. */
function buildColorPick() {
  let h = '<button type="button" class="sw on" data-c="" title="기본">가</button>';
  for (const [key, v] of Object.entries(EV_COLORS)) {
    h += `<button type="button" class="sw c-${key}" data-c="${key}" title="${v.name}">가</button>`;
  }
  $('#ev-color').innerHTML = h;
}

function setColorPick(key) {
  $$('#ev-color .sw').forEach(b => b.classList.toggle('on', b.dataset.c === (key || '')));
}

/** 매주 반복용 요일 버튼을 만듭니다. */
function buildDayPicker() {
  const order = CFG.WEEK_START === 1 ? [1,2,3,4,5,6,0] : [0,1,2,3,4,5,6];
  $('#rep-days').innerHTML = order.map(i =>
    `<button type="button" class="dowbtn ${i===0?'sun':i===6?'sat':''}" data-d="${RR_DAYS[i]}">${DOW_KR[i]}</button>`
  ).join('');
}

async function saveSheet() {
  const f = {
    text: $('#ev-text').value.trim(),
    date: $('#ev-date').value,
    time: $('#ev-time').value,
    allDay: $('#ev-allday').checked,
    note: editNote,                      // 메모는 손대지 않고 있던 값을 그대로 보냅니다
    src: sheetSrc,
    spanDays: 1,
    color: $('#ev-color .sw.on')?.dataset.c || '',
    both: $('#ev-both').checked,
    pin: (sheetSrc === 'w' || $('#ev-both').checked) && $('#ev-pin').checked,
    // 분류 칸이 보이는 상태면 거기서 고른 값을 씁니다 (월간에서 연 분류 일정 포함)
    cal: (!$('#ev-cat-wrap').hidden && $('#ev-cat').value !== '__none__')
         ? $('#ev-cat').value : null,
    rep:        $('#ev-rep').value,
    repDays:    $$('#rep-days .dowbtn.on').map(b => b.dataset.d),
    repEnd:     $('#ev-repend').value,
    repCount:   Number($('#ev-repcount').value) || 0,
    repUntil:   $('#ev-repuntil').value,
    repEditable: !$('#ev-rep').disabled,     // 반복 중 하나면 규칙을 건드리지 않습니다
    lunar:    $('#ev-lunar').checked && !$('#ev-lunar').disabled,
    luM:      Number($('#lu-m').value),
    luD:      Number($('#lu-d').value),
    luLeap:   $('#lu-leap').value === '1',
    luYearly: $('#lu-yearly').checked
  };
  // 시작일~종료일 사이 날 수를 기간으로 씁니다 (시간이 정해진 일정도 마찬가지)
  {
    const endStr = $('#ev-enddate').value || f.date;
    const n = Math.round((parseYmd(endStr) - parseYmd(f.date)) / 86400000) + 1;
    f.spanDays = Math.max(1, n || 1);
  }
  /* 음력이면 첫 번째로 오는 양력 날짜 하루짜리로 잡습니다.
     이 계산은 반드시 위의 기간 계산 뒤에 와야 합니다 —
     앞에 두었더니, 편집창에 남아 있던 예전 종료일과 새 시작일 사이가
     기간으로 잡혀 여러 날에 걸친 일정이 되어 버렸습니다. */
  if (f.lunar) {
    f.lunarDates = lunarDates(f.luM, f.luD, f.luLeap, new Date().getFullYear());
    if (!f.lunarDates.length) { toast('그 음력 날짜를 찾지 못했습니다'); return; }
    f.date = ymd(f.lunarDates[0]);
    f.allDay = true;
    f.spanDays = 1;
    f.rep = '';
  }
  if (f.rep === 'WEEKLY' && !f.repDays.length) {
    f.repDays = [RR_DAYS[parseYmd(f.date).getDay()]];   // 요일을 안 고르면 그 날 요일로
  }
  if (!f.text) { toast('내용을 입력해 주세요'); return; }
  if (!f.date) { toast('날짜를 선택해 주세요'); return; }

  // closeSheet() 가 editing 을 비우므로, 닫기 전에 먼저 붙잡아 둡니다.
  const target  = editing;
  const wasDate = target ? target.date : null;
  const ev      = target ? eventsOn(wasDate).find(x => x.id === target.id) : null;
  const inSeries = !!(ev && ev.seriesId);

  // 반복 일정이면 어디까지 적용할지 먼저 묻습니다
  let scope = 'one';
  if (inSeries) {
    scope = await askScope();
    if (!scope) return;                 // 취소하면 편집창을 그대로 둡니다
  }
  closeSheet();

  /* 반복 일정의 분류 변경은 회차 단위로 못 하고 원본째 옮겨집니다.
     아직 분류되지 않은 일정은 기본 캘린더에 들어 있으므로 거기서 옮깁니다. */
  const srcCal = ev ? (ev.cal || CAL_M) : null;
  const movedSeries = !!(inSeries && f.cal && f.cal !== srcCal
                         && f.cal !== '__none__' && f.cal !== '__new__');

  await guard(async () => {
    /* 분류를 바꿨으면 반복 원본을 먼저 옮깁니다.
       뒤따르는 수정들이 모두 새 캘린더를 보도록 ev.cal 도 함께 바꿔 둡니다. */
    if (movedSeries) {
      await moveEventToCal(ev.seriesId, srcCal, f.cal);
      ev.cal = f.cal;
      store.loadedMonths.clear();
    }
    // 반복 종료일은 반복 전체에 걸리는 설정이라 범위 선택과 무관하게 먼저 적용합니다
    if (inSeries && $('#ev-seriesuntil').value !== seriesUntil0) {
      await setSeriesUntil(ev.seriesId, ev.cal, $('#ev-seriesuntil').value);
    }
    // 고정도 반복 전체에 걸리는 표시이므로 원본에 기록합니다
    if (inSeries && f.pin !== editPin0) {
      await setSeriesPin(ev.seriesId, ev.cal, f.pin);
      store.loadedMonths.clear();
    }
    if (!target) {
      await createEvent(f);
    } else if (!inSeries) {
      // 분류를 바꿨으면 먼저 그 캘린더로 옮기고 나서 내용을 고칩니다
      if (f.cal && ev.cal && f.cal !== ev.cal) await moveEventToCal(target.id, ev.cal, f.cal);
      await updateEvent(target.id, f, f.cal || ev.cal, ev);
      store.loadedMonths.clear();
    }
    else if (scope === 'one') await updateEvent(target.id, f, ev.cal, ev);
    else if (scope === 'after') await updateSeriesAfter(ev.seriesId, wasDate, f, ev);
    else                        await updateSeriesAll(ev.seriesId, f, ev.cal);

    // 날짜를 옮긴 경우 원래 있던 달도 다시 불러와야 그 화면에서 사라집니다
    if (wasDate && wasDate !== f.date) await refreshAround(parseYmd(wasDate));
    renderAll();
    const msg = { one: '이 일정만 수정했습니다',
                  after: '이 일정 이후를 모두 수정했습니다',
                  all: '반복 전체를 수정했습니다' };
    toast(!target ? '저장했습니다'
        : movedSeries ? (scope === 'all' ? '반복 전체를 옮기고 수정했습니다'
                                         : `분류는 반복 전체가 옮겨졌고, ${msg[scope]}`)
        : (inSeries ? msg[scope] : '수정했습니다'));
  }, '저장 중…');
}

/* ---------------- 날짜 팝업 : 그 날 일정 모두 보기 ----------------
   월간의 "+N" 과 위클리 표시(W 버튼)가 같은 창을 씁니다. */
let popScope = 'w';   // 'm' 월간 / 'w' 위클리

function openDayPopup(dateStr, scope) {
  popScope = scope;
  const d = parseYmd(dateStr);
  const list = eventsFor(dateStr, scope === 'm' ? 'm' : scope === 'wonly' ? 'wonly' : 'w');
  const hol = holidayOf(d), term = termOf(d);

  $('#wp-title').textContent =
    `${d.getMonth() + 1}월 ${d.getDate()}일 (${DOW_KR[d.getDay()]})`
    + (scope === 'm' ? '' : ' · 위클리')
    + (hol ? ` · ${hol}` : (term ? ` · ${term}` : ''));

  $('#wp-list').innerHTML = list.length
    ? list.map(e => `<button class="ev${colorCls(e)}" data-id="${e.id}">${
        e.excolor ? `<span class="src ex" style="background:${e.excolor}" title="${esc(e.exname)} 캘린더"></span>` : ''}
         <span class="t">${e.allDay ? (e.multi ? `${e.days}일` : '종일') : e.time}</span>
         <span class="x">${esc(e.text)}</span></button>`).join('')
    : `<div class="empty-note">${scope === 'm' ? '등록된' : '위클리에 적은'} 일정이 없습니다.</div>`;

  $('#wpop').dataset.date = dateStr;
  $('#wpop').hidden = false;
}
function closeWeeklyPopup() { $('#wpop').hidden = true; }

/** 예전에 기본 캘린더에 남아 있는 위클리 일정을 기본 분류로 모읍니다. */
/** 아직 기본 캘린더에 남아 있는 '예전 위클리 일정' 을 찾아 목록으로 돌려줍니다.
    위클리 화면에서 적었지만, 분류(별도 캘린더)가 생기기 전에 저장된 것들입니다. */
async function findLegacyWeekly() {
  await ensureCalendars();
  const out = [];
  let pageToken = null;
  do {
    const qs = new URLSearchParams({ singleEvents: 'false', maxResults: '250', showDeleted: 'false' });
    if (pageToken) qs.set('pageToken', pageToken);
    const j = await api(`${calBase(CAL_M)}?${qs}`);
    for (const it of (j.items || [])) {
      if (it.extendedProperties?.private?.plannerSrc !== 'w') continue;
      const dt = it.start?.dateTime || '';
      out.push({
        id: it.id,
        text: it.summary || '(제목 없음)',
        date: it.start?.date || dt.slice(0, 10) || '',
        time: dt ? dt.slice(11, 16) : '',
        rep:  it.recurrence ? recurrenceText(it.recurrence) : ''
      });
    }
    pageToken = j.nextPageToken || null;
  } while (pageToken);
  out.sort((a, b) => (a.date || '').localeCompare(b.date || '') || a.text.localeCompare(b.text));
  return out;
}

async function migrateWeeklyEvents(list) {
  await ensureCalendars();
  const dest = defaultWCal();
  const ids = (list || await findLegacyWeekly()).map(x => x.id);

  let done = 0;
  for (const id of ids) {
    // 구글의 move 기능을 쓰면 반복·색상까지 그대로 옮겨집니다
    await api(`${calBase(CAL_M)}/${encodeURIComponent(id)}/move?destination=${encodeURIComponent(dest)}`,
              { method: 'POST' });
    done++;
    setSync(`옮기는 중… ${done}/${ids.length}`, 'busy');
  }
  store.loadedMonths.clear();
  await loadMonth(state.anchor, true);
  return done;
}

/* ---------------- 할 일 · 쇼핑 항목 수정 ---------------- */
let editingTask = null;          // { which, id }

function openTaskSheet(which, id) {
  const t = (which === 'todo' ? store.todo : store.shop).find(x => x.id === id);
  if (!t) return;
  editingTask = { which, id };

  $('#ts-title').textContent = which === 'shop' ? '쇼핑 항목 수정' : '할 일 수정';
  $('#ts-text').value = t.title;

  const isShop = (which === 'shop');
  $('#ts-cat-wrap').hidden = !isShop;
  if (isShop) {
    const cats = CFG.SHOP_CATEGORIES;
    $('#ts-cat').innerHTML = cats.map(c => `<option>${esc(c)}</option>`).join('');
    $('#ts-cat').value = cats.includes(t.notes) ? t.notes : cats[cats.length - 1];
  }

  $('#tsheet').hidden = false;
  setTimeout(() => $('#ts-text').focus(), 60);
}
function closeTaskSheet() { $('#tsheet').hidden = true; editingTask = null; }

async function saveTaskSheet() {
  if (!editingTask) return;
  const { which, id } = editingTask;
  const title = $('#ts-text').value.trim();
  if (!title) { toast('내용을 입력해 주세요'); return; }

  const patch = { title };
  if (which === 'shop') patch.notes = $('#ts-cat').value;

  closeTaskSheet();
  await guard(async () => {
    await updateTask(which, id, patch);
    renderAll();
    toast('수정했습니다');
  }, '저장 중…');
}

/* ============================================================
   인쇄 — 화면 레이아웃과 완전히 분리된 전용 출력물을 만듭니다.
   종이 한 장 = 230 x 100mm (상단 17mm 제본 여백, 요일 7칸, 칸당 7줄 8mm)
   A4 가로(297x210mm) 한 장에 두 주를 얹고 가운데에 자르는 선을 넣습니다.
   ============================================================ */
const PS_HOLES = (() => {
  let h = '<div class="ps-bl"></div>';
  for (let x = 10; x <= 220; x += 10) h += `<div class="ps-ph" style="left:${x}mm"></div>`;
  return h;
})();

/** 한 주짜리 종이 한 장.
    hwDays 를 주면 그 날 아이 숙제를 네모칸과 함께 아래에 붙입니다. */
function printSheetHTML(monday, hwDays) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const yearFirst = startOfWeek(new Date(monday.getFullYear(), 0, 1), CFG.WEEK_START);
  const weekNo = Math.round((monday - yearFirst) / 604800000) + 1;

  const counts = {};
  days.forEach(d => { counts[d.getMonth()] = (counts[d.getMonth()] || 0) + 1; });
  let mainM = days[3].getMonth(), best = -1;
  for (const m in counts) if (counts[m] > best) { best = counts[m]; mainM = +m; }

  const a = days[0], b = days[6];
  const range = `${a.getMonth() + 1}.${pad2(a.getDate())} – ${b.getMonth() + 1}.${pad2(b.getDate())}`;

  const rows = days.map(d => {
    const ds = ymd(d);
    return { d, ds, evs: eventsFor(ds, 'w'), hw: (hwDays && hwDays[ds]) || [] };
  });

  /* 숙제는 일정 줄에 섞지 않고 아래에 따로 띠를 만들어 적습니다.

     종이 높이가 100mm 로 정해져 있어 줄이 많으면 잘립니다. 그래서 제일 빽빽한
     날에 맞춰 줄 높이를 줄입니다 (기본 8mm). 일곱 칸을 같은 줄 수로 그려
     칸마다 줄이 어긋나지 않게 합니다.

     종이 100mm 에서 제본 17 · 머리글 11.6 · 날짜칸 9.5 · 아래 여백 5 를 빼면
     줄이 들어갈 수 있는 높이는 56.8mm 입니다. */
  const AVAIL = 56.8, MIN_L = 3.6;
  const hasHw = rows.some(r => r.hw.length);
  const sepMM = hasHw ? 5.2 : 0;                       // 숙제 띠 머리 (여백 포함)
  const room = AVAIL - sepMM;

  const evNeed = Math.max(hasHw ? 5 : 7, ...rows.map(r => r.evs.length));
  let hwNeed = hasHw ? Math.max(...rows.map(r => r.hw.length)) : 0;
  let lineMM = Math.min(8, room / (evNeed + hwNeed));
  if (lineMM < MIN_L) {
    // 너무 빽빽하면 글씨가 못 읽을 만큼 작아지므로, 숙제 줄 수를 줄이고 '외 N개' 로 알립니다
    lineMM = MIN_L;
    hwNeed = Math.max(1, Math.floor(room / MIN_L) - evNeed);
  }

  const cols = rows.map(({ d, ds, evs }) => {
    const hol = holidayOf(d), term = termOf(d);
    const kind = hol ? 'hol' : (d.getDay() === 0 ? 'sun' : d.getDay() === 6 ? 'sat' : '');
    let lines = '';
    for (let k = 0; k < evNeed; k++) {
      const e = evs[k];
      lines += `<div class="ps-l">${e
        ? (WCATS.length > 1 ? `<span class="ps-dot ${catCls(catIndexOf(e.cal))}"></span>` : '')
          + (e.time ? `<span class="ps-t">${e.time}</span>` : '')
          + `<span class="ps-x">${esc(e.text)}</span>`
        : ''}</div>`;
    }
    return `<div class="ps-col ${kind} ${term && !hol ? 'term' : ''}">
        <div class="ps-h">
          <div class="ps-dow">${DOW_KR[d.getDay()]}</div>
          <div class="ps-row"><span class="ps-num">${d.getDate()}</span>
            <span class="ps-tag">${esc(hol || term || '')}</span></div>
        </div>${lines}
      </div>`;
  }).join('');

  /* 아래쪽 숙제 띠 — 같은 일곱 칸으로 줄을 맞춥니다 */
  let hwBand = '';
  if (hasHw) {
    const hwCols = rows.map(({ d, hw }) => {
      const kind = holidayOf(d) ? 'hol' : (d.getDay() === 0 ? 'sun' : d.getDay() === 6 ? 'sat' : '');
      let lines = '';
      for (let k = 0; k < hwNeed; k++) {
        // 줄이 모자라면 마지막 줄에 남은 개수를 알려 줍니다 (말없이 사라지지 않게)
        if (k === hwNeed - 1 && hw.length > hwNeed) {
          lines += `<div class="ps-l hw more"><span class="ps-x">외 ${hw.length - hwNeed + 1}개</span></div>`;
          break;
        }
        const h = hw[k];
        lines += `<div class="ps-l hw">${h
          ? `<span class="ps-box"></span><span class="ps-x">${esc(h.text)}</span>` : ''}</div>`;
      }
      return `<div class="ps-col ${kind}">${lines}</div>`;
    }).join('');
    hwBand = `<div class="ps-hwsep"><span>숙제</span></div>
      <div class="ps-week">${hwCols}</div>`;
  }

  return `<section class="psheet" style="--ps-lh:${lineMM.toFixed(2)}mm">
      <div class="ps-crop tl"></div><div class="ps-crop tr"></div>
      <div class="ps-crop bl"></div><div class="ps-crop br"></div>
      <div class="ps-bind">${PS_HOLES}</div>
      <div class="ps-head">
        <div class="ps-ttl"><span class="ps-yy">${monday.getFullYear()}</span>
          <span class="ps-mm">${mainM + 1}<i>月</i></span></div>
        <div class="ps-rng">${range}</div>
        <div class="ps-wk">WEEK ${pad2(weekNo)}</div>
      </div>
      <div class="ps-week">${cols}</div>${hwBand}
    </section>`;
}

/** 인쇄할 주들을 미리 불러오고 출력물을 만듭니다. */
async function buildPrintout(startMonday, count, paper, withHw) {
  const weeks = Array.from({ length: count }, (_, i) => addDays(startMonday, i * 7));

  // 필요한 달을 모두 확보 (다음 달로 넘어가는 주도 있으므로)
  const months = new Set();
  weeks.forEach(m => { months.add(monthKey(m)); months.add(monthKey(addDays(m, 6))); });
  for (const mk of months) {
    const [y, mo] = mk.split('-').map(Number);
    await loadMonth(new Date(y, mo - 1, 1));
  }

  // 아이 숙제를 함께 찍는 경우, 주마다 그 주 숙제를 불러옵니다
  const hwOf = {};
  if (withHw) {
    for (const m of weeks) {
      const mk = ymd(m);
      try { hwOf[mk] = await hwForPrint(mk); }
      catch (e) { console.error(e); hwOf[mk] = null; }   // 한 주를 못 읽어도 인쇄는 계속합니다
    }
  }

  const sheets = weeks.map(m => printSheetHTML(m, withHw ? hwOf[ymd(m)] : null));
  let html = '';
  if (paper === 'a4') {
    for (let i = 0; i < sheets.length; i += 2) {
      html += `<div class="a4page">${sheets[i]}<div class="ps-cut"></div>${sheets[i + 1] || ''}</div>`;
    }
  } else {
    html = sheets.map(x => `<div class="cutpage">${x}</div>`).join('');
  }
  $('#printout').innerHTML = html;
  $('#pagerule').textContent = (paper === 'a4')
    ? '@page { size: 297mm 210mm; margin: 0; }'
    : '@page { size: 230mm 100mm; margin: 0; }';
}

/* ---------------- 반복 일정 관리 (일괄 삭제) ---------------- */
let series = [];

function openManager() {
  $('#mgr').hidden = false;
  $('#mg-list').innerHTML = '<div class="empty-note">불러오는 중…</div>';
  $('#mg-count').textContent = '';
  guard(async () => {
    series = await listRecurringSeries();
    renderManager();
  }, '반복 일정 찾는 중…');
}

function renderManager() {
  $('#mg-list').innerHTML = series.length
    ? series.map(x => `<label class="task mgrow">
         <input type="checkbox" class="mgchk" value="${x.id}">
         <span class="lbl">
           <span class="mg-t">${esc(x.text)}</span>
           <span class="mg-s">${esc(x.where)} · ${esc(x.rule)}${x.start ? ' · ' + x.start + ' 시작' : ''}</span>
         </span></label>`).join('')
    : '<div class="empty-note">반복으로 설정된 일정이 없습니다.</div>';
  updateMgCount();
}

function updateMgCount() {
  const n = $$('#mg-list .mgchk:checked').length;
  $('#mg-count').textContent = series.length
    ? `${series.length}건 중 ${n}건 선택` : '';
}

async function deleteSelectedSeries() {
  const ids = $$('#mg-list .mgchk:checked').map(c => c.value);
  if (!ids.length) return toast('삭제할 항목을 골라 주세요');
  if (!confirm(`반복 일정 ${ids.length}건을 지웁니다.
각 일정의 모든 회차가 함께 삭제되며 되돌릴 수 없습니다.
계속할까요?`)) return;

  await guard(async () => {
    let done = 0;
    for (const id of ids) {
      try {
        const row = series.find(x => x.id === id);
        await api(`${calBase(row?.cal || CAL_M)}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        done++;
      } catch (e) {
        if (!/^(404|410)/.test(e.message)) throw e;   // 이미 지워진 건 넘어갑니다
        done++;
      }
      setSync(`삭제 중… ${done}/${ids.length}`, 'busy');
    }
    series = series.filter(x => !ids.includes(x.id));
    renderManager();
    store.loadedMonths.clear();
    await loadMonth(state.anchor, true);
    renderAll();
    toast(`반복 일정 ${done}건을 삭제했습니다`);
  }, '삭제 중…');
}

/* ============================================================
   10. 렌더 · 이벤트 연결
   ============================================================ */
function esc(s) {
  return String(s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ============================================================
   공휴일 확인 — 구글 "대한민국의 휴일" 캘린더

   앱 안의 표는 제가 손으로 적은 것이라 틀릴 수 있고,
   나라에서 갑자기 정하는 임시공휴일은 계산으로 알 수 없습니다.
   그래서 구글이 관리하는 공개 캘린더를 기준으로 삼고,
   못 받아오면 앱 안의 표를 그대로 씁니다.
   ============================================================ */
const HOL_CAL  = 'ko.south_korea#holiday@group.v.calendar.google.com';
const HOL_EVERY = 7 * 24 * 60 * 60 * 1000;      // 일주일에 한 번 확인
const HOL_MIN   = 10;                            // 한 해에 이보다 적으면 뭔가 잘못된 것

let HOL_AT = 0;                                  // 마지막으로 확인한 시각

function loadHolidayCache() {
  try {
    const j = JSON.parse(localStorage.getItem('planner.hol') || 'null');
    if (j && j.years) { HOL_AT = j.at || 0; Object.assign(KR_OVERRIDE, j.years); }
  } catch (e) { /* 캐시가 깨졌으면 앱 안의 표를 씁니다 */ }
}

/** 그 해의 공휴일을 구글 캘린더에서 읽어옵니다. */
async function fetchHolidayYear(year) {
  const qs = new URLSearchParams({
    timeMin: new Date(year, 0, 1).toISOString(),
    timeMax: new Date(year + 1, 0, 2).toISOString(),
    singleEvents: 'true', orderBy: 'startTime', maxResults: '250'
  });
  const j = await api(`${calBase(HOL_CAL)}?${qs}`);
  const items = j.items || [];

  /* 이 캘린더에는 공휴일이 아닌 기념일(제헌절·스승의날·국군의날 등)도 함께 들어 있어
     걸러내야 합니다. 보통은 설명란에 "공휴일" 이라고 적혀 있습니다.
     설명란이 아예 없는 경우에 대비해, 그때는 이름으로 가려냅니다. */
  const byDesc = items.some(it => /공휴일|public holiday/i.test(it.description || ''));
  const NAMES = /신정|새해|설날|삼일절|3·1|3\.1|어린이날|부처님|석가|현충일|광복절|추석|개천절|한글날|성탄|기독탄신|대체|임시공휴일/;
  const keep = it => byDesc
    ? /공휴일|public holiday/i.test(it.description || '')
    : NAMES.test(it.summary || '');

  const out = {};
  for (const it of items) {
    if (!keep(it)) continue;
    const sd = it.start && it.start.date;
    if (!sd) continue;
    const ed = (it.end && it.end.date) || ymd(addDays(parseYmd(sd), 1));   // end 는 제외 경계
    for (let d = parseYmd(sd); ymd(d) < ed; d = addDays(d, 1)) {
      if (d.getFullYear() !== year) continue;
      out[pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())] = it.summary || '공휴일';
    }
  }
  return out;
}

/** 필요하면 공휴일 표를 새로 받아옵니다.
    { ok, changed, reason } — reason 은 안 됐을 때 왜 안 됐는지 */
async function syncHolidays(force = false) {
  const now = new Date().getFullYear();
  const years = [now, now + 1, now + 2];
  const stale = force || (Date.now() - HOL_AT > HOL_EVERY) || years.some(y => !KR_OVERRIDE[y]);
  if (!stale) return { ok: true, changed: false, reason: 'fresh' };

  let got = 0, thin = 0, failed = 0, changed = false;
  for (const y of years) {
    try {
      const m = await fetchHolidayYear(y);
      // 한 해 공휴일이 열 개도 안 되면 받아오기가 잘못된 것으로 보고 버립니다
      if (Object.keys(m).length < HOL_MIN) { thin++; continue; }
      got++;
      if (JSON.stringify(KR_OVERRIDE[y]) !== JSON.stringify(m)) { KR_OVERRIDE[y] = m; changed = true; }
    } catch (e) { failed++; }
  }
  if (!got) return { ok: false, changed: false, reason: failed ? 'network' : (thin ? 'thin' : 'empty') };

  HOL_AT = Date.now();
  localStorage.setItem('planner.hol', JSON.stringify({ at: HOL_AT, years: KR_OVERRIDE }));
  return { ok: true, changed, reason: 'ok' };
}

const menuVerText = () => '버전 ' + APP_VERSION + ' · ' + holCheckedText();

const holCheckedText = () => {
  if (!HOL_AT) return '공휴일 확인 전';
  const d = new Date(HOL_AT);
  return `공휴일 확인 ${d.getMonth() + 1}월 ${d.getDate()}일`;
};

/* ============================================================
   예전 위클리 일정 목록
   위클리에서 적었지만 분류(별도 캘린더)가 생기기 전에
   기본 캘린더에 저장된 일정들입니다.
   ============================================================ */
let legacyList = [];

function openLegacySheet() {
  legacyList = [];
  $('#oldw').hidden = false;
  $('#ow-move').disabled = true;
  $('#ow-sum').textContent = '찾는 중…';
  $('#ow-list').innerHTML = '';
  guard(async () => {
    legacyList = await findLegacyWeekly();
    renderLegacyList();
  }, '예전 일정 찾는 중…');
}

function renderLegacyList() {
  const dest = catNameOf(defaultWCal()) || CFG.WEEKLY_CALENDAR;
  $('#ow-move').disabled = !legacyList.length;
  $('#ow-sum').textContent = legacyList.length
    ? `${legacyList.length}건이 아직 기본 캘린더에 남아 있습니다. "${dest}" 분류로 옮길 수 있습니다.`
    : '남아 있는 예전 위클리 일정이 없습니다. 이미 모두 분류되어 있습니다.';
  $('#ow-list').innerHTML = legacyList.map(x => {
    const d = x.date ? parseYmd(x.date) : null;
    const when = d ? `${d.getFullYear()}.${pad2(d.getMonth()+1)}.${pad2(d.getDate())} (${DOW_KR[d.getDay()]})`
                   : '날짜 없음';
    return `<div class="owrow">
        <span class="ow-when">${when}${x.time ? ' ' + x.time : ''}</span>
        <span class="ow-text">${esc(x.text)}</span>
        ${x.rep ? `<span class="ow-rep">${esc(x.rep)}</span>` : ''}
      </div>`;
  }).join('');
}

/* ============================================================
   연도·월 골라서 이동

   ‹ › 로 한 달씩 넘기는 것 말고, 몇 년 떨어진 달로도 바로 갈 수 있게
   상단 제목을 누르면 열립니다. 월간과 위클리에서 씁니다.
   ============================================================ */
let jumpY = null;                      // 창에서 펼쳐 놓은 연도

const JUMP_Y0 = 1970;
const jumpY1 = () => new Date().getFullYear() + 30;

function openJump() {
  if (state.view !== 'month' && state.view !== 'week') return;
  jumpY = state.anchor.getFullYear();
  renderJump();
  $('#jump').hidden = false;
}

function renderJump() {
  const now = new Date(), a = state.anchor;
  const sel = $('#jp-y');
  if (!sel.childElementCount) {
    const y1 = jumpY1();
    let h = '';
    for (let y = JUMP_Y0; y <= y1; y++) h += `<option value="${y}">${y}년</option>`;
    sel.innerHTML = h;
  }
  sel.value = String(jumpY);
  $('#jp-m').innerHTML = Array.from({ length: 12 }, (_, i) => {
    const here = (jumpY === a.getFullYear() && i === a.getMonth());
    const isNow = (jumpY === now.getFullYear() && i === now.getMonth());
    return `<button class="jpm${here ? ' on' : ''}${isNow ? ' now' : ''}" data-m="${i}">${i + 1}월</button>`;
  }).join('');
}

/** 그 달로 옮깁니다. 이번 달이면 오늘 날짜로 (위클리가 이번 주를 열도록) */
function jumpTo(y, m) {
  $('#jump').hidden = true;
  const now = new Date();
  const day = (y === now.getFullYear() && m === now.getMonth()) ? now.getDate() : 1;
  state.anchor = new Date(y, m, day);
  if (state.view === 'week') { weekDayIdx = null; weekScrollToday = true; }
  renderAll();
  syncCurrentView();
}

/* ============================================================
   표시할 캘린더 고르기
   ============================================================ */
function renderCalList() {
  const row = (id, name, color, role, extra) => {
    const ro = (role === 'reader' || role === 'freeBusyReader');
    return `<label class="calrow">
        <input type="checkbox" data-cal="${esc(id)}" ${EXON.has(id) ? 'checked' : ''}>
        <i class="caldot" style="background:${color}"></i>
        <span class="calname">${esc(name)}${extra ? `<em>${extra}</em>` : ''}</span>
        ${ro ? '<span class="calro">읽기 전용</span>' : ''}
      </label>`;
  };
  $('#cs-list').innerHTML =
    row('primary', MYCAL.name, MYCAL.color, 'owner', '(내 캘린더)') +
    (EXCALS.length
      ? EXCALS.map(c => row(c.id, c.name, c.color, c.role, '')).join('')
      : '<div class="empty-note">함께 볼 다른 캘린더가 없습니다.<br>' +
        '구글 캘린더에서 먼저 공유받아 추가해 주세요.</div>');
}

/** 켜고 끈 뒤 다시 불러옵니다 */
function applyCalToggle() {
  saveExOn();
  store.loadedMonths.clear();
  store.events.clear();
  renderAll();
  syncCurrentView();
}

function renderAll() {
  if (state.view === 'month') renderMonth();
  else if (state.view === 'week') renderWeek();
  else if (state.view === 'today') renderToday();
  else if (state.view === 'kid') renderKid();
  else renderShop();
}

function showView(v) {
  state.view = v;
  $$('.tab').forEach(t => t.classList.toggle('is-on', t.dataset.view === v));
  ['month', 'week', 'today', 'shop', 'kid'].forEach(k => { $('#view-' + k).hidden = (k !== v); });
  // 위클리는 주간 양식, 월간은 월간 계획표를 인쇄합니다
  $('#print-btn').hidden = (v !== 'week' && v !== 'month');
  $('#title-btn').disabled = !(v === 'month' || v === 'week');   // 날짜 화면에서만 누를 수 있게
  const paged = (v === 'month' || v === 'week');
  $('#prev').style.visibility = $('#next').style.visibility = paged ? 'visible' : 'hidden';
  $('#today-btn').style.visibility = paged ? 'visible' : 'hidden';
  renderAll();
  // 화면에 실제로 그려진 뒤 높이를 다시 재서 줄 수를 맞춥니다
  if (v === 'month') requestAnimationFrame(() => renderMonth());
  if (v === 'week') { weekScrollToday = true; renderWeek(); }
  syncCurrentView();
}

/** 지금 보고 있는 화면에 필요한 데이터를 확보합니다. */
function syncCurrentView() {
  guard(async () => {
    if (state.view === 'month' || state.view === 'week') {
      await loadMonth(state.anchor);
      if (state.view === 'week') {
        const mon = startOfWeek(state.anchor, CFG.WEEK_START);
        const sun = addDays(mon, 6);
        if (mon.getMonth() !== sun.getMonth()) await loadMonth(sun);
      }
      await applySeriesPins();
      if (state.view === 'month') prefetchMonthSides();
    } else if (state.view === 'today') {
      await loadTasks();          // 할 일만 다루므로 일정은 읽지 않습니다
    } else if (state.view === 'kid') {
      // 아이 일정은 오늘과 이번 주를 봅니다 (주가 달을 걸치면 그 달도 함께)
      const now = new Date();
      await loadMonth(now);
      const mon = startOfWeek(now, CFG.WEEK_START), sun = addDays(mon, 6);
      if (mon.getMonth() !== now.getMonth()) await loadMonth(mon);
      if (sun.getMonth() !== now.getMonth()) await loadMonth(sun);
      await applySeriesPins();
    } else {
      await loadTasks();
    }
    renderAll();
  });
}

function shift(dir) {
  if (state.view === 'month') {
    state.anchor = new Date(state.anchor.getFullYear(), state.anchor.getMonth() + dir, 1);
  } else if (state.view === 'week') {
    state.anchor = addDays(state.anchor, dir * 7);
    weekDayIdx = null;                 // 새 주에서는 오늘(또는 첫날)로
    weekScrollToday = true;
  }
  renderAll();
  syncCurrentView();
}

/* ============================================================
   끌어서 순서 바꾸기 — 마우스와 터치(아이패드·폰) 모두 지원
   마우스: 6px 이상 끌면 시작 / 터치: 손잡이를 260ms 누르고 있으면 시작
   ============================================================ */
let dragBlockClick = false;      // 끌고 난 직후의 click 이 편집창을 열지 않도록

function enableDragSort(root, opt) {
  let st = null;

  const stop = () => {
    if (!st) return;
    clearTimeout(st.timer);
    st.el.classList.remove('dragging');
    document.body.classList.remove('is-dragging');
    st = null;
  };

  const begin = () => {
    st.active = true;
    st.el.classList.add('dragging');
    document.body.classList.add('is-dragging');
  };

  /* 마우스 밑에 있는 것에서 '놓을 목록'을 찾습니다.
     날짜 숫자나 절기 글자 위에 놓아도 그 날 목록으로 가도록,
     칸(opt.cell) 안이면 그 칸의 목록을 씁니다. */
  const findList = under => {
    if (!under) return null;
    const direct = under.closest(opt.list);
    if (direct) return direct;
    if (!opt.cell) return null;
    const cell = under.closest(opt.cell);
    return cell ? cell.querySelector(opt.list) : null;
  };

  root.addEventListener('pointerdown', e => {
    if (e.button > 0) return;
    const h = e.target.closest(opt.handle);
    if (!h) return;
    const el = h.closest(opt.item);
    if (!el || !el.dataset.id) return;

    const listEl = el.closest(opt.list);
    st = { el, id: el.dataset.id, fromDate: opt.dateOf(listEl),
           x: e.clientX, y: e.clientY, active: false, timer: null };

    if (e.pointerType !== 'mouse') st.timer = setTimeout(() => { if (st) begin(); }, 260);
  });

  window.addEventListener('pointermove', e => {
    if (!st) return;
    if (!st.active) {
      if (Math.hypot(e.clientX - st.x, e.clientY - st.y) < 6) return;
      if (st.timer) { clearTimeout(st.timer); st.timer = null; }
      if (e.pointerType !== 'mouse') { stop(); return; }   // 터치는 스크롤로 넘김
      begin();
    }
    e.preventDefault();

    st.el.style.pointerEvents = 'none';
    const under = document.elementFromPoint(e.clientX, e.clientY);
    st.el.style.pointerEvents = '';
    const listEl = findList(under);
    if (!listEl) return;

    const items = [...listEl.querySelectorAll(opt.item)].filter(x => x !== st.el && x.dataset.id);
    let before = null;
    for (const it of items) {
      const r = it.getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) { before = it; break; }
    }
    listEl.insertBefore(st.el, before || (opt.endAnchor ? opt.endAnchor(listEl) : null));
  }, { passive: false });

  window.addEventListener('pointerup', () => {
    if (!st || !st.active) return stop();
    const { el, id, fromDate } = st;
    stop();

    dragBlockClick = true;
    setTimeout(() => { dragBlockClick = false; }, 350);

    const listEl = el.closest(opt.list);
    const toDate = opt.dateOf(listEl);
    // 고정된 것은 항상 위에 모이므로, 같은 무리 안에서의 자리만 셉니다
    const pinned = el.classList.contains('pinned');
    const same = [...listEl.querySelectorAll(opt.item)]
                   .filter(x => x.dataset.id && x.classList.contains('pinned') === pinned);
    const index = same.indexOf(el);

    guard(() => reorderEvent(id, fromDate, toDate, index, opt.scope, pinned), '순서 저장 중…')
      .then(() => renderAll());
  });

  window.addEventListener('pointercancel', stop);
}

/** 인쇄용 타공 표시 — ⌀4mm · 피치 10mm · 230mm 폭 중앙 정렬 (종이 양식과 동일) */
function buildPrintBinding() {
  let h = '<div class="pb"></div>';
  for (let x = 10; x <= 220; x += 10) h += `<div class="ph" style="left:${x}mm"></div>`;
  $('#print-binding').innerHTML = h;
}

function wire() {
  buildPrintBinding();
  $('#prev').onclick = () => shift(-1);
  $('#next').onclick = () => shift(1);

  /* 제목을 누르면 연도·월 고르는 창 */
  $('#title-btn').onclick = openJump;
  $('#jp-close').onclick = () => { $('#jump').hidden = true; };
  $('#jump').onclick = e => { if (e.target.id === 'jump') $('#jump').hidden = true; };
  $('#jp-prev').onclick = () => { if (jumpY > JUMP_Y0) { jumpY--; renderJump(); } };
  $('#jp-next').onclick = () => { if (jumpY < jumpY1()) { jumpY++; renderJump(); } };
  $('#jp-y').onchange = e => { jumpY = Number(e.target.value); renderJump(); };
  $('#jp-m').onclick = e => {
    const b = e.target.closest('[data-m]');
    if (b) jumpTo(jumpY, Number(b.dataset.m));
  };
  $('#jp-today').onclick = () => {
    const n = new Date();
    jumpTo(n.getFullYear(), n.getMonth());
  };
  $('#today-btn').onclick = () => {
    state.anchor = new Date(); renderAll(); syncCurrentView();
  };
  $('#print-btn').onclick = () => {
    if (state.view === 'month') { openMonthPlan(); return; }
    const mon = startOfWeek(state.anchor, CFG.WEEK_START);
    $('#pd-note').textContent =
      `${mon.getMonth() + 1}월 ${mon.getDate()}일 주부터 인쇄합니다.`;
    // 아이 숙제를 쓰고 있을 때만 그 줄을 보여줍니다
    $('#pd-hw-row').hidden = !HW_ON;
    if (HW_ON) {
      const want = localStorage.getItem('planner.print.hw') === '1';
      $$('#pd-hw button').forEach(b => b.classList.toggle('on', (b.dataset.h === '1') === want));
    }
    $('#pdlg').hidden = false;
  };
  $('#pd-cancel').onclick = () => { $('#pdlg').hidden = true; };
  $('#pdlg').onclick = e => { if (e.target.id === 'pdlg') $('#pdlg').hidden = true; };
  const seg = (box, e) => {
    const b = e.target.closest('button');
    if (!b) return;
    $$(box + ' button').forEach(x => x.classList.toggle('on', x === b));
  };
  $('#pd-weeks').onclick = e => seg('#pd-weeks', e);
  $('#pd-paper').onclick = e => seg('#pd-paper', e);
  $('#pd-hw').onclick = e => seg('#pd-hw', e);
  $('#pd-go').onclick = () => {
    const n = Number($('#pd-weeks button.on')?.dataset.n || 2);
    const paper = $('#pd-paper button.on')?.dataset.p || 'a4';
    const withHw = HW_ON && $('#pd-hw button.on')?.dataset.h === '1';
    localStorage.setItem('planner.print.hw', withHw ? '1' : '0');   // 고른 것을 기억해 둡니다
    $('#pdlg').hidden = true;
    guard(async () => {
      await buildPrintout(startOfWeek(state.anchor, CFG.WEEK_START), n, paper, withHw);
      await new Promise(r => setTimeout(r, 120));   // 배치가 잡힌 뒤 인쇄
      window.print();
    }, '인쇄 준비 중…');
  };
  $$('.tab').forEach(t => t.onclick = () => {
    if (state.view === 'week' && t.dataset.view !== 'week') { hwFlush(); mealFlush(); }
    showView(t.dataset.view);
  });
  wireHw();
  wireMeal();
  wireKid();
  wireMonthPlan();

  REP_OPTIONS = $('#ev-rep').innerHTML;   // 원본 선택지 보관
  buildDayPicker();
  buildColorPick();
  $('#ev-color').onclick = e => {
    const b = e.target.closest('.sw');
    if (b) setColorPick(b.dataset.c);
  };

  /* 분류 고르기 — '+ 새 분류' 를 고르면 이름을 물어보고 캘린더를 하나 만듭니다 */
  $('#ev-cat').onchange = async () => {
    if ($('#ev-cat').value !== '__new__') return;
    const name = (prompt(`새 분류 이름을 입력하세요
(구글 캘린더가 이 이름으로 하나 만들어집니다)`) || '').trim();
    if (!name) { $('#ev-cat').value = defaultWCal(); return; }
    await guard(async () => {
      const cat = await addCategory(name);
      $('#ev-cat').innerHTML =
        WCATS.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')
        + '<option value="__new__">+ 새 분류 만들기…</option>';
      $('#ev-cat').value = cat.id;
      store.loadedMonths.clear();
      toast(`분류 "${name}" 을 만들었습니다`);
    }, '분류 만드는 중…');
  };

  /* 반복 입력칸 */
  $('#ev-rep').onchange = syncRepFields;
  $('#ev-repend').onchange = syncRepFields;
  $('#rep-days').onclick = e => {
    const b = e.target.closest('.dowbtn');
    if (b) b.classList.toggle('on');
  };

  /* 더보기 메뉴 */
  $('#more-btn').onclick = () => {
    const dest = catNameOf(defaultWCal()) || CFG.WEEKLY_CALENDAR;
    $('#mi-migrate').textContent = `예전 위클리 일정을 "${dest}" 로 모으기`;
    $('#menu').hidden = false;
  };
  $('#mi-close').onclick = () => { $('#menu').hidden = true; };
  $('#menu').onclick = e => { if (e.target.id === 'menu') $('#menu').hidden = true; };
  $('#mi-repeat').onclick = () => { $('#menu').hidden = true; openManager(); };
  $('#mi-migrate').onclick = () => {
    $('#menu').hidden = true;
    openLegacySheet();
  };
  $('#ow-close').onclick = () => { $('#oldw').hidden = true; };
  $('#oldw').onclick = e => { if (e.target.id === 'oldw') $('#oldw').hidden = true; };
  $('#ow-move').onclick = () => {
    const dest = catNameOf(defaultWCal()) || CFG.WEEKLY_CALENDAR;
    if (!legacyList.length) return;
    if (!confirm(`아래 ${legacyList.length}건을 "${dest}" 분류로 옮깁니다. 계속할까요?`)) return;
    guard(async () => {
      const n = await migrateWeeklyEvents(legacyList);
      $('#oldw').hidden = true;
      renderAll();
      toast(`${n}건을 "${dest}" 로 옮겼습니다`);
    }, '옮기는 중…');
  };

  /* 반복 일정 관리 */
  $('#mg-close').onclick = () => { $('#mgr').hidden = true; };
  $('#mgr').onclick = e => { if (e.target.id === 'mgr') $('#mgr').hidden = true; };
  $('#mg-all').onclick  = () => { $$('#mg-list .mgchk').forEach(c => c.checked = true);  updateMgCount(); };
  $('#mg-none').onclick = () => { $$('#mg-list .mgchk').forEach(c => c.checked = false); updateMgCount(); };
  $('#mg-list').onchange = updateMgCount;
  $('#mg-del').onclick = deleteSelectedSeries;

  $('#menu-ver').textContent = menuVerText();

  $('#mi-holiday').onclick = () => {
    $('#menu').hidden = true;
    guard(async () => {
      const r = await syncHolidays(true);
      $('#menu-ver').textContent = menuVerText();
      if (r.changed) renderAll();
      toast(
        r.ok      ? (r.changed ? '공휴일 정보를 새로 받았습니다' : '공휴일 정보가 최신입니다')
      : r.reason === 'network' ? '구글에 연결하지 못했습니다. 앱 안의 표를 그대로 씁니다'
                              : '구글 휴일 캘린더를 읽지 못했습니다. 앱 안의 표를 그대로 씁니다');
    }, '공휴일 확인 중…');
  };

  $('#mi-cals').onclick = () => {
    $('#menu').hidden = true;
    renderCalList();
    $('#calsheet').hidden = false;
    // 새로 공유받은 캘린더가 있을 수 있으니 목록을 다시 확인합니다
    guard(async () => { wcatsFresh = false; await ensureCalendars(); renderCalList(); },
          '캘린더 확인 중…');
  };
  $('#cs-close').onclick = () => { $('#calsheet').hidden = true; };
  $('#calsheet').onclick = e => { if (e.target.id === 'calsheet') $('#calsheet').hidden = true; };
  $('#cs-list').onchange = e => {
    const cb = e.target.closest('[data-cal]');
    if (!cb) return;
    if (cb.checked) EXON.add(cb.dataset.cal); else EXON.delete(cb.dataset.cal);
    applyCalToggle();
  };


  /* 폰에서 예전 화면이 계속 보일 때 쓰는 탈출구 */
  $('#mi-update').onclick = async () => {
    setSync('새로 받는 중…', 'busy');
    try {
      if (window.caches) for (const k of await caches.keys()) await caches.delete(k);
      const regs = await (navigator.serviceWorker?.getRegistrations?.() || []);
      for (const r of regs) await r.unregister();
    } catch (e) { /* 지우지 못해도 아래에서 주소를 바꿔 다시 받습니다 */ }
    location.replace(location.pathname + '?u=' + Date.now());
  };

  $('#mi-signout').onclick = () => {
    if (accessToken) google.accounts.oauth2.revoke(accessToken, () => {});
    accessToken = null; tokenExpiry = 0;
    localStorage.removeItem('planner.consented');
    localStorage.removeItem('planner.lists');
    location.reload();
  };

  /* 월간 — 칸/일정 클릭 */
  $('#month-grid').onclick = e => {
    if (dragBlockClick) return;                 // 방금 끌어놓은 것이면 편집창을 열지 않습니다
    const wb = e.target.closest('.wbtn');
    if (wb) { e.stopPropagation(); return openDayPopup(wb.dataset.date, 'wonly'); }
    const more = e.target.closest('.more');
    if (more) { e.stopPropagation(); return openDayPopup(more.dataset.date, 'm'); }
    const pill = e.target.closest('.pill');
    if (pill) return openSheet(pill.closest('.mcell').dataset.date, pill.dataset.id, 'm');
    const cell = e.target.closest('.mcell');
    if (cell) openSheet(cell.dataset.date, null, 'm');
  };

  /* W 팝업 */
  $('#wp-close').onclick = closeWeeklyPopup;
  $('#wp-add').onclick = () => {
    const ds = $('#wpop').dataset.date;
    closeWeeklyPopup();
    openSheet(ds, null, popScope);
  };
  $('#wp-list').onclick = e => {
    const b = e.target.closest('.ev');
    if (!b) return;
    const ds = $('#wpop').dataset.date;
    closeWeeklyPopup();
    openSheet(ds, b.dataset.id, popScope);
  };
  $('#wpop').onclick = e => { if (e.target.id === 'wpop') closeWeeklyPopup(); };

  /* 위클리 — 줄 클릭 */
  $('#week-grid').onclick = e => {
    if (dragBlockClick) return;
    const line = e.target.closest('.wline');
    if (line) openSheet(line.closest('.wcol').dataset.date, line.dataset.id || null, 'w');
  };

  /* 위클리 보기 전환 (폰) */
  $('#week-mode').onclick = e => {
    const b = e.target.closest('button[data-m]');
    if (!b) return;
    weekMode = b.dataset.m;
    localStorage.setItem('planner.weekmode', weekMode);
    weekScrollToday = (weekMode === 'stack');
    renderWeek();
  };

  /* 날짜 칩 */
  $('#week-chips').onclick = e => {
    const b = e.target.closest('.chip-d');
    if (!b) return;
    weekDayIdx = Number(b.dataset.i);
    renderWeek();
  };

  /* '하루' 방식에서 좌우로 밀어 날짜 넘기기 */
  let sw = null;
  $('#week-grid').addEventListener('pointerdown', e => {
    if (!(isPhone() && weekMode === 'day')) return;
    if (e.target.closest('.grip')) return;              // 순서 바꾸기와 겹치지 않게
    sw = { x: e.clientX, y: e.clientY };
  });
  $('#week-grid').addEventListener('pointerup', e => {
    if (!sw) return;
    const dx = e.clientX - sw.x, dy = e.clientY - sw.y;
    sw = null;
    if (Math.abs(dx) < 60 || Math.abs(dy) > 40) return;
    const next = weekDayIdx + (dx < 0 ? 1 : -1);
    if (next < 0)      { shift(-1); weekDayIdx = 6; renderWeek(); }
    else if (next > 6) { shift(1);  weekDayIdx = 0; renderWeek(); }
    else               { weekDayIdx = next; renderWeek(); }
    dragBlockClick = true;
    setTimeout(() => { dragBlockClick = false; }, 350);
  });

  /* 월간 — 좌우로 밀어 이전/다음 달로.
     지난달·다음달을 양옆에 미리 그려 두고 세 장을 담은 트랙을 손가락만큼 움직입니다.
     그래서 미는 동안 넘어올 달이 실제로 따라 들어옵니다. */
  const mtrack = $('#month-track');
  let msw = null, mraf = 0;

  const trackTo = (dx, anim) => {
    mtrack.classList.toggle('anim', !!anim);
    mtrack.style.transform = dx ? `translate3d(calc(-100% + ${dx}px), 0, 0)` : '';
  };
  const trackSettle = dir => {          // dir : 1 다음달 / -1 지난달 / 0 제자리
    mtrack.classList.add('anim');
    mtrack.style.transform = dir ? `translate3d(${dir > 0 ? -200 : 0}%, 0, 0)` : '';
    if (!dir) { setTimeout(() => mtrack.classList.remove('anim'), 220); return; }
    setTimeout(() => {
      shift(dir);                       // 가운데 판을 새 달로 바꾸고
      mtrack.classList.remove('anim');  // 곧바로 제자리로 되돌립니다 (눈에 안 띔)
      mtrack.style.transform = '';
    }, 200);
  };

  mtrack.addEventListener('pointerdown', e => {
    if (state.view !== 'month') return;
    if (e.pointerType === 'mouse') return;                 // 마우스는 제외 (클릭하다 넘어가지 않게)
    if (e.target.closest('.pill, .more, .wbtn')) return;   // 일정·버튼 위에서는 기존 동작 우선
    if (mtrack.classList.contains('anim')) return;         // 넘어가는 중에는 새로 잡지 않음
    if (sidesKey !== monthKey(state.anchor)) renderMonthSides();   // 옆 판이 아직이면 지금 그립니다
    msw = { x: e.clientX, y: e.clientY, t: Date.now(), w: mtrack.clientWidth || 320, moved: false, dx: 0 };
  });

  mtrack.addEventListener('pointermove', e => {
    if (!msw) return;
    const dx = e.clientX - msw.x, dy = e.clientY - msw.y;
    if (!msw.moved) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { msw = null; return; }  // 세로 → 스크롤
      if (Math.abs(dx) < 4) return;                        // 아주 조금만 움직여도 바로 붙습니다
      msw.moved = true;
      mtrack.classList.remove('anim');
    }
    // 양 끝을 넘어가면 조금 무겁게
    msw.dx = Math.abs(dx) <= msw.w ? dx : Math.sign(dx) * (msw.w + (Math.abs(dx) - msw.w) * 0.3);
    if (!mraf) mraf = requestAnimationFrame(() => { mraf = 0; if (msw) trackTo(msw.dx, false); });
  });

  const mswEnd = () => {
    if (!msw) return;
    const { w, t, moved, dx } = msw;
    msw = null;
    if (mraf) { cancelAnimationFrame(mraf); mraf = 0; }
    if (!moved) return;

    dragBlockClick = true;                                 // 밀고 난 뒤 새 일정 창이 열리지 않게
    setTimeout(() => { dragBlockClick = false; }, 300);

    const dt = Date.now() - t;
    const far   = Math.abs(dx) > w * 0.2;                            // 화면의 20% 넘게 끌었거나
    const flick = Math.abs(dx) > 30 && Math.abs(dx) / Math.max(dt, 1) > 0.4;  // 짧고 빠르게 튕겼으면
    trackSettle((far || flick) ? (dx < 0 ? 1 : -1) : 0);
  };
  mtrack.addEventListener('pointerup', mswEnd);
  mtrack.addEventListener('pointercancel', mswEnd);
  mtrack.addEventListener('lostpointercapture', mswEnd);
  // 손을 달력 밖(탭바·상단바 위)에서 떼도 마무리되도록
  window.addEventListener('pointerup', mswEnd);

  /* 끌어서 순서 바꾸기 */
  enableDragSort($('#month-grid'), {
    scope: 'm1',                                       // 여러 날 막대는 끌지 않습니다
    handle: '.pill:not(.bar)', item: '.pill:not(.bar)', list: '.evs',
    cell: '.mcell',                                    // 칸 어디에 놓아도 그 날로
    dateOf: listEl => listEl.closest('.mcell').dataset.date,
    endAnchor: listEl => listEl.querySelector('.more')      // "+N" 표시 위에 놓이도록
  });
  enableDragSort($('#week-grid'), {
    scope: 'w',
    handle: '.grip', item: '.wline', list: '.wcol',
    dateOf: listEl => listEl.dataset.date,
    endAnchor: listEl => listEl.querySelector('.wline.empty')  // 빈 줄 위에 놓이도록
  });


  /* 할 일 · 쇼핑 공통 */
  function taskHandler(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const row = btn.closest('.task');
    const which = row.dataset.list;
    const id = row.dataset.id;
    const t = (which === 'todo' ? store.todo : store.shop).find(x => x.id === id);
    if (!t) return;
    if (btn.dataset.act === 'toggle') {
      guard(async () => { await toggleTask(which, t); renderAll(); }, '반영 중…');
    } else if (btn.dataset.act === 'edit') {
      openTaskSheet(which, id);
    } else {
      guard(async () => { await removeTask(which, id); renderAll(); }, '삭제 중…');
    }
  }
  $('#todo-list').onclick = taskHandler;
  $('#shop-list').onclick = taskHandler;

  $('#add-todo').onclick = () => {
    const v = prompt('할 일을 입력하세요');
    if (v && v.trim()) guard(async () => { await addTask('todo', v.trim()); renderAll(); }, '추가 중…');
  };

  const addShop = () => {
    const v = $('#shop-input').value.trim();
    if (!v) return;
    const cat = $('#shop-cat').value;
    $('#shop-input').value = '';
    guard(async () => { await addTask('shop', v, cat); renderAll(); }, '추가 중…');
  };
  $('#shop-add-btn').onclick = addShop;
  $('#shop-input').onkeydown = e => { if (e.key === 'Enter') addShop(); };

  $('#shop-clear').onclick = () => {
    const done = store.shop.filter(t => t.done);
    if (!done.length) return toast('완료된 항목이 없습니다');
    if (!confirm(`완료된 ${done.length}개를 지울까요?`)) return;
    guard(async () => {
      for (const t of done) await removeTask('shop', t.id);
      renderAll();
    }, '정리 중…');
  };

  /* 할 일 · 쇼핑 항목 수정창 */
  $('#ts-cancel').onclick = closeTaskSheet;
  $('#ts-save').onclick   = saveTaskSheet;
  $('#ts-text').onkeydown = e => { if (e.key === 'Enter') saveTaskSheet(); };
  $('#tsheet').onclick = e => { if (e.target.id === 'tsheet') closeTaskSheet(); };
  $('#ts-delete').onclick = () => {
    if (!editingTask || !confirm('이 항목을 삭제할까요?')) return;
    const { which, id } = editingTask;
    closeTaskSheet();
    guard(async () => { await removeTask(which, id); renderAll(); toast('삭제했습니다'); }, '삭제 중…');
  };

  /* 편집 시트 */
  $('#ev-cancel').onclick = closeSheet;
  $('#ev-both').onchange = () => {
    // 위클리에 보이게 되면 '항상 맨 위' 도 쓸 수 있습니다
    $('#ev-pin-wrap').hidden = !(sheetSrc === 'w' || $('#ev-both').checked);
  };

  $('#ev-lunar').onchange = syncLunarBox;
  ['#lu-m', '#lu-d', '#lu-leap'].forEach(sel => $(sel).onchange = showLunarPreview);
  $('#lu-yearly').onchange = showLunarPreview;

  $('#ev-save').onclick   = saveSheet;
  $('#ev-allday').onchange = syncDateFields;
  $('#ev-date').onchange = () => {
    // 시작일을 옮기면 종료일도 같은 간격만큼 따라갑니다
    const st = $('#ev-date').value, en = $('#ev-enddate').value;
    if (st && en && en < st) $('#ev-enddate').value = st;
  };
  $('#ev-enddate').onchange = syncDateFields;
  $('#ev-delete').onclick = () => {
    if (!editing || !confirm('이 일정을 삭제할까요?')) return;
    const { id, date } = editing;
    const cal = (eventsOn(date).find(x => x.id === id) || {}).cal;
    closeSheet();
    guard(async () => { await deleteEvent(id, date, cal); renderAll(); toast('삭제했습니다'); }, '삭제 중…');
  };
  $('#ev-delete-after').onclick = () => {
    const ev = editing && eventsOn(editing.date).find(x => x.id === editing.id);
    if (!ev || !ev.seriesId) return;
    const date = editing.date;
    const d = parseYmd(date);
    if (!confirm(`${d.getMonth() + 1}월 ${d.getDate()}일부터 뒤쪽 반복을 모두 삭제합니다.
이전 날짜의 일정은 그대로 남습니다. 계속할까요?`)) return;
    const { seriesId, cal } = ev;
    closeSheet();
    guard(async () => {
      const how = await truncateSeries(seriesId, date, cal);
      renderAll();
      toast(how === 'all'
        ? '첫 회차부터라 반복 전체를 삭제했습니다'
        : '이 날짜 이후 반복을 삭제했습니다');
    }, '삭제 중…');
  };

  $('#ev-delete-all').onclick = () => {
    const ev = editing && eventsOn(editing.date).find(x => x.id === editing.id);
    if (!ev || !ev.seriesId) return;
    if (!confirm(`이 일정의 반복 회차를 모두 삭제합니다.
되돌릴 수 없습니다. 계속할까요?`)) return;
    const { seriesId, cal } = ev; const date = editing.date;
    closeSheet();
    guard(async () => {
      await deleteSeries(seriesId, date, cal);
      renderAll();
      toast('반복 일정을 전체 삭제했습니다');
    }, '삭제 중…');
  };
  $('#sheet').onclick = e => { if (e.target.id === 'sheet') closeSheet(); };
  $('#ev-text').onkeydown = e => { if (e.key === 'Enter') saveSheet(); };

  /* 다른 기기에서 바꾼 내용 반영 — 앱으로 돌아올 때 새로고침 */
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (state.view === 'month') renderMonth();
      if (accessToken) { store.loadedMonths.clear(); syncCurrentView(); }
    }
  });
  window.addEventListener('online', () => syncCurrentView());

  /* 화면 크기·방향이 바뀌면 월간 줄 수를 다시 맞춥니다.
     resize 이벤트가 안 오는 경우(주소창 접힘 등)까지 잡으려고 ResizeObserver 도 함께 씁니다. */
  let resizeTimer;
  const refit = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (state.view === 'month') renderMonth(); }, 120);
  };
  window.addEventListener('resize', refit);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', refit);
  window.addEventListener('orientationchange', refit);
  if (window.ResizeObserver) new ResizeObserver(refit).observe($('#view-month'));
}

/* ============================================================
   11. 시작
   ============================================================ */
async function start() {
  $('#gate').hidden = true;
  $('#app').hidden = false;
  showView('month');
  // 공휴일은 조용히 확인합니다 (실패해도 앱 안의 표로 그대로 돌아갑니다)
  syncHolidays()
    .then(r => { if (r.changed) { renderAll(); $('#menu-ver').textContent = menuVerText(); } })
    .catch(() => {});
}

/* 요청하는 권한이 바뀌면 예전 로그인으로는 안 되므로 다시 동의를 받습니다.
   (위클리 캘린더를 만들려면 캘린더 관리 권한이 새로 필요해졌습니다) */
const APP_VERSION = '87';
const SCOPE_VERSION = '3';

async function boot() {
  if (localStorage.getItem('planner.scopev') !== SCOPE_VERSION) {
    localStorage.removeItem('planner.consented');
    localStorage.removeItem('planner.cal.w');
    localStorage.setItem('planner.scopev', SCOPE_VERSION);
    WCATS = []; wcatsFresh = false;
  }

  loadCache();
  loadHolidayCache();
  wire();

  if (!CFG.GOOGLE_CLIENT_ID || CFG.GOOGLE_CLIENT_ID.startsWith('여기에')) {
    $('#gate-msg').textContent =
      'config.js 에 구글 OAuth 클라이언트 ID 를 아직 넣지 않았습니다.\n' +
      '같은 폴더의 "설정가이드.md" 를 따라 발급받은 뒤 붙여넣어 주세요.';
    $('#signin').disabled = true;
    return;
  }

  try { await initAuth(); }
  catch (e) {
    $('#gate-msg').textContent = '구글 로그인 스크립트를 불러오지 못했습니다. 네트워크를 확인해 주세요.';
    return;
  }

  $('#signin').onclick = async () => {
    $('#gate-msg').textContent = '';
    try { await requestToken('consent'); await start(); }
    catch (e) { $('#gate-msg').textContent = '로그인이 취소되었거나 실패했습니다. (' + e.message + ')'; }
  };

  /* 이미 동의한 적이 있으면 조용히 다시 로그인 */
  if (localStorage.getItem('planner.consented')) {
    try { await requestToken(''); await start(); } catch (e) { /* 게이트 유지 */ }
  }
}

boot();

/* 새 버전이 올라오면 스스로 알아채고 갈아끼웁니다.
   폰(특히 홈 화면에 넣은 아이폰)은 예전 화면을 오래 붙들고 있어서
   이 장치가 없으면 파일을 새로 올려도 바뀐 게 안 보입니다. */
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;   // 첫 설치 때는 새로고침하지 않습니다
    reloading = true;
    location.reload();
  });

  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('sw.js');
      reg.update().catch(() => {});
      // 앱으로 돌아올 때마다 새 버전이 있는지 확인합니다
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) reg.update().catch(() => {});
      });
    } catch (e) { /* 서비스 워커를 못 써도 앱은 그대로 돌아갑니다 */ }
  });
}
