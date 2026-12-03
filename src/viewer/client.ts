/**
 * SessionDock v0.2.0 离线 Web 工作台前端脚本 (Offline Session Workbench Client)
 *
 * 主要特性：
 * 1. 左侧双模式导航：默认按项目折叠分组（Projects 树形视图，懒加载 `/api/sessions?projectExact=...`）
 *    与扁平时间线（Timeline 视图）一键切换，支持 `/` 快速聚焦搜索、`Esc` 清空与 Expand/Collapse all；
 * 2. Dark / Light 双主题切换（持久化至 `localStorage`）；
 * 3. 基于 marked + highlight.js（14 种常用语言）+ DOMPurify 安全渲染 GFM Markdown、代码高亮与一键 Copy；
 * 4. 居中阅读容器、Project 面包屑 + Git 分支/提交徽章、可折叠工具徽章、支持 Copy 与 Markdown/Raw 切换的 Artifacts；
 * 5. 以 `${agent}::${id}` 标识选中态与 50 条 LRU 缓存，全链路 `AbortController` + 请求序号防异步竞态；
 * 6. 对 DSH 会话在前端渲染前通过 `cleanDshTurns()` 做纵深清洗防御，确保不展示思考过程与系统注入。
 */

import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { Marked } from 'marked';
import { cleanDshTurns } from '../utils/dsh-clean.ts';

// 按需注册 14 种高频编程语言，控制离线包体大小同时覆盖主流开发场景
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('python', python);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('json', json);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('go', go);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('css', css);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('diff', diff);

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
});

type SidebarMode = 'projects' | 'timeline';
type ViewMode = 'conversation' | 'resume_pack' | 'compact' | 'raw' | 'json';
type ApiMode = 'full' | 'compact' | 'resume_pack' | 'json';
type ToastKind = 'info' | 'success' | 'error';
type ThemeName = 'dark' | 'light';

interface SessionTurn {
  role: 'user' | 'assistant' | string;
  timestamp?: string;
  text?: string;
  tools?: string[];
}

interface SessionArtifact {
  name?: string;
  content?: string;
}

interface SessionSummary {
  id: string;
  agent: string;
  title?: string;
  machine?: string;
  project?: string;
  git_branch?: string;
  git_commit?: string;
  created_at?: string;
  updated_at?: string;
  turn_count?: number;
  preview?: string;
  snippet?: string;
  relPath?: string;
}

interface SessionDetail extends SessionSummary {
  mode: ApiMode;
  content: string;
  turns?: SessionTurn[];
  artifacts?: SessionArtifact[];
  model?: string;
  git?: { branch?: string; commit?: string };
}

interface ProjectGroupSummary {
  project: string;
  displayName: string;
  sessionCount: number;
  totalTurns: number;
  latestUpdatedAt: string;
  agents: string[];
  machines: string[];
  gitBranch: string;
}

interface VaultFacets {
  agents: string[];
  machines: string[];
  projects: string[];
}

interface ProjectsApiResponse {
  projects?: ProjectGroupSummary[];
  totalSessions?: number;
  facets?: Partial<VaultFacets>;
  vaultDir?: string;
  error?: string;
}

interface SessionsApiResponse {
  sessions?: SessionSummary[];
  total?: number;
  offset?: number;
  limit?: number;
  facets?: Partial<VaultFacets>;
  vaultDir?: string;
  error?: string;
}

interface SessionDetailApiResponse {
  session?: SessionDetail;
  error?: string;
}

interface SyncApiResponse {
  summary?: string;
  exported?: { written?: number; updated?: number };
  indexed?: { count?: number };
  warnings?: string[];
  error?: string;
}

interface SessionRef {
  agent: string;
  id: string;
}

/** 单个项目手风琴分组的懒加载子会话状态 */
interface ProjectChildrenState {
  sessions: SessionSummary[];
  total: number;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  reqSeq: number;
  abortController: AbortController | null;
}

/**
 * 内存 LRU 缓存：利用 Map 的插入顺序维护 O(1) 访问提升与最久未使用淘汰。
 */
class LruCache<K, V> {
  private readonly maxEntries: number;
  private readonly store = new Map<K, V>();

  constructor(maxEntries: number) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(key: K): V | undefined {
    const val = this.store.get(key);
    if (val === undefined) return undefined;
    this.store.delete(key);
    this.store.set(key, val);
    return val;
  }

  set(key: K, value: V): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    }
    this.store.set(key, value);
    while (this.store.size > this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest === undefined) break;
      this.store.delete(oldest);
    }
  }

  clear(): void {
    this.store.clear();
  }
}

const TIMELINE_PAGE_SIZE = 50;
const PROJECT_PAGE_SIZE = 30;
const THEME_STORAGE_KEY = 'session-dock:theme';
const DEFAULT_AGENTS = ['antigravity', 'dsh', 'claude', 'codex'];

interface WorkbenchState {
  theme: ThemeName;
  sidebarMode: SidebarMode;
  vaultDir: string;
  facets: VaultFacets;
  // Projects 分组模式状态
  projects: ProjectGroupSummary[];
  totalProjectSessions: number;
  expandedProjects: Set<string>;
  projectChildren: Map<string, ProjectChildrenState>;
  hasInitializedAutoSelect: boolean;
  // Timeline 模式状态
  timelineSessions: SessionSummary[];
  timelineTotal: number;
  // 当前选中与详情态
  selectedKey: string | null;
  selectedRef: SessionRef | null;
  viewMode: ViewMode;
  activeSession: SessionDetail | null;
  cache: LruCache<string, SessionDetail>;
  // 定时器与并发竞态守卫
  searchTimer: number | null;
  toastTimer: number | null;
  sidebarAbortController: AbortController | null;
  sidebarRequestSeq: number;
  detailAbortController: AbortController | null;
  detailRequestSeq: number;
  isSyncing: boolean;
}

const state: WorkbenchState = {
  theme: 'dark',
  sidebarMode: 'projects',
  vaultDir: '',
  facets: {
    agents: [...DEFAULT_AGENTS],
    machines: [],
    projects: [],
  },
  projects: [],
  totalProjectSessions: 0,
  expandedProjects: new Set<string>(),
  projectChildren: new Map<string, ProjectChildrenState>(),
  hasInitializedAutoSelect: false,
  timelineSessions: [],
  timelineTotal: 0,
  selectedKey: null,
  selectedRef: null,
  viewMode: 'conversation',
  activeSession: null,
  cache: new LruCache<string, SessionDetail>(50),
  searchTimer: null,
  toastTimer: null,
  sidebarAbortController: null,
  sidebarRequestSeq: 0,
  detailAbortController: null,
  detailRequestSeq: 0,
  isSyncing: false,
};

function requireElement<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`SessionDock UI element #${id} not found.`);
  }
  return node as T;
}

