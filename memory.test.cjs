'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { MemoryStore } = require('./memory.cjs');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-memory-'));
  const store = new MemoryStore(path.join(dir, 'memory.db'));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, store };
}
function source(store, project = 'project-a', text = '用户确认：中文记忆使用独立索引', key = 'event-1') {
  return store.addSource({ project_id: project, harness: 'test', conversation_id: 'session', record_key: key, kind: 'user', text });
}

test('中文三字 FTS、双字回退、项目隔离和原文可追溯', t => {
  const { store } = fixture(t);
  const s = source(store);
  const m = store.writeMemory({ project: 'project-a', content: '中文记忆使用独立索引', source_ids: [s.id] });
  source(store, 'project-b', '另一个项目的独立索引');
  assert.equal(store.search('project-a', '独立索引').memories[0].id, m.id);
  assert.equal(store.search('project-a', '中文').memories.length, 1);
  assert.equal(store.search('project-b', '中文').memories.length, 0);
  assert.equal(store.read('project-a', 'source', s.id).text, s.text);
  assert.throws(() => store.read('project-b', 'source', s.id), /不存在|项目/);
  assert.throws(() => store.search('', '索引'), /project/);
  assert.throws(() => store.writeMemory({ project: 'project-a', content: '无来源' }), /来源/);
  assert.throws(() => store.writeMemory({ project: 'project-a', content: '跨项目', source_ids: [source(store, 'project-b').id] }), /来源/);
});

test('来源不可覆盖；精确重复合并来源，纠正与归档保留旧版本', t => {
  const { store } = fixture(t); const s = source(store);
  assert.equal(source(store).id, s.id);
  assert.throws(() => source(store, 'project-a', '同一事件被改写'), /变更/);
  const old = store.writeMemory({ project: 'project-a', content: '旧结论', source_ids: [s.id] });
  const s2 = source(store, 'project-a', '明确纠正：采用新结论', 'event-2');
  const corrected = store.correct('project-a', old.id, { content: '新结论', source_ids: [s2.id], explicit_correction: true });
  assert.equal(store.read('project-a', 'memory', old.id).status, 'superseded');
  assert.equal(corrected.supersedes_id, old.id);
  assert.equal(store.search('project-a', '旧结论').memories.length, 0);
  const again = store.writeMemory({ project: 'project-a', content: ' 新结论 ', source_ids: [s.id] });
  assert.equal(again.id, corrected.id); assert.equal(again.source_ids.length, 2);
  store.archive('project-a', corrected.id, { user_instruction: '用户要求归档此条', conversation_id: 'session' });
  assert.equal(store.read('project-a', 'memory', corrected.id).status, 'archived');
  assert.equal(store.read('project-a', 'source', s.id).text, s.text);
});

test('并发租约、过期旧持有者、失败及纠正/完成游标原子提交', t => {
  const { store, dir } = fixture(t); const other = new MemoryStore(path.join(dir, 'memory.db'));
  try {
  const s = source(store); const old = store.writeMemory({ project: 'project-a', content: '旧值', source_ids: [s.id] });
  store.enqueue({ job_key: 'job', kind: 'extract', project_id: 'project-a', conversation_id: 'session', input_hash: 'hash' });
  const a = store.claim('job', 'a', 100, 1000); assert.ok(a);
  assert.equal(other.claim('job', 'b', 100, 1050), null);
  const b = other.claim('job', 'b', 100, 1101); assert.ok(b);
  assert.throws(() => store.commitExtraction(a, 20, [{ content: '新值', source_ids: [s.id] }], 1102), /租约/);
  assert.throws(() => other.commitExtraction(b, 20, [
    { content: '新值', source_ids: [s.id], supersedes_id: old.id, explicit_correction: true },
    { content: '坏来源', source_ids: [999999] }
  ], 1102), /来源/);
  assert.equal(store.read('project-a', 'memory', old.id).status, 'active');
  assert.equal(store.job('job').cursor, 0);
  assert.equal(store.search('project-a', '新值').memories.length, 0);
  other.fail(b, 'model_invalid_json', 1103);
  assert.equal(store.job('job').state, 'failed'); assert.equal(store.job('job').cursor, 0);
  const c = store.claim('job', 'c', 100, 1104);
  store.commitExtraction(c, 20, [{ content: '新值', source_ids: [s.id], supersedes_id: old.id, explicit_correction: true }], 1105);
  assert.equal(store.job('job').cursor, 20); assert.equal(store.job('job').state, 'done');
  assert.equal(store.read('project-a', 'memory', old.id).status, 'superseded');
  assert.equal(store.claim('job', 'd', 100, 1106), null);
  } finally { other.close(); }
});

