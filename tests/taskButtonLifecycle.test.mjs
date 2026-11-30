import test from 'node:test';
import assert from 'node:assert/strict';
import { createRenderer, createSSRApp, h, reactive, nextTick } from 'vue';
import { renderToString } from '@vue/server-renderer';
import { ElButton, ElForm, ElInput, ElRadioGroup, ElRadio, ID_INJECTION_KEY } from 'element-plus';
import { fakeTable, loadModules } from './helpers.mjs';

const flush = async () => { await new Promise(setImmediate); await nextTick(); };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const storageKey = 'blogger_search_stream_task_v1';
const writesTaskProgress = key => key === storageKey || key.startsWith(storageKey + ':progress:');
const writesFinishedMarker = key => writesTaskProgress(key) && key.endsWith(':finished');

test('独立作者旧20条追加批次部分落表后再次超时，只补原批次，后续正常恢复40条且按 ID 筛选', async t => {
  const history = Array.from({ length: 20000 }, (_, index) => ({ recordId: `old-${index}`, fields: { id: `unrelated-${index}` } }));
  history[0].fields.id = 'author-1';
  history[1].fields.id = 'author-21';
  const authors = Array.from({ length: 60 }, (_, index) => ({ user_id: `author-${index + 1}` }));
  const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }], history);
  const reads = [], writes = [], ranges = [];
  table.getRecordsByPage = async ({ filter, pageToken, pageSize }) => {
    reads.push(filter);
    const candidates = filter ? table.records.filter(row => filter.conditions.some(condition => row.fields[condition.fieldId] === condition.value)) : table.records;
    const start = Number(pageToken || 0), end = start + pageSize;
    return { records: candidates.slice(start, end), hasMore: end < candidates.length, pageToken: String(end) };
  };
  const add = table.addRecords;
  await add(authors.slice(0, 7).map(row => [{ fieldId: 'id', value: row.user_id }]));
  table.addRecords = async rows => {
    writes.push(rows.length);
    if (writes.length === 1) { await add(rows.slice(0, 5)); throw new Error('模拟补写响应超时'); }
    return add(rows);
  };
  const scheduled = [], timeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if ([2000, 4000, 8000, 16000, 30000].includes(ms)) { scheduled.push(callback); return {}; }
    return timeout(callback, ms, ...args);
  });
  const host = await mount(t, host => {
    host.state.tables.push(table);
    host.state.saved[storageKey] = { taskId: 'old-short-task', baseId: 'base-1', targetTableId: 'target', cursor: '',
      selectedFieldKeys: ['user_id'], writeMode: 'append', appendState: { totalCount: 20, pending: {
        fieldIds: ['id'], keys: authors.slice(0, 20).map(row => JSON.stringify([row.user_id])), knownRecordIds: ['old-0'],
      } } };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.url.endsWith('/list')) {
        const start = Number(config.data.after_id || 0), end = Math.min(start + config.data.limit, authors.length);
        ranges.push(config.data.limit);
        return { data: { sta: 0, data: { items: authors.slice(start, end), next_cursor: String(end), has_more: end < authors.length } } };
      }
      if (config.url.includes('/search/task?')) return { data: { sta: 0, data: { status: 1 } } };
      return request(config);
    };
  });
  for (let i = 0; i < 8 && !scheduled.length; i++) await flush();
  assert.equal(ranges[0], 20);
  assert.equal(table.records.length, 20012);
  assert.equal(host.state.saved[storageKey].cursor, '');
  assert.equal(scheduled.length, 1);
  await scheduled.shift()();
  assert.deepEqual(ranges.slice(0, 3), [20, 20, 40]);
  assert.deepEqual(writes, [13, 8, 40]);
  assert.deepEqual(table.records.slice(20000).map(row => row.fields.id), authors.map(row => row.user_id));
  assert.deepEqual(table.records.slice(0, 2).map(row => row.recordId), ['old-0','old-1']);
  assert.deepEqual(reads.map(filter => filter?.conditions.length), [20, 20, 40]);
});

async function mount(t, configure = () => {}, existingHost = null) {
  const host = existingHost || await loadModules(['/src/components/BloggerSearch.vue'], 'development', { mockAxios: true });
  const component = host.modules[0].default, requests = existingHost?.requests || [];
  if (!existingHost) host.sdk.base.getTableList = async () => [];
  if (!existingHost) host.state.axiosHandler = async config => {
    requests.push(config);
    if (config.url.endsWith('/cancel')) return { data: { sta: 0 } };
    if (config.url.endsWith('/list')) return { data: { sta: 0, data: { items: [] } } };
    if (config.url.includes('table-output-config')) return { data: { sta: 0, data: [] } };
    return { data: { sta: 0, data: config.method === 'post' ? { task_id: 'new' } : { status: 0 } } };
  };
  configure(host);
  const props = reactive({ api_key: 'test-key', apiKeySaving: false });
  let view;
  const renderer = createRenderer({ createElement: () => ({}), createText: () => ({}), createComment: () => ({}), insert() {}, remove() {}, setElementText() {}, setText() {}, setComment() {}, patchProp() {}, parentNode: () => null, nextSibling: () => null });
  const app = renderer.createApp({ setup() { view = component.setup(props, { expose() {}, emit() {} }); return () => h('div'); } });
  app.provide(Symbol.for('v-scx'), {});
  let unmounted = false;
  const unmount = () => { if (!unmounted) { unmounted = true; app.unmount(); } };
  t.after(async () => { unmount(); if (!existingHost) await host.close(); });
  app.mount({}); await flush();
  const html = async () => {
    const preview = createSSRApp({ setup: () => view, ssrRender: component.ssrRender });
    preview.config.warnHandler = () => {};
    for (const [name, component] of Object.entries({ ElButton, ElForm, ElInput, ElRadioGroup, ElRadio })) preview.component(name, component);
    preview.provide(ID_INJECTION_KEY, { prefix: 1, current: 0 });
    return renderToString(preview);
  };
  const button = async () => {
    const output = await html();
    const node = [...output.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].find(match => match[1].includes('commit-btn'));
    assert.ok(node);
    return { text: node[2].replace(/<[^>]+>/g, '').trim(), disabled: /\sdisabled\b/.test(node[1]), loading: node[1].includes('is-loading') };
  };
  return { ...host, props, view, button, html, requests, unmount };
}

test('任务身份准备好前保持准备中，首轮轮询未返回时可停止且不会重复取消', async t => {
  const selection = deferred(), status = deferred(); let running;
  const host = await mount(t);
  host.sdk.base.getSelection = async () => { await selection.promise; return { baseId: 'base-1' }; };
  const request = host.state.axiosHandler;
  host.state.axiosHandler = async config => {
    if (config.method === 'get' && config.url.includes('/blogger/search/task')) { await status.promise; return { data: { sta: 0, data: { status: 3 } } }; }
    return request(config);
  };
  try {
    host.view.form.value.keyword = '猫';
    running = host.view.handleTaskAction(); await flush();
    assert.deepEqual(await host.button(), { text: '准备中…', disabled: true, loading: true });
    assert.equal(host.view.taskId.value, '');
    selection.resolve(); await flush();
    assert.equal(host.state.saved[storageKey].taskId, 'new');
    assert.deepEqual(await host.button(), { text: '停止任务', disabled: false, loading: false });
    await host.view.handleTaskAction(); await host.view.handleTaskAction();
    assert.equal(host.requests.filter(config => config.url.endsWith('/cancel')).length, 1);
    assert.deepEqual(await host.button(), { text: '正在停止…', disabled: true, loading: true });
    status.resolve(); await running;
    assert.deepEqual(await host.button(), { text: '立即执行', disabled: false, loading: false });
  } finally { selection.resolve(); status.resolve(); await running; }
});

test('恢复同一任务时首轮轮询等待不禁用已可用的停止入口', async t => {
  const status = deferred();
  const host = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1' };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.method === 'get' && config.url.includes('/blogger/search/task')) { await status.promise; return { data: { sta: 0, data: { status: 3 } } }; }
      return request(config);
    };
  });
  try {
    assert.equal(host.view.searchTask.getActiveTask().taskId, 'old');
    assert.deepEqual(await host.button(), { text: '停止任务', disabled: false, loading: false });
    await host.view.handleTaskAction();
    assert.equal(host.requests.find(config => config.url.endsWith('/cancel')).data.task_id, 'old');
    assert.deepEqual(await host.button(), { text: '正在停止…', disabled: true, loading: true });
  } finally { status.resolve(); await flush(); }
});

test('旧任务保存失败需重开时，更换密钥不能清保护或创建新任务覆盖旧进度', async t => {
  const host = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1' };
    const save = host.sdk.bridge.setData; let failures = 0;
    host.sdk.bridge.setData = async (key, value) => {
      if (writesTaskProgress(key) && failures++ < 2) throw new Error('飞书写入任务进度失败');
      return save(key, value);
    };
  });
  assert.equal(host.view.noticeRequiresReopen.value, true);
  host.props.api_key = 'updated-key'; await flush();
  assert.deepEqual(await host.button(), { text: '请重新进入插件恢复', disabled: true, loading: false });
  assert.match(host.view.taskNotice.value, /飞书写入任务进度失败/);
  host.view.form.value.keyword = '猫';
  await host.view.handleTaskAction(); await host.view.submit();
  assert.equal(host.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 0);
  assert.equal(host.view.searchTask.getActiveTask(), null);
  assert.equal(host.state.saved[storageKey].taskId, 'old');
});

test('普通鉴权暂停仍允许换密钥恢复原任务，不误用重开保护', async t => {
  const host = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1' };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.method === 'get' && config.url.includes('/blogger/search/task') && config.headers.authorization === 'Bearer test-key') throw Object.assign(new Error('密钥失效'), { code: 'INVALID_API_KEY' });
      return request(config);
    };
  });
  assert.equal(host.view.noticeRequiresReopen.value, false);
  host.props.api_key = 'updated-key'; await flush();
  assert.equal(host.view.searchTask.getActiveTask().taskId, 'old');
  assert.deepEqual(await host.button(), { text: '停止任务', disabled: false, loading: false });
  assert.equal(host.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 0);
});

for (const stage of ['getData', 'getSelection']) {
  test(`恢复进度${stage}只读失败后可同页恢复，不误建新任务`, async t => {
    let blocked = true, readingTask = false;
    const host = await mount(t, host => {
      host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1', cursor: 'old-cursor', writtenCount: 20 };
      const read = host.sdk.bridge.getData, selection = host.sdk.base.getSelection;
      host.sdk.bridge.getData = async key => {
        if (writesTaskProgress(key)) {
          readingTask = true;
          if (stage === 'getData' && blocked) throw new Error('临时读取恢复进度失败');
        }
        return read(key);
      };
      host.sdk.base.getSelection = async () => {
        if (stage === 'getSelection' && readingTask && blocked) throw new Error('临时读取当前表格失败');
        return selection();
      };
    });
    assert.equal(host.view.noticeRequiresReopen.value, false);
    assert.deepEqual(await host.button(), { text: '恢复任务', disabled: false, loading: false });
    assert.match(host.view.taskNotice.value, /临时读取/);
    assert.doesNotMatch(host.view.taskNotice.value, /关闭|重新进入/);
    await host.view.handleTaskAction();
    assert.deepEqual(await host.button(), { text: '恢复任务', disabled: false, loading: false });
    assert.equal(host.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 0);
    blocked = false;
    host.view.form.value.keyword = '新的关键词';
    await host.view.handleTaskAction();
    assert.equal(host.view.searchTask.getActiveTask().taskId, 'old');
    assert.equal(host.view.searchTask.getActiveTask().cursor, 'old-cursor');
    assert.equal(host.state.saved[storageKey].writtenCount, 20);
    assert.equal(host.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 0);
    assert.deepEqual(await host.button(), { text: '停止任务', disabled: false, loading: false });
  });
}

for (const applied of [false, true]) {
  test(`终态清理失败（已生效=${applied}）不误报完成，同页重试确认清理后才开放新任务`, async t => {
    let clearAttempts = 0;
    const host = await mount(t, host => {
      host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1', cursor: 'last-cursor', writtenCount: 20 };
      const save = host.sdk.bridge.setData, request = host.state.axiosHandler;
      host.sdk.bridge.setData = async (key, value) => {
        if (writesFinishedMarker(key) && ++clearAttempts === 1) {
          if (applied) await save(key, value);
          throw new Error('清理请求连接失败');
        }
        return save(key, value);
      };
      host.state.axiosHandler = async config => config.method === 'get' && config.url.includes('/blogger/search/task')
        ? { data: { sta: 0, data: { status: 1 } } } : request(config);
    });
    assert.deepEqual(await host.button(), { text: '恢复任务', disabled: false, loading: false });
    assert.equal(host.view.toastType.value, 'error');
    assert.match(host.view.taskNotice.value, /清理.*失败/);
    assert.doesNotMatch(host.view.toastText.value, /处理完成/);
    await host.view.handleTaskAction();
    assert.deepEqual(host.state.saved[storageKey], {});
    assert.deepEqual(await host.button(), { text: '立即执行', disabled: false, loading: false });
    assert.equal(host.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 0);
    assert.equal(host.state.tables.length, 0, '重试清理不应创建或写入表格');
    assert.equal(clearAttempts, applied ? 1 : 2);
  });
}