const el = {
  vaultPathPill: requireElement<HTMLSpanElement>('vaultPathPill'),
  themeToggleBtn: requireElement<HTMLButtonElement>('themeToggleBtn'),
  themeIconSun: requireElement<HTMLElement>('themeIconSun'),
  themeIconMoon: requireElement<HTMLElement>('themeIconMoon'),
  syncLocalBtn: requireElement<HTMLButtonElement>('syncLocalBtn'),
  syncPullBtn: requireElement<HTMLButtonElement>('syncPullBtn'),
  syncPushBtn: requireElement<HTMLButtonElement>('syncPushBtn'),
  searchInput: requireElement<HTMLInputElement>('searchInput'),
  modeProjectsBtn: requireElement<HTMLButtonElement>('modeProjectsBtn'),
  modeTimelineBtn: requireElement<HTMLButtonElement>('modeTimelineBtn'),
  agentFilter: requireElement<HTMLSelectElement>('agentFilter'),
  machineFilter: requireElement<HTMLSelectElement>('machineFilter'),
  sessionCountText: requireElement<HTMLSpanElement>('sessionCountText'),
  expandToggleBtn: requireElement<HTMLButtonElement>('expandToggleBtn'),
  statusText: requireElement<HTMLSpanElement>('statusText'),
  sessionList: requireElement<HTMLDivElement>('sessionList'),
  loadMoreWrap: requireElement<HTMLDivElement>('loadMoreWrap'),
  loadMoreBtn: requireElement<HTMLButtonElement>('loadMoreBtn'),
  detailPane: requireElement<HTMLElement>('detailPane'),
  toast: requireElement<HTMLDivElement>('toast'),
};

type IconName =
  | 'chevron'
  | 'folder'
  | 'gitBranch'
  | 'copy'
  | 'check'
  | 'tools'
  | 'artifact'
  | 'dock';

/** 安全构造内联 SVG 图标（纯 DOM API，无外部请求与 HTML 拼接风险） */
function createSvgIcon(name: IconName, className = 'icon-svg'): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', className);

  const add = (tag: string, attrs: Record<string, string>) => {
    const elem = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) {
      elem.setAttribute(k, v);
    }
    svg.appendChild(elem);
  };

  switch (name) {
    case 'chevron':
      add('polyline', { points: '9 18 15 12 9 6' });
      break;
    case 'folder':
      add('path', {
        d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
      });
      break;
    case 'gitBranch':
      add('line', { x1: '6', y1: '3', x2: '6', y2: '15' });
      add('circle', { cx: '18', cy: '6', r: '3' });
      add('circle', { cx: '6', cy: '18', r: '3' });
      add('path', { d: 'M18 9a9 9 0 0 1-9 9' });
      break;
    case 'copy':
      add('rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' });
      add('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' });
      break;
    case 'check':
      add('polyline', { points: '20 6 9 17 4 12' });
      break;
    case 'tools':
      add('path', {
        d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z',
      });
      break;
    case 'artifact':
      add('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z' });
      add('polyline', { points: '14 2 14 8 20 8' });
      break;
    case 'dock':
      add('rect', { x: '3', y: '4', width: '18', height: '5', rx: '2' });
      add('path', {
        d: 'M5 13h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2Z',
      });
      break;
  }

  return svg;
}

function applyTheme(theme: ThemeName): void {
  state.theme = theme;
  document.documentElement.dataset.theme = theme;
  // Dark 模式下显示太阳图标提示切亮色，Light 模式下显示月亮图标提示切暗色
  el.themeIconSun.style.display = theme === 'dark' ? '' : 'none';
  el.themeIconMoon.style.display = theme === 'light' ? '' : 'none';
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // 隐私模式可能禁用 localStorage
  }
}

function initTheme(): void {
  let saved: ThemeName = 'dark';
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark') {
      saved = raw;
    }
  } catch {
    // 忽略读取异常
  }
  applyTheme(saved);
}

function makeSessionKey(agent: string, id: string): string {
  return `${agent}::${id}`;
}

function makeCacheKey(agent: string, id: string, apiMode: ApiMode): string {
  return `${agent}::${id}::${apiMode}`;
}

function showToast(message: string, kind: ToastKind = 'info'): void {
  if (state.toastTimer !== null) {
    window.clearTimeout(state.toastTimer);
  }
  el.toast.textContent = message;
  el.toast.className = `toast show ${kind}`;
  state.toastTimer = window.setTimeout(() => {
    el.toast.className = 'toast';
  }, 3800);
}

function formatFullDate(iso?: string): string {
  if (!iso) return 'Unknown time';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** 格式化相对时间（如 5m ago / 2h ago / 3d ago / Nov 28），鼠标悬浮显示完整时间 */
function formatRelativeTime(iso?: string): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return String(iso);
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 7 * 86400) return `${Math.floor(diffSec / 86400)}d ago`;
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

function deriveProjectDisplayName(project?: string): string {
  if (!project || !project.trim()) return 'Unassigned';
  const normalized = String(project).replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : normalized;
}

function agentBadgeClass(agent?: string): string {
  const normalized = String(agent || '').toLowerCase();
  if (DEFAULT_AGENTS.includes(normalized)) {
    return `badge badge-agent-${normalized}`;
  }
  return 'badge';
}

function agentDotClass(agent?: string): string {
  const normalized = String(agent || '').toLowerCase();
  if (DEFAULT_AGENTS.includes(normalized)) {
    return `agent-dot agent-dot-${normalized}`;
  }
  return 'agent-dot';
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === 'AbortError'
    : Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

function populateSelect(
  selectEl: HTMLSelectElement,
  allLabel: string,
  values: string[],
): void {
  const current = selectEl.value;
  const uniqueSet = new Set(values.filter(Boolean));
  if (current) uniqueSet.add(current);
  const sorted = Array.from(uniqueSet).sort((a, b) => a.localeCompare(b));

  selectEl.replaceChildren();
  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = allLabel;
  selectEl.appendChild(allOpt);

  for (const val of sorted) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = val;
    selectEl.appendChild(opt);
  }
  selectEl.value = current;
}

function syncFilterOptions(facets?: Partial<VaultFacets>): void {
  const agents = new Set<string>(DEFAULT_AGENTS);
  const machines = new Set<string>(state.facets.machines);
  const projects = new Set<string>(state.facets.projects);

  if (facets) {
    if (Array.isArray(facets.agents)) {
      for (const a of facets.agents) if (a) agents.add(a);
    }
    if (Array.isArray(facets.machines)) {
      machines.clear();
      for (const m of facets.machines) if (m) machines.add(m);
    }
    if (Array.isArray(facets.projects)) {
      projects.clear();
      for (const p of facets.projects) if (p) projects.add(p);
    }
  }

  state.facets = {
    agents: Array.from(agents),
    machines: Array.from(machines),
    projects: Array.from(projects),
  };

  populateSelect(el.agentFilter, 'All Agents', state.facets.agents);
  populateSelect(el.machineFilter, 'All Machines', state.facets.machines);
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // 回退至 textarea + execCommand
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  document.execCommand('copy');
  document.body.removeChild(ta);
}

