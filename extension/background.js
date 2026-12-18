// Service worker: owns storage (IndexedDB in the extension origin), screenshots, React lookup and export.
// The floating toolbar in the page talks to it with chrome.runtime.sendMessage.
importScripts('lib/util.js', 'lib/zip.js', 'lib/export.js', 'lib/db.js', 'lib/react-info.js', 'lib/redmine.js');
const K = self.KQA;
const WIDGET_FILES = ['lib/util.js', 'lib/render.js', 'content/widget-styles.js', 'content/widget.js'];
const canRun = (url) => /^(https?|file):/.test(url || '');

// ---------- toolbar on/off per tab (survives reloads and navigation in that tab) ----------
async function enabledTabs() {
  return (await chrome.storage.session.get('enabled')).enabled || {};
}
async function setEnabled(tabId, on) {
  const e = await enabledTabs();
  if (on) e[tabId] = true;
  else delete e[tabId];
  await chrome.storage.session.set({ enabled: e });
  chrome.action.setBadgeText({ tabId, text: on ? 'ON' : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#0F6E5C' }).catch(() => {});
}
const inject = (tabId) => chrome.scripting.executeScript({ target: { tabId }, files: WIDGET_FILES });

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id || !canRun(tab.url)) return;
  if ((await enabledTabs())[tab.id]) {
    await setEnabled(tab.id, false);
    chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => window.__kqaWidget && window.__kqaWidget.destroy() }).catch(() => {});
  } else {
    await setEnabled(tab.id, true);
    await inject(tab.id).catch((e) => console.warn('KHDA QA inject failed', e));
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete' || !canRun(tab.url)) return;
  if ((await enabledTabs())[tabId]) {
    chrome.action.setBadgeText({ tabId, text: 'ON' }).catch(() => {});
    inject(tabId).catch(() => {});
  }
});
chrome.tabs.onRemoved.addListener((tabId) => setEnabled(tabId, false));

// ---------- helpers ----------
function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
async function blobToDataUrl(blob) {
  return `data:${blob.type || 'application/octet-stream'};base64,${b64(new Uint8Array(await blob.arrayBuffer()))}`;
}
async function dataUrlToBlob(dataUrl) {
  return (await fetch(dataUrl)).blob();
}
/** Compact list row. Defensive: issues saved by any earlier version must still list correctly. */
const summary = (i) => {
  K.ensureDescription(i);
  const r = i.resolution || null;
  return {
    id: i.id,
    title: i.title || K.titleFrom(i.description, i.element),
    text: String(i.description || '').slice(0, 600), // for search in the list
    severity: i.severity || 'medium',
    status: K.normStatus(i.status),
    scope: (i.scope && i.scope.level) || 'instance',
    url: (i.page && i.page.url) || '',
    route: (i.page && i.page.route) || '',
    pageTitle: (i.page && i.page.title) || '',
    tag: i.element ? i.element.tag : null,
    dev: r ? { status: r.status || '', note: [r.notes, r.verification, r.rootCause].filter(Boolean)[0] || '' } : null,
    reopenCount: (i.history || []).filter((h) => h && h.reopenedAt).length, // only the tester's reopens, not the dev's log
    redmine: i.redmine
      ? { id: i.redmine.id || null, url: i.redmine.url || '', error: i.redmine.error || null, statusId: i.redmine.statusId || i.redmine.lastStatusId || null, statusName: i.redmine.statusName || i.redmine.remoteStatus || '', accepted: !!(i.redmine.acceptedStatusId && i.redmine.acceptedStatusId === (i.redmine.statusId || i.redmine.lastStatusId)) }
      : null,
    redmineFields: i.redmineFields || null, // e.g. Pmo module — the editor reuses the last one
    resolution: r, // the developer's full result — the toolbar turns it into a retest checklist
    createdAt: i.createdAt || '',
    updatedAt: i.updatedAt || i.createdAt || '',
    projectId: K.db.projectOf(i),
  };
};

/** Shrink an image for export so Claude reads it at full value without wasting tokens.
 *  Claude bills images by pixels (~w×h/750 tokens) and downsizes anything over ~1568px anyway. */
async function shrinkForClaude(blob, maxEdge) {
  try {
    const bmp = await createImageBitmap(blob);
    const k = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const c = new OffscreenCanvas(Math.round(bmp.width * k), Math.round(bmp.height * k));
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    const out = await c.convertToBlob({ type: 'image/webp', quality: 0.88 });
    return out.size < blob.size || k < 1 ? out : blob;
  } catch {
    return blob;
  }
}

/** Is Redmine set up, and is the active project linked? (for the toolbar's Redmine menu) */
async function redmineState() {
  const cfg = await rmConfig();
  if (!cfg) return { configured: false };
  const pid = await K.db.getActiveProjectId();
  const p = (await K.db.getProjects()).find((x) => x.id === pid);
  return {
    configured: true,
    linked: !!(p && p.redmine && p.redmine.projectId),
    url: RM.base(cfg.url),
    syncStatus: cfg.syncStatus !== false,
    // Every Redmine status with the bucket it counts in here — the toolbar's status menu.
    statuses: (cfg.statuses || []).map((s) => ({ id: s.id, name: s.name, isClosed: !!s.isClosed, category: RM.categoryOf(cfg, s.id) })),
  };
}

/** Numbers for the round in progress of the active project (shown in the toolbar). */
async function currentRoundSummary() {
  const pid = await K.db.getActiveProjectId();
  const { rounds, events } = await K.db.getRounds(pid);
  const all = K.roundStats(rounds, events);
  const last = all[all.length - 1];
  // After an export the next round has not started yet — show it as "Round N+1, not started".
  // previous = the round just finished (e.g. by Export): its update is the one to send now
  return last && last.inProgress ? last : { n: (last ? last.n : 0) + 1, inProgress: true, notStarted: true, created: 0, closed: 0, reopened: 0, fromDev: 0, total: 0, fixed: 0, previous: last || null };
}

