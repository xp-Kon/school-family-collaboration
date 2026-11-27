import type { AttendanceKind, AttendanceSummary, AttendanceView, NotificationView, Receipt } from '../../../packages/contracts/src';
import { RichTextView } from './RichText';
import { attendanceNames, slotNames } from './AttendanceForms';
import { kindNames } from './ui';

const deliveryNames: Record<Receipt['delivery'], string> = { queued: '排队中', accepted: '消息已进入队列', suppressed: '未发送' };
const channelNames: Record<NonNullable<Receipt['channel']>, string> = { online: '在线', phone: '电话', paper: '纸面' };
const participationNames: Record<'yes' | 'no', string> = { yes: '同意参加', no: '不参加' };

function printDate(value: string): string {
  const parsed = new Date(`${value}T00:00:00+08:00`);
  if (Number.isNaN(parsed.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'long' }).format(parsed);
}

function printDateTime(value: string | null): string {
  if (!value) return '未设置';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' }).format(parsed);
}

function PrintHeading({ schoolName, title, lines }: { schoolName: string; title: string; lines: string[] }) {
  return <header className="print-head">
    <p className="eyebrow">{schoolName}</p>
    <h1>{title}</h1>
    {lines.map((line, index) => <p key={`${index}-${line}`}>{line}</p>)}
  </header>;
}

export function AttendancePrintSummary({ schoolName, classLabel, attendanceDate, summary, records }: {
  schoolName: string;
  classLabel: string;
  attendanceDate: string;
  summary: AttendanceSummary | null;
  records: AttendanceView[];
}) {
  return <article className="print-sheet">
    <PrintHeading schoolName={schoolName} title={summary ? '班级考勤汇总打印单' : '班级考勤记录打印单'} lines={[
      `班级：${classLabel}`,
      `考勤日期：${printDate(attendanceDate)}（北京时间）`,
      summary ? `汇总生成时间：${printDateTime(summary.calculatedAt)}` : '本单仅打印当前页考勤记录。',
    ]} />
    {summary && <table>
      <caption>考勤汇总计数</caption>
      <thead><tr><th scope="col">统计项目</th><th scope="col">数量</th></tr></thead>
      <tbody>
        {Object.entries(attendanceNames).map(([kind, name]) => <tr key={kind}>
          <th scope="row">{name}</th><td>{summary.counts[kind as AttendanceKind]}</td>
        </tr>)}
        <tr><th scope="row">待核实</th><td>{summary.pending}</td></tr>
        <tr><th scope="row">当前记录合计</th><td>{summary.total}</td></tr>
      </tbody>
    </table>}
    <table>
      <caption>当前页考勤记录（最多 20 条），可作线下核对单</caption>
      <thead><tr>
        <th scope="col">学生</th><th scope="col">时段</th><th scope="col">实际情况</th>
        <th scope="col">核实状态</th><th scope="col">发生时间</th><th scope="col">纸面核对</th>
      </tr></thead>
      <tbody>
        {records.map(record => <tr key={record.id}>
          <th scope="row">{record.studentName}</th>
          <td>{slotNames[record.slot]}</td>
          <td>{attendanceNames[record.kind]}</td>
          <td>{record.verification === 'pending' ? '待核实' : '已核实'}</td>
          <td>{printDateTime(record.occurredAt)}</td>
          <td className="print-check-box">□</td>
        </tr>)}
      </tbody>
    </table>
    {!records.length && <p>当前页没有考勤记录。没有记录不等于已到校或缺勤，请以线下核对结果为准。</p>}
    <p className="print-footnote">{summary ? '统计按当前记录（学生/日期/时段）计数，不是唯一学生人数；请假批准不计为到校。' : ''}本单仅作线下核对，不代表已完成点名认定。</p>
  </article>;
}

export function NoticePrintSummary({ notice, schoolName }: { notice: NotificationView; schoolName: string }) {
  return <article className="print-sheet">
    <PrintHeading schoolName={schoolName} title="班级通知打印单" lines={[
      `班级：${notice.className}`,
      `类型：${kindNames[notice.kind]}`,
      `截止时间：${printDateTime(notice.dueAt)}`,
      `发布教师：${notice.authorName}`,
    ]} />
    <h2>{notice.title}</h2>
    <div className="print-notice-body"><RichTextView text={notice.body} /></div>
    <table>
      <caption>回执情况（仅显示系统已有记录；“消息已进入队列”不代表真实送达）</caption>
      <thead><tr>
        <th scope="col">学生 / 监护人</th><th scope="col">消息状态</th><th scope="col">已读</th>
        <th scope="col">确认收到</th><th scope="col">参加意愿</th><th scope="col">登记渠道</th>
      </tr></thead>
      <tbody>
        {notice.recipients.map(row => <tr key={`${row.studentId}:${row.guardianId}`}>
          <th scope="row">{row.studentName}<small>{row.guardianName}</small></th>
          <td>{deliveryNames[row.delivery]}</td>
          <td>{row.readAt ? printDateTime(row.readAt) : '未读'}</td>
          <td>{notice.kind === 'information' ? '不适用' : row.receivedAt ? printDateTime(row.receivedAt) : '待确认'}</td>
          <td>{notice.kind !== 'action' ? '不适用' : row.participation ? participationNames[row.participation] : '未表达'}</td>
          <td>{row.channel ? channelNames[row.channel] : '暂无记录'}</td>
        </tr>)}
      </tbody>
    </table>
    {!notice.recipients.length && <p>当前没有回执记录。</p>}
    <p className="print-footnote">本单由网页内容生成，仅作线下核对与留档；系统未发送短信或拨打电话。</p>
  </article>;
}