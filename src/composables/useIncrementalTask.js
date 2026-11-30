import { shallowRef, triggerRef } from 'vue';
import { bitable } from '@lark-base-open/js-sdk';
import { setBridgeData, toBridgeData } from '@/utils/bridgeStorage';

const ACTIVE_INTERVAL = 2000;
const MAX_INTERVAL = 30000;
const STALL_TIMEOUT = 10 * 60 * 1000;
// 和聚合插件使用同一预算。每块以 JSON 字符串存放，含转义仍低于 80 KiB。
const CHECKPOINT_MAX_BYTES = 80 * 1024;
const CHECKPOINT_PART_LENGTH = 26000;
const checkpointBytes = value => new TextEncoder().encode(JSON.stringify(value)).length;
const partKeys = ({ prefix, count }) => Array.from({ length: count }, (_, index) => `${prefix}:${index}`);
const CHECKPOINT_FIELDS = [
  {
    get: value => value?.appendState?.pending?.knownRecordIds,
    set: (value, ids) => { value.appendState.pending.knownRecordIds = ids; },
    accepts: Array.isArray,
  },
  {
    get: value => value?.appendState?.pending?.keys,
    set: (value, keys) => { value.appendState.pending.keys = keys; },
    accepts: Array.isArray,
  },
  {
    get: value => value?.formData?.keyword,
    set: (value, keyword) => { value.formData.keyword = keyword; },
    accepts: value => typeof value === 'string',
  },
];
// SDK 写入不会随 Vue 卸载取消；新实例先等待同一存储键的旧操作。
const pendingWrites = new Map();
// 批次已完成但保存失败时，重进只补存进度，不重发已成功的写入。
const unsavedProgress = new Map();
const submissions = new Map();

const unwrapApiData = (responseData) => {
  if (responseData?.sta !== undefined) {
    if (responseData.sta !== 0) {
      throw Object.assign(new Error(responseData.msg || '请求失败'), { apiStatus: Number(responseData.sta) });
    }
    return responseData.data || {};
  }
  return responseData || {};
};

const isTaskNotFound = error => error?.apiStatus === -1 && error.message === '任务不存在';
const isSameTask = (saved, expected) => saved?.taskId === expected.taskId
  && saved.baseId === expected.baseId && saved.targetTableId === expected.targetTableId;

