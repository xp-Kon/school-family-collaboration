// 按学校时区算，不用浏览器本地时区
const schoolFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function schoolLocalInput(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const parts = schoolFormatter.formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}`;
}

export function schoolDate(value = new Date().toISOString()): string {
  return schoolLocalInput(value).slice(0, 10);
}

export function schoolDateTime(value: string | null): string {
  if (!value) return '未发生';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? `${schoolFormatter.format(date)}（北京时间）` : '时间不可识别';
}

// 补上秒和时区再回读比对，2 月 30 日会被挡
export function schoolInstant(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const instant = `${value}:00+08:00`;
  return schoolLocalInput(instant) === value ? instant : null;
}

export function validSchoolDate(value: string): boolean {
  return schoolInstant(`${value}T00:00`) !== null;
}
