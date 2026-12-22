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

test('Stop 仅入队 pending，由常驻 MCP/drainPendingJobs 异步消费且并发新增不漏', async t => {
  const { dir, store } = fixture(t);
  const { hook, drainPendingJobs } = require('./runtime.cjs');
  const http = require('node:http');
  const transcript = path.join(dir, 'transcript_full.jsonl');
  const mkLine = (i, text) => JSON.stringify({ step_index: i, source: 'user', type: 'message', status: 'complete', content: text }) + '\n';

  // 1. Stop hook enqueues pending job without spawning any child process.
  fs.writeFileSync(transcript, mkLine(1, '规则一：后台提炼改由 MCP 常驻消费'));
  const project = store.resolveProject(dir);
  const stopRes = await hook(store, {
    hookEventName: 'Stop',
    cwd: dir,
    conversationId: 'conv-bg',
    transcriptPath: transcript,
  });
  assert.deepEqual(stopRes.output, {});
  const jobKey = `extract:${project}:conv-bg`;
  assert.equal(store.job(jobKey).state, 'pending');
  assert.equal(store.job(jobKey).cursor, 0);

  // 2. While first extraction runs, simulate a concurrent Stop appending line 2.
  const drained = await drainPendingJobs(store, {
    extractor: async sources => {
      fs.appendFileSync(transcript, mkLine(2, '规则二：并发新行应自动续跑'));
      await hook(store, { hookEventName: 'Stop', cwd: dir, conversationId: 'conv-bg', transcriptPath: transcript });
      return [{ category: 'PROJECT_RULES', content: '后台提炼改由 MCP 常驻消费', source_ids: [sources[0].id] }];
    },
  });
  assert.equal(drained.length, 1);
  assert.equal(drained[0].status, 'ok');
  // Because line 2 arrived during extraction, job is automatically re-marked pending.
  assert.equal(store.job(jobKey).state, 'pending');

  // 3. Second drain picks up line 2 and finishes cleanly.
  const drained2 = await drainPendingJobs(store, {
    extractor: async sources => [{ category: 'PROJECT_RULES', content: '并发新行应自动续跑', source_ids: [sources[0].id] }],
  });
  assert.equal(drained2[0].status, 'ok');
  assert.equal(store.job(jobKey).state, 'done');
  assert.equal(store.search(project, '常驻消费').memories.length, 1);
  assert.equal(store.search(project, '自动续跑').memories.length, 1);

  // 4. End-to-end: real serveMcp process polls and extracts a pending job via HTTP model endpoint.
  const mcpDataDir = path.join(dir, 'mcp-bg-data');
  const mcpStore = new MemoryStore(path.join(mcpDataDir, 'memory.db'));
  const mcpTranscript = path.join(dir, 'mcp_transcript.jsonl');
  fs.writeFileSync(mcpTranscript, mkLine(1, '端到端验证：MCP 常驻轮询提炼'));
  await hook(mcpStore, { hookEventName: 'Stop', cwd: dir, conversationId: 'conv-e2e', transcriptPath: mcpTranscript });
  mcpStore.close();

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      const match = String(parsed.messages?.[0]?.content || '').match(/\[source_id=(\d+)\]/);
      const sid = match ? Number(match[1]) : 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        content: [{ type: 'text', text: JSON.stringify({ memories: [{ category: 'GENERAL', content: 'MCP 常驻轮询提炼成功', source_ids: [sid] }] }) }],
      }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const port = server.address().port;
  const cfgPath = path.join(dir, 'mock-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ model: { url: `http://127.0.0.1:${port}/v1/messages`, id: 'mock-model', timeoutMs: 5000 } }));

  const c = client(t, ['mcp', '--data', mcpDataDir], { AGY_MEMORY_CONFIG: cfgPath });
  try {
    await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    let found = [];
    for (let i = 0; i < 20; i++) {
      const r = await c.request('tools/call', { name: 'memory_search', arguments: { project: dir, query: '轮询提炼' } });
      found = JSON.parse(r.result.content[0].text).memories;
      if (found.length > 0) break;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.equal(found.length, 1);
    assert.equal(found[0].content, 'MCP 常驻轮询提炼成功');
  } finally {
    await c.close();
  }
});

test('提炼错误码安全分类与面板内联告警（仅用户可见且防刷屏去重）', async t => {
  const { dir, store } = fixture(t);
  const { hook, runWorker, extractWithModel } = require('./runtime.cjs');
  const transcript = path.join(dir, 'err_transcript.jsonl');
  fs.writeFileSync(transcript, JSON.stringify({ step_index: 1, source: 'user', type: 'message', content: '测试失败告警' }) + '\n');
  const project = store.resolveProject(dir);
  const payload = { cwd: dir, conversationId: 'conv-err', transcriptPath: transcript };

  // HTTP 404 produces whitelisted http_404 without leaking response body.
  await assert.rejects(
    runWorker(store, payload, project, {
      extractor: (sources, existing) => extractWithModel(
        sources,
        existing,
        { model: { url: 'http://127.0.0.1:9999/v1', id: 'bad-model', timeoutMs: 1000 } },
        async () => ({ ok: false, status: 404 }),
      ),
    }),
    /http_404/,
  );
  const jobKey = `extract:${project}:conv-err`;
  assert.equal(store.job(jobKey).last_error, 'http_404');

  // First PreInvocation surfaces inline user_markdown (model-invisible systemMessage === '')
  const invoke1 = await hook(store, { ...payload, hookEventName: 'PreInvocation' });
  const noticeStep = invoke1.output.injectSteps.find(s => s.systemMessage?.metadata?.user_markdown);
  assert.ok(noticeStep, '应注入面板可见告警');
  assert.equal(noticeStep.systemMessage.systemMessage, '');
  assert.match(noticeStep.systemMessage.metadata.user_markdown, /HTTP_404/);

  // Second PreInvocation for the same failure timestamp does not spam again.
  const invoke2 = await hook(store, { ...payload, hookEventName: 'PreInvocation' });
  const noticeStep2 = (invoke2.output.injectSteps || []).find(s => s.systemMessage?.metadata?.user_markdown);
  assert.equal(noticeStep2, undefined);

  // New failure with a later timestamp surfaces again on SessionStart.
  await new Promise(resolve => setTimeout(resolve, 15));
  await assert.rejects(
    runWorker(store, payload, project, {
      extractor: (sources, existing) => extractWithModel(
        sources,
        existing,
        { model: { url: 'http://127.0.0.1:9999/v1/messages', id: 'bad-model', timeoutMs: 1000 } },
        async () => { throw new TypeError('fetch failed'); },
      ),
    }),
    /network_error/,
  );
  const start = await hook(store, { ...payload, hookEventName: 'SessionStart' });
  const noticeStep3 = start.output.injectSteps.find(s => s.systemMessage?.metadata?.user_markdown);
  assert.ok(noticeStep3);
  assert.match(noticeStep3.systemMessage.metadata.user_markdown, /无法连接模型服务/);
});

test('标签剥离、分词相关性召回、简单确认与无关提问零盲塞及 telemetry 统计', async t => {
  const { dir, store } = fixture(t);
  const { hook } = require('./runtime.cjs');
  const project = store.resolveProject(dir);
  const s = source(store, project, '规则沉淀原文', 'seed-1');
  store.writeMemory({
    project,
    category: 'PROJECT_RULES',
    content: 'ReferralIdentityWebService 查库后必须单点解包可空字段，遵守防重复校验规范',
    source_ids: [s.id],
  });
  store.writeMemory({
    project,
    category: 'CONFIG_VALUES',
    content: 'herdr-code-review 独立窗格跨模型评审配置与 BLOCKING 判定规则',
    source_ids: [s.id],
  });

  const transcript = path.join(dir, 'recall_transcript.jsonl');
  const mkAgyUser = (step, reqText) => JSON.stringify({
    step_index: step,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    status: 'DONE',
    content: `<USER_REQUEST>\n${reqText}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-11T12:00:00+08:00.\n</ADDITIONAL_METADATA>`,
  }) + '\n';

  // 1. Natural language prompt with <USER_REQUEST> wrapper + file path recalls only matching memory
  fs.writeFileSync(transcript, mkAgyUser(10, 'com/xizhao/member/ReferralIdentityWebService.java:120 这里为什么多了这么多判空，之前记得有防重复校验的规范'));
  const r1 = await hook(store, { cwd: dir, conversationId: 'conv-recall', transcriptPath: transcript, hookEventName: 'PreInvocation' });
  assert.ok(r1.context.includes('ReferralIdentityWebService'), '应命中相关记忆');
  assert.ok(!r1.context.includes('herdr-code-review'), '不应混入无关最新记忆');

  // 2. Trivial confirmation ("认可" / "提交本次修改") skips injection completely
  fs.appendFileSync(transcript, mkAgyUser(11, '认可'));
  const r2 = await hook(store, { cwd: dir, conversationId: 'conv-recall', transcriptPath: transcript, hookEventName: 'PreInvocation' });
  assert.equal(r2.context, '');

  // 3. Unrelated vague prompt without matching domain terms skips injection instead of blind fallback
  fs.appendFileSync(transcript, mkAgyUser(12, '排查一下，然后通过这几天的运行，你认为还有优化的地方吗？'));
  const r3 = await hook(store, { cwd: dir, conversationId: 'conv-recall', transcriptPath: transcript, hookEventName: 'PreInvocation' });
  assert.equal(r3.context, '');

  // 4. Status separates extract progress from pre_invoke rows and exposes telemetry
  const st = store.status(project);
  assert.deepEqual(st.progress, {});
  assert.equal(st.telemetry.pre_invoke_runs, 3);
  assert.equal(st.telemetry.recall_hits, 1);
  assert.equal(st.telemetry.recall_skips, 2);
  assert.equal(st.telemetry.recall_items, 1);
});

test('过滤 SYSTEM/GENERIC 工具噪音、分块流式提炼、内嵌三反引号 JSON 解析、毒丸熔断与跨 64KB 尾部读取', async t => {
  const { dir, store } = fixture(t);
  const {
    hook,
    runWorker,
    drainPendingJobs,
    stripJsonFence,
    readLatestCompleteUserRecord,
  } = require('./runtime.cjs');

  // 1. stripJsonFence safely preserves JSON whose string content contains inner ``` code blocks
  const fencedWithInner = '```json\n{"memories":[{"content":"禁止 ```sql CHECK ``` 约束","source_ids":[1]}]}\n```';
  assert.equal(JSON.parse(stripJsonFence(fencedWithInner)).memories[0].content, '禁止 ```sql CHECK ``` 约束');

  // 2. Reverse 64KB tail reader locates user input behind >100KB of tool output
  const transcript = path.join(dir, 'chunked_transcript.jsonl');
  const lines = [
    JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n第一批对话输入\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: '<project-memory>\n不应被自吞的旧记忆\n</project-memory>' }),
    JSON.stringify({ step_index: 3, source: 'MODEL', type: 'GENERIC', content: 'X'.repeat(90000) }),
    JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '第一批助手结论' }),
    JSON.stringify({ step_index: 5, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n第二批对话输入\n</USER_REQUEST>' }),
    JSON.stringify({ step_index: 6, source: 'MODEL', type: 'GENERIC', content: 'Y'.repeat(80000) }),
    JSON.stringify({ step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '第二批助手结论' }),
  ];
  fs.writeFileSync(transcript, lines.join('\n') + '\n');

  const latestUser = readLatestCompleteUserRecord(transcript, 16 * 1024);
  assert.equal(latestUser.step_index, 5);

  const project = store.resolveProject(dir);
  const payload = { cwd: dir, conversationId: 'conv-chunk', transcriptPath: transcript };
  await hook(store, { ...payload, hookEventName: 'Stop' });

  // 3. Chunked worker: maxBatchSources=2 processes 2 dialogue rows per batch and skips SYSTEM_SDK + GENERIC
  const batch1 = await runWorker(store, payload, project, {
    maxBatchSources: 2,
    extractor: async sources => {
      assert.equal(sources.length, 2);
      assert.ok(!sources.some(s => s.text.includes('XXXX') || s.text.includes('不应被自吞')));
      return [{ category: 'GENERAL', content: '第一批提炼结论', source_ids: [sources[0].id] }];
    },
  });
  assert.equal(batch1.processed, 2);
  assert.equal(batch1.has_more, true);

  // Drain automatically picks up remaining second batch and reaches done
  store.db.prepare("UPDATE progress SET state = 'pending' WHERE job_key = ?").run(`extract:${project}:conv-chunk`);
  const drained = await drainPendingJobs(store, {
    extractor: async sources => {
      assert.equal(sources.length, 2);
      return [{ category: 'GENERAL', content: '第二批提炼结论', source_ids: [sources[0].id] }];
    },
  });
  assert.equal(drained[0].status, 'ok');
  assert.equal(store.job(`extract:${project}:conv-chunk`).state, 'done');
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM sources WHERE project_id = ?').get(project).n, 4);

  // 4. Poison chunk circuit breaker: 4th consecutive invalid_json skips poison chunk and unblocks cursor
  const poisonTranscript = path.join(dir, 'poison.jsonl');
  fs.writeFileSync(
    poisonTranscript,
    JSON.stringify({ step_index: 1, source: 'user', type: 'message', content: '坏块' }) + '\n',
  );
  const poisonPayload = { cwd: dir, conversationId: 'conv-poison', transcriptPath: poisonTranscript };
  const badExtractor = async () => {
    const err = new Error('broken json');
    err.safeCode = 'invalid_json';
    throw err;
  };
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(runWorker(store, poisonPayload, project, { extractor: badExtractor, maxPoisonAttempts: 4 }), /invalid_json/);
    assert.equal(store.job(`extract:${project}:conv-poison`).cursor, 0);
  }
  const skipped = await runWorker(store, poisonPayload, project, { extractor: badExtractor, maxPoisonAttempts: 4 });
  assert.equal(skipped.skipped_poison, true);
  assert.ok(skipped.cursor > 0);
  assert.equal(store.status(project).telemetry.extract_poison_skipped, 1);

  // 5. HTTP 429 rate-limit defers job with cooldown lease (keeps pending without alarming failed state)
  const rlTranscript = path.join(dir, 'ratelimit.jsonl');
  fs.writeFileSync(
    rlTranscript,
    JSON.stringify({ step_index: 1, source: 'user', type: 'message', content: '限流退避测试' }) + '\n',
  );
  const rlPayload = { cwd: dir, conversationId: 'conv-429', transcriptPath: rlTranscript };
  const rlRes = await runWorker(store, rlPayload, project, {
    rateLimitBackoffMs: 20000,
    extractor: async () => {
      const err = new Error('too many requests');
      err.safeCode = 'http_429';
      throw err;
    },
  });
  assert.equal(rlRes.deferred_rate_limit, true);
  const rlJob = store.job(`extract:${project}:conv-429`);
  assert.equal(rlJob.state, 'pending');
  assert.ok(rlJob.lease_until > Date.now());
  assert.equal((await drainPendingJobs(store)).length, 0, '退避窗口内不应立即重复抢占');
});

