# 家校共育协作平台

> 面向普通中小学的家校协同与受保护数据隔离平台。围绕“事实记录 — 共同理解 — 行动安排 — 执行反馈 — 复核更正”的闭环，把通知回执、请假考勤、预约沟通、学生支持、隐私治理和保密求助放进同一套可审计的协作流程中。

> [!IMPORTANT]
> 本项目当前是**本地合成数据研发原型**，不是可直接上线的生产系统。代码会主动拒绝 `NODE_ENV=production`，不包含真实短信、邮件、电话、OIDC、Docker/TLS 或生产级备份方案。演示数据中的人物、学校、班级均为虚构。
>
> 公开静态演示（合成数据）：https://xp-kon.github.io/school-family-collaboration/

## 目录

- [项目简介](#项目简介)
- [核心能力](#核心能力)
- [系统架构](#系统架构)
- [技术栈](#技术栈)
- [快速开始](#快速开始)
- [演示账号](#演示账号)
- [常用命令](#常用命令)
- [测试与质量门禁](#测试与质量门禁)
- [项目结构](#项目结构)
- [API 概览](#api-概览)
- [安全与隐私设计](#安全与隐私设计)
- [已知边界](#已知边界)
- [AI 使用说明](#ai-使用说明)
- [许可证](#许可证)

## 项目简介

平台面向中国大陆普通中小学的多校、多学段场景，核心目标不是“无限监控”或“风险画像”，而是让教师、家长、学生和学校管理人员围绕具体学生的具体需要，形成可追溯、可复核、可更正的协作记录。

系统同时处理两类数据：

- **Core 域**：通知与回执、请假考勤、预约与行动、作业反馈、活动、健康、成长、资助、治理、隐私权利、导入导出等日常家校业务。
- **Protected 域**：学生保密求助。使用独立进程、独立数据库、独立会话 Cookie 和独立身份注册表，与 Core 域物理隔离；保护人员必须有明确接收或授权后才能读取案件正文。

## 核心能力

### 角色与能力

| 角色 | 能力映射 | 典型职责 |
|---|---|---|
| 教师 | `teacher` | 通知草稿/审核/发布、回执统计、请假审批、考勤核实、预约会后行动、作业反馈、关系变更、导出、举报处置 |
| 监护人 | `guardian` | 查看通知并回执、请假、预约、查看作业与成长记录、隐私申请、内容举报、邀请与关系核验 |
| 学生 | `student` | 查看本人在校信息；在 Protected 域提交和查看自己的保密求助 |
| 学校管理员 | `teacher` | 全校成员、年级、班级、邀请争议管理；教师能力按全校范围生效 |
| 年级负责人 | `teacher` | 教师能力限定在被分配的学段/年级 |
| 校医与心理 | `health_worker` | 全校健康交接记录与名单上下文，无教学写权限 |
| 家委会 | `guardian` | 监护人能力，仍以已核验的监护关系为准 |

同一自然人可同时拥有教师与监护人能力，登录后通过 `X-Acting-Capability` 在两种有效关系之间切换。

### 功能模块

前端目前提供 **28 个页签**，按角色动态显示：

- **通用协作**：我的今天、通知协作、关系与权限、请假申请、实际考勤、预约时段、我的预约与行动、作业与反馈、活动与课后服务、健康与生活、成长记录、资助申请、治理与共建、隐私与记录、制度问答、学期与教学班。
- **教师专属**：关系变更、未关闭事项、信息导出、信息权利处理、内容举报处理、内容保护复核、名单导入、工作概览。
- **角色专属**：隐私申请与我的举报（监护人）、学校管理（学校管理员）、我的在校信息（学生）、支持计划独立入口。
- **保密求助**：学生提交/补充/申诉；保护人员待接收队列、明确接收、记录、复核、回应、权限授予与撤回、身份访问审计。

重点能力包括：

- **通知协作**：草稿、审核、发布、修订、撤回、回执、讨论、附件、提醒偏好、模拟派发与失效流。
- **请假与考勤**：请假申请、审批、销假、实际考勤、更正、跟进事项。
- **预约与行动**：可预约时段、预约、会后记录、行动项、回应、复核与申诉。
- **关系与支持**：监护关系核验、邀请争议、关系变更与交接、学生支持计划的目标/行动/观察/解释/复核。
- **隐私治理**：信息权利申请、处理活动台账、同意与保留策略、受控导出/导入、审计哈希链。
- **学生发展**：作业与学业反馈、成绩导入、活动与课后服务、健康与生活、成长记录、资助与公平支持、治理与共建。
- **洞察与审计**：作业负担洞察、协商预算、冲突复核、关系图、规则沙箱、工作概览、打印视图与无障碍自检。

## 系统架构

```mermaid
graph TD
  Browser[浏览器 / React SPA] -->|/v1/*| Core[Core API :3000]
  Browser -->|/protected/v1/*| Protected[Protected API :3002]
  Core --> CoreDB[(Core PostgreSQL :55432)]
  Protected --> ProtectedDB[(Protected PostgreSQL :55433)]
  Core -->|同事务写 Outbox| CoreDB
  Worker[Worker / Outbox 消费] --> CoreDB
  Protected -->|独立审计与 Outbox| ProtectedDB
  Web[Vite Web :5173] --- Browser
```

| 组件 | 职责 | 默认端口 |
|---|---|---|
| Web | React SPA；Vite 代理 `/v1` 到 Core、`/protected/v1` 到 Protected | `5173` |
| Core API | NestJS 模块化单体，38 个控制器，承载日常家校业务 | `3000` |
| Protected API | 独立保密求助域，19 条路由 | `3002` |
| Worker | Outbox 派发、通知收件人、请假模拟投递、内容保护扫描、幂等键清理 | 无监听 |
| PostgreSQL（Core） | 76 张业务表，按学校启用 RLS | `55432` |
| PostgreSQL（Protected） | 10 张表，独立数据库与运行角色 | `55433` |

关键设计：

- **模块化单体**：Core API 在一个进程内按业务域拆控制器与服务，降低本地研发和验收成本。
- **受保护域物理隔离**：Protected 使用独立进程、独立数据库、独立 Cookie、独立身份注册表；启动时拒绝跨域数据库连接和错误角色。
- **学校级租户隔离**：业务表主键统一为 `(school_id, id)`，跨表使用复合外键，RLS 与 `app.school_id` 双重约束。
- **审计与事件同事务**：业务写入、审计事件和 Outbox 元数据在同一事务内提交；Outbox 不保存正文。
- **权限每次重算**：以数据库当前关系为准；关系撤销、离职、停用后，旧会话的新请求立即失效。

## 技术栈

| 层次 | 技术 |
|---|---|
| 运行时 | Node.js `>=24.0.0 <25` |
| 语言 | TypeScript 5.9、JavaScript、SQL、CSS、HTML |
| 后端 | NestJS 12.5、Express、Helmet、cookie-parser、Zod 4 |
| 前端 | React 19.3、Vite 8.3、TipTap 3.35 |
| 数据库 | PostgreSQL 17.11（`embedded-postgres`，开发/测试自动拉起） |
| 数据访问 | 参数化 SQL、显式迁移，无 ORM |
| 测试 | Node.js 测试运行器 + 真实 PostgreSQL 集成测试；Playwright 1.65 浏览器验收 |

## 快速开始

### 环境要求

- Node.js `>=24.0.0 <25`
- npm（仓库包含 `package-lock.json`）
- Windows x64 已验证；Linux/macOS 理论可用但未验证
- 首次运行需要联网安装 npm 依赖和 Playwright Chromium

### 安装

```bash
npm install
npx playwright install chromium   # 仅浏览器验收需要
```

### 启动本地开发环境

```bash
npm run dev
```

该命令会依次完成：

1. 编译后端到 `dist/`；
2. 启动 Core 与 Protected 两个 embedded PostgreSQL 集群；
3. 执行迁移并写入全功能演示数据；
4. 启动 Core API `3000`、Protected API `3002`、Worker 和 Vite `5173`。

访问 <http://127.0.0.1:5173>。所有服务仅监听 `127.0.0.1`。

> 不要用 `| head` 等管道截断 `npm run dev` 的输出，可能触发 SIGPIPE 终止整个开发进程。后端修改需重启，Web 修改支持热更新。

### 重新灌入演示数据

对已经运行的开发库补数据，不会重启数据库：

```bash
npm run seed:demo
```

脚本读取 `.local/development` 与 `.local/protected-development` 下的凭据，调用已编译的迁移入口；重复执行是幂等的。需要先完成一次 `npm run build` 或 `npm run dev`。

## 演示账号

登录页通过下拉选择演示身份，**无需密码**。演示登录只在 `SYNTHETIC_DEMO=1` 且非生产模式可用。

### Core 域

| 账号 | 姓名 | 角色 |
|---|---|---|
| `teacher-a` | 陈老师 | 教师 |
| `teacher-a2` | 许老师 | 教师 |
| `teacher-b` | 吴老师 | 教师（学校 B） |
| `guardian-a` | 林家长 | 监护人 |
| `guardian-a2` | 周家长 | 监护人 |
| `guardian-b` | 赵家长 | 监护人（学校 B） |
| `admin-a` | 杜校务 | 学校管理员 |
| `admin-b` | 孙校务 | 学校管理员（学校 B） |
| `grade-lead-a` | 何年级 | 年级负责人 |
| `health-a` | 郑校医 | 校医与心理 |
| `committee-a` | 韩家委 | 家委会 |
| `student-a` | 林小禾 | 学生（本人视图） |

### Protected 域

| 账号 | 姓名 | 角色 |
|---|---|---|
| `student-a` | 林小禾 | 学生 |
| `student-b` | 赵小溪 | 学生 |
| `protector-a` | 保护专员甲 | 保护人员 |
| `protector-a2` | 保护专员乙 | 保护人员 |
| `protector-reader-a` | 个案协助人员 | 只读授权人员 |
| `protector-b` | 远山保护专员 | 保护人员（学校 B） |

## 常用命令

| 命令 | 说明 |
|---|---|
| `npm run dev` | 编译后端并启动完整本地开发环境 |
| `npm run seed:demo` | 向已运行开发库补齐演示数据 |
| `npm run build` | 编译后端、类型检查 Web、打包 Web 到 `dist/web` |
| `npm run build:server` | 仅编译后端到 `dist/` |
| `npm run typecheck:web` | Web 类型检查 |
| `npm run typecheck:tests` | 测试代码类型检查 |
| `npm test` | 编译后端 + 临时 PostgreSQL + 集成测试 |
| `npm run test:e2e` | 临时环境 + Playwright 浏览器验收（端口 5174） |
| `npm run test:e2e:fast` | 跳过后端重编译的 e2e |
| `npm run verify` | 构建 + 测试类型检查 + 集成测试 + e2e |
| `npm run dev:demo` | 启动只读静态演示站（端口 5175） |
| `npm run build:demo` | 构建静态演示站到 `dist/demo` |
| `npm run sbom` | 输出 CycloneDX 软件物料清单 |

## 测试与质量门禁

- `npm test` 使用两套临时 embedded PostgreSQL，运行 `tests/integration/*.test.mjs`，结束后自动销毁临时数据。
- `npm run test:e2e` 使用临时数据库、独立 Web `5174` 和 Playwright Chromium；`playwright.config.ts` 当前配置为单 worker、45 秒超时。
- 仓库现有 **43 个集成测试文件**、**29 个 e2e spec**。提交前请以本地 `npm run verify` 的实际结果为准。
- 当前仓库**没有单元测试目录**（未发现 `tests/unit` 或 vitest/jest 配置），测试重心是真实数据库集成测试和浏览器端到端测试。
- `.github/` 目前只有设计审查技能，**没有 CI 工作流**；构建、测试和发布检查需要在本地执行。

## 项目结构

```text
.
├─ apps/
│  ├─ core-api/             # Core API：日常家校业务，/v1
│  ├─ protected-api/        # Protected API：保密求助，/protected/v1
│  ├─ web/                  # React SPA；demo/ 为只读静态回放
│  └─ worker/               # Outbox 消费与后台任务
├─ packages/
│  ├─ contracts/            # 共享类型、角色能力、API 契约
│  ├─ database/             # Core 数据库连接、迁移、种子
│  └─ protected-database/   # Protected 独立数据库连接、迁移、种子
├─ scripts/
│  ├─ drills/               # 保留策略重放（集成测试依赖）
│  ├─ dev.mjs               # 本地开发环境编排
│  ├─ test.mjs              # 集成测试编排
│  └─ e2e.mjs               # Playwright 验收编排
├─ tests/
│  ├─ integration/          # Node 测试 + 真实 PostgreSQL
│  └─ e2e/                  # Playwright 浏览器验收
├─ dist/                    # 构建产物（Git 忽略）
└─ .local/                  # 本地数据库、测试证据、凭据（Git 忽略）
```

## API 概览

### Core API（`/v1`）

| 分组 | 代表性路径 |
|---|---|
| 健康与会话 | `GET /v1/health`、`GET /v1/demo/actors`、`POST /v1/demo/login`、`GET /v1/session`、`POST /v1/logout` |
| 通知协作 | `GET/POST /v1/schools/:schoolId/notifications`、`POST .../notifications/:id/publish|revise|withdraw|responses`、`.../attachments`、`.../discussion` |
| 请假与考勤 | `GET/POST .../leave-requests`、`.../attendance`、`POST .../attendance-corrections` |
| 预约与行动 | `GET/POST .../appointment-slots`、`.../appointments`、`POST .../appointments/:id/actions` |
| 关系与支持 | `POST .../relationships/:id/revoke`、`.../support-plans`、`.../relationship-changes` |
| 隐私与治理 | `.../privacy-requests`、`.../privacy-ledger`、`.../retention`、`.../governance`、`.../content-reports` |
| 学生发展 | `.../homework-assignments`、`.../activities`、`.../health-life`、`.../growth-entries`、`.../aid-applications` |
| 学业与集成 | `.../academic-terms`、`.../teaching-groups`、`.../integrations/sis/roster`、`.../imports`、`.../exports` |
| 制度问答 | `POST /v1/assistant/queries`（确定性关键词检索，不调用外部模型） |

### Protected API（`/protected/v1`）

| 分组 | 代表性路径 |
|---|---|
| 健康与会话 | `GET /healthz`、`GET /protected/v1/demo/actors`、`POST /protected/v1/demo/login`、`GET /protected/v1/session` |
| 案件 | `GET/POST /protected/v1/schools/:schoolId/cases`、`GET .../intake-queue`、`POST .../cases/:id/claim` |
| 处理与审计 | `POST .../cases/:id/statements|entries|transitions|appeals|handover`、`.../access-grants`、`.../identity-access` |

完整字段、状态码与幂等规则以 `packages/contracts` 和控制器实现为准。

## 安全与隐私设计

- **会话**：Core 使用 `stsf_session`，Protected 使用 `stsf_protected_session`；Cookie 为 HttpOnly、SameSite=Strict，有效期 8 小时，两域互不通用。
- **CSRF**：以会话令牌为密钥的 HMAC-SHA256，服务端用 `timingSafeEqual` 校验。
- **Origin 白名单**：所有写请求校验精确 `WEB_ORIGIN`；Core 仅允许 `127.0.0.1`，Protected 允许本机回环别名。
- **幂等与乐观锁**：写请求要求 `Idempotency-Key`；业务对象带版本号，版本不一致返回 409，不静默覆盖。
- **统一 404**：无权或跨校对象统一返回“对象不可见或当前无权访问”，不泄露标题、数量或正文。
- **RLS 与运行角色**：业务表启用并 FORCE RLS；运行时账号非所有者、非超级用户、无 BYPASSRLS、无角色继承。
- **受保护域隔离**：独立进程、独立数据库、独立凭据；读审计失败即拒绝访问。
- **审计链**：业务写入同事务记录审计与 Outbox 元数据；审计表提供哈希链校验。
- **限流与请求追踪**：IP、登录、身份多维度限流；每个请求带 `X-Request-Id`，响应 `no-store`。

## 已知边界

- 仅面向本地合成数据研发，**不提供生产部署方案**；拒绝 `NODE_ENV=production`。
- 不支持 Docker/容器编排、反向代理/TLS 终止、多机部署、对象存储、真实 OIDC、真实短信/邮件/电话通道。
- 附件目前存储在本机目录：单文件 2 MB、每条通知最多 5 个，使用随机存储键与 SHA-256 校验。
- 数据库备份/恢复只有开发库演练脚本，不提供生产级 PITR。
- 本地开发在 Windows x64 已验证；Linux/macOS 未验证。
- 前端未使用 React Router，工作台通过 hash 页签切换。
- 无单元测试目录；已添加 GitHub Actions Pages 部署工作流，完整本地环境仍无自动化 CI 测试流水线。

## AI 使用说明

本项目在研发过程中使用了 AI 辅助代码生成、文档整理与测试用例梳理；作品核心设计、功能取舍、实现与验证由作者主导。若以作品形式提交，将按大赛要求提供 AI 应用说明与创作过程材料。

## 许可证

本仓库未声明开源许可证。`package.json` 标记为 `private: true`，且没有 `license` 字段。本作品著作权归作者所有，未经权利人书面许可，不得复制、分发、修改或用于商业用途。本仓库仅包含项目代码与运行说明。
