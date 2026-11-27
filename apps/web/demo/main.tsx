import { StrictMode, useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/styles.css';
import './demo.css';
import './intro.css';
import { App } from '../src/App';
import { Intro } from './Intro';
import { demoRequest, loadDemoData } from './demoApi';
import { demoProtectedRequest, loadProtectedDemoData } from './protectedDemoApi';

(window as Window & { __STSF_DEMO__?: boolean; __STSF_DEMO_REQUEST__?: typeof demoRequest }).__STSF_DEMO__ = true;
(window as Window & { __STSF_DEMO_REQUEST__?: typeof demoRequest }).__STSF_DEMO_REQUEST__ = demoRequest;
(window as Window & { __STSF_DEMO_PROTECTED_REQUEST__?: typeof demoProtectedRequest }).__STSF_DEMO_PROTECTED_REQUEST__ = demoProtectedRequest;

type DataStatus = 'loading' | 'ready' | 'error';

// 先异步加载回放数据再渲染，失败只给可重试的错误面板
function Boot() {
  const [status, setStatus] = useState<DataStatus>('loading');
  const [detail, setDetail] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setDetail('');
    Promise.all([loadDemoData(), loadProtectedDemoData()]).then(() => {
      if (!cancelled) setStatus('ready');
    }).catch((cause: unknown) => {
      if (cancelled) return;
      setDetail(cause instanceof Error ? cause.message : '回放数据加载失败。');
      setStatus('error');
    });
    return () => { cancelled = true; };
  }, [attempt]);

  const retry = useCallback(() => setAttempt(value => value + 1), []);

  if (status === 'ready') return <DemoRoot />;
  return <main className="demo-boot" id="main-content" aria-live="polite" aria-busy={status === 'loading'}>
    <div className="demo-boot-card">
      <span className="brand" aria-hidden="true"><span className="brand-mark">校</span><span>校<sup className="brand-plus">+</sup><small>家校共育协作工作台</small></span></span>
      {status === 'loading'
        ? <><h1>正在加载演示回放数据</h1><p className="muted">首次打开需要读取静态回放资源，请稍候。</p></>
        : <><h1>演示回放数据未能加载</h1><p className="muted" role="alert">{detail}</p><p className="fine-print">请确认本地静态服务器已启动，且页面从站点根路径打开。</p><button type="button" onClick={retry}>重新加载</button></>}
    </div>
  </main>;
}

function DemoRoot() {
  const [entered, setEntered] = useState(() => {
    try { return window.sessionStorage.getItem('stsf-demo-entered') === '1'; } catch { return false; }
  });
  useEffect(() => { window.scrollTo({ top: 0 }); }, [entered]);
  function enter() {
    try { window.sessionStorage.setItem('stsf-demo-entered', '1'); } catch { /* 存储不可用 */ }
    setEntered(true);
  }
  function leave() {
    try { window.sessionStorage.removeItem('stsf-demo-entered'); } catch { /* 存储不可用 */ }
    setEntered(false);
  }
  if (!entered) return <Intro onEnter={enter} />;
  return <>
    <App />
    <div className="demo-watermark" role="note" aria-label="当前为交互式合成演示的静态回放">
      <button type="button" onClick={leave}>返回介绍页</button>
      <span>合成演示 · 静态回放</span>
    </div>
  </>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><Boot /></StrictMode>);