// ---------- Redmine ----------
const RM = K.redmine;
/** Config from local storage (address, key, mappings). null when Redmine is not set up / switched off. */
async function rmConfig() {
  const c = await K.db.getMeta('redmine');
  return c && c.url && c.key && c.enabled !== false ? c : null;
}
/** Redmine project/tracker linked to the issue's project, or null. */
async function rmLink(issue) {
  const p = (await K.db.getProjects()).find((x) => x.id === K.db.projectOf(issue));
  return p && p.redmine && p.redmine.projectId ? p.redmine : null;
}
/** Re-encode a stored screenshot for Redmine (PNG/JPEG display everywhere; WebP may not). */
async function rmImage(blob, maxEdge, type) {
  try {
    const bmp = await createImageBitmap(blob);
    const k = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
    const c = new OffscreenCanvas(Math.round(bmp.width * k), Math.round(bmp.height * k));
    const ctx = c.getContext('2d');
    if (type === 'image/jpeg') {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
    }
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    return await c.convertToBlob(type === 'image/jpeg' ? { type, quality: 0.9 } : { type });
  } catch {
    return blob;
  }
}
/** Plain-text description: reads well whether the Redmine server uses Textile or Markdown. */
function rmDescription(issue) {
  K.ensureDescription(issue);
  const el = issue.element;
  const level = (issue.scope && issue.scope.level) || 'instance';
  const vp = issue.environment && issue.environment.viewport;
  const L = [];
  L.push(String(issue.description || '').trim(), '');
  L.push(`Page: ${(issue.page && issue.page.url) || ''}`);
  if (vp) L.push(`Screen size: ${vp.width} x ${vp.height}${issue.page && issue.page.lang ? `, ${issue.page.lang} / ${String(issue.page.dir || 'ltr').toUpperCase()}` : ''}`);
  L.push(`Fix level: ${level.toUpperCase()} - ${(issue.scope && issue.scope.appliesTo) || K.defaultAppliesTo(level, el)}`);
  L.push(`Severity: ${K.severityLabel(issue.severity || 'medium')}`);
  if (issue.flagged && issue.flagged.length) L.push(`Flagged values: ${issue.flagged.map((f) => `${f.property} = ${f.current}`).join('; ')}`);
  if (el) {
    L.push('', 'Where to look:');
    if (el.source) L.push(`- Source: ${el.source}`);
    if (el.componentChain && el.componentChain.length) L.push(`- Component: ${el.componentChain.slice(-4).join(' > ')}`);
    if (el.selector) L.push(`- Selector: ${el.selector}`);
    const now = K.exporter.currentStyles(el);
    if (now) L.push(`- Current: ${now}`);
  }
  if (issue.figma && issue.figma.url) L.push('', `Figma: ${issue.figma.url}`);
  L.push('', `Screenshots attached. QA ID: ${issue.id} (KHDA Visual QA)`);
  return L.join('\n');
}
const rmSubject = (issue) => String(issue.title || K.titleFrom(issue.description, issue.element)).slice(0, 250);

/**
 * Project-specific Redmine fields beyond title/description/severity.
 * link.extraFields = { [key]: { name, kind, param?, type, mode, value, values, multiple, required } }
 *  - key: a custom field id ("12") or "core:<param>" for a built-in field (e.g. "core:category_id")
 *  - type: list | date | number | text      values: ["A", "B"] or [{ v: 7, label: "Sprint 3" }]
 *  - mode: ask (chosen per bug in the editor) | fixed (same value for every bug) | today | off
 */
const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
function rmFieldValue(f, picked) {
  let v = f.mode === 'fixed' ? f.value : f.mode === 'today' ? todayIso() : picked;
  if (v == null || v === '' || (Array.isArray(v) && !v.length)) return null;
  if (f.type === 'number' && !Array.isArray(v)) v = Number(v);
  if (f.multiple && !Array.isArray(v)) v = [v];
  return v;
}
function rmExtraFields(link, issue) {
  const fields = [];
  const core = {};
  const missing = [];
  for (const [key, f] of Object.entries(link.extraFields || {})) {
    if (!f || f.mode === 'off' || (link.severityField && String(link.severityField.id) === String(key))) continue;
    const v = rmFieldValue(f, (issue.redmineFields || {})[key]);
    if (v == null) {
      if (f.mode === 'ask') missing.push(f.name);
      continue;
    }
    if (key.startsWith('core:')) core[f.param || key.slice(5)] = v;
    else fields.push({ id: Number(key), value: v });
  }
  return { fields, core, missing };
}

/** The create request for a bug (without screenshots). `sample` fills "ask" fields with a valid example (for the check). */
function rmIssuePayload(cfg, link, issue, sample = false) {
  const payload = { project_id: link.projectId, subject: rmSubject(issue), description: rmDescription(issue) };
  if (link.trackerId) payload.tracker_id = link.trackerId;
  const pr = cfg.priority && cfg.priority[issue.severity || 'medium'];
  if (pr) payload.priority_id = pr;
  const sevVal = rmSeverityValue(link, issue.severity);
  const cf = [];
  if (link.severityField && link.severityField.id && sevVal) cf.push({ id: link.severityField.id, value: sevVal });
  let picked = issue.redmineFields || {};
  if (sample) {
    picked = {};
    for (const [key, f] of Object.entries(link.extraFields || {})) {
      if (f.mode !== 'ask') continue;
      const first = (f.values || [])[0];
      picked[key] = f.type === 'date' ? todayIso() : f.type === 'number' ? 1 : first != null ? (typeof first === 'object' ? first.v : first) : 'Test';
    }
  }
  const { fields, core, missing } = rmExtraFields(link, { ...issue, redmineFields: picked });
  cf.push(...fields.filter((f) => !cf.some((x) => x.id === f.id)));
  if (cf.length) payload.custom_fields = cf;
  if (link.assigneeId) payload.assigned_to_id = link.assigneeId;
  Object.assign(payload, core);
  return { payload, missing };
}

/**
 * Turn Redmine's "X cannot be blank" labels into fields of the project. Severity-like fields are filled
 * from the bug's severity, a list with one choice or "today" for a start date is set automatically, and
 * anything else is asked for on each bug. Returns { extra, sevPatch, known, auto, unknown }.
 */
