/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ reconcileCloudMove: vi.fn() }));
vi.mock('../api/client', () => ({ ...api, APIError: class extends Error {} }));
import { CloudMovesSection } from './move-out/CloudMovesSection';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement('div');
document.body.appendChild(host);
let root = createRoot(host);
// jsdom 未实现 dialog 的模态行为，只补齐打开和关闭事件，按钮走实际交互。
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function (value = '') {
    this.open = false;
    this.returnValue = value;
    this.dispatchEvent(new Event('close'));
  };
});
afterAll(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});
afterEach(() => {
  act(() => root.unmount());
  api.reconcileCloudMove.mockReset();
  root = createRoot(host);
});

it('未知移出人工核对必须先确认，且向服务端传递选定去向', async () => {
  const move = { id: 'mv1', objToken: 'doc', state: 'unknown', taskId: null, actor: 'ui', targetFolderToken: null, createdAt: '', updatedAt: '' } as never;
  api.reconcileCloudMove.mockResolvedValue({ state: 'failed', reason: null });
  const changed = vi.fn();
  await act(async () => { root.render(<CloudMovesSection moves={[move]} onChanged={changed} />); });
  const button = [...host.querySelectorAll('button')].find((item) => item.textContent?.includes('确认已结束且未移出'))!;
  await act(async () => { button.click(); });
  const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
  expect(dialog.textContent).toContain('仍在原知识库');
  expect(api.reconcileCloudMove).not.toHaveBeenCalled();
  const cancel = dialog.querySelector<HTMLButtonElement>('button[autofocus]')!;
  expect(cancel.textContent).toBe('取消');
  await act(async () => { cancel.click(); });
  expect(dialog.isConnected).toBe(false);
  expect(api.reconcileCloudMove).not.toHaveBeenCalled();
  await act(async () => { button.click(); });
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('dialog[open] button')].find((item) => item.textContent === '确认')!;
  await act(async () => { confirm.click(); });
  expect(document.querySelector('dialog')).toBeNull();
  expect(api.reconcileCloudMove).toHaveBeenCalledWith('mv1', 'MOVE_SETTLED_NOT_MOVED:mv1');
  expect(changed).toHaveBeenCalledOnce();
});
