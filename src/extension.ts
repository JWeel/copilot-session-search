import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

// ── Types ─────────────────────────────────────────────────────────────────────

interface TurnResult {
  sessionId: string;
  sessionSummary: string;
  sessionRepository: string;
  sessionBranch: string;
  sessionCwd: string;
  sessionCreatedAt: string;
  sessionUpdatedAt: string;
  turnIndex: number;
  userMessage: string | null;
  assistantResponse: string | null;
  timestamp: string | null;
}

// ── State ─────────────────────────────────────────────────────────────────────

let panel: vscode.WebviewPanel | undefined;
let sqlInstance: any = null;
let cachedDb: any = null;

// ── Extension entry ───────────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('copilotSessionSearch.search', () => {
      openPanel(context);
    })
  );
}

export function deactivate(): void {
  if (cachedDb) {
    try { cachedDb.close(); } catch { /* ignore */ }
    cachedDb = null;
  }
}

// ── Panel ─────────────────────────────────────────────────────────────────────

function openPanel(context: vscode.ExtensionContext): void {
  if (panel) {
    panel.reveal();
    return;
  }

  panel = vscode.window.createWebviewPanel(
    'copilotSessionSearch',
    'Copilot Session Search',
    vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [],
    }
  );

  panel.webview.html = buildWebviewHtml();

  panel.webview.onDidReceiveMessage(async (msg) => {
    switch (msg.type) {
      case 'search':
        await handleSearch(context, msg.query ?? '', false);
        break;
      case 'refresh':
        cachedDb = null;
        await handleSearch(context, msg.query ?? '', false);
        break;
      case 'copy':
        if (typeof msg.text === 'string') {
          await vscode.env.clipboard.writeText(msg.text);
        }
        break;
    }
  });

  panel.onDidDispose(() => {
    panel = undefined;
  });
}

async function handleSearch(
  context: vscode.ExtensionContext,
  query: string,
  silent: boolean
): Promise<void> {
  if (!panel) return;

  if (!silent) {
    panel.webview.postMessage({ type: 'loading' });
  }

  try {
    const db = await getDb(context);
    const results = runSearch(db, query);
    const titles = loadTitleCache();
    // Overlay real title; if none found, truncate raw summary to first line ≤60 chars
    for (const r of results) {
      const title = titles.get(r.sessionId);
      if (title) {
        r.sessionSummary = title;
      } else if (r.sessionSummary) {
        const firstLine = r.sessionSummary.split('\n').map((l: string) => l.trim()).filter(Boolean)[0] ?? '';
        r.sessionSummary = firstLine.length > 60 ? firstLine.slice(0, 60) + '\u2026' : firstLine;
      }
    }
    // Also search chatSessions JSONL files — catches active sessions whose turns
    // are still in the SQLite WAL and not yet visible in the DB snapshot.
    if (query.trim()) {
      const foundIds = new Set(results.map((r: TurnResult) => r.sessionId));
      const cwdMap = loadWorkspaceCwdMap();
      const jsonlResults = searchChatSessionJsonl(query, foundIds, titles, cwdMap);
      results.push(...jsonlResults);
    }
    panel.webview.postMessage({ type: 'results', data: results, query });
  } catch (err: any) {
    panel.webview.postMessage({ type: 'error', message: String(err?.message ?? err) });
  }
}

// ── Session title cache ──────────────────────────────────────────────────────

/** Returns the base path for VS Code's workspaceStorage folder */
function getWorkspaceStorageBase(): string {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA ?? '', 'Code', 'User', 'workspaceStorage');
  } else if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User', 'workspaceStorage');
  } else {
    return path.join(os.homedir(), '.config', 'Code', 'User', 'workspaceStorage');
  }
}

/**
 * Scan each workspaceStorage/<id>/chatSessions/<sessionId>.jsonl and extract
 * the AI-generated title from lines like: {"kind":1,"k":["customTitle"],"v":"TITLE"}.
 */