function rmResolveRequired(link, names, setup, lists) {
  const extra = { ...(link.extraFields || {}) };
  const known = [];
  const auto = [];
  const unknown = [];
  let sevPatch = null;
  const fields = (setup && setup.fields) || [];
  for (const name of names) {
    const lc = name.toLowerCase();
    const custom = fields.find((x) => x.name.toLowerCase() === lc);
    // Severity-like custom field → from the bug's own severity.
    if (custom && /severity|criticality|impact/i.test(name) && custom.values.length) {
      const map = { ...RM.defaultSeverityMap(custom.values), ...((link.severityField && link.severityField.id === custom.id && link.severityMap) || {}) };
      if (Object.values(map).some(Boolean)) {
        sevPatch = { severityField: { id: custom.id, name: custom.name }, severityMap: map, severityFieldChosen: true };
        delete extra[custom.id];
        auto.push(custom.name);
        continue;
      }
    }
    // Built-in field made compulsory by the project's workflow (Category, Target version, dates…).
    const def = !custom && RM.coreField(name);
    if (def) {
      const key = 'core:' + def.param;
      const values = def.source ? (lists && lists[def.source]) || [] : [];
      const was = extra[key] || {};
      let mode = was.mode && was.mode !== 'off' ? was.mode : def.mode || 'ask';
      let value = was.value != null && was.value !== '' ? was.value : def.value || '';
      if (def.type === 'list' && values.length === 1 && mode === 'ask') {
        mode = 'fixed';
        value = values[0].v;
      }
      extra[key] = { name: def.name, kind: 'core', param: def.param, type: def.type, mode, value, values, required: true };
      (mode === 'ask' ? known : auto).push(def.name);
      continue;
    }
    // Any other custom field → ask on each bug (keep a fixed value if one was chosen).
    let key = Object.keys(extra).find((k) => String((extra[k] || {}).name || '').toLowerCase() === lc);
    if (!key && custom) key = String(custom.id);
    if (!key) {
      unknown.push(name);
      continue;
    }
    const was = extra[key] || {};
    const fixed = was.mode === 'fixed' && was.value;
    extra[key] = {
      ...was,
      name: (custom && custom.name) || was.name || name,
      kind: 'custom',
      type: was.type || 'list',
      mode: fixed ? 'fixed' : 'ask',
      values: (custom && custom.values) || was.values || [],
      multiple: !!((custom && custom.multiple) || was.multiple),
      required: true,
    };
    if (!extra[key].values.length) extra[key].type = 'text';
    (fixed ? auto : known).push(extra[key].name);
  }
  return { extra, sevPatch, known, auto, unknown };
}

async function rmSaveLink(pid, patch) {
  const ps = await K.db.getProjects();
  const p = ps.find((x) => x.id === pid);
  if (!p || !p.redmine) return null;
  p.redmine = { ...p.redmine, ...patch };
  await K.db.saveProjects(ps);
  return p.redmine;
}

/**
 * Find out what Redmine requires for a new bug in this project — without creating one — and set the
 * project up for it. Runs when a project is linked, from Settings, and before the first bug is sent.
 */
async function rmCheckProject(pid) {
  const cfg = await rmConfig();
  if (!cfg) throw new Error('Redmine is not set up — add it in Settings → Redmine.');
  const project = (await K.db.getProjects()).find((p) => p.id === pid);
  let link = project && project.redmine && project.redmine.projectId ? project.redmine : null;
  if (!link) throw new Error('This project is not linked to a Redmine project yet.');
  const [setup, lists] = await Promise.all([RM.projectSetup(cfg, link.projectId).catch(() => null), RM.projectLists(cfg, link.projectId)]);
  const probe = { id: 'CHECK', title: 'check', description: 'Requirement check from KHDA Visual QA — not saved.', severity: 'medium', page: {}, scope: { level: 'instance' } };
  // 1. What is missing or not accepted?
  const first = await RM.checkRequired(cfg, rmIssuePayload(cfg, link, probe, true).payload);
  if (first.createdId) throw new Error(`Unexpected: Redmine created #${first.createdId} during the check. Please delete it in Redmine.`);
  const r = rmResolveRequired(link, first.blank, setup, lists);
  // keep list choices for built-in fields fresh
  for (const [key, f] of Object.entries(r.extra)) if (key.startsWith('core:') && RM.coreField(f.name) && RM.coreField(f.name).source) f.values = lists[RM.coreField(f.name).source] || f.values;
  link = await rmSaveLink(pid, { ...(r.sevPatch || {}), extraFields: r.extra });
  // 2. Confirm: with the fields now set up, does Redmine accept a bug?
  const second = await RM.checkRequired(cfg, rmIssuePayload(cfg, link, probe, true).payload);
  const required = [...new Set([...(link.requiredCheck ? link.requiredCheck.required : []), ...first.blank])];
  const check = {
    at: K.isoLocal(),
    trackerId: link.trackerId || null,
    required,
    ask: Object.values(link.extraFields || {}).filter((f) => f.required && f.mode === 'ask').map((f) => f.name),
    unknown: [...new Set([...r.unknown, ...second.blank])],
    invalid: second.invalid,
    other: second.other,
    ok: !second.blank.length && !second.invalid.length && !second.other.length,
  };
  await rmSaveLink(pid, { requiredCheck: check });
  return check;
}

/**
 * Redmine severity value for a bug. If the exact level has no value (e.g. no "Critical" seen yet),
 * use the closest level that has one, so the bug is never sent with a blank required Severity.
 */
function rmSeverityValue(link, severity) {
  if (!link.severityField || !link.severityMap) return '';
  const order = {
    critical: ['critical', 'high', 'medium', 'low'],
    high: ['high', 'critical', 'medium', 'low'],
    medium: ['medium', 'high', 'low', 'critical'],
    low: ['low', 'medium', 'high', 'critical'],
  }[severity || 'medium'] || ['medium', 'high', 'low', 'critical'];
  return order.map((k) => link.severityMap[k]).find(Boolean) || '';
}

