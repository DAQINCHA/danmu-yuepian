/**
 * 统一弹窗控制器（单 #dialog-modal）+ 快捷键速查数据
 * 状态栈 Esc 只关最上层并 stopPropagation()（INV-F3）；开关通过 onOpenChange 通知外部（INV-F4）。
 */
import { h, focusEnd } from './dom.js';

// 随机密码用无歧义字符：没有 0/o/1/i/l，口头念、手抄都不容易错
const PASSWORD_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
function randomPassword(length = 4) {
  const out = [];
  if (globalThis.crypto?.getRandomValues) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) out.push(PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length]);
  } else {
    for (let i = 0; i < length; i += 1) out.push(PASSWORD_ALPHABET[Math.floor(Math.random() * PASSWORD_ALPHABET.length)]);
  }
  return out.join('');
}
/** 随机生成的密码当场要能看见，不然没法记；手动输入时仍然是掩码 */
function fillRandomPassword(input) {
  if (!input) return;
  input.value = randomPassword(4);
  input.type = 'text';
  input.focus();
  input.setSelectionRange(0, input.value.length);
}
const kb = (label) => ({ kbd: label });

/** 快捷键速查三组配置（与 index.html 原静态列表完全一致） */
export const SHORTCUT_GROUPS = [
  { title: '播放与变速', rows: [
    { keys: [kb('空格'), ' / ', kb('K')], desc: '播放 / 暂停' },
    { keys: [kb('J'), ' / ', kb('L')], desc: '减速 / 加速（0.25x – 2x）' },
    { keys: [kb('←'), ' / ', kb('→')], desc: '后退 / 前进一帧' },
    { keys: [kb('Shift'), ' + ', kb('←'), ' ', kb('→')], desc: '后退 / 前进 1 秒' },
    { keys: [kb('M')], desc: '静音 / 取消静音' },
    { keys: [kb('F')], desc: '全屏' },
  ] },
  { title: 'I/O 循环与核对', rows: [
    { keys: [kb('I')], desc: '设循环入点 I' },
    { keys: [kb('O')], desc: '设循环出点 O（直接开启循环）' },
    { keys: [kb('C')], desc: '取消 I/O 循环' },
    { keys: [kb('['), ' / ', kb(']')], desc: '跳到上一条 / 下一条未处理意见' },
  ] },
  { title: '画笔与截屏', rows: [
    { keys: [kb('D')], desc: '进入 / 退出画笔模式' },
    { keys: [kb('A'), ' / ', kb('B')], desc: '设画笔入点 / 出点' },
    { keys: [kb('Z')], desc: '撤销上一笔' },
    { keys: [kb('S')], desc: '截取当前帧（含弹幕与笔迹）' },
    { keys: [kb('G')], desc: '切换参考线 / 安全框' },
    { keys: [kb('?'), ' / ', kb('Esc')], desc: '开关本速查卡 / 关闭弹窗' },
  ] },
];

/** 把快捷键说明渲染进 #help-groups（或传入的容器） */
export function renderHelpModal(container) {
  const target = typeof container === 'string' ? document.querySelector(container) : container;
  if (!target) return;
  target.replaceChildren(...SHORTCUT_GROUPS.map((group) => h('section', 'help-group',
    h('h3', null, group.title),
    h('dl', 'help-list', group.rows.map((row) => h('div', null,
      h('dt', null, row.keys.map((part) => (typeof part === 'string' ? part : h('kbd', null, part.kbd)))),
      h('dd', null, row.desc)))))));
}

function errorText(err) {
  const message = err?.message || String(err ?? '');
  return err?.remaining === undefined ? message : `${message}，还可以试 ${Math.max(0, err.remaining)} 次`;
}
function makeButton(label, { primary = false, danger = false, ghost = false, hidden = false, onClick } = {}) {
  const cls = ['btn'];
  if (primary) cls.push('primary');
  if (danger) cls.push('danger');
  if (ghost) cls.push('ghost');
  return h('button', { type: 'button', class: cls.join(' '), hidden, onClick }, label);
}