function loadTitleCache(): Map<string, string> {
  const cache = new Map<string, string>();
  try {
    const base = getWorkspaceStorageBase();
    if (!fs.existsSync(base)) return cache;
    for (const wsDir of fs.readdirSync(base)) {
      const chatSessionsDir = path.join(base, wsDir, 'chatSessions');
      if (!fs.existsSync(chatSessionsDir)) continue;
      for (const file of fs.readdirSync(chatSessionsDir)) {
        if (!file.endsWith('.jsonl')) continue;
        const sessionId = file.slice(0, -6);
        try {
          const content = fs.readFileSync(path.join(chatSessionsDir, file), 'utf8');
          let titleFromInit: string | undefined;
          let titleFromUpdate: string | undefined;
          for (const line of content.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const obj = JSON.parse(trimmed);
              // kind:0 — session init line; v.customTitle holds the AI-generated title
              if (obj.kind === 0 && obj.v && typeof obj.v.customTitle === 'string' && obj.v.customTitle) {
                titleFromInit = obj.v.customTitle;
              }
              // kind:1 with k:["customTitle"] — a later update to the title
              if (obj.kind === 1 && Array.isArray(obj.k) && obj.k[0] === 'customTitle' && typeof obj.v === 'string' && obj.v) {
                titleFromUpdate = obj.v;
              }
            } catch { /* skip malformed line */ }
          }
          const title = titleFromUpdate ?? titleFromInit;
          if (title) cache.set(sessionId, title);
        } catch { /* skip unreadable file */ }
      }
    }
  } catch { /* ignore */ }
  return cache;
}

/**
 * Map workspaceStorage directory IDs to their workspace folder paths.
 * Reads workspace.json from each workspaceStorage/<id>/ directory.
 */
function loadWorkspaceCwdMap(): Map<string, string> {
  const map = new Map<string, string>();
  const base = getWorkspaceStorageBase();
  if (!fs.existsSync(base)) return map;
  for (const wsDir of fs.readdirSync(base)) {
    const wsJsonPath = path.join(base, wsDir, 'workspace.json');
    if (!fs.existsSync(wsJsonPath)) continue;
    try {
      const obj = JSON.parse(fs.readFileSync(wsJsonPath, 'utf8'));
      const raw: string = obj.folder || obj.workspace || '';
      if (!raw) continue;
      // Normalize file:// URI to filesystem path
      let folderPath = raw;
      if (raw.startsWith('file:///')) {
        folderPath = decodeURIComponent(raw.slice(8));
        if (process.platform === 'win32') {
          folderPath = folderPath.replace(/\//g, '\\');
        }
      }
      map.set(wsDir, folderPath);
    } catch { /* skip */ }
  }
  return map;
}

/**
 * Search chatSessions JSONL files for sessions not already found in the DB.
 * This catches active sessions whose turns are still in the SQLite WAL.
 */
function searchChatSessionJsonl(
  query: string,
  excludeIds: Set<string>,
  titles: Map<string, string>,
  cwdMap: Map<string, string>
): TurnResult[] {
  const results: TurnResult[] = [];
  const lo = query.toLowerCase();
  const base = getWorkspaceStorageBase();
  if (!fs.existsSync(base)) return results;

  for (const wsDir of fs.readdirSync(base)) {
    const chatDir = path.join(base, wsDir, 'chatSessions');
    if (!fs.existsSync(chatDir)) continue;
    const cwd = cwdMap.get(wsDir) ?? '';

    let files: string[];
    try { files = fs.readdirSync(chatDir); } catch { continue; }

    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const sessionId = file.slice(0, -6);
      if (excludeIds.has(sessionId)) continue;

      let rawText: string;
      try { rawText = fs.readFileSync(path.join(chatDir, file), 'utf8'); }
      catch { continue; }

      if (!rawText.toLowerCase().includes(lo)) continue;

      const msgs = extractJsonlMessages(rawText, lo);
      if (!msgs.length) continue;

      const storedTitle = titles.get(sessionId) ?? '';
      const createdAt = extractJsonlCreatedAt(rawText);

      for (const msg of msgs) {
        results.push({
          sessionId,
          sessionSummary: storedTitle,
          sessionRepository: '',
          sessionBranch: '',
          sessionCwd: cwd,
          sessionCreatedAt: createdAt,
          sessionUpdatedAt: createdAt,
          turnIndex: msg.index,
          userMessage: msg.role === 'user' ? msg.text : null,
          assistantResponse: msg.role === 'assistant' ? msg.text : null,
          timestamp: null,
        });
      }
    }
  }
  return results;
}