test('终态清理失败晚于卸载时不回写旧页面，新实例可清理原任务', async t => {
  const gate = deferred(); let clearAttempts = 0;
  const old = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1', cursor: 'last-cursor', writtenCount: 20 };
    const save = host.sdk.bridge.setData, request = host.state.axiosHandler;
    host.sdk.bridge.setData = async (key, value) => {
      if (writesFinishedMarker(key) && ++clearAttempts === 1) {
        await gate.promise;
        throw new Error('旧清理请求失败');
      }
      return save(key, value);
    };
    host.state.axiosHandler = async config => config.method === 'get' && config.url.includes('/blogger/search/task')
      ? { data: { sta: 0, data: { status: 1 } } } : request(config);
  });
  try {
    old.unmount();
    const reopened = await mount(t, () => {}, old);
    assert.deepEqual(await reopened.button(), { text: '准备中…', disabled: true, loading: true });
    gate.resolve(); await flush();
    assert.equal(old.view.toastVisible.value, false);
    assert.equal(old.view.taskNotice.value, '');
    assert.deepEqual(old.state.saved[storageKey], {});
    assert.deepEqual(await reopened.button(), { text: '立即执行', disabled: false, loading: false });
    assert.equal(reopened.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 0);
  } finally { gate.resolve(); await flush(); }
});

test('暂停后按钮说明恢复旧任务，恢复和完成后随实际动作切换', async t => {
  let authInvalid = true, status = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1', cursor: 'old-cursor' };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.method === 'get' && config.url.includes('/blogger/search/task')) {
        if (authInvalid) throw Object.assign(new Error('密钥失效'), { code: 'INVALID_API_KEY' });
        return { data: { sta: 0, data: { status, processed: 0 } } };
      }
      return request(config);
    };
  });
  assert.deepEqual(await host.button(), { text: '恢复任务', disabled: false, loading: false });
  authInvalid = false;
  host.view.form.value.keyword = '新的关键词';
  await host.view.handleTaskAction();
  assert.equal(host.view.searchTask.getActiveTask().taskId, 'old');
  assert.equal(host.view.searchTask.getActiveTask().cursor, 'old-cursor');
  assert.equal(host.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 0);
  assert.deepEqual(await host.button(), { text: '停止任务', disabled: false, loading: false });
  status = 1;
  t.mock.timers.tick(2000); await flush();
  assert.equal(host.view.taskId.value, '');
  assert.deepEqual(await host.button(), { text: '立即执行', disabled: false, loading: false });
  await host.view.handleTaskAction();
  assert.equal(host.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 1);
});

for (const phase of ['identity', 'poll']) {
  test(`新建任务${phase}保存失败后保持保护，不能再次创建覆盖原任务`, async t => {
    let writes = 0;
    const host = await mount(t, host => {
      const save = host.sdk.bridge.setData;
      host.sdk.bridge.setData = async (key, value) => {
        if (writesTaskProgress(key) && (phase === 'identity' || writes++ > 0)) throw new Error('保存任务进度失败');
        return save(key, value);
      };
    });
    host.view.form.value.keyword = '猫';
    await host.view.handleTaskAction(); await flush();
    const paused = await host.button();
    assert.equal(host.view.noticeRequiresReopen.value, phase === 'poll');
    assert.equal(paused.disabled, phase === 'poll');
    assert.equal(paused.text, phase === 'identity' ? '恢复任务' : '请重新进入插件恢复');
    if (phase === 'identity') assert.match(host.view.taskNotice.value, /保存任务进度失败/);
    host.props.api_key = 'updated-key'; await flush();
    await host.view.handleTaskAction(); await host.view.submit();
    assert.equal(host.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 1);
    assert.equal(host.view.searchTask.getActiveTask(), null);
    if (phase === 'poll') assert.equal(host.state.saved[storageKey].taskId, 'new');
  });
}

test('终态清理等待时不再提供停止，但清理完成前不能创建下一任务', async t => {
  const clear = deferred();
  const host = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1' };
    const save = host.sdk.bridge.setData;
    host.sdk.bridge.setData = async (key, value) => {
      if (writesTaskProgress(key) && !value.taskId) await clear.promise;
      return save(key, value);
    };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => config.method === 'get' && config.url.includes('/blogger/search/task')
      ? { data: { sta: 0, data: { status: 1 } } } : request(config);
  });
  try {
    assert.equal(host.view.searchTask.getActiveTask(), null);
    assert.deepEqual(await host.button(), { text: '执行中…', disabled: true, loading: true });
    await host.view.handleTaskAction(); await host.view.submit();
    assert.equal(host.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 0);
    clear.resolve(); await flush();
    assert.deepEqual(await host.button(), { text: '立即执行', disabled: false, loading: false });
  } finally { clear.resolve(); await flush(); }
});

test('创建响应晚返回只保存身份供新实例恢复，不启动已卸载页面', async t => {
  const reply = deferred(), sent = deferred(); let creating, creates = 0;
  const old = await mount(t, host => {
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.method === 'post' && config.url.endsWith('/blogger/search/task')) {
        creates++; sent.resolve(); await reply.promise;
        return { data: { sta: 0, data: { task_id: 'late-task' } } };
      }
      return request(config);
    };
  });
  try {
    old.view.form.value.keyword = '猫';
    creating = old.view.handleTaskAction(); await sent.promise; old.unmount();
    const reopened = await mount(t, () => {}, old);
    assert.equal(reopened.view.initializing.value, true);
    await reopened.view.handleTaskAction(); await reopened.view.submit();
    assert.equal(creates, 1);
    reply.resolve(); await creating; await flush();
    assert.equal(old.view.searchTask.getActiveTask(), null);
    assert.equal(old.view.toastVisible.value, false);
    assert.equal(reopened.view.searchTask.getActiveTask().taskId, 'late-task');
    assert.equal(reopened.state.saved[storageKey].taskId, 'late-task');
    assert.equal(reopened.requests.filter(config => config.url.includes('task?task_id=late-task')).length, 1);
  } finally { reply.resolve(); await creating; await flush(); }
});

test('初始化读取晚返回不在卸载实例恢复任务', async t => {
  const fields = deferred();
  const old = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1' };
    const get = host.sdk.bridge.getData;
    host.sdk.bridge.getData = async key => {
      if (key === 'blogger_search_selected_fields_v1') await fields.promise;
      return get(key);
    };
  });
  try {
    old.unmount(); fields.resolve(); await flush();
    assert.equal(old.view.searchTask.getActiveTask(), null);
    assert.equal(old.requests.filter(config => config.url.includes('task?task_id=old')).length, 0);
    const reopened = await mount(t, () => {}, old);
    assert.equal(reopened.view.searchTask.getActiveTask().taskId, 'old');
    assert.equal(reopened.requests.filter(config => config.url.includes('task?task_id=old')).length, 1);
  } finally { fields.resolve(); await flush(); }
});

test('重进先等待旧清理，完成后新任务记录不被旧实例擦除', async t => {
  const clear = deferred(), entered = deferred(); let clears = 0;
  const old = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'previous', baseId: 'base-1' };
    const save = host.sdk.bridge.setData, request = host.state.axiosHandler;
    host.sdk.bridge.setData = async (key, value) => {
      if (writesFinishedMarker(key) && ++clears === 1) { entered.resolve(); await clear.promise; }
      return save(key, value);
    };
    host.state.axiosHandler = async config => config.url.includes('task?task_id=previous')
      ? { data: { sta: 0, data: { status: 1 } } } : request(config);
  });
  try {
    await entered.promise; old.unmount();
    const reopened = await mount(t, () => {}, old);
    assert.equal(reopened.view.initializing.value, true);
    await reopened.view.submit();
    assert.equal(reopened.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 0);
    clear.resolve(); await flush();
    assert.equal(old.view.toastVisible.value, false);
    reopened.view.form.value.keyword = '猫'; await reopened.view.handleTaskAction();
    assert.equal(reopened.state.saved[storageKey].taskId, 'new');
    assert.equal(reopened.view.searchTask.getActiveTask().taskId, 'new');
    assert.equal(clears, 1);
  } finally { clear.resolve(); await flush(); }
});

test('后续定时轮询保存和补存失败时正确暂停，不留下永久停止状态', async t => {
  const host = await mount(t), scheduled = [];
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if ([2000, 4000, 8000, 16000, 30000].includes(ms)) { scheduled.push(callback); return {}; }
    return timeout(callback, ms, ...args);
  });
  host.view.form.value.keyword = '猫'; await host.view.handleTaskAction();
  assert.equal(scheduled.length, 1);
  const save = host.sdk.bridge.setData; let attempts = 0;
  host.sdk.bridge.setData = async (key, value) => {
    if (writesTaskProgress(key)) { attempts++; throw new Error('后续保存失败'); }
    return save(key, value);
  };
  await scheduled.shift()(); await flush();
  assert.equal(attempts, 2);
  assert.equal(scheduled.length, 0);
  assert.equal(host.view.loading.value, false);
  assert.equal(host.view.noticeRequiresReopen.value, true);
  assert.match(host.view.taskNotice.value, /后续保存失败/);
  assert.equal((await host.button()).disabled, true);
  await host.view.handleTaskAction();
  assert.equal(host.requests.filter(config => config.url.endsWith('/cancel')).length, 0);
});

for (const confirmed of [{ status: 3 }, { status: 0, cancel_requested: true }, { status: 0, status_text: 'cancel_requested' }]) {
  test(`恢复已确认停止状态${JSON.stringify(confirmed)}，首轮状态等待不重复取消`, async t => {
    const status = deferred();
    const host = await mount(t, host => {
      host.state.saved[storageKey] = { taskId: 'stopped', baseId: 'base-1', latestStatus: confirmed };
      const request = host.state.axiosHandler;
      host.state.axiosHandler = async config => {
        if (config.url.includes('task?task_id=stopped')) { await status.promise; return { data: { sta: 0, data: { status: 3 } } }; }
        return request(config);
      };
    });
    try {
      assert.deepEqual(await host.button(), { text: '正在停止…', disabled: true, loading: true });
      assert.match(host.view.toastText.value, /正在停止任务.*请勿关闭插件，关闭会中断数据写入/);
      await host.view.handleTaskAction(); await host.view.cancel();
      assert.equal(host.requests.filter(config => config.url.endsWith('/cancel')).length, 0);
    } finally { status.resolve(); await flush(); }
  });
}


test('身份保存尚未结束时重进等待旧保存，只由新实例轮询', async t => {
  const writing = deferred(), release = deferred(); let creating;
  const old = await mount(t);
  const save = old.sdk.bridge.setData;
  old.sdk.bridge.setData = async (key, value) => {
    if (writesTaskProgress(key)) { writing.resolve(); await release.promise; }
    return save(key, value);
  };
  try {
    old.view.form.value.keyword = '猫';
    creating = old.view.handleTaskAction(); await writing.promise; old.unmount();
    const reopened = await mount(t, () => {}, old);
    assert.equal(reopened.view.initializing.value, true);
    await reopened.view.submit();
    release.resolve(); await creating; await flush();
    assert.equal(old.view.searchTask.getActiveTask(), null);
    assert.equal(reopened.view.searchTask.getActiveTask().taskId, 'new');
    assert.equal(reopened.requests.filter(config => config.url.includes('task?task_id=new')).length, 1);
    assert.equal(reopened.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 1);
  } finally { release.resolve(); await creating; await flush(); }
});

test('创建成功但身份保存失败，重进补存原身份而不重复创建', async t => {
  const old = await mount(t);
  const save = old.sdk.bridge.setData;
  old.sdk.bridge.setData = async (key, value) => {
    if (writesTaskProgress(key)) throw new Error('身份保存失败');
    return save(key, value);
  };
  old.view.form.value.keyword = '猫'; await old.view.handleTaskAction();
  assert.equal(old.state.saved[storageKey], undefined);
  assert.equal((await old.button()).text, '恢复任务');
  old.unmount(); old.sdk.bridge.setData = save;
  const reopened = await mount(t, () => {}, old);
  assert.equal(reopened.view.searchTask.getActiveTask().taskId, 'new');
  assert.equal(reopened.state.saved[storageKey].taskId, 'new');
  assert.equal(reopened.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 1);
  assert.deepEqual(await reopened.button(), { text: '停止任务', disabled: false, loading: false });
});


