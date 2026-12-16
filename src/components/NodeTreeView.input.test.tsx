// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { NodeTreeView } from './NodeTreeView';
import { ToastProvider } from './common/Toast';
import { getMappingTree } from '../api/client';

vi.mock('../api/client', () => ({ getMappingTree: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('加载失败的通知不反复请求节点树，搜索框保持可编辑并允许手动重试', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let rejectLoad!: (reason: Error) => void;
  vi.mocked(getMappingTree).mockImplementationOnce(() => new Promise((_, reject) => {
    rejectLoad = reject;
  })).mockResolvedValue([]);
  try {
    await act(async () => root.render(
      <ToastProvider><NodeTreeView selectedToken={null} onSelect={vi.fn()} /></ToastProvider>,
    ));
    const search = host.querySelector<HTMLInputElement>('input[placeholder="搜索节点…"]')!;
    search.focus();
    await act(async () => rejectLoad(new Error('暂不可用')));
    expect(host.querySelector('[role="alert"]')).toBeTruthy();
    expect(getMappingTree).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(search);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, '测试');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="关闭通知"]')!.click());
    expect(getMappingTree).toHaveBeenCalledOnce();
    const retry = [...host.querySelectorAll('button')].find((item) => item.textContent === '重试')!;
    await act(async () => retry.click());
    expect(getMappingTree).toHaveBeenCalledTimes(2);
    expect(search.value).toBe('测试');
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