function extractJsonlMessages(
  rawText: string,
  queryLo: string
): Array<{ index: number; role: 'user' | 'assistant'; text: string }> {
  const out: Array<{ index: number; role: 'user' | 'assistant'; text: string }> = [];
  let turnIndex = 0;
  for (const line of rawText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      // kind:2 with k:["requests"] holds the full request+response array
      if (obj.kind === 2 && Array.isArray(obj.k) && obj.k[0] === 'requests' && Array.isArray(obj.v)) {
        for (const req of obj.v) {
          const userText: string = req?.message?.text ?? '';
          if (userText && userText.toLowerCase().includes(queryLo)) {
            out.push({ index: turnIndex, role: 'user', text: userText });
          }
          // Extract assistant text from response parts
          const responseParts: any[] = req?.response ?? [];
          const assistantChunks: string[] = [];
          for (const part of responseParts) {
            const content = part?.content ?? part?.value ?? '';
            if (typeof content === 'string' && content) assistantChunks.push(content);
          }
          const assistantText = assistantChunks.join('');
          if (assistantText && assistantText.toLowerCase().includes(queryLo)) {
            out.push({ index: turnIndex, role: 'assistant', text: assistantText });
          }
          turnIndex++;
        }
      }
    } catch { /* skip malformed line */ }
  }
  return out;
}

function extractJsonlCreatedAt(rawText: string): string {
  for (const line of rawText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj.kind === 0 && obj.v?.creationDate) {
        return new Date(obj.v.creationDate).toISOString();
      }
    } catch { /* skip */ }
  }
  return new Date().toISOString();
}

// ── Database ──────────────────────────────────────────────────────────────────

function getDbPath(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA;
    if (!appData) throw new Error('APPDATA environment variable is not set');
    return path.join(appData, 'Code', 'User', 'globalStorage', 'github.copilot-chat', 'session-store.db');
  } else if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'github.copilot-chat', 'session-store.db');
  } else {
    return path.join(os.homedir(), '.config', 'Code', 'User', 'globalStorage', 'github.copilot-chat', 'session-store.db');
  }
}

async function getDb(context: vscode.ExtensionContext): Promise<any> {
  if (cachedDb) return cachedDb;

  if (!sqlInstance) {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const initSqlJs = require('sql.js');
    sqlInstance = await initSqlJs({
      locateFile: (file: string) =>
        path.join(context.extensionPath, 'node_modules', 'sql.js', 'dist', file),
    });
  }

  const dbPath = getDbPath();
  if (!fs.existsSync(dbPath)) {
    throw new Error(
      `Copilot session store not found.\n\nExpected path:\n${dbPath}\n\nMake sure GitHub Copilot Chat is installed and you have existing chat sessions.`
    );
  }

  const buf = fs.readFileSync(dbPath);
  cachedDb = new sqlInstance.Database(new Uint8Array(buf));
  return cachedDb;
}

// ── Search logic ──────────────────────────────────────────────────────────────

function runSearch(db: any, query: string): TurnResult[] {
  const q = query.trim();

  if (!q) {
    return getRecentTurns(db, 60);
  }

  // 1. Try FTS5 to get candidate session IDs
  const sessionIds = ftsSessionIds(db, q);

  if (sessionIds.length > 0) {
    // 2a. Find turns in those sessions that contain the query text
    const turns = turnsFromSessions(db, sessionIds, q);
    if (turns.length > 0) return turns;

    // 2b. FTS match was on summary/checkpoint, not on turns — still show all turns for context
    return allTurnsFromSessions(db, sessionIds);
  }

  // 3. Full-table LIKE fallback (handles punctuation, special chars, etc.)
  return searchLike(db, q);
}

function ftsSessionIds(db: any, query: string): string[] {
  try {
    const escaped = fts5Escape(query);
    const stmt = db.prepare(
      `SELECT DISTINCT session_id FROM search_index WHERE search_index MATCH ? LIMIT 100`
    );
    stmt.bind([escaped]);
    const ids: string[] = [];
    while (stmt.step()) {
      ids.push((stmt.getAsObject() as any).session_id as string);
    }
    stmt.free();
    return ids;
  } catch {
    return [];
  }
}

