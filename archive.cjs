'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync, backup } = require('node:sqlite');
const { normalizePathKey } = require('./memory.cjs');

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return { sha256: hash.digest('hex'), size: buf.length };
}

function copyTree(srcDir, destDir, relPrefix, outList) {
  if (!srcDir || !fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      copyTree(srcPath, destPath, relPath, outList);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      const { sha256, size } = sha256File(destPath);
      outList.push({ path: relPath, size, sha256 });
    }
  }
}

function listTables(db) {
  return new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name),
  );
}

function tableColumns(db, table) {
  return new Set(
    db.prepare(`PRAGMA table_info("${table}")`).all().map(r => r.name),
  );
}

function collectTableCounts(db) {
  const counts = {};
  for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()) {
    if (row.name.startsWith('sqlite_') || row.name.includes('_fts')) continue;
    try {
      counts[row.name] = db.prepare(`SELECT count(*) AS n FROM "${row.name}"`).get().n;
    } catch {
      counts[row.name] = -1;
    }
  }
  return counts;
}

/**
 * Create a consistent, read-only archive of Magic Context SQLite (via SQLite
 * online backup so WAL is captured cleanly without mutating the source),
 * Pi session JSONLs, and project-identities metadata.
 */
async function createArchive({
  database,
  sessions = null,
  projectIdentities = null,
  destination,
  sourceVersion = 'unknown',
  batchId = null,
}) {
  if (!database || !fs.existsSync(database)) {
    throw new Error(`源数据库不存在: ${database}`);
  }
  if (!destination) {
    throw new Error('必须指定归档目标目录 destination');
  }

  fs.mkdirSync(destination, { recursive: true });
  const files = [];

  // 1. Consistent SQLite online backup (read-only on source, never mutates source)
  const dbSnapshotPath = path.join(destination, 'context.db');
  const srcDb = new DatabaseSync(database, { readOnly: true });
  try {
    await backup(srcDb, dbSnapshotPath);
  } finally {
    srcDb.close();
  }

  const snapDb = new DatabaseSync(dbSnapshotPath, { readOnly: true });
  let integrity = 'unknown';
  let tableCounts = {};
  try {
    integrity = snapDb.prepare('PRAGMA integrity_check').get().integrity_check;
    tableCounts = collectTableCounts(snapDb);
  } finally {
    snapDb.close();
  }
  if (integrity !== 'ok') {
    throw new Error(`归档数据库完整性校验失败: ${integrity}`);
  }

  const dbDigest = sha256File(dbSnapshotPath);
  files.push({ path: 'context.db', size: dbDigest.size, sha256: dbDigest.sha256 });

  // 2. Copy Pi raw session files (if provided)
  if (sessions && fs.existsSync(sessions)) {
    copyTree(sessions, path.join(destination, 'sessions'), 'sessions', files);
  }

  // 3. Copy Magic Context project-identities mappings (if provided)
  if (projectIdentities && fs.existsSync(projectIdentities)) {
    copyTree(
      projectIdentities,
      path.join(destination, 'project-identities'),
      'project-identities',
      files,
    );
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  const manifest = {
    schema_version: 1,
    batch_id: batchId || `batch-${Date.now()}`,
    captured_at: new Date().toISOString(),
    source_version: sourceVersion,
    integrity_check: integrity,
    table_counts: tableCounts,
    files,
  };

  const manifestPath = path.join(destination, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return { directory: destination, manifestPath, manifest };
}

/**
 * Verify archive integrity: manifest file existence, size, SHA-256, and SQLite
 * PRAGMA integrity_check.
 */
async function verifyArchive(archiveDir) {
  const errors = [];
  const manifestPath = path.join(archiveDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, checkedFiles: 0, errors: ['manifest.json 不存在'] };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return { ok: false, checkedFiles: 0, errors: [`manifest.json 解析失败: ${err.message}`] };
  }

  let checkedFiles = 0;
  for (const entry of manifest.files || []) {
    const fullPath = path.join(archiveDir, ...entry.path.split('/'));
    if (!fs.existsSync(fullPath)) {
      errors.push(`缺失归档文件: ${entry.path}`);
      continue;
    }
    const actual = sha256File(fullPath);
    checkedFiles++;
    if (actual.size !== entry.size || actual.sha256 !== entry.sha256) {
      errors.push(`文件校验失败: ${entry.path}`);
    }
  }

  const dbPath = path.join(archiveDir, 'context.db');
  if (fs.existsSync(dbPath)) {
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const res = db.prepare('PRAGMA integrity_check').get();
        if (res.integrity_check !== 'ok') {
          errors.push(`SQLite integrity_check 失败: ${res.integrity_check}`);
        }
      } finally {
        db.close();
      }
    } catch (err) {
      errors.push(`SQLite 无法打开: ${err.message}`);
    }
  } else {
    errors.push('缺失 context.db 快照');
  }

  return { ok: errors.length === 0, checkedFiles, errors };
}