for (const scenario of ['upsert', 'append', 'new-table', 'new-table-write-failed']) {
  test(`旧批次写入等待时重进${scenario}，完成并保存游标前不恢复或重复新增`, async t => {
    const entered = deferred(), release = deferred(); let old, resultReads = 0;
    const newTable = scenario.startsWith('new-table');
    let failWrite = scenario === 'new-table-write-failed';
    try {
      old = await mount(t, host => {
        const wrap = table => {
          const add = table.addRecords;
          table.addRecords = async batch => {
            entered.resolve(); await release.promise;
            if (failWrite) { failWrite = false; throw new Error('首次写入失败'); }
            return add(batch);
          };
        };
        if (newTable) {
          const add = host.sdk.base.addTable;
          host.sdk.base.addTable = async config => { const result = await add(config); wrap(host.state.tables.at(-1)); return result; };
        } else {
          const table = fakeTable('target', '已有作者', [
            { id: 'author', name: '作者ID', type: 1 }, { id: 'platform', name: '平台', type: 1 },
          ]);
          wrap(table); host.state.tables.push(table);
        }
        host.state.saved[storageKey] = {
          taskId: 'same-task', baseId: 'base-1', targetTableId: newTable ? '' : 'target',
          selectedFieldKeys: ['user_id', 'social_type'], writeMode: scenario === 'append' ? 'append' : 'upsert', cursor: '',
        };
        const request = host.state.axiosHandler;
        host.state.axiosHandler = async config => {
          if (config.url.endsWith('/list')) {
            if (!config.data.after_id) resultReads++;
            return { data: { sta: 0, data: config.data.after_id ? { items: [] }
              : { items: [{ user_id: 'author-1', social_type: 'xhs' }], next_cursor: 'next', has_more: false } } };
          }
          return request(config);
        };
      });
      await entered.promise; old.unmount();
      const reopened = await mount(t, () => {}, old);
      assert.equal(reopened.view.initializing.value, true);
      assert.equal(reopened.requests.filter(config => config.url.includes('task?task_id=same-task')).length, 1);
      assert.equal((await reopened.button()).disabled, true);
      release.resolve(); await flush();
      assert.equal(reopened.state.tables.length, 1);
      assert.equal(reopened.state.tables[0].records.length, 1);
      assert.equal(reopened.state.saved[storageKey].cursor, 'next');
      assert.equal(reopened.state.saved[storageKey].writtenCount, 1);
      assert.equal(reopened.state.saved[storageKey].targetTableId, reopened.state.tables[0].id);
      assert.equal(reopened.view.searchTask.getActiveTask().taskId, 'same-task');
      assert.equal(old.view.searchTask.getActiveTask(), null);
      assert.equal(old.view.toastVisible.value, false);
      assert.deepEqual(await reopened.button(), { text: '停止任务', disabled: false, loading: false });
      assert.equal(reopened.requests.filter(config => config.url.includes('task?task_id=same-task')).length, 2);
      assert.equal(resultReads, scenario === 'new-table-write-failed' ? 2 : 1);
    } finally { release.resolve(); await flush(); }
  });
}

for (const failures of [1, 2]) {
  test(`旧批次已写入但进度连续${failures}次保存失败，重进仅补存游标不重发已成功写入`, async t => {
    const entered = deferred(), release = deferred(); let progressSaves = 0, resultReads = 0;
    const old = await mount(t, host => {
      const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }]);
      const add = table.addRecords;
      table.addRecords = async batch => { entered.resolve(); await release.promise; return add(batch); };
      host.state.tables.push(table);
      host.state.saved[storageKey] = { taskId: 'same-task', baseId: 'base-1', targetTableId: 'target', selectedFieldKeys: ['user_id'], writeMode: 'append', cursor: '' };
      const save = host.sdk.bridge.setData;
      host.sdk.bridge.setData = async (key, task) => {
        if (writesTaskProgress(key) && task.cursor === 'next' && ++progressSaves <= failures) throw new Error('批次进度保存失败');
        return save(key, task);
      };
      const request = host.state.axiosHandler;
      host.state.axiosHandler = async config => {
        if (config.url.endsWith('/list')) {
          if (!config.data.after_id) resultReads++;
          return { data: { sta: 0, data: config.data.after_id ? { items: [] } : { items: [{ user_id: 'author-1' }], next_cursor: 'next', has_more: false } } };
        }
        return request(config);
      };
    });
    try {
      await entered.promise; old.unmount();
      let reopened = await mount(t, () => {}, old);
      release.resolve(); await flush();
      assert.equal(reopened.state.tables[0].records.length, 1);
      if (failures === 2) {
        assert.equal(reopened.view.noticeRequiresReopen.value, true);
        assert.match(reopened.view.taskNotice.value, /批次进度保存失败/);
        assert.equal((await reopened.button()).disabled, true);
        reopened.unmount();
        reopened = await mount(t, () => {}, old);
      }
      assert.equal(reopened.state.saved[storageKey].cursor, 'next');
      assert.equal(reopened.view.searchTask.getActiveTask().cursor, 'next');
      assert.equal(resultReads, 1);
    } finally { release.resolve(); await flush(); }
  });
}


for (const mode of ['append', 'upsert']) {
  test(`${mode}写入已生效但响应超时，原页重试和重进均不重复新增`, async t => {
    const entered = deferred(), release = deferred();
    const scheduled = [], timeout = globalThis.setTimeout;
    let host;
    try {
      host = await mount(t, host => {
        const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }, { id: 'platform', name: '平台', type: 1 }]);
        const add = table.addRecords; let fail = true;
        table.addRecords = async batch => {
          if (fail) { fail = false; entered.resolve(); await release.promise; await add(batch); throw new Error('写入生效但响应超时'); }
          return add(batch);
        };
        host.state.tables.push(table);
        host.state.saved[storageKey] = { taskId: 'same-task', baseId: 'base-1', targetTableId: 'target', selectedFieldKeys: ['user_id', 'social_type'], writeMode: mode, cursor: '' };
        const request = host.state.axiosHandler;
        host.state.axiosHandler = async config => config.url.endsWith('/list')
          ? { data: { sta: 0, data: config.data.after_id ? { items: [] } : { items: [{ user_id: 'author-1', social_type: 'xhs' }], next_cursor: 'next', has_more: false } } }
          : request(config);
      });
      await entered.promise;
      t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
        if ([2000, 4000, 8000, 16000, 30000].includes(ms)) { scheduled.push(callback); return {}; }
        return timeout(callback, ms, ...args);
      });
      if (mode === 'append') {
        host.unmount();
        const reopened = await mount(t, () => {}, host);
        release.resolve(); await flush();
        assert.equal(reopened.state.tables[0].records.length, 1);
        assert.equal(reopened.state.saved[storageKey].cursor, 'next');
        assert.equal(reopened.state.saved[storageKey].writtenCount, 1);
      } else {
        release.resolve(); await flush();
        assert.equal(scheduled.length, 1);
        await scheduled.shift()();
        assert.equal(host.state.tables[0].records.length, 1);
        assert.equal(host.state.saved[storageKey].cursor, 'next');
        assert.equal(host.state.saved[storageKey].writtenCount, 1);
      }
    } finally { release.resolve(); await flush(); }
  });
}


test('写入前核对检查点保存失败时，不发送SDK新增，仍可结束已确认的原任务', async t => {
  let status = 0, rejectEnding = true, stops = 0;
  const host = await mount(t, host => {
    const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }]);
    host.state.tables.push(table);
    host.state.saved[storageKey] = { taskId: 'task', baseId: 'base-1', targetTableId: 'target', selectedFieldKeys: ['user_id'], writeMode: 'append', cursor: '' };
    const save = host.sdk.bridge.setData;
    host.sdk.bridge.setData = async (key, task) => {
      if (writesFinishedMarker(key) && rejectEnding) return false;
      if (writesTaskProgress(key) && task.appendState?.pending) throw new Error('保存批次核对进度失败');
      return save(key, task);
    };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.url.endsWith('/list')) {
        return { data: { sta: 0, data: { items: [{ user_id: 'a' }], next_cursor: 'next', has_more: false } } };
      }
      if (config.url.endsWith('/cancel')) {
        assert.equal(config.data.task_id, 'task');
        stops++;
        return { data: { sta: 0, data: { status: 0, cancel_requested: true } } };
      }
      if (config.url.includes('task?task_id=task')) return { data: { sta: 0, data: { status } } };
      return request(config);
    };
  });
  assert.equal(host.state.tables[0].records.length, 0);
  assert.equal(host.state.tables[0].writes, 0);
  assert.equal(host.view.noticeRequiresReopen.value, true);
  assert.match(host.view.taskNotice.value, /保存批次核对进度失败/);
  assert.equal((await host.button()).disabled, true);
  await host.view.submit();
  assert.equal(host.state.tables[0].writes, 0);
  assert.match(await host.html(), /append-end-write-btn/);
  await host.view.resumeTask('paused');
  assert.match(host.view.taskNotice.value, /任务正在停止/);
  assert.equal((await host.button()).disabled, true);
  status = 3;
  await host.view.resumeTask('paused');
  assert.match(host.view.taskNotice.value, /保存任务结束状态失败/);
  assert.equal((await host.button()).disabled, true);
  assert.match(await host.html(), /append-end-write-btn/);
  rejectEnding = false;
  await host.view.resumeTask('paused');
  assert.equal((await host.button()).text, '立即执行');
  assert.deepEqual(host.state.saved[storageKey], {});
  assert.equal(host.state.tables[0].writes, 0);
  assert.equal(stops, 1);
});

test('批次已落表但进度持续保存失败，重进后结束任务保留已写入的行', async t => {
  let status = 0, progressSaves = 0, resultReads = 0;
  let markers = 0;
  const host = await mount(t, host => {
    const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }]);
    host.state.tables.push(table);
    host.state.saved[storageKey] = { taskId: 'original', baseId: 'base-1', targetTableId: 'target',
      selectedFieldKeys: ['user_id'], writeMode: 'append', cursor: '' };
    const save = host.sdk.bridge.setData;
    host.sdk.bridge.setData = async (key, task) => {
      if (writesFinishedMarker(key) && ++markers === 1) throw new Error('结束状态未保存');
      if (writesTaskProgress(key) && task.cursor === 'next') { progressSaves++; return false; }
      return save(key, task);
    };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.url.endsWith('/list')) {
        resultReads++;
        return { data: { sta: 0, data: { items: [{ user_id: 'a' }], next_cursor: 'next' } } };
      }
      if (config.url.includes('task?task_id=original')) return { data: { sta: 0, data: { status } } };
      return request(config);
    };
  });
  assert.equal(host.state.tables[0].records.length, 1);
  assert.equal(host.state.saved[storageKey].cursor, '');
  assert.match(await host.html(), /append-end-write-btn/);
  host.unmount();
  const reopened = await mount(t, () => {}, host);
  assert.match(await reopened.html(), /append-end-write-btn/);
  const savesBeforeEnd = progressSaves;
  status = 3;
  const original = await reopened.sdk.bridge.getData(storageKey);
  await reopened.sdk.bridge.setData(storageKey, { ...original, taskId: 'newer', cursor: 'keep' });
  await reopened.view.resumeTask('paused');
  assert.match(reopened.view.taskNotice.value, /任务进度已变化/);
  assert.equal(reopened.state.saved[storageKey].cursor, 'keep');
  assert.equal(markers, 0);
  await reopened.sdk.bridge.setData(storageKey, original);
  await reopened.view.resumeTask('paused');
  assert.match(reopened.view.taskNotice.value, /结束状态未保存/);
  assert.match(await reopened.html(), /append-end-write-btn/);
  await reopened.view.resumeTask('paused');
  assert.equal((await reopened.button()).text, '立即执行');
  assert.deepEqual(reopened.state.saved[storageKey], {});
  assert.equal(progressSaves, savesBeforeEnd, '结束时不补存失败的大检查点');
  assert.equal(reopened.state.tables[0].records.length, 1);
  assert.equal(reopened.state.tables[0].writes, 1);
  reopened.unmount();
  const after = await mount(t, () => {}, host);
  assert.equal((await after.button()).text, '立即执行');
  assert.equal(resultReads, 1);
});