export const useIncrementalTask = ({ storageKey, getStatus, getResults, writeBatch, onProgress, onWriting, onFinish, onError, isTerminal, requestStop }) => {
  const hasFinished = isTerminal || (status => [1, 2].includes(Number(status.status)));
  const activeTask = shallowRef(null);
  let timer = null;
  let inFlightTask = null;
  const storedParts = new Map();

  let lifecycleVersion = 0;
  const isPart = part => typeof part?.prefix === 'string' && part.prefix.startsWith(`${storageKey}:part:`)
    && Number.isSafeInteger(part.count) && part.count > 0;
  const checkpointParts = value => CHECKPOINT_FIELDS.map(field => field.get(value)).filter(isPart);
  const rememberParts = (key, value) => {
    const parts = checkpointParts(value);
    if (parts.length) storedParts.set(key, { parts, taskKey: taskProgressKey(value) });
    else storedParts.delete(key);
  };
  const clearPartKeys = keys => { void Promise.allSettled(keys.map(async key => bitable.bridge.setData(key, {}))); };
  const clearTaskParts = task => {
    const taskKey = taskProgressKey(task);
    for (const key of [taskKey, storageKey]) {
      const entry = storedParts.get(key);
      if (entry?.taskKey !== taskKey) continue;
      storedParts.delete(key);
      clearPartKeys(entry.parts.flatMap(partKeys));
    }
  };
  const writeProgress = async (key, value, canPublish) => {
    const snapshot = toBridgeData(value);
    // 原关键词已经由表单快照保存，状态中的关键词仅保留在运行时。
    if (snapshot.latestStatus) delete snapshot.latestStatus.keywords;
    let previous = storedParts.get(key)?.parts;
    const stagedKeys = [];
    const staged = [];
    let publishing = false;
    try {
      if (checkpointBytes(snapshot) > CHECKPOINT_MAX_BYTES) {
        for (const field of CHECKPOINT_FIELDS) {
          if (checkpointBytes(snapshot) <= CHECKPOINT_MAX_BYTES) break;
          const data = field.get(snapshot);
          if (!field.accepts(data)) continue;
          const serialized = JSON.stringify(data);
          if (serialized.length < 256) continue;
          const part = { prefix: `${storageKey}:part:${crypto.randomUUID()}`, count: Math.ceil(serialized.length / CHECKPOINT_PART_LENGTH) };
          // 非数组引用也会阻止旧页面把缺失的历史行基线当成空列表。
          field.set(snapshot, part);
          staged.push({ part, serialized });
        }
        if (checkpointBytes(snapshot) > CHECKPOINT_MAX_BYTES) throw new Error('恢复进度过大，飞书无法保存');
        if (!previous) previous = checkpointParts(await readProgress(key));
        for (const { part, serialized } of staged) {
          for (const [index, partKey] of partKeys(part).entries()) {
            const start = index * CHECKPOINT_PART_LENGTH;
            stagedKeys.push(partKey);
            if (await bitable.bridge.setData(partKey, { data: serialized.slice(start, start + CHECKPOINT_PART_LENGTH) }) === false) {
              throw new Error('保存任务进度失败，请重试');
            }
          }
        }
        if (!await canPublish()) return false;
      }
      publishing = true;
      if (await bitable.bridge.setData(key, snapshot) === false) throw new Error('保存任务进度失败，请重试');
      rememberParts(key, snapshot);
      // 只有新进度已确认保存，才释放上一份分块。发布响应丢失时保留可能已生效的分块。
      if (previous) clearPartKeys(previous.flatMap(partKeys));
    } catch (error) {
      if (staged.length) error.stopPolling = true;
      throw error;
    } finally {
      if (!publishing && stagedKeys.length) clearPartKeys(stagedKeys);
    }
  };
  const hydrateProgress = async saved => {
    if (!checkpointParts(saved).length) return saved;
    const snapshot = toBridgeData(saved);
    for (const field of CHECKPOINT_FIELDS) {
      const part = field.get(snapshot);
      if (!isPart(part)) continue;
      const chunks = await Promise.all(partKeys(part).map(key => bitable.bridge.getData(key)));
      if (chunks.some(chunk => typeof chunk?.data !== 'string')) throw new Error('恢复进度不完整，请重试');
      const data = JSON.parse(chunks.map(chunk => chunk.data).join(''));
      if (!field.accepts(data)) throw new Error('恢复进度不完整，请重试');
      field.set(snapshot, data);
    }
    return snapshot;
  };
  const waitForPendingWrites = async () => {
    while (pendingWrites.has(storageKey)) {
      await pendingWrites.get(storageKey).catch(() => {});
    }
  };
  const waitForWrites = async () => {
    await waitForPendingWrites();
    const task = unsavedProgress.get(storageKey);
    if (task) {
      try { await store(task); }
      catch (error) {
        if (error.taskEnded) return;
        addPausedEndAction(error, task);
        throw error;
      }
    }
  };
  const enqueueWrite = async operation => {
    const previous = pendingWrites.get(storageKey) || Promise.resolve();
    const pending = previous.catch(() => {}).then(operation);
    pendingWrites.set(storageKey, pending);
    try { return await pending; }
    finally { if (pendingWrites.get(storageKey) === pending) pendingWrites.delete(storageKey); }
  };
  const persist = async (value, key = taskProgressKey(value), verifyOwner = false) => {
    const checkpoint = !!value.taskId && key !== storageKey;
    let saving = false;
    try {
      if (verifyOwner) {
        if (!await canPublishSubmission(value)) return false;
      } else if (value.taskId) {
        await assertTaskNotEnded(value);
      }
      saving = true;
      const published = await writeProgress(key, value, async () => {
        if (verifyOwner) return canPublishSubmission(value);
        await assertTaskNotEnded(value, true);
        return true;
      });
      if (published === false) return false;
    }
    catch (error) {
      if (error.taskEnded && unsavedProgress.get(storageKey) === value) unsavedProgress.delete(storageKey);
      if (checkpoint) {
        error.requiresReopen = true;
        // 只有 SDK 保存已返回失败，才能结束任务而不补存这份检查点。
        if (saving) error.progressSaveFailed = true;
      }
      throw error;
    }
    if (unsavedProgress.get(storageKey) === value) unsavedProgress.delete(storageKey);
  };
  const store = (value, canWrite = () => true, key) => enqueueWrite(() => {
    if (canWrite()) return persist(value, key);
  });
  const save = task => store(task, () => activeTask.value === task);
  const clear = async task => {
    const version = lifecycleVersion;
    try {
      await enqueueWrite(async () => {
        await assertTaskNotEnded(task);
        if (version === lifecycleVersion) {
          // 另一窗口已发出的旧进度保存可能更晚生效，完成状态必须独立保存。
          if (await setBridgeData(taskFinishedKey(task), { finished: true }) === false) throw new Error('飞书未保存任务结束状态');
          await writeProgress(taskProgressKey(task), { finished: true });
          clearTaskParts(task);
        }
      });
    } catch (error) {
      if (error.taskEnded) throw error;
      throw new Error(`清理任务进度失败，请重试恢复以完成清理：${error.message || '请求失败'}`);
    }
  };
  const stop = () => {
    lifecycleVersion++;
    if (timer) clearTimeout(timer);
    timer = null;
    activeTask.value = null;
  };
  const schedule = (task, delay) => {
    if (activeTask.value !== task) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => poll(task), delay);
  };

  const checkTargetExists = task => Promise.resolve().then(() => bitable.base.isTableExist(task.targetTableId));
  const taskProgressKey = task => `${storageKey}:progress:${[task.baseId || '', task.taskId].map(encodeURIComponent).join(':')}`;
  const taskFinishedKey = task => `${taskProgressKey(task)}:finished`;
  const wasFinished = async task => (await bitable.bridge.getData(taskFinishedKey(task)))?.finished === true;
  const readProgress = async key => {
    const value = await bitable.bridge.getData(key);
    rememberParts(key, value);
    return value;
  };
  const readSavedTask = async (isCurrent, onFinished) => {
    const initial = await readProgress(storageKey);
    if (!isCurrent() || !initial?.taskId) return initial;
    const key = taskProgressKey(initial);
    const progress = await readProgress(key);
    if (progress?.finished === true || await wasFinished(initial)) {
      onFinished?.(initial);
      return {};
    }
    // 首次读取旧版快照时，还没有按任务保存的进度。
    return progress?.taskId && taskProgressKey(progress) === key ? progress : initial;
  };
  const endedTaskKey = task => `${storageKey}:ended:${[task.baseId, task.targetTableId, task.taskId].map(encodeURIComponent).join(':')}`;
  const wasEnded = async task => !!(task.baseId && task.targetTableId
    && await bitable.bridge.getData(endedTaskKey(task)) === true);
  const canPublishSubmission = async task => {
    if (await wasEnded(task) || await wasFinished(task)) return false;
    let finished;
    const saved = await readSavedTask(() => true, previous => { finished = previous; });
    const key = taskProgressKey(task);
    if (saved?.taskId) {
      if (taskProgressKey(saved) === key || !await wasEnded(saved)) return false;
      finished = saved;
    }
    if (!finished) return true;
    const previousKey = taskProgressKey(finished);
    if (previousKey === key) return false;
    // 核对结束标记期间，共用恢复入口仍可能被另一窗口更新。
    const current = await readProgress(storageKey);
    return !current?.taskId || taskProgressKey(current) === previousKey;
  };
  const assertTaskNotEnded = async (task, checkFinished = false) => {
    if (await wasEnded(task) || (checkFinished && await wasFinished(task))) {
      throw Object.assign(new Error('本次任务已在其他窗口结束，请重新进入插件'), {
        taskEnded: true, stopPolling: true, requiresReopen: true,
      });
    }
  };
  const pausedEndAction = (task, taskMissing = false, submission, progressSaveFailed = false) => Object.assign(
    () => endPausedTask(task, taskMissing, submission, progressSaveFailed),
    { notice: taskMissing
      ? '当前授权查不到原任务，无法确认后台是否已停止。再次点击只会结束这条恢复进度。'
      : undefined },
  );
  const addPausedEndAction = (error, task, submission) => {
    if (requestStop && task?.taskId && task.baseId && !error.endMissingTarget
      && (!error.requiresReopen || error.progressSaveFailed) && !error.cause?.requiresReopen && !error.taskEnded) {
      error.endPausedTask = pausedEndAction(task, false, submission, error.progressSaveFailed);
    }
  };
  const reportPaused = (error, task) => {
    addPausedEndAction(error, task);
    return onError?.(error, task);
  };
  const missingTargetError = (task, cause, taskMissing = false) => {
    const message = taskMissing
      ? '原输出表已删除。当前授权查不到原任务，无法确认后台是否已停止。结束只会清除恢复进度。'
      : '原输出表已删除。结束本次任务后可重新执行，未写入的结果将无法继续写入。';
    const error = new Error(message, { cause });
    error.stopPolling = true;
    error.endMissingTarget = Object.assign(() => endSavedTask(task, taskMissing), { notice: message });
    return error;
  };

  const drain = async (task) => {
    let wroteData = false;
    while (activeTask.value === task) {
      const response = await getResults(task);
      if (activeTask.value !== task) return wroteData;
      const data = unwrapApiData(response);
      const items = Array.isArray(data.data) ? data.data : (Array.isArray(data.items) ? data.items : []);
      if (items.length === 0) {
        if (task.appendState?.pending) {
          throw Object.assign(new Error('待核对批次与原结果不一致，本次未返回待核对的结果。可重试恢复或结束本次任务。'), { stopPolling: true });
        }
        return wroteData;
      }
      const nextCursor = data.next_cursor || '';
      if (!nextCursor || nextCursor === task.cursor) throw new Error('结果接口未返回有效的 next_cursor');

      onWriting?.(items, task);
      // 写入与游标保存共同交接；卸载后仍须确认这一批的进度，供新实例恢复。
      await enqueueWrite(async () => {
        if (activeTask.value !== task) return;
        await assertTaskNotEnded(task, true);
        if (activeTask.value !== task) return;
        try {
          await writeBatch(items, task, {
            saveProgress: async () => {
              await persist(task);
              await assertTaskNotEnded(task, true);
            },
          });
        }
        catch (error) {
          if (activeTask.value !== task) {
            unsavedProgress.set(storageKey, task);
            await persist(task);
          }
          const cause = error?.cause?.cause ?? error?.cause ?? error;
          if (requestStop && task.targetTableId && !error?.requiresReopen && activeTask.value === task &&
            (cause?.message === 'table not found error' || cause?.code === 10212998)) {
            // SDK OpenErrorCode.TableNotFoundError 也可能出现在刚建表尚未就绪时。
            const exists = await checkTargetExists(task).catch(() => undefined);
            if (activeTask.value === task && exists === false) throw missingTargetError(task, error);
          }
          throw error;
        }
        task.cursor = nextCursor;
        task.writtenCount = (task.writtenCount || 0) + items.length;
        task.lastActivityAt = Date.now();
        unsavedProgress.set(storageKey, task);
        await persist(task);
      });
      if (activeTask.value !== task) return wroteData;
      wroteData = true;
      if (!data.has_more) return wroteData;
    }
    return wroteData;
  };

  const poll = async (task) => {
    if (activeTask.value !== task || inFlightTask === task) return;
    inFlightTask = task;
    try {
      const status = unwrapApiData(await getStatus(task));
      if (activeTask.value !== task) return;
      task.latestStatus = status;
      const processed = Number(status.processed) || 0;
      const heartbeatAt = Number(status.heartbeat_at) || 0;
      const progressed = processed !== task.lastProcessed || heartbeatAt !== task.lastHeartbeatAt;
      if (progressed) {
        task.lastProcessed = processed;
        task.lastHeartbeatAt = heartbeatAt;
        task.lastActivityAt = Date.now();
        task.pollInterval = ACTIVE_INTERVAL;
      } else {
        task.pollInterval = Math.min(Math.max(task.pollInterval || ACTIVE_INTERVAL, ACTIVE_INTERVAL) * 2, MAX_INTERVAL);
      }

      onProgress?.(status, task, 'collecting');
      const wroteData = await drain(task);
      if (activeTask.value !== task) return;
      if (wroteData) {
        task.pollInterval = ACTIVE_INTERVAL;
        onProgress?.(status, task, 'written');
      }

      if (hasFinished(status) && !wroteData) {
        stop();
        const version = lifecycleVersion;
        try { await clear(task); }
        catch (error) {
          if (version === lifecycleVersion) await reportPaused(error, task);
          return;
        }
        if (version === lifecycleVersion) await onFinish?.(status, task);
        return;
      }
      if (Date.now() - (task.lastActivityAt || Date.now()) >= STALL_TIMEOUT) {
        throw new Error('任务超过 10 分钟没有进度更新，请稍后重试');
      }
      await save(task);
      schedule(task, task.pollInterval || ACTIVE_INTERVAL);
    } catch (error) {
      if (activeTask.value !== task) return;
      task.pollInterval = Math.min(Math.max(task.pollInterval || ACTIVE_INTERVAL, ACTIVE_INTERVAL) * 2, MAX_INTERVAL);
      const invalidAuth = error.code === 'INVALID_API_KEY' || [401, 403].includes(error.response?.status);
      if (requestStop && task.targetTableId && !invalidAuth && isTaskNotFound(error)) {
        const exists = await checkTargetExists(task).catch(() => undefined);
        if (activeTask.value !== task) return;
        if (exists === false) error = missingTargetError(task, error, true);
      }
      if (error.stopPolling || invalidAuth || Date.now() - (task.lastActivityAt || Date.now()) >= STALL_TIMEOUT) {
        stop();
        await reportPaused(error, task);
      } else {
        try {
          await save(task);
          schedule(task, task.pollInterval);
        } catch (saveError) {
          if (activeTask.value !== task) return;
          saveError.requiresReopen = true;
          stop();
          await reportPaused(saveError, task);
        }
      }
    } finally {
      if (inFlightTask === task) inFlightTask = null;
    }
  };

  const start = async (task, onReady) => {
    stop();
    activeTask.value = {
      cursor: '', writtenCount: 0, lastProcessed: -1, lastHeartbeatAt: 0,
      lastActivityAt: Date.now(), pollInterval: ACTIVE_INTERVAL, baseId: '', ...task,
    };
    const startedTask = activeTask.value;
    await waitForWrites();
    if (activeTask.value !== startedTask) return;
    const selection = await bitable.base.getSelection();
    if (activeTask.value !== startedTask) return;
    startedTask.baseId = 'baseId' in task ? task.baseId : selection.baseId || '';
    await store(startedTask, () => activeTask.value === startedTask, storageKey);
    if (activeTask.value !== startedTask) return;
    await onReady?.(startedTask);
    await poll(startedTask);
  };

  // 创建成功后先保存身份；旧页面退出也不能丢掉新任务的恢复入口。
  const saveForResume = async task => {
    const selection = await bitable.base.getSelection();
    if (task.baseId && task.baseId !== selection.baseId) throw new Error('请回到原多维表格后恢复任务');
    task.baseId ||= selection.baseId || '';
    const snapshot = {
      cursor: '', writtenCount: 0, lastProcessed: -1, lastHeartbeatAt: 0,
      lastActivityAt: Date.now(), pollInterval: ACTIVE_INTERVAL, ...task,
    };
    return enqueueWrite(() => persist(snapshot, storageKey, true));
  };
  const saveSubmission = async entry => {
    entry.saving = true;
    try {
      return await saveForResume(entry.task);
    } catch (error) {
      error.taskCreated = true;
      addPausedEndAction(error, entry.task, entry);
      throw error;
    } finally {
      entry.saving = false;
    }
  };
  const submit = async (createTask, onReady) => {
    const version = lifecycleVersion;
    if (submissions.has(storageKey)) throw new Error('上次提交尚未处理，请先恢复任务');
    const entry = { task: null, promise: null };
    entry.promise = (async () => {
      await waitForWrites();
      if (version !== lifecycleVersion) return;
      entry.task = await createTask();
      if (!entry.task?.taskId) throw new Error('创建任务未返回任务 ID');
      return saveSubmission(entry);
    })();
    submissions.set(storageKey, entry);
    try {
      const published = await entry.promise;
      if (submissions.get(storageKey) === entry) submissions.delete(storageKey);
      if (version !== lifecycleVersion) return;
      if (published === false) {
        const saved = await readSavedTask(() => version === lifecycleVersion);
        if (version !== lifecycleVersion) return;
        if (!saved?.taskId || taskProgressKey(saved) !== taskProgressKey(entry.task)) {
          const error = Object.assign(new Error('任务进度已变化，请点击「恢复任务」继续。'), { taskCreated: true });
          await onError?.(error);
          return;
        }
      }
      await resume(onReady);
    } catch (error) {
      if (!entry.task?.taskId && submissions.get(storageKey) === entry) submissions.delete(storageKey);
      if (version === lifecycleVersion) {
        if (entry.task?.taskId) {
          error.taskCreated = true;
          if (!error.endPausedTask && !submissions.has(storageKey)) addPausedEndAction(error, entry.task);
        }
        throw error;
      }
    }
  };

  const resume = async (onRestore, expected) => {
    if (activeTask.value) return false;
    if (submissions.get(storageKey)?.ending) throw new Error('正在结束原任务，请稍后重试');
    const restoringTask = {};
    activeTask.value = restoringTask;
    try {
      const entry = submissions.get(storageKey);
      if (expected && entry) throw new Error('任务进度已变化，请重新进入插件');
      if (entry) {
        const pending = entry.promise;
        try { await pending; }
        catch (error) {
          if (activeTask.value !== restoringTask || submissions.get(storageKey) !== entry) return false;
          if (entry.ending) throw new Error('正在结束原任务，请稍后重试');
          if (entry.task?.taskId) {
            if (entry.promise === pending) entry.promise = saveSubmission(entry);
            await entry.promise;
          }
        }
        if (submissions.get(storageKey) === entry) submissions.delete(storageKey);
      }
      await waitForWrites();
      if (activeTask.value !== restoringTask) return false;
      if (expected && await wasEnded(expected)) {
        if (activeTask.value === restoringTask) activeTask.value = null;
        return false;
      }
      if (activeTask.value !== restoringTask) return false;
      const expectedSelection = expected ? await bitable.base.getSelection() : null;
      if (activeTask.value !== restoringTask) return false;
      const saved = await readSavedTask(() => activeTask.value === restoringTask);
      if (activeTask.value !== restoringTask) return false;
      if (expected && (submissions.has(storageKey) || !isSameTask(saved, expected))) {
        throw new Error('任务进度已变化，请重新进入插件');
      }
      if (!saved?.taskId) { activeTask.value = null; return false; }
      if (!expected && await wasEnded(saved)) {
        if (activeTask.value === restoringTask) activeTask.value = null;
        return false;
      }
      if (activeTask.value !== restoringTask) return false;
      const selection = expected ? expectedSelection : await bitable.base.getSelection();
      if (activeTask.value !== restoringTask) return false;
      if (saved.baseId && (expected || selection.baseId) && saved.baseId !== selection.baseId) { activeTask.value = null; return false; }
      let snapshot;
      try {
        snapshot = await hydrateProgress(saved);
      } catch (error) {
        addPausedEndAction(error, saved);
        throw error;
      }
      if (activeTask.value !== restoringTask) return false;
      Object.assign(restoringTask, snapshot, { lastActivityAt: saved.lastActivityAt || Date.now(), pollInterval: saved.pollInterval || ACTIVE_INTERVAL });
      // 保留任务对象身份，并刷新依赖其就绪状态的按钮。
      triggerRef(activeTask);
      await onRestore?.(restoringTask);
      await poll(restoringTask);
      return true;
    } catch (error) {
      if (activeTask.value === restoringTask && !restoringTask.taskId) activeTask.value = null;
      throw error;
    }
  };

  const endPausedTask = async (task, taskMissing, submission, progressSaveFailed) => {
    if (!submission) return endSavedTask(task, taskMissing, false, undefined, progressSaveFailed);
    if (submissions.get(storageKey) !== submission || submission.saving || submission.ending) {
      throw new Error('任务进度已变化，请重新进入插件');
    }
    submission.ending = true;
    try { return await endSavedTask(task, taskMissing, false, submission); }
    finally { submission.ending = false; }
  };

  const endSavedTask = async (expected, allowMissingTask, onlyMissingTarget = true, submission, progressSaveFailed = false) => {
    const version = lifecycleVersion;
    const expectedKey = taskProgressKey(expected);
    const ownsSavedTask = saved => progressSaveFailed ? taskProgressKey(saved) === expectedKey : isSameTask(saved, expected);
    const discardUnsavedProgress = () => {
      const unsaved = unsavedProgress.get(storageKey);
      if (unsaved && taskProgressKey(unsaved) === expectedKey) unsavedProgress.delete(storageKey);
    };
    const assertCanEndSavedTask = () => {
      const unsaved = unsavedProgress.get(storageKey);
      if (activeTask.value || submissions.get(storageKey) !== submission
        || (unsaved && taskProgressKey(unsaved) !== expectedKey)) {
        throw new Error('任务进度已变化，请重新进入插件');
      }
    };
    const readOwnedTask = async () => {
      let finished;
      const saved = await readSavedTask(() => version === lifecycleVersion, task => { finished = task; });
      if (version !== lifecycleVersion) return null;
      assertCanEndSavedTask();
      if (saved?.taskId && !ownsSavedTask(saved)) {
        throw new Error('任务进度已变化，请重新进入插件');
      }
      if (progressSaveFailed && !saved?.taskId) {
        if (!finished || !ownsSavedTask(finished)) throw new Error('未能确认原任务进度，请稍后重试');
        discardUnsavedProgress();
      }
      return saved?.taskId ? saved : submission ? expected : {};
    };

    const selection = await bitable.base.getSelection();
    if (version !== lifecycleVersion) return false;
    if (!expected.baseId || selection.baseId !== expected.baseId) throw new Error('请回到原多维表格后结束任务');
    // 结束只等待在途请求收尾。未写回的检查点由结束标记成功后再丢弃。
    await waitForPendingWrites();
    if (version !== lifecycleVersion) return false;
    const task = await readOwnedTask();
    if (!task?.taskId) return !!task;
    if (!submission && await wasEnded(task)) {
      if (version !== lifecycleVersion) return false;
      discardUnsavedProgress();
      return true;
    }
    if (version !== lifecycleVersion) return false;

    const continueIfRestored = () => version === lifecycleVersion ? { restoredTask: task } : false;
    const canEnd = async () => {
      const exists = await checkTargetExists(task);
      if (version !== lifecycleVersion || exists === true) return false;
      if (exists !== false) throw new Error('无法确认原输出表已删除，请稍后重试');
      return true;
    };
    if (onlyMissingTarget && !await canEnd()) return continueIfRestored();

    const recheckBeforeEnding = async () => {
      // 原表可能在进度读取期间恢复，进度也可能在查表期间被替换。
      const saved = await readOwnedTask();
      if (!saved?.taskId) return { result: !!saved };
      if (!onlyMissingTarget) return { current: saved };
      if (!await canEnd()) return { result: continueIfRestored() };
      const current = await readOwnedTask();
      if (!current?.taskId) return { result: !!current };
      // 最后一次进度读取也可能等待宿主响应。
      if (!await canEnd()) return { result: continueIfRestored() };
      assertCanEndSavedTask();
      return { current };
    };

    let status, statusError, stopError, waitingForStop = false;
    try {
      status = unwrapApiData(await getStatus(task));
    } catch (error) {
      statusError = error;
    }
    if (version !== lifecycleVersion) return false;
    if (status && !hasFinished(status)) {
      const { current, result } = await recheckBeforeEnding();
      if (version !== lifecycleVersion) return false;
      if (!current) return result;
      if (status.status !== 0 && status.status !== '0') throw new Error('暂未确认任务已结束，请稍后重试');
      // 上一次说明只清理进度，当前已能查到运行中的任务，先重新说明结束操作。
      if (allowMissingTask) {
        if (onlyMissingTarget) throw missingTargetError(task);
        throw Object.assign(new Error('原任务仍在运行，再次点击将先停止任务。'), {
          endPausedTask: pausedEndAction(expected, false, submission, progressSaveFailed),
        });
      }
      if (status.cancel_requested || status.status_text === 'cancel_requested') {
        throw new Error('任务正在停止，请稍后再点击「结束本次任务」');
      }
      try {
        const afterStop = await requestStop(current);
        waitingForStop = !hasFinished(afterStop || {});
      } catch (error) {
        stopError = error;
      }
      if (version !== lifecycleVersion) return false;
    }

    return enqueueWrite(async () => {
      const { current, result } = await recheckBeforeEnding();
      if (version !== lifecycleVersion) return false;
      if (!current) return result;
      if (stopError) throw stopError;
      if (statusError) {
        if (submission || !isTaskNotFound(statusError)) throw statusError;
        if (!allowMissingTask) {
          if (onlyMissingTarget) throw missingTargetError(task, statusError, true);
          const end = pausedEndAction(expected, true, submission, progressSaveFailed);
          throw Object.assign(new Error(end.notice, { cause: statusError }), { endPausedTask: end });
        }
      }
      if (waitingForStop) throw new Error('任务正在停止，请稍后再点击「结束本次任务」');
      // 单独记录旧任务，结束操作不能清空其他窗口刚保存的恢复进度。
      const key = onlyMissingTarget ? endedTaskKey(current) : taskFinishedKey(current);
      const marker = onlyMissingTarget ? true : { finished: true };
      if (await setBridgeData(key, marker) === false) {
        throw new Error('保存任务结束状态失败，请重试');
      }
      clearTaskParts(current);
      if (submission) submissions.delete(storageKey);
      discardUnsavedProgress();
      return version === lifecycleVersion;
    });
  };

  return { start, submit, resume, stop, getActiveTask: () => activeTask.value };
};
