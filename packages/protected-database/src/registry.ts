import { seedIds } from '../../contracts/src/index.js';
import { protectedSeedIds as ids, type ProtectedActorKey, type ProtectedRole } from '../../contracts/src/protected.js';

// 独立的一套合成身份，不与 Core 的成员和身份同步
export const protectedActors: { id: string; key: ProtectedActorKey; name: string; role: ProtectedRole; school: string; schoolName: string; student: string | null; receive: boolean; manage: boolean }[] = [
  { id: ids.studentActorA, key: 'student-a', name: '林小禾', role: 'student', school: seedIds.schoolA, schoolName: '晨光实验学校', student: seedIds.studentA, receive: false, manage: false },
  { id: ids.studentActorB, key: 'student-b', name: '赵小溪', role: 'student', school: seedIds.schoolB, schoolName: '远山学校', student: seedIds.studentB, receive: false, manage: false },
  { id: ids.protectorA, key: 'protector-a', name: '保护专员甲', role: 'protector', school: seedIds.schoolA, schoolName: '晨光实验学校', student: null, receive: true, manage: true },
  { id: ids.protectorA2, key: 'protector-a2', name: '保护专员乙', role: 'protector', school: seedIds.schoolA, schoolName: '晨光实验学校', student: null, receive: true, manage: true },
  { id: ids.readerA, key: 'protector-reader-a', name: '个案协助人员', role: 'protector', school: seedIds.schoolA, schoolName: '晨光实验学校', student: null, receive: false, manage: false },
  { id: ids.protectorB, key: 'protector-b', name: '远山保护专员', role: 'protector', school: seedIds.schoolB, schoolName: '远山学校', student: null, receive: true, manage: true },
];
export const involvedReferences = [
  { id: ids.teacherA, name: '陈老师', school: seedIds.schoolA },
  { id: ids.guardianA, name: '林家长', school: seedIds.schoolA },
];