for (const reachableAgain of [false, true]) {
  test(`已落表但进度保存失败，原任务查不到后${reachableAgain ? '重新可查则先停止' : '二次确认只结束原进度'}`, async t => {
    let missing = false, markers = 0, stops = 0;
    const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }]);
    const host = await mount(t, host => {
      host.state.tables.push(table);
      host.state.saved[storageKey] = { taskId: 'original', baseId: 'base-1', targetTableId: 'target',
        selectedFieldKeys: ['user_id'], writeMode: 'append', cursor: '' };
      const save = host.sdk.bridge.setData;
      host.sdk.bridge.setData = async (key, task) => {
        if (writesFinishedMarker(key)) markers++;
        if (writesTaskProgress(key) && task.cursor === 'next') return false;
        return save(key, task);
      };
      const request = host.state.axiosHandler;
      host.state.axiosHandler = async config => {
        if (config.url.endsWith('/list')) {
          return { data: { sta: 0, data: { items: [{ user_id: 'a' }], next_cursor: 'next' } } };
        }
        if (config.url.includes('task?task_id=original')) {
          return { data: missing ? { sta: -1, msg: '任务不存在' } : { sta: 0, data: { status: 0 } } };
        }
        if (config.url.endsWith('/cancel')) {
          stops++;
          return { data: { sta: 0, data: { status: 3 } } };
        }
        return request(config);
      };
    });
    assert.equal(table.records.length, 1);
    assert.match(await host.html(), /append-end-write-btn/);
    missing = true;
    await host.view.resumeTask('paused');
    assert.match(host.view.taskNotice.value, /再次点击只会结束这条恢复进度/);
    assert.equal(markers, 0);
    assert.equal(host.state.saved[storageKey].taskId, 'original');
    missing = !reachableAgain;
    await host.view.resumeTask('paused');
    if (reachableAgain) {
      assert.match(host.view.taskNotice.value, /原任务仍在运行，再次点击将先停止任务/);
      assert.equal(markers, 0);
      assert.equal(stops, 0);
      await host.view.resumeTask('paused');
    }
    assert.equal((await host.button()).text, '立即执行');
    assert.deepEqual(host.state.saved[storageKey], {});
    assert.equal(markers, 1);
    assert.equal(stops, reachableAgain ? 1 : 0);
    assert.equal(table.records.length, 1);
    assert.equal(table.writes, 1);
  });
}

test('失败批次核对到多于预期的新增记录时暂停，允许结束并保留原结果', async t => {
  const entered = deferred(), release = deferred(), scheduled = [];
  const host = await mount(t, host => {
    const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }]);
    const add = table.addRecords; let first = true;
    table.addRecords = async batch => {
      if (first) { first = false; entered.resolve(); await release.promise; await add(batch.concat(batch)); throw new Error('SDK响应超时'); }
      return add(batch);
    };
    host.state.tables.push(table);
    host.state.saved[storageKey] = { taskId: 'task', baseId: 'base-1', targetTableId: 'target', selectedFieldKeys: ['user_id'], writeMode: 'append', cursor: '' };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.url.endsWith('/list')) return { data: { sta: 0, data: { items: [{ user_id: 'a' }], next_cursor: 'next', has_more: false } } };
      if (config.url.endsWith('/cancel')) return { data: { sta: 0, data: { status: 3 } } };
      return request(config);
    };
  });
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if ([2000, 4000, 8000, 16000, 30000].includes(ms)) { scheduled.push(callback); return {}; }
    return timeout(callback, ms, ...args);
  });
  try {
    await entered.promise; release.resolve(); await flush();
    await scheduled.shift()();
    assert.equal(host.state.tables[0].records.length, 2);
    assert.equal(host.view.loading.value, false);
    assert.equal(host.view.noticeRequiresReopen.value, false);
    assert.match(host.view.taskNotice.value, /多于预期/);
    const ids = host.state.tables[0].records.map(row => row.recordId);
    assert.equal((await host.button()).text, '恢复任务');
    assert.match(await host.html(), /append-end-write-btn/);
    await host.view.handleTaskAction();
    assert.equal(host.state.tables[0].records.length, 2);
    await host.view.resumeTask('paused');
    assert.equal((await host.button()).text, '立即执行');
    assert.deepEqual(host.state.tables[0].records.map(row => row.recordId), ids);
    assert.deepEqual(host.state.saved[storageKey], {});
  } finally { release.resolve(); await flush(); }
});

for (const returned of [1, 0]) {
  test(`旧追加批次只返回${returned}条时保留原进度并允许结束`, async t => {
    const original = { recordId: 'old-row', fields: { id: 'a' } };
    const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }], [original]);
    const host = await mount(t, host => {
      host.state.tables.push(table);
      host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1', targetTableId: 'target', cursor: '',
        selectedFieldKeys: ['user_id'], writeMode: 'append', appendState: { totalCount: 2, pending: {
          fieldIds: ['id'], keys: ['["a"]', '["b"]'], knownRecordIds: ['old-row'],
        } } };
      const request = host.state.axiosHandler;
      host.state.axiosHandler = async config => {
        if (config.url.endsWith('/list')) return { data: { sta: 0, data: { items: returned ? [{ user_id: 'a' }] : [], next_cursor: 'next' } } };
        if (config.url.includes('/blogger/search/task?')) return { data: { sta: 0, data: { status: 1 } } };
        return request(config);
      };
    });
    assert.match(host.view.taskNotice.value, /待核对批次与原结果不一致/);
    assert.equal((await host.button()).text, '恢复任务');
    assert.match(await host.html(), /append-end-write-btn/);
    assert.equal(host.state.saved[storageKey].cursor, '');
    assert.equal(table.writes, 0);
    await host.view.resumeTask('paused');
    assert.equal((await host.button()).text, '立即执行');
    assert.deepEqual(table.records, [original]);
  });
}

for (const repeated of [true, false]) {
  test(`独立作者搜索：${repeated ? '超长重复' : '超长有效'}关键词能保存并重进恢复原任务`, async t => {
    const words = repeated ? ['露营装备'] : Array.from({ length: 100 }, (_, i) => '🧪'.repeat(220) + i);
    const old = await mount(t, host => {
      const save = host.sdk.bridge.setData;
      host.sdk.bridge.setData = async (key, value) => {
        assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 80 * 1024);
        return save(key, value);
      };
      const request = host.state.axiosHandler;
      host.state.axiosHandler = config => config.url.includes('/blogger/search/task?')
        ? { data: { sta: 0, data: { status: 0, processed: 3, total: 4, keywords: words } } }
        : request(config);
    });
    old.view.form.value.keyword = (repeated ? Array(20000).fill(words[0]) : words).join('\n');
    await old.view.handleTaskAction();
    assert.equal(old.state.saved[storageKey]?.taskId, 'new');
    assert.deepEqual(old.requests.find(config => config.method === 'post' && config.url.endsWith('/task')).data.keyword, words);
    const progress = await old.sdk.bridge.getData(`${storageKey}:progress:base-1:new`);
    assert.equal(progress?.latestStatus.processed, 3);
    assert.equal('keywords' in progress.latestStatus, false);
    assert.deepEqual(old.view.searchTask.getActiveTask().latestStatus.keywords, words);
    old.unmount();
    const reopened = await mount(t, () => {}, old);
    assert.equal(reopened.view.form.value.keyword, words.join('\n'));
    assert.equal(reopened.view.searchTask.getActiveTask().taskId, 'new');
    assert.equal(old.requests.filter(config => config.method === 'post' && config.url.endsWith('/task')).length, 1);
  });
}

test('独立作者搜索：超长首关键词分块保存，输出表名沿用现有长度限制', async t => {
  const keyword = '露营装备'.repeat(7084);
  const old = await mount(t, host => {
    const save = host.sdk.bridge.setData;
    host.sdk.bridge.setData = async (key, value) => {
      assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 80 * 1024);
      return save(key, value);
    };
  });
  Object.assign(old.view.form.value, { social_type: 'douyin', keyword });
  await old.view.handleTaskAction();
  assert.equal(old.state.saved[storageKey]?.tableName, keyword.slice(0, 80));
  assert.deepEqual(old.requests.find(config => config.method === 'post' && config.url.endsWith('/task')).data.keyword, [keyword]);
  old.unmount();
  const reopened = await mount(t, () => {}, old);
  assert.equal(reopened.view.form.value.keyword, keyword);
  assert.equal(reopened.view.searchTask.getActiveTask().taskId, 'new');
  assert.equal(old.requests.filter(config => config.method === 'post' && config.url.endsWith('/task')).length, 1);
});

for (const rangeType of ['pages', 'all']) {
  test(`刷新恢复${rangeType}作者搜索，同步原批量关键词、平台、范围及筛选，不创建新任务`, async t => {
    const old = await mount(t);
    Object.assign(old.view.form.value, { social_type: 'douyin', keyword: '浓缩\n拿铁', rangeType, pages: 2, follower_count_range: '1000_10000', user_type: 'personal' });
    old.view.selectedFieldKeys.value = ['user_id', 'nickname', 'social_type'];
    const original = { ...old.view.form.value };
    await old.view.handleTaskAction();
    assert.deepEqual(old.state.saved[storageKey].formData, original);
    const sent = old.requests.find(config => config.method === 'post' && config.url.endsWith('/blogger/search/task'));
    assert.deepEqual(sent.data, {
      social_type: 'douyin', keyword: ['浓缩', '拿铁'], pages: rangeType === 'all' ? 0 : 2,
      filter_config: { follower_count_range: '1000_10000', user_type: 'personal' },
      selected_field_keys: ['user_id', 'nickname', 'social_type'],
    });
    assert.deepEqual(old.state.saved[storageKey].selectedFieldKeys, sent.data.selected_field_keys);
    old.unmount();
    // 后来的字段偏好不能覆盖当前任务实际选择。
    old.state.saved.blogger_search_selected_fields_v1 = ['user_id', 'avatar'];
    const reopened = await mount(t, () => {}, old);
    assert.deepEqual(reopened.view.form.value, original);
    const output = await reopened.html();
    assert.match(output, /<textarea[^>]*disabled[^>]*>/);
    assert.match(output, /<input[^>]*type="number"[^>]*value="2"/);
    assert.deepEqual(reopened.view.selectedFieldKeys.value, ['user_id', 'nickname', 'social_type']);
    assert.equal(reopened.view.searchTask.getActiveTask().taskId, 'new');
    assert.equal(reopened.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 1);
    assert.deepEqual(await reopened.button(), { text: '停止任务', disabled: false, loading: false });
    await reopened.view.handleTaskAction();
    assert.equal(reopened.requests.find(config => config.url.endsWith('/cancel')).data.task_id, 'new');
  });
}

test('恢复已有表任务时延迟字段配置不覆盖原写入方式与映射，恢复过程不自动保存配置', async t => {
  const fields = deferred(); let saves = 0;
  const task = { taskId: 'saved', baseId: 'base-1', cursor: 'cursor-20', writtenCount: 20, targetTableId: 'target', selectedFieldKeys: ['user_id', 'nickname'], writeMode: 'append', fieldMappings: [{ source_key: 'nickname', target_field_id: 'name' }], formData: { social_type: 'xhs', keyword: '浓缩\n美式', rangeType: 'pages', pages: 2, radio: 2, table_id: 'target', writeMode: 'append', follower_count_range: 'all', user_type: 'all' } };
  const host = await mount(t, host => {
    const table = fakeTable('target', '原目标', [{ id: 'id', name: '作者ID', type: 1 }, { id: 'name', name: '作者名称', type: 1 }]);
    const read = table.getFieldMetaList; table.getFieldMetaList = async () => { await fields.promise; return read(); };
    host.state.tables.push(table);
    host.state.saved[storageKey] = task;
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.method === 'put') { saves++; return { data: { sta: 0, data: config.data } }; }
      if (config.url.endsWith('table-output-configs')) return { data: { sta: 0, data: [{ target_table_id: 'target', write_mode: 'upsert', field_mappings: [] }] } };
      return request(config);
    };
  });
  try {
    assert.deepEqual(host.view.form.value, task.formData);
    fields.resolve(); await flush();
    assert.equal(host.view.form.value.writeMode, 'append');
    assert.deepEqual(host.view.mappingDraft.value, task.fieldMappings);
    assert.equal(saves, 0);
    assert.equal(host.view.searchTask.getActiveTask().cursor, 'cursor-20');
    assert.deepEqual(await host.button(), { text: '停止任务', disabled: false, loading: false });
  } finally { fields.resolve(); await flush(); }
});

test('旧作者任务没有查询参数快照仍恢复原任务，不用首个关键词或结果总页数猜参数', async t => {
  const host = await mount(t, host => { host.state.saved[storageKey] = { taskId: 'legacy', baseId: 'base-1', tableName: '首关键词', totalPages: 15, selectedFieldKeys: ['user_id'] }; });
  assert.equal(host.view.searchTask.getActiveTask().taskId, 'legacy');
  assert.equal(host.view.form.value.keyword, '');
  assert.equal(host.view.form.value.pages, 1);
  assert.equal(host.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 0);
});