function turnsFromSessions(db: any, sessionIds: string[], query: string): TurnResult[] {
  const placeholders = sessionIds.map(() => '?').join(',');
  const like = `%${query}%`;
  try {
    const stmt = db.prepare(`
      SELECT
        s.id                                              AS sessionId,
        COALESCE(s.summary, '')                           AS sessionSummary,
        COALESCE(s.repository, '')                        AS sessionRepository,
        COALESCE(s.branch, '')                            AS sessionBranch,
        COALESCE(s.cwd, '')                               AS sessionCwd,
        s.created_at                                      AS sessionCreatedAt,
        COALESCE(s.updated_at, s.created_at)              AS sessionUpdatedAt,
        t.turn_index                                      AS turnIndex,
        t.user_message                                    AS userMessage,
        t.assistant_response                              AS assistantResponse,
        t.timestamp
      FROM turns t
      JOIN sessions s ON s.id = t.session_id
      WHERE s.id IN (${placeholders})
        AND (t.user_message LIKE ? OR t.assistant_response LIKE ?)
      ORDER BY s.updated_at DESC, t.turn_index ASC
      LIMIT 400
    `);
    stmt.bind([...sessionIds, like, like]);
    return collectTurns(stmt);
  } catch {
    return [];
  }
}

function allTurnsFromSessions(db: any, sessionIds: string[]): TurnResult[] {
  const placeholders = sessionIds.map(() => '?').join(',');
  try {
    const stmt = db.prepare(`
      SELECT
        s.id                                              AS sessionId,
        COALESCE(s.summary, '')                           AS sessionSummary,
        COALESCE(s.repository, '')                        AS sessionRepository,
        COALESCE(s.branch, '')                            AS sessionBranch,
        COALESCE(s.cwd, '')                               AS sessionCwd,
        s.created_at                                      AS sessionCreatedAt,
        COALESCE(s.updated_at, s.created_at)              AS sessionUpdatedAt,
        t.turn_index                                      AS turnIndex,
        t.user_message                                    AS userMessage,
        t.assistant_response                              AS assistantResponse,
        t.timestamp
      FROM turns t
      JOIN sessions s ON s.id = t.session_id
      WHERE s.id IN (${placeholders})
      ORDER BY s.updated_at DESC, t.turn_index ASC
      LIMIT 200
    `);
    stmt.bind(sessionIds);
    return collectTurns(stmt);
  } catch {
    return [];
  }
}

function searchLike(db: any, query: string): TurnResult[] {
  const like = `%${query}%`;
  try {
    const stmt = db.prepare(`
      SELECT
        s.id                                              AS sessionId,
        COALESCE(s.summary, '')                           AS sessionSummary,
        COALESCE(s.repository, '')                        AS sessionRepository,
        COALESCE(s.branch, '')                            AS sessionBranch,
        COALESCE(s.cwd, '')                               AS sessionCwd,
        s.created_at                                      AS sessionCreatedAt,
        COALESCE(s.updated_at, s.created_at)              AS sessionUpdatedAt,
        t.turn_index                                      AS turnIndex,
        t.user_message                                    AS userMessage,
        t.assistant_response                              AS assistantResponse,
        t.timestamp
      FROM turns t
      JOIN sessions s ON s.id = t.session_id
      WHERE t.user_message LIKE ? OR t.assistant_response LIKE ?
      ORDER BY s.updated_at DESC, t.turn_index ASC
      LIMIT 400
    `);
    stmt.bind([like, like]);
    return collectTurns(stmt);
  } catch {
    return [];
  }
}

function getRecentTurns(db: any, limit: number): TurnResult[] {
  try {
    const stmt = db.prepare(`
      SELECT
        s.id                                              AS sessionId,
        COALESCE(s.summary, '')                           AS sessionSummary,
        COALESCE(s.repository, '')                        AS sessionRepository,
        COALESCE(s.branch, '')                            AS sessionBranch,
        COALESCE(s.cwd, '')                               AS sessionCwd,
        s.created_at                                      AS sessionCreatedAt,
        COALESCE(s.updated_at, s.created_at)              AS sessionUpdatedAt,
        t.turn_index                                      AS turnIndex,
        t.user_message                                    AS userMessage,
        t.assistant_response                              AS assistantResponse,
        t.timestamp
      FROM turns t
      JOIN sessions s ON s.id = t.session_id
      ORDER BY s.updated_at DESC, t.turn_index ASC
      LIMIT ?
    `);
    stmt.bind([limit]);
    return collectTurns(stmt);
  } catch {
    return [];
  }
}