function loadIdentityMap(archiveDir) {
  const map = new Map();
  const dir = path.join(archiveDir, 'project-identities');
  if (!fs.existsSync(dir)) return map;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (data && typeof data.directory === 'string' && typeof data.identity === 'string') {
        map.set(normalizePathKey(data.directory), data.identity);
      }
    } catch {
      // Ignore malformed identity files; surfaced only if session unmapped.
    }
  }
  return map;
}

function mapLegacyStatus(rawStatus) {
  const s = String(rawStatus || 'active').trim().toLowerCase();
  if (s === 'active') return 'active';
  if (s === 'superseded') return 'superseded';
  return 'archived';
}

function extractMessageText(content) {
  if (typeof content === 'string') return { text: content, attachments: [] };
  if (!Array.isArray(content)) return { text: '', attachments: [] };
  const parts = [];
  const attachments = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'image' || block.type === 'file') {
      attachments.push({ type: block.type, ref: block.path || block.url || block.source || null });
    }
  }
  return { text: parts.join('\n'), attachments };
}

function walkJsonlFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsonlFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Idempotently import an archive into MemoryStore.
 * Preserves original statuses, notes metadata, compartments, and raw Pi session
 * records; unmapped or unparseable records are kept and reported in `issues`.
 */
async function importArchive(store, archiveDir) {
  const verify = await verifyArchive(archiveDir);
  if (!verify.ok) {
    throw new Error(`归档校验未通过，拒绝导入: ${verify.errors.join('; ')}`);
  }

  const issues = [];
  const counts = {
    memories: 0,
    user_memories: 0,
    notes: 0,
    compartments: 0,
    session_messages: 0,
    skipped_tool_results: 0,
  };
  const identityMap = loadIdentityMap(archiveDir);
  const dbPath = path.join(archiveDir, 'context.db');
  const snapDb = new DatabaseSync(dbPath, { readOnly: true });

  const sessionProjectMap = new Map();

  try {
    const tables = listTables(snapDb);

    // Build session -> project map from session_projects
    if (tables.has('session_projects')) {
      const cols = tableColumns(snapDb, 'session_projects');
      const hasHarness = cols.has('harness');
      const rows = snapDb.prepare(
        `SELECT session_id, project_path${hasHarness ? ', harness' : ''} FROM session_projects`,
      ).all();
      for (const r of rows) {
        if (r.session_id && r.project_path) {
          sessionProjectMap.set(String(r.session_id), {
            project_id: String(r.project_path),
            harness: hasHarness && r.harness ? String(r.harness) : 'pi',
          });
        }
      }
    }

    // 1. Import memories (preserving all statuses: active, archived, superseded)
    if (tables.has('memories')) {
      const cols = tableColumns(snapDb, 'memories');
      const rows = snapDb.prepare('SELECT * FROM memories ORDER BY id ASC').all();
      store._inTransaction(() => {
        for (const row of rows) {
          const text = String(row.content || '').trim();
          if (!text) continue;
          const rawProject = row.project_path ? String(row.project_path) : '';
          const scope = cols.has('scope') && row.scope ? String(row.scope) : 'project';
          const projectId = scope === 'user' || scope === 'global'
            ? 'global'
            : (rawProject || 'unmapped');
          if (projectId === 'unmapped') {
            issues.push({ code: 'unmapped_project', table: 'memories', row_id: row.id });
          }

          const src = store.addSource({
            project_id: projectId,
            harness: 'magic-context-archive',
            conversation_id: String(row.source_session_id || 'archive'),
            record_key: `mc:memory:${row.id}`,
            kind: 'archived_memory',
            text,
            archive_path: dbPath,
            metadata: {
              orig_table: 'memories',
              orig_id: row.id,
              orig_status: row.status || 'active',
              orig_scope: scope,
              orig_category: row.category || 'GENERAL',
            },
            created_at: Number(row.created_at) || Date.now(),
          });

          store.writeMemory({
            project: projectId,
            kind: 'fact',
            category: row.category || 'GENERAL',
            content: text,
            status: mapLegacyStatus(row.status),
            source_ids: [src.id],
            origin_key: `archive:memory:${row.id}`,
            metadata: {
              orig_id: row.id,
              orig_status: row.status || 'active',
              orig_scope: scope,
              superseded_by_orig_id: row.superseded_by_memory_id ?? null,
            },
            writer: 'archive-import',
            created_at: Number(row.created_at) || Date.now(),
            now: Number(row.updated_at || row.created_at) || Date.now(),
          });
          counts.memories++;
        }
      });
    }

    // 2. Import user_memories (global)
    if (tables.has('user_memories')) {
      const rows = snapDb.prepare('SELECT * FROM user_memories ORDER BY id ASC').all();
      store._inTransaction(() => {
        for (const row of rows) {
          const text = String(row.content || '').trim();
          if (!text) continue;
          const src = store.addSource({
            project_id: 'global',
            harness: 'magic-context-archive',
            conversation_id: 'user-memories',
            record_key: `mc:user_memory:${row.id}`,
            kind: 'archived_user_memory',
            text,
            archive_path: dbPath,
            metadata: { orig_table: 'user_memories', orig_id: row.id, orig_status: row.status || 'active' },
            created_at: Number(row.created_at) || Date.now(),
          });
          store.writeMemory({
            project: 'global',
            kind: 'fact',
            category: 'USER_PROFILE',
            content: text,
            status: mapLegacyStatus(row.status),
            source_ids: [src.id],
            origin_key: `archive:user_memory:${row.id}`,
            metadata: { orig_id: row.id, orig_status: row.status || 'active' },
            writer: 'archive-import',
            created_at: Number(row.created_at) || Date.now(),
            now: Number(row.updated_at || row.created_at) || Date.now(),
          });
          counts.user_memories++;
        }
      });
    }

    // 3. Import notes (preserve surface_condition & original status; non-active stays archived)
    if (tables.has('notes')) {
      const rows = snapDb.prepare('SELECT * FROM notes ORDER BY id ASC').all();
      store._inTransaction(() => {
        for (const row of rows) {
          const text = String(row.content || '').trim();
          if (!text) continue;
          const mappedFromSession = row.session_id ? sessionProjectMap.get(String(row.session_id)) : null;
          const projectId = row.project_path
            ? String(row.project_path)
            : (mappedFromSession ? mappedFromSession.project_id : 'unmapped');
          if (projectId === 'unmapped') {
            issues.push({ code: 'unmapped_project', table: 'notes', row_id: row.id, session_id: row.session_id || null });
          }

          const src = store.addSource({
            project_id: projectId,
            harness: String(row.harness || 'magic-context-archive'),
            conversation_id: String(row.session_id || 'notes'),
            record_key: `mc:note:${row.id}`,
            kind: 'archived_note',
            text,
            archive_path: dbPath,
            metadata: {
              orig_table: 'notes',
              orig_id: row.id,
              orig_status: row.status || 'active',
              surface_condition: row.surface_condition || null,
            },
            created_at: Number(row.created_at) || Date.now(),
          });

          store.writeMemory({
            project: projectId,
            kind: 'note',
            category: 'NOTE',
            content: text,
            status: mapLegacyStatus(row.status),
            source_ids: [src.id],
            origin_key: `archive:note:${row.id}`,
            metadata: {
              orig_id: row.id,
              orig_status: row.status || 'active',
              surface_condition: row.surface_condition || null,
              timer_migrated: false,
            },
            writer: 'archive-import',
            created_at: Number(row.created_at) || Date.now(),
            now: Number(row.updated_at || row.created_at) || Date.now(),
          });
          counts.notes++;
        }
      });
    }

    // 4. Import compartments (historical summaries) into sources
    if (tables.has('compartments')) {
      const rows = snapDb.prepare('SELECT * FROM compartments ORDER BY id ASC').all();
      store._inTransaction(() => {
        for (const row of rows) {
          const text = [row.title, row.content].filter(Boolean).join('\n').trim();
          if (!text) continue;
          const mapped = row.session_id ? sessionProjectMap.get(String(row.session_id)) : null;
          const projectId = mapped ? mapped.project_id : 'unmapped';
          if (!mapped) {
            issues.push({
              code: 'unmapped_project',
              table: 'compartments',
              row_id: row.id,
              session_id: row.session_id || null,
              harness: row.harness || 'unknown',
            });
          }
          store.addSource({
            project_id: projectId,
            harness: String(row.harness || 'unknown'),
            conversation_id: String(row.session_id || 'unknown'),
            record_key: `mc:compartment:${row.id}`,
            kind: 'compartment',
            text,
            archive_path: dbPath,
            metadata: {
              orig_table: 'compartments',
              orig_id: row.id,
              title: row.title || null,
              sequence: row.sequence ?? null,
            },
            created_at: Number(row.created_at) || Date.now(),
          });
          counts.compartments++;
        }
      });
    }
  } finally {
    snapDb.close();
  }

  // 5. Import raw archived session JSONLs (referencing archive paths, never Pi paths)
  const sessionsDir = path.join(archiveDir, 'sessions');
  for (const jsonlPath of walkJsonlFiles(sessionsDir)) {
    const raw = fs.readFileSync(jsonlPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    let sessionId = path.basename(jsonlPath, '.jsonl');
    let sessionCwd = null;
    let projectId = null;
    let harness = 'pi';

    // First pass for session header
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && obj.type === 'session') {
          if (obj.id) sessionId = String(obj.id);
          if (obj.cwd) sessionCwd = String(obj.cwd);
          break;
        }
      } catch {
        // Handled in main loop
      }
    }

    const mapped = sessionProjectMap.get(sessionId);
    if (mapped) {
      projectId = mapped.project_id;
      harness = mapped.harness || 'pi';
    } else if (sessionCwd) {
      const normCwd = normalizePathKey(sessionCwd);
      projectId = identityMap.get(normCwd) || store.resolveProject(sessionCwd, identityMap);
    } else {
      projectId = 'unmapped';
      issues.push({ code: 'unmapped_project', table: 'sessions', file: path.relative(archiveDir, jsonlPath), session_id: sessionId });
    }

    let offset = 0;
    store._inTransaction(() => {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lineLen = Buffer.byteLength(line, 'utf8') + 1;
        const start = offset;
        offset += lineLen;
        if (!line.trim()) continue;

        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          issues.push({ code: 'unparseable_line', file: path.relative(archiveDir, jsonlPath), line: i + 1 });
          continue;
        }

        if (!obj || obj.type !== 'message' || !obj.message) continue;
        const role = String(obj.message.role || '').toLowerCase();
        // Raw tool outputs (hundreds of MB of file/log dumps) stay verbatim in the
        // archived JSONLs and are excluded from the SQLite FTS5 trigram index.
        if (role !== 'user' && role !== 'assistant') {
          if (role === 'toolresult') counts.skipped_tool_results++;
          continue;
        }
        const { text, attachments } = extractMessageText(obj.message.content);
        if (!text.trim() && attachments.length === 0) continue;

        for (const att of attachments) {
          if (att.ref && !fs.existsSync(att.ref)) {
            issues.push({ code: 'missing_attachment', file: path.relative(archiveDir, jsonlPath), line: i + 1, ref: att.ref });
          }
        }

        const recordKey = obj.id ? `msg:${obj.id}` : `line:${i + 1}`;
        store.addSource({
          project_id: projectId,
          harness,
          conversation_id: sessionId,
          record_key: recordKey,
          kind: String(obj.message.role || 'message'),
          text: text || `[attachment:${attachments.length}]`,
          archive_path: jsonlPath,
          range_start: start,
          range_end: offset,
          metadata: {
            id: obj.id || null,
            parentId: obj.parentId ?? null,
            role: obj.message.role || null,
            line: i + 1,
            attachments,
          },
          created_at: obj.timestamp ? Date.parse(obj.timestamp) || Date.now() : Date.now(),
        });
        counts.session_messages++;
      }
    });
  }

  return { imported: counts, issues };
}

module.exports = {
  createArchive,
  verifyArchive,
  importArchive,
};