test('带参数快照的同页鉴权恢复仍保留现有映射草稿，不覆盖用户待保存配置', async t => {
  let invalid = true;
  const host = await mount(t, host => {
    const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }, { id: 'name', name: '作者名称', type: 1 }, { id: 'draft', name: '新名称', type: 1 }]);
    table.getName = async () => '作者'; host.state.tables.push(table);
    host.state.saved[storageKey] = { taskId: 'paused', baseId: 'base-1', targetTableId: 'target', selectedFieldKeys: ['user_id', 'nickname'], writeMode: 'append', fieldMappings: [{ source_key: 'nickname', target_field_id: 'name' }], formData: { social_type: 'xhs', keyword: '浓缩', rangeType: 'pages', pages: 2, radio: 2, table_id: 'target', writeMode: 'append', follower_count_range: 'all', user_type: 'all' } };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (invalid && config.url.includes('task?task_id=paused')) throw Object.assign(new Error('密钥失效'), { code: 'INVALID_API_KEY' });
      return request(config);
    };
  });
  assert.equal(host.view.loading.value, false);
  assert.equal(host.view.taskId.value, 'paused');
  host.view.mappingDraft.value = [{ source_key: 'nickname', target_field_id: 'draft' }]; await flush();
  invalid = false;
  await host.view.refreshSavedTask(false); await flush();
  assert.deepEqual(host.view.mappingDraft.value, [{ source_key: 'nickname', target_field_id: 'draft' }]);
  assert.equal(host.view.searchTask.getActiveTask().taskId, 'paused');
  assert.equal(host.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 0);
});

test('恢复字段读取在卸载后失败，不向已恢复的新实例弹旧错误', async t => {
  const entered = deferred(), late = deferred(); let reads = 0;
  const host = await mount(t, host => {
    const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }]);
    table.getFieldMetaList = async () => { if (++reads === 1) { entered.resolve(); await late.promise; throw new Error('旧实例字段读取失败'); } return table.fields; };
    host.state.tables.push(table);
    host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1', targetTableId: 'target', selectedFieldKeys: ['user_id'], writeMode: 'append', fieldMappings: [], formData: { social_type: 'xhs', keyword: '咖啡', rangeType: 'pages', pages: 2, radio: 2, table_id: 'target', writeMode: 'append' } };
  });
  try {
    await entered.promise;
    assert.equal(host.view.taskId.value, 'old');
    assert.equal(host.state.notices.length, 0);
    host.unmount();
    const reopened = await mount(t, () => {}, host);
    assert.equal(reopened.view.searchTask.getActiveTask().taskId, 'old');
    assert.equal(reopened.view.loading.value, true);
    late.resolve(); await flush(); await flush();
    assert.equal(host.state.notices.length, 0);
  } finally { late.resolve(); await flush(); }
});

for (const ending of ['stopped', 'failed']) {
for (const replyTiming of ['during-task', 'after-unlock']) {
test(`排队配置保存${replyTiming}返回，${ending}解锁后补存最后一次映射且只补一次`, async t => {
  const firstSaved = deferred(), scheduled = [], updates = []; let stopped = false;
  const host = await mount(t, host => {
    const table = fakeTable('target', '作者', [ { id: 'id', name: '作者ID', type: 1 }, { id: 'n1', name: '旧名称', type: 1 }, { id: 'n2', name: '新名称', type: 1 } ]);
    table.getName = async () => '作者'; host.state.tables.push(table);
  });
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (cb, ms, ...args) => { if ([2000,4000,8000,16000,30000].includes(ms)) { scheduled.push(cb); return {}; } return timeout(cb,ms,...args); });
  try {
    host.view.form.value.writeMode = 'append';
    host.view.form.value.radio = 2; host.view.form.value.table_id = 'target'; await flush();
    host.view.selectedFieldKeys.value = ['user_id','nickname'];
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.method === 'put') {
        updates.push(structuredClone(config.data));
        if (updates.length === 1) await firstSaved.promise;
        return { data: { sta: 0, data: config.data } };
      }
      if (stopped && ending === 'failed' && config.url.includes('task?task_id=')) throw Object.assign(new Error('轮询失败暂停'), { stopPolling: true });
      if (config.url.includes('task?task_id=')) return { data: { sta: 0, data: { status: stopped ? 3 : 0 } } };
      return request(config);
    };
    host.view.mappingDraft.value = [{ source_key:'nickname', target_field_id:'n1' }]; await flush();
    assert.equal(updates.length,1);
    host.view.mappingDraft.value = [{ source_key:'nickname', target_field_id:'n2' }]; await flush();
    assert.equal(host.view.tableConfigSaving.value,true);
    host.view.form.value.keyword = '咖啡'; await host.view.handleTaskAction(); await flush();
    assert.equal(host.view.loading.value,true);
    assert.equal(host.state.saved[storageKey].fieldMappings[0].target_field_id,'n2');
    if (replyTiming === 'during-task') { firstSaved.resolve(); await flush(); assert.equal(updates.length, 1); }
    stopped = true; assert.ok(scheduled.length); await scheduled.shift()(); await flush();
    assert.equal(host.view.loading.value,false);
    if (replyTiming === 'after-unlock') { firstSaved.resolve(); await flush(); }
    assert.equal(updates.length, 2);
    assert.deepEqual(host.view.mappingDraft.value, [{ source_key: 'nickname', target_field_id: 'n2' }]);
    assert.equal(updates.at(-1).field_mappings[0].target_field_id,'n2');
  } finally { firstSaved.resolve(); await flush(); }
});

}
}

test('配置保存尚未返回时卸载，旧实例不继续补发排队保存', async t => {
  const saving = deferred(); let saves = 0;
  const host = await mount(t, host => {
    const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }, { id: 'name', name: '作者名称', type: 1 }]);
    table.getName = async () => '作者'; host.state.tables.push(table);
  });
  try {
    host.view.form.value.radio = 2; host.view.form.value.table_id = 'target'; await flush();
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.method === 'put') { saves++; await saving.promise; return { data: { sta: 0, data: config.data } }; }
      return request(config);
    };
    host.view.mappingDraft.value = [{ source_key: 'nickname', target_field_id: 'name' }]; await flush();
    assert.equal(saves, 1);
    host.view.form.value.writeMode = 'append'; await flush();
    host.unmount(); saving.resolve(); await flush(); await flush();
    assert.equal(saves, 1);
    assert.equal(host.state.notices.length, 0);
  } finally { saving.resolve(); await flush(); }
});

for (const stage of ['table', 'base', 'name']) {
  test(`排队补存等待${stage}读取时卸载，新实例保存后旧读取不能再覆盖配置`, async t => {
    const reply = deferred(), entered = deferred(), release = deferred(), scheduled = [], updates = [];
    let stopped = false, blockRead = false, blocked = false;
    const pause = async at => { if (blockRead && !blocked && at === stage) { blocked = true; entered.resolve(); await release.promise; } };
    const host = await mount(t, host => {
      const table = fakeTable('target', '作者', [ { id: 'id', name: '作者ID', type: 1 }, { id: 'n1', name: '名称1', type: 1 }, { id: 'n2', name: '名称2', type: 1 }, { id: 'n3', name: '名称3', type: 1 } ]);
      table.getName = async () => { await pause('name'); return '作者'; }; host.state.tables.push(table);
      const read = host.sdk.base.getTableById;
      host.sdk.base.getTableById = async id => { await pause('table'); return read(id); };
      const selection = host.sdk.base.getSelection;
      host.sdk.base.getSelection = async () => { await pause('base'); return selection(); };
    });
    const timeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (cb, ms, ...args) => { if ([2000,4000,8000,16000,30000].includes(ms)) { scheduled.push(cb); return {}; } return timeout(cb,ms,...args); });
    try {
      host.view.form.value.writeMode = 'append'; host.view.form.value.radio = 2; host.view.form.value.table_id = 'target'; await flush();
      host.view.selectedFieldKeys.value = ['user_id','nickname'];
      const request = host.state.axiosHandler;
      host.state.axiosHandler = async config => {
        if (config.method === 'put') { updates.push(structuredClone(config.data)); if (updates.length === 1) await reply.promise; return { data: { sta: 0, data: config.data } }; }
        if (config.url.includes('task?task_id=')) return { data: { sta: 0, data: { status: stopped ? 3 : 0 } } };
        return request(config);
      };
      host.view.mappingDraft.value = [{ source_key:'nickname', target_field_id:'n1' }]; await flush();
      host.view.mappingDraft.value = [{ source_key:'nickname', target_field_id:'n2' }]; await flush();
      host.view.form.value.keyword = '咖啡'; await host.view.handleTaskAction(); await flush();
      assert.equal(host.view.loading.value,true);
      reply.resolve(); await flush(); assert.equal(updates.length,1);
      blockRead = true; stopped = true; await scheduled.shift()(); await entered.promise;
      assert.equal(host.view.loading.value,false);
      host.unmount();
      const reopened = await mount(t, () => {}, host);
      reopened.view.form.value.radio = 2; reopened.view.form.value.table_id = 'target'; await flush();
      reopened.view.mappingDraft.value = [{ source_key:'nickname', target_field_id:'n3' }]; await flush(); await flush();
      assert.equal(updates.at(-1).field_mappings[0].target_field_id,'n3');
      const before = updates.length;
      release.resolve(); await flush(); await flush();
      assert.equal(updates.length,before);
      assert.equal(updates.at(-1).field_mappings[0].target_field_id,'n3');
    } finally { reply.resolve(); release.resolve(); await flush(); }
  });
}

for (const stage of ['table','base','name']) {
  test(`A表排队补存等待${stage}时切B表，A请求应保留A字段及写入方式`,async t=>{
    const first=deferred(),entered=deferred(),release=deferred(),scheduled=[],updates=[];
    let block=false,blocked=false,stopped=false;
    const pause=async at=>{if(block&&!blocked&&at===stage){blocked=true;entered.resolve();await release.promise;}};
    const host=await mount(t,host=>{
      const a=fakeTable('A','表A',[{id:'a-id',name:'作者ID',type:1},{id:'a-name1',name:'名称A1',type:1},{id:'a-name2',name:'名称A2',type:1}]);
      const b=fakeTable('B','表B',[{id:'b-id',name:'作者ID',type:1},{id:'b-name',name:'名称B',type:1}]);
      a.getName=async()=>{await pause('name');return '表A';};b.getName=async()=> '表B';host.state.tables.push(a,b);
      const read=host.sdk.base.getTableById,selection=host.sdk.base.getSelection;
      host.sdk.base.getTableById=async id=>{if(id==='A')await pause('table');return read(id);};
      host.sdk.base.getSelection=async()=>{await pause('base');return selection();};
      const request=host.state.axiosHandler;
      host.state.axiosHandler=async config=>config.url.endsWith('table-output-configs')?{data:{sta:0,data:[{target_table_id:'B',write_mode:'upsert',field_mappings:[{source_key:'nickname',target_field_id:'b-name'}]}]}}:request(config);
    });
    const timeout=globalThis.setTimeout;
    t.mock.method(globalThis,'setTimeout',(cb,ms,...args)=>{if([2000,4000,8000,16000,30000].includes(ms)){scheduled.push(cb);return{};}return timeout(cb,ms,...args);});
    try{
      const s=host.view;
      s.form.value.writeMode='append';s.form.value.radio=2;s.form.value.table_id='A';await flush();
      s.selectedFieldKeys.value=['user_id','nickname'];
      const request=host.state.axiosHandler;
      host.state.axiosHandler=async config=>{
        if(config.method==='put'){updates.push(structuredClone(config.data));if(updates.length===1)await first.promise;return{data:{sta:0,data:config.data}};}
        if(config.url.includes('task?task_id='))return{data:{sta:0,data:{status:stopped?3:0}}};
        return request(config);
      };
      s.mappingDraft.value=[{source_key:'nickname',target_field_id:'a-name1'}];await flush();
      s.mappingDraft.value=[{source_key:'nickname',target_field_id:'a-name2'}];await flush();
      s.form.value.keyword='咖啡';await s.handleTaskAction();await flush();
      assert.equal(host.state.saved[storageKey].targetTableId,'A');assert.equal(s.loading.value,true);
      first.resolve();await flush();assert.equal(updates.length,1);
      block=true;stopped=true;await scheduled.shift()();await entered.promise;
      assert.equal(s.loading.value,false);
      s.form.value.table_id='B';await flush();
      assert.equal(s.form.value.writeMode,'upsert');assert.equal(s.mappingDraft.value[0].target_field_id,'b-name');
      release.resolve();await flush();await flush();
      const savedA=updates.filter(config=>config.target_table_id==='A').at(-1);
      assert.equal(savedA.write_mode,'append');
      assert.equal(savedA.field_mappings[0].target_field_id,'a-name2');
      const savedB=updates.filter(config=>config.target_table_id==='B').at(-1);
      assert.equal(savedB.write_mode,'upsert');
      assert.equal(savedB.field_mappings[0].target_field_id,'b-name');
      assert.equal(s.form.value.table_id,'B');
    }finally{first.resolve();release.resolve();await flush();}
  });
}