function collectTurns(stmt: any): TurnResult[] {
  const results: TurnResult[] = [];
  try {
    while (stmt.step()) {
      const r: any = stmt.getAsObject();
      results.push({
        sessionId: r.sessionId ?? '',
        sessionSummary: r.sessionSummary ?? '',
        sessionRepository: r.sessionRepository ?? '',
        sessionBranch: r.sessionBranch ?? '',
        sessionCwd: r.sessionCwd ?? '',
        sessionCreatedAt: r.sessionCreatedAt ?? '',
        sessionUpdatedAt: r.sessionUpdatedAt ?? '',
        turnIndex: r.turnIndex ?? 0,
        userMessage: r.userMessage ?? null,
        assistantResponse: r.assistantResponse ?? null,
        timestamp: r.timestamp ?? null,
      });
    }
  } finally {
    try { stmt.free(); } catch { /* ignore */ }
  }
  return results;
}

/** Escape a user query for FTS5 MATCH — wraps each word in double quotes */
function fts5Escape(query: string): string {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '""';
  return words.map((w) => '"' + w.replace(/"/g, '""') + '"').join(' ');
}

// ── Webview HTML ──────────────────────────────────────────────────────────────

function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

function buildWebviewHtml(): string {
  const n = nonce();
  return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${n}'; script-src 'nonce-${n}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Copilot Session Search</title>
<style nonce="${n}">
* { box-sizing: border-box; margin: 0; padding: 0; }

body {
  background: var(--vscode-editor-background);
  color: var(--vscode-editor-foreground);
  font-family: var(--vscode-font-family, -apple-system, system-ui, sans-serif);
  font-size: var(--vscode-font-size, 13px);
  height: 100vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* ── Header ── */
.search-header {
  padding: 10px 12px;
  border-bottom: 1px solid var(--vscode-panel-border, #333);
  background: var(--vscode-sideBar-background, var(--vscode-editor-background));
  flex-shrink: 0;
}
.search-row {
  display: flex;
  gap: 6px;
  align-items: center;
}
#searchInput {
  flex: 1;
  padding: 5px 10px;
  background: var(--vscode-input-background);
  color: var(--vscode-input-foreground);
  border: 1px solid var(--vscode-input-border, transparent);
  border-radius: 3px;
  font-size: 13px;
  font-family: inherit;
  outline: none;
}
#searchInput:focus { border-color: var(--vscode-focusBorder); }
#searchInput::placeholder { color: var(--vscode-input-placeholderForeground); }

.btn {
  padding: 4px 10px;
  background: var(--vscode-button-secondaryBackground);
  color: var(--vscode-button-secondaryForeground);
  border: none;
  border-radius: 3px;
  cursor: pointer;
  font-size: 11px;
  font-family: inherit;
  white-space: nowrap;
  flex-shrink: 0;
}
.btn:hover { background: var(--vscode-button-secondaryHoverBackground); }

/* ── Status bar ── */
.status-bar {
  padding: 3px 12px;
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
  background: var(--vscode-sideBar-background, var(--vscode-editor-background));
  border-bottom: 1px solid var(--vscode-panel-border, #333);
  flex-shrink: 0;
  min-height: 22px;
  line-height: 16px;
}

/* ── Results scroll area ── */
.results {
  flex: 1;
  overflow-y: auto;
  padding: 4px 0 24px;
}

/* ── Session group ── */
.session-group { margin-bottom: 1px; }

.session-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px 5px;
  background: var(--vscode-sideBarSectionHeader-background, rgba(128,128,128,0.08));
  border-left: 3px solid var(--vscode-activityBarBadge-background, #0078d4);
  cursor: pointer;
  user-select: none;
}
.session-header:hover { background: var(--vscode-list-hoverBackground); }

.session-toggle {
  font-size: 10px;
  color: var(--vscode-descriptionForeground);
  flex-shrink: 0;
  width: 12px;
}
.session-meta { flex: 1; min-width: 0; }
.session-title {
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.session-subtitle {
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 1px;
}
.session-date {
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
  white-space: nowrap;
  flex-shrink: 0;
}
.badge {
  display: inline-block;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
  font-size: 10px;
  padding: 0 5px;
  border-radius: 8px;
  margin-left: 5px;
  vertical-align: middle;
  font-weight: 400;
}

.turns-container { }
.turns-container.collapsed { display: none; }

/* ── Turn item ── */
.turn-item {
  padding: 7px 12px 7px 28px;
  border-bottom: 1px solid var(--vscode-list-inactiveSelectionBackground, rgba(128,128,128,0.1));
}
.turn-item:last-child { border-bottom: none; }

.turn-header {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-bottom: 4px;
  min-width: 0;
}
.turn-role {
  display: inline-block;
  font-size: 10px;
  font-weight: 700;
  padding: 1px 5px;
  border-radius: 2px;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  flex-shrink: 0;
}
.turn-role.user {
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
}
.turn-role.assistant {
  background: var(--vscode-statusBarItem-activeBackground, #0078d4);
  color: #fff;
}
.turn-session-info {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex: 1;
  overflow: hidden;
}
.turn-folder {
  font-size: 11px;
  font-weight: 600;
  color: var(--vscode-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 160px;
  flex-shrink: 0;
}
.turn-sep {
  font-size: 10px;
  color: var(--vscode-descriptionForeground);
  opacity: 0.5;
  flex-shrink: 0;
}
.turn-session-name {
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.turn-snippet {
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  overflow: hidden;
  max-height: 110px;
  position: relative;
}
.turn-snippet.expanded { max-height: none; }
.turn-snippet mark {
  background: var(--vscode-editor-findMatchHighlightBackground, rgba(255,200,0,0.35));
  color: inherit;
  border-radius: 2px;
  padding: 0 1px;
}

.turn-actions {
  display: flex;
  gap: 5px;
  margin-top: 5px;
}
.action-btn {
  font-size: 11px;
  padding: 1px 7px;
  background: transparent;
  color: var(--vscode-textLink-foreground);
  border: 1px solid var(--vscode-textLink-foreground);
  border-radius: 2px;
  cursor: pointer;
  font-family: inherit;
}
.action-btn:hover {
  background: var(--vscode-textLink-foreground);
  color: var(--vscode-button-foreground, #fff);
}

/* ── Empty / loading / error states ── */
.state-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 48px 24px;
  color: var(--vscode-descriptionForeground);
  text-align: center;
  gap: 10px;
}
.state-icon { font-size: 28px; opacity: 0.5; }
.state-msg { font-size: 13px; }

.spinner {
  width: 18px; height: 18px;
  border: 2px solid var(--vscode-descriptionForeground);
  border-top-color: var(--vscode-focusBorder, #0078d4);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

.error-box {
  margin: 10px 12px;
  padding: 10px 12px;
  background: var(--vscode-inputValidation-errorBackground);
  border: 1px solid var(--vscode-inputValidation-errorBorder);
  border-radius: 3px;
  font-size: 12px;
  color: var(--vscode-errorForeground);
  white-space: pre-wrap;
}

/* ── Toast ── */
.toast {
  position: fixed;
  bottom: 14px; right: 14px;
  background: var(--vscode-notificationCenter-border, #444);
  color: var(--vscode-notifications-foreground, #ccc);
  padding: 5px 12px;
  border-radius: 3px;
  font-size: 12px;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.2s;
}
.toast.show { opacity: 1; }
</style>
</head>
<body>
<div class="search-header">
  <div class="search-row">
    <input id="searchInput" type="text" placeholder="Search Copilot sessions…" autocomplete="off" spellcheck="false">
    <button class="btn" id="refreshBtn" title="Re-read the database from disk to pick up new sessions">Refresh DB</button>
  </div>
</div>
<div class="status-bar" id="statusBar"></div>
<div class="results" id="results">
  <div class="state-box"><div class="state-icon">💬</div><div class="state-msg">Type to search your Copilot chat history</div></div>
</div>
<div class="toast" id="toast">Copied to clipboard</div>

<script nonce="${n}">
const vscode = acquireVsCodeApi();
const $input   = document.getElementById('searchInput');
const $results = document.getElementById('results');
const $status  = document.getElementById('statusBar');
const $refresh = document.getElementById('refreshBtn');
const $toast   = document.getElementById('toast');

// content keyed by "sessionId|turnIndex|role" for copy buttons
let contentMap = {};
let debounceTimer = null;
let lastQuery = '';

// ── Input handling ────────────────────────────────────────────────────────────
$input.addEventListener('input', () => {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    const q = $input.value;
    if (q !== lastQuery) { lastQuery = q; send('search', q); }
  }, 300);
});

$input.addEventListener('keydown', e => {
  if (e.key === 'Escape') { $input.value = ''; lastQuery = ''; send('search', ''); }
});

$refresh.addEventListener('click', () => {
  vscode.postMessage({ type: 'refresh', query: $input.value });
  $status.textContent = 'Refreshing…';
});

function send(type, query) {
  vscode.postMessage({ type, query });
}

// ── Messages from extension ───────────────────────────────────────────────────
window.addEventListener('message', e => {
  const m = e.data;
  if (m.type === 'loading') { showLoading(); }
  else if (m.type === 'results') { showResults(m.data, m.query); }
  else if (m.type === 'error')   { showError(m.message); }
});

// ── Render: loading ───────────────────────────────────────────────────────────
function showLoading() {
  $status.textContent = 'Searching…';
  $results.innerHTML = '<div class="state-box"><div class="spinner"></div></div>';
}

// ── Render: error ─────────────────────────────────────────────────────────────
function showError(msg) {
  $status.textContent = '';
  $results.innerHTML = '<div class="error-box">' + esc(msg) + '</div>';
}

// ── Render: results ───────────────────────────────────────────────────────────
function showResults(turns, query) {
  contentMap = {};

  if (!turns || turns.length === 0) {
    $status.textContent = query ? 'No results.' : '';
    $results.innerHTML = '<div class="state-box"><div class="state-icon">' +
      (query ? '🔍' : '💬') + '</div><div class="state-msg">' +
      (query ? 'No results for <strong>' + esc(query) + '</strong>' : 'Type to search your Copilot chat history') +
      '</div></div>';
    return;
  }

  // Group turns by session
  const sessionMap = new Map();
  for (const t of turns) {
    if (!sessionMap.has(t.sessionId)) {
      sessionMap.set(t.sessionId, { meta: t, turns: [] });
    }
    sessionMap.get(t.sessionId).turns.push(t);
  }

  const sc = sessionMap.size;
  $status.textContent = query
    ? turns.length + ' match' + (turns.length !== 1 ? 'es' : '') +
      ' across ' + sc + ' session' + (sc !== 1 ? 's' : '')
    : 'Recent — ' + turns.length + ' turn' + (turns.length !== 1 ? 's' : '') +
      ' from ' + sc + ' session' + (sc !== 1 ? 's' : '');

  let html = '';
  for (const [, grp] of sessionMap) {
    html += renderSession(grp.meta, grp.turns, query);
  }
  $results.innerHTML = html;
  attachListeners();
}

// ── Session card ──────────────────────────────────────────────────────────────
function renderSession(meta, turns, query) {
  const repo   = basename(meta.sessionRepository);
  const branch = meta.sessionBranch;
  const title  = meta.sessionSummary ||
    (repo ? repo + (branch ? ' (' + branch + ')' : '') : 'Chat Session');
  const sub = [repo, branch].filter(Boolean).join(' · ') || meta.sessionCwd || '';
  const date = relDate(meta.sessionUpdatedAt || meta.sessionCreatedAt);
  const matchCount = turns.length;

  let turnsHtml = '';
  for (const t of turns) {
    if (t.userMessage)       turnsHtml += renderTurn(t, 'user',      t.userMessage,      query);
    if (t.assistantResponse) turnsHtml += renderTurn(t, 'assistant', t.assistantResponse, query);
  }

  return '<div class="session-group">' +
    '<div class="session-header">' +
    '<div class="session-toggle">&#9660;</div>' +
    '<div class="session-meta">' +
    '<div class="session-title">' + esc(title) + '<span class="badge">' + matchCount + '</span></div>' +
    (sub ? '<div class="session-subtitle">' + esc(sub) + '</div>' : '') +
    '</div>' +
    '<div class="session-date">' + esc(date) + '</div>' +
    '</div>' +
    '<div class="turns-container">' + turnsHtml + '</div>' +
    '</div>';
}

// ── Turn row ──────────────────────────────────────────────────────────────────
function renderTurn(turn, role, content, query) {
  if (!content) return '';
  const key = turn.sessionId + '|' + turn.turnIndex + '|' + role;
  contentMap[key] = content;

  const snippet  = extractSnippet(content, query, 280);
  const rendered = query ? highlight(snippet, query) : esc(snippet);
  const isLong   = content.length > 280;

  var folder = basename(turn.sessionCwd || turn.sessionRepository || '');
  // sessionSummary is now either the AI title (preferred) or the raw first-line fallback
  var sessionName = turn.sessionSummary || '';

  return '<div class="turn-item">' +
    '<div class="turn-header">' +
    '<span class="turn-role ' + role + '">' + (role === 'user' ? 'You' : 'Copilot') + '</span>' +
    '<div class="turn-session-info">' +
    (folder ? '<span class="turn-folder" title="' + escAttr(turn.sessionCwd || '') + '">' + esc(folder) + '</span>' : '') +
    (folder && sessionName ? '<span class="turn-sep">›</span>' : '') +
    (sessionName ? '<span class="turn-session-name" title="' + escAttr(sessionName) + '">' + esc(sessionName) + '</span>' : '') +
    '</div>' +
    '</div>' +
    '<div class="turn-snippet" data-full="' + escAttr(content) + '">' + rendered + '</div>' +
    '<div class="turn-actions">' +
    (isLong ? '<button class="action-btn expand-btn">Show more</button>' : '') +
    '<button class="action-btn copy-btn" data-key="' + escAttr(key) + '">Copy</button>' +
    '</div>' +
    '</div>';
}

// ── Event delegation ──────────────────────────────────────────────────────────
function attachListeners() {
  // Session collapse/expand
  $results.querySelectorAll('.session-header').forEach(h => {
    h.addEventListener('click', () => {
      const c = h.nextElementSibling;
      if (c) {
        c.classList.toggle('collapsed');
        const tog = h.querySelector('.session-toggle');
        if (tog) tog.textContent = c.classList.contains('collapsed') ? '▶' : '▼';
      }
    });
  });

  // Expand snippet
  $results.querySelectorAll('.expand-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const snippet = btn.closest('.turn-item').querySelector('.turn-snippet');
      if (snippet) {
        const expanding = !snippet.classList.contains('expanded');
        snippet.classList.toggle('expanded');
        if (expanding) {
          snippet.innerHTML = highlight(snippet.dataset.full || '', lastQuery) || esc(snippet.dataset.full || '');
        } else {
          const short = extractSnippet(snippet.dataset.full || '', lastQuery, 280);
          snippet.innerHTML = lastQuery ? highlight(short, lastQuery) : esc(short);
        }
        btn.textContent = snippet.classList.contains('expanded') ? 'Show less' : 'Show more';
      }
    });
  });

  // Copy
  $results.querySelectorAll('.copy-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const text = contentMap[btn.dataset.key] || '';
      vscode.postMessage({ type: 'copy', text });
      showToast();
    });
  });
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function extractSnippet(text, query, maxLen) {
  if (!text) return '';
  if (!query) return text.slice(0, maxLen);
  const lo  = text.toLowerCase();
  const qlo = query.toLowerCase();
  const idx = lo.indexOf(qlo);
  if (idx === -1) return text.slice(0, maxLen);
  const start = Math.max(0, idx - 60);
  const end   = Math.min(text.length, idx + query.length + 160);
  let s = text.slice(start, end);
  if (start > 0) s = '…' + s;
  if (end < text.length) s += '…';
  return s;
}

// Highlight query in raw text, HTML-escaping each segment
function highlight(rawText, rawQuery) {
  if (!rawQuery || !rawText) return esc(rawText);
  const lo = rawText.toLowerCase();
  const qlo = rawQuery.toLowerCase();
  var result = '';
  var idx = 0;
  var pos;
  while ((pos = lo.indexOf(qlo, idx)) !== -1) {
    result += esc(rawText.slice(idx, pos)) +
      '<mark>' + esc(rawText.slice(pos, pos + rawQuery.length)) + '</mark>';
    idx = pos + rawQuery.length;
  }
  result += esc(rawText.slice(idx));
  return result;
}

function esc(s) {
  if (!s) return '';
  return String(s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function escAttr(s) {
  if (!s) return '';
  return String(s).replace(/&/g,'&amp;').replace(/"/g,'&quot;');
}
function basename(p) {
  if (!p) return '';
  // Split on both forward-slash and backslash (backslash via charCode to avoid template literal escaping)
  var bs = String.fromCharCode(92);
  var segs = p.replace(new RegExp(bs + bs, 'g'), '/').split('/');
  return segs[segs.length - 1] || p;
}

function relDate(iso) {
  if (!iso) return '';
  try {
    const d   = new Date(iso);
    const now = new Date();
    const ms  = now - d;
    if (ms < 60000)        return 'just now';
    if (ms < 3600000)      return Math.floor(ms/60000)  + 'm ago';
    if (ms < 86400000)     return Math.floor(ms/3600000) + 'h ago';
    if (ms < 7*86400000)   return Math.floor(ms/86400000) + 'd ago';
    const opts = { month: 'short', day: 'numeric' };
    if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString(undefined, opts);
  } catch { return iso; }
}

let toastTimer = null;
function showToast() {
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), 2000);
}
</script>
</body>
</html>`;
}