test('Memory Defense 写入侧凭证正则脱敏、占位符免误伤与说话人角色权威标注', async t => {
  const { store } = fixture(t);
  const { redactSecrets, sha256 } = require('./memory.cjs');
  const { extractWithModel } = require('./runtime.cjs');

  const rawSecretText = [
    '排障记录：OpenAI key=sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz123456',
    'GitLab glpat-xYz1234567890AbCdEfGh 与 GitHub ghp_1234567890abcdefghijklmnopqrstuv',
    '连接串 redis://default:RealR3disP@ss!@127.0.0.1:6379/0 与模板 redis://user:${REDIS_PWD}@host',
    'Header Authorization: Bearer secretBearerTokenValue987654321',
    '配置 password="MyHardcodedPassword99" 但占位 password="<your-password>" 保留',
    '类名 ReferralIdentityWebService 与提交 bbc8d94a2b45c5766d73f64afe1f69952519e1e1 正常保留',
  ].join('\n');

  const redacted = redactSecrets(rawSecretText);
  assert.ok(!redacted.includes('AbCdEfGhIjKlMnOpQrStUvWxYz123456'));
  assert.ok(!redacted.includes('glpat-xYz'));
  assert.ok(!redacted.includes('ghp_123456'));
  assert.ok(!redacted.includes('RealR3disP@ss!'));
  assert.ok(!redacted.includes('secretBearerTokenValue987654321'));
  assert.ok(!redacted.includes('MyHardcodedPassword99'));
  assert.ok(redacted.includes('[REDACTED:api_key]'));
  assert.ok(redacted.includes('[REDACTED:gitlab_token]'));
  assert.ok(redacted.includes('[REDACTED:github_token]'));
  assert.ok(redacted.includes('[REDACTED:url_password]'));
  assert.ok(redacted.includes('[REDACTED:bearer_token]'));
  assert.ok(redacted.includes('[REDACTED:secret]'));
  // Placeholders, class names, and git SHAs must never be false-positived
  assert.ok(redacted.includes('${REDIS_PWD}'));
  assert.ok(redacted.includes('<your-password>'));
  assert.ok(redacted.includes('ReferralIdentityWebService'));
  assert.ok(redacted.includes('bbc8d94a2b45c5766d73f64afe1f69952519e1e1'));

  // addSource & writeMemory persist only redacted text
  const sUser = store.addSource({
    project_id: 'project-sec',
    harness: 'antigravity',
    conversation_id: 'conv-sec',
    record_key: 'step:1',
    kind: 'USER_EXPLICIT',
    text: '请用 token glpat-xYz1234567890AbCdEfGh 调接口',
  });
  assert.ok(!sUser.text.includes('glpat-xYz'));
  assert.ok(sUser.text.includes('[REDACTED:gitlab_token]'));

  // Legacy unredacted row in DB upgrades cleanly on re-scan without throwing content-changed error
  const rawLegacy = '旧未脱敏 sk-ant-1234567890abcdefghijklmnop';
  store.db.prepare(
    `INSERT INTO sources (project_id, harness, conversation_id, record_key, part_no, kind, text, content_hash, metadata_json, created_at)
     VALUES (?, 'antigravity', 'conv-sec', 'step:legacy', 0, 'USER_EXPLICIT', ?, ?, '{}', ?)`,
  ).run('project-sec', rawLegacy, sha256(rawLegacy), Date.now());
  const upgraded = store.addSource({
    project_id: 'project-sec',
    harness: 'antigravity',
    conversation_id: 'conv-sec',
    record_key: 'step:legacy',
    kind: 'USER_EXPLICIT',
    text: rawLegacy,
  });
  assert.ok(upgraded.text.includes('[REDACTED:api_key]'));

  const mem = store.writeMemory({
    project: 'project-sec',
    content: '连接地址 password=SuperSecretDbPass2026',
    source_ids: [sUser.id],
  });
  assert.ok(!mem.content.includes('SuperSecretDbPass2026'));
  assert.ok(mem.content.includes('[REDACTED:secret]'));

  // Speaker attribution in extractWithModel prompt
  const sAssistant = store.addSource({
    project_id: 'project-sec',
    harness: 'antigravity',
    conversation_id: 'conv-sec',
    record_key: 'step:2',
    kind: 'MODEL',
    metadata: { source: 'MODEL', type: 'PLANNER_RESPONSE' },
    text: '我猜测已修复完成',
  });
  let capturedBody = null;
  await extractWithModel(
    [sUser, sAssistant],
    [],
    { model: { url: 'http://127.0.0.1:9999/v1/messages', id: 'glm-5.3-flash' } },
    async (_url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return { ok: true, json: async () => ({ content: [{ type: 'text', text: '{"memories":[]}' }] }) };
    },
  );
  const promptText = capturedBody.messages[0].content;
  assert.ok(promptText.includes(`[source_id=${sUser.id}][USER_AUTHORITATIVE]`));
  assert.ok(promptText.includes(`[source_id=${sAssistant.id}][ASSISTANT_CLAIM]`));
  assert.ok(capturedBody.system.includes('USER_AUTHORITATIVE') && capturedBody.system.includes('ASSISTANT_CLAIM'));
});