for (const stage of ['table', 'base', 'name']) {
  test(`同表${stage}保存准备期间连续修改，原请求固定参数且队列保存最新配置`, async t => {
    const entered = deferred(), release = deferred(), updates = [];
    let armed = false, blocked = false;
    const pause = async at => { if (armed && !blocked && at === stage) { blocked = true; entered.resolve(); await release.promise; } };
    const host = await mount(t, host => {
      const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }, ...['n1', 'n2', 'n3'].map(id => ({ id, name: id, type: 1 }))]);
      table.getName = async () => { await pause('name'); return '作者'; }; host.state.tables.push(table);
      const read = host.sdk.base.getTableById, selection = host.sdk.base.getSelection;
      host.sdk.base.getTableById = async id => { await pause('table'); return read(id); };
      host.sdk.base.getSelection = async () => { await pause('base'); return selection(); };
    });
    try {
      const s = host.view;
      s.form.value.writeMode = 'append'; s.form.value.radio = 2; s.form.value.table_id = 'target'; await flush();
      const request = host.state.axiosHandler;
      host.state.axiosHandler = async config => {
        if (config.method === 'put') { updates.push(structuredClone(config.data)); return { data: { sta: 0, data: config.data } }; }
        return request(config);
      };
      armed = true;
      s.mappingDraft.value = [{ source_key: 'nickname', target_field_id: 'n1' }]; await entered.promise;
      s.mappingDraft.value[0].target_field_id = 'n2'; await flush();
      s.mappingDraft.value[0].target_field_id = 'n3'; s.form.value.writeMode = 'upsert'; await flush();
      release.resolve(); await flush(); await flush();
      assert.equal(updates.length, 2);
      assert.equal(updates[0].target_table_id, 'target');
      assert.equal(updates[0].field_mappings[0].target_field_id, 'n1');
      assert.equal(updates[0].write_mode, 'append');
      assert.equal(updates[1].field_mappings[0].target_field_id, 'n3');
      assert.equal(updates[1].write_mode, 'upsert');
      assert.equal(s.mappingDraft.value[0].target_field_id, 'n3');
      assert.equal(s.tableConfigSaving.value, false);
    } finally { release.resolve(); await flush(); }
  });
}

async function cloudConfigFixture(t, { savedTask = false } = {}) {
  let readConfig = async () => { throw new Error('云端配置网络原错'); };
  let delivered = false;
  const table = fakeTable('B', '作者B', [
    { id: 'id', name: '作者ID', type: 1 }, { id: 'platform', name: '平台', type: 1 },
    { id: 'mapped', name: '指定作者', type: 1 }, { id: 'notes', name: '备注', type: 1 },
  ], [{ recordId: 'old', fields: { id: 'u', platform: 'xhs', mapped: '旧作者', notes: '保留备注' } }]);
  table.getName = async () => '作者B';
  const mappings = [{ source_key: 'nickname', target_field_id: 'mapped' }];
  const host = await mount(t, host => {
    host.state.tables.push(table); host.sdk.base.getTableList = async () => [table];
    if (savedTask) host.state.saved[storageKey] = {
      taskId: 'saved', baseId: 'base-1', targetTableId: 'B', selectedFieldKeys: ['user_id', 'social_type', 'nickname'],
      writeMode: 'upsert', fieldMappings: mappings,
      formData: { social_type: 'xhs', keyword: '原任务', radio: 2, table_id: 'B', writeMode: 'upsert' },
    };
    host.state.axiosHandler = async config => {
      host.requestsForConfigTest ||= []; host.requestsForConfigTest.push(config);
      if (config.url.endsWith('table-output-configs')) return readConfig();
      if (config.method === 'put') return { data: { sta: 0, data: config.data } };
      if (config.url.endsWith('/list')) {
        const items = delivered ? [] : [{ user_id: 'u', social_type: 'xhs', nickname: '新作者' }]; delivered = true;
        return { data: { sta: 0, data: { items, next_cursor: items.length ? 'one' : '', has_more: false } } };
      }
      return { data: { sta: 0, data: config.method === 'post' ? { task_id: 'new' } : { status: 0 } } };
    };
  });
  host.view.form.value.keyword = '猫';
  if (!savedTask) {
    host.view.selectedFieldKeys.value = ['user_id', 'social_type', 'nickname'];
    host.view.form.value.radio = 2; host.view.form.value.table_id = 'B'; await flush();
  }
  return { ...host, table, mappings,
    calls: () => host.requestsForConfigTest,
    read: fn => { readConfig = fn; },
    success: () => ({ data: { sta: 0, data: [{ target_table_id: 'B', write_mode: 'upsert', field_mappings: mappings }] } }),
  };
}

for (const [failure, expected] of [['network', /再次网络原错/], ['business', /云端配置业务原错/], ['missing-list', /表格配置返回格式不正确/]]) {
  test(`作者云端配置${failure}失败：执行重试保留本次原因，不补列、写表、保存或创建任务`, async t => {
    const host = await cloudConfigFixture(t);
    const original = new Error('再次网络原错');
    host.read(async () => {
      if (failure === 'network') throw original;
      if (failure === 'missing-list') return { data: { sta: 0, data: {} } };
      return { data: { sta: 1005, msg: '云端配置业务原错', data: [] } };
    });
    await host.view.submit(); await flush();
    assert.match(host.view.toastText.value, expected);
    if (failure === 'network') assert.equal(host.view.tableConfigsError, original);
    assert.equal(host.calls().filter(config => config.method === 'post' || config.method === 'put').length, 0);
    assert.equal(host.table.writes, 0); assert.equal(host.table.fields.length, 4);
    assert.equal(host.view.submitting.value, false); assert.equal(host.view.loading.value, false);
  });
}

test('作者云端配置重试延迟时保持忙碌，成功恢复原映射及模式后更新原列', async t => {
  const host = await cloudConfigFixture(t), gate = deferred(); let pending;
  host.read(async () => { await gate.promise; return host.success(); });
  try {
    pending = host.view.submit(); await flush(); await host.view.submit();
    assert.equal(host.view.submitting.value, true);
    assert.equal(host.calls().filter(config => config.method === 'post' || config.method === 'put').length, 0);
    gate.resolve(); await pending;
    assert.equal(host.calls().filter(config => config.method === 'get' && config.url.endsWith('table-output-configs')).length, 2);
    assert.equal(host.table.records.length, 1); assert.equal(host.table.records[0].fields.mapped, '新作者');
    assert.equal(host.table.records[0].fields.notes, '保留备注'); assert.equal(host.table.fields.length, 4);
    assert.equal(host.state.saved[storageKey].writtenCount, 1);
    assert.deepEqual(host.state.saved[storageKey].fieldMappings, host.mappings);
    assert.equal(host.state.saved[storageKey].writeMode, 'upsert');
  } finally { gate.resolve(); await pending; }
});

for (const output of ['empty-config', 'new-table']) {
  test(`作者云端配置${output}仍正常写入默认列`, async t => {
    const host = await cloudConfigFixture(t);
    if (output === 'empty-config') host.read(async () => ({ data: { sta: 0, data: [] } }));
    else { host.view.form.value.radio = 1; await flush(); }
    await host.view.submit();
    const target = output === 'new-table' ? host.state.tables[1] : host.table;
    const name = target.fields.find(field => field.name === '作者名称');
    assert.ok(name); assert.equal(target.records.at(-1).fields[name.id], '新作者');
    assert.equal(host.table.records[0].fields.notes, '保留备注');
  });
}

test('作者云端配置不可读仍恢复已有任务快照并写回原映射', async t => {
  const host = await cloudConfigFixture(t, { savedTask: true });
  assert.equal(host.view.searchTask.getActiveTask().taskId, 'saved');
  assert.equal(host.table.records.length, 1); assert.equal(host.table.records[0].fields.mapped, '新作者');
  assert.equal(host.table.records[0].fields.notes, '保留备注');
  assert.deepEqual(host.view.mappingDraft.value, host.mappings);
  assert.equal(host.calls().filter(config => config.method === 'put' || (config.method === 'post' && config.url.endsWith('/task'))).length, 0);
});

test('作者云端配置成功后执行保留当前用户映射草稿，不重新加载云端旧映射', async t => {
  const host = await cloudConfigFixture(t);
  host.read(async () => host.success()); await host.view.loadTableOutputConfigs(); await host.view.loadTableFields('B');
  host.table.fields.push({ id: 'edited', name: '本次手选列', type: 1 });
  host.view.tableFieldOptions.value = await host.table.getFieldMetaList();
  host.view.mappingDraft.value = [{ source_key: 'nickname', target_field_id: 'edited' }]; await flush();
  const reads = host.calls().filter(config => config.url.endsWith('table-output-configs')).length;
  await host.view.submit();
  assert.equal(host.calls().filter(config => config.url.endsWith('table-output-configs')).length, reads);
  assert.equal(host.table.records[0].fields.edited, '新作者'); assert.equal(host.table.records[0].fields.mapped, '旧作者');
});

test('作者云端配置卸载后迟到不更新旧实例，不继续恢复或保存', async t => {
  const gate = deferred();
  const host = await mount(t, host => {
    host.state.axiosHandler = async () => { await gate.promise; return { data: { sta: 0, data: [{ target_table_id: 'B', field_mappings: [] }] } }; };
  });
  try {
    host.unmount(); gate.resolve(); await flush();
    assert.deepEqual(host.view.tableOutputConfigs.value, {});
    assert.equal(host.view.tableConfigsLoaded.value, false);
    assert.equal(host.view.searchTask.getActiveTask(), null);
    assert.equal(host.state.notices.length, 0);
  } finally { gate.resolve(); await flush(); }
});

test('独立作者真实Vue：半填映射无逐行提示，执行仍拦截', async t => {
  const f = await cloudConfigFixture(t);
  f.read(async () => f.success());
  await f.view.loadTableOutputConfigs();
  await f.view.loadTableFields('B'); await flush();
  f.view.mappingExpanded.value = true;
  const fields = structuredClone(f.table.fields);
  for (const row of [{ source_key: 'nickname', target_field_id: '' }, { source_key: '', target_field_id: 'mapped' }, { source_key: '', target_field_id: '' }]) {
    f.view.mappingDraft.value = [row]; await flush();
    const before = f.calls().length;
    await f.view.submit();
    assert.equal(f.calls().slice(before).some(r => r.method === 'post'), false);
    assert.deepEqual(f.table.fields, fields);
    assert.equal(f.view.loading.value, false);
    assert.doesNotMatch(await f.html(), /class="mapping-validation"/);
  }
  f.view.mappingDraft.value = []; await flush();
  assert.doesNotMatch(await f.html(), /class="mapping-validation"/);
});


test('迁移：新作者任务保存来源，状态、结果、停止与云配置使用新接口', async t => {
  const host = await mount(t);
  host.view.form.value.keyword = '猫';
  host.view.form.value.social_type = 'douyin';
  await host.view.handleTaskAction();
  const saved = host.state.saved[storageKey];
  assert.equal(saved.apiBaseUrl, '');
  assert.equal(saved.apiPathPrefix, '/socialdatax/api');
  await host.view.handleTaskAction();
  for (const suffix of ['task', 'task?task_id=new', 'list', 'task/cancel']) {
    const call = host.requests.find(c => c.url === `/socialdatax/api/v1/feishu/blogger/search/${suffix}`);
    assert.ok(call, suffix);
    assert.equal(call.baseURL, '');
  }
  assert.ok(host.requests.some(c => c.url === '/socialdatax/api/v1/feishu/profile-fetch/table-output-configs'));
  assert.equal(saved.formData.keyword, '猫');
  assert.equal(saved.targetTableId, '');
});

for (const [label, source, base, prefix] of [
  ['无来源旧任务', {}, '', '/social/api'],
  ['旧域名快照', { apiBaseUrl: 'https://legacy.example', apiPathPrefix: '/social/api' }, 'https://legacy.example', '/social/api'],
  ['新域名快照', { apiBaseUrl: 'https://saved.example', apiPathPrefix: '/socialdatax/api' }, 'https://saved.example', '/socialdatax/api'],
  ['显式空来源', { apiBaseUrl: '', apiPathPrefix: '' }, '', ''],
]) {
  test(`迁移：${label}恢复和停止保留原任务及游标`, async t => {
    const host = await mount(t, host => {
      host.state.saved[storageKey] = { taskId: 'old/task', baseId: 'base-1', cursor: 'cursor-2', ...source };
    });
    await host.view.handleTaskAction();
    const calls = host.requests.filter(c => c.url.includes('/blogger/search/'));
    assert.deepEqual(calls.map(c => [c.baseURL, c.url]), [
      [base, `${prefix}/v1/feishu/blogger/search/task?task_id=old%2Ftask`],
      [base, `${prefix}/v1/feishu/blogger/search/list`],
      [base, `${prefix}/v1/feishu/blogger/search/task/cancel`],
    ]);
    assert.equal(calls[1].data.after_id, 'cursor-2');
    assert.equal(calls[2].data.task_id, 'old/task');
    assert.equal(host.state.saved[storageKey].cursor, 'cursor-2');
  });
}