test('归档 online backup、清单校验、原状态、未知来源与重复导入', async t => {
  const { dir, store } = fixture(t); const { createArchive, verifyArchive, importArchive } = require('./archive.cjs');
  const src = path.join(dir, 'old.db'); const old = new DatabaseSync(src);
  old.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE memories(id INTEGER PRIMARY KEY,project_path TEXT,category TEXT,content TEXT,status TEXT,scope TEXT,created_at INTEGER);
    CREATE TABLE notes(id INTEGER PRIMARY KEY,project_path TEXT,content TEXT,status TEXT,surface_condition TEXT);
    CREATE TABLE compartments(id INTEGER PRIMARY KEY,session_id TEXT,harness TEXT,content TEXT,title TEXT,created_at INTEGER);
    CREATE TABLE session_projects(session_id TEXT,harness TEXT,project_path TEXT);`);
  old.prepare('INSERT INTO memories VALUES(1,?,?,?,?,?,1)').run('project-a', 'RULE', '归档前记忆', 'archived', 'project');
  old.prepare('INSERT INTO notes VALUES(1,?,?,?,?)').run('project-a', '等待上线', 'dismissed', '测试通过后');
  old.prepare('INSERT INTO compartments VALUES(1,?,?,?,?,1)').run('missing-session', 'other', '未知项目摘要', '历史');
  const sessions = path.join(dir, 'sessions'); fs.mkdirSync(sessions);
  const raw = [ { type: 'session', id: 'pi-s', cwd: dir },
    { type: 'message', id: 'stable-user', parentId: null, message: { role: 'user', content: [{ type: 'text', text: '保留分支原文' }] } },
    { type: 'message', id: 'branch-a', parentId: 'stable-user', message: { role: 'assistant', content: '分支一' } },
    { type: 'message', id: 'branch-b', parentId: 'stable-user', message: { role: 'assistant', content: '分支二' } } ];
  fs.writeFileSync(path.join(sessions, 'one.jsonl'), raw.map(x => JSON.stringify(x)).join('\n') + '\n');
  old.prepare('INSERT INTO session_projects VALUES(?,?,?)').run('pi-s', 'pi', 'project-a');
  const archive = await createArchive({ database: src, sessions, destination: path.join(dir, 'archive'), sourceVersion: 'fixture-v1' });
  assert.equal(old.prepare('SELECT count(*) n FROM memories').get().n, 1); old.close();
  assert.equal((await verifyArchive(archive.directory)).ok, true);
  const report = await importArchive(store, archive.directory);
  assert.ok(report.issues.some(x => x.code === 'unmapped_project'));
  assert.equal(store.search('project-a', '归档前记忆', { include_inactive: true }).memories[0].status, 'archived');
  assert.equal(store.search('project-a', '等待上线').memories.length, 0);
  const found = store.search('project-a', '保留分支原文').sources[0];
  assert.ok(found.archive_path.startsWith(archive.directory));
  assert.equal(store.search('project-a', '分支二').sources[0].metadata.parentId, 'stable-user');
  const count = store.db.prepare('SELECT count(*) n FROM sources').get().n;
  await importArchive(store, archive.directory);
  assert.equal(store.db.prepare('SELECT count(*) n FROM sources').get().n, count);
  fs.appendFileSync(path.join(archive.directory, 'sessions', 'one.jsonl'), 'tamper');
  assert.equal((await verifyArchive(archive.directory)).ok, false);
});

test('增量完整行、相同文本不同轮次、重启恢复与模型失败不推进', async t => {
  const { dir, store } = fixture(t); const { scanTranscript, runWorker, hook } = require('./runtime.cjs');
  const transcript = path.join(dir, 'transcript_full.jsonl');
  const line = (i, text) => JSON.stringify({ step_index: i, source: 'user', type: 'message', status: 'complete', content: text }) + '\n';
  const first = line(1, '请记住：使用独立记忆'); const half = line(2, '请记住：使用独立记忆');
  fs.writeFileSync(transcript, first + half.slice(0, -4));
  const payload = { cwd: dir, conversationId: 'agy-s', rootConversationId: 'agy-s', transcriptPath: transcript };
  const project = store.resolveProject(dir); let batch = await scanTranscript(store, payload, project);
  assert.equal(batch.cursor, Buffer.byteLength(first)); assert.equal(batch.sources.length, 1);
  await assert.rejects(runWorker(store, payload, project, { extractor: async () => { throw Error('HTTP 500 credential-secret'); } }), /提炼失败/);
  const job = store.job(batch.job_key); assert.equal(job.cursor, 0); assert.equal(job.last_error, 'extraction_failed');
  const extractor = async sources => [{ content: '使用独立记忆', source_ids: [sources[0].id] }];
  await runWorker(store, payload, project, { extractor }); assert.equal(store.job(batch.job_key).cursor, Buffer.byteLength(first));
  fs.appendFileSync(transcript, half.slice(-4));
  batch = await scanTranscript(store, payload, project); assert.equal(batch.sources.length, 1);
  await runWorker(store, payload, project, { extractor });
  assert.equal(store.search(project, '独立记忆').memories.length, 1);
  const invoke = { ...payload, hookEventName: 'PreInvocation', invocationNum: 1, initialNumSteps: 2 };
  const one = await hook(store, invoke, { spawnWorker: false }); assert.ok(one.context.includes('独立记忆'));
  assert.equal((await hook(store, invoke, { spawnWorker: false })).context, '');
  fs.appendFileSync(transcript, line(3, '请记住：使用独立记忆'));
  assert.ok((await hook(store, { ...invoke, invocationNum: 2 }, { spawnWorker: false })).context.includes('独立记忆'));
});

function client(t, args, env = {}) {
  const child = spawn(process.execPath, [path.join(__dirname, 'runtime.cjs'), ...args], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const close = () => new Promise(resolve => {
    if (child.exitCode !== null || child.killed) return resolve();
    child.once('exit', () => resolve());
    try { child.stdin.end(); } catch {}
    setTimeout(() => { if (child.exitCode === null) child.kill(); }, 300);
  });
  t.after(close); let buffer = ''; const pending = new Map(); let n = 0; let stderr = '';
  child.stderr.on('data', b => stderr += b);
  child.stdout.on('data', b => { buffer += b; let at; while ((at = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, at); buffer = buffer.slice(at + 1); const r = JSON.parse(line); if (pending.has(r.id)) { pending.get(r.id)(r); pending.delete(r.id); } } });
  return { child, close, stderr: () => stderr, request(method, params) { const id = ++n; return new Promise((resolve, reject) => { const timer = setTimeout(() => reject(Error('MCP timeout')), 10000); pending.set(id, r => { clearTimeout(timer); resolve(r); }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }); } };
}

test('真实 stdio MCP initialize/tools list/call、显式项目与来源写入', async t => {
  const { dir } = fixture(t); const c = client(t, ['mcp', '--data', path.join(dir, 'mcp')]);
  try {
    const init = await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.protocolVersion, '2024-11-05');
    const listed = await c.request('tools/list', {}); assert.equal(listed.result.tools.length, 6);
    const missing = await c.request('tools/call', { name: 'memory_search', arguments: { query: '中文' } }); assert.equal(missing.result.isError, true);
    const written = await c.request('tools/call', { name: 'memory_write', arguments: { project: dir, content: 'MCP 中文记录', user_instruction: '用户明确要求记录此条', conversation_id: 'mcp-test' } });
    assert.ok(!written.result.isError, JSON.stringify(written));
    const recalled = await c.request('tools/call', { name: 'memory_search', arguments: { project: dir, query: '中文' } });
    const result = JSON.parse(recalled.result.content[0].text); assert.equal(result.memories.length, 1); assert.ok(result.memories[0].source_ids.length);
    assert.ok(!c.stderr().includes('credential-secret'));
  } finally { await c.close(); }
});

test('模型围栏 JSON、无 tools 请求、超时及结果来源验证', async t => {
  const { extractWithModel } = require('./runtime.cjs');
  let request; const config = { model: { url: 'http://localhost:8080/v1/messages', id: 'glm-5.3-flash', timeoutMs: 20 } };
  const fetcher = async (url, options) => { request = { url, options }; return { ok: true, json: async () => ({ content: [{ type: 'text', text: '```json\n{"memories":[{"content":"结论","source_ids":[1]}]}\n```' }] }) }; };
  const result = await extractWithModel([{ id: 1, text: '来源' }], [], config, fetcher);
  assert.equal(result[0].content, '结论'); assert.equal(request.url, config.model.url);
  assert.equal(JSON.parse(request.options.body).model, 'glm-5.3-flash'); assert.ok(!('tools' in JSON.parse(request.options.body)));
  await assert.rejects(extractWithModel([], [], config, async () => ({ ok: true, json: async () => ({ content: [{ type: 'text', text: 'no JSON' }] }) })), /JSON/);
});

test('setup 插件化安装、清理全局旧硬编码、删源目录后独立运行 MCP 与环境变量优先级', async t => {
  const { dir } = fixture(t);
  const { setupAntigravity, resolveDataDir, resolveConfigPath, resolveGeminiConfigDir } = require('./runtime.cjs');
  const geminiDir = path.join(dir, 'gemini-config');
  fs.mkdirSync(geminiDir, { recursive: true });
  fs.writeFileSync(path.join(geminiDir, 'hooks.json'), JSON.stringify({
    'other-hook': { Stop: [{ type: 'command', command: 'echo ok' }] },
    'local-memory': { Stop: [{ type: 'command', command: 'node C:\\old\\runtime.cjs hook' }] },
  }));
  fs.writeFileSync(path.join(geminiDir, 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      dbx: { command: 'dbx-mcp.exe' },
      'local-memory': { command: 'node', args: ['C:\\old\\runtime.cjs', 'mcp'] },
    },
  }));

  // Copy source files into a temporary source repo, install plugin, then delete source repo.
  const tempRepo = path.join(dir, 'movable-repo');
  fs.mkdirSync(tempRepo, { recursive: true });
  for (const f of ['plugin.json', 'hooks.json', 'mcp_config.json', 'package.json', 'runtime.cjs', 'memory.cjs', 'archive.cjs']) {
    fs.copyFileSync(path.join(__dirname, f), path.join(tempRepo, f));
  }

  const res = setupAntigravity({ sourceDir: tempRepo, geminiConfigDir: geminiDir });
  assert.equal(res.pluginDir, path.join(geminiDir, 'plugins', 'local-memory'));
  assert.equal(res.cleanedGlobalHooks, true);
  assert.equal(res.cleanedGlobalMcp, true);

  const globalHooks = JSON.parse(fs.readFileSync(path.join(geminiDir, 'hooks.json'), 'utf8'));
  assert.deepEqual(globalHooks, { 'other-hook': { Stop: [{ type: 'command', command: 'echo ok' }] } });
  const globalMcp = JSON.parse(fs.readFileSync(path.join(geminiDir, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(globalMcp, { mcpServers: { dbx: { command: 'dbx-mcp.exe' } } });

  // Remove the source repo completely — installed plugin must keep working with zero hardcoded paths.
  fs.rmSync(tempRepo, { recursive: true, force: true });
  const pluginHooksText = fs.readFileSync(path.join(res.pluginDir, 'hooks.json'), 'utf8');
  const pluginMcp = JSON.parse(fs.readFileSync(path.join(res.pluginDir, 'mcp_config.json'), 'utf8'));
  assert.ok(!pluginHooksText.includes('movable-repo'));
  assert.ok(!JSON.stringify(pluginMcp).includes('movable-repo'));

  // Spawn installed plugin MCP from unrelated cwd using PLUGIN_ROOT (matching agy runtime contract).
  const mcpSpec = pluginMcp.mcpServers.memory;
  const child = spawn(mcpSpec.command, mcpSpec.args, {
    cwd: os.tmpdir(),
    env: { ...process.env, PLUGIN_ROOT: res.pluginDir, AGY_MEMORY_DATA_DIR: path.join(dir, 'plugin-data') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closeChild = () => new Promise(resolve => {
    if (child.exitCode !== null || child.killed) return resolve();
    child.once('exit', () => resolve());
    try { child.stdin.end(); } catch {}
    setTimeout(() => { if (child.exitCode === null) child.kill(); }, 300);
  });
  t.after(closeChild);
  try {
    let buf = '';
    const waitLine = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Plugin MCP timeout')), 10000);
      const onData = b => {
        buf += b;
        const at = buf.indexOf('\n');
        if (at >= 0) {
          clearTimeout(timer);
          child.stdout.off('data', onData);
          const line = buf.slice(0, at);
          buf = buf.slice(at + 1);
          resolve(JSON.parse(line));
        }
      };
      child.stdout.on('data', onData);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`);
    const init = await waitLine();
    assert.equal(init.result.protocolVersion, '2024-11-05');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    const listed = await waitLine();
    assert.equal(listed.result.tools.length, 6);
  } finally {
    await closeChild();
  }

  // Explicit --data override (with spaces) and broken JSON safety check.
  const customData = path.join(dir, 'my data');
  const resCustom = setupAntigravity({ sourceDir: __dirname, geminiConfigDir: geminiDir, dataDir: customData });
  const customHooks = JSON.parse(fs.readFileSync(path.join(resCustom.pluginDir, 'hooks.json'), 'utf8'));
  assert.equal(customHooks['local-memory'].SessionStart[0].command, `node ./runtime.cjs hook --data "${customData}"`);
  const customMcp = JSON.parse(fs.readFileSync(path.join(resCustom.pluginDir, 'mcp_config.json'), 'utf8'));
  assert.equal(customMcp.mcpServers.memory.env.AGY_MEMORY_DATA_DIR, path.resolve(customData));

  const badDir = path.join(dir, 'bad-config');
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, 'hooks.json'), '{broken json');
  assert.throws(() => setupAntigravity({ sourceDir: __dirname, geminiConfigDir: badDir }), /JSON/);
  assert.equal(fs.readFileSync(path.join(badDir, 'hooks.json'), 'utf8'), '{broken json');

  const fakeEnv = {
    AGY_MEMORY_DATA_DIR: path.join(dir, 'env-data'),
    AGY_MEMORY_CONFIG: path.join(dir, 'env-config.json'),
    AGY_GEMINI_CONFIG_DIR: path.join(dir, 'env-gemini'),
  };
  assert.equal(resolveDataDir(null, fakeEnv), path.resolve(fakeEnv.AGY_MEMORY_DATA_DIR));
  assert.equal(resolveDataDir(customData, fakeEnv), path.resolve(customData));
  assert.equal(resolveConfigPath(null, fakeEnv), path.resolve(fakeEnv.AGY_MEMORY_CONFIG));
  assert.equal(resolveGeminiConfigDir(null, fakeEnv), path.resolve(fakeEnv.AGY_GEMINI_CONFIG_DIR));
});