/**
 * 安全渲染 GFM Markdown（marked -> DOMPurify -> highlight.js），并为每个代码块添加语言栏与 Copy 按钮。
 */
function renderMarkdownElement(markdownText: string): HTMLDivElement {
  const container = document.createElement('div');
  container.className = 'markdown-body';

  const rawHtml = markedInstance.parse(String(markdownText || ''), { async: false });
  const cleanHtml = DOMPurify.sanitize(typeof rawHtml === 'string' ? rawHtml : '', {
    USE_PROFILES: { html: true },
  });
  container.innerHTML = cleanHtml;

  for (const link of Array.from(container.querySelectorAll('a[href]'))) {
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
  }

  for (const pre of Array.from(container.querySelectorAll('pre'))) {
    const codeEl = pre.querySelector('code');
    const rawCode = (codeEl?.textContent ?? pre.textContent ?? '').replace(/\n$/, '');
    let detectedLang = '';

    if (codeEl) {
      const langClass = Array.from(codeEl.classList).find((cls) => cls.startsWith('language-'));
      if (langClass) {
        detectedLang = langClass.slice('language-'.length).trim().toLowerCase();
      }

      if (detectedLang && hljs.getLanguage(detectedLang)) {
        try {
          const highlighted = hljs.highlight(rawCode, {
            language: detectedLang,
            ignoreIllegals: true,
          });
          codeEl.innerHTML = DOMPurify.sanitize(highlighted.value, {
            ALLOWED_TAGS: ['span'],
            ALLOWED_ATTR: ['class'],
          });
          codeEl.classList.add('hljs');
        } catch {
          codeEl.textContent = rawCode;
        }
      }
    }

    const wrap = document.createElement('div');
    wrap.className = 'code-block-wrap';

    const header = document.createElement('div');
    header.className = 'code-block-header';

    const langLabel = document.createElement('span');
    langLabel.className = 'code-block-lang';
    langLabel.textContent = detectedLang || 'text';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'code-copy-btn';
    const copyLabel = document.createElement('span');
    copyLabel.textContent = 'Copy';
    copyBtn.appendChild(createSvgIcon('copy'));
    copyBtn.appendChild(copyLabel);
    copyBtn.addEventListener('click', async () => {
      try {
        await copyTextToClipboard(rawCode);
        copyBtn.replaceChildren(createSvgIcon('check'), document.createTextNode('Copied'));
        window.setTimeout(() => {
          copyBtn.replaceChildren(createSvgIcon('copy'), copyLabel);
        }, 1500);
      } catch (err) {
        showToast(errorMessage(err, 'Failed to copy code block'), 'error');
      }
    });

    header.appendChild(langLabel);
    header.appendChild(copyBtn);

    const parent = pre.parentNode;
    if (parent) {
      parent.insertBefore(wrap, pre);
      wrap.appendChild(header);
      wrap.appendChild(pre);
    }
  }

  return container;
}

function getOrCreateProjectChildren(projectKey: string): ProjectChildrenState {
  let entry = state.projectChildren.get(projectKey);
  if (!entry) {
    entry = {
      sessions: [],
      total: 0,
      loaded: false,
      loading: false,
      error: null,
      reqSeq: 0,
      abortController: null,
    };
    state.projectChildren.set(projectKey, entry);
  }
  return entry;
}

function abortAllProjectChildrenRequests(): void {
  for (const child of state.projectChildren.values()) {
    if (child.abortController) {
      child.abortController.abort();
      child.abortController = null;
    }
  }
}

function buildFilterParams(): URLSearchParams {
  const params = new URLSearchParams();
  const q = el.searchInput.value.trim();
  const agent = el.agentFilter.value;
  const machine = el.machineFilter.value;
  if (q) params.set('q', q);
  if (agent) params.set('agent', agent);
  if (machine) params.set('machine', machine);
  return params;
}

/**
 * 渲染单条会话卡片（复用于 Projects 树节点与 Timeline 列表）
 */
function createSessionRowElement(s: SessionSummary, options: { timeline?: boolean } = {}): HTMLButtonElement {
  const key = makeSessionKey(s.agent, s.id);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `session-item${options.timeline ? ' timeline-card' : ''}${key === state.selectedKey ? ' active' : ''}`;
  btn.addEventListener('click', () => {
    void selectSession({ agent: s.agent, id: s.id });
  });

  const top = document.createElement('div');
  top.className = 'session-item-top';

  const title = document.createElement('span');
  title.className = 'session-item-title';
  title.textContent = s.title || s.id;
  title.title = s.title || s.id;

  const agentBadge = document.createElement('span');
  agentBadge.className = agentBadgeClass(s.agent);
  agentBadge.textContent = s.agent || 'unknown';

  top.appendChild(title);
  top.appendChild(agentBadge);
  btn.appendChild(top);

  const meta = document.createElement('div');
  meta.className = 'session-item-meta';

  if (options.timeline) {
    const projBadge = document.createElement('span');
    projBadge.className = 'git-chip';
    projBadge.textContent = deriveProjectDisplayName(s.project);
    projBadge.title = s.project || 'Unassigned';
    meta.appendChild(projBadge);
  }

  const metaText = document.createElement('span');
  const turnsLabel = `${s.turn_count ?? 0}t`;
  const relTime = formatRelativeTime(s.updated_at);
  metaText.textContent = [s.machine || 'local', turnsLabel, relTime].join(' · ');
  metaText.title = formatFullDate(s.updated_at);
  meta.appendChild(metaText);
  btn.appendChild(meta);

  const hasSearch = el.searchInput.value.trim().length > 0;
  if ((hasSearch && s.snippet) || (options.timeline && (s.snippet || s.preview))) {
    const snip = document.createElement('div');
    snip.className = 'session-snippet';
    snip.textContent = s.snippet || s.preview || '';
    btn.appendChild(snip);
  }

  return btn;
}

function updateExpandToggleLabel(): void {
  if (state.sidebarMode !== 'projects' || state.projects.length === 0) {
    el.expandToggleBtn.style.display = 'none';
    return;
  }
  el.expandToggleBtn.style.display = '';
  const allExpanded = state.projects.every((p) => state.expandedProjects.has(p.project));
  el.expandToggleBtn.textContent = allExpanded ? 'Collapse all' : 'Expand all';
}