test('独立作者搜索：目标表删除后可结束任务，自动重新读取不会清除进度', async t => {
  const host = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old-deleted', targetTableId: 'deleted', baseId: 'base-1', cursor: 'saved' };
    host.sdk.base.isTableExist = async id => { assert.equal(id, 'deleted'); return false; };
    host.sdk.base.getTableById = async id => {
      assert.equal(id, 'deleted');
      throw Object.assign(new Error('SDK table missing'), { code: 10212998 });
    };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.url.endsWith('/list')) return { data: { sta: 0, data: { items: [{ user_id: 'one' }], next_cursor: 'new' } } };
      if (config.method === 'get' && config.url.includes('/blogger/search/task')) return { data: { sta: 0, data: { status: 3 } } };
      return request(config);
    };
  });
  assert.equal((await host.button()).text, '结束本次任务');
  assert.match(await host.html(), /原输出表已删除/);
  assert.equal(host.state.saved[storageKey].cursor, 'saved');

  await host.view.refreshSavedTask(false);
  assert.equal(host.state.saved[storageKey].taskId, 'old-deleted');
  assert.equal((await host.button()).text, '结束本次任务');

  await host.view.handleTaskAction();
  assert.equal(host.state.saved[storageKey].taskId, 'old-deleted');
  assert.equal((await host.button()).text, '立即执行');
  assert.equal(host.requests.filter(config => config.url.endsWith('/cancel')).length, 0);
});


test('独立作者搜索：原表仍在时可从恢复页主动结束原任务', async t => {
  const host = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1', targetTableId: 'original' };
    host.sdk.base.isTableExist = async () => true;
    host.sdk.base.getTableById = async () => { throw Object.assign(new Error('目标表读取超时'), { stopPolling: true }); };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.url.endsWith('/list')) return { data: { sta: 0, data: { items: [{ user_id: 'one' }], next_cursor: 'new' } } };
      if (config.method === 'get' && config.url.includes('/blogger/search/task')) return { data: { sta: 0, data: { status: 3 } } };
      return request(config);
    };
  });
  for (let i = 0; i < 25 && host.view.loading.value; i++) await flush();
  assert.equal((await host.button()).text, '恢复任务');
  assert.match(await host.html(), /<button[^>]+append-end-write-btn[^>]*>.*结束本次任务/s);
  host.props.apiKeySaving = true;
  assert.doesNotMatch(await host.html(), /append-end-write-btn/);
  await host.view.resumeTask('paused');
  assert.equal(host.state.saved[storageKey].taskId, 'old');
  host.props.apiKeySaving = false;
  await host.view.resumeTask('paused');
  assert.equal((await host.button()).text, '立即执行');
  assert.deepEqual(host.state.saved[storageKey], {});
  assert.equal(host.requests.filter(config => config.url.endsWith('/cancel')).length, 0);
});

test('独立作者搜索：重读失败后保留原任务的结束入口', async t => {
  const host = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1', targetTableId: 'original' };
    host.sdk.base.isTableExist = async () => true;
    host.sdk.base.getTableById = async () => { throw Object.assign(new Error('目标表读取超时'), { stopPolling: true }); };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.url.endsWith('/list')) return { data: { sta: 0, data: { items: [{ user_id: 'one' }], next_cursor: 'new' } } };
      if (config.method === 'get' && config.url.includes('/blogger/search/task')) return { data: { sta: 0, data: { status: 3 } } };
      return request(config);
    };
  });
  for (let i = 0; i < 25 && host.view.loading.value; i++) await flush();
  assert.match(await host.html(), /append-end-write-btn/);
  const read = host.sdk.bridge.getData;
  host.sdk.bridge.getData = async key => {
    if (typeof key === 'string' && writesTaskProgress(key)) throw new Error('读取恢复进度失败');
    return read(key);
  };
  await host.view.handleTaskAction();
  assert.equal((await host.button()).text, '恢复任务');
  assert.match(await host.html(), /读取恢复进度失败/);
  assert.match(await host.html(), /append-end-write-btn/);
  host.sdk.bridge.getData = read;
  await host.view.resumeTask('paused');
  assert.equal((await host.button()).text, '立即执行');
});

for (const mapped of [false, true]) {
  test(`独立作者搜索：旧批次${mapped ? '映射失效' : '字段被替换'}时允许安全结束，保留已落表的行`, async t => {
    const original = { recordId: 'historical', fields: { id: 'a' } };
    const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }], [original]);
    const cancelled = [];
    const checkpoint = { taskId: 'old', baseId: 'base-1', targetTableId: 'target', cursor: '',
      selectedFieldKeys: ['user_id'], writeMode: 'append',
      ...(mapped ? { fieldMappings: [{ source_key: 'user_id', target_field_id: 'original-id' }] } : {}),
      appendState: { totalCount: 1, pending: {
        fieldIds: ['original-id'], keys: ['["a"]'], knownRecordIds: ['historical'],
      } } };
    const host = await mount(t, host => {
      host.state.tables.push(table);
      host.state.saved[storageKey] = checkpoint;
      const request = host.state.axiosHandler;
      host.state.axiosHandler = async config => {
        if (config.url.endsWith('/list')) return { data: { sta: 0, data: { items: [{ user_id: 'a' }], next_cursor: 'next' } } };
        if (config.url.endsWith('/cancel')) {
          cancelled.push(config.data.task_id);
          return { data: { sta: 0, data: { status: 3 } } };
        }
        return request(config);
      };
    });
    assert.deepEqual(await host.button(), { text: '恢复任务', disabled: false, loading: false });
    assert.match(host.view.taskNotice.value, mapped ? /映射的目标字段不存在/ : /待核对批次或目标字段与原结果不一致/);
    assert.match(await host.html(), /<button[^>]+append-end-write-btn[^>]*>.*结束本次任务/s);
    // 直接重试时原字段仍未恢复，继续保留原进度，也不能追加。
    await host.view.handleTaskAction();
    assert.equal(table.writes, 0);
    assert.deepEqual(table.fields.map(field => field.id), ['id']);
    assert.deepEqual(host.state.saved[storageKey], checkpoint);
    await host.view.resumeTask('paused');
    assert.equal((await host.button()).text, '立即执行');
    assert.deepEqual(host.state.saved[storageKey], {});
    assert.deepEqual(table.records, [original]);
    assert.deepEqual(cancelled, ['old']);
  });
}

test('独立作者搜索：两万条同 ID 历史行分块保存，部分落表后重进只补缺失结果', async t => {
  const historical = Array.from({ length: 20000 }, (_, index) => ({
    recordId: `rec${String(index).padStart(14, '0')}`, fields: { id: 'a' },
  }));
  const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }], historical);
  const writes = [], sizes = [];
  const add = table.addRecords;
  table.addRecords = async rows => {
    writes.push(rows.length);
    if (writes.length === 1) {
      await add(rows.slice(0, 1));
      throw new Error('部分落表后响应超时');
    }
    return add(rows);
  };
  const first = await mount(t, host => {
    host.state.tables.push(table);
    host.state.saved[storageKey] = { taskId: 'large', baseId: 'base-1', targetTableId: 'target', cursor: '',
      selectedFieldKeys: ['user_id'], writeMode: 'append' };
    const save = host.sdk.bridge.setData;
    host.sdk.bridge.setData = async (key, value) => {
      const bytes = Buffer.byteLength(JSON.stringify(value));
      sizes.push(bytes);
      if (bytes > 102400) throw new Error('set data error, msg: set block entity error');
      return save(key, value);
    };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = config => config.url.endsWith('/list')
      ? { data: { sta: 0, data: config.data.after_id ? { items: [] } : {
        items: [{ user_id: 'a' }, { user_id: 'b' }], next_cursor: 'next', has_more: false,
      } } }
      : request(config);
  });
  for (let i = 0; i < 25 && writes.length === 0; i++) await flush();
  assert.deepEqual(writes, [2]);
  assert.equal(first.state.saved[storageKey].cursor, '');
  assert.equal(table.records.length, 20001);
  first.unmount();
  const reopened = await mount(t, () => {}, first);
  for (let i = 0; i < 25 && reopened.state.saved[storageKey].cursor !== 'next'; i++) await flush();
  assert.deepEqual(writes, [2, 1]);
  assert.ok(Math.max(...sizes) <= 80 * 1024);
  assert.equal(reopened.state.saved[storageKey].writtenCount, 2);
  assert.deepEqual(table.records.slice(0, 20000), historical);
  assert.deepEqual(table.records.slice(20000).map(record => record.fields.id), ['a', 'b']);
  assert.equal(reopened.requests.filter(config => config.url.endsWith('/blogger/search/task') && config.method === 'post').length, 0);
  const fragments = Object.entries(reopened.state.saved).filter(([key]) => key.includes(':part:'));
  assert.ok(fragments.length > 1);
  assert.ok(fragments.every(([, value]) => Object.keys(value).length === 0));
});

test('独立作者搜索：40 条长简介和头像地址的核对内容分块保存，重进只补缺失结果', async t => {
  const items = Array.from({ length: 40 }, (_, index) => ({
    user_id: `author-${index}`, signature: '简介'.repeat(95),
    avatar: `https://example.test/avatar?token=${index}` + 's'.repeat(1600),
  }));
  const original = { recordId: 'historical', fields: { id: 'author-0', bio: '原简介', avatar: '原头像' } };
  const table = fakeTable('target', '作者', [
    { id: 'id', name: '作者ID', type: 1 },
    { id: 'bio', name: '个人简介', type: 1 },
    { id: 'avatar', name: '作者头像', type: 1 },
  ], [original]);
  const writes = [], savedParts = [];
  const add = table.addRecords;
  table.addRecords = async rows => {
    writes.push(rows.length);
    if (writes.length === 1) {
      await add(rows.slice(0, 1));
      throw new Error('部分落表后响应超时');
    }
    return add(rows);
  };
  const first = await mount(t, host => {
    host.state.tables.push(table);
    host.state.saved[storageKey] = { taskId: 'large-result', baseId: 'base-1', targetTableId: 'target', cursor: '',
      selectedFieldKeys: ['user_id', 'signature', 'avatar'], writeMode: 'append' };
    const save = host.sdk.bridge.setData;
    host.sdk.bridge.setData = async (key, value) => {
      assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 80 * 1024);
      if (key.includes(':part:') && typeof value.data === 'string') savedParts.push(key);
      return save(key, value);
    };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = config => config.url.endsWith('/list')
      ? { data: { sta: 0, data: config.data.after_id ? { items: [] } : { items, next_cursor: 'next', has_more: false } } }
      : request(config);
  });
  for (let i = 0; i < 25 && table.records.length < 2; i++) await flush();
  assert.deepEqual(writes, [40]);
  assert.ok(savedParts.length > 1);
  assert.equal(first.state.saved[storageKey].cursor, '');
  assert.equal(table.records.length, 2);
  first.unmount();
  const reopened = await mount(t, () => {}, first);
  for (let i = 0; i < 25 && reopened.state.saved[storageKey].cursor !== 'next'; i++) await flush();
  assert.deepEqual(writes, [40, 39]);
  assert.equal(reopened.state.saved[storageKey].writtenCount, 40);
  assert.deepEqual(table.records[0], original);
  assert.deepEqual(table.records.slice(1).map(row => row.fields), items.map(item => ({
    id: item.user_id, bio: item.signature, avatar: item.avatar,
  })));
});

test('独立作者搜索：首次保存和重进补存都失败时可结束同一已创建任务', async t => {
  const host = await mount(t, host => {
    const setData = host.sdk.bridge.setData;
    host.sdk.bridge.setData = async (key, value) => {
      if (key === storageKey) throw new Error('首次保存失败');
      return setData(key, value);
    };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.method === 'get' && config.url.includes('/blogger/search/task')) return { data: { sta: 0, data: { status: 3 } } };
      return request(config);
    };
  });
  host.view.form.value.keyword = '猫';
  await host.view.handleTaskAction();
  assert.equal((await host.button()).text, '恢复任务');
  assert.match(await host.html(), /append-end-write-btn/);
  host.unmount();
  const reopened = await mount(t, () => {}, host);
  assert.equal((await reopened.button()).text, '恢复任务');
  assert.match(await reopened.html(), /append-end-write-btn/);
  await reopened.view.resumeTask('paused');
  assert.equal((await reopened.button()).text, '立即执行');
  assert.equal(reopened.requests.filter(config => config.method === 'post' && config.url.endsWith('/blogger/search/task')).length, 1);
  assert.equal(reopened.requests.filter(config => config.url.endsWith('/list')).length, 0);
});