/** Create the Redmine issue (with screenshots) or update its subject/description. Mutates issue.redmine. */
async function rmPush(issue, retried = false) {
  const cfg = await rmConfig();
  let link = cfg && (await rmLink(issue));
  if (!cfg || !link) return { skipped: true };
  const pid = K.db.projectOf(issue);
  if (issue.redmine && issue.redmine.id) {
    const { fields, core } = rmExtraFields(link, issue);
    const upd = { subject: rmSubject(issue), description: rmDescription(issue), notes: 'Description updated from KHDA Visual QA.', ...core };
    if (fields.length) upd.custom_fields = fields;
    await RM.updateIssue(cfg, issue.redmine.id, upd);
    issue.redmine = { ...issue.redmine, syncedAt: K.isoLocal(), error: null };
    return { updated: issue.redmine.id };
  }
  // First bug for this project (or its tracker changed): ask Redmine what it requires before sending.
  if (!link.requiredCheck || link.requiredCheck.trackerId !== (link.trackerId || null)) {
    try {
      await rmCheckProject(pid);
      link = await rmLink(issue);
    } catch {
      /* the create below reports any problem */
    }
  }
  const { payload, missing } = rmIssuePayload(cfg, link, issue);
  if (missing.length) throw new Error(`Choose ${missing.map((n) => `“${n}”`).join(' and ')} for this bug — open it, pick a value and save.`);
  const uploads = [];
  if (cfg.attach !== false) {
    for (const [kind, max, type, suffix] of [
      ['element', 1600, 'image/png', 'element.png'],
      ['annotated', 1920, 'image/jpeg', 'screen.jpg'],
    ]) {
      const b = await K.db.getBlob(`${issue.id}:${kind}`);
      if (!b) continue;
      const filename = `${issue.id}-${suffix}`;
      uploads.push({ token: await RM.upload(cfg, await rmImage(b, max, type), filename), filename, content_type: type });
    }
  }
  if (uploads.length) payload.uploads = uploads;
  let created;
  try {
    created = await RM.createIssue(cfg, payload);
  } catch (e) {
    const names = RM.blankFieldNames(e.message);
    if (!names.length || retried) {
      if (names.length) throw new Error(`Redmine still needs ${names.map((n) => `“${n}”`).join(' and ')} — check Settings → this project → Redmine.`);
      throw e;
    }
    // Something new is required (the project's rules changed): learn it, then retry or ask.
    let check = null;
    try {
      check = await rmCheckProject(pid);
    } catch {
      /* fall through */
    }
    const after = rmIssuePayload(cfg, await rmLink(issue), issue);
    if (!after.missing.length && !(check && check.unknown.length)) return rmPush(issue, true);
    const need = after.missing.length ? after.missing : (check && check.unknown) || names;
    throw new Error(
      after.missing.length
        ? `Redmine needs ${need.map((n) => `“${n}”`).join(' and ')} for this project. Open the bug, choose it and save again.`
        : `Redmine needs ${need.map((n) => `“${n}”`).join(' and ')}, which the extension can't fill in — open Settings → this project → Redmine.`
    );
  }
  const st = created.status || {};
  issue.redmine = { id: created.id, url: RM.issueUrl(cfg, created.id), statusId: st.id || null, statusName: st.name || '', lastStatusId: st.id || null, syncedAt: K.isoLocal(), error: null };
  return { created: created.id };
}

/** Bucket of the issue's current Redmine status. A status the tester accepted (e.g. Rejected) counts as closed. */
function rmCategory(cfg, issue) {
  const rm = issue.redmine || {};
  const sid = rm.statusId || rm.lastStatusId;
  if (!sid) return K.normStatus(issue.status);
  if (rm.acceptedStatusId && rm.acceptedStatusId === sid) return 'closed';
  return RM.categoryOf(cfg, sid);
}
const rmStatusName = (cfg, id) => ((cfg.statuses || []).find((x) => x.id === id) || {}).name || `status ${id}`;

/** Move the issue into a bucket (status, history, retest result, round events). Returns true when it changed. */
async function applyCategory(issue, cat, { note = '', statusName = '', source = 'tester', at = '' } = {}) {
  const local = K.normStatus(issue.status);
  if (cat === local) return false;
  const pid = K.db.projectOf(issue);
  if (cat === 'reopened') {
    // Keep the developer's previous attempt + the reason, so the next fix sees both.
    issue.history = [...(issue.history || []), { ...(issue.resolution || {}), reopenedAt: K.isoLocal(), reopenNote: String(note || '').trim() }];
    issue.resolution = null;
  } else if (K.RETEST.includes(cat)) {
    const prev = issue.resolution && issue.resolution.source !== 'redmine' && !note ? issue.resolution : null;
    issue.resolution = prev
      ? { ...prev, status: cat, redmineStatus: statusName || prev.redmineStatus }
      : { status: cat, notes: note || (statusName ? `Redmine status: ${statusName}` : ''), resolvedAt: at || K.isoLocal(), source: 'redmine', redmineStatus: statusName };
  }
  const type = K.RETEST.includes(cat) ? 'devResult' : cat === 'closed' || cat === 'reopened' ? cat : 'status';
  await K.db.logEvent(pid, type, issue.id, { to: cat, from: local });
  issue.status = cat;
  issue.statusFrom = source;
  issue.updatedAt = K.isoLocal();
  return true;
}

/**
 * Change the status in Redmine FIRST, then read back what Redmine really has and mirror that here.
 * `redmineStatusId` = a status picked from the Redmine list; otherwise `status` (closed / reopened / open)
 * goes through the Settings mapping. Throws (and changes nothing here) when Redmine refuses the request.
 */
async function rmSetStatus(cfg, issue, { status, redmineStatusId, note }) {
  const rid = issue.redmine.id;
  const curId = issue.redmine.statusId || issue.redmine.lastStatusId || null;
  const cur = (cfg.statuses || []).find((x) => x.id === curId);
  // Closing an issue whose Redmine status is already a closed one (Rejected, Out of Scope…) = the tester accepts it.
  const acceptOnly = !redmineStatusId && status === 'closed' && !!(cur && cur.isClosed);
  const sid = redmineStatusId ? Number(redmineStatusId) : acceptOnly ? curId : (cfg.statusOut || {})[status] || null;
  if (!sid) throw new Error(`No Redmine status is chosen for "${K.STATUS_LABEL[status] || status}" — pick one in Settings → Redmine.`);
  const want = acceptOnly ? 'closed' : RM.categoryOf(cfg, sid);
  const name = rmStatusName(cfg, sid);
  const notes =
    want === 'reopened'
      ? `Reopened after retest (KHDA Visual QA):\n${note || ''}`.trim()
      : acceptOnly
        ? `Accepted by the tester as "${name}" (KHDA Visual QA).`
        : want === 'closed'
          ? 'Verified by the tester and closed (KHDA Visual QA).'
          : `Status changed to "${name}" from KHDA Visual QA.${note ? `\n${note}` : ''}`;
  const payload = { notes };
  if (sid !== curId) payload.status_id = sid;
  await RM.updateIssue(cfg, rid, payload); // throws → nothing changes here
  // Redmine silently ignores a status its workflow does not allow — read back what it really has.
  let got = null;
  try {
    const [now] = await RM.issuesStatus(cfg, [rid]);
    got = now && now.status;
  } catch {
    /* fall back to what we asked for */
  }
  if (!got) got = { id: payload.status_id || curId, name: rmStatusName(cfg, payload.status_id || curId) };
  issue.redmine = { ...issue.redmine, statusId: got.id, statusName: got.name, lastStatusId: got.id, acceptedStatusId: acceptOnly && got.id === sid ? sid : null, syncedAt: K.isoLocal(), error: null };
  await applyCategory(issue, rmCategory(cfg, issue), { note, statusName: got.name, source: 'tester' });
  if (payload.status_id && got.id !== sid)
    return `Redmine #${rid} kept the status "${got.name}" — its workflow does not allow "${name}" from there. Your comment was added.`;
  return null;
}