function renderProjectsSidebar(): void {
  el.sessionList.replaceChildren();
  el.loadMoreWrap.classList.remove('visible');

  const projCount = state.projects.length;
  el.sessionCountText.textContent = `${projCount} project${projCount === 1 ? '' : 's'} · ${state.totalProjectSessions} session${state.totalProjectSessions === 1 ? '' : 's'}`;
  updateExpandToggleLabel();

  if (projCount === 0) {
    const empty = document.createElement('div');
    empty.style.padding = '24px 12px';
    empty.style.color = 'var(--text-muted)';
    empty.style.fontSize = '13px';
    empty.textContent = 'No matching projects or sessions found.';
    el.sessionList.appendChild(empty);
    return;
  }

  for (const group of state.projects) {
    const isExpanded = state.expandedProjects.has(group.project);
    const card = document.createElement('section');
    card.className = `project-group${isExpanded ? ' expanded' : ''}`;

    const headerBtn = document.createElement('button');
    headerBtn.type = 'button';
    headerBtn.className = 'project-header';
    headerBtn.setAttribute('aria-expanded', String(isExpanded));
    headerBtn.addEventListener('click', () => {
      void toggleProjectGroup(group.project);
    });

    // 第一行：展开箭头 + 文件夹图标 + 项目名 + 会话数量徽章
    const topRow = document.createElement('div');
    topRow.className = 'project-header-top';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'project-title-wrap';
    titleWrap.appendChild(createSvgIcon('chevron', 'icon-svg project-chevron'));
    titleWrap.appendChild(createSvgIcon('folder', 'icon-svg project-folder-icon'));

    const nameEl = document.createElement('span');
    nameEl.className = 'project-name';
    nameEl.textContent = group.displayName || deriveProjectDisplayName(group.project);
    nameEl.title = group.project || 'Unassigned';
    titleWrap.appendChild(nameEl);

    const countPill = document.createElement('span');
    countPill.className = 'project-count-pill';
    countPill.textContent = String(group.sessionCount);

    topRow.appendChild(titleWrap);
    topRow.appendChild(countPill);
    headerBtn.appendChild(topRow);

    // 第二行：完整路径（截断+悬浮提示） + Git 分支标签
    const pathRow = document.createElement('div');
    pathRow.className = 'project-path-row';

    const pathEl = document.createElement('span');
    pathEl.className = 'project-path';
    pathEl.textContent = group.project || 'Unassigned project path';
    pathEl.title = group.project || 'Unassigned';
    pathRow.appendChild(pathEl);

    if (group.gitBranch) {
      const gitChip = document.createElement('span');
      gitChip.className = 'git-chip';
      gitChip.title = `Git branch: ${group.gitBranch}`;
      gitChip.appendChild(createSvgIcon('gitBranch'));
      const bText = document.createElement('span');
      bText.textContent = group.gitBranch;
      gitChip.appendChild(bText);
      pathRow.appendChild(gitChip);
    }
    headerBtn.appendChild(pathRow);

    // 第三行：活跃 Agent 圆点 + 相对更新时间
    const footerRow = document.createElement('div');
    footerRow.className = 'project-footer-row';

    const dotsWrap = document.createElement('div');
    dotsWrap.className = 'agent-dots';
    for (const ag of group.agents || []) {
      const pill = document.createElement('span');
      pill.className = 'agent-dot-pill';
      const dot = document.createElement('span');
      dot.className = agentDotClass(ag);
      pill.appendChild(dot);
      pill.appendChild(document.createTextNode(ag));
      dotsWrap.appendChild(pill);
    }

    const timeEl = document.createElement('span');
    timeEl.textContent = formatRelativeTime(group.latestUpdatedAt);
    timeEl.title = formatFullDate(group.latestUpdatedAt);

    footerRow.appendChild(dotsWrap);
    footerRow.appendChild(timeEl);
    headerBtn.appendChild(footerRow);

    card.appendChild(headerBtn);

    // 展开态：渲染带左侧树形竖线的嵌套会话列表
    if (isExpanded) {
      const childrenWrap = document.createElement('div');
      childrenWrap.className = 'project-children';
      const childState = getOrCreateProjectChildren(group.project);

      if (childState.loading && !childState.loaded) {
        const loading = document.createElement('div');
        loading.className = 'project-children-status';
        loading.textContent = 'Loading sessions...';
        childrenWrap.appendChild(loading);
      } else if (childState.error) {
        const errDiv = document.createElement('div');
        errDiv.className = 'project-children-status';
        errDiv.style.color = 'var(--danger)';
        errDiv.textContent = childState.error;
        childrenWrap.appendChild(errDiv);
      } else if (childState.sessions.length === 0) {
        const none = document.createElement('div');
        none.className = 'project-children-status';
        none.textContent = 'No sessions in this project.';
        childrenWrap.appendChild(none);
      } else {
        for (const s of childState.sessions) {
          childrenWrap.appendChild(createSessionRowElement(s, { timeline: false }));
        }
        if (childState.sessions.length < childState.total) {
          const moreBtn = document.createElement('button');
          moreBtn.type = 'button';
          moreBtn.className = 'btn project-load-more';
          moreBtn.disabled = childState.loading;
          moreBtn.textContent = childState.loading
            ? 'Loading...'
            : `Load more (${childState.sessions.length} of ${childState.total})`;
          moreBtn.addEventListener('click', () => {
            void loadProjectSessions(group.project, { append: true });
          });
          childrenWrap.appendChild(moreBtn);
        }
      }

      card.appendChild(childrenWrap);
    }

    el.sessionList.appendChild(card);
  }
}

function renderTimelineSidebar(): void {
  el.sessionList.replaceChildren();
  updateExpandToggleLabel();

  const shown = state.timelineSessions.length;
  el.sessionCountText.textContent =
    state.timelineTotal > shown
      ? `${shown} of ${state.timelineTotal} sessions`
      : `${shown} session${shown === 1 ? '' : 's'}`;

  if (state.timelineTotal > shown) {
    el.loadMoreWrap.classList.add('visible');
    el.loadMoreBtn.disabled = false;
    el.loadMoreBtn.textContent = `Load More (${shown} of ${state.timelineTotal})`;
  } else {
    el.loadMoreWrap.classList.remove('visible');
  }

  if (shown === 0) {
    const empty = document.createElement('div');
    empty.style.padding = '24px 12px';
    empty.style.color = 'var(--text-muted)';
    empty.style.fontSize = '13px';
    empty.textContent = 'No matching sessions found.';
    el.sessionList.appendChild(empty);
    return;
  }

  for (const s of state.timelineSessions) {
    el.sessionList.appendChild(createSessionRowElement(s, { timeline: true }));
  }
}

function renderSidebar(): void {
  if (state.sidebarMode === 'projects') {
    renderProjectsSidebar();
  } else {
    renderTimelineSidebar();
  }
}

/**
 * 按精确项目路径 `projectExact` 懒加载某个项目分组下的会话列表
 */