test('CHECKPOINT 上下文压缩感知：中途自动压缩与压缩后简短指令均触发扩容补召回', async t => {
  const { dir, store } = fixture(t);
  const { hook } = require('./runtime.cjs');
  const project = store.resolveProject(dir);
  const s = source(store, project, '任务种子原文', 'seed-cp');
  store.writeMemory({
    project,
    category: 'ARCHITECTURE',
    content: 'LocalMessageRetryJob 采用主键游标 do-while 分批拉取并设 MAX_ROUNDS=50 兜底',
    source_ids: [s.id],
  });

  const transcript = path.join(dir, 'compact_transcript.jsonl');
  const payload = { cwd: dir, conversationId: 'conv-compact', transcriptPath: transcript, hookEventName: 'PreInvocation' };

  // Turn 1: initial unrelated prompt sets pre_invoke cursor to step 1
  fs.writeFileSync(
    transcript,
    JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n你好\n</USER_REQUEST>' }) + '\n',
  );
  await hook(store, payload);

  // Mid-turn CHECKPOINT at step 50 (no new user message yet!) triggers post-compaction recovery recall
  fs.appendFileSync(
    transcript,
    JSON.stringify({
      step_index: 50,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      content: '# Resuming from a compaction\n\nYou have lost access to the full conversation history, progress summary below:\n\nRefactoring LocalMessageRetryJob cursor pagination and MAX_ROUNDS.',
    }) + '\n',
  );
  const midRecover = await hook(store, payload);
  assert.ok(midRecover.context.includes('post-compaction recovery'));
  assert.ok(midRecover.context.includes('LocalMessageRetryJob'));
  // Subsequent tool call at same step 50 is deduplicated
  assert.equal((await hook(store, payload)).context, '');

  // Between-turn CHECKPOINT at step 60 + trivial user prompt "继续" at step 61 still recalls via checkpoint summary!
  fs.appendFileSync(
    transcript,
    [
      JSON.stringify({
        step_index: 60,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        content: '# Resuming from a compaction\n\nprogress summary below:\n\nVerifying LocalMessageRetryJob MAX_ROUNDS tests.',
      }),
      JSON.stringify({
        step_index: 61,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\n继续\n</USER_REQUEST>',
      }),
    ].join('\n') + '\n',
  );
  const afterCompactContinue = await hook(store, payload);
  assert.ok(afterCompactContinue.context.includes('post-compaction recovery'));
  assert.ok(afterCompactContinue.context.includes('MAX_ROUNDS'));
  assert.equal(store.status(project).telemetry.compaction_recalls, 2);

  // Tool output or assistant reply mentioning literal "<CONTEXT_SUMMARY>" must NEVER false-trigger compaction recall
  fs.appendFileSync(
    transcript,
    [
      JSON.stringify({
        step_index: 62,
        source: 'MODEL',
        type: 'GENERIC',
        content: 'File snippet containing <CONTEXT_SUMMARY> LocalMessageRetryJob </CONTEXT_SUMMARY>',
      }),
      JSON.stringify({
        step_index: 63,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        content: '代码中提到了 <CONTEXT_SUMMARY> 标签处理',
      }),
    ].join('\n') + '\n',
  );
  assert.equal((await hook(store, payload)).context, '');
  assert.equal(store.status(project).telemetry.compaction_recalls, 2);
});

