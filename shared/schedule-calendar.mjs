// 国务院办公厅年度放假安排。放假区间含首尾，补班日期覆盖周末规则。
const calendar = {
  // https://www.forestry.gov.cn/c/www/szxx/594663.jhtml
  2025: {
    holidays: [['元旦', '01-01'], ['春节', '01-28', '02-04'], ['清明节', '04-04', '04-06'],
      ['劳动节', '05-01', '05-05'], ['端午节', '05-31', '06-02'], ['国庆节、中秋节', '10-01', '10-08']],
    makeup: ['01-26', '02-08', '04-27', '09-28', '10-11'],
  },
  // https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html
  2026: {
    holidays: [['元旦', '01-01', '01-03'], ['春节', '02-15', '02-23'], ['清明节', '04-04', '04-06'],
      ['劳动节', '05-01', '05-05'], ['端午节', '06-19', '06-21'], ['中秋节', '09-25', '09-27'], ['国庆节', '10-01', '10-07']],
    makeup: ['01-04', '02-14', '02-28', '05-09', '09-20', '10-10'],
  },
  // https://chinajob.mohrss.gov.cn/h5/c/2026-11-09/635850.shtml
  2027: {
    holidays: [['元旦', '01-01', '01-03'], ['春节', '02-05', '02-13'], ['清明节', '04-03', '04-05'],
      ['劳动节', '05-01', '05-05'], ['端午节', '06-09'], ['中秋节', '09-15'], ['国庆节', '10-01', '10-07']],
    makeup: ['01-31', '02-14', '05-08', '09-26', '10-09'],
  },
};

const beijing = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
export const localDay = (date = new Date()) => beijing.format(date);
const DAY = 86400000;
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);
const weekend = ms => [0, 6].includes(new Date(ms).getUTCDay());
const holidays = new Map();
const makeup = new Set();
const adjustments = new Map();
for (const [year, plan] of Object.entries(calendar)) {
  for (const [name, start, end = start] of plan.holidays) {
    const last = Date.parse(`${year}-${end}`);
    for (let ms = Date.parse(`${year}-${start}`); ms <= last; ms += DAY) {
      holidays.set(isoDay(ms), name);
      if (!weekend(ms)) adjustments.set(ms, -1);
    }
  }
  for (const date of plan.makeup) {
    const day = `${year}-${date}`;
    makeup.add(day);
    if (weekend(Date.parse(day))) adjustments.set(Date.parse(day), 1);
  }
}

export function calendarDay(day) {
  const holiday = holidays.get(day) || '';
  const work = makeup.has(day);
  return { holiday, makeup: work, rest: !work && (!!holiday || weekend(Date.parse(day))), known: Object.hasOwn(calendar, day.slice(0, 4)) };
}

// 完整周直接计 5 天，避免跨年长任务逐日遍历。
export function workdaysBetween(start, end) {
  const first = Date.parse(start), last = Date.parse(end);
  const length = (last - first) / DAY + 1;
  if (!(length > 0)) return 0;
  let count = Math.floor(length / 7) * 5;
  for (let i = 0; i < length % 7; i++) if (!weekend(first + i * DAY)) count++;
  for (const [ms, change] of adjustments) if (ms >= first && ms <= last) count += change;
  return count;
}

export function workdayEnd(start, count) {
  let low = Date.parse(start), high = Date.parse('9999-12-31');
  if (!Number.isSafeInteger(count) || count < 1 || count > workdaysBetween(start, '9999-12-31')) throw new Error('工作日工期超出可排期范围');
  high = Math.min(high, low + (Math.ceil((count + adjustments.size) / 5) * 7 - 1) * DAY);
  while (low < high) {
    const mid = low + Math.floor((high - low) / (2 * DAY)) * DAY;
    if (workdaysBetween(start, isoDay(mid)) < count) low = mid + DAY;
    else high = mid;
  }
  return isoDay(low);
}