async function loadProjectSessions(
  projectKey: string,
  options: { append?: boolean; autoSelectFirst?: boolean } = {},
): Promise<void> {
  const append = Boolean(options.append);
  const childState = getOrCreateProjectChildren(projectKey);
  const nextOffset = append ? childState.sessions.length : 0;

  if (childState.abortController) {
    childState.abortController.abort();
  }
  const controller = new AbortController();
  childState.abortController = controller;
  const reqSeq = ++childState.reqSeq;
  childState.loading = true;
  childState.error = null;
  renderSidebar();

  const params = buildFilterParams();
  // 显式传入 projectExact（包含空字符串 "" 用于精确匹配未归属项目）
  params.set('projectExact', projectKey);
  params.set('limit', String(PROJECT_PAGE_SIZE));
  params.set('offset', String(nextOffset));

  try {
    const res = await fetch(`/api/sessions?${params.toString()}`, {
      signal: controller.signal,
    });
    const data = (await res.json()) as SessionsApiResponse;
    if (!res.ok) {
      throw new Error(data.error || `Failed to load project sessions (${res.status})`);
    }
    if (reqSeq !== childState.reqSeq) return;

    const incoming = Array.isArray(data.sessions) ? data.sessions : [];
    if (append) {
      const seen = new Set(childState.sessions.map((item) => makeSessionKey(item.agent, item.id)));
      for (const item of incoming) {
        const k = makeSessionKey(item.agent, item.id);
        if (!seen.has(k)) {
          seen.add(k);
          childState.sessions.push(item);
        }
      }
    } else {
      childState.sessions = incoming;
    }

    childState.total = data.total ?? childState.sessions.length;
    childState.loaded = true;
    childState.loading = false;
    renderSidebar();

    if (options.autoSelectFirst && !state.selectedRef && childState.sessions.length > 0) {
      const first = childState.sessions[0];
      void selectSession({ agent: first.agent, id: first.id });
    }
  } catch (err) {
    if (isAbortError(err)) return;
    if (reqSeq === childState.reqSeq) {
      childState.loading = false;
      childState.error = errorMessage(err, 'Failed to load sessions');
      renderSidebar();
    }
  } finally {
    if (childState.abortController === controller) {
      childState.abortController = null;
    }
  }
}

async function toggleProjectGroup(projectKey: string): Promise<void> {
  if (state.expandedProjects.has(projectKey)) {
    state.expandedProjects.delete(projectKey);
    renderSidebar();
    return;
  }
  state.expandedProjects.add(projectKey);
  const childState = getOrCreateProjectChildren(projectKey);
  renderSidebar();
  if (!childState.loaded && !childState.loading) {
    await loadProjectSessions(projectKey, { append: false });
  }
}

async function handleExpandCollapseAll(): Promise<void> {
  if (state.sidebarMode !== 'projects' || state.projects.length === 0) return;
  const allExpanded = state.projects.every((p) => state.expandedProjects.has(p.project));
  if (allExpanded) {
    state.expandedProjects.clear();
    renderSidebar();
    return;
  }
  const toLoad: string[] = [];
  for (const p of state.projects) {
    state.expandedProjects.add(p.project);
    const child = getOrCreateProjectChildren(p.project);
    if (!child.loaded && !child.loading) {
      toLoad.push(p.project);
    }
  }
  renderSidebar();
  await Promise.all(toLoad.map((proj) => loadProjectSessions(proj, { append: false })));
}

/**
 * 拉取按项目聚合的分组目录 (`GET /api/projects`)
 */
async function loadProjects(): Promise<void> {
  if (state.sidebarAbortController) {
    state.sidebarAbortController.abort();
  }
  abortAllProjectChildrenRequests();
  state.projectChildren.clear();

  const controller = new AbortController();
  state.sidebarAbortController = controller;
  const reqSeq = ++state.sidebarRequestSeq;
  el.statusText.textContent = 'Loading...';

  const params = buildFilterParams();

  try {
    const res = await fetch(`/api/projects?${params.toString()}`, {
      signal: controller.signal,
    });
    const data = (await res.json()) as ProjectsApiResponse;
    if (!res.ok) {
      throw new Error(data.error || `Failed to load projects (${res.status})`);
    }
    if (reqSeq !== state.sidebarRequestSeq) return;

    state.projects = Array.isArray(data.projects) ? data.projects : [];
    state.totalProjectSessions = data.totalSessions ?? 0;
    state.vaultDir = data.vaultDir || '';
    el.vaultPathPill.textContent = state.vaultDir || 'SessionDock';
    el.vaultPathPill.title = state.vaultDir || '';
    syncFilterOptions(data.facets);

    const hasSearch = el.searchInput.value.trim().length > 0;
    const validKeys = new Set(state.projects.map((p) => p.project));

    // 移除已不在当前筛选结果中的旧展开状态
    for (const key of Array.from(state.expandedProjects)) {
      if (!validKeys.has(key)) {
        state.expandedProjects.delete(key);
      }
    }

    let autoSelectProject: string | null = null;
    if (hasSearch) {
      // 搜索激活时自动展开前 5 个命中项目，便于立即预览检索片段
      state.expandedProjects.clear();
      for (const p of state.projects.slice(0, 5)) {
        state.expandedProjects.add(p.project);
      }
    } else if (!state.hasInitializedAutoSelect && state.projects.length > 0) {
      // 首次打开时自动展开最近最活跃的第一个项目并选中其最新会话
      state.hasInitializedAutoSelect = true;
      const firstProject = state.projects[0].project;
      state.expandedProjects.add(firstProject);
      autoSelectProject = firstProject;
    }

    renderSidebar();
    el.statusText.textContent = 'Ready';

    const expandedList = Array.from(state.expandedProjects);
    await Promise.all(
      expandedList.map((proj) =>
        loadProjectSessions(proj, {
          append: false,
          autoSelectFirst: proj === autoSelectProject,
        }),
      ),
    );
  } catch (err) {
    if (isAbortError(err)) return;
    if (reqSeq === state.sidebarRequestSeq) {
      el.statusText.textContent = 'Error';
      showToast(errorMessage(err, 'Failed to load projects'), 'error');
    }
  } finally {
    if (state.sidebarAbortController === controller) {
      state.sidebarAbortController = null;
    }
  }
}

/**
 * 拉取扁平时间线列表 (`GET /api/sessions`)
 */