test('历史 failed 作业冷却自动重试、毒丸自愈、硬错误不空转及跨会话全局告警去重', async t => {
  const { dir, store } = fixture(t);
  const { hook, runWorker, drainPendingJobs } = require('./runtime.cjs');
  const project = store.resolveProject(dir);
  const mkLine = (i, text) => JSON.stringify({ step_index: i, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: text }) + '\n';

  // 1. Transient/invalid_json failure on an ended session auto-retries after cooldown and recovers to done
  const recoverTranscript = path.join(dir, 'recover.jsonl');
  fs.writeFileSync(recoverTranscript, mkLine(1, '恢复测试：本地服务偶发返回非法 JSON'));
  const recoverPayload = { cwd: dir, conversationId: 'conv-recover', transcriptPath: recoverTranscript };
  await assert.rejects(
    runWorker(store, recoverPayload, project, {
      extractor: async () => {
        const err = new Error('broken json');
        err.safeCode = 'invalid_json';
        throw err;
      },
    }),
    /invalid_json/,
  );
  const recoverJobKey = `extract:${project}:conv-recover`;
  const failedRow = store.job(recoverJobKey);
  assert.equal(failedRow.state, 'failed');
  assert.equal(failedRow.attempts, 1);

  // Within cooldown window, drainPendingJobs must not hammer the failed job
  const tooEarly = await drainPendingJobs(store, {
    retryFailedAfterMs: 60000,
    now: failedRow.updated_at + 10000,
    extractor: async sources => [{ category: 'GENERAL', content: '不应提前触发', source_ids: [sources[0].id] }],
  });
  assert.equal(tooEarly.length, 0);

  // After cooldown, drainPendingJobs picks up the failed job and finishes it cleanly
  const recovered = await drainPendingJobs(store, {
    retryFailedAfterMs: 60000,
    now: failedRow.updated_at + 61000,
    extractor: async sources => [{ category: 'GENERAL', content: '冷却自动重试后提炼成功', source_ids: [sources[0].id] }],
  });
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].status, 'ok');
  assert.equal(store.job(recoverJobKey).state, 'done');
  assert.equal(store.job(recoverJobKey).last_error, null);
  assert.equal(store.search(project, '冷却自动重试').memories.length, 1);

  // 2. Persistent poison chunk self-heals via drainPendingJobs automatic retries until 4th attempt skips it
  const poisonTranscript = path.join(dir, 'auto_poison.jsonl');
  fs.writeFileSync(poisonTranscript, mkLine(1, '持续坏块测试'));
  const poisonPayload = { cwd: dir, conversationId: 'conv-auto-poison', transcriptPath: poisonTranscript };
  const poisonExtractor = async () => {
    const err = new Error('bad request');
    err.safeCode = 'http_400';
    throw err;
  };
  await assert.rejects(runWorker(store, poisonPayload, project, { extractor: poisonExtractor }), /http_400/);
  const poisonJobKey = `extract:${project}:conv-auto-poison`;
  for (let attempt = 2; attempt <= 4; attempt++) {
    const cur = store.job(poisonJobKey);
    const res = await drainPendingJobs(store, {
      retryFailedAfterMs: 60000,
      now: cur.updated_at + 61000,
      extractor: poisonExtractor,
    });
    assert.equal(res.length, 1);
    if (attempt < 4) {
      assert.equal(res[0].status, 'failed');
      assert.equal(store.job(poisonJobKey).attempts, attempt);
    } else {
      assert.equal(res[0].status, 'ok');
      assert.equal(res[0].result.skipped_poison, true);
      assert.equal(store.job(poisonJobKey).state, 'done');
      assert.equal(store.job(poisonJobKey).last_error, null);
    }
  }

  // 3. Non-retryable error (http_404) is NOT auto-retried by drainPendingJobs, and failure notice deduplicates globally across new sessions/projects
  const hardErrTranscript = path.join(dir, 'hard_err.jsonl');
  fs.writeFileSync(hardErrTranscript, mkLine(1, '配置错误测试'));
  const hardErrPayload = { cwd: dir, conversationId: 'conv-404', transcriptPath: hardErrTranscript };
  await assert.rejects(
    runWorker(store, hardErrPayload, project, {
      extractor: async () => {
        const err = new Error('not found');
        err.safeCode = 'http_404';
        throw err;
      },
    }),
    /http_404/,
  );
  const hardRow = store.job(`extract:${project}:conv-404`);
  const noRetry = await drainPendingJobs(store, {
    retryFailedAfterMs: 60000,
    now: hardRow.updated_at + 120000,
    extractor: async () => { throw new Error('should not be called'); },
  });
  assert.equal(noRetry.length, 0);

  // First session sees the notice once
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-memory-other-'));
  t.after(() => fs.rmSync(otherDir, { recursive: true, force: true }));
  const notice1 = await hook(store, { cwd: dir, conversationId: 'conv-session-a', hookEventName: 'SessionStart' });
  assert.match(notice1.notice, /HTTP_404/);

  // Brand-new session in another project must NOT re-spam the same stale failure
  const notice2 = await hook(store, { cwd: otherDir, conversationId: 'conv-session-b', hookEventName: 'SessionStart' });
  assert.equal(notice2.notice, '');
  const notice3 = await hook(store, { cwd: otherDir, conversationId: 'conv-session-c', transcriptPath: hardErrTranscript, hookEventName: 'PreInvocation' });
  assert.equal(notice3.notice, '');

  // A genuinely newer failure timestamp surfaces once again
  await new Promise(resolve => setTimeout(resolve, 15));
  await assert.rejects(
    runWorker(store, hardErrPayload, project, {
      extractor: async () => {
        const err = new Error('unauthorized');
        err.safeCode = 'http_401';
        throw err;
      },
    }),
    /http_401/,
  );
  const notice4 = await hook(store, { cwd: otherDir, conversationId: 'conv-session-d', hookEventName: 'SessionStart' });
  assert.match(notice4.notice, /HTTP_401/);

  // 4. Empty-tail failed job converges cleanly to done instead of spinning
  const emptyTranscript = path.join(dir, 'empty_tail.jsonl');
  fs.writeFileSync(emptyTranscript, '');
  const emptyJobKey = `extract:${project}:conv-empty`;
  store.enqueue({
    job_key: emptyJobKey,
    kind: 'extract',
    project_id: project,
    conversation_id: 'conv-empty',
    input_hash: 'old-hash',
    transcript_path: emptyTranscript,
    now: 1000,
  });
  const emptyLease = store.claim(emptyJobKey, 'test-owner', 60000, 1001);
  store.fail(emptyLease, 'invalid_json', 1002);
  const converged = await drainPendingJobs(store, {
    retryFailedAfterMs: 60000,
    now: 70000,
    extractor: async () => { throw new Error('should not call model on empty tail'); },
  });
  assert.equal(converged.length, 1);
  assert.equal(store.job(emptyJobKey).state, 'done');
});
