const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { formatReplyPages } = require('../dist/message-format');
const { ReplyPageStore } = require('../dist/reply-pages');
const { CodexSessionStore } = require('../dist/codex-sessions');
const { TelegramCodexBridge } = require('../dist/telegram-bot');
const TelegramBot = require('../dist/telegram-api').default;

async function temporaryDirectory(t) {
  const prefix = path.join(os.tmpdir(), 'codex-tg-ui-test-');
  const dir = await fs.mkdtemp(prefix);
  t.after(async () => {
    assert.ok(path.resolve(dir).startsWith(prefix));
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function visibleText(html) {
  return html.replace(/<[^>]*>/g, '').replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
}

function assertBalancedHtml(html) {
  const stack = [];
  for (const match of html.matchAll(/<(\/?)(b|code|pre|a)(?: [^>]*)?>/g)) {
    if (match[1]) assert.equal(stack.pop(), match[2]);
    else stack.push(match[2]);
  }
  assert.deepEqual(stack, []);
}

function mockBridge(dataDir) {
  const bridge = new TelegramCodexBridge({ dataDir, maxRecents: 12, allowedTelegramUserId: 42,
    allowedTelegramUsername: null, botToken: 'test', codexHome: dataDir, codexCliPath: 'codex',
    codexIpcPipe: 'unused', projectsRoot: dataDir, pollIntervalMs: 1500,
    projectsPageSize: 8, threadsPageSize: 8, uploadsRelativeDir: '.uploads',
    voiceTranscriptionEnabled: false, voiceTranscriptionFfmpegPath: 'ffmpeg',
    voiceTranscriptionLanguage: 'ru', voiceTranscriptionModelPath: 'unused',
    voiceTranscriptionTimeoutMs: 1000, voiceTranscriptionUseGpu: false });
  const calls = [];
  bridge.bot = {
    async sendMessage(chatId, text, options) { calls.push({ kind: 'send', chatId, text, options }); return { message_id: 101 }; },
    async editMessageText(text, options) { calls.push({ kind: 'edit', text, options }); },
    async answerCallbackQuery(id, options) { calls.push({ kind: 'answer', id, options }); },
    async sendDocument(chatId, filePath) { calls.push({ kind: 'document', chatId, filePath }); }
  };
  return { bridge, calls };
}

test('reply pages preserve long code and emoji, escape HTML, and balance every page', () => {
  const code = 'const emoji = "😀"; if (a < b && c > 0) return "ok";\n'.repeat(180);
  const pages = formatReplyPages('```js\n' + code + '```', 137);
  assert.ok(pages.length > 10);
  for (const page of pages) {
    assertBalancedHtml(page);
    assert.ok(visibleText(page).length <= 137);
    assert.equal(visibleText(page).isWellFormed(), true);
  }
  assert.equal(pages.map(visibleText).join(''), code);
  assert.match(pages[0], /&lt;/);
  assert.match(pages[0], /<pre>/);
});

test('short answers support headings, bold, inline code, links, and literal unsafe HTML', () => {
  const pages = formatReplyPages('# Готово\n**Ответ** и `a < b`\n[Сайт](https://example.org/?a=1&b=2)\n<script>oops</script>');
  assert.equal(pages.length, 1);
  assert.match(pages[0], /<b>Готово/);
  assert.match(pages[0], /<code>a &lt; b<\/code>/);
  assert.match(pages[0], /href="https:\/\/example.org\/\?a=1&amp;b=2"/);
  assert.ok(!pages[0].includes('<script>'));
  assertBalancedHtml(pages[0]);
});

test('long unbroken text, one-character remaining space and emoji never lose characters', () => {
  for (const text of ['a😀'.repeat(50), '**x**😀'.repeat(50), 'ж'.repeat(8000)]) {
    const pages = formatReplyPages(text, 7);
    assert.equal(pages.map(visibleText).join(''), text.replace(/\*\*/g, ''));
    for (const page of pages) assert.ok(visibleText(page).isWellFormed());
  }
});

test('pages survive a store restart and cannot be read from another chat or arbitrary path', async t => {
  const dir = await temporaryDirectory(t);
  const saved = await new ReplyPageStore(dir).save(42, 'Ответ', ['one', 'two']);
  const restarted = new ReplyPageStore(dir);
  assert.deepEqual(await restarted.get(42, saved.id), saved);
  assert.equal(await restarted.get(99, saved.id), null);
  assert.equal(await restarted.get(42, '../../.env'), null);
  assert.equal(await restarted.get(42, '0'.repeat(16)), null);
});

test('one long reply is sent once; callbacks edit that message after restart without resending files', async t => {
  const dir = await temporaryDirectory(t);
  const filePath = path.join(dir, 'report.txt');
  await fs.writeFile(filePath, 'report');
  const first = mockBridge(dir);
  await first.bridge.sendAssistantMessage(42, 'Длинный ответ. '.repeat(600) + '\ntelegram-file: ' + filePath, dir);
  assert.equal(first.calls.filter(c => c.kind === 'send').length, 1);
  assert.equal(first.calls.filter(c => c.kind === 'document').length, 1);
  const initial = first.calls.find(c => c.kind === 'send');
  const next = initial.options.reply_markup.inline_keyboard.flat().find(b => b.text === '→');
  assert.ok(Buffer.byteLength(next.callback_data) < 64);
  const restarted = mockBridge(dir);
  await restarted.bridge.handleCallbackQuery({ id: 'callback', from: { id: 42 }, data: next.callback_data,
    message: { message_id: 101, chat: { id: 42, type: 'private' } } });
  assert.equal(restarted.calls.filter(c => c.kind === 'send' || c.kind === 'document').length, 0);
  const edited = restarted.calls.find(c => c.kind === 'edit');
  assert.equal(edited.options.message_id, 101);
  assert.equal(edited.options.parse_mode, 'HTML');
  assert.match(edited.text, /2\//);
  assert.ok(edited.options.reply_markup.inline_keyboard.flat().some(b => b.text === '←'));
  assert.equal(restarted.calls.filter(c => c.kind === 'answer').length, 1);
  await restarted.bridge.handleCallbackQuery({ id: 'bad', from: { id: 42 }, data: next.callback_data.replace(/:\d+$/, ':999999'),
    message: { message_id: 101, chat: { id: 42, type: 'private' } } });
  assert.match(restarted.calls.at(-1).options.text, /недоступна/);
});

test('compact cards hide paths; Details exposes them with escaped HTML and Back navigation', async t => {
  const dir = await temporaryDirectory(t);
  const { bridge, calls } = mockBridge(dir);
  const projectPath = path.join(dir, 'project');
  await bridge.store.setSelectedThread(42, 'thread-id', projectPath);
  bridge.sessions.getThread = async () => ({ id: 'thread-id', cwd: projectPath,
    title: 'Тест <b> & пример', sessionFilePath: path.join(dir, 'session.jsonl'), transportKind: 'cli' });
  await bridge.renderMainMenu(42);
  await bridge.sendWhere(42);
  for (const card of calls.filter(c => c.kind === 'send')) {
    assert.ok(!card.text.includes(dir));
    assert.ok(!card.text.includes('thread-id'));
    assert.match(card.text, /Тест &lt;b&gt; &amp; пример/);
    assert.equal(card.options.parse_mode, 'HTML');
    const actions = card.options.reply_markup.inline_keyboard.flat().map(b => b.callback_data);
    if (card === calls[0]) assert.deepEqual(actions, ['projects:0', 'chats', 'newchat', 'ui:more']);
    else assert.ok(actions.includes('details'));
  }
  await bridge.sendDetails(42, 101);
  const details = calls.at(-1);
  assert.equal(details.kind, 'edit');
  assert.match(details.text, /thread-id/);
  assert.ok(details.text.includes(dir));
  assert.equal(details.options.parse_mode, 'HTML');
  assert.ok(details.options.reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'where'));
});

test('chat titles skip context preambles and recover from a polluted index title', async t => {
  const dir = await temporaryDirectory(t);
  const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  await fs.mkdir(path.join(dir, 'sessions'));
  const message = (role, text, phase) => ({ timestamp: '2026-12-15T14:40:00Z', type: 'response_item',
    payload: { type: 'message', role, phase, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  const rows = [
    { type: 'session_meta', payload: { cwd: dir, source: 'exec' } },
    message('user', '# AGENTS.md instructions for C:\\project\nInternal instructions'),
    message('user', '<environment_context><cwd>C:\\project</cwd></environment_context>'),
    message('user', 'тестовое сообщение'),
    message('assistant', 'Получено', 'final_answer')
  ];
  await fs.writeFile(path.join(dir, 'sessions', 'rollout-' + id + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  await fs.writeFile(path.join(dir, 'session_index.jsonl'), JSON.stringify({ id, thread_name: '<environment_context> <cwd>C:\\pro...', updated_at: '2026-12-15T14:40:00Z' }));
  const thread = await new CodexSessionStore(dir).getThread(id);
  assert.equal(thread.title, 'тестовое сообщение');
  assert.equal(thread.firstUserMessage, 'тестовое сообщение');
  assert.equal(thread.lastAssistantMessage.phase, 'final');
});

test('Telegram API forwards HTML options and treats repeated page edits as successful', async t => {
  const requests = [];
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return requests.length === 1
      ? { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 101 } }) }
      : { ok: false, status: 400, json: async () => ({ ok: false, description: 'Bad Request: message is not modified' }) };
  };
  const bot = new TelegramBot('test');
  const options = { parse_mode: 'HTML', link_preview_options: { is_disabled: true } };
  await bot.sendMessage(42, '<b>text</b>', options);
  await bot.editMessageText('<b>text</b>', { ...options, chat_id: 42, message_id: 101 });
  for (const request of requests) {
    assert.equal(request.parse_mode, 'HTML');
    assert.deepEqual(request.link_preview_options, { is_disabled: true });
  }
});

function buttons(calls) {
  const view = calls.findLast(c => c.kind === 'edit' || c.kind === 'send');
  const controls = view.options.reply_markup.inline_keyboard.flat();
  for (const control of controls) {
    assert.ok(control.text);
    assert.ok(Buffer.byteLength(control.callback_data) <= 64);
  }
  return controls;
}

async function press(bridge, data, id = 42, type = 'private') {
  return bridge.handleCallbackQuery({ id: 'key', from: { id, username: 'allowed' }, data,
    message: { message_id: 101, chat: { id: type === 'private' ? id : -42, type } } });
}

test('nested menus persist explicit access, language and page size, and protect the context', async t => {
  const dir = await temporaryDirectory(t);
  const { bridge, calls } = mockBridge(dir);
  const current = () => bridge.store.getChatState(42);
  await bridge.store.setSelectedThread(42, 'thread-a', dir);
  for (const action of ['ui:more', 'settings', 'ui:engine', 'ui:access', 'ui:write']) {
    await press(bridge, action);
    buttons(calls);
  }
  assert.equal((await current()).access, 'read-only');
  assert.ok(buttons(calls).some(b => b.callback_data === 'ui:writeok'));
  await press(bridge, 'ui:writeok');
  assert.equal((await current()).execution, 'interactive');
  await press(bridge, 'ui:setsize:1000');
  await press(bridge, 'ui:setweb:disabled');
  await press(bridge, 'language:set:en');
  const data = await mockBridge(dir).bridge.store.getChatState(42);
  assert.equal(data.access, 'workspace-write');
  assert.equal(data.language, 'en');
  assert.equal(data.webSearch, 'disabled');
  assert.equal(data.replySize, 1000);
  assert.equal(data.selectedThreadId, 'thread-a');
  await press(bridge, 'ui:read');
  assert.equal((await current()).access, 'read-only');
  await press(bridge, 'ui:rename');
  assert.equal((await current()).pendingAction.type, 'rename');
  await press(bridge, 'ui:cancel:manage');
  assert.equal((await current()).pendingAction, null);
});

test('direct chats only, numeric identity overrides a matching username', async t => {
  const { bridge, calls } = mockBridge(await temporaryDirectory(t));
  bridge.config.allowedTelegramUsername = 'allowed';
  await press(bridge, 'ui:writeok', 42, 'group');
  await press(bridge, 'ui:writeok', 99);
  assert.ok(calls.every(c => c.kind === 'answer' && c.options.text === 'Access denied.'));
  assert.deepEqual(await bridge.store.listChatIds(), []);
  const bot = new TelegramBot('test');
  const seen = [];
  bot.onText(/^\/start$/, m => seen.push(m.chat.id));
  const msg = { from: { id: 42 }, text: '/start' };
  await bot.dispatchMessage({ ...msg, chat: { type: 'group', id: -42 } });
  await bot.dispatchMessage({ ...msg, chat: { type: 'private', id: 99 } });
  await bot.dispatchMessage({ ...msg, chat: { type: 'private', id: 42 } });
  assert.deepEqual(seen, [42]);
});

test('feature search reaches a nested screen and does not send its query to Codex', async t => {
  const { bridge, calls } = mockBridge(await temporaryDirectory(t));
  await press(bridge, 'ui:actions');
  await bridge.handlePlainText(42, { id: 42 }, 'уведомления');
  const hit = buttons(calls).find(b => b.text.includes('уведомления'));
  await press(bridge, hit.callback_data);
  assert.ok(buttons(calls).some(b => b.callback_data === 'notify'));
  assert.equal((await bridge.store.getChatState(42)).pendingAction, null);
});

test('lists paginate, ignore stale choices and refuse archive confirmations from another selection', async t => {
  const dir = await temporaryDirectory(t);
  const { bridge, calls } = mockBridge(dir);
  bridge.sessions.getThread = async () => null;
  await bridge.store.setSelectedThread(42, 'first', dir);
  const requests = [];
  bridge.panel.connect = async (_state, fn) => fn({
    list: async () => Array.from({ length: 10 }, (_, n) => ({ model: 'model-' + n, isDefault: n === 0 })),
    call: async method => { requests.push(method); return { thread: { name: 'first' } }; }
  });
  await press(bridge, 'ui:models');
  assert.equal(buttons(calls).filter(b => b.callback_data.includes(':s:')).length, 5);
  await press(bridge, buttons(calls).find(b => b.text === '→').callback_data);
  const chosen = buttons(calls).find(b => b.text === 'model-5');
  await press(bridge, chosen.callback_data);
  assert.equal((await bridge.store.getChatState(42)).model, 'model-5');
  await press(bridge, 'ui:models');
  const stale = buttons(calls)[1].callback_data;
  await press(bridge, 'ui:archiveask');
  const confirm = buttons(calls)[0].callback_data;
  await bridge.store.setSelectedThread(42, 'second', dir);
  await press(bridge, stale);
  await press(bridge, confirm);
  assert.equal((await bridge.store.getChatState(42)).model, 'model-5');
  assert.deepEqual(requests, ['thread/read']);
});

test('search omits out-of-root sessions and results open only in the originating chat', async t => {
  const dir = await temporaryDirectory(t);
  const { bridge, calls } = mockBridge(dir);
  bridge.sessions.listProjects = async () => [];
  bridge.sessions.listThreads = async () => [
    { title: 'Find me', id: 'yes', cwd: dir }, { title: 'Find hidden', id: 'no', cwd: path.dirname(dir) }
  ];
  await bridge.performSearch(42, 'FiNd');
  const entries = buttons(calls);
  assert.ok(entries.some(b => b.text.includes('Find me')));
  assert.ok(!entries.some(b => b.text.includes('hidden')));
  const received = [];
  bridge.selectThread = async (id, thread) => received.push([id, thread]);
  await bridge.panel.open(99, entries[0].callback_data);
  assert.deepEqual(received, []);
  await press(bridge, entries[0].callback_data);
  assert.deepEqual(received, [[42, 'yes']]);
});

test('old interrupt buttons cannot stop a later local task or a different Desktop chat', async t => {
  const { bridge } = mockBridge(await temporaryDirectory(t));
  let stops = 0;
  bridge.interactive.set(42, { started: 100, stop: async () => { stops++; } });
  const button = bridge.stopAction(42, null);
  bridge.interactive.set(42, { started: 101, stop: async () => { stops++; } });
  await press(bridge, button);
  await press(bridge, 'stop:desktop:some-other-chat');
  assert.equal(stops, 0);
  await press(bridge, bridge.stopAction(42, null));
  assert.equal(stops, 1);
});

test('outgoing attachments skip environment files', async t => {
  const dir = await temporaryDirectory(t);
  const { bridge } = mockBridge(dir);
  const file = path.join(dir, '.env.local');
  await fs.writeFile(file, 'placeholder');
  assert.deepEqual(await bridge.resolveOutgoingAttachments('telegram-file: ' + file, dir), []);
});

test('startup checks a private chat username before resuming mirrors in username-only mode', async t => {
  const dir = await temporaryDirectory(t);
  const { bridge } = mockBridge(dir);
  bridge.config.allowedTelegramUserId = null;
  bridge.config.allowedTelegramUsername = 'owner';
  await bridge.store.setSelectedThread(42, 'thread', dir);
  bridge.sessions.getThread = async () => ({ cwd: dir });
  let started = 0;
  bridge.startTailer = async () => { started++; };
  bridge.bot.privateUsername = async () => 'someone-else';
  await bridge.restoreTailers();
  assert.equal(started, 0);
  bridge.bot.privateUsername = async () => 'Owner';
  await bridge.restoreTailers();
  assert.equal(started, 1);
});
test('create project picks a nested parent, persists it and starts the next chat there', async t => {
  const dir = await temporaryDirectory(t);
  const parent = path.join(dir, 'Папка');
  const directory = path.join(parent, 'Мой проект & код');
  await fs.mkdir(parent);
  const { bridge, calls } = mockBridge(dir);
  await bridge.store.setSelectedThread(42, 'old', dir);
  await press(bridge, 'projects:0');
  await press(bridge, buttons(calls).find(item => item.callback_data === 'ui:project-name').callback_data);
  await bridge.handlePlainText(42, { id: 42 }, '..\\escape');
  assert.match(calls.at(-1).text, /допустимое имя/);
  await bridge.handlePlainText(42, { id: 42 }, 'Мой проект & код');
  assert.match(calls.at(-1).text, /Мой проект &amp; код/);
  await press(bridge, buttons(calls).find(item => item.text.includes('Папка')).callback_data);
  const create = buttons(calls).find(item => item.text.includes('Создать здесь')).callback_data;
  await fs.mkdir(directory);
  await press(bridge, create);
  assert.match(calls.at(-1).text, /имя уже занято/);
  await fs.rename(directory, path.join(parent, 'Existing project'));
  await press(bridge, buttons(calls).find(item => item.text.includes('Создать здесь')).callback_data);
  assert.ok((await fs.stat(directory)).isDirectory());
  const reopened = mockBridge(dir);
  const state = await reopened.bridge.store.getChatState(42);
  assert.equal(state.selectedProjectPath, directory);
  assert.equal(state.selectedThreadId, null);
  assert.equal(state.pendingAction, null);
  await press(reopened.bridge, 'projects:0');
  assert.ok(buttons(reopened.calls).some(item => item.text.includes('Мой проект & код')));
  let prompt;
  reopened.bridge.startInteractive = async (id, task, createThread) => {
    prompt = [id, task.prompt, createThread, (await reopened.bridge.store.getChatState(id)).selectedProjectPath];
  };
  await reopened.bridge.handlePlainText(42, { id: 42 }, 'Начать работу');
  assert.deepEqual(prompt, [42, 'Начать работу', true, directory]);
});

test('project creation rejects reserved names and directory links outside the root', async t => {
  const { validProjectName, createProjectFolder, listProjectFolders } = require('../dist/project-folders');
  const root = await temporaryDirectory(t);
  const outside = await temporaryDirectory(t);
  const link = path.join(root, 'junction');
  await fs.symlink(outside, link, 'junction');
  assert.deepEqual(await listProjectFolders(root, root), []);
  await assert.rejects(createProjectFolder(root, link, 'Example'), /outside projects root/);
  await assert.rejects(createProjectFolder(root, outside, 'Example'), /outside projects root/);
  for (const name of ['', '.', '..', '.hidden', 'C:\\name', 'sub/dir', 'COM¹.tmp', 'CON', 'NUL .txt', 'name.']) {
    assert.equal(validProjectName(name), false, name);
  }
  assert.equal(validProjectName('мой пример 01'), true);
});

test('a project choice expires when the owner cancels the wizard', async t => {
  const dir = await temporaryDirectory(t);
  const { bridge, calls } = mockBridge(dir);
  await press(bridge, 'ui:project-name');
  await bridge.handlePlainText(42, { id: 42 }, 'Cancelled');
  const create = buttons(calls).find(item => item.text.includes('Создать здесь')).callback_data;
  await press(bridge, 'projects:0');
  await press(bridge, create);
  assert.match(calls.findLast(c => c.kind === 'edit').text, /Открой список заново/);
  await assert.rejects(fs.stat(path.join(dir, 'Cancelled')), { code: 'ENOENT' });
});
test('Codex output citations send a project PDF once and render its file name', async t => {
  const dir = await temporaryDirectory(t);
  const { bridge, calls } = mockBridge(dir);
  const output = path.join(dir, 'Заголовки & обзор.pdf');
  const source = path.join(dir, 'internal notes.pdf');
  const example = path.join(dir, 'example.pdf');
  for (const file of [output, source, example]) await fs.writeFile(file, '%PDF-test');
  const citation = (file, purpose) => ':codex-file-citation{path="' + file.split(path.sep).join('/') + '" purpose="' + purpose + '"}';
  const text = [
    'Готово.',
    citation(output, 'output'),
    citation(output, 'output'),
    citation(source, 'source'),
    '~~~',
    citation(example, 'output'),
    '~~~',
    String.fromCharCode(96) + citation(example, 'output') + String.fromCharCode(96)
  ].join('\n');
  await bridge.sendAssistantMessage(42, text, dir);
  assert.deepEqual(calls.filter(call => call.kind === 'document').map(call => call.filePath), [await fs.realpath(output)]);
  const reply = calls.find(call => call.kind === 'send').text;
  assert.match(reply, /Заголовки &amp; обзор.pdf/);
  assert.doesNotMatch(reply, /codex-file-citation[^\n]+Заголовки/);
  assert.match(reply, /codex-file-citation[^\n]+example.pdf/);
  const outside = await temporaryDirectory(t);
  const external = path.join(outside, 'outside.pdf');
  await fs.writeFile(external, 'not a project file');
  const junction = path.join(dir, 'junction');
  await fs.symlink(outside, junction, 'junction');
  assert.deepEqual(await bridge.resolveOutgoingAttachments(citation(external, 'output'), dir), []);
  assert.deepEqual(await bridge.resolveOutgoingAttachments(citation(path.join(junction, 'outside.pdf'), 'output'), dir), []);
});