async function loadTimeline(options: { append?: boolean } = {}): Promise<void> {
  const append = Boolean(options.append);
  const nextOffset = append ? state.timelineSessions.length : 0;

  if (state.sidebarAbortController) {
    state.sidebarAbortController.abort();
  }
  const controller = new AbortController();
  state.sidebarAbortController = controller;
  const reqSeq = ++state.sidebarRequestSeq;

  el.statusText.textContent = append ? 'Loading more...' : 'Loading...';
  if (append) {
    el.loadMoreBtn.disabled = true;
  }

  const params = buildFilterParams();
  params.set('limit', String(TIMELINE_PAGE_SIZE));
  params.set('offset', String(nextOffset));

  try {
    const res = await fetch(`/api/sessions?${params.toString()}`, {
      signal: controller.signal,
    });
    const data = (await res.json()) as SessionsApiResponse;
    if (!res.ok) {
      throw new Error(data.error || `Failed to load sessions (${res.status})`);
    }
    if (reqSeq !== state.sidebarRequestSeq) return;

    const incoming = Array.isArray(data.sessions) ? data.sessions : [];
    if (append) {
      const seen = new Set(state.timelineSessions.map((item) => makeSessionKey(item.agent, item.id)));
      for (const item of incoming) {
        const key = makeSessionKey(item.agent, item.id);
        if (!seen.has(key)) {
          seen.add(key);
          state.timelineSessions.push(item);
        }
      }
    } else {
      state.timelineSessions = incoming;
    }

    state.timelineTotal = data.total ?? state.timelineSessions.length;
    state.vaultDir = data.vaultDir || '';
    el.vaultPathPill.textContent = state.vaultDir || 'SessionDock';
    el.vaultPathPill.title = state.vaultDir || '';
    syncFilterOptions(data.facets);
    renderSidebar();
    el.statusText.textContent = 'Ready';

    if (!append && !state.selectedRef && state.timelineSessions.length > 0) {
      const first = state.timelineSessions[0];
      void selectSession({ agent: first.agent, id: first.id });
    }
  } catch (err) {
    if (isAbortError(err)) return;
    if (reqSeq === state.sidebarRequestSeq) {
      el.statusText.textContent = 'Error';
      el.loadMoreBtn.disabled = false;
      showToast(errorMessage(err, 'Failed to load sessions'), 'error');
    }
  } finally {
    if (state.sidebarAbortController === controller) {
      state.sidebarAbortController = null;
    }
  }
}

async function reloadSidebar(): Promise<void> {
  if (state.sidebarMode === 'projects') {
    await loadProjects();
  } else {
    await loadTimeline({ append: false });
  }
}

function setSidebarMode(mode: SidebarMode): void {
  if (state.sidebarMode === mode) return;
  state.sidebarMode = mode;
  el.modeProjectsBtn.classList.toggle('active', mode === 'projects');
  el.modeProjectsBtn.setAttribute('aria-selected', String(mode === 'projects'));
  el.modeTimelineBtn.classList.toggle('active', mode === 'timeline');
  el.modeTimelineBtn.setAttribute('aria-selected', String(mode === 'timeline'));
  void reloadSidebar();
}

function viewModeToApiMode(viewMode: ViewMode): ApiMode {
  if (viewMode === 'conversation' || viewMode === 'raw') {
    return 'full';
  }
  return viewMode;
}

async function fetchSessionMode(
  ref: SessionRef,
  apiMode: ApiMode,
  signal?: AbortSignal,
): Promise<SessionDetail> {
  const cacheKey = makeCacheKey(ref.agent, ref.id, apiMode);
  const cached = state.cache.get(cacheKey);
  if (cached) return cached;

  const url = `/api/sessions/${encodeURIComponent(ref.agent)}/${encodeURIComponent(ref.id)}?mode=${encodeURIComponent(apiMode)}`;
  const res = await fetch(url, { signal });
  const data = (await res.json()) as SessionDetailApiResponse;
  if (!res.ok || !data.session) {
    throw new Error(data.error || `Failed to load session (${res.status})`);
  }
  state.cache.set(cacheKey, data.session);
  return data.session;
}

async function handleCopyResumePack(ref: SessionRef, button: HTMLButtonElement): Promise<void> {
  button.disabled = true;
  button.replaceChildren(createSvgIcon('copy'), document.createTextNode('Preparing...'));
  try {
    const resume = await fetchSessionMode(ref, 'resume_pack');
    await copyTextToClipboard(resume.content || '');
    button.replaceChildren(createSvgIcon('check'), document.createTextNode('Copied Resume Pack!'));
    showToast('Resume Pack copied to clipboard.', 'success');
    window.setTimeout(() => {
      button.replaceChildren(createSvgIcon('copy'), document.createTextNode('Copy Resume Pack'));
      button.disabled = false;
    }, 1600);
  } catch (err) {
    button.replaceChildren(createSvgIcon('copy'), document.createTextNode('Copy Resume Pack'));
    button.disabled = false;
    showToast(errorMessage(err, 'Failed to copy Resume Pack'), 'error');
  }
}

function renderArtifactCard(art: SessionArtifact): HTMLDetailsElement {
  const details = document.createElement('details');
  details.className = 'artifact-item';

  const summary = document.createElement('summary');
  const left = document.createElement('span');
  left.className = 'artifact-summary-left';
  left.appendChild(createSvgIcon('artifact'));
  const nameSpan = document.createElement('span');
  nameSpan.textContent = art.name || 'artifact';
  left.appendChild(nameSpan);

  const actions = document.createElement('span');
  actions.className = 'artifact-summary-actions';

  let renderAsMarkdown = (art.name || '').toLowerCase().endsWith('.md');
  const contentContainer = document.createElement('div');

  const syncArtifactBody = () => {
    contentContainer.replaceChildren();
    if (renderAsMarkdown) {
      const mdWrap = document.createElement('div');
      mdWrap.className = 'artifact-markdown';
      mdWrap.appendChild(renderMarkdownElement(art.content || ''));
      contentContainer.appendChild(mdWrap);
    } else {
      const pre = document.createElement('pre');
      pre.className = 'artifact-content';
      pre.textContent = art.content || '';
      contentContainer.appendChild(pre);
    }
  };

  const previewBtn = document.createElement('button');
  previewBtn.type = 'button';
  previewBtn.className = 'code-copy-btn';
  previewBtn.textContent = renderAsMarkdown ? 'Raw' : 'Markdown';
  previewBtn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    renderAsMarkdown = !renderAsMarkdown;
    previewBtn.textContent = renderAsMarkdown ? 'Raw' : 'Markdown';
    if (!details.open) details.open = true;
    syncArtifactBody();
  });

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'code-copy-btn';
  copyBtn.appendChild(createSvgIcon('copy'));
  copyBtn.appendChild(document.createTextNode('Copy'));
  copyBtn.addEventListener('click', async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    try {
      await copyTextToClipboard(art.content || '');
      copyBtn.replaceChildren(createSvgIcon('check'), document.createTextNode('Copied'));
      window.setTimeout(() => {
        copyBtn.replaceChildren(createSvgIcon('copy'), document.createTextNode('Copy'));
      }, 1500);
    } catch (err) {
      showToast(errorMessage(err, 'Failed to copy artifact'), 'error');
    }
  });

  actions.appendChild(previewBtn);
  actions.appendChild(copyBtn);
  summary.appendChild(left);
  summary.appendChild(actions);

  details.appendChild(summary);
  syncArtifactBody();
  details.appendChild(contentContainer);
  return details;
}

