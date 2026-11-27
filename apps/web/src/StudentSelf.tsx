import type {
  StudentWorkspaceAttendance, StudentWorkspaceNotice, StudentWorkspaceView,
} from '../../../packages/contracts/src';
import { stageGradeLabel, type Stage } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { schoolDateTime } from './schoolTime';
import { ErrorPanel, Loading, schoolPath } from './ui';

const attendanceKindNames: Record<string, string> = {
  arrived: '到校', departed: '离校', absent: '缺勤', late: '迟到', missing_record: '记录待补',
};
const slotNames: Record<StudentWorkspaceAttendance['slot'], string> = { morning: '上午', afternoon: '下午' };
const verificationNames: Record<StudentWorkspaceAttendance['verification'], string> = {
  pending: '待核实', verified: '已核实',
};
const growthKindNames: Record<string, string> = {
  work: '作品', participation: '参与', student_voice: '我的表达', teacher_feedback: '老师反馈', stage_review: '阶段回顾',
};
const aidCategoryNames: Record<string, string> = {
  meal: '餐费', transport: '交通', materials: '学习用品', activity_fee: '活动费', other: '其他',
};
const aidStatusNames: Record<string, string> = {
  submitted: '已提交', reviewing: '正在了解', needs_supplement: '待补充材料', approved: '已通过', declined: '未通过', appealed: '已申请复核',
};
const noticeKindNames: Record<StudentWorkspaceNotice['kind'], string> = {
  information: '通知', receipt: '需回执', action: '需办理',
};

const schoolDateLabel = (value: string) => new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', dateStyle: 'long',
}).format(new Date(`${value.slice(0, 10)}T00:00:00+08:00`));

const scoreLabel = (score: number | null) => score === null ? '尚未公布' : `${score} 分`;

