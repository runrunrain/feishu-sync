/** 逐页预览同步工具生成的整页图片。切页、换文档时撤销旧的 Blob URL。 */
import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Maximize2, Minimize2, Presentation } from 'lucide-react';
import { getPresentationBlob } from '../../api/client';
import type { DocumentContent } from '../../types';

interface Props {
  objToken: string;
  deck: NonNullable<DocumentContent['presentation']>;
}

export function PresentationView({ objToken, deck }: Props) {
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [slide, setSlide] = useState<{ page: number; src: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const total = deck.pages;
  const reconstructed = deck.mode === 'read-reconstruction';

  useEffect(() => {
    if (!total) return;
    const controller = new AbortController();
    let src = '';
    setSlide(null);
    setFailed(false);
    getPresentationBlob(objToken, page, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      src = URL.createObjectURL(blob);
      setSlide({ page, src });
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => {
      controller.abort();
      if (src) URL.revokeObjectURL(src);
    };
  }, [objToken, page, total, attempt]);

  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === frame.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  if (!total) return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-ink-soft">
      <Presentation className="h-9 w-9 text-seal" />
      <p>{reconstructed ? '无法预览页面，请打开 PPTX 查看。' : 'PPTX 文件已保存，可用本机演示软件查看完整排版。'}</p>
      <p className="text-xs text-ink-faint">也可以切换到 Markdown 查看逐页文字。</p>
    </div>
  );

  const previous = () => setPage(p => Math.max(1, p - 1));
  const next = () => setPage(p => Math.min(total, p + 1));
  const button = 'rounded p-1.5 text-ink-soft hover:bg-paper-2 disabled:opacity-30';
  return (
    <div ref={frame} tabIndex={0} role="region" aria-label="幻灯片预览"
      className="flex h-full min-h-0 flex-col bg-paper outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-seal/40"
      onKeyDown={event => {
        if (event.target instanceof HTMLSelectElement || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key === 'ArrowLeft') previous();
        else if (event.key === 'ArrowRight') next();
        else return;
        event.preventDefault();
      }}>
      <div className="relative flex min-h-0 flex-1 items-center justify-center bg-paper-2 p-2.5" onClick={() => frame.current?.focus()}>
        {failed ? (
          <div role="alert" className="text-sm text-ink-soft">
            该页未能加载。
            <button className="text-seal underline" onClick={() => setAttempt(n => n + 1)}>重试</button>
          </div>
        ) : slide?.page === page ? (
          <img className="h-full w-full object-contain" src={slide.src} alt={`幻灯片第 ${page} 页`} onError={() => setFailed(true)} />
        ) : <span role="status" className="text-xs text-ink-faint">正在读取第 {page} 页…</span>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1 border-t border-line px-3 py-1.5 text-xs text-ink-soft">
        <span>只读重建 · {(deck.size / 1048576).toFixed(1)} MB</span>
        <div className="flex items-center gap-1">
          <button type="button" aria-label="上一页" className={button} disabled={page === 1} onClick={previous}><ChevronLeft size={16} /></button>
          <select aria-label="跳转到幻灯片" value={page} onChange={event => setPage(Number(event.target.value))}
            className="rounded border border-line bg-paper px-1 py-0.5">
            {Array.from({ length: total }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
          </select>
          <span aria-live="polite">/ {total} 页</span>
          <button type="button" aria-label="下一页" className={button} disabled={page === total} onClick={next}><ChevronRight size={16} /></button>
        </div>
        {document.fullscreenEnabled && <button type="button" className={button} aria-label={fullscreen ? '退出全屏' : '全屏预览'}
          onClick={() => { void (fullscreen ? document.exitFullscreen() : frame.current?.requestFullscreen())?.catch(() => setFullscreen(false)); }}>
          {fullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>}
      </div>
    </div>
  );
}