function renderDetail(session: SessionDetail | null): void {
  el.detailPane.replaceChildren();
  if (!session) {
    const empty = document.createElement('div');
    empty.className = 'detail-empty';
    const iconBox = document.createElement('div');
    iconBox.className = 'detail-empty-icon';
    iconBox.appendChild(createSvgIcon('dock'));
    const h2 = document.createElement('h2');
    h2.textContent = 'Select a session';
    const p = document.createElement('p');
    p.textContent =
      'Explore conversations grouped by project from Antigravity, DSH, Claude Code, and Codex, or copy a Resume Pack to hand off seamlessly across devices.';
    empty.appendChild(iconBox);
    empty.appendChild(h2);
    empty.appendChild(p);
    el.detailPane.appendChild(empty);
    return;
  }

  const header = document.createElement('div');
  header.className = 'detail-header';

  // 面包屑：项目名称 + 完整路径悬浮提示 + Git branch @ commit 徽章
  const breadcrumb = document.createElement('div');
  breadcrumb.className = 'detail-breadcrumb';

  const projCrumb = document.createElement('span');
  projCrumb.className = 'breadcrumb-project';
  projCrumb.title = session.project || 'Unassigned';
  projCrumb.appendChild(createSvgIcon('folder'));
  projCrumb.appendChild(document.createTextNode(deriveProjectDisplayName(session.project)));
  breadcrumb.appendChild(projCrumb);

  if (session.project) {
    const fullProj = document.createElement('span');
    fullProj.className = 'mono-chip';
    fullProj.textContent = session.project;
    fullProj.title = session.project;
    breadcrumb.appendChild(fullProj);
  }

  const gitBranch = session.git?.branch || session.git_branch;
  const gitCommit = session.git?.commit || session.git_commit;
  if (gitBranch || gitCommit) {
    const gitChip = document.createElement('span');
    gitChip.className = 'git-chip';
    gitChip.style.maxWidth = '240px';
    gitChip.appendChild(createSvgIcon('gitBranch'));
    const gitLabel = [gitBranch, gitCommit ? gitCommit.slice(0, 7) : ''].filter(Boolean).join(' @ ');
    gitChip.appendChild(document.createTextNode(gitLabel));
    gitChip.title = [gitBranch, gitCommit].filter(Boolean).join(' @ ');
    breadcrumb.appendChild(gitChip);
  }
  header.appendChild(breadcrumb);

  const titleRow = document.createElement('div');
  titleRow.className = 'detail-title-row';

  const title = document.createElement('h1');
  title.className = 'detail-title';
  title.textContent = session.title || session.id;

  const actions = document.createElement('div');
  actions.className = 'detail-actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn btn-primary';
  copyBtn.id = 'copyResumeBtn';
  copyBtn.appendChild(createSvgIcon('copy'));
  copyBtn.appendChild(document.createTextNode('Copy Resume Pack'));
  copyBtn.addEventListener('click', () => {
    void handleCopyResumePack({ agent: session.agent, id: session.id }, copyBtn);
  });
  actions.appendChild(copyBtn);

  titleRow.appendChild(title);
  titleRow.appendChild(actions);
  header.appendChild(titleRow);

  const rawTurns = Array.isArray(session.turns) ? session.turns : [];
  const isDshSession = (session.agent || '').toLowerCase() === 'dsh';
  // 前端纵深防御：渲染 DSH 会话时再次过滤思考过程、中间旁白与系统注入消息
  const displayTurns = isDshSession ? cleanDshTurns(rawTurns) : rawTurns;

  const metaRow = document.createElement('div');
  metaRow.className = 'detail-meta';

  const agentBadge = document.createElement('span');
  agentBadge.className = agentBadgeClass(session.agent);
  agentBadge.textContent = session.agent || 'unknown';
  metaRow.appendChild(agentBadge);

  const metaItems = [
    `PC: ${session.machine || 'unknown'}`,
    `Turns: ${isDshSession ? displayTurns.length : (session.turn_count ?? displayTurns.length)}`,
    `Updated: ${formatFullDate(session.updated_at)}`,
  ];
  if (session.model) {
    metaItems.push(`Model: ${session.model}`);
  }
  for (const item of metaItems) {
    const chip = document.createElement('span');
    chip.className = 'badge';
    chip.textContent = item;
    metaRow.appendChild(chip);
  }

  if (session.relPath) {
    const rel = document.createElement('span');
    rel.className = 'mono-chip';
    rel.textContent = session.relPath;
    rel.title = session.relPath;
    metaRow.appendChild(rel);
  }
  header.appendChild(metaRow);

  const modeTabs = document.createElement('div');
  modeTabs.className = 'mode-tabs';
  const modes: Array<{ key: ViewMode; label: string }> = [
    { key: 'conversation', label: 'Conversation' },
    { key: 'resume_pack', label: 'Resume Pack' },
    { key: 'compact', label: 'Compact' },
    { key: 'raw', label: 'Markdown' },
    { key: 'json', label: 'JSON' },
  ];
  for (const m of modes) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = `tab-btn${state.viewMode === m.key ? ' active' : ''}`;
    tab.textContent = m.label;
    tab.addEventListener('click', () => {
      void switchViewMode(m.key);
    });
    modeTabs.appendChild(tab);
  }
  header.appendChild(modeTabs);
  el.detailPane.appendChild(header);

  const body = document.createElement('div');
  body.className = 'detail-body';

  const readingCol = document.createElement('div');
  readingCol.className = 'detail-reading-col';

  if (state.viewMode === 'conversation') {
    const artifacts = Array.isArray(session.artifacts) ? session.artifacts : [];
    if (artifacts.length > 0) {
      const artifactsPanel = document.createElement('section');
      artifactsPanel.className = 'artifacts-panel';

      const label = document.createElement('div');
      label.className = 'section-label';
      label.appendChild(createSvgIcon('artifact'));
      label.appendChild(document.createTextNode(`Artifacts (${artifacts.length})`));
      artifactsPanel.appendChild(label);

      for (const art of artifacts) {
        artifactsPanel.appendChild(renderArtifactCard(art));
      }
      readingCol.appendChild(artifactsPanel);
    }

    const turnsWrap = document.createElement('section');
    turnsWrap.className = 'turns';
    const turns = displayTurns;

    if (turns.length === 0) {
      const pre = document.createElement('pre');
      pre.className = 'raw-view';
      pre.textContent = session.content || 'No parsed conversation turns.';
      turnsWrap.appendChild(pre);
    } else {
      for (const turn of turns) {
        const role = turn.role === 'user' ? 'user' : 'assistant';
        const card = document.createElement('article');
        card.className = `turn-card ${role}`;

        const turnHeader = document.createElement('div');
        turnHeader.className = 'turn-header';

        const left = document.createElement('div');
        left.className = 'turn-role-wrap';

        const roleEl = document.createElement('span');
        roleEl.className = 'turn-role';
        roleEl.textContent = role === 'user' ? 'User' : 'Assistant';
        left.appendChild(roleEl);

        if (Array.isArray(turn.tools) && turn.tools.length > 0) {
          const disclosure = document.createElement('details');
          disclosure.className = 'tools-disclosure';
          // 工具数 <= 3 时默认展开，更多工具时默认折叠保持阅读区整洁
          if (turn.tools.length <= 3) {
            disclosure.open = true;
          }
          const summary = document.createElement('summary');
          summary.appendChild(createSvgIcon('tools'));
          summary.appendChild(
            document.createTextNode(
              `${turn.tools.length} tool${turn.tools.length === 1 ? '' : 's'}`,
            ),
          );
          disclosure.appendChild(summary);

          const toolsEl = document.createElement('div');
          toolsEl.className = 'tool-badges';
          for (const toolName of turn.tools) {
            const tb = document.createElement('span');
            tb.className = 'tool-badge';
            tb.textContent = toolName;
            toolsEl.appendChild(tb);
          }
          disclosure.appendChild(toolsEl);
          left.appendChild(disclosure);
        }

        turnHeader.appendChild(left);

        if (turn.timestamp) {
          const ts = document.createElement('span');
          ts.className = 'turn-ts';
          ts.textContent = turn.timestamp;
          turnHeader.appendChild(ts);
        }

        card.appendChild(turnHeader);

        const contentEl = document.createElement('div');
        contentEl.className = 'turn-body';
        contentEl.appendChild(renderMarkdownElement(turn.text || ''));
        card.appendChild(contentEl);

        turnsWrap.appendChild(card);
      }
    }

    readingCol.appendChild(turnsWrap);
  } else {
    const pre = document.createElement('pre');
    pre.className = 'raw-view';
    pre.textContent = session.content || '';
    readingCol.appendChild(pre);
  }

  body.appendChild(readingCol);
  el.detailPane.appendChild(body);
}