// 学生本人视角只读，不加载同学或其他家庭的数据
export function StudentSelf({ membership, onUnauthorized }: NoticesProps) {
  const view = useResource<StudentWorkspaceView>(
    `${schoolPath(membership.schoolId)}/student-self/workspace`, onUnauthorized);
  const data = view.data;
  const guardians = data?.guardians ?? [];
  const hasVerified = guardians.some(item => item.verified);
  return <section className="panel">
    <div className="info-strip">
      <p>这一页是只读的，只显示你本人的在校信息、考勤、作业成绩、成长记录、资助申请和本班通知，不显示同学或其他家庭的信息。需要补充或更正时，请联系学校。</p>
    </div>
    {view.loading && <Loading />}
    {view.error && <ErrorPanel error={view.error} retry={view.reload} />}

    <div className="section-heading"><div><span className="eyebrow">学籍信息</span><h3>我的在校信息</h3></div></div>
    {data && <div className="table-scroll" tabIndex={0} role="region" aria-label="我的学籍信息"><table>
      <caption>本人学籍与所在班级</caption>
      <tbody>
        <tr><th scope="row">姓名</th><td>{data.student.name}</td></tr>
        <tr><th scope="row">班级</th><td>{data.student.className}</td></tr>
        <tr><th scope="row">学段年级</th><td>{stageGradeLabel(data.student.stage as Stage, data.student.grade)}</td></tr>
        <tr><th scope="row">学校</th><td>{membership.schoolName}</td></tr>
      </tbody>
    </table></div>}

    {data && <div className="section-heading"><div><span className="eyebrow">监护关系</span><h4>已核验的监护人</h4></div></div>}
    {data && !!guardians.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="我的监护人关系"><table>
      <caption>仅显示与你本人相关的监护关系；未核验的关系不授予家长访问权限</caption>
      <thead><tr><th scope="col">姓名</th><th scope="col">已核验</th></tr></thead>
      <tbody>{guardians.map((item, index) => <tr key={`${item.displayName}-${index}`}><th scope="row">{item.displayName}</th><td>{item.verified ? '已核验' : '待核验'}</td></tr>)}</tbody>
    </table></div>}
    {data && !hasVerified && <div className="empty-state compact"><h4>暂无已核验的监护人关系</h4><p>学校核验通过后会显示在这里。</p></div>}

    {data && <div className="section-heading"><div><span className="eyebrow">考勤</span><h4>我的考勤</h4></div></div>}
    {data && (data.attendance.length
      ? <div className="table-scroll" tabIndex={0} role="region" aria-label="我的考勤记录"><table>
        <caption>最近 30 天的到校与离校记录，按日期从近到远排列</caption>
        <thead><tr><th scope="col">日期</th><th scope="col">时段</th><th scope="col">情况</th><th scope="col">核实</th><th scope="col">发生时间</th></tr></thead>
        <tbody>{data.attendance.map(item => <tr key={item.id}>
          <th scope="row">{schoolDateLabel(item.attendanceDate)}</th>
          <td>{slotNames[item.slot]}</td>
          <td>{attendanceKindNames[item.kind] ?? item.kind}</td>
          <td>{verificationNames[item.verification]}</td>
          <td><small>{schoolDateTime(item.occurredAt)}</small></td>
        </tr>)}</tbody>
      </table></div>
      : <div className="empty-state compact"><h4>暂无考勤记录</h4><p>最近 30 天的到校与离校记录会显示在这里。</p></div>)}

    {data && <div className="section-heading"><div><span className="eyebrow">作业</span><h4>本班作业与我的成绩</h4></div></div>}
    {data && (data.homework.length
      ? <div className="table-scroll" tabIndex={0} role="region" aria-label="本班作业与我的成绩"><table>
        <caption>本班已发布的作业，只显示你本人的成绩和老师留言</caption>
        <thead><tr><th scope="col">科目</th><th scope="col">作业</th><th scope="col">开始</th><th scope="col">截止</th><th scope="col">我的成绩</th><th scope="col">老师留言</th></tr></thead>
        <tbody>{data.homework.map(item => <tr key={item.assignmentId}>
          <td>{item.subject}</td>
          <th scope="row">{item.title}</th>
          <td>{schoolDateLabel(item.dueFrom)}</td>
          <td>{schoolDateLabel(item.dueTo)}</td>
          <td>{scoreLabel(item.score)}</td>
          <td>{item.comment ?? '—'}</td>
        </tr>)}</tbody>
      </table></div>
      : <div className="empty-state compact"><h4>暂无作业</h4><p>老师发布本班作业后会显示在这里，并只标出你自己的成绩。</p></div>)}

    {data && <div className="section-heading"><div><span className="eyebrow">成长</span><h4>我的成长记录</h4></div></div>}
    {data && (data.growth.length
      ? <div className="table-scroll" tabIndex={0} role="region" aria-label="我的成长记录"><table>
        <caption>按发生时间从近到远排列，只读展示</caption>
        <thead><tr><th scope="col">时间</th><th scope="col">类型</th><th scope="col">标题</th><th scope="col">内容</th></tr></thead>
        <tbody>{data.growth.map(item => <tr key={item.id}>
          <th scope="row">{schoolDateTime(item.occurredAt)}</th>
          <td>{growthKindNames[item.kind] ?? item.kind}</td>
          <td>{item.title}</td>
          <td>{item.summary}</td>
        </tr>)}</tbody>
      </table></div>
      : <div className="empty-state compact"><h4>暂无成长记录</h4><p>老师记录你的成长片段后会显示在这里。</p></div>)}

    {data && <div className="section-heading"><div><span className="eyebrow">资助</span><h4>我的资助申请</h4></div></div>}
    {data && (data.aid.length
      ? <div className="table-scroll" tabIndex={0} role="region" aria-label="我的资助申请"><table>
        <caption>只显示你本人提交的申请和当前进展</caption>
        <thead><tr><th scope="col">提交时间</th><th scope="col">类别</th><th scope="col">说明</th><th scope="col">进展</th></tr></thead>
        <tbody>{data.aid.map(item => <tr key={item.id}>
          <th scope="row">{schoolDateTime(item.createdAt)}</th>
          <td>{aidCategoryNames[item.category] ?? item.category}</td>
          <td>{item.summary}</td>
          <td>{aidStatusNames[item.status] ?? item.status}</td>
        </tr>)}</tbody>
      </table></div>
      : <div className="empty-state compact"><h4>暂无资助申请</h4><p>你提交资助申请后会显示在这里。</p></div>)}

    {data && <div className="section-heading"><div><span className="eyebrow">通知</span><h4>本班通知</h4></div></div>}
    {data && (data.notices.length
      ? <div className="table-scroll" tabIndex={0} role="region" aria-label="本班通知"><table>
        <caption>本班已发布的通知，只显示标题和时间，不显示正文和回执</caption>
        <thead><tr><th scope="col">发布时间</th><th scope="col">类型</th><th scope="col">标题</th><th scope="col">截止时间</th></tr></thead>
        <tbody>{data.notices.map(item => <tr key={item.id}>
          <th scope="row">{schoolDateTime(item.createdAt)}</th>
          <td>{noticeKindNames[item.kind]}</td>
          <td>{item.title}</td>
          <td>{item.dueAt ? schoolDateTime(item.dueAt) : '—'}</td>
        </tr>)}</tbody>
      </table></div>
      : <div className="empty-state compact"><h4>暂无通知</h4><p>本班发布通知后会显示在这里。</p></div>)}

    {data?.truncated && <p className="field-help">内容较多，每一部分只显示最近的 20 条。</p>}
  </section>;
}