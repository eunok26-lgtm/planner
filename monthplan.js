/* ============================================================
   월간 계획표 인쇄 — 방학 계획 같은 것을 종이에 짜는 용도

   A4 세로 한 장에 한 달. 날짜 칸마다 오전·오후로 나누고
   각각 두 줄씩 적을 수 있게 비워 둡니다.

   위클리에 들어 있는 일정을 미리 채워 넣을 수 있습니다.
     오전 — 종일 일정과 12시 이전 일정
     오후 — 12시 이후 일정
   칸이 모자라면 마지막 줄에 '외 N' 으로 알립니다 (말없이 사라지지 않게).

   월간 화면에서 '인쇄' 를 누르면 이 양식이 나옵니다.
   ============================================================ */

const MP_SLOTS = 2;            // 오전·오후 각각 몇 줄

/** 그 날 일정을 오전/오후로 나눕니다.

    위클리 일정은 대개 '2:30 피아노' 처럼 제목 앞에 시각을 적은 종일 일정이라,
    시각을 제목에서 읽어냅니다 (아이 일정 탭에서 쓰는 방식 그대로).
    하교시간은 방학에는 해당이 없어 넣지 않습니다. */
function mpSplit(ds) {
  const am = [], pm = [];
  for (const e of eventsFor(ds, 'w')) {
    if (catNameOf(e.cal) === (CFG.KID_DISMISS_CAL || '하교시간')) continue;

    const picked = (typeof kidTitleTime === 'function') ? kidTitleTime(e.text) : null;
    const hm = e.time || (picked ? picked.hm : null);
    const text = (picked && !e.time) ? picked.title : e.text;
    const row = { time: hm, text };

    (!hm ? am : Number(hm.slice(0, 2)) < 12 ? am : pm).push(row);
  }
  const byTime = (a, b) => (a.time || '99:99').localeCompare(b.time || '99:99');
  return { am: am.sort(byTime), pm: pm.sort(byTime) };
}

/** 오전 또는 오후 한 덩이 */
function mpHalf(label, list) {
  let lines = '';
  for (let k = 0; k < MP_SLOTS; k++) {
    const head = k === 0 ? `<span class="mp-lbl">${label}</span>` : '';
    // 줄이 모자라면 마지막 줄에 남은 개수를 적습니다
    if (k === MP_SLOTS - 1 && list.length > MP_SLOTS) {
      lines += `<div class="mp-l">${head}<span class="mp-x more">외 ${list.length - MP_SLOTS + 1}</span></div>`;
      break;
    }
    const e = list[k];
    lines += `<div class="mp-l">${head}${e
      ? (e.time ? `<span class="mp-t">${e.time}</span>` : '')
        + `<span class="mp-x">${esc(e.text)}</span>`
      : ''}</div>`;
  }
  return `<div class="mp-half">${lines}</div>`;
}

/** 한 달짜리 A4 한 장 */
function monthPlanHTML(year, month, withWeekly, caption) {
  const first = new Date(year, month, 1);
  const gridStart = startOfWeek(first, CAL_START);
  const last = new Date(year, month + 1, 0);
  const gridEnd = addDays(startOfWeek(last, CAL_START), 6);
  // 첫 칸부터 마지막 칸까지 날 수를 세어 7 로 나눕니다 (주 수)
  const weeks = Math.round((gridEnd - gridStart) / 86400000 + 1) / 7;

  let cells = '';
  for (let i = 0; i < weeks * 7; i++) {
    const d = addDays(gridStart, i), ds = ymd(d);
    const out = d.getMonth() !== month;                 // 앞뒤 달 날짜
    const hol = holidayOf(d), term = termOf(d);
    const kind = hol ? 'hol' : (d.getDay() === 0 ? 'sun' : d.getDay() === 6 ? 'sat' : '');
    const { am, pm } = (withWeekly && !out) ? mpSplit(ds) : { am: [], pm: [] };
    cells += `<div class="mp-cell ${kind} ${out ? 'out' : ''} ${term && !hol ? 'term' : ''}">
        <div class="mp-d"><span class="mp-n">${d.getDate()}</span>
          <span class="mp-tag">${esc(hol || term || '')}</span></div>
        ${mpHalf('오전', am)}${mpHalf('오후', pm)}
      </div>`;
  }

  const dows = Array.from({ length: 7 }, (_, i) =>
    `<div>${DOW_KR[(CAL_START + i) % 7]}</div>`).join('');

  return `<section class="mplan">
      <div class="mp-head">
        <div class="mp-ttl"><span class="mp-yy">${year}</span>
          <span class="mp-mm">${month + 1}<i>月</i></span></div>
        <div class="mp-cap">${esc(caption || '')}</div>
      </div>
      <div class="mp-dows">${dows}</div>
      <div class="mp-grid" style="--mp-rows:${weeks}">${cells}</div>
    </section>`;
}