export function createDialogController({ modal, onOpenChange } = {}) {
  if (!modal) throw new Error('createDialogController: 缺少 modal');
  const titleEl = modal.querySelector('#dlg-title'), closeBtn = modal.querySelector('#dlg-close');
  const body = modal.querySelector('#dlg-body'), errorEl = modal.querySelector('#dlg-error');
  const actions = modal.querySelector('#dlg-actions');
  const stack = [];
  let focusTimer = 0;

  const isOpen = () => !modal.hidden;
  const setError = (message) => {
    const text = message == null ? '' : String(message);
    errorEl.hidden = !text;
    errorEl.textContent = text;
  };
  const clearFocusTimer = () => { if (focusTimer) { clearTimeout(focusTimer); focusTimer = 0; } };
  const submitCurrent = () => {
    const session = stack[stack.length - 1];
    if (session && !modal.hidden && !session.busy) session.submit?.();
  };
  const clearStack = () => { while (stack.length) { const previous = stack.pop(); previous.resolve(previous.cancelValue); } };

  function finish(session, value) {
    const index = stack.lastIndexOf(session);
    if (index < 0) return false;
    stack.splice(index, 1);
    if (!stack.length) { clearFocusTimer(); modal.hidden = true; setError(''); onOpenChange?.(false); }
    session.resolve(value);
    return true;
  }
  /** 关闭最上层弹窗（Promise 按各弹窗取消值解析），返回是否确实关了 */
  function closeTop() {
    const session = stack[stack.length - 1];
    if (!session || modal.hidden) return false;
    finish(session, session.cancelValue);
    return true;
  }
  function begin(title, cancelValue) {
    clearStack(); clearFocusTimer();
    titleEl.textContent = title || '';
    setError('');
    body.replaceChildren(); actions.replaceChildren();
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    const session = { cancelValue, promise, resolve, submit: null, focus: null, busy: false };
    stack.push(session);
    if (modal.hidden) { modal.hidden = false; onOpenChange?.(true); }
    return session;
  }
  function scheduleFocus(session, delay = 30) {
    clearFocusTimer();
    focusTimer = setTimeout(() => {
      focusTimer = 0;
      if (stack[stack.length - 1] === session && !modal.hidden) session.focus?.();
    }, delay);
  }

  closeBtn?.addEventListener('click', () => closeTop());
  modal.addEventListener('click', (event) => { if (event.target === modal) closeTop(); });
  body.addEventListener('submit', (event) => { event.preventDefault(); submitCurrent(); });
  window.addEventListener('keydown', (event) => {
    if (!stack.length || modal.hidden) return;
    if (event.key !== 'Escape' && event.key !== 'Enter') return;
    if (event.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeTop(); return; }
    event.stopPropagation();
    const target = event.target, tag = target?.tagName;
    if (modal.contains(target) && (tag === 'BUTTON' || tag === 'TEXTAREA' || target?.isContentEditable)) return;
    event.preventDefault();
    submitCurrent();
  }, true);

  function askText({ title = '', value = '', placeholder = '', maxLength = 40, okText = '确定', validate } = {}) {
    const session = begin(title, null);
    const input = h('input', {
      class: 'dlg-input', type: 'text', id: 'dlg-input', value: value == null ? '' : String(value),
      attrs: { maxlength: String(maxLength), placeholder: placeholder || '', autocomplete: 'off', spellcheck: 'false', enterkeyhint: 'done', 'aria-labelledby': 'dlg-title' },
      onInput: () => setError(''),
    });
    body.append(input);
    const cancelBtn = makeButton('取消', { ghost: true, onClick: () => closeTop() });
    const okBtn = makeButton(okText, { primary: true, onClick: () => submit() });
    actions.append(cancelBtn, okBtn);
    function submit() {
      if (session.busy) return;
      const next = input.value.trim();
      if (!next) return;
      if (typeof validate === 'function') {
        let problem;
        try { problem = validate(next); } catch (err) { problem = err?.message || String(err); }
        if (problem === false) problem = '内容不符合要求';
        if (problem) { setError(problem instanceof Error ? problem.message : String(problem)); focusEnd(input); return; }
      }
      session.busy = true;
      finish(session, next);
    }
    session.submit = submit;
    session.focus = () => { input.focus(); input.select?.(); };
    scheduleFocus(session, 30);
    return session.promise;
  }

  function askConfirm({ title = '', message = '', okText = '确定', danger = false } = {}) {
    const session = begin(title, false);
    if (message) body.append(h('p', { class: 'dlg-message' }, message));
    const cancelBtn = makeButton('取消', { ghost: true, onClick: () => closeTop() });
    const okBtn = makeButton(okText, { primary: !danger, danger, onClick: () => finish(session, true) });
    actions.append(cancelBtn, okBtn);
    session.submit = () => finish(session, true);
    session.focus = () => okBtn.focus();
    scheduleFocus(session, 30);
    return session.promise;
  }

  function askSecret({ title = '', label = '项目密码', hint = '', okText = '确定', danger = false, onSubmit } = {}) {
    const session = begin(title, null);
    const secretInput = h('input', {
      type: 'password', id: 'dlg-secret',
      attrs: { maxlength: '64', autocomplete: 'off', enterkeyhint: 'done' },
    });
    body.append(h('label', { class: 'field' }, h('span', { id: 'dlg-secret-label' }, label), secretInput));
    if (hint) body.append(h('p', { class: 'lock-hint' }, `提示：${hint}`));
    const cancelBtn = makeButton('取消', { ghost: true, onClick: () => closeTop() });
    const okBtn = makeButton(okText, { primary: !danger, danger, onClick: () => submit() });
    actions.append(cancelBtn, okBtn);
    async function submit() {
      if (session.busy) return;
      const secret = secretInput.value; // 密码不 trim、不收空格，原样提交
      if (!secret) { focusEnd(secretInput); return; }
      if (typeof onSubmit !== 'function') { session.busy = true; finish(session, secret); return; }
      session.busy = true; okBtn.disabled = true; setError('');
      try {
        const result = await onSubmit(secret);
        if (stack[stack.length - 1] !== session) return;
        session.busy = false;
        finish(session, result === undefined ? true : result);
      } catch (err) {
        if (stack[stack.length - 1] !== session) return;
        session.busy = false; okBtn.disabled = false;
        setError(errorText(err));
        secretInput.focus(); secretInput.select?.();
      }
    }
    session.submit = submit;
    session.focus = () => secretInput.focus();
    scheduleFocus(session, 40);
    return session.promise;
  }

  function openProjectForm({ mode = 'create', project = null, defaultAuthor = '', onSubmit } = {}) {
    const create = mode === 'create', edit = mode === 'edit', passwordOnly = mode === 'password';
    const hasPassword = Boolean(project?.hasPassword);
    const title = create ? '新建项目' : passwordOnly ? (hasPassword ? '修改密码' : '设置密码') : '修改项目';
    const session = begin(title, null);
    const nameInput = h('input', { type: 'text', id: 'dlg-name', value: create ? '' : (project?.name || ''),
      attrs: { maxlength: '40', autocomplete: 'off', spellcheck: 'false' } });
    const nameField = h('label', { class: 'field', id: 'dlg-name-field', hidden: !(create || edit) },
      h('span', null, '项目名称'), nameInput);
    const currentInput = h('input', { type: 'password', id: 'dlg-current', value: '',
      attrs: { maxlength: '64', autocomplete: 'off' } });
    const currentField = h('label', { class: 'field', id: 'dlg-current-field', hidden: create || !hasPassword },
      h('span', null, '当前密码 ', h('em', null, '改密码或取消密码要验证')), currentInput);
    const passwordInput = h('input', { type: 'password', id: 'dlg-password', value: '',
      attrs: { maxlength: '64', placeholder: '不上锁', autocomplete: 'new-password' } });
    const passwordField = h('div', { class: 'field' },
      h('span', null, '项目密码 ', h('em', null, '4 位以上；留空就是不上锁')),
      h('div', { class: 'pf-password-row' }, passwordInput,
        h('button', { type: 'button', class: 'btn tiny', title: '随机生成 4 位', onClick: () => fillRandomPassword(passwordInput) }, '随机')));
    const hintInput = h('input', { type: 'text', id: 'dlg-hint', value: create ? '' : (project?.hint || ''),
      attrs: { maxlength: '60', autocomplete: 'off' } });
    const hintField = h('label', { class: 'field' },
      h('span', null, '提示语 ', h('em', null, '明文，解锁时会显示，可不填')), hintInput);
    body.append(nameField, currentField, passwordField, hintField);
    const removeBtn = makeButton('取消密码', { ghost: true, hidden: create || !hasPassword, onClick: () => submit({ remove: true }) });
    const cancelBtn = makeButton('取消', { ghost: true, onClick: () => closeTop() });
    const okBtn = makeButton('保存', { primary: true, onClick: () => submit() });
    actions.append(removeBtn, h('span', { class: 'spacer' }), cancelBtn, okBtn);
    async function submit({ remove = false } = {}) {
      if (session.busy) return;
      const name = (create || edit) ? nameInput.value.trim() : (project?.name || '');
      if ((create || edit) && !name) return setError('项目名称不能为空');
      const password = remove ? '' : passwordInput.value;
      if (password && (password.length < 4 || password.length > 64)) return setError('密码要 4–64 位');
      if (passwordOnly && !password && !remove) return setError('请输入新密码，或点「取消密码」');
      const currentPassword = currentInput.value;
      const passwordTouched = Boolean(password) || remove;
      if (hasPassword && (passwordOnly || passwordTouched) && !currentPassword) return setError('请输入当前密码');
      const hint = hintInput.value.trim();
      const payload = { mode, project, name, currentPassword, password, hint: password ? hint : '', remove, setBy: defaultAuthor };
      session.busy = true; okBtn.disabled = true; setError('');
      try {
        const result = typeof onSubmit === 'function' ? await onSubmit(payload) : payload;
        if (stack[stack.length - 1] !== session) return;
        session.busy = false;
        finish(session, result === undefined ? true : result);
      } catch (err) {
        if (stack[stack.length - 1] !== session) return;
        session.busy = false; okBtn.disabled = false;
        setError(errorText(err));
      }
    }
    session.submit = () => submit();
    session.focus = () => focusEnd(create || edit ? nameInput : passwordInput);
    scheduleFocus(session, 40);
    return session.promise;
  }

  return { isOpen, closeTop, askText, askConfirm, askSecret, openProjectForm };
}