for (const when of ['重进前', '补存等待表格期间']) {
  test(`独立作者搜索：${when}发现其他窗口新任务时，保留检查点并恢复新任务`, async t => {
    const host = await mount(t);
    const save = host.sdk.bridge.setData;
    host.sdk.bridge.setData = async (key, value) => {
      if (key === storageKey) throw new Error('首次保存失败');
      return save(key, value);
    };
    host.view.form.value.keyword = '猫';
    await host.view.handleTaskAction();
    assert.equal((await host.button()).text, '恢复任务');
    const newTask = { baseId: 'base-1', taskId: 'newer', targetTableId: 'other', cursor: 'keep' };
    host.sdk.bridge.setData = save;
    let current = host;
    if (when === '重进前') {
      await save(storageKey, newTask);
      host.unmount();
      current = await mount(t, () => {}, host);
    } else {
      const readingBase = deferred(), baseReply = deferred();
      host.sdk.base.getSelection = async () => {
        readingBase.resolve();
        await baseReply.promise;
        return { baseId: 'base-1' };
      };
      const retry = host.view.handleTaskAction();
      await readingBase.promise;
      await save(storageKey, newTask);
      baseReply.resolve();
      await retry;
    }
    assert.equal(current.state.saved[storageKey].taskId, 'newer');
    assert.equal(current.state.saved[storageKey].cursor, 'keep');
    assert.equal(current.view.searchTask.getActiveTask().taskId, 'newer');
    assert.equal((await current.button()).text, '停止任务');
    assert.doesNotMatch(await current.html(), /append-end-write-btn/);
    assert.equal(current.requests.filter(({ method, url }) => method === 'post' && url.endsWith('/blogger/search/task')).length, 1);
    assert.equal(current.requests.filter(({ url }) => url.endsWith('/cancel')).length, 0);
  });
}

for (const waitFor of ['任务创建', '当前表格']) {
  test(`独立作者搜索：首次保存等待${waitFor}时保留并恢复另一窗口的新任务`, async t => {
    const host = await mount(t);
    const entered = deferred(), release = deferred();
    const wait = async () => { entered.resolve(); await release.promise; };
    if (waitFor === '任务创建') {
      const request = host.state.axiosHandler;
      host.state.axiosHandler = async config => {
        if (config.method === 'post' && config.url.endsWith('/blogger/search/task')) await wait();
        return request(config);
      };
    } else {
      host.sdk.base.getSelection = async () => { await wait(); return { baseId: 'base-1' }; };
    }
    host.view.form.value.keyword = '猫';
    const submit = host.view.handleTaskAction();
    await entered.promise;
    await host.sdk.bridge.setData(storageKey, { baseId: 'base-1', taskId: 'newer', targetTableId: 'other', cursor: 'keep' });
    release.resolve();
    await submit;
    assert.equal(host.state.saved[storageKey].taskId, 'newer');
    assert.equal(host.state.saved[storageKey].cursor, 'keep');
    assert.equal((await host.button()).text, '恢复任务');
    assert.doesNotMatch(await host.html(), /append-end-write-btn/);
    assert.equal(host.requests.filter(({ url }) => url.includes('task_id=new')).length, 0);
    await host.view.handleTaskAction();
    assert.equal(host.view.searchTask.getActiveTask().taskId, 'newer');
    assert.equal((await host.button()).text, '停止任务');
    assert.equal(host.state.saved[storageKey].cursor, 'keep');
    assert.equal(host.requests.filter(({ method, url }) => method === 'post' && url.endsWith('/blogger/search/task')).length, 1);
    assert.equal(host.requests.filter(({ url }) => url.endsWith('/cancel')).length, 0);
  });
}

test('独立作者搜索：原输出表已删除且后台查不到任务时只清除恢复进度', async t => {
  const host = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old-deleted', baseId: 'base-1', targetTableId: 'deleted' };
    host.sdk.base.isTableExist = async id => { assert.equal(id, 'deleted'); return false; };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.method === 'get' && config.url.includes('/blogger/search/task')) {
        return { data: { sta: -1, msg: '任务不存在' } };
      }
      return request(config);
    };
  });
  assert.equal((await host.button()).text, '结束本次任务');
  assert.match(host.view.taskNotice.value, /无法确认后台是否已停止/);
  assert.equal(host.state.saved[storageKey].taskId, 'old-deleted');
  await host.view.handleTaskAction();
  assert.equal(host.state.saved[storageKey].taskId, 'old-deleted');
  assert.equal((await host.button()).text, '立即执行');
  assert.equal(host.requests.filter(config => config.url.endsWith('/cancel') || config.url.endsWith('/list')).length, 0);
});

test('独立作者搜索：结果读取查不到任务且原表已删除，保留进度直到用户结束', async t => {
  const resultReads = [];
  const host = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old-deleted', baseId: 'base-1', targetTableId: 'deleted', cursor: 'saved' };
    host.sdk.base.isTableExist = async id => { assert.equal(id, 'deleted'); return false; };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.method === 'get' && config.url.includes('/blogger/search/task')) {
        return { data: { sta: 0, data: { status: 3 } } };
      }
      if (config.url.endsWith('/list')) {
        resultReads.push(config.data.after_id);
        return { data: { sta: -1, msg: '任务不存在' } };
      }
      return request(config);
    };
  });
  assert.equal((await host.button()).text, '结束本次任务');
  assert.equal(host.state.saved[storageKey].cursor, 'saved');
  await host.view.handleTaskAction();
  assert.equal(host.state.saved[storageKey].taskId, 'old-deleted');
  assert.equal((await host.button()).text, '立即执行');
  assert.deepEqual(resultReads, ['saved']);
  assert.equal(host.requests.filter(config => config.url.endsWith('/cancel')).length, 0);
});

test('独立作者搜索：旧任务结束时另一窗口保存新任务，保留新任务并按原游标恢复', async t => {
  const checking = deferred(), entered = deferred();
  const table = fakeTable('new-table', '作者', [{ id: 'id', name: '作者ID', type: 1 }]);
  const resultReads = [];
  let probes = 0;
  const host = await mount(t, host => {
    host.state.saved[storageKey] = { taskId: 'old', targetTableId: 'removed', baseId: 'base-1', cursor: 'old-cursor' };
    host.sdk.base.isTableExist = async id => {
      assert.equal(id, 'removed');
      if (++probes === 4) { entered.resolve(); await checking.promise; }
      return false;
    };
    const request = host.state.axiosHandler;
    host.state.axiosHandler = async config => {
      if (config.method === 'get' && config.url.includes('/blogger/search/task')) {
        return { data: { sta: 0, data: { status: 1 } } };
      }
      if (config.url.endsWith('/list')) {
        resultReads.push([config.data.task_id, config.data.after_id]);
        if (config.data.task_id === 'old') return { data: { sta: -1, msg: '任务不存在' } };
        return { data: { sta: 0, data: { items: [{ user_id: 'author-1' }], next_cursor: 'next' } } };
      }
      return request(config);
    };
  });
  assert.equal((await host.button()).text, '结束本次任务');
  const ending = host.view.handleTaskAction();
  try {
    await entered.promise;
    const current = { taskId: 'new', targetTableId: 'new-table', baseId: 'base-1', cursor: 'saved', writeMode: 'append', selectedFieldKeys: ['user_id'] };
    host.state.saved[storageKey] = current;
    checking.resolve();
    await ending;
    assert.deepEqual(host.state.saved[storageKey], current);
    assert.equal((await host.button()).text, '立即执行');

    host.unmount();
    host.state.tables.push(table);
    await mount(t, () => {}, host);
    assert.deepEqual(resultReads, [['old', 'old-cursor'], ['new', 'saved']]);
    assert.equal(table.records.length, 1);
    assert.equal(host.state.saved[storageKey].cursor, 'next');
  } finally {
    checking.resolve();
    await ending;
  }
});

for (const stage of ['运行状态', '终态', '结果列表', '在途写入']) {
  test(`独立作者搜索：旧任务结束后忽略迟到的${stage}，保留新任务进度`, async t => {
    const entered = deferred(), response = deferred();
    const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }]);
    if (stage === '在途写入') {
      const addRecords = table.addRecords;
      table.addRecords = async batch => {
        entered.resolve();
        await response.promise;
        return addRecords(batch);
      };
    }
    const old = { taskId: 'old', baseId: 'base-1', targetTableId: 'target', cursor: 'old-cursor',
      writeMode: 'append', selectedFieldKeys: ['user_id'] };
    const next = { ...old, taskId: 'new', cursor: 'new-cursor' };
    const host = await mount(t, host => {
      host.state.saved[storageKey] = old;
      host.state.tables.push(table);
      const request = host.state.axiosHandler;
      host.state.axiosHandler = async config => {
        if (config.method === 'get' && config.url.includes('/blogger/search/task')) {
          if (stage === '运行状态' || stage === '终态') { entered.resolve(); await response.promise; }
          return { data: { sta: 0, data: { status: stage === '终态' ? 1 : 0 } } };
        }
        if (config.url.endsWith('/list')) {
          if (stage === '结果列表') { entered.resolve(); await response.promise; }
          return { data: { sta: 0, data: stage === '结果列表' || stage === '在途写入'
            ? { items: [{ user_id: 'old-row' }], next_cursor: 'old-next' } : { items: [] } } };
        }
        return request(config);
      };
    });
    try {
      await entered.promise;
      host.state.saved[`${storageKey}:ended:base-1:target:old`] = true;
      host.state.saved[storageKey] = next;
      response.resolve();
      await flush();
      assert.deepEqual(host.state.saved[storageKey], next);
      assert.equal(table.records.length, stage === '在途写入' ? 1 : 0);
      assert.equal(host.view.searchTask.getActiveTask(), null);
      assert.match(host.view.taskNotice.value, /其他窗口.*结束/);
    } finally { response.resolve(); }
  });
}

for (const stage of ['状态查询', '停止响应丢失', '清理前读取进度', '清理前最后一次读取进度', '停止前最后一次读取进度', '自动续写读取表格']) {
  test(`独立作者搜索：${stage}期间只续写仍归属原任务的进度`, async t => {
    const status = deferred(), entered = deferred();
    const table = fakeTable('target', '作者', [{ id: 'id', name: '作者ID', type: 1 }]);
    const cursors = [];
    const blockedRead = stage === '清理前读取进度' ? 2 : stage.includes('最后一次读取进度') ? 3 : 0;
    let restored = false, endingStarted = false, reads = 0, selections = 0, stops = 0;
    const wait = async () => { entered.resolve(); await status.promise; };
    const host = await mount(t, host => {
      host.state.saved[storageKey] = { taskId: 'old', baseId: 'base-1', targetTableId: 'target', cursor: 'saved', writeMode: 'append', selectedFieldKeys: ['user_id'] };
      host.sdk.base.isTableExist = async id => { assert.equal(id, 'target'); return restored; };
      const readTable = host.sdk.base.getTableById;
      host.sdk.base.getTableById = async id => {
        if (!restored && id === 'target') throw Object.assign(new Error('SDK table missing'), { code: 10212998 });
        return readTable(id);
      };
      const readProgress = host.sdk.bridge.getData;
      host.sdk.bridge.getData = async key => {
        if (blockedRead && endingStarted && key === storageKey && ++reads === blockedRead) await wait();
        return readProgress(key);
      };
      const selection = host.sdk.base.getSelection;
      host.sdk.base.getSelection = async () => {
        if (stage === '自动续写读取表格' && endingStarted && ++selections === 2) await wait();
        return selection();
      };
      const request = host.state.axiosHandler;
      host.state.axiosHandler = async config => {
        if (config.url.endsWith('/list')) {
          cursors.push(config.data.after_id);
          return { data: { sta: 0, data: { items: [{ user_id: 'author-1' }], next_cursor: 'next' } } };
        }
        if (config.url.endsWith('/cancel')) {
          stops++;
          await wait();
          throw new Error('停止响应丢失');
        }
        if (config.method === 'get' && config.url.includes('/blogger/search/task')) {
          if (stage === '状态查询' && endingStarted && !restored) await wait();
          const running = ['停止响应丢失', '停止前最后一次读取进度'].includes(stage) && !restored;
          return { data: { sta: 0, data: { status: running ? 0 : 1 } } };
        }
        return request(config);
      };
    });
    assert.equal((await host.button()).text, '结束本次任务');
    const replaced = stage === '自动续写读取表格';
    const restoreTable = () => { restored = true; host.state.tables.push(table); };
    if (replaced) restoreTable();
    endingStarted = true;
    const ending = host.view.handleTaskAction();
    try {
      await entered.promise;
      if (replaced) host.state.saved[storageKey] = { ...host.state.saved[storageKey], taskId: 'another-task', cursor: 'another-cursor' };
      else restoreTable();
      status.resolve();
      await ending;
      assert.equal(host.state.saved[storageKey].taskId, replaced ? 'another-task' : 'old');
      assert.equal(host.state.saved[storageKey].cursor, replaced ? 'another-cursor' : 'next');
      assert.equal(table.records.length, replaced ? 0 : 1);
      assert.deepEqual(cursors, replaced ? ['saved'] : ['saved', 'saved']);
      assert.equal(stops, stage === '停止响应丢失' ? 1 : 0);
    } finally {
      status.resolve();
      await ending;
    }
  });
}