/** 인쇄할 달들을 불러오고 출력물을 만듭니다 */
async function buildMonthPlan(startYear, startMonth, count, withWeekly, caption) {
  const months = Array.from({ length: count }, (_, i) => {
    const d = new Date(startYear, startMonth + i, 1);
    return { y: d.getFullYear(), m: d.getMonth() };
  });

  if (withWeekly) {
    // 달력 칸에는 앞뒤 달 날짜도 보이지만, 채우는 것은 그 달 날짜뿐이라 그 달만 받으면 됩니다
    for (const { y, m } of months) await loadMonth(new Date(y, m, 1));
  }

  $('#printout').innerHTML = months
    .map(({ y, m }) => `<div class="mppage">${monthPlanHTML(y, m, withWeekly, caption)}</div>`)
    .join('');
  $('#pagerule').textContent = '@page { size: 210mm 297mm; margin: 0; }';
}

/* ---------- 인쇄 대화상자 ---------- */

function wireMonthPlan() {
  const dlg = $('#mpdlg');
  if (!dlg) return;

  const seg = (box, e) => {
    const b = e.target.closest('button');
    if (!b) return;
    $$(box + ' button').forEach(x => x.classList.toggle('on', x === b));
  };
  $('#mp-count').onclick = e => seg('#mp-count', e);
  $('#mp-wk').onclick = e => seg('#mp-wk', e);
  $('#mp-cancel').onclick = () => { dlg.hidden = true; };
  dlg.onclick = e => { if (e.target.id === 'mpdlg') dlg.hidden = true; };

  $('#mp-go').onclick = () => {
    const n = Number($('#mp-count button.on')?.dataset.n || 2);
    const withWeekly = $('#mp-wk button.on')?.dataset.w === '1';
    const caption = $('#mp-cap').value.trim();
    localStorage.setItem('planner.mplan.wk', withWeekly ? '1' : '0');
    localStorage.setItem('planner.mplan.cap', caption);
    dlg.hidden = true;
    guard(async () => {
      await buildMonthPlan(state.anchor.getFullYear(), state.anchor.getMonth(), n, withWeekly, caption);
      await new Promise(r => setTimeout(r, 120));
      window.print();
    }, '계획표 만드는 중…');
  };
}

/** 월간 화면에서 인쇄를 누르면 이 창이 뜹니다 */
function openMonthPlan() {
  const a = state.anchor;
  $('#mp-note').textContent = `${a.getFullYear()}년 ${a.getMonth() + 1}월부터 한 달에 한 장씩 만듭니다.`;
  const wk = localStorage.getItem('planner.mplan.wk') !== '0';      // 기본은 '함께'
  $$('#mp-wk button').forEach(b => b.classList.toggle('on', (b.dataset.w === '1') === wk));
  $('#mp-cap').value = localStorage.getItem('planner.mplan.cap') || '';
  $('#mpdlg').hidden = false;
}