/** Redmine status for a bucket: the Settings choice (Open / Reopened / Closed), else the first Redmine status counted in it. */
function rmTargetStatus(cfg, bucket) {
  const out = (cfg.statusOut || {})[bucket];
  if (out) return out;
  const s = (cfg.statuses || []).find((x) => RM.categoryOf(cfg, x.id) === bucket);
  if (!s && bucket === 'partially-fixed') return rmTargetStatus(cfg, 'fixed'); // most trackers have no 'partly fixed'
  return s ? s.id : null;
}

/**
 * Right after an existing issue is created in Redmine (as New): move it to the Redmine status that
 * matches its status here (Reopen, Dev Fixed, Closed…), with a comment. If the Redmine workflow refuses,
 * the status here is kept (not overwritten by the next refresh) and the mismatch is returned.
 */
let pushing = false;
async function rmInitialStatus(cfg, issue) {
  const bucket = K.normStatus(issue.status);
  const sid = rmTargetStatus(cfg, bucket);
  const cur = issue.redmine.statusId || issue.redmine.lastStatusId || null;
  const fits = (id) => id && (RM.categoryOf(cfg, id) === bucket || (bucket === 'partially-fixed' && RM.categoryOf(cfg, id) === 'fixed'));
  if (cur && fits(cur)) return null;
  if (!sid || sid === cur) {
    issue.statusFrom = 'kept'; // no Redmine status for it — keep the status here
    return null;
  }
  issue.statusFrom = 'kept'; // until Redmine confirms, the next refresh must not overwrite the status here
  const last = (issue.history || []).filter((h) => h && h.reopenedAt).pop();
  const r = issue.resolution || {};
  const devNote = String(r.notes || r.rootCause || r.verification || '').trim().slice(0, 800);
  const notes =
    bucket === 'reopened'
      ? `Reopened after retest (KHDA Visual QA):\n${(last && last.reopenNote) || ''}`.trim()
      : bucket === 'closed'
        ? 'Already verified and closed in KHDA Visual QA before it was sent to Redmine.'
        : `Already marked "${K.STATUS_LABEL[bucket]}" in KHDA Visual QA before it was sent to Redmine.${devNote ? `\nDeveloper's note: ${devNote}` : ''}`;
  await RM.updateIssue(cfg, issue.redmine.id, { status_id: sid, notes });
  let got = null;
  try {
    const [now] = await RM.issuesStatus(cfg, [issue.redmine.id]);
    got = now && now.status;
  } catch {
    /* assume it was applied */
  }
  if (!got) got = { id: sid, name: rmStatusName(cfg, sid) };
  issue.redmine = { ...issue.redmine, statusId: got.id, statusName: got.name, lastStatusId: got.id, syncedAt: K.isoLocal() };
  if (fits(got.id)) {
    issue.statusFrom = RM.categoryOf(cfg, got.id) === bucket ? 'redmine' : 'kept';
    return null;
  }
  return { id: issue.id, redmine: issue.redmine.id, wanted: rmStatusName(cfg, sid), got: got.name };
}

/** Read the Redmine status of every linked issue and mirror it here (Redmine is the source of truth). */
const lastPull = new Map();
async function rmPull(pid, { auto = false } = {}) {
  const cfg = await rmConfig();
  if (!cfg) throw new Error('Redmine is not set up — add it in Settings → Redmine.');
  if (auto && Date.now() - (lastPull.get(pid) || 0) < 120000) return { checked: 0, updated: 0, changes: [], skipped: true };
  lastPull.set(pid, Date.now());
  const linked = (await K.db.getAllIssues()).filter((i) => K.db.projectOf(i) === pid && i.redmine && i.redmine.id);
  if (!linked.length) return { checked: 0, updated: 0, changes: [] };
  const remote = await RM.issuesStatus(cfg, linked.map((i) => i.redmine.id));
  const byId = new Map(remote.map((r) => [r.id, r]));
  const me = cfg.user && cfg.user.id;
  const changes = [];
  for (const issue of linked) {
    const r = byId.get(issue.redmine.id);
    if (!r || !r.status) continue;
    const before = JSON.stringify(issue.redmine);
    const prevId = issue.redmine.statusId || issue.redmine.lastStatusId || null;
    const accepted = issue.redmine.acceptedStatusId === r.status.id ? r.status.id : null;
    issue.redmine = { ...issue.redmine, statusId: r.status.id, statusName: r.status.name, lastStatusId: r.status.id, acceptedStatusId: accepted, remoteStatus: undefined };
    const cat = rmCategory(cfg, issue);
    const from = K.normStatus(issue.status);
    // A result imported from the developer's file stays until Redmine's status itself moves on.
    if (cat === from || ((issue.statusFrom === 'import' || issue.statusFrom === 'kept') && r.status.id === prevId)) {
      if (JSON.stringify(issue.redmine) !== before) await K.db.putIssue(issue);
      continue;
    }
    // Latest comment written by someone other than me = the developer's note.
    let devNote = '';
    if (K.RETEST.includes(cat) || cat === 'reopened') {
      try {
        const journals = await RM.issueJournals(cfg, issue.redmine.id);
        const j = [...journals].reverse().find((x) => x.notes && String(x.notes).trim() && (!me || !x.user || x.user.id !== me));
        devNote = j ? String(j.notes).trim() : '';
      } catch {
        /* comments are a bonus; the status still syncs */
      }
    }
    issue.redmine.syncedAt = K.isoLocal();
    await applyCategory(issue, cat, { note: devNote, statusName: r.status.name, source: 'redmine', at: r.updated_on });
    await K.db.putIssue(issue);
    changes.push({ id: issue.id, redmine: issue.redmine.id, to: cat, from, redmineStatus: r.status.name });
  }
  return { checked: linked.length, updated: changes.length, changes };
}

