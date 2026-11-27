/** 只给教师选择器用的组织信息，不含联系方式和学生数据 */
export interface SchoolTeacher {
  id: string;
  displayName: string;
}

export interface SchoolTeacherRoster {
  items: SchoolTeacher[];
}