async function loadActiveSessionDetail(ref: SessionRef, viewMode: ViewMode): Promise<void> {
  if (state.detailAbortController) {
    state.detailAbortController.abort();
  }
  const controller = new AbortController();
  state.detailAbortController = controller;
  const reqSeq = ++state.detailRequestSeq;
  const expectedKey = makeSessionKey(ref.agent, ref.id);
  const apiMode = viewModeToApiMode(viewMode);

  try {
    const session = await fetchSessionMode(ref, apiMode, controller.signal);
    if (
      reqSeq !== state.detailRequestSeq ||
      state.selectedKey !== expectedKey ||
      state.viewMode !== viewMode
    ) {
      return;
    }
    state.activeSession = session;
    renderDetail(session);
  } catch (err) {
    if (isAbortError(err)) return;
    if (reqSeq === state.detailRequestSeq) {
      showToast(errorMessage(err, 'Failed to load session'), 'error');
    }
  } finally {
    if (state.detailAbortController === controller) {
      state.detailAbortController = null;
    }
  }
}

async function selectSession(ref: SessionRef): Promise<void> {
  state.selectedRef = { agent: ref.agent, id: ref.id };
  state.selectedKey = makeSessionKey(ref.agent, ref.id);
  renderSidebar();
  await loadActiveSessionDetail(state.selectedRef, state.viewMode);
}

async function switchViewMode(viewMode: ViewMode): Promise<void> {
  state.viewMode = viewMode;
  if (!state.selectedRef) return;
  await loadActiveSessionDetail(state.selectedRef, viewMode);
}

function setSyncButtonsDisabled(disabled: boolean): void {
  el.syncLocalBtn.disabled = disabled;
  el.syncPullBtn.disabled = disabled;
  el.syncPushBtn.disabled = disabled;
}

async function runSync(options: {
  pull: boolean;
  push: boolean;
  button: HTMLButtonElement;
  label: string;
}): Promise<void> {
  if (state.isSyncing) return;
  state.isSyncing = true;
  setSyncButtonsDisabled(true);

  const labelSpan = options.button.querySelector('span');
  const originalText = labelSpan ? labelSpan.textContent || options.label : options.label;
  if (labelSpan) labelSpan.textContent = 'Syncing...';
  el.statusText.textContent = 'Syncing...';

  try {
    const res = await fetch('/api/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pull: options.pull,
        exportLocal: true,
        push: options.push,
      }),
    });
    const data = (await res.json()) as SyncApiResponse;
    if (!res.ok) {
      throw new Error(data.error || `Sync failed (${res.status})`);
    }
    state.cache.clear();
    const exported = data.exported || {};
    const written = (exported.written ?? 0) + (exported.updated ?? 0);
    showToast(
      data.summary ||
        `${options.label}: ${written} session(s) updated, ${data.indexed?.count ?? 0} indexed.`,
      'success',
    );
    await reloadSidebar();
    if (state.selectedRef) {
      await loadActiveSessionDetail(state.selectedRef, state.viewMode);
    }
  } catch (err) {
    showToast(errorMessage(err, `${options.label} failed`), 'error');
  } finally {
    state.isSyncing = false;
    if (labelSpan) labelSpan.textContent = originalText;
    setSyncButtonsDisabled(false);
    el.statusText.textContent = 'Ready';
  }
}

// 事件绑定
el.themeToggleBtn.addEventListener('click', () => {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
});

el.modeProjectsBtn.addEventListener('click', () => {
  setSidebarMode('projects');
});

el.modeTimelineBtn.addEventListener('click', () => {
  setSidebarMode('timeline');
});

el.expandToggleBtn.addEventListener('click', () => {
  void handleExpandCollapseAll();
});

el.searchInput.addEventListener('input', () => {
  if (state.searchTimer !== null) {
    window.clearTimeout(state.searchTimer);
  }
  state.searchTimer = window.setTimeout(() => {
    void reloadSidebar();
  }, 180);
});

el.searchInput.addEventListener('keydown', (event: KeyboardEvent) => {
  if (event.key === 'Enter') {
    if (state.searchTimer !== null) {
      window.clearTimeout(state.searchTimer);
      state.searchTimer = null;
    }
    void reloadSidebar();
  } else if (event.key === 'Escape') {
    if (el.searchInput.value) {
      el.searchInput.value = '';
      if (state.searchTimer !== null) {
        window.clearTimeout(state.searchTimer);
        state.searchTimer = null;
      }
      void reloadSidebar();
    } else {
      el.searchInput.blur();
    }
  }
});

// 全局快捷键：按 `/` 快速聚焦搜索框
window.addEventListener('keydown', (event: KeyboardEvent) => {
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
  const target = event.target as HTMLElement | null;
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return;
  }
  event.preventDefault();
  el.searchInput.focus();
  el.searchInput.select();
});

el.agentFilter.addEventListener('change', () => {
  void reloadSidebar();
});

el.machineFilter.addEventListener('change', () => {
  void reloadSidebar();
});

el.loadMoreBtn.addEventListener('click', () => {
  void loadTimeline({ append: true });
});

el.syncLocalBtn.addEventListener('click', () => {
  void runSync({
    pull: false,
    push: false,
    button: el.syncLocalBtn,
    label: 'Sync Local',
  });
});

el.syncPullBtn.addEventListener('click', () => {
  void runSync({
    pull: true,
    push: false,
    button: el.syncPullBtn,
    label: 'Pull & Sync',
  });
});

el.syncPushBtn.addEventListener('click', () => {
  void runSync({
    pull: true,
    push: true,
    button: el.syncPushBtn,
    label: 'Sync & Push',
  });
});

initTheme();
void reloadSidebar();