// ---------- message handlers ----------
const handlers = {
  async state() {
    const issues = (await K.db.getAllIssues()).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return {
      settings: await K.db.getSettings(),
      projects: await K.db.getProjects(),
      activeProject: await K.db.getActiveProjectId(),
      issues: issues.map(summary),
      round: await currentRoundSummary(),
      redmine: await redmineState(),
    };
  },

  /** All rounds of a project with their numbers (for the Rounds page). */
  async rounds({ projectId }) {
    const pid = projectId || (await K.db.getActiveProjectId());
    const { rounds, events } = await K.db.getRounds(pid);
    return K.roundStats(rounds, events);
  },

  async finishRound({ projectId }) {
    const pid = projectId || (await K.db.getActiveProjectId());
    const open = (await K.db.getAllIssues()).filter((i) => K.db.projectOf(i) === pid && K.exporter.isActive(i)).length;
    const reopenedAtEnd = (await K.db.getAllIssues()).filter((i) => K.db.projectOf(i) === pid && K.normStatus(i.status) === 'reopened').length;
    return K.db.finishRound(pid, { openAtEnd: open, reopenedAtEnd });
  },

  /** Open the settings page (projects / preferences / backup) in a tab. */
  async openSettings({ section }) {
    await chrome.tabs.create({ url: chrome.runtime.getURL('options.html') + (section ? '#' + section : '') });
    return true;
  },

  async setActiveProject({ id }) {
    if (!(await K.db.getProjects()).some((p) => p.id === id)) throw new Error('Project not found');
    await K.db.setMeta('activeProject', id);
    return true;
  },

  /** Create (no id) or update a project. New projects remember the site they were created on. */
  async saveProject({ project }, sender) {
    const ps = await K.db.getProjects();
    const name = String(project.name || '').trim();
    if (!name) throw new Error('Give the project a name.');
    const code = (String(project.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '') || name.split(/\s+/).map((w) => w[0]).join('').toUpperCase().replace(/[^A-Z0-9]/g, '')).slice(0, 8) || 'QA';
    const env = String(project.environment || 'UAT');
    if (project.id) {
      const p = ps.find((x) => x.id === project.id);
      if (!p) throw new Error('Project not found');
      Object.assign(p, { name, code, environment: env });
    } else {
      let origin = '';
      try {
        origin = new URL(sender.tab.url).origin;
      } catch {
        /* ignore */
      }
      const p = { id: 'p_' + Math.random().toString(36).slice(2, 9), name, code, environment: env, origin, createdAt: K.isoLocal() };
      ps.push(p);
      await K.db.setMeta('activeProject', p.id);
      project = p;
    }
    await K.db.saveProjects(ps);
    return project.id;
  },

  async deleteProject({ id }) {
    const ps = await K.db.getProjects();
    if (ps.length < 2) throw new Error("This is the only project — it can't be deleted.");
    const n = (await K.db.getAllIssues()).filter((i) => K.db.projectOf(i) === id).length;
    if (n) throw new Error(`This project still has ${n} issue${n === 1 ? '' : 's'}. Delete them first.`);
    await K.db.saveProjects(ps.filter((p) => p.id !== id));
    if ((await K.db.getMeta('activeProject')) === id) await K.db.setMeta('activeProject', ps.find((p) => p.id !== id).id);
    return true;
  },

  async disable(_m, sender) {
    await setEnabled(sender.tab.id, false);
    return true;
  },

  async saveSettings({ settings }) {
    await K.db.saveSettings(settings);
    return true;
  },

  async capture(_m, sender) {
    return chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: 'png' });
  },

  async reactInfo({ token }, sender) {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: sender.tab.id, frameIds: [sender.frameId || 0] },
      world: 'MAIN',
      func: K.reactInfo,
      args: [token],
    });
    return (r && r.result) || null;
  },

  async saveIssue({ issue, raw, images }) {
    const settings = await K.db.getSettings();
    if (!issue.projectId) {
      // A bug belongs to the project of the site it was reported on, whatever project is active.
      let origin = '';
      try {
        origin = new URL((issue.page && issue.page.url) || '').origin;
      } catch {
        /* no page URL */
      }
      const bySite = origin && (await K.db.getProjects()).find((p) => p.origin && p.origin === origin);
      issue.projectId = bySite ? bySite.id : await K.db.getActiveProjectId();
    }
    if (!issue.id) {
      const project = (await K.db.getProjects()).find((p) => p.id === issue.projectId);
      issue.id = await K.db.nextId(settings, project);
      issue.createdAt = issue.createdAt || K.isoLocal();
      await K.db.logEvent(issue.projectId, 'created', issue.id);
    }
    issue.updatedAt = K.isoLocal();
    if (raw) await K.db.putBlob(issue.id + ':raw', await dataUrlToBlob(raw));
    await K.db.deleteBlob(`${issue.id}:full`); // no longer exported (v1.2)
    for (const kind of ['annotated', 'element']) {
      if (images && images[kind]) await K.db.putBlob(`${issue.id}:${kind}`, await dataUrlToBlob(images[kind]));
      else if (kind === 'element') await K.db.deleteBlob(`${issue.id}:element`);
    }
    await K.db.putIssue(issue);
    let redmine = null;
    const cfg = await rmConfig();
    if (cfg && cfg.syncOnSave !== false && (await rmLink(issue))) {
      try {
        redmine = await rmPush(issue);
        if (redmine && redmine.created) {
          const k = await rmInitialStatus(cfg, issue);
          if (k) redmine.kept = k;
        }
      } catch (e) {
        issue.redmine = { ...(issue.redmine || {}), error: e.message };
        redmine = { error: e.message };
      }
      await K.db.putIssue(issue);
    }
    return { id: issue.id, redmine };
  },

  /** Everything the issue details view shows: full text, annotated screenshot, history. Read-only. */
  async issueView({ id }) {
    const i = await K.db.getIssue(id);
    if (!i) throw new Error(`${id} not found`);
    K.ensureDescription(i);
    const shot = (await K.db.getBlob(`${id}:annotated`)) || (await K.db.getBlob(`${id}:raw`));
    const crop = await K.db.getBlob(`${id}:element`);
    return {
      id: i.id,
      description: i.description || '',
      flagged: i.flagged || [],
      figma: (i.figma && i.figma.url) || '',
      scope: (i.scope && i.scope.level) || 'instance',
      appliesTo: (i.scope && i.scope.appliesTo) || '',
      element: i.element ? { tag: i.element.tag, selector: i.element.selector || '', component: (i.element.componentChain || []).slice(-3).join(' › '), source: i.element.source || '' } : null,
      viewport: (i.environment && i.environment.viewport) || null,
      redmineFields: i.redmineFields || null,
      history: (i.history || []).filter((h) => h && h.reopenedAt).map((h) => ({ at: h.reopenedAt, note: h.reopenNote || '' })),
      shot: shot ? await blobToDataUrl(shot) : null,
      crop: crop ? await blobToDataUrl(crop) : null,
      route: (i.page && i.page.route) || '',
    };
  },

  async getIssue({ id }) {
    const issue = await K.db.getIssue(id);
    if (!issue) throw new Error(`${id} not found`);
    const raw = await K.db.getBlob(id + ':raw');
    return { issue: K.ensureDescription(issue), raw: raw ? await blobToDataUrl(raw) : null };
  },

  async deleteIssue({ id }) {
    await K.db.deleteIssue(id);
    return true;
  },

  /** Issues in Redmine: Redmine is changed first and its real status is mirrored here (throws if Redmine refuses).
   *  Other issues: changed here only. */
  async setStatus({ id, status, note, redmineStatusId }) {
    const issue = await K.db.getIssue(id);
    if (!issue) throw new Error(`${id} not found`);
    status = K.normStatus(status);
    const cfg = await rmConfig();
    if (cfg && cfg.syncStatus !== false && issue.redmine && issue.redmine.id) {
      let warning;
      try {
        warning = await rmSetStatus(cfg, issue, { status, redmineStatusId, note });
      } catch (e) {
        throw new Error(`Not changed — Redmine #${issue.redmine.id} could not be updated: ${e.message}`);
      }
      await K.db.putIssue(issue);
      return { warning, status: issue.status, redmineStatus: issue.redmine.statusName };
    }
    if (redmineStatusId) throw new Error('This issue is not in Redmine yet — send it first (Redmine ▾ → Send).');
    await applyCategory(issue, status, { note });
    await K.db.putIssue(issue);
    return { warning: null, status: issue.status };
  },

  // ---- Redmine (settings page + toolbar) ----
  async redmineTest({ url, key }) {
    const cfg = { url, key };
    const user = await RM.currentUser(cfg);
    const meta = await RM.meta(cfg);
    return { user, meta, defaults: RM.defaultMappings(meta) };
  },
  async redmineTrackers({ projectId }) {
    const cfg = await K.db.getMeta('redmine');
    return RM.projectTrackers(cfg, projectId);
  },
  /** Settings: ask Redmine what this project requires (no bug is created) and set the fields up. */
  async redmineCheckProject({ projectId }) {
    return rmCheckProject(projectId);
  },
  async redmineProjectSetup({ projectId }) {
    const cfg = await K.db.getMeta('redmine');
    const setup = await RM.projectSetup(cfg, projectId);
    return { ...setup, severityDefaults: Object.fromEntries(setup.fields.map((f) => [f.id, RM.defaultSeverityMap(f.values)])) };
  },
  async redminePush({ id }) {
    const issue = await K.db.getIssue(id);
    if (!issue) throw new Error(`${id} not found`);
    if (!(await rmConfig())) throw new Error('Redmine is not set up — add it in Settings → Redmine.');
    if (!(await rmLink(issue))) throw new Error('This project is not linked to a Redmine project yet (Settings → Redmine).');
    try {
      const r = await rmPush(issue);
      if (r && r.created) {
        const k = await rmInitialStatus(await rmConfig(), issue);
        if (k) r.kept = k;
      }
      await K.db.putIssue(issue);
      return { ...r, url: issue.redmine && issue.redmine.url };
    } catch (e) {
      issue.redmine = { ...(issue.redmine || {}), error: e.message };
      await K.db.putIssue(issue);
      throw e;
    }
  },
  /** What "Send to Redmine" would do: every issue of the project not in Redmine yet, with the Redmine status it will get. */
  async redminePushPlan({ projectId }) {
    const pid = projectId || (await K.db.getActiveProjectId());
    const cfg = await rmConfig();
    if (!cfg) throw new Error('Redmine is not set up — add it in Settings → Redmine.');
    const project = (await K.db.getProjects()).find((p) => p.id === pid);
    const link = project && project.redmine && project.redmine.projectId ? project.redmine : null;
    const todo = (await K.db.getAllIssues()).filter((i) => K.db.projectOf(i) === pid && !(i.redmine && i.redmine.id));
    const items = todo
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
      .map((i) => {
        const bucket = K.normStatus(i.status);
        const sid = rmTargetStatus(cfg, bucket);
        const needs = link ? rmExtraFields(link, i).missing : [];
        return { id: i.id, title: i.title || K.titleFrom(i.description, i.element), status: bucket, severity: i.severity || 'medium', target: sid ? rmStatusName(cfg, sid) : null, needs };
      });
    const sev = link && link.severityField && link.severityField.id;
    return {
      project: project ? project.name : '',
      link: link ? { name: link.projectName || `#${link.projectId}`, tracker: link.trackerName || '', assignee: link.assigneeName || '', severityField: sev ? link.severityField.name || 'Severity' : '' } : null,
      items,
    };
  },
  /** Send issues of the project that are not in Redmine yet; each one gets the Redmine status matching its status here. */
  async redminePushAll({ projectId, ids }) {
    const pid = projectId || (await K.db.getActiveProjectId());
    const cfg = await rmConfig();
    if (!cfg) throw new Error('Redmine is not set up — add it in Settings → Redmine.');
    if (pushing) throw new Error('Already sending to Redmine — wait for it to finish.');
    const want = Array.isArray(ids) ? new Set(ids) : null;
    const todo = (await K.db.getAllIssues())
      .filter((i) => K.db.projectOf(i) === pid && !(i.redmine && i.redmine.id) && (want ? want.has(i.id) : K.exporter.isActive(i)))
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    if (todo.length && !(await rmLink(todo[0]))) throw new Error('This project is not linked to a Redmine project yet (Settings → Redmine).');
    pushing = true;
    let sent = 0;
    const failed = [];
    const kept = [];
    try {
      for (const issue of todo) {
        try {
          await rmPush(issue);
          sent++;
          const k = await rmInitialStatus(cfg, issue);
          if (k) kept.push(k);
        } catch (e) {
          if (!(issue.redmine && issue.redmine.id)) issue.redmine = { ...(issue.redmine || {}), error: e.message };
          else issue.redmine = { ...issue.redmine, error: `Created, but the status could not be set: ${e.message}` };
          failed.push(`${issue.id}: ${e.message}`);
        }
        await K.db.putIssue(issue);
      }
    } finally {
      pushing = false;
    }
    return { sent, failed, kept };
  },
  async redminePull({ projectId, auto }) {
    return rmPull(projectId || (await K.db.getActiveProjectId()), { auto: !!auto });
  },

  async importJson({ text }) {
    const json = JSON.parse(text);
    if (!Array.isArray(json.issues)) throw new Error('No "issues" list — is this the issues.json from a KHDA QA export?');
    let updated = 0;
    const skipped = [];
    for (const x of json.issues) {
      const issue = await K.db.getIssue(x.id);
      if (!issue) {
        skipped.push(x.id);
        continue;
      }
      const to = x.status ? K.normStatus(x.status) : null;
      // The developer's answer counts once per issue per round (re-importing the same file doesn't double it).
      if (to && K.RETEST.includes(to) && (to !== K.normStatus(issue.status) || JSON.stringify(x.resolution || null) !== JSON.stringify(issue.resolution || null)))
        await K.db.logEvent(K.db.projectOf(issue), 'devResult', issue.id, { to });
      if (to) {
        issue.status = to;
        issue.statusFrom = 'import'; // the developer's file — a later Redmine pull keeps it until Redmine itself changes
      }
      if (x.resolution !== undefined) issue.resolution = x.resolution;
      if (Array.isArray(x.history)) issue.history = x.history;
      issue.updatedAt = K.isoLocal();
      await K.db.putIssue(issue);
      updated++;
    }
    return { updated, skipped };
  },

  /** Full backup: every issue, every image and the ID counters, in one JSON file. */
  async backup() {
    const issues = await K.db.getAllIssues();
    const blobs = {};
    for (const i of issues)
      for (const kind of ['raw', 'annotated', 'element', 'full']) {
        const b = await K.db.getBlob(`${i.id}:${kind}`);
        if (b) blobs[`${i.id}:${kind}`] = await blobToDataUrl(b);
      }
    const meta = await K.db.allMeta();
    if (meta.redmine) meta.redmine = { ...meta.redmine, key: '' }; // never put the API key in a file
    const data = { kind: 'khda-visual-qa-backup', version: 1, createdAt: K.isoLocal(), issues, blobs, meta };
    const bytes = new TextEncoder().encode(JSON.stringify(data));
    const d = K.isoLocal().slice(0, 10);
    await chrome.downloads.download({ url: 'data:application/json;base64,' + b64(bytes), filename: `KHDA-QA-backup-${d}.json`, saveAs: false });
    return { count: issues.length };
  },

  /** Merge a backup: adds missing issues, updates ones that are newer in the backup. Never deletes. */
  async restore({ text }) {
    const data = JSON.parse(text);
    if (data.kind !== 'khda-visual-qa-backup' || !Array.isArray(data.issues)) throw new Error('This is not a KHDA Visual QA backup file.');
    let added = 0;
    let updated = 0;
    for (const issue of data.issues) {
      const cur = await K.db.getIssue(issue.id);
      if (cur && (cur.updatedAt || '') >= (issue.updatedAt || '')) continue;
      await K.db.putIssue(issue);
      for (const [key, url] of Object.entries(data.blobs || {})) if (key.startsWith(issue.id + ':')) await K.db.putBlob(key, await dataUrlToBlob(url));
      cur ? updated++ : added++;
    }
    for (const [key, v] of Object.entries(data.meta || {})) {
      if (key.startsWith('counter:')) await K.db.setMeta(key, Math.max((await K.db.getMeta(key)) || 0, v || 0));
      else if (key === 'settings' && !(await K.db.getMeta('settings'))) await K.db.setMeta(key, v);
      else if (key === 'projects' && Array.isArray(v)) {
        const ps = await K.db.getProjects();
        for (const p of v) if (!ps.some((x) => x.id === p.id)) ps.push(p);
        await K.db.saveProjects(ps);
      }
    }
    return { added, updated };
  },

  /** Delete every issue (and its images) of one project. */
  async clearProject({ projectId }) {
    for (const i of await K.db.getAllIssues()) if (K.db.projectOf(i) === projectId) await K.db.deleteIssue(i.id);
    return true;
  },

  async clearAll() {
    await K.db.clearIssues();
    return true;
  },

  async exportZip({ projectId }) {
    // One project per ZIP. Open + reopened issues in full; everything else listed by title only.
    const pid = projectId || (await K.db.getActiveProjectId());
    const project = (await K.db.getProjects()).find((p) => p.id === pid);
    const all = (await K.db.getAllIssues()).filter((i) => K.db.projectOf(i) === pid);
    if (!all.some(K.exporter.isActive)) throw new Error(all.length ? 'No open or reopened issues to send.' : 'Nothing to export yet.');
    const s = await K.db.getSettings();
    const settings = { ...s, projectName: project.name, projectCode: project.code, environment: project.environment };
    const { folder, files, missing, detailed, listed } = await K.exporter.buildExportFiles(all, settings, K.db.getBlob, {
      exportedAt: K.isoLocal(),
      // Context screenshot: 1280px when there is an element crop, 1568px for whole-screen issues.
      transform: (blob, kind, issue) => shrinkForClaude(blob, kind === 'element' ? 1000 : issue.element ? 1280 : 1568),
    });
    const bytes = await K.makeZipBytes(files.map((f) => ({ name: `${folder}/${f.name}`, data: f.data })));
    await chrome.downloads.download({ url: 'data:application/zip;base64,' + b64(bytes), filename: folder + '.zip', saveAs: false });
    // Sending the report to the developers ends this testing round; the next action starts a new one.
    await K.db.logEvent(pid, 'exported', null, { count: detailed });
    const reopenedAtEnd = (await K.db.getAllIssues()).filter((i) => K.db.projectOf(i) === pid && K.normStatus(i.status) === 'reopened').length;
    const round = await K.db.finishRound(pid, { sent: detailed, openAtEnd: detailed, reopenedAtEnd });
    return { folder, count: detailed, listed, missing, round };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const h = handlers[msg && msg.type];
  if (!h) return false;
  h(msg, sender).then(
    (result) => sendResponse({ ok: true, result }),
    (err) => sendResponse({ ok: false, error: String((err && err.message) || err) })
  );
  return true;
});
