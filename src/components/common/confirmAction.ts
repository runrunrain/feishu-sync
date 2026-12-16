/**
 * Windows Electron 关闭 window.confirm 后，窗口可能仍在前台，但页面收不到
 * 键盘输入。用页内模态框保留文档焦点，关闭时由浏览器将焦点还给触发控件。
 */
export function confirmAction(message: string): Promise<boolean> {
  const dialog = document.createElement('dialog');
  dialog.className = 'm-auto w-full max-w-md rounded-md border border-line bg-card-bg p-4 text-ink shadow-lg backdrop:bg-ink/30';
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-label', message);

  const description = document.createElement('p');
  description.className = 'whitespace-pre-wrap break-words text-sm leading-relaxed';
  description.textContent = message;
  const actions = document.createElement('div');
  actions.className = 'mt-4 flex justify-end gap-2';

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'rounded-md border border-line bg-paper px-3 py-1.5 text-sm hover:bg-paper-2';
  cancel.textContent = '取消';
  cancel.autofocus = true;
  cancel.onclick = () => dialog.close();

  const confirm = document.createElement('button');
  confirm.type = 'button';
  confirm.className = 'rounded-md bg-seal px-3 py-1.5 text-sm text-white hover:bg-seal-2';
  confirm.textContent = '确认';
  confirm.onclick = () => dialog.close('confirm');

  actions.append(cancel, confirm);
  dialog.append(description, actions);

  // 让 Esc 只取消当前确认，不同时关闭下层抽屉或触发页面快捷键。
  dialog.onkeydown = (event) => event.stopPropagation();
  return new Promise((resolve) => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'confirm');
    };
    document.body.append(dialog);
    dialog.showModal();
  });
}
