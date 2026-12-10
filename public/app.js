'use strict';
(() => {
  const cfg = window.SHANHAI_CONFIG;
  const sb = supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey);
  const $ = (id) => document.getElementById(id);
  const CATS = cfg.categories.slice();
  const PAGE = 25;
  const MAX_FILE = 50 * 1024 * 1024;

  let savedCodes = {};
  try {
    savedCodes = JSON.parse(localStorage.getItem('shanhai.codes') || '{}');
  } catch {}
  if (!savedCodes || typeof savedCodes !== 'object') savedCodes = {};

  function saveCodes() {
    try {
      localStorage.setItem('shanhai.codes', JSON.stringify(state.codes));
    } catch {}
  }

  let reading = {};
  try {
    reading = JSON.parse(localStorage.getItem('shanhai.reading') || '{}') || {};
  } catch {}

  function rec(id) {
    return reading[id] || { status: 'unread', starred: false };
  }

  function patchReading(id, delta) {
    reading[id] = { ...rec(id), ...delta };
    try {
      localStorage.setItem('shanhai.reading', JSON.stringify(reading));
    } catch {}
  }

  const state = {
    memberships: [],
    primaryId: '',
    ws: null,
    codes: savedCodes,
    papers: [],
    docs: new Map(),
    shown: [],
    page: 1,
    shelf: 'all',
    category: '',
    tags: new Set(),
    current: null,
    chosen: new Set(),
    exporting: false,
    busy: false
  };

  /* ---------- 小工具 ---------- */

  function el(tag, cls = '', text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function btn(text, fn, cls = '') {
    const b = el('button', cls, text);
    b.type = 'button';
    b.onclick = fn;
    return b;
  }

  function option(value, label) {
    const o = el('option', '', label);
    o.value = value;
    return o;
  }

  let noticeTimer;
  function notice(msg) {
    clearTimeout(noticeTimer);
    $('message').textContent = msg || '';
    $('message').hidden = !msg;
    if (msg) {
      noticeTimer = setTimeout(() => {
        $('message').hidden = true;
        $('message').textContent = '';
      }, 3200);
    }
  }

  function folded(v) {
    return String(v ?? '').normalize('NFKC').toLowerCase();
  }

  function splitList(v) {
    return [...new Set(String(v || '')
      .split(/[;；,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean))];
  }

  function fmtSize(n) {
    if (!n) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }

  function titleOf(p) {
    return p.title_en || p.title_zh || '（未命名）';
  }

  function subtitleOf(p) {
    return p.title_en && p.title_zh ? p.title_zh : '';
  }

  function friendly(err) {
    const m = (err && err.message) || String(err || '');
    if (/anonymous.*disabled|sign-ins.*disabled/i.test(m)) {
      return '项目还没开启匿名登录：请到 Supabase → Authentication → Sign In / Providers 打开 Anonymous sign-ins。';
    }
    if (/邀请码无效/.test(m)) return '邀请码无效，请检查后重试。';
    if (/管理口令错误/.test(m)) return '管理口令错误。';
    if (/Failed to fetch|NetworkError|network/i.test(m)) return '网络连接失败，请检查网络后重试。';
    return m || '操作失败，请重试。';
  }

  function setBusy(button, busy, text) {
    button.disabled = busy;
    button.textContent = text;
  }

  /* ---------- 登录与文献库 ---------- */

  async function ensureSession() {
    const { data } = await sb.auth.getSession();
    if (data.session) {
      const { error } = await sb.auth.getUser();
      if (!error) return data.session.user;
      await sb.auth.signOut();
    }
    const { data: signed, error } = await sb.auth.signInAnonymously();
    if (error) throw new Error(friendly(error));
    return signed.user;
  }

  function showGate(msg) {
    state.ws = null;
    $('gate-msg').textContent = msg || '';
    $('shell').hidden = true;
    $('gate').hidden = false;
    document.body.classList.add('locked');
  }

  function shareLink(code) {
    return location.origin + location.pathname + '?code=' + encodeURIComponent(code);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.append(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch {
        return false;
      }
    }
  }

  function currentCode() {
    return (state.ws && (state.ws.invite_code || state.codes[state.ws.id])) || '';
  }

  async function loadMemberships(preferId) {
    const { data: members, error } = await sb
      .from('workspace_members')
      .select('workspace_id,role');
    if (error) throw new Error(friendly(error));
    if (!members || !members.length) {
      state.memberships = [];
      showGate();
      return;
    }
    const ids = members.map((m) => m.workspace_id);
    const { data: rows, error: wsError } = await sb
      .from('workspaces')
      .select('id,name,invite_code,created_at')
      .in('id', ids);
    if (wsError) throw new Error(friendly(wsError));
    state.memberships = members
      .map((m) => {
        const ws = (rows || []).find((r) => r.id === m.workspace_id);
        return ws ? { ...ws, role: m.role } : null;
      })
      .filter(Boolean)
      .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    if (!state.memberships.length) {
      showGate();
      return;
    }
    const saved = localStorage.getItem('shanhai.ws');
    state.primaryId = (state.memberships.find((w) => w.role === 'owner') || {}).id || '';
    const target =
      (preferId && state.memberships.find((w) => w.id === preferId)) ||
      (saved && state.memberships.find((w) => w.id === saved)) ||
      state.memberships[0];
    await enterWorkspace(target);
  }

  async function enterWorkspace(ws) {
    state.ws = ws;
    localStorage.setItem('shanhai.ws', ws.id);
    $('gate').hidden = true;
    $('shell').hidden = false;
    document.body.classList.remove('locked');
    state.shelf = 'all';
    state.category = '';
    state.tags = new Set();
    const owner = ws.role === 'owner';
    const primary = ws.id === state.primaryId;
    if (ws.invite_code) {
      state.codes[ws.id] = ws.invite_code;
      saveCodes();
    }
    const code = ws.invite_code || state.codes[ws.id] || '';
    $('ws-code-row').hidden = false;
    $('copy-code').textContent = code || '由管理员提供';
    $('copy-code').disabled = !code;
    $('admin-manage').hidden = !owner || !primary;
    $('upload-open').hidden = false;
    await loadData();
  }

  async function loadData() {
    if (!state.ws) return;
    notice('');
    const [papers, docs] = await Promise.all([
      sb.from('papers').select('*').eq('workspace_id', state.ws.id).order('added', { ascending: false }),
      sb.from('paper_docs').select('*').eq('workspace_id', state.ws.id)
    ]);
    if (papers.error) return notice(friendly(papers.error));
    if (docs.error) return notice(friendly(docs.error));
    state.papers = papers.data || [];
    state.docs = new Map();
    for (const d of docs.data || []) {
      if (!state.docs.has(d.paper_id)) state.docs.set(d.paper_id, []);
      state.docs.get(d.paper_id).push(d);
    }
    state.page = 1;
    state.current = null;
    state.chosen.clear();
    refresh(true);
  }

  /* ---------- 列表与筛选 ---------- */

  function corpus(p) {
    const docs = state.docs.get(p.id) || [];
    return folded([
      titleOf(p), p.title_zh, p.title_en, p.abstract_zh, p.category, p.year,
      p.journal, p.journal_abbr, p.doi, p.volume, p.issue, p.article_number,
      ...(p.authors || []), ...(p.tags || []),
      ...docs.map((d) => d.file_name)
    ].join(' '));
  }

  function matches(p, words) {
    const r = rec(p.id);
    if (state.shelf === 'star' && !r.starred) return false;
    if (['unread', 'reading', 'read'].includes(state.shelf) && (r.status || 'unread') !== state.shelf) return false;
    if (state.category && p.category !== state.category) return false;
    if (state.tags.size) {
      const tags = p.tags || [];
      for (const t of state.tags) if (!tags.includes(t)) return false;
    }
    if (!words.length) return true;
    const text = corpus(p);
    return words.every((w) => text.includes(w));
  }

  function refresh(reset) {
    if (reset) state.page = 1;
    const words = folded($('query').value).trim().split(/\s+/).filter(Boolean);
    const shown = state.papers.filter((p) => matches(p, words));
    const sort = $('sort').value;
    if (sort === 'year') shown.sort((a, b) => String(b.year || '').localeCompare(String(a.year || '')));
    if (sort === 'title') shown.sort((a, b) => titleOf(a).localeCompare(titleOf(b), 'zh'));
    state.shown = shown;
    renderNav();
    renderChips();
    if (!state.current || !shown.some((p) => p.id === state.current)) {
      state.current = shown.length ? shown[0].id : null;
    }
    renderList();
    renderDetail();
    updateExportUI();
  }

  function renderNav() {
    const counts = new Map(CATS.map((c) => [c, 0]));
    for (const p of state.papers) counts.set(p.category, (counts.get(p.category) || 0) + 1);

    const shelfCounts = { all: state.papers.length, unread: 0, reading: 0, read: 0, star: 0 };
    for (const p of state.papers) {
      const r = rec(p.id);
      shelfCounts[r.status || 'unread']++;
      if (r.starred) shelfCounts.star++;
    }
    const shelves = $('shelves');
    shelves.replaceChildren();
    for (const [k, label] of [['all', '全部文献'], ['unread', '未读'], ['reading', '在读'], ['read', '已读'], ['star', '我的收藏']]) {
      const b = btn('', () => {
        state.shelf = k;
        state.category = '';
        refresh(true);
      }, state.shelf === k ? 'cat-active' : '');
      b.append(el('span', '', label), el('span', '', String(shelfCounts[k])));
      shelves.append(b);
    }

    const cats = $('categories');
    cats.replaceChildren();

    for (const [name, n] of [...counts].sort((a, b) => a[0].localeCompare(b[0], 'zh'))) {
      const b = btn('', () => { state.category = state.category === name ? '' : name; refresh(true); }, state.category === name ? 'cat-active' : '');
      b.append(el('span', '', name), el('span', '', String(n)));
      cats.append(b);
    }

    const tagCount = new Map();
    for (const p of state.papers) for (const t of p.tags || []) tagCount.set(t, (tagCount.get(t) || 0) + 1);
    const pick = $('tag-filter');
    pick.replaceChildren(option('', '标签筛选'));
    for (const [t, n] of [...tagCount].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))) {
      pick.append(option(t, t + ' (' + n + ')'));
    }
    const active = state.tags.size === 1 ? [...state.tags][0] : '';
    pick.value = tagCount.has(active) ? active : '';
    pick.onchange = () => {
      state.tags = pick.value ? new Set([pick.value]) : new Set();
      refresh(true);
    };
  }

  function renderChips() {
    const bar = $('chips');
    bar.replaceChildren();
    if (state.category) {
      bar.append(btn(state.category + ' ×', () => { state.category = ''; refresh(true); }, 'chip active'));
    }
    for (const t of state.tags) {
      bar.append(btn(t + ' ×', () => { state.tags.delete(t); refresh(true); }, 'chip active'));
    }
    if (state.category || state.tags.size) {
      bar.append(btn('清空筛选', () => {
        state.category = '';
        state.tags.clear();
        refresh(true);
      }, 'chip'));
    }
  }

  function renderList() {
    const list = $('list');
    list.replaceChildren();
    const pages = Math.max(1, Math.ceil(state.shown.length / PAGE));
    state.page = Math.max(1, Math.min(state.page, pages));
    const slice = state.shown.slice((state.page - 1) * PAGE, state.page * PAGE);

    for (const p of slice) {
      const row = el('article', 'paper' + (state.current === p.id ? ' selected' : ''));
      const head = el('div', 'row-head');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = state.chosen.has(p.id);
      cb.setAttribute('aria-label', '勾选 ' + titleOf(p));
      cb.onchange = () => {
        if (cb.checked) state.chosen.add(p.id); else state.chosen.delete(p.id);
        updateExportUI();
      };
      head.append(cb, btn(titleOf(p), () => selectPaper(p.id), 'paper-title'), btn(rec(p.id).starred ? '★' : '☆', () => {
        patchReading(p.id, { starred: !rec(p.id).starred });
        refresh();
      }));
      row.append(head);
      const sub = subtitleOf(p);
      if (sub) row.append(el('p', 'subtitle', sub));
      const meta = [p.year, p.journal_abbr || p.journal].filter(Boolean).join(' · ');
      if (meta) row.append(el('p', 'meta', meta));
      const tags = el('div', 'tag-row');
      for (const t of (p.tags || []).slice(0, 3)) {
        tags.append(btn(t, () => {
          if (state.tags.has(t)) state.tags.delete(t); else state.tags.add(t);
          refresh(true);
        }, 'chip' + (state.tags.has(t) ? ' active' : '')));
      }
      const n = (state.docs.get(p.id) || []).length;
      tags.append(el('span', 'status', n ? n + ' 个附件' : '无附件'));
      row.append(tags);
      list.append(row);
    }

    if (!state.shown.length) {
      list.append(el('p', 'empty', state.papers.length ? '没有匹配的文献。' : '还没有文献。点右上角「添加文献」上传第一篇 PDF。'));
    }
    $('count').textContent = state.shown.length + ' 篇文献' + (state.category ? ' · ' + state.category : '');
    $('page').textContent = state.page + ' / ' + pages;
    $('prev').disabled = state.page <= 1;
    $('next').disabled = state.page >= pages;
  }

  function selectPaper(id) {
    state.current = id;
    togglePane('info', true);
    renderList();
    renderDetail();
    if (matchMedia('(max-width:850px)').matches) $('detail').scrollIntoView({ block: 'start' });
  }

  function renderDetail() {
    const box = $('detail');
    box.replaceChildren();
    const p = state.papers.find((x) => x.id === state.current);
    if (!p) {
      box.append(el('p', 'empty', '选择一篇文献查看详情。'));
      return;
    }
    box.append(el('span', 'chip', p.category || '待核实'));
    box.append(el('h2', '', titleOf(p)));
    if (subtitleOf(p)) box.append(el('p', 'subtitle', subtitleOf(p)));

    const tags = el('div', 'detail-tags');
    for (const t of p.tags || []) {
      tags.append(btn(t, () => {
        if (state.tags.has(t)) state.tags.delete(t); else state.tags.add(t);
        refresh(true);
      }, 'chip' + (state.tags.has(t) ? ' active' : '')));
    }
    box.append(tags);

    const readRow = el('div', 'actions');
    const statusSel = el('select');
    statusSel.setAttribute('aria-label', '阅读状态');
    for (const [v, l] of [['unread', '未读'], ['reading', '在读'], ['read', '已读']]) statusSel.append(option(v, l));
    statusSel.value = rec(p.id).status || 'unread';
    statusSel.onchange = () => {
      patchReading(p.id, { status: statusSel.value });
      refresh();
    };
    readRow.append(statusSel, btn(rec(p.id).starred ? '★' : '☆', () => {
      patchReading(p.id, { starred: !rec(p.id).starred });
      refresh();
    }));
    box.append(readRow);

    const meta = [p.year, p.journal || p.journal_abbr, p.volume, p.issue, p.pages || p.article_number]
      .filter(Boolean).join(' · ');
    if (meta) box.append(el('p', 'meta', meta));
    if (p.authors && p.authors.length) box.append(el('p', 'meta', p.authors.join('; ')));
    if (p.doi) {
      const link = el('a', '', 'DOI：' + p.doi);
      link.href = 'https://doi.org/' + encodeURI(p.doi).replace(/#/g, '%23');
      link.target = '_blank';
      link.rel = 'noopener';
      const line = el('p', 'meta');
      line.append(link);
      box.append(line);
    }

    if (p.abstract_zh) box.append(el('h3', '', '中文摘要 / 说明'), el('div', 'bodycopy', p.abstract_zh));
    if (p.evidence) box.append(el('h3', '', '核实记录'), el('div', 'bodycopy', p.evidence));
    if (p.publication_status) box.append(el('h3', '', '发表状态'), el('div', 'bodycopy', p.publication_status));

    box.append(el('h3', '', '附件'));
    const docs = state.docs.get(p.id) || [];
    if (!docs.length) box.append(el('p', 'empty', '没有附件。'));
    for (const d of docs) {
      const card = el('div', 'doc-card');
      const head = el('div', 'row-head');
      head.append(el('strong', '', d.role === 'main' ? '正文' : '附件'));
      if (d.size_bytes) head.append(el('span', 'status', fmtSize(d.size_bytes)));
      card.append(head);
      const actions = el('div', 'actions');
      actions.append(btn('阅读', () => openDoc(d), 'primary'), btn('下载', () => downloadDoc(d)));
      card.append(actions, el('div', 'file', d.file_name));
      box.append(card);
    }

    const foot = el('div', 'detail-section');
    foot.append(btn('删除这篇文献', () => deletePaper(p), 'danger'));
    box.append(foot);
  }

  /* ---------- PDF 阅读 ---------- */

  async function signedUrl(doc, download) {
    const opts = download ? { download: doc.file_name } : undefined;
    const { data, error } = await sb.storage.from('papers').createSignedUrl(doc.storage_path, 3600, opts);
    if (error) throw new Error(friendly(error));
    return data.signedUrl;
  }

  async function openDoc(doc) {
    const win = window.open('', '_blank');
    try {
      const url = await signedUrl(doc, false);
      if (win) win.location.href = url;
      else window.location.href = url;
    } catch (err) {
      if (win) win.close();
      notice(friendly(err));
    }
  }

  async function downloadDoc(doc) {
    try {
      const url = await signedUrl(doc, true);
      const a = el('a');
      a.href = url;
      a.download = doc.file_name;
      document.body.append(a);
      a.click();
      a.remove();
    } catch (err) {
      notice(friendly(err));
    }
  }

  async function deletePaper(p) {
    if (!confirm('确定删除「' + titleOf(p) + '」及其附件？此操作不可恢复。')) return;
    const docs = state.docs.get(p.id) || [];
    if (docs.length) {
      await sb.storage.from('papers').remove(docs.map((d) => d.storage_path));
    }
    const { error } = await sb.from('papers').delete().eq('id', p.id).eq('workspace_id', state.ws.id);
    if (error) return notice(friendly(error));
    notice('已删除。');
    await loadData();
  }

  /* ---------- 上传 ---------- */

  let agentMode = 'add';

  function agentTarget() {
    if (state.ws.role !== 'owner') return state.ws;
    const id = $('agent-library').value;
    return state.memberships.find((w) => w.id === id) || null;
  }

  function agentCode() {
    const target = agentTarget();
    if (!target) return '[选择目标文献库后自动填入]';
    return target.invite_code || state.codes[target.id] || '你的6位邀请码';
  }

  function setAgentTab(mode) {
    agentMode = mode;
    document.querySelectorAll('[data-agent-tab]').forEach((tab) => {
      tab.classList.toggle('active', tab.dataset.agentTab === mode);
    });
    const site = location.origin;
    const code = agentCode();
    const text = mode === 'update'
      ? `去 ${site}/ 帮我把《论文标题》的题录和标签更新一下。\n邀请码：${code}\n先读 ${site}/agent.md，按说明先列出文献、找到这篇，确认后再更新。`
      : `去 ${site}/ 帮我把这批 PDF 添加进山海文献库。\n邀请码：${code}\n文件在：/path/to/PDF\n先读 ${site}/agent.md，按说明生成分类和标签，先预览清单，确认后再上传。`;
    $('agent-prompt').textContent = text;
  }

  function openUpload() {
    $('upload-form').reset();
    $('upload-msg').textContent = '';
    const sel = $('u-category');
    sel.replaceChildren(...CATS.map((c) => option(c, c)));
    sel.value = '待核实';
    $('manual-upload').hidden = state.ws.role !== 'owner';
    $('manual-upload').open = false;
    const libRow = $('agent-library-row');
    const lib = $('agent-library');
    const libHint = $('agent-library-hint');
    if (state.ws.role === 'owner') {
      libRow.hidden = false;
      libHint.hidden = false;
      lib.replaceChildren(option('', '选择要给哪个库添加…'));
      for (const w of state.memberships) {
        lib.append(option(w.id, w.name + (w.id === state.ws.id ? '（当前）' : '')));
      }
      const isMain = state.memberships[0] && state.memberships[0].id === state.ws.id;
      lib.value = isMain ? '' : state.ws.id;
    } else {
      libRow.hidden = true;
      libHint.hidden = true;
      lib.replaceChildren(option(state.ws.id, state.ws.name));
      lib.value = state.ws.id;
    }
    setAgentTab('add');
    $('upload-dialog').showModal();
  }

  function parseName(name) {
    const base = name.replace(/\.pdf$/i, '').trim();
    const m = /^(\d{4})[-_](.+?)[-_](.+)$/.exec(base);
    if (!m) return { title_zh: base };
    return { year: m[1], journal_abbr: m[2].trim(), title_zh: m[3].trim() };
  }

  async function sha256Hex(file) {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function submitUpload(e) {
    e.preventDefault();
    if (state.busy) return;
    const file = $('pdf').files[0];
    if (!file) return;
    if (file.size > MAX_FILE) return uploadMsg('这个 PDF 超过 50MB，免费存储放不下，请先压缩。');
    if (!state.ws) return uploadMsg('请先进入一个文献库。');

    const title = $('u-title-zh').value.trim();
    if (!title) return uploadMsg('请填写中文标题。');

    const submit = $('upload-submit');
    state.busy = true;
    setBusy(submit, true, '上传中…');
    $('upload-msg').textContent = '正在计算文件指纹…';

    let paperId = null;
    let storagePath = null;
    try {
      const hash = await sha256Hex(file);
      const dup = await sb.from('paper_docs')
        .select('id')
        .eq('workspace_id', state.ws.id)
        .eq('sha256', hash)
        .limit(1);
      if (dup.error) throw dup.error;
      if (dup.data && dup.data.length) throw new Error('这篇 PDF 已经在库里了（内容完全相同）。');

      $('upload-msg').textContent = '正在写入题录…';
      const { data: inserted, error } = await sb.from('papers').insert({
        workspace_id: state.ws.id,
        title_zh: title,
        title_en: $('u-title-en').value.trim() || null,
        year: $('u-year').value.trim() || null,
        journal: $('u-journal').value.trim() || null,
        journal_abbr: $('u-journal-abbr').value.trim() || null,
        category: $('u-category').value || '待核实',
        authors: splitList($('u-authors').value),
        tags: splitList($('u-tags').value),
        doi: $('u-doi').value.trim() || null,
        abstract_zh: $('u-abstract').value.trim() || null
      }).select().single();
      if (error) throw error;
      paperId = inserted.id;

      $('upload-msg').textContent = '正在上传 PDF…';
      storagePath = state.ws.id + '/' + paperId + '/' + hash.slice(0, 12) + '.pdf';
      const up = await sb.storage.from('papers').upload(storagePath, file, {
        contentType: 'application/pdf',
        upsert: false
      });
      if (up.error) throw up.error;

      const { error: docError } = await sb.from('paper_docs').insert({
        paper_id: paperId,
        workspace_id: state.ws.id,
        storage_path: storagePath,
        file_name: file.name,
        role: 'main',
        sha256: hash,
        size_bytes: file.size
      });
      if (docError) throw docError;

      $('upload-dialog').close();
      await loadData();
      state.current = paperId;
      refresh(false);
      notice('已添加：' + title);
    } catch (err) {
      if (paperId) {
        if (storagePath) await sb.storage.from('papers').remove([storagePath]);
        await sb.from('papers').delete().eq('id', paperId);
      }
      uploadMsg(friendly(err));
    } finally {
      state.busy = false;
      setBusy(submit, false, '上传');
    }
  }

  function uploadMsg(msg) {
    $('upload-msg').textContent = msg;
  }

  /* ---------- 导出 ---------- */

  function chosenPapers() {
    return state.papers.filter((p) => state.chosen.has(p.id));
  }

  function updateExportUI() {
    $('selection-count').textContent = '已选 ' + state.chosen.size + ' 篇';
    $('download').disabled = !state.chosen.size;
    $('export-toggle').textContent = '导出' + (state.chosen.size ? ' (' + state.chosen.size + ')' : '');
  }

  function ris(p) {
    const rows = [];
    const put = (k, v) => {
      if (v) rows.push(k + '  - ' + String(v).replace(/[\r\n]+/g, ' '));
    };
    put('TY', 'JOUR');
    put('TI', titleOf(p));
    for (const a of p.authors || []) put('AU', a);
    put('PY', p.year);
    put('JO', p.journal || p.journal_abbr);
    put('VL', p.volume);
    put('IS', p.issue);
    put('SP', p.pages || p.article_number);
    put('DO', p.doi);
    if (p.doi) put('UR', 'https://doi.org/' + p.doi);
    put('AB', p.abstract_zh);
    for (const t of p.tags || []) put('KW', t);
    rows.push('ER  - ');
    return rows.join('\r\n');
  }

  function enw(p) {
    const rows = ['%0 Journal Article'];
    const put = (k, v) => {
      if (v) rows.push(k + ' ' + String(v).replace(/[\r\n]+/g, ' '));
    };
    for (const a of p.authors || []) put('%A', a);
    put('%T', titleOf(p));
    put('%D', p.year);
    put('%J', p.journal || p.journal_abbr);
    put('%V', p.volume);
    put('%N', p.issue);
    put('%P', p.pages || p.article_number);
    put('%R', p.doi);
    if (p.doi) put('%U', 'https://doi.org/' + p.doi);
    put('%X', p.abstract_zh);
    for (const t of p.tags || []) put('%K', t);
    return rows.join('\r\n');
  }

  function bib(p) {
    const esc = (v) => String(v ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/[\\{}%#&_$^~]/g, (c) => '\\' + c);
    const parts = [];
    const add = (k, v) => { if (v) parts.push('  ' + k + ' = {' + v + '}'); };
    add('title', esc(titleOf(p)));
    add('author', (p.authors || []).map(esc).join(' and '));
    add('year', esc(p.year));
    add('journal', esc(p.journal || p.journal_abbr));
    add('volume', esc(p.volume));
    add('number', esc(p.issue));
    add('pages', esc(p.pages || p.article_number).replace(/\s*[-–—]+\s*/g, '--'));
    add('doi', esc(p.doi));
    return '@article{shanhai' + p.id.replace(/-/g, '') + ',\n' + parts.join(',\n') + '\n}';
  }

  function csv(rows) {
    const head = ['中文标题', '英文标题', '作者', '年份', '期刊', '卷', '期', '页码/文章号', 'DOI', '分类', '标签', '中文摘要'];
    const body = rows.map((p) => [
      p.title_zh, p.title_en, (p.authors || []).join('; '), p.year,
      p.journal || p.journal_abbr, p.volume, p.issue, p.pages || p.article_number,
      p.doi, p.category, (p.tags || []).join('; '), p.abstract_zh
    ]);
    const quote = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    return '\uFEFF' + [head, ...body].map((r) => r.map(quote).join(',')).join('\r\n') + '\r\n';
  }

  function saveBlob(blob, name) {
    const a = el('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  function exportSelected() {
    const rows = chosenPapers();
    if (!rows.length) return;
    const fmt = $('format').value;
    let text = '';
    let name = 'ShanHai-' + rows.length;
    if (fmt === 'ris') { text = rows.map(ris).join('\r\n\r\n') + '\r\n'; name += '.ris'; }
    else if (fmt === 'enw') { text = rows.map(enw).join('\r\n\r\n') + '\r\n'; name += '.enw'; }
    else if (fmt === 'bib') { text = rows.map(bib).join('\n\n') + '\n'; name += '.bib'; }
    else { text = csv(rows); name += '.csv'; }
    saveBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), name);
    notice('已导出 ' + rows.length + ' 篇。');
  }

  /* ---------- 面板 ---------- */

  function togglePane(which, on) {
    document.body.classList.toggle(which + '-off', !on);
    const control = which === 'nav' ? $('nav-toggle') : $('detail-toggle');
    control.setAttribute('aria-expanded', String(on));
    localStorage.setItem('shanhai.' + which + '-open', on ? '1' : '0');
  }

  function initPanes() {
    for (const [key, control] of [['nav', 'nav-toggle'], ['info', 'detail-toggle']]) {
      const saved = localStorage.getItem('shanhai.' + key + '-open');
      const open = saved === null ? !matchMedia('(max-width:850px)').matches : saved === '1';
      document.body.classList.toggle(key + '-off', !open);
      $(control).setAttribute('aria-expanded', String(open));
      $(control).onclick = () => togglePane(key, document.body.classList.contains(key + '-off'));
    }
  }

  function initGrips() {
    for (const [id, prop, pane, sign, min] of [
      ['left-grip', '--nav', 'nav', 1, 150],
      ['right-grip', '--info', 'detail', -1, 260]
    ]) {
      const grip = $(id);
      let drag = null;
      const saved = Number(localStorage.getItem('shanhai.' + id));
      if (Number.isFinite(saved) && saved > 0) document.body.style.setProperty(prop, saved + 'px');
      const resize = (w) => {
        const n = Math.round(Math.max(min, Math.min(w, innerWidth * (sign === 1 ? 0.32 : 0.62))));
        document.body.style.setProperty(prop, n + 'px');
        return n;
      };
      grip.onpointerdown = (e) => {
        if (e.button || drag) return;
        drag = { x: e.clientX, w: $(pane).getBoundingClientRect().width, id: e.pointerId };
        grip.setPointerCapture(e.pointerId);
      };
      grip.onpointermove = (e) => {
        if (drag && drag.id === e.pointerId) resize(drag.w + (e.clientX - drag.x) * sign);
      };
      grip.onlostpointercapture = grip.onpointercancel = grip.onpointerup = () => {
        if (drag) {
          drag = null;
          localStorage.setItem('shanhai.' + id, String(Math.round($(pane).getBoundingClientRect().width)));
        }
      };
      grip.ondblclick = () => {
        document.body.style.removeProperty(prop);
        localStorage.removeItem('shanhai.' + id);
      };
    }
  }

  /* ---------- 事件 ---------- */

  function bindEvents() {
    $('join-form').onsubmit = async (e) => {
      e.preventDefault();
      const code = $('invite-code').value.trim().toUpperCase();
      if (!code) return;
      const submit = $('join-submit');
      $('gate-msg').textContent = '';
      setBusy(submit, true, '正在进入…');
      try {
        await ensureSession();
        const adm = await sb.rpc('join_as_admin', { p_code: code });
        let row = adm.error ? null : (Array.isArray(adm.data) ? adm.data[0] : adm.data);
        if (!row) {
          const res = await sb.rpc('join_workspace', { p_code: code });
          if (res.error) throw res.error;
          row = Array.isArray(res.data) ? res.data[0] : res.data;
        }
        if (!row) throw new Error('邀请码无效');
        state.codes[row.id] = code;
        saveCodes();
        await loadMemberships(row.id);
        $('invite-code').value = '';
      } catch (err) {
        $('gate-msg').textContent = friendly(err);
      } finally {
        setBusy(submit, false, '进入文献库');
      }
    };

    async function renderAdminList() {
      const box = $('admin-list');
      box.replaceChildren(el('p', 'file', '加载中…'));
      const { data, error } = await sb.rpc('admin_list_workspaces');
      if (error) {
        box.replaceChildren(el('p', 'file', friendly(error)));
        return;
      }
      const rows = Array.isArray(data) ? data : [];
      box.replaceChildren();
      if (!rows.length) {
        box.append(el('p', 'file', '还没有文献库'));
        return;
      }
      rows.forEach((w, i) => {
        const row = el('div', 'admin-row');
        const info = el('div', 'admin-info');
        const meta = [w.invite_code, String(w.created_at || '').slice(0, 10), w.papers + ' 篇'].filter(Boolean).join(' · ');
        info.append(el('strong', '', w.name), el('span', 'file', meta));
        if (i === 0) {
          row.append(info, el('span', 'chip', '主库'));
          box.append(row);
          return;
        }
        const del = btn('删除', async () => {
          if (!confirm('删除「' + w.name + '」？成员将立即无法访问，文献和附件一并删除，无法恢复。')) return;
          del.disabled = true;
          const r = await sb.rpc('admin_delete_workspace', { p_id: w.id });
          if (r.error) {
            del.disabled = false;
            return notice(friendly(r.error));
          }
          notice('已删除「' + w.name + '」');
          await renderAdminList();
          await loadMemberships(state.ws ? state.ws.id : undefined);
        }, 'danger');
        row.append(info, del);
        box.append(row);
      });
    }

    async function openAdminDialog() {
      $('admin-msg').textContent = '';
      $('admin-form').reset();
      $('admin-dialog').showModal();
      await renderAdminList();
    }

    $('admin-manage').onclick = openAdminDialog;
    $('admin-cancel').onclick = () => $('admin-dialog').close();
    $('gate-logout').onclick = async () => {
      try { await sb.auth.signOut(); } catch {}
      localStorage.removeItem('shanhai.ws');
      localStorage.removeItem('shanhai.codes');
      location.reload();
    };
    $('admin-form').onsubmit = async (e) => {
      e.preventDefault();
      const submit = $('admin-submit');
      const name = $('admin-name').value.trim();
      setBusy(submit, true, '创建中…');
      $('admin-msg').textContent = '';
      try {
        await ensureSession();
        const { data, error } = await sb.rpc('create_workspace_for_owner', { p_name: name });
        if (error) throw error;
        const row = Array.isArray(data) ? data[0] : data;
        if (!row) throw new Error('创建失败');
        const link = shareLink(row.invite_code);
        $('admin-msg').textContent = '已创建「' + row.name + '」，邀请码：' + row.invite_code + '，邀请链接已复制';
        if (navigator.clipboard) navigator.clipboard.writeText(link).catch(() => {});
        await loadMemberships(state.ws ? state.ws.id : row.id);
      } catch (err) {
        $('admin-msg').textContent = friendly(err);
      } finally {
        setBusy(submit, false, '创建');
      }
    };

    $('logout').onclick = async () => {
      await sb.auth.signOut();
      localStorage.removeItem('shanhai.ws');
      location.reload();
    };

    $('copy-code').onclick = async () => {
      const code = currentCode();
      if (!code) return notice('邀请码由管理员提供，请联系管理员。');
      const ok = await copyText(code);
      notice(ok ? '邀请码已复制' : '复制失败，请手动选择邀请码。');
    };

    $('upload-open').onclick = openUpload;
    $('upload-close').onclick = () => $('upload-dialog').close();
    $('upload-cancel').onclick = () => $('upload-dialog').close();
    $('upload-form').onsubmit = submitUpload;
    document.querySelectorAll('[data-agent-tab]').forEach((tab) => {
      tab.onclick = () => setAgentTab(tab.dataset.agentTab);
    });
    $('agent-library').onchange = () => setAgentTab(agentMode);
    $('copy-prompt').onclick = async () => {
      const text = $('agent-prompt').textContent;
      const ok = await copyText(text);
      notice(ok ? '提示词已复制' : '复制失败，请手动选择文本');
    };
    $('pdf').onchange = (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const parsed = parseName(file.name);
      if (!$('u-title-zh').value) $('u-title-zh').value = parsed.title_zh || '';
      if (!$('u-year').value && parsed.year) $('u-year').value = parsed.year;
      if (!$('u-journal-abbr').value && parsed.journal_abbr) $('u-journal-abbr').value = parsed.journal_abbr;
    };

    $('query').oninput = () => refresh(true);
    $('sort').onchange = () => refresh(true);
    $('prev').onclick = () => { state.page--; renderList(); $('catalog').scrollIntoView(); };
    $('next').onclick = () => { state.page++; renderList(); $('catalog').scrollIntoView(); };

    $('export-toggle').onclick = () => {
      state.exporting = !state.exporting;
      $('exports').hidden = !state.exporting;
      $('export-toggle').setAttribute('aria-expanded', String(state.exporting));
      if (state.exporting) window.scrollTo(0, 0);
    };
    $('pick-page').onclick = () => {
      const pages = Math.max(1, Math.ceil(state.shown.length / PAGE));
      state.page = Math.min(state.page, pages);
      state.shown.slice((state.page - 1) * PAGE, state.page * PAGE).forEach((p) => state.chosen.add(p.id));
      renderList();
      updateExportUI();
    };
    $('pick-all').onclick = () => {
      state.shown.forEach((p) => state.chosen.add(p.id));
      renderList();
      updateExportUI();
    };
    $('pick-none').onclick = () => {
      state.chosen.clear();
      renderList();
      updateExportUI();
    };
    $('download').onclick = exportSelected;
    $('format').onchange = updateExportUI;
  }

  /* ---------- 启动 ---------- */

  async function init() {
    initPanes();
    initGrips();
    bindEvents();
    const code = (new URLSearchParams(location.search).get('code') || '').trim().toUpperCase();
    if (code) {
      $('invite-code').value = code;
      showGate();
      $('join-form').requestSubmit();
      return;
    }
    try {
      const { data } = await sb.auth.getSession();
      if (!data.session) {
        showGate();
        return;
      }
      await sb.auth.getUser();
      showGate();
    } catch (err) {
      showGate(friendly(err));
    }
  }

  init();
})();
