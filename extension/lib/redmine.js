// Redmine REST API client. Runs in the background service worker (no CORS limits there because
// the extension has host access). The API key is read from local storage at call time and is never
// written to exports, backups or logs.
//
// Redmine API used:
//   GET  /users/current.json                         who am I (connection test)
//   GET  /projects.json?limit=100&offset=N           projects I can see (paginated)
//   GET  /projects/:id.json?include=trackers         trackers enabled in a project
//   GET  /issue_statuses.json                        all statuses
//   GET  /enumerations/issue_priorities.json         priorities
//   POST /uploads.json?filename=…  (octet-stream)    upload a file → token
//   POST /issues.json                                create an issue (with upload tokens)
//   PUT  /issues/:id.json                            update status / add a note (journal)
//   GET  /issues.json?issue_id=1,2&status_id=*       current status of many issues
//   GET  /issues/:id.json?include=journals           comments on one issue
(function (K) {
  'use strict';
  const R = {};

  R.base = (url) => String(url || '').trim().replace(/\/+$/, '');

  /** Low-level call. Throws Error with a message a tester can act on. */
  R.call = async (cfg, method, path, { json, blob, query } = {}) => {
    if (!cfg || !cfg.url || !cfg.key) throw new Error('Redmine is not set up — add the address and API key in Settings → Redmine.');
    const qs = query ? '?' + new URLSearchParams(query).toString() : '';
    const headers = { 'X-Redmine-API-Key': cfg.key, Accept: 'application/json' };
    let body;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (blob) {
      headers['Content-Type'] = 'application/octet-stream';
      body = blob;
    }
    let res;
    try {
      res = await fetch(R.base(cfg.url) + path + qs, { method, headers, body, credentials: 'omit', cache: 'no-store' });
    } catch {
      throw new Error(`Can't reach Redmine at ${R.base(cfg.url)} — check the address and your network/VPN.`);
    }
    if (res.status === 204) return null; // PUT /issues/:id.json answers "No Content"
    let data = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        if (res.ok) throw new Error('Redmine answered, but not with JSON — is the address the Redmine home page (not a project page)? Is the REST API enabled?');
      }
    }
    if (res.ok) return data;
    if (res.status === 401) throw new Error('Redmine rejected the API key (401). Check the key under My account → API access key.');
    if (res.status === 403) throw new Error('Redmine says you have no permission for this (403). Ask for access to the project.');
    if (res.status === 404) throw new Error('Not found in Redmine (404) — check the address, project or issue number.');
    if (res.status === 422) {
      const err = new Error('Redmine refused: ' + ((data && data.errors && data.errors.join('; ')) || 'invalid data (422)'));
      err.errors = (data && data.errors) || [];
      throw err;
    }
    throw new Error(`Redmine error ${res.status}${data && data.errors ? ': ' + data.errors.join('; ') : ''}`);
  };

  R.currentUser = async (cfg) => {
    const d = await R.call(cfg, 'GET', '/users/current.json');
    const u = (d && d.user) || {};
    return { id: u.id, login: u.login, name: [u.firstname, u.lastname].filter(Boolean).join(' ') || u.login };
  };

  /** Everything the mapping screens need, in one go. */
  R.meta = async (cfg) => {
    const projects = [];
    for (let offset = 0; offset < 2000; offset += 100) {
      const d = await R.call(cfg, 'GET', '/projects.json', { query: { limit: 100, offset } });
      const list = (d && d.projects) || [];
      projects.push(...list.map((p) => ({ id: p.id, name: p.name, identifier: p.identifier, parent: p.parent ? p.parent.name : '' })));
      if (!list.length || projects.length >= (d.total_count || 0)) break;
    }
    const st = await R.call(cfg, 'GET', '/issue_statuses.json');
    let priorities = [];
    try {
      const pr = await R.call(cfg, 'GET', '/enumerations/issue_priorities.json');
      priorities = ((pr && pr.issue_priorities) || []).map((p) => ({ id: p.id, name: p.name, isDefault: !!p.is_default }));
    } catch {
      /* some servers hide enumerations — priority mapping is then skipped */
    }
    return {
      projects,
      statuses: ((st && st.issue_statuses) || []).map((s) => ({ id: s.id, name: s.name, isClosed: !!s.is_closed })),
      priorities,
    };
  };

  R.projectTrackers = async (cfg, projectId) => {
    const d = await R.call(cfg, 'GET', `/projects/${encodeURIComponent(projectId)}.json`, { query: { include: 'trackers' } });
    return ((d && d.project && d.project.trackers) || []).map((t) => ({ id: t.id, name: t.name }));
  };

  /**
   * What a project needs for creating issues: trackers, custom fields seen on its issues (with the
   * values people actually use — non-admins can't read field definitions) and members to assign to.
   */
  R.projectSetup = async (cfg, projectId) => {
    const trackers = await R.projectTrackers(cfg, projectId);
    const fields = new Map();
    let sampled = 0;
    try {
      const d = await R.call(cfg, 'GET', '/issues.json', { query: { project_id: projectId, status_id: '*', limit: 100, sort: 'id:desc' } });
      for (const i of (d && d.issues) || []) {
        sampled++;
        for (const c of i.custom_fields || []) {
          if (!fields.has(c.id)) fields.set(c.id, { id: c.id, name: c.name, counts: new Map(), filled: 0, multiple: false });
          const f = fields.get(c.id);
          const vals = Array.isArray(c.value) ? c.value : c.value == null || c.value === '' ? [] : [c.value];
          if (Array.isArray(c.value) || c.multiple) f.multiple = true;
          if (vals.length) f.filled++;
          for (const v of vals) f.counts.set(String(v), (f.counts.get(String(v)) || 0) + 1);
        }
      }
    } catch {
      /* no issues readable yet — fields can't be detected */
    }
    // Custom fields are shared across Redmine projects. A new project with no bugs yet tells us nothing,
    // so also learn field names and values from recent bugs in every project this account can see.
    const global = new Map();
    try {
      // up to 300 recent bugs, so rarely used values (e.g. "Critical") are still found
      const all = [];
      for (let offset = 0; offset < 300; offset += 100) {
        const d = await R.call(cfg, 'GET', '/issues.json', { query: { status_id: '*', limit: 100, offset, sort: 'id:desc' } });
        const list = (d && d.issues) || [];
        all.push(...list);
        if (list.length < 100) break;
      }
      for (const i of all)
        for (const c of i.custom_fields || []) {
          if (!global.has(c.id)) global.set(c.id, { id: c.id, name: c.name, counts: new Map(), multiple: false });
          const g = global.get(c.id);
          const vals = Array.isArray(c.value) ? c.value : c.value == null || c.value === '' ? [] : [c.value];
          if (Array.isArray(c.value) || c.multiple) g.multiple = true;
          for (const v of vals) g.counts.set(String(v), (g.counts.get(String(v)) || 0) + 1);
        }
    } catch {
      /* fine — the project sample is used alone */
    }
    // Fields enabled on the project but not used on recent issues yet (names only; values unknown to non-admins).
    try {
      const d = await R.call(cfg, 'GET', `/projects/${encodeURIComponent(projectId)}.json`, { query: { include: 'issue_custom_fields' } });
      for (const c of (d && d.project && d.project.issue_custom_fields) || [])
        if (!fields.has(c.id)) fields.set(c.id, { id: c.id, name: c.name, counts: new Map(), filled: 0, multiple: false });
    } catch {
      /* older Redmine — the issue sample above is enough */
    }
    // Fill in values the project itself hasn't used yet from the cross-project sample.
    for (const f of fields.values()) {
      const g = global.get(f.id);
      if (!g) continue;
      if (g.multiple) f.multiple = true;
      for (const [v, n] of g.counts) if (!f.counts.has(v)) f.counts.set(v, n / 1000); // project's own values rank first
    }
    // A brand-new project (no bugs, no field list): offer the fields used elsewhere, marked as "seen elsewhere".
    if (!fields.size)
      for (const g of global.values()) fields.set(g.id, { id: g.id, name: g.name, counts: new Map(g.counts), filled: 0, multiple: g.multiple, elsewhere: true });
    const members = [];
    try {
      for (let offset = 0; offset < 1000; offset += 100) {
        const d = await R.call(cfg, 'GET', `/projects/${encodeURIComponent(projectId)}/memberships.json`, { query: { limit: 100, offset } });
        const list = (d && d.memberships) || [];
        for (const m of list) if (m.user && !members.some((x) => x.id === m.user.id)) members.push({ id: m.user.id, name: m.user.name, roles: (m.roles || []).map((r) => r.name).join(', ') });
        if (!list.length || offset + list.length >= (d.total_count || 0)) break;
      }
    } catch {
      /* memberships may be hidden — assignment is then skipped */
    }
    return {
      trackers,
      // usedOn = share of recent issues that have a value: ~1 means Redmine most likely requires it.
      fields: [...fields.values()].map((f) => ({
        id: f.id,
        name: f.name,
        multiple: f.multiple,
        elsewhere: !!f.elsewhere,
        usedOn: sampled ? f.filled / sampled : 0,
        values: [...f.counts.entries()].sort((a, b) => b[1] - a[1]).map(([v]) => v),
      })),
      members: members.sort((a, b) => a.name.localeCompare(b.name)),
    };
  };

  /** Default severity → custom-field value, by name (e.g. Critical/Major/Medium/Minor). */
  R.defaultSeverityMap = (values) => {
    const pick = (...res) => {
      for (const re of res) {
        const v = (values || []).find((x) => re.test(x));
        if (v) return v;
      }
      return '';
    };
    return {
      critical: pick(/critical/i, /blocker/i, /urgent/i, /highest/i),
      high: pick(/major/i, /^high$/i, /high/i),
      medium: pick(/medium/i, /normal/i, /moderate/i),
      low: pick(/minor/i, /^low$/i, /low/i, /trivial/i),
    };
  };

  // ---------- what a project requires (works without admin rights) ----------
  // Built-in issue fields a project's workflow can make compulsory, by the label Redmine uses in errors.
  R.CORE_FIELDS = [
    { re: /^assignee$/i, param: 'assigned_to_id', name: 'Assignee', type: 'list', source: 'members' },
    { re: /^category$/i, param: 'category_id', name: 'Category', type: 'list', source: 'categories' },
    { re: /^target version$/i, param: 'fixed_version_id', name: 'Target version', type: 'list', source: 'versions' },
    { re: /^start date$/i, param: 'start_date', name: 'Start date', type: 'date', mode: 'today' },
    { re: /^due date$/i, param: 'due_date', name: 'Due date', type: 'date' },
    { re: /^estimated time$/i, param: 'estimated_hours', name: 'Estimated time', type: 'number' },
    { re: /^% done$/i, param: 'done_ratio', name: '% Done', type: 'number', mode: 'fixed', value: '0' },
    { re: /^parent task$/i, param: 'parent_issue_id', name: 'Parent task', type: 'number' },
  ];
  R.coreField = (label) => R.CORE_FIELDS.find((f) => f.re.test(String(label || '').trim())) || null;

  /** Categories, open target versions and members of a project — the choices for built-in list fields. */
  R.projectLists = async (cfg, projectId) => {
    const out = { categories: [], versions: [], members: [] };
    const pid = encodeURIComponent(projectId);
    try {
      const d = await R.call(cfg, 'GET', `/projects/${pid}/issue_categories.json`);
      out.categories = ((d && d.issue_categories) || []).map((c) => ({ v: c.id, label: c.name }));
    } catch {
      /* hidden or none */
    }
    try {
      const d = await R.call(cfg, 'GET', `/projects/${pid}/versions.json`);
      out.versions = ((d && d.versions) || []).filter((v) => v.status === 'open').map((v) => ({ v: v.id, label: v.name }));
    } catch {
      /* hidden or none */
    }
    try {
      for (let offset = 0; offset < 1000; offset += 100) {
        const d = await R.call(cfg, 'GET', `/projects/${pid}/memberships.json`, { query: { limit: 100, offset } });
        const list = (d && d.memberships) || [];
        for (const m of list) if (m.user && !out.members.some((x) => x.v === m.user.id)) out.members.push({ v: m.user.id, label: m.user.name });
        if (!list.length || offset + list.length >= (d.total_count || 0)) break;
      }
    } catch {
      /* hidden */
    }
    return out;
  };

  /**
   * Ask Redmine what a new bug in this project needs, WITHOUT creating one: the request has an empty
   * title, which Redmine always refuses — and its refusal lists every other field it is missing or
   * does not accept. Returns { blank: [labels], invalid: [labels], other: [messages] }.
   */
  R.checkRequired = async (cfg, issue) => {
    try {
      const d = await R.call(cfg, 'POST', '/issues.json', { json: { issue: { ...issue, subject: '' } } });
      // Should never happen (Redmine requires a subject) — report it rather than hide it.
      return { blank: [], invalid: [], other: [], createdId: d && d.issue && d.issue.id };
    } catch (e) {
      if (!e.errors) throw e;
      const out = { blank: [], invalid: [], other: [] };
      for (const msg of e.errors) {
        let m;
        if (/^subject cannot be blank$/i.test(msg)) continue;
        if ((m = msg.match(/^(.+?) cannot be blank$/i))) out.blank.push(m[1].trim());
        else if ((m = msg.match(/^(.+?) is not included in the list$/i)) || (m = msg.match(/^(.+?) is invalid$/i))) out.invalid.push(m[1].trim());
        else out.other.push(msg);
      }
      return out;
    }
  };


  /** Field names from a Redmine "X cannot be blank" refusal, e.g. ["Pmo module"]. */
  R.blankFieldNames = (message) => [...String(message || '').matchAll(/(?:^|[:;]\s*)([^:;]+?) cannot be blank/gi)].map((m) => m[1].trim());

  R.upload = async (cfg, blob, filename) => {
    const d = await R.call(cfg, 'POST', '/uploads.json', { blob, query: { filename } });
    if (!d || !d.upload || !d.upload.token) throw new Error('Redmine did not accept the screenshot upload.');
    return d.upload.token;
  };

  R.createIssue = async (cfg, issue) => {
    const d = await R.call(cfg, 'POST', '/issues.json', { json: { issue } });
    if (!d || !d.issue || !d.issue.id) throw new Error('Redmine did not return the new issue number.');
    return d.issue;
  };

  R.updateIssue = (cfg, id, issue) => R.call(cfg, 'PUT', `/issues/${encodeURIComponent(id)}.json`, { json: { issue } });

  /** Current status (and update time) of many issues; ids in chunks of 50. */
  R.issuesStatus = async (cfg, ids) => {
    const out = [];
    for (let i = 0; i < ids.length; i += 50) {
      const chunk = ids.slice(i, i + 50);
      const d = await R.call(cfg, 'GET', '/issues.json', { query: { issue_id: chunk.join(','), status_id: '*', limit: 100 } });
      out.push(...((d && d.issues) || []));
    }
    return out;
  };

  R.issueJournals = async (cfg, id) => {
    const d = await R.call(cfg, 'GET', `/issues/${encodeURIComponent(id)}.json`, { query: { include: 'journals' } });
    return (d && d.issue && d.issue.journals) || [];
  };

  R.issueUrl = (cfg, id) => `${R.base(cfg.url)}/issues/${id}`;

  // ---------- defaults by name (the tester can change every mapping) ----------
  const find = (list, ...patterns) => {
    for (const re of patterns) {
      const hit = list.find((x) => re.test(x.name));
      if (hit) return hit.id;
    }
    return null;
  };
  /** Which bucket a Redmine status counts in here (filters, Retest, round stats). Every status gets one.
   *  open = with the developer · fixed / partially-fixed / unresolved = back to the tester to retest or review
   *  reopened = failed retest · closed = done. */
  R.defaultCategory = (s) => {
    const n = String((s && s.name) || '');
    if (/re-?open|fail/i.test(n)) return 'reopened';
    if (/partial/i.test(n)) return 'partially-fixed';
    if (/reject|out of scope|duplicate|won.?t|cannot|can.?t fix|not a bug|enhancement|feedback/i.test(n)) return 'unresolved';
    if (/passed|verified|^closed|closed at|^done$/i.test(n)) return 'closed';
    if (/dev fixed|resolved|fixed|ready for|testing|untested|moved to uat|^qa$/i.test(n)) return 'fixed';
    return s && s.isClosed ? 'closed' : 'open';
  };
  /** Bucket for a status id, using the tester's mapping first. */
  R.categoryOf = (cfg, statusId) => {
    const m = cfg && cfg.statusIn && cfg.statusIn[statusId];
    if (m) return m;
    const s = ((cfg && cfg.statuses) || []).find((x) => x.id === statusId);
    return R.defaultCategory(s || { name: '', isClosed: false });
  };

  R.defaultMappings = (meta) => {
    const S = meta.statuses || [];
    const P = meta.priorities || [];
    const firstOpen = (S.find((s) => !s.isClosed) || {}).id || null;
    const statusOut = {
      open: find(S, /^new$/i, /^open$/i) || firstOpen,
      reopened: find(S, /re-?open/i, /^in progress$/i, /^new$/i) || firstOpen,
      closed: find(S, /^closed$/i, /^done$/i, /verified/i) || (S.find((s) => s.isClosed) || {}).id || null,
    };
    const statusIn = {};
    for (const s of S) statusIn[s.id] = R.defaultCategory(s);
    const priority = {
      critical: find(P, /urgent/i, /immediate/i, /critical/i, /highest/i),
      high: find(P, /^high$/i, /high/i),
      medium: find(P, /^normal$/i, /medium/i) || (P.find((p) => p.isDefault) || {}).id || null,
      low: find(P, /^low$/i, /low/i),
    };
    return { statusOut, statusIn, priority };
  };

  K.redmine = R;
})((globalThis.KQA = globalThis.KQA || {}));
