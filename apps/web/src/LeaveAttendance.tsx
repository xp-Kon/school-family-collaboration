import type { NoticesProps } from './Notices';
import { Leaves } from './Leaves';
import { Attendance } from './Attendance';

export function LeaveAttendance({ section, ...props }: NoticesProps & { onAccessChanged: () => void; section: 'leaves' | 'attendance' }) {
  return <section aria-label="请假与考勤工作区" className="d3-workspace panel">
    <p className="info-strip">请假审批不等于实际到离校。考勤由独立观察记录，异常或矛盾先待核实，不作纪律标签。所有日期与时间均按学校当地时间（北京时间）。</p>
    {section === 'leaves' ? <Leaves {...props} /> : <Attendance {...props} />}
  </section>;
}
