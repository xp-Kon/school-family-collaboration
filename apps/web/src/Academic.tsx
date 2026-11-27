import { useCallback, useId, useRef, useState } from 'react';
import type { AcademicTermList, AcademicTermView, TeachingGroupList, TeachingGroupView } from '../../../packages/contracts/src';
import { academicPolicy } from '../../../packages/contracts/src';
import type { NoticesProps } from './Notices';
import { useResource } from './api';
import { Modal } from './Modal';
import { dateOnly, ErrorPanel, Loading, schoolPath } from './ui';

const termStateNames = { active: '进行中', archived: '已归档' } as const;

// 容量与时间冲突都由服务端判定，页面只展示结果，不重试失败的写入
export function Academic({ session, membership, context, action, onUnauthorized, announce }: NoticesProps) {
  const prefix = useId();
  const teacher = membership.capability === 'teacher';
  const base = schoolPath(membership.schoolId);
  const terms = useResource<AcademicTermList>(`${base}/academic-terms`, onUnauthorized);
  const [termFilter, setTermFilter] = useState('');
  const groups = useResource<TeachingGroupList>(`${base}/teaching-groups${termFilter ? `?termId=${encodeURIComponent(termFilter)}` : ''}`, onUnauthorized);
  const [termName, setTermName] = useState('');
  const [termStart, setTermStart] = useState('');
  const [termEnd, setTermEnd] = useState('');
  const [termSubmitted, setTermSubmitted] = useState(false);
  const [termFormError, setTermFormError] = useState('');
  const [termErrorField, setTermErrorField] = useState<'' | 'name' | 'start' | 'end'>('');
  const [archiveTarget, setArchiveTarget] = useState<AcademicTermView | null>(null);
  const [groupTermId, setGroupTermId] = useState('');
  const [groupName, setGroupName] = useState('');
  const [groupSubject, setGroupSubject] = useState('');
  const [groupSubmitted, setGroupSubmitted] = useState(false);
  const [groupFormError, setGroupFormError] = useState('');
  const [groupErrorField, setGroupErrorField] = useState<'' | 'name' | 'subject'>('');
  const [selectedGroupId, setSelectedGroupId] = useState('');
  const [addIds, setAddIds] = useState<string[]>([]);
  const [removeIds, setRemoveIds] = useState<string[]>([]);
  const [removeArmed, setRemoveArmed] = useState(false);
  const [memberAction, setMemberAction] = useState<'add' | 'remove' | null>(null);
  const [memberNotice, setMemberNotice] = useState('');
  const [memberError, setMemberError] = useState('');
  const [memberErrorField, setMemberErrorField] = useState<'' | 'add' | 'remove'>('');
  const termNameRef = useRef<HTMLInputElement>(null);
  const termStartRef = useRef<HTMLInputElement>(null);
  const termEndRef = useRef<HTMLInputElement>(null);
  const groupNameRef = useRef<HTMLInputElement>(null);
  const groupSubjectRef = useRef<HTMLInputElement>(null);
  const addMembersRef = useRef<HTMLDivElement>(null);
  const candidateStudents = context.students.filter(student => membership.classIds.includes(student.classId));
  const activeTerms = terms.data?.items.filter(term => term.state === 'active') ?? [];
  const groupsList = groups.data?.items ?? [];
  const selectedGroup = groupsList.find(group => group.id === selectedGroupId) ?? null;
  const groupTermValue = groupTermId || activeTerms.find(term => term.id === termFilter)?.id || activeTerms[0]?.id || '';
  const closeArchive = useCallback(() => setArchiveTarget(null), []);
  const closeMembers = useCallback(() => {
    setSelectedGroupId(''); setAddIds([]); setRemoveIds([]); setRemoveArmed(false); setMemberNotice(''); setMemberError(''); setMemberErrorField('');
  }, []);

  function showTermError(field: 'name' | 'start' | 'end', message: string) {
    setTermErrorField(field);
    setTermFormError(message);
    ({ name: termNameRef, start: termStartRef, end: termEndRef })[field].current?.focus();
  }
  function showGroupError(field: 'name' | 'subject', message: string) {
    setGroupErrorField(field);
    setGroupFormError(message);
    ({ name: groupNameRef, subject: groupSubjectRef })[field].current?.focus();
  }
  function createTerm() {
    if (!termName.trim()) { showTermError('name', '请填写学期名称。'); return; }
    if (!termStart || !termEnd) { showTermError(termStart ? 'end' : 'start', '请选择开始日期与结束日期。'); return; }
    if (termEnd <= termStart) { showTermError('end', '结束日期必须晚于开始日期。'); return; }
    setTermFormError(''); setTermErrorField('');
    setTermSubmitted(true);
    action.run<AcademicTermView>({ path: `${base}/academic-terms`, csrf: session.csrfToken, label: '创建学期',
      body: { name: termName.trim(), startsOn: termStart, endsOn: termEnd },
      onSuccess: created => {
        setTermSubmitted(false);
        setTermName(''); setTermStart(''); setTermEnd('');
        terms.reload();
        announce(`学期“${created.name}”已创建，起止日期为 ${dateOnly(created.startsOn)} 至 ${dateOnly(created.endsOn)}。`);
      } });
  }
  function archiveTerm() {
    if (!archiveTarget) return;
    action.run<AcademicTermView>({ path: `${base}/academic-terms/${encodeURIComponent(archiveTarget.id)}/archive`, csrf: session.csrfToken, label: '归档学期',
      body: { expectedVersion: archiveTarget.version },
      onSuccess: archived => {
        setArchiveTarget(null);
        terms.reload(); groups.reload();
        announce(`学期“${archived.name}”已归档。归档只改变状态，历史与已有教学班不会被删除。`);
      } });
  }
  function createGroup() {
    if (!groupTermValue) { setGroupFormError('请先选择一个进行中的学期。'); setGroupErrorField(''); return; }
    if (!groupName.trim() || !groupSubject.trim()) {
      const field = groupName.trim() ? 'subject' : 'name';
      showGroupError(field, '请填写教学班名称与科目。');
      return;
    }
    setGroupFormError(''); setGroupErrorField('');
    setGroupSubmitted(true);
    action.run<TeachingGroupView>({ path: `${base}/teaching-groups`, csrf: session.csrfToken, label: '创建教学班',
      body: { termId: groupTermValue, name: groupName.trim(), subject: groupSubject.trim() },
      onSuccess: created => {
        setGroupSubmitted(false);
        setGroupName(''); setGroupSubject('');
        groups.reload();
        announce(`教学班“${created.name}”已创建，当前有 ${created.memberCount} 名成员；可以继续批量添加学生。`);
      } });
  }
  function openMembers(group: TeachingGroupView) {
    setSelectedGroupId(group.id);
    setAddIds([]); setRemoveIds([]); setRemoveArmed(false); setMemberAction(null); setMemberNotice(''); setMemberError(''); setMemberErrorField('');
  }
  function addMembers() {
    if (!selectedGroup) return;
    const studentIds = addIds;
    if (!studentIds.length) {
      setMemberErrorField('add');
      setMemberError('请至少勾选一名学生。');
      addMembersRef.current?.focus();
      return;
    }
    if (studentIds.length > academicPolicy.maxMemberBatch) { setMemberErrorField('add'); setMemberError(`一次最多 ${academicPolicy.maxMemberBatch} 名学生，请分批添加。`); return; }
    setMemberError(''); setMemberErrorField(''); setMemberNotice(''); setMemberAction('add');
    action.run<TeachingGroupView>({ path: `${base}/teaching-groups/${encodeURIComponent(selectedGroup.id)}/members`, csrf: session.csrfToken, label: '添加成员',
      body: { studentIds },
      onSuccess: view => {
        setAddIds([]);
        setMemberNotice(`添加完成：当前成员 ${view.memberCount} 人。已是成员的学生不会重复添加。`);
        groups.reload();
        announce(`教学班“${view.name}”成员已更新：当前 ${view.memberCount} 人。`);
      } });
  }
  function removeMembers() {
    if (!selectedGroup) return;
    if (!removeIds.length) { setMemberErrorField('remove'); setMemberError('请先勾选要移除的学生。'); return; }
    if (removeIds.length > academicPolicy.maxMemberBatch) { setMemberErrorField('remove'); setMemberError(`一次最多移除 ${academicPolicy.maxMemberBatch} 个学生，请分批操作。`); return; }
    setMemberError(''); setMemberErrorField(''); setMemberNotice(''); setMemberAction('remove');
    action.run<TeachingGroupView>({ path: `${base}/teaching-groups/${encodeURIComponent(selectedGroup.id)}/members/remove`, csrf: session.csrfToken, label: '移除成员',
      body: { studentIds: removeIds },
      onSuccess: view => {
        setRemoveIds([]); setRemoveArmed(false);
        setMemberNotice(`移除完成：当前成员 ${view.memberCount} 人。不在班内的学生会被忽略。`);
        groups.reload();
        announce(`教学班“${view.name}”成员已更新：当前 ${view.memberCount} 人。`);
      } });
  }
  function memberFailureText(verb: string) {
    if (action.error?.status === 404) return `${verb}未完成：有学生已离校或不属于本校，整批请求已被拒绝，没有写入任何成员。请核对后重新提交。`;
    if (action.error?.status === 400) return `${verb}未完成：学生选择或数量不符合要求（一次 1–${academicPolicy.maxMemberBatch} 个）。请核对后重新提交。`;
    if (action.error?.status === 409) return `${verb}未完成：教学班或成员状态已变化，请刷新后重新核对。`;
    return `${verb}未完成：${action.error?.message ?? '服务未能完成请求。'}`;
  }

  return <section className="panel">
    <div className="info-strip info-strip-stack">
      <p>学期用于组织走班教学；学期从开始日期当天起算，到结束日期当天开始前结束，所以结束日可以与下一学期开始日相同，但同一学校的学期之间不能有任何重叠。归档只改变状态，不删除历史。</p>
      {teacher && <p>教学班必须属于进行中的学期，由带班教师管理花名册；学生可以来自不同行政班。一次可勾选最多 {academicPolicy.maxMemberBatch} 名学生加入，已是成员的学生不会重复添加。</p>}
    </div>

    <div className="section-heading"><div><span className="eyebrow">学期</span><h3>本校学期</h3></div></div>
    {terms.loading && <Loading />}
    {terms.error && <ErrorPanel error={terms.error} retry={terms.reload} />}
    {terms.data && !!terms.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="本校学期列表">
      <table><caption>按开始日期排列</caption><thead><tr><th scope="col">名称</th><th scope="col">起止日期</th><th scope="col">状态</th>{teacher && <th scope="col">操作</th>}</tr></thead><tbody>
        {terms.data.items.map(term => <tr key={term.id}>
          <th scope="row">{term.name}</th>
          <td>{dateOnly(term.startsOn)} 至 {dateOnly(term.endsOn)}</td>
          <td><span className={`badge ${term.state === 'active' ? 'published' : 'withdrawn'}`}>{termStateNames[term.state]}</span></td>
          {teacher && <td>{term.canArchive ? <button type="button" className="secondary" disabled={action.locked} aria-label={`归档学期：${term.name}`} onClick={() => setArchiveTarget(term)}>归档</button> : '无可用操作'}</td>}
        </tr>)}
      </tbody></table>
    </div>}
    {terms.data && !terms.data.items.length && <div className="empty-state compact"><h3>还没有学期</h3><p>{teacher ? '先创建本学期，再按学期组织教学班。' : '教师创建学期后会显示在这里。'}</p></div>}

    <Modal open={!!archiveTarget} title="归档学期" onClose={closeArchive}>
      {archiveTarget && <form onSubmit={event => { event.preventDefault(); archiveTerm(); }}>
        <h3>归档学期：{archiveTarget.name}</h3>
        <p>归档后该学期变为“已归档”，不能再创建新的教学班；已有教学班与成员记录保留，不会被删除。</p>
        <fieldset disabled={action.locked}><div className="button-row"><button type="submit" className="danger-quiet">确认归档</button><button type="button" className="secondary" onClick={closeArchive}>取消归档</button></div></fieldset>
      </form>}
    </Modal>

    {teacher && <form className="confirmation" onSubmit={event => { event.preventDefault(); createTerm(); }}>
      <h3>创建学期</h3>
      <fieldset disabled={action.locked}>
        <label htmlFor={`${prefix}-term-name`}>学期名称</label>
        <input id={`${prefix}-term-name`} ref={termNameRef} required maxLength={academicPolicy.maxNameLength} value={termName} onChange={event => { setTermName(event.target.value); setTermSubmitted(false); setTermFormError(''); setTermErrorField(''); }} placeholder="例如：2029 春季学期" aria-invalid={termErrorField === 'name'} aria-describedby={termErrorField === 'name' ? `${prefix}-term-error` : undefined} />
        <div className="form-grid">
          <div><label htmlFor={`${prefix}-term-start`}>开始日期</label><input id={`${prefix}-term-start`} ref={termStartRef} type="date" required value={termStart} onChange={event => { setTermStart(event.target.value); setTermSubmitted(false); setTermFormError(''); setTermErrorField(''); }} aria-invalid={termErrorField === 'start'} aria-describedby={termErrorField === 'start' ? `${prefix}-term-error` : undefined} /></div>
          <div>
            <label htmlFor={`${prefix}-term-end`}>结束日期</label>
            <div className="field-with-action">
              <input id={`${prefix}-term-end`} ref={termEndRef} type="date" required value={termEnd} onChange={event => { setTermEnd(event.target.value); setTermSubmitted(false); setTermFormError(''); setTermErrorField(''); }} aria-invalid={termErrorField === 'end'} aria-describedby={termErrorField === 'end' ? `${prefix}-term-error` : undefined} />
              <button type="submit">创建学期</button>
            </div>
          </div>
        </div>
        <small className="field-help">结束日可以与下一学期开始日相同；只相隔一天或完全相同的起止日期不行，学期之间不能有任何重叠。</small>
        {termFormError && <p id={`${prefix}-term-error`} role="alert" className="form-error">{termFormError}</p>}
        {termSubmitted && action.error && <p role="alert" className="form-error">{action.error.status === 409 ? '该学期与已有学期的时间重叠，系统已拒绝。结束日可以与下一学期开始日相同，但学期之间不能有任何重叠；请调整日期后重新提交。' : `创建未完成：${action.error.message}`}</p>}
      </fieldset>
    </form>}

    <div className="section-heading"><div><span className="eyebrow">教学班</span><h3>按学期组织的教学班</h3></div></div>
    <div className="toolbar"><label htmlFor={`${prefix}-term-filter`}>按学期筛选</label><select id={`${prefix}-term-filter`} value={termFilter} onChange={event => { setTermFilter(event.target.value); setSelectedGroupId(''); setMemberNotice(''); setMemberError(''); }}>
      <option value="">全部学期</option>
      {(terms.data?.items ?? []).map(term => <option key={term.id} value={term.id}>{term.name}（{termStateNames[term.state]}）</option>)}
    </select></div>
    {groups.loading && <Loading />}
    {groups.error && <ErrorPanel error={groups.error} retry={groups.reload} />}
    {groups.data && !!groups.data.items.length && <div className="table-scroll" tabIndex={0} role="region" aria-label="教学班列表">
      <table><caption>当前可见的教学班；成员数为当前花名册人数</caption><thead><tr><th scope="col">教学班</th><th scope="col">学期</th><th scope="col">科目</th><th scope="col">带班教师</th><th scope="col">成员</th>{teacher && <th scope="col">操作</th>}</tr></thead><tbody>
        {groups.data.items.map(group => <tr key={group.id}>
          <th scope="row">{group.name}</th><td>{group.termName}</td><td>{group.subject}</td><td>{group.teacherName}</td><td>共 {group.memberCount} 人</td>
          {teacher && <td>{group.canManage ? <button type="button" className="secondary" disabled={action.locked} aria-label={`管理成员：${group.name}`} onClick={() => openMembers(group)}>管理成员</button> : '由带班教师管理'}</td>}
        </tr>)}
      </tbody></table>
    </div>}
    {groups.data && !groups.data.items.length && <div className="empty-state compact"><h3>暂无教学班</h3><p>{teacher && activeTerms.length ? '选择进行中的学期并创建教学班。' : '教师创建教学班后会显示在这里。'}</p></div>}

    {teacher && activeTerms.length > 0 && <form className="confirmation" onSubmit={event => { event.preventDefault(); createGroup(); }}>
      <h3>创建教学班</h3>
      <fieldset disabled={action.locked}>
        <div className="form-grid">
          <div><label htmlFor={`${prefix}-group-term`}>所属学期</label><select id={`${prefix}-group-term`} required value={groupTermValue} onChange={event => { setGroupTermId(event.target.value); setGroupSubmitted(false); }}>{activeTerms.map(term => <option key={term.id} value={term.id}>{term.name}</option>)}</select></div>
          <div><label htmlFor={`${prefix}-group-name`}>教学班名称</label><input id={`${prefix}-group-name`} ref={groupNameRef} required maxLength={academicPolicy.maxNameLength} value={groupName} onChange={event => { setGroupName(event.target.value); setGroupSubmitted(false); setGroupFormError(''); setGroupErrorField(''); }} placeholder="例如：三年级数学走班 A" aria-invalid={groupErrorField === 'name'} aria-describedby={groupErrorField === 'name' ? `${prefix}-group-error` : undefined} /></div>
        </div>
        <label htmlFor={`${prefix}-group-subject`}>科目</label>
        <div className="field-with-action">
          <input id={`${prefix}-group-subject`} ref={groupSubjectRef} required maxLength={academicPolicy.maxSubjectLength} value={groupSubject} onChange={event => { setGroupSubject(event.target.value); setGroupSubmitted(false); setGroupFormError(''); setGroupErrorField(''); }} placeholder="例如：数学" aria-invalid={groupErrorField === 'subject'} aria-describedby={groupErrorField === 'subject' ? `${prefix}-group-error` : undefined} />
          <button type="submit">创建教学班</button>
        </div>
        {groupFormError && <p id={`${prefix}-group-error`} role="alert" className="form-error">{groupFormError}</p>}
        {groupSubmitted && action.error && <p role="alert" className="form-error">{action.error.status === 409 ? '创建未完成：同一学期内已有同名教学班，或所选学期已归档。请核对后重新提交。' : `创建未完成：${action.error.message}`}</p>}
      </fieldset>
    </form>}
    {teacher && !activeTerms.length && <p className="info-strip">当前没有进行中的学期，暂时不能创建教学班；可以先创建学期或等待新学年。</p>}

    <Modal open={!!selectedGroupId} title="教学班成员管理" onClose={closeMembers} size="large">
      {memberNotice && <div className="success-strip" role="status">{memberNotice}</div>}
      {selectedGroup && <form onSubmit={event => { event.preventDefault(); addMembers(); }}>
        <h3>成员管理：{selectedGroup.name}</h3>
        <p>{selectedGroup.termName} · {selectedGroup.subject} · 带班教师 {selectedGroup.teacherName}</p>
        <div className="section-heading"><div><h4>当前成员：{selectedGroup.memberCount} 人</h4></div><button type="button" className="danger-quiet" disabled={action.locked || !removeIds.length} onClick={() => { if (!removeArmed) { setRemoveArmed(true); return; } removeMembers(); }}>{removeArmed ? `确认移除 ${removeIds.length} 名学生` : '批量移除选中成员'}</button></div>
        {selectedGroup.members.length ? <ul className="privacy-items">{selectedGroup.members.map(member => {
          const className = context.students.find(student => student.id === member.studentId)?.className;
          return <li key={member.studentId}><label className="check-label"><input type="checkbox" checked={removeIds.includes(member.studentId)} onChange={event => { setRemoveArmed(false); setRemoveIds(ids => event.target.checked ? [...ids, member.studentId] : ids.filter(id => id !== member.studentId)); }} />{member.studentName}{className ? ` · ${className}` : ''}</label></li>;
        })}</ul> : <p className="field-help">花名册还是空的，可以添加学生。</p>}
        <fieldset disabled={action.locked}>
          <div ref={addMembersRef} tabIndex={-1} role="group" aria-labelledby={`${prefix}-add-legend`} aria-invalid={memberErrorField === 'add'} aria-describedby={memberError ? `${prefix}-member-error` : undefined}>
            <p id={`${prefix}-add-legend`}><strong>添加学生（可多选）</strong></p>
            {candidateStudents.some(student => !selectedGroup.members.some(member => member.studentId === student.id))
              ? <ul className="privacy-items">{candidateStudents.filter(student => !selectedGroup.members.some(member => member.studentId === student.id)).map(student => <li key={student.id}><label className="check-label"><input type="checkbox" checked={addIds.includes(student.id)} onChange={event => setAddIds(ids => event.target.checked ? [...ids, student.id] : ids.filter(id => id !== student.id))} />{student.name} · {student.className}</label></li>)}</ul>
              : <p className="field-help">本校范围内的学生都已是成员，暂无可添加的学生。</p>}
          </div>
          <small className="field-help">一次最多添加 {academicPolicy.maxMemberBatch} 名学生；已是成员的学生不会重复添加。学生可以来自不同行政班。</small>
          {memberError && <p id={`${prefix}-member-error`} role="alert" className="form-error">{memberError}</p>}
          {memberAction && action.error && <p role="alert" className="form-error">{memberFailureText(memberAction === 'add' ? '添加' : '移除')}</p>}
          <div className="button-row"><button type="submit">添加成员</button></div>
        </fieldset>
        {removeArmed && <p className="info-strip" role="status">移除后这些学生立即失去该教学班权限；再点一次按钮确认，切换勾选或关闭成员管理都会取消。</p>}
      </form>}
    </Modal>
  </section>;
}