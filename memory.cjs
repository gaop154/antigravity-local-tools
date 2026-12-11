'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

function sha256(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function normalizeContent(text) {
  return String(text || '').trim().replace(/\s+/g, ' ');
}

/**
 * Memory Defense: deterministic secret/credential redaction before SQLite persistence
 * or outbound distillation requests. Preserves surrounding diagnostic context while
 * preventing real tokens, private keys, or connection passwords from entering memory.db.
 */
function redactSecrets(raw) {
  let text = String(raw ?? '');
  if (!text) return text;

  // 1. PEM private keys
  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED:private_key]',
  );

  // 2. Well-known vendor token formats
  text = text
    .replace(/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g, '[REDACTED:api_key]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/g, '[REDACTED:github_token]')
    .replace(/\bgl(?:pat|ptt|dt)-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED:gitlab_token]')
    .replace(/\bxox[bpar]-[A-Za-z0-9-]{16,}\b/g, '[REDACTED:slack_token]')
    .replace(/\bA[KS]IA[0-9A-Z]{16}\b/g, '[REDACTED:aws_key]')
    .replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '[REDACTED:google_api_key]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED:jwt]');

  // 3. HTTP Authorization Bearer headers
  text = text.replace(
    /\b(Authorization\s*[:=]\s*['"]?Bearer\s+)(?!\[REDACTED)[A-Za-z0-9._~+/=-]{16,}/gi,
    '$1[REDACTED:bearer_token]',
  );

  // 4. Database / broker connection URI passwords (mysql, postgres, redis, mongodb, amqp)
  text = text.replace(
    /\b((?:mysql|postgres(?:ql)?|redis(?:s)?|mongodb(?:\+srv)?|amqp(?:s)?):\/\/[^:/@\s'"]+:)(?!\[REDACTED|<|\$\{)([^@\s'"]{3,})(@)/gi,
    '$1[REDACTED:url_password]$3',
  );

  // 5. Quoted & unquoted secret/password key-value assignments (skips placeholders like <...>, ${...}, ***)
  text = text.replace(
    /\b((?:x-api-key|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd)\s*[:=]\s*['"])(?!\[REDACTED|<|\$\{|YOUR_|your_|\*{3,})([^'"\s]{8,})(['"])/gi,
    '$1[REDACTED:secret]$3',
  );
  text = text.replace(
    /\b((?:x-api-key|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd)\s*[:=]\s*)(?!['"\[<]|\$\{|YOUR_|your_|\*{3,}|true\b|false\b|null\b)([A-Za-z0-9._~+/=!@#$%^&*-]{8,})/gi,
    '$1[REDACTED:secret]',
  );

  return text;
}

function normalizePathKey(p) {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function quoteFts(query) {
  return '"' + String(query).replace(/"/g, '""') + '"';
}

const ASCII_STOPWORDS = new Set([
  'com', 'org', 'net', 'src', 'main', 'test', 'java', 'cjs', 'mjs', 'js', 'ts', 'tsx', 'jsx',
  'json', 'jsonl', 'yaml', 'yml', 'xml', 'html', 'css', 'md', 'txt', 'sql', 'http', 'https',
  'file', 'true', 'false', 'null', 'void', 'string', 'int', 'long', 'boolean', 'object',
  'users', 'admin', 'admin1', 'idealproject', 'appdata', 'local', 'temp',
]);

const CJK_SPLIT_RE = /(?:为什么|是不是|能不能|看一下|看下|帮我|请问|可以|需要|应该|如果|因为|所以|但是|然后|以及|关于|一个|一下|现在|之前|记得|认为|没有|地方|问题|这么|那么|这里|那里|这个|那个|这些|那些|多少|怎么|什么|哪里|哪个|[的了吗呢吧把在是有和与或及这那个里上下中为对就都也还又很太更最我你他它们])/g;

const GENERIC_CJK_2CHAR = new Set([
  '修改', '优化', '排查', '检查', '处理', '使用', '支持', '新增', '删除', '查看',
  '代码', '文件', '方法', '项目', '功能', '逻辑', '结果', '情况', '部分', '内容',
  '几天', '运行', '时候', '方式', '东西', '已经', '还是', '或者', '直接', '目前',
]);

const TRIVIAL_PROMPT_RE = /^(?:认可|需要|不需要|确认|同意|好的|好|行|可以|继续|是的|不用|取消|算了|没问题|明白|收到|ok|okay|yes|no|y|n|[0-9]{1,2}(?:[和与,，、/\s]+[0-9]{1,2})*|提交(?:本次)?(?:修改|代码)?|归档(?:一下)?)$/i;

function cleanQueryText(raw) {
  let text = String(raw || '');
  const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (reqMatch) {
    text = reqMatch[1];
  } else {
    text = text
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, ' ')
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, ' ')
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
      .replace(/<project-memory>[\s\S]*?<\/project-memory>/gi, ' ');
  }
  return text.trim().replace(/\s+/g, ' ');
}

function isTrivialPrompt(cleanedText) {
  const compact = String(cleanedText || '')
    .trim()
    .replace(/^[`'"“”‘’\s]+|[`'"“”‘’。！!？?，,、；;：:\s]+$/g, '')
    .trim();
  if (!compact) return true;
  return TRIVIAL_PROMPT_RE.test(compact);
}

function extractQueryTerms(raw) {
  const cleaned = cleanQueryText(raw);
  if (!cleaned) return [];

  const codeTerms = [];
  const cjkLongTerms = [];
  const cjkShortTerms = [];
  const seen = new Set();

  const pushUnique = (bucket, term) => {
    const key = term.toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    bucket.push(term);
  };

  // 1. Extract code identifiers, class/method names, hyphenated skill/tool names
  const asciiMatches = cleaned.match(/[A-Za-z][A-Za-z0-9_.-]{2,}/g) || [];
  for (const rawToken of asciiMatches) {
    const token = rawToken.replace(/^[._-]+|[._-]+$/g, '');
    if (token.length < 3) continue;
    const parts = token.split(/[./\\]+/).filter(Boolean);
    for (const part of parts) {
      const cleanPart = part.replace(/:\d+$/, '');
      if (cleanPart.length < 3 || ASCII_STOPWORDS.has(cleanPart.toLowerCase())) continue;
      pushUnique(codeTerms, cleanPart);
      // Split long camelCase identifiers (e.g. ReferralIdentityWebService -> ReferralIdentity)
      if (cleanPart.length >= 12 && /[a-z][A-Z]/.test(cleanPart)) {
        const words = cleanPart.split(/(?<=[a-z])(?=[A-Z])/).filter(Boolean);
        if (words.length >= 2) {
          const prefix2 = words.slice(0, 2).join('');
          if (prefix2.length >= 6) pushUnique(codeTerms, prefix2);
        }
      }
    }
  }

  // 2. Extract meaningful Chinese phrases
  const cjkRuns = cleaned.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    const chunks = run.split(CJK_SPLIT_RE).map(s => s.trim()).filter(s => s.length >= 2);
    for (const chunk of chunks) {
      if (chunk.length >= 3) {
        if (chunk.length <= 10) {
          pushUnique(cjkLongTerms, chunk);
        }
        if (chunk.length > 5) {
          pushUnique(cjkLongTerms, chunk.slice(0, 4));
          pushUnique(cjkLongTerms, chunk.slice(-4));
        }
      } else if (chunk.length === 2 && !GENERIC_CJK_2CHAR.has(chunk)) {
        pushUnique(cjkShortTerms, chunk);
      }
    }
  }

  codeTerms.sort((a, b) => b.length - a.length);
  cjkLongTerms.sort((a, b) => b.length - a.length);
  return [...codeTerms.slice(0, 8), ...cjkLongTerms.slice(0, 8), ...cjkShortTerms.slice(0, 6)];
}

function hydrateSource(row) {
  if (!row) return null;
  return {
    id: row.id,
    project_id: row.project_id,
    harness: row.harness,
    conversation_id: row.conversation_id,
    record_key: row.record_key,
    part_no: row.part_no,
    kind: row.kind,
    text: row.text,
    archive_path: row.archive_path,
    range_start: row.range_start,
    range_end: row.range_end,
    content_hash: row.content_hash,
    metadata: parseJsonSafe(row.metadata_json, {}),
    created_at: row.created_at,
    model_id: row.model_id || null,
  };
}

function hydrateMemory(row) {
  if (!row) return null;
  return {
    id: row.id,
    project_id: row.project_id,
    kind: row.kind,
    category: row.category,
    content: row.content,
    status: row.status,
    source_ids: parseJsonSafe(row.source_ids, []),
    origin_key: row.origin_key,
    content_hash: row.content_hash,
    supersedes_id: row.supersedes_id ?? null,
    metadata: parseJsonSafe(row.metadata_json, {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
    writer: row.writer,
    model_id: row.model_id || null,
  };
}

class MemoryStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this._projectCache = new Map();
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        harness TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        record_key TEXT NOT NULL,
        part_no INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        archive_path TEXT,
        range_start INTEGER,
        range_end INTEGER,
        content_hash TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        embedding BLOB,
        model_id TEXT,
        UNIQUE(project_id, harness, conversation_id, record_key, part_no)
      );

      CREATE INDEX IF NOT EXISTS idx_sources_project ON sources(project_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_sources_conv ON sources(project_id, conversation_id);

      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'fact' CHECK(kind IN ('fact', 'note')),
        category TEXT NOT NULL DEFAULT 'GENERAL',
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived', 'superseded')),
        source_ids TEXT NOT NULL,
        origin_key TEXT NOT NULL UNIQUE,
        content_hash TEXT NOT NULL,
        supersedes_id INTEGER REFERENCES memories(id),
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        writer TEXT NOT NULL DEFAULT 'runtime',
        embedding BLOB,
        model_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_memories_project_status ON memories(project_id, status, updated_at);
      CREATE INDEX IF NOT EXISTS idx_memories_dedupe ON memories(project_id, kind, status, content_hash);

      CREATE TABLE IF NOT EXISTS progress (
        job_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        project_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        cursor INTEGER NOT NULL DEFAULT 0,
        input_hash TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'running', 'done', 'failed')),
        lease_owner TEXT,
        lease_until INTEGER,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_progress_state ON progress(state, updated_at);

      CREATE VIRTUAL TABLE IF NOT EXISTS sources_fts USING fts5(
        text,
        content='sources',
        content_rowid='id',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS sources_ai AFTER INSERT ON sources BEGIN
        INSERT INTO sources_fts(rowid, text) VALUES (new.id, new.text);
      END;

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        content,
        category,
        content='memories',
        content_rowid='id',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content, category) VALUES (new.id, new.content, new.category);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF content, category ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content, category) VALUES ('delete', old.id, old.content, old.category);
        INSERT INTO memories_fts(rowid, content, category) VALUES (new.id, new.content, new.category);
      END;

      CREATE TABLE IF NOT EXISTS stats (
        project_id TEXT NOT NULL,
        metric TEXT NOT NULL,
        value INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, metric)
      );
    `);

    const progressCols = this.db.prepare('PRAGMA table_info(progress)').all();
    if (!progressCols.some(c => c.name === 'transcript_path')) {
      this.db.exec('ALTER TABLE progress ADD COLUMN transcript_path TEXT');
    }
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  _inTransaction(fn) {
    if (this._txDepth > 0) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE');
    this._txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when already rolled back.
      }
      throw err;
    } finally {
      this._txDepth = 0;
    }
  }

  _requireProject(project) {
    if (typeof project !== 'string' || !project.trim()) {
      throw new Error('必须显式提供 project 参数');
    }
    return project.trim();
  }

  /**
   * Resolve a directory or explicit project id into a stable project identity.
   * Worktrees sharing the same git common dir resolve to the same repo root
   * identity; non-git directories resolve to their normalized absolute path.
   */
  resolveProject(input, identityMap = null) {
    const raw = this._requireProject(input);
    if (raw === 'global' || raw.startsWith('git:') || raw.startsWith('dir:')) {
      return raw;
    }
    const looksLikePath = path.isAbsolute(raw) || raw.includes('/') || raw.includes('\\') || raw === '.';
    if (!looksLikePath && !fs.existsSync(raw)) {
      return raw;
    }

    const norm = normalizePathKey(raw);
    if (identityMap && identityMap.has(norm)) {
      return identityMap.get(norm);
    }
    if (this._projectCache.has(norm)) {
      return this._projectCache.get(norm);
    }

    let resolved = `dir:${norm}`;
    if (fs.existsSync(raw)) {
      try {
        const commonDirRaw = execFileSync(
          'git',
          ['-C', raw, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true },
        ).trim();
        if (commonDirRaw) {
          const commonNorm = normalizePathKey(commonDirRaw);
          const rootDir = commonNorm.endsWith('/.git')
            ? commonNorm.slice(0, -5)
            : commonNorm;
          if (identityMap && identityMap.has(commonNorm)) {
            resolved = identityMap.get(commonNorm);
          } else if (identityMap && identityMap.has(rootDir)) {
            resolved = identityMap.get(rootDir);
          } else {
            let rootCommit = '';
            try {
              const revOut = execFileSync(
                'git',
                ['-C', raw, 'rev-list', '--max-parents=0', 'HEAD'],
                { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true },
              ).trim();
              rootCommit = revOut ? revOut.split(/\r?\n/)[0].trim() : '';
            } catch {
              rootCommit = '';
            }
            resolved = rootCommit
              ? `git:${rootCommit}`
              : `git:${sha256(rootDir).slice(0, 24)}`;
          }
        }
      } catch {
        // Not a git repository or git unavailable: use normalized directory path.
      }
    }

    this._projectCache.set(norm, resolved);
    return resolved;
  }

  addSource({
    project_id,
    harness = 'antigravity',
    conversation_id = 'default',
    record_key,
    part_no = 0,
    kind = 'message',
    text,
    archive_path = null,
    range_start = null,
    range_end = null,
    metadata = {},
    created_at = Date.now(),
    embedding = null,
    model_id = null,
  }) {
    const proj = this._requireProject(project_id);
    if (typeof record_key !== 'string' || !record_key.trim()) {
      throw new Error('来源必须提供稳定的 record_key');
    }
    const rawBody = String(text ?? '');
    const body = redactSecrets(rawBody);
    const contentHash = sha256(body);

    const existing = this.db.prepare(
      `SELECT * FROM sources
       WHERE project_id = ? AND harness = ? AND conversation_id = ? AND record_key = ? AND part_no = ?`,
    ).get(proj, harness, conversation_id, record_key, part_no);

    if (existing) {
      if (existing.content_hash !== contentHash) {
        if (existing.content_hash === sha256(rawBody)) {
          this.db.prepare('UPDATE sources SET text = ?, content_hash = ? WHERE id = ?').run(body, contentHash, existing.id);
          return hydrateSource(this.db.prepare('SELECT * FROM sources WHERE id = ?').get(existing.id));
        }
        throw new Error(`来源 ${record_key} 内容已变更，禁止覆盖已有原文`);
      }
      return hydrateSource(existing);
    }

    const res = this.db.prepare(
      `INSERT INTO sources (
        project_id, harness, conversation_id, record_key, part_no,
        kind, text, archive_path, range_start, range_end,
        content_hash, metadata_json, created_at, embedding, model_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      proj,
      harness,
      conversation_id,
      record_key,
      part_no,
      kind,
      body,
      archive_path,
      range_start,
      range_end,
      contentHash,
      JSON.stringify(metadata || {}),
      created_at,
      embedding,
      model_id,
    );

    const inserted = this.db.prepare('SELECT * FROM sources WHERE id = ?').get(res.lastInsertRowid);
    return hydrateSource(inserted);
  }

  _validateSourceIds(project, sourceIds) {
    if (!Array.isArray(sourceIds) || sourceIds.length === 0) {
      throw new Error('写入记忆必须提供可核验来源 source_ids 或明确用户指令');
    }
    const uniqueIds = [...new Set(sourceIds.map(Number))];
    if (uniqueIds.some(id => !Number.isInteger(id) || id <= 0)) {
      throw new Error('存在无效的来源 ID');
    }
    for (const id of uniqueIds) {
      const row = this.db.prepare('SELECT id, project_id FROM sources WHERE id = ?').get(id);
      if (!row) {
        throw new Error(`来源 ${id} 不存在`);
      }
      if (row.project_id !== project && !(project === 'global' && row.project_id === 'global')) {
        throw new Error(`来源 ${id} 不属于项目 ${project}`);
      }
    }
    return uniqueIds.sort((a, b) => a - b);
  }

  writeMemory({
    project,
    kind = 'fact',
    category = 'GENERAL',
    content,
    source_ids,
    status = 'active',
    origin_key = null,
    supersedes_id = null,
    explicit_correction = false,
    user_instruction = null,
    conversation_id = null,
    metadata = {},
    writer = 'runtime',
    created_at = null,
    now = Date.now(),
  }) {
    const proj = this._requireProject(project);
    const normalized = normalizeContent(redactSecrets(content));
    if (!normalized) {
      throw new Error('记忆内容不能为空');
    }
    const contentHash = sha256(normalized);
    const ts = created_at ?? now;

    return this._inTransaction(() => {
      let resolvedSourceIds = Array.isArray(source_ids) ? [...source_ids] : [];
      if (resolvedSourceIds.length === 0 && typeof user_instruction === 'string' && user_instruction.trim()) {
        const auditSource = this.addSource({
          project_id: proj,
          harness: 'user_instruction',
          conversation_id: conversation_id || 'manual',
          record_key: `instruction:${sha256(`${user_instruction}|${normalized}`).slice(0, 24)}`,
          kind: 'user_instruction',
          text: user_instruction.trim(),
          metadata: { writer, target_content_hash: contentHash },
          created_at: now,
        });
        resolvedSourceIds = [auditSource.id];
      }

      const validSourceIds = this._validateSourceIds(proj, resolvedSourceIds);

      if (supersedes_id != null) {
        if (!explicit_correction) {
          throw new Error('纠正已有记忆必须显式设置 explicit_correction=true');
        }
        const target = this.db.prepare('SELECT * FROM memories WHERE id = ? AND project_id = ?').get(supersedes_id, proj);
        if (!target) {
          throw new Error(`待纠正的记忆 ${supersedes_id} 不存在或不属于项目 ${proj}`);
        }
        this.db.prepare('UPDATE memories SET status = ?, updated_at = ? WHERE id = ?').run('superseded', now, target.id);
      }

      // Idempotent lookup by explicit origin_key (used by archive import)
      if (origin_key) {
        const byOrigin = this.db.prepare('SELECT * FROM memories WHERE origin_key = ?').get(origin_key);
        if (byOrigin) {
          return hydrateMemory(byOrigin);
        }
      }

      // Exact normalized content dedupe among active memories in the same project/kind
      if (status === 'active' && !origin_key) {
        const existing = this.db.prepare(
          `SELECT * FROM memories
           WHERE project_id = ? AND kind = ? AND status = 'active' AND content_hash = ?
           ORDER BY id ASC LIMIT 1`,
        ).get(proj, kind, contentHash);

        if (existing) {
          const mergedIds = [...new Set([...parseJsonSafe(existing.source_ids, []), ...validSourceIds])].sort((a, b) => a - b);
          this.db.prepare(
            'UPDATE memories SET source_ids = ?, updated_at = ? WHERE id = ?',
          ).run(JSON.stringify(mergedIds), now, existing.id);
          return hydrateMemory(this.db.prepare('SELECT * FROM memories WHERE id = ?').get(existing.id));
        }
      }

      const finalOriginKey = origin_key || `mem:${proj}:${kind}:${contentHash}:${crypto.randomUUID().slice(0, 8)}`;
      const res = this.db.prepare(
        `INSERT INTO memories (
          project_id, kind, category, content, status,
          source_ids, origin_key, content_hash, supersedes_id,
          metadata_json, created_at, updated_at, writer
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        proj,
        kind,
        category || 'GENERAL',
        normalized,
        status,
        JSON.stringify(validSourceIds),
        finalOriginKey,
        contentHash,
        supersedes_id ?? null,
        JSON.stringify(metadata || {}),
        ts,
        now,
        writer,
      );

      return hydrateMemory(this.db.prepare('SELECT * FROM memories WHERE id = ?').get(res.lastInsertRowid));
    });
  }

  correct(project, targetId, options) {
    const proj = this._requireProject(project);
    return this.writeMemory({
      ...options,
      project: proj,
      supersedes_id: targetId,
      explicit_correction: options && options.explicit_correction !== undefined ? options.explicit_correction : true,
    });
  }

  archive(project, targetId, { user_instruction, conversation_id = 'manual', source_ids = [], reason = '' } = {}) {
    const proj = this._requireProject(project);
    return this._inTransaction(() => {
      const target = this.db.prepare('SELECT * FROM memories WHERE id = ? AND project_id = ?').get(targetId, proj);
      if (!target) {
        throw new Error(`记忆 ${targetId} 不存在或不属于项目 ${proj}`);
      }
      const hasInstruction = typeof user_instruction === 'string' && user_instruction.trim().length > 0;
      const hasSources = Array.isArray(source_ids) && source_ids.length > 0;
      if (!hasInstruction && !hasSources) {
        throw new Error('归档记忆必须提供可核验来源或明确用户指令');
      }
      const now = Date.now();
      const extraIds = hasSources ? this._validateSourceIds(proj, source_ids) : [];
      if (hasInstruction) {
        const auditSource = this.addSource({
          project_id: proj,
          harness: 'user_instruction',
          conversation_id,
          record_key: `archive:${target.id}:${sha256(user_instruction).slice(0, 16)}`,
          kind: 'user_instruction',
          text: user_instruction.trim(),
          metadata: { action: 'archive', target_memory_id: target.id, reason },
          created_at: now,
        });
        extraIds.push(auditSource.id);
      }
      const mergedIds = [...new Set([...parseJsonSafe(target.source_ids, []), ...extraIds])].sort((a, b) => a - b);
      const meta = { ...parseJsonSafe(target.metadata_json, {}), archived_at: now, archive_reason: reason || user_instruction || '' };
      this.db.prepare(
        'UPDATE memories SET status = ?, source_ids = ?, metadata_json = ?, updated_at = ? WHERE id = ?',
      ).run('archived', JSON.stringify(mergedIds), JSON.stringify(meta), now, target.id);
      return hydrateMemory(this.db.prepare('SELECT * FROM memories WHERE id = ?').get(target.id));
    });
  }

  read(project, entityType, id) {
    const proj = this._requireProject(project);
    const numId = Number(id);
    if (!Number.isInteger(numId) || numId <= 0) {
      throw new Error('记录 ID 无效');
    }
    if (entityType === 'source') {
      const row = this.db.prepare('SELECT * FROM sources WHERE id = ? AND project_id = ?').get(numId, proj);
      if (!row) {
        throw new Error(`来源 ${numId} 不存在或不属于项目 ${proj}`);
      }
      return hydrateSource(row);
    }
    if (entityType === 'memory') {
      const row = this.db.prepare('SELECT * FROM memories WHERE id = ? AND (project_id = ? OR project_id = ?)').get(numId, proj, 'global');
      if (!row || (row.project_id !== proj && proj !== 'global' && row.project_id !== 'global')) {
        throw new Error(`记忆 ${numId} 不存在或不属于项目 ${proj}`);
      }
      return hydrateMemory(row);
    }
    throw new Error(`不支持的读取类型: ${entityType}`);
  }

  search(project, query, { include_inactive = false, limit = 20, include_global = true } = {}) {
    const proj = this._requireProject(project);
    const q = String(query || '').trim();
    const maxRows = Math.max(1, Math.min(Number(limit) || 20, 100));
    const useTrigram = q.length >= 3;

    const statusClause = include_inactive ? '' : "AND m.status = 'active'";
    const projClause = include_global && proj !== 'global'
      ? "(m.project_id = ? OR m.project_id = 'global')"
      : 'm.project_id = ?';

    let memoryRows = [];
    let sourceRows = [];

    if (!q) {
      memoryRows = this.db.prepare(
        `SELECT m.* FROM memories m WHERE ${projClause} ${statusClause} ORDER BY m.updated_at DESC LIMIT ?`,
      ).all(proj, maxRows);
      sourceRows = this.db.prepare(
        'SELECT * FROM sources WHERE project_id = ? ORDER BY created_at DESC LIMIT ?',
      ).all(proj, maxRows);
    } else {
      if (useTrigram) {
        try {
          memoryRows = this.db.prepare(
            `SELECT m.* FROM memories_fts f
             JOIN memories m ON m.id = f.rowid
             WHERE memories_fts MATCH ? AND ${projClause} ${statusClause}
             ORDER BY bm25(memories_fts), m.updated_at DESC
             LIMIT ?`,
          ).all(quoteFts(q), proj, maxRows);
        } catch {
          memoryRows = [];
        }
        try {
          sourceRows = this.db.prepare(
            `SELECT s.* FROM sources_fts f
             JOIN sources s ON s.id = f.rowid
             WHERE sources_fts MATCH ? AND s.project_id = ?
             ORDER BY bm25(sources_fts), s.created_at DESC
             LIMIT ?`,
          ).all(quoteFts(q), proj, maxRows);
        } catch {
          sourceRows = [];
        }
      }

      // 1-2 char CJK/short query fallback (trigram needs >=3 chars) or supplement
      if (memoryRows.length === 0) {
        memoryRows = this.db.prepare(
          `SELECT m.* FROM memories m
           WHERE ${projClause} ${statusClause}
             AND (instr(lower(m.content), lower(?)) > 0 OR instr(lower(m.category), lower(?)) > 0)
           ORDER BY m.updated_at DESC LIMIT ?`,
        ).all(proj, q, q, maxRows);
      }
      if (sourceRows.length === 0) {
        sourceRows = this.db.prepare(
          `SELECT s.* FROM sources s
           WHERE s.project_id = ? AND instr(lower(s.text), lower(?)) > 0
           ORDER BY s.created_at DESC LIMIT ?`,
        ).all(proj, q, maxRows);
      }

      // Multi-term tokenized fallback when natural-language query has no exact full-phrase match
      if (memoryRows.length === 0 && q.length > 4) {
        const recalled = this.recall(proj, q, {
          limit: maxRows,
          budgetTokens: 100000,
          include_global,
          include_inactive,
        });
        if (recalled.length > 0) {
          return {
            project: proj,
            query: q,
            mode: 'keyword_tokenized',
            embedding_status: 'degraded_keyword_only',
            memories: recalled,
            sources: sourceRows.map(hydrateSource),
          };
        }
      }
    }

    return {
      project: proj,
      query: q,
      mode: 'keyword',
      embedding_status: 'degraded_keyword_only',
      memories: memoryRows.map(hydrateMemory),
      sources: sourceRows.map(hydrateSource),
    };
  }

  /**
   * Relevance-scored per-turn memory recall.
   * Strips prompt wrappers, skips trivial confirmation turns, searches by tokenized
   * identifiers & domain phrases (FTS5 BM25 + 2-char CJK terms), and returns [] when
   * no memory meets the relevance threshold (never dumps unrelated newest memories).
   */
  recall(project, rawQuery, {
    limit = 6,
    budgetTokens = 1200,
    include_global = true,
    include_inactive = false,
  } = {}) {
    const proj = this._requireProject(project);
    const cleaned = cleanQueryText(rawQuery);
    if (!cleaned || isTrivialPrompt(cleaned)) {
      return [];
    }

    const statusClause = include_inactive ? '' : "AND m.status = 'active'";
    const projClause = include_global && proj !== 'global'
      ? "(m.project_id = ? OR m.project_id = 'global')"
      : 'm.project_id = ?';

    const candidates = new Map();
    const registerCandidate = (row, ftsRank = 999) => {
      const existing = candidates.get(row.id);
      if (!existing) {
        candidates.set(row.id, { row, ftsRank });
      } else if (ftsRank < existing.ftsRank) {
        existing.ftsRank = ftsRank;
      }
    };

    // 1. Direct short phrase check when cleaned query itself is compact
    if (cleaned.length >= 3 && cleaned.length <= 32) {
      try {
        const exactRows = this.db.prepare(
          `SELECT m.* FROM memories_fts f
           JOIN memories m ON m.id = f.rowid
           WHERE memories_fts MATCH ? AND ${projClause} ${statusClause}
           ORDER BY bm25(memories_fts), m.updated_at DESC
           LIMIT 12`,
        ).all(quoteFts(cleaned), proj);
        exactRows.forEach((r, idx) => registerCandidate(r, idx));
      } catch {
        // ignore FTS syntax edge cases
      }
    }

    // 2. Tokenized FTS5 OR search (terms >= 3 chars) + 2-char CJK domain term lookup
    const terms = extractQueryTerms(cleaned);
    const terms3 = terms.filter(t => t.length >= 3);
    const terms2 = terms.filter(t => t.length === 2);

    if (terms3.length > 0) {
      const ftsExpr = terms3.map(quoteFts).join(' OR ');
      try {
        const ftsRows = this.db.prepare(
          `SELECT m.* FROM memories_fts f
           JOIN memories m ON m.id = f.rowid
           WHERE memories_fts MATCH ? AND ${projClause} ${statusClause}
           ORDER BY bm25(memories_fts), m.updated_at DESC
           LIMIT 30`,
        ).all(ftsExpr, proj);
        ftsRows.forEach((r, idx) => registerCandidate(r, idx));
      } catch {
        // ignore FTS syntax edge cases
      }
    }

    for (const shortTerm of terms2.slice(0, 4)) {
      const subRows = this.db.prepare(
        `SELECT m.* FROM memories m
         WHERE ${projClause} ${statusClause}
           AND instr(lower(m.content), lower(?)) > 0
         ORDER BY m.updated_at DESC
         LIMIT 12`,
      ).all(proj, shortTerm);
      subRows.forEach((r, idx) => registerCandidate(r, 50 + idx));
    }

    // Short 2-char direct query (e.g. "中文")
    if (candidates.size === 0 && cleaned.length <= 4) {
      const directShort = this.db.prepare(
        `SELECT m.* FROM memories m
         WHERE ${projClause} ${statusClause}
           AND instr(lower(m.content), lower(?)) > 0
         ORDER BY m.updated_at DESC
         LIMIT 10`,
      ).all(proj, cleaned);
      directShort.forEach((r, idx) => registerCandidate(r, idx));
    }

    if (candidates.size === 0) {
      return [];
    }

    const cleanedLower = cleaned.toLowerCase();
    const minScore = cleaned.length <= 4 && terms3.length === 0 ? 1 : 2;
    const scored = [];

    for (const { row, ftsRank } of candidates.values()) {
      const hay = `${row.category || ''} ${row.content || ''}`.toLowerCase();
      let score = 0;
      if (cleaned.length >= 2 && hay.includes(cleanedLower)) {
        score += 4;
      }
      for (const term of terms) {
        if (!hay.includes(term.toLowerCase())) continue;
        if (/[A-Za-z]/.test(term) && term.length >= 4) {
          score += 3;
        } else if (term.length >= 3) {
          score += 2;
        } else {
          score += 1;
        }
      }
      if (score >= minScore) {
        scored.push({ row, score, ftsRank });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.ftsRank !== b.ftsRank) return a.ftsRank - b.ftsRank;
      return (b.row.updated_at || 0) - (a.row.updated_at || 0);
    });

    const maxItems = Math.max(1, Math.min(Number(limit) || 6, 20));
    const picked = [];
    let usedTokens = 0;
    for (const item of scored) {
      if (picked.length >= maxItems) break;
      const m = hydrateMemory(item.row);
      const est = Math.ceil(m.content.length / 2) + 12;
      if (picked.length > 0 && usedTokens + est > budgetTokens) break;
      picked.push(m);
      usedTokens += est;
    }
    return picked;
  }

  bumpStat(project, metric, delta = 1, now = Date.now()) {
    const proj = project ? String(project).trim() : 'global';
    const inc = Number(delta) || 0;
    if (!metric || inc === 0) return;
    this.db.prepare(
      `INSERT INTO stats (project_id, metric, value, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id, metric) DO UPDATE SET
         value = stats.value + excluded.value,
         updated_at = excluded.updated_at`,
    ).run(proj, String(metric), inc, now);
  }

  listActiveMemories(project, { budgetTokens = 4000, includeGlobal = true } = {}) {
    const proj = this._requireProject(project);
    const projClause = includeGlobal && proj !== 'global'
      ? "(project_id = ? OR project_id = 'global')"
      : 'project_id = ?';
    const rows = this.db.prepare(
      `SELECT * FROM memories
       WHERE ${projClause} AND status = 'active'
       ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END, updated_at DESC`,
    ).all(proj, proj);

    const picked = [];
    let usedTokens = 0;
    for (const row of rows) {
      const m = hydrateMemory(row);
      const est = Math.ceil(m.content.length / 2) + 12;
      if (picked.length > 0 && usedTokens + est > budgetTokens) break;
      picked.push(m);
      usedTokens += est;
    }
    return picked;
  }

  enqueue({
    job_key,
    kind = 'extract',
    project_id,
    conversation_id,
    input_hash = '',
    transcript_path = null,
    retryFailedAfterMs = 300000,
    now = Date.now(),
  }) {
    const proj = this._requireProject(project_id);
    const tpath = typeof transcript_path === 'string' && transcript_path.trim() ? transcript_path.trim() : null;
    const existing = this.db.prepare('SELECT * FROM progress WHERE job_key = ?').get(job_key);
    if (!existing) {
      this.db.prepare(
        `INSERT INTO progress (
          job_key, kind, project_id, conversation_id, cursor,
          input_hash, state, lease_owner, lease_until, attempts, last_error, updated_at, transcript_path
        ) VALUES (?, ?, ?, ?, 0, ?, 'pending', NULL, NULL, 0, NULL, ?, ?)`,
      ).run(job_key, kind, proj, conversation_id, input_hash, now, tpath);
    } else if (existing.state !== 'running') {
      if (existing.input_hash !== input_hash) {
        this.db.prepare(
          `UPDATE progress
           SET input_hash = ?, state = 'pending', updated_at = ?, transcript_path = COALESCE(?, transcript_path)
           WHERE job_key = ?`,
        ).run(input_hash, now, tpath, job_key);
      } else if (
        existing.state === 'failed' &&
        retryFailedAfterMs > 0 &&
        now - Number(existing.updated_at || 0) >= retryFailedAfterMs
      ) {
        this.db.prepare(
          `UPDATE progress
           SET state = 'pending', updated_at = ?, transcript_path = COALESCE(?, transcript_path)
           WHERE job_key = ?`,
        ).run(now, tpath, job_key);
      } else if (tpath && !existing.transcript_path) {
        this.db.prepare('UPDATE progress SET transcript_path = ? WHERE job_key = ?').run(tpath, job_key);
      }
    }
    return this.job(job_key);
  }

  claim(job_key, owner, leaseMs = 60000, now = Date.now()) {
    const leaseUntil = now + leaseMs;
    const res = this.db.prepare(
      `UPDATE progress
       SET state = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1, updated_at = ?
       WHERE job_key = ? AND state != 'done' AND (lease_until IS NULL OR lease_until <= ?)`,
    ).run(owner, leaseUntil, now, job_key, now);

    if (res.changes !== 1) return null;
    const row = this.job(job_key);
    return {
      job_key: row.job_key,
      kind: row.kind,
      project_id: row.project_id,
      conversation_id: row.conversation_id,
      cursor: row.cursor,
      lease_owner: row.lease_owner,
      lease_until: row.lease_until,
      attempts: row.attempts,
    };
  }

  fail(lease, errorCode, now = Date.now()) {
    this.db.prepare(
      `UPDATE progress
       SET state = 'failed', lease_until = NULL, last_error = ?, updated_at = ?
       WHERE job_key = ? AND lease_owner = ?`,
    ).run(String(errorCode || 'failed'), now, lease.job_key, lease.lease_owner);
    return this.job(lease.job_key);
  }

  deferRateLimited(lease, backoffMs = 15000, now = Date.now()) {
    const until = now + Math.max(1000, Number(backoffMs) || 15000);
    this.db.prepare(
      `UPDATE progress
       SET state = 'pending', lease_owner = NULL, lease_until = ?, last_error = 'http_429', updated_at = ?
       WHERE job_key = ? AND lease_owner = ?`,
    ).run(until, now, lease.job_key, lease.lease_owner);
    this.bumpStat(lease.project_id, 'extract_rate_limited', 1, now);
    return this.job(lease.job_key);
  }

  commitExtraction(lease, newCursor, items = [], now = Date.now()) {
    return this._inTransaction(() => {
      const current = this.db.prepare('SELECT * FROM progress WHERE job_key = ?').get(lease.job_key);
      if (
        !current ||
        current.state !== 'running' ||
        current.lease_owner !== lease.lease_owner ||
        current.lease_until !== lease.lease_until ||
        current.lease_until <= now
      ) {
        throw new Error('租约已过期或已被其他持有者接管');
      }

      const written = [];
      for (const item of items) {
        written.push(
          this.writeMemory({
            project: current.project_id,
            kind: item.kind || 'fact',
            category: item.category || 'GENERAL',
            content: item.content,
            source_ids: item.source_ids,
            supersedes_id: item.supersedes_id ?? null,
            explicit_correction: Boolean(item.explicit_correction),
            metadata: item.metadata || {},
            writer: item.writer || 'extractor',
            now,
          }),
        );
      }

      this.db.prepare(
        `UPDATE progress
         SET cursor = ?, state = 'done', attempts = 0, lease_until = NULL, last_error = NULL, updated_at = ?
         WHERE job_key = ? AND lease_owner = ?`,
      ).run(newCursor, now, lease.job_key, lease.lease_owner);

      return { cursor: newCursor, memories: written };
    });
  }

  skipPoisonChunk(lease, newCursor, errorCode, now = Date.now()) {
    return this._inTransaction(() => {
      const current = this.db.prepare('SELECT * FROM progress WHERE job_key = ?').get(lease.job_key);
      if (!current || current.lease_owner !== lease.lease_owner) {
        return null;
      }
      this.db.prepare(
        `UPDATE progress
         SET cursor = ?, state = 'done', attempts = 0, lease_until = NULL, last_error = NULL, updated_at = ?
         WHERE job_key = ? AND lease_owner = ?`,
      ).run(newCursor, now, lease.job_key, lease.lease_owner);
      this.bumpStat(current.project_id, 'extract_poison_skipped', 1, now);
      return this.job(lease.job_key);
    });
  }

  job(job_key) {
    return this.db.prepare('SELECT * FROM progress WHERE job_key = ?').get(job_key) || null;
  }

  status(project = null) {
    const whereProj = project ? 'WHERE project_id = ?' : '';
    const args = project ? [project] : [];
    const sourceCount = this.db.prepare(`SELECT count(*) AS n FROM sources ${whereProj}`).get(...args).n;
    const memByStatus = this.db.prepare(
      `SELECT status, count(*) AS n FROM memories ${whereProj} GROUP BY status`,
    ).all(...args);
    const jobsByState = this.db.prepare(
      `SELECT state, count(*) AS n FROM progress
       ${project ? "WHERE project_id = ? AND kind = 'extract'" : "WHERE kind = 'extract'"}
       GROUP BY state`,
    ).all(...args);
    const failedJobs = this.db.prepare(
      `SELECT job_key, project_id, conversation_id, cursor, attempts, last_error, updated_at
       FROM progress
       ${project ? "WHERE project_id = ? AND kind = 'extract' AND state = ?" : "WHERE kind = 'extract' AND state = ?"}
       ORDER BY updated_at DESC LIMIT 20`,
    ).all(...(project ? [project, 'failed'] : ['failed']));
    const statRows = this.db.prepare(
      project
        ? 'SELECT metric, value FROM stats WHERE project_id = ?'
        : 'SELECT metric, SUM(value) AS value FROM stats GROUP BY metric',
    ).all(...args);

    return {
      project: project || null,
      sources: sourceCount,
      memories: Object.fromEntries(memByStatus.map(r => [r.status, r.n])),
      progress: Object.fromEntries(jobsByState.map(r => [r.state, r.n])),
      telemetry: Object.fromEntries(statRows.map(r => [r.metric, Number(r.value) || 0])),
      failed_jobs: failedJobs,
      embedding_status: 'degraded_keyword_only',
    };
  }
}

module.exports = {
  MemoryStore,
  sha256,
  normalizeContent,
  normalizePathKey,
  redactSecrets,
  cleanQueryText,
  isTrivialPrompt,
  extractQueryTerms,
};
