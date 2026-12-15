const test = require('node:test');
const assert = require('node:assert/strict');
const { InteractiveTask } = require('../dist/interactive');
const { visibleHistory, gitReport } = require('../dist/workspace');
const { liveUsage } = require('../dist/codex-usage');
const { childEnvironment } = require('../dist/app-server');

const context = { threadId: 'thread', turnId: 'turn' };

function taskHarness() {
  const calls = [], notices = [], replies = [];
  let closed = 0, finished = 0;
  const server = {
    async open() {},
    close() { closed++; },
    async call(method, params) {
      calls.push({ method, params });
      if (method === 'thread/start' || method === 'thread/resume') {
        return { thread: { id: 'thread', status: { type: 'idle' } }, model: 'test-model' };
      }
      return { turn: { id: 'turn' } };
    }
  };
  const task = new InteractiveTask(server, {
    access: 'workspace-write', effort: 'medium', profileId: 'default', language: 'ru', webSearch: 'disabled'
  }, {
    async selected(id) { assert.equal(id, 'thread'); },
    async message(text, comment) { replies.push([text, comment]); },
    async notice(text, rows) { notices.push({ text, rows }); },
    async finished() { finished++; }
  });
  return { task, calls, server, notices, replies, counts: () => [closed, finished] };
}

test('Plan uses native read-only mode, reports progress, accepts further instructions and closes once', async () => {
  const { task, calls, server, replies, counts } = taskHarness();
  await task.start('workspace', null, { kind: 'plan', prompt: 'plan please' });
  assert.equal(calls[0].method, 'thread/start');
  assert.equal(calls[0].params.sandbox, 'read-only');
  assert.equal(calls[0].params.approvalsReviewer, 'user');
  assert.equal(calls[1].params.collaborationMode.mode, 'plan');
  assert.equal(calls[1].params.collaborationMode.settings.model, 'test-model');
  server.onEvent('turn/plan/updated', { ...context, plan: [{ step: 'inspect', status: 'completed' }] });
  server.onEvent('turn/diff/updated', { ...context, diff: 'example' });
  assert.equal(task.plan, '✓ inspect');
  assert.equal(task.diff, 'example');
  await task.steer({ prompt: 'one more', images: ['image.jpg'] });
  assert.equal(calls[2].method, 'turn/steer');
  assert.equal(calls[2].params.expectedTurnId, 'turn');
  assert.equal(calls[2].params.input[1].type, 'localImage');
  const item = { type: 'plan', text: 'steps' };
  server.onEvent('item/completed', { ...context, turnId: 'other', item });
  server.onEvent('item/completed', { ...context, item });
  server.onEvent('turn/completed', { ...context, turn: { id: 'turn', status: 'completed' } });
  server.onEvent('item/completed', { ...context, item });
  await task.stream;
  assert.deepEqual(replies, [['steps', false]]);
  assert.deepEqual(counts(), [1, 1]);
});

test('one-use approvals are scoped to this task and cannot be granted by typed text', async () => {
  const { task, server, notices } = taskHarness();
  await task.start('workspace', 'thread', { prompt: 'go' });
  const approve = params => server.onRequest('item/commandExecution/requestApproval', { ...context, ...params });
  await assert.rejects(approve({ threadId: 'other' }));
  assert.deepEqual(await approve({ command: 'x'.repeat(5000) }), { decision: 'decline' });
  assert.deepEqual(await approve({ command: 'cmd', additionalPermissions: {} }), { decision: 'decline' });
  const request = approve({ command: 'git status' });
  const key = notices.at(-1).rows[0][0].callback_data.split(':')[1];
  assert.equal(task.answerText('yes'), false);
  assert.equal(task.answer('wrong', 0), false);
  assert.equal(task.answer(key, 0), true);
  assert.equal(task.answer(key, 0), false);
  assert.deepEqual(await request, { decision: 'accept' });
  const pending = approve({ command: 'another' });
  await task.stop();
  assert.deepEqual(await pending, { decision: 'decline' });
});

test('questions collect answers individually, skip secrets, and interruption only targets the current turn', async () => {
  const { task, server, calls, notices } = taskHarness();
  await task.start('workspace', 'thread', { prompt: 'try skill', skill: { name: 'sample', path: 'file' } });
  assert.equal(calls[0].method, 'thread/resume');
  assert.equal(calls[1].params.input[1].type, 'skill');
  const request = server.onRequest('item/tool/requestUserInput', { ...context, questions: [
    { id: 'private', question: 'password', isSecret: true },
    { id: 'first', question: 'choose', options: [{ label: 'Option A', description: 'description' }] },
    { id: 'second', question: 'details' }
  ] });
  assert.equal(notices.length, 1);
  assert.equal(task.answer(notices[0].rows[0][0].callback_data.split(':')[1], 0), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(task.answerText('some detail'), true);
  assert.deepEqual(await request, { answers: { first: { answers: ['Option A'] }, second: { answers: ['some detail'] } } });
  await task.stop();
  assert.deepEqual(calls.at(-1), { method: 'turn/interrupt', params: context });
});

test('stopping before launch prevents any calls, review and compaction use their own endpoints', async () => {
  const early = taskHarness();
  await early.task.stop();
  await early.task.start('workspace', null, { prompt: 'test' });
  assert.equal(early.calls.length, 0);
  for (const [kind, endpoint] of [['review', 'review/start'], ['compact', 'thread/compact/start']]) {
    const { task, calls } = taskHarness();
    await task.start('workspace', 'thread', { kind, prompt: '' });
    assert.equal(calls.at(-1).method, endpoint);
    if (kind === 'review') assert.equal(calls[0].params.sandbox, 'read-only');
  }
});

test('history includes visible messages and plans, filters search and excludes internal items', () => {
  const turns = [{ items: [
    { type: 'userMessage', content: [{ type: 'text', text: 'Пример' }] },
    { type: 'reasoning', text: 'internal' }, { type: 'commandExecution', text: 'private' },
    { type: 'agentMessage', text: 'Ответ' }, { type: 'plan', text: 'План' }
  ] }];
  assert.equal(visibleHistory(turns, true, 'ОТВЕТ'), 'Codex\nОтвет');
  const all = visibleHistory(turns, false);
  assert.match(all, /Пример/);
  assert.match(all, /План/);
  assert.doesNotMatch(all, /private|internal/);
});

test('live limits use seconds, fall back on missing data, and child processes omit bot credentials', async t => {
  assert.equal(liveUsage({}), null);
  const usage = liveUsage({ primary: { windowDurationMins: 300, usedPercent: 21, resetsAt: 1800000000 } });
  assert.equal(usage.primary.windowMinutes, 300);
  assert.equal(Date.parse(usage.primary.resetsAt), 1800000000000);
  const initial = process.env.BOT_TOKEN;
  t.after(() => { if (initial == null) delete process.env.BOT_TOKEN; else process.env.BOT_TOKEN = initial; });
  process.env.BOT_TOKEN = 'example';
  assert.equal(childEnvironment().BOT_TOKEN, undefined);
  assert.equal(process.env.BOT_TOKEN, 'example');
  await assert.rejects(gitReport('.', 'unsupported'), /Unknown Git view/);
});
