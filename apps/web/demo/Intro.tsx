import workloadShot from './assets/workload.png';
import noticeShot from './assets/notice-teacher.png';
import protectionShot from './assets/protection.png';
import studentShot from './assets/student.png';

export function Intro({ onEnter }: { onEnter: () => void }) {
  return <div className="intro">
    <header className="intro-topbar">
      <a className="brand intro-brand" href="#intro-main"><span className="brand-mark" aria-hidden="true">校</span><span>校<sup className="brand-plus">+</sup><small>家校共育协作工作台</small></span></a>
      <nav className="intro-nav" aria-label="页面导航">
        <a href="#innovation">创新点</a>
        <a href="#evidence">验证证据</a>
        <a href="#boundary">演示说明</a>
        <button type="button" onClick={onEnter}>进入演示系统</button>
      </nav>
    </header>

    <main id="intro-main">
      <section className="intro-hero">
        <div className="intro-copy">
          <span className="eyebrow">高校创新实践项目 · 家校协作方向</span>
          <h1>把家校协作，做成一件清楚的事。</h1>
          <p className="intro-lede">通知谁收到了、作业会不会堆在同一天、内容出了问题怎么处理、孩子的数据谁能看到——这些每天都在发生的小事，值得一套更清楚、更克制、更能追溯的协作方式。</p>
          <div className="intro-actions">
            <button type="button" onClick={onEnter}>进入演示系统</button>
            <a className="intro-secondary" href="#innovation">先看创新点</a>
          </div>
          <p className="intro-note">演示使用合成数据；进入后是完整工作台的真实登录页与全部导航模块，并可进入保密求助测试区。</p>
        </div>
        <figure className="intro-visual">
          <img src={workloadShot} alt="教师工作概览：班级负担聚合、班级与冲突日关系图" />
          <div className="intro-visual-side">
            <img src={noticeShot} alt="通知协作：发布前审核、正文与接收人详情" />
            <img src={protectionShot} alt="内容保护复核：待复核与达到上限已锁定的个案" />
          </div>
        </figure>
      </section>

      <section className="intro-metrics" aria-label="项目验证数据">
        <div><strong>287/287</strong><span>集成用例通过</span></div>
        <div><strong>95/96</strong><span>浏览器用例通过</span></div>
        <div><strong>49</strong><span>数据库迁移</span></div>
        <div><strong>197</strong><span>接口操作自检</span></div>
        <div><strong>18</strong><span>可切换合成身份</span></div>
      </section>

      <section className="intro-section intro-problem">
        <div className="intro-section-head">
          <span className="eyebrow">为什么做</span>
          <h2>家校协作不缺热情，缺一条清楚的链路。</h2>
        </div>
        <div className="intro-three">
          <article><h3>发出去，不等于收到</h3><p>群消息容易被淹没，回执靠口头统计，教师和家长都说不清“到底确认了没有”。</p></article>
          <article><h3>各科都合理，合起来过量</h3><p>每科作业单独看都不多，叠在同一天却可能超负荷；只看个人或排名，解决不了班级层面的冲突。</p></article>
          <article><h3>出了状况，处置靠记忆</h3><p>内容被举报、正文需要删除、家长要求查阅，流程散落在聊天和表格里，难以复盘，也难以证明。</p></article>
        </div>
      </section>

      <section className="intro-section" id="innovation">
        <div className="intro-section-head">
          <span className="eyebrow">创新点</span>
          <h2>不是功能堆叠，是把责任、注意力和边界放回正确的位置。</h2>
          <p>每个设计都对应一个真实的家校协作难题，并用可验证的方式落到了代码与数据库里。</p>
        </div>
        <div className="intro-grid">
          <article className="intro-card"><span className="intro-tag">审核</span><h3>发布前，先让另一个人看过</h3><p>通知可指定同班教师或管理员审核，作者不能自审；驳回必须写清楚原因。审核只约束首次发布，不把日常沟通变成层层审批。</p></article>
          <article className="intro-card"><span className="intro-tag">注意力</span><h3>不打扰，但不漏办</h3><p>家长可按通知类型和渠道选择接收方式，静默时段自动顺延模拟派发；行动类通知始终保留。变更通过 SSE 只提示“元数据变了”，不推送正文。</p></article>
          <article className="intro-card"><span className="intro-tag">负担</span><h3>把作业冲突放到班级桌面上</h3><p>按完成窗口把作业分钟摊到每一天，生成班级级冲突日和关系图；预算只作协商参考；冲突需另一位任课教师确认；规则沙盒只模拟、不应用。</p></article>
          <article className="intro-card"><span className="intro-tag">事项</span><h3>一条事项，连起四类协作</h3><p>未关闭事项可关联通知、请假、预约与支持计划，并维护参与人列表；参与人只用于协作，不扩大可见范围。</p></article>
          <article className="intro-card"><span className="intro-tag">保护</span><h3>内容处置有始有终</h3><p>举报成立进入 72 小时复核；同一通知 3 次成立即锁定，只能保留。保留执行可脱敏正文、清理版本与附件，并在恢复快照上重放删除清单。</p></article>
          <article className="intro-card"><span className="intro-tag">身份</span><h3>同一个人，两种身份</h3><p>教师与家长身份可显式切换，关系由服务端校验，不复制账号、不扩大权限；学生只看到自己的考勤、作业成绩、成长记录与班通知。</p></article>
        </div>
      </section>

      <section className="intro-section intro-flow">
        <div className="intro-section-head">
          <span className="eyebrow">一条链路</span>
          <h2>从一条通知，看见完整的协作闭环。</h2>
        </div>
        <ol className="intro-steps">
          <li><strong>写与审</strong><p>教师起草，指定审核人；审核人通过或驳回，作者不能自审。</p></li>
          <li><strong>发与收</strong><p>按班级与接收人发布；家长逐孩确认收到、表达参加意愿。</p></li>
          <li><strong>跟进与提醒</strong><p>到期提醒、讨论记录、事项关联与参与人协作都在同一条时间线上。</p></li>
          <li><strong>复盘与保护</strong><p>负担冲突可双人复核；内容问题可举报、复核、申诉；需要时执行保留删除并留下核验清单。</p></li>
        </ol>
      </section>

      <section className="intro-section intro-evidence" id="evidence">
        <div className="intro-section-head">
          <span className="eyebrow">验证证据</span>
          <h2>不是概念稿，是一套跑得起来、查得下去的系统。</h2>
          <p>主页展示的是完整产品的真实界面；本地完整环境使用 NestJS、PostgreSQL 行级权限、Protected 保密域与 Worker，并已通过以下验证。</p>
        </div>
        <div className="intro-evidence-grid">
          <div><strong>287/287</strong><span>集成用例</span><p>覆盖授权对抗、幂等、并发、通知审核、内容保护、保留执行、负担洞察与双身份。</p></div>
          <div><strong>95/96</strong><span>浏览器用例</span><p>覆盖教师、家长、学生与保密求助域的关键交互；1 项按合成种子条件跳过。</p></div>
          <div><strong>197</strong><span>接口操作</span><p>OpenAPI 3.1 静态生成与路由自检：38 个控制器、缺失 0、额外 0。</p></div>
          <div><strong>0</strong><span>无障碍结构违规</span><p>7 个页面、67 项自动结构检查，66 通过、1 项不适用、0 违规；不是正式认证。</p></div>
        </div>
        <div className="intro-proof">
          <div><img src={studentShot} alt="学生自助台：本人学籍、监护关系与考勤" /></div>
          <div>
            <h3>数据最小可见，证据最大可追溯</h3>
            <p>家长只看自己孩子相关的已发布通知，学生只看本人记录；少于 5 名学生的班级只计入抑制数量，不列名。审计事件只写元数据，不写通知正文；保留执行在删除前生成哈希清单，并可在恢复快照上重放核验。</p>
            <ul>
              <li>学校、班级、学生、监护人四层范围判断</li>
              <li>Protected 保密求助域与核心业务分离</li>
              <li>打印单、电话/纸面回执与低带宽提示作为线下兜底</li>
            </ul>
          </div>
        </div>
      </section>

      <section className="intro-section intro-architecture">
        <div className="intro-section-head">
          <span className="eyebrow">技术底座</span>
          <h2>该严格的地方严格，该简单的地方简单。</h2>
        </div>
        <div className="intro-arch-grid">
          <div><h3>前端</h3><p>React + TypeScript，教师、家长、学生共用同一套可访问界面；桌面与手机都能完成关键操作。</p></div>
          <div><h3>服务</h3><p>NestJS Core API 与独立 Protected 保密域；会话、CSRF、幂等键与乐观版本控制统一约束写操作。</p></div>
          <div><h3>数据</h3><p>PostgreSQL 行级权限、复合租户外键、SECURITY DEFINER 命令与不可改写审计链，49 个迁移可校验。</p></div>
          <div><h3>异步</h3><p>Worker 处理模拟派发、超时复核与清理；SSE 只推送通知元数据变化，不推送正文。</p></div>
        </div>
      </section>

      <section className="intro-section intro-boundary" id="boundary">
        <div className="intro-section-head">
          <span className="eyebrow">演示说明</span>
          <h2>这是一比一的界面回放，不是生产环境的替代。</h2>
        </div>
        <div className="intro-boundary-grid">
          <div>
            <h3>你会看到</h3>
            <ul>
              <li>原版登录页与 12 个协作身份，保密求助另有 6 个测试身份</li>
              <li>保密求助独立工作区：告知边界、待接收队列、求助列表与详情、按保护目的查看身份</li>
              <li>教师、家长、学生、管理员、年级负责人、校医与家委会的完整导航</li>
              <li>通知审核、回执、内容保护、负担洞察、学生自助等真实页面与合成数据</li>
            </ul>
          </div>
          <div>
            <h3>你需要知道</h3>
            <ul>
              <li>这是一个静态回放站点，写操作以浏览体验为主，不会写入真实数据库</li>
              <li>所有姓名、通知、统计均为合成数据；不包含真实学生信息</li>
              <li>真实短信/邮件/推送/OIDC、生产备份与正式无障碍认证不在本演示范围</li>
              <li>保密求助与协作工作台的写操作都只作静态回放，不写入任何真实记录</li>
              <li>完整系统需在本地开发环境运行，包含 PostgreSQL 行级权限、Protected 独立数据库与 Worker</li>
            </ul>
          </div>
        </div>
      </section>

      <section className="intro-cta">
        <div>
          <span className="eyebrow">开始演示</span>
          <h2>从真实登录页进入，按任意合成身份走一遍。</h2>
          <p>教师看审核与负担，家长看回执与偏好，学生看自己的记录；所有页面与完整产品保持一致。</p>
        </div>
        <button type="button" onClick={onEnter}>进入演示系统</button>
      </section>
    </main>

    <footer className="intro-footer">
      <span>校+ 家校共育协作工作台</span>
      <span>高校创新实践项目 · 合成数据演示</span>
    </footer>
  </div>;
}