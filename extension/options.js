// Settings page (opened from the toolbar's ⚙ / "Manage projects"). Runs in the extension's own
// origin, so it reads and writes the same IndexedDB as the background worker directly.
//
// Layout: Projects (list → one page per project, holding EVERYTHING about that project, including its
// Redmine link) · Redmine (connection, sync switches, advanced status/priority mapping) · Rounds ·
// Preferences · Backup.
(() => {
  'use strict';
  const K = window.KQA;
  const db = K.db;
  const $ = (id) => document.getElementById(id);
  const esc = K.escHtml;
  const ENVS = ['UAT', 'SIT', 'DEV', 'STAGING', 'PROD'];

  let toastTimer = 0;
  function toast(msg, kind = '') {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'toast' + (kind ? ' ' + kind : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 3500);
  }
  const send = (type, data = {}) =>
    new Promise((resolve, reject) =>
      chrome.runtime.sendMessage({ type, ...data }, (res) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        res && res.ok ? resolve(res.result) : reject(new Error((res && res.error) || 'No response'));
      })
    );
  const savedFlash = (id) => {
    const el = $(id);
    if (!el) return;
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => (el.hidden = true), 1500);
  };

  // ---------- routing: #projects · #projects/new · #projects/<id> · #redmine · #rounds · #preferences · #backup ----------
  function route() {
    const [section, sub] = (location.hash.replace('#', '') || 'projects').split('/');
    const SECTIONS = ['projects', 'redmine', 'rounds', 'preferences', 'backup'];
    const sec = SECTIONS.includes(section) ? section : 'projects';
    const onProject = sec === 'projects' && !!sub;
    $('s-projects').hidden = sec !== 'projects' || onProject;
    $('s-project').hidden = !onProject;
    for (const s of SECTIONS.slice(1)) $('s-' + s).hidden = s !== sec;
    document.querySelectorAll('[data-nav]').forEach((a) => (a.dataset.nav === sec ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
    closeV();
    if (sec === 'projects') (onProject ? renderProject(sub === 'new' ? null : decodeURIComponent(sub)) : renderProjects());
    if (sec === 'preferences') renderPrefs();
    if (sec === 'rounds') renderRounds();
    if (sec === 'redmine') renderRedmine();
    renderTop();
    window.scrollTo(0, 0);
  }
  window.addEventListener('hashchange', route);

  const getRm = async () => (await db.getMeta('redmine')) || {};
  const rmConnected = (c) => !!(c && c.url && c.key && c.statuses && c.enabled !== false);

  async function renderTop() {
    const c = await getRm();
    const a = $('topConn');
    a.hidden = false;
    a.className = 'conn' + (rmConnected(c) ? ' on' : '');
    a.innerHTML = rmConnected(c) ? `<span class="cdot"></span>Redmine · ${esc((c.user && c.user.name) || 'connected')}` : '<span class="cdot"></span>Redmine not connected';
    const [ps] = await Promise.all([db.getProjects()]);
    $('navWarn').hidden = !ps.some((p) => health(p, c).some((h) => h.level === 'warn'));
  }

  // ---------- projects ----------
  const codeFrom = (name) =>
    name
      .split(/\s+/)
      .map((w) => w[0] || '')
      .join('')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 8) || 'QA';
  const host = (origin) => {
    try {
      return new URL(origin).host;
    } catch {
      return '';
    }
  };
  const SEV_LEVELS = () => K.SEVERITIES.map(([k, l]) => ({ k, l }));

  /** What needs attention on a project: [{ level: 'warn' | 'info', text, fix? }] */
  function health(p, c) {
    const out = [];
    const link = p.redmine && p.redmine.projectId ? p.redmine : null;
    if (!p.origin) out.push({ level: 'warn', text: 'No site set — bugs only reach this project while it is the active one.', fix: 'site' });
    if (rmConnected(c)) {
      if (!link) out.push({ level: 'warn', text: 'Not linked to a Redmine project — its bugs are not sent to Redmine.', fix: 'redmine' });
      else {
        if (!link.severityField) out.push({ level: 'warn', text: 'No Severity field chosen — if Redmine requires Severity, it will refuse these bugs.', fix: 'redmine' });
        else {
          const map = link.severityMap || {};
          const missing = SEV_LEVELS().filter(({ k }) => !map[k]);
          if (missing.length && missing.length < 4)
            out.push({ level: 'warn', text: `No Redmine Severity value for ${missing.map((m) => m.l).join(', ')} — the nearest level's value is used.`, fix: 'redmine' });
          else if (missing.length === 4) out.push({ level: 'warn', text: 'No Severity values chosen — Redmine may refuse these bugs.', fix: 'redmine' });
        }
        const ck = link.requiredCheck;
        if (ck && !ck.ok) out.push({ level: 'warn', text: 'Redmine needs something for new bugs that isn’t set up yet — see “What Redmine needs” below.', fix: 'redmine' });
        const ask = Object.values(link.extraFields || {}).filter((f) => f && f.mode === 'ask');
        if (ask.length) out.push({ level: 'info', text: `Asks for ${ask.map((f) => f.name).join(', ')} on each bug.` });
      }
    }
    return out;
  }
  const healthHtml = (items, withFix) =>
    items
      .map(
        (h) =>
          `<div class="hl ${h.level}"><span class="hi">${h.level === 'warn' ? '!' : 'i'}</span><span>${esc(h.text)}</span>${
            withFix && h.fix ? `<button type="button" class="lnk" data-fix="${h.fix}">${h.fix === 'site' ? 'Add site' : 'Fix'}</button>` : ''
          }</div>`
      )
      .join('');

  async function renderProjects() {
    const [ps, active, issues, c] = await Promise.all([db.getProjects(), db.getActiveProjectId(), db.getAllIssues(), getRm()]);
    const count = (id) => issues.filter((i) => db.projectOf(i) === id).length;
    const open = (id) => issues.filter((i) => db.projectOf(i) === id && ['open', 'reopened'].includes(K.normStatus(i.status))).length;
    $('projList').innerHTML =
      ps
        .map((p) => {
          const n = count(p.id);
          const link = p.redmine && p.redmine.projectId ? p.redmine : null;
          const dest = !rmConnected(c)
            ? ''
            : link
              ? `<span class="dest"><span class="ddot on"></span>Redmine: <b>${esc(link.projectName || '#' + link.projectId)}</b>${link.trackerName ? ` · ${esc(link.trackerName)}` : ''}${link.assigneeName ? ` · ${esc(link.assigneeName)}` : ''}</span>`
              : ''; // the warning below says it
          return `<a class="pcard" href="#projects/${encodeURIComponent(p.id)}">
            <div class="ph">
              <span class="pn">${esc(p.name)}</span>
              <span class="tag">${esc(p.environment || '')}</span>
              ${p.id === active ? '<span class="tag blue">Active</span>' : ''}
              <span class="sp"></span>
              <span class="chev r"></span>
            </div>
            <div class="pm">
              <span>${p.origin ? esc(host(p.origin)) : '<i>No site</i>'}</span>
              <span>${n} issue${n === 1 ? '' : 's'}${n ? ` · ${open(p.id)} open` : ''}</span>
              <span class="mono">${esc(p.code)}-…</span>
            </div>
            ${dest}
            ${healthHtml(health(p, c).filter((h) => h.level === 'warn'), false)}
          </a>`;
        })
        .join('') || '<div class="card empty">No projects yet.</div>';
  }

  // ----- one project -----
  let cur = null; // project id on screen; null = creating
  function setEnv(v) {
    $('pEnv').innerHTML = ENVS.map((e) => `<button type="button" role="radio" data-env="${e}" aria-checked="${e === v}">${e}</button>`).join('');
  }
  const envValue = () => ($('pEnv').querySelector('[aria-checked="true"]') || {}).dataset?.env || 'UAT';
  async function updatePreview() {
    const s = await db.getSettings();
    const code = ($('pCode').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || codeFrom($('pName').value)).slice(0, 8);
    $('idPreview').textContent = `${code}-${s.reporter || 'QA'}-001`;
    $('pCode').placeholder = codeFrom($('pName').value || 'QA');
  }

  async function renderProject(id) {
    cur = id;
    const [ps, active, issues, c] = await Promise.all([db.getProjects(), db.getActiveProjectId(), db.getAllIssues(), getRm()]);
    const p = id ? ps.find((x) => x.id === id) : null;
    if (id && !p) return (location.hash = '#projects');
    const creating = !p;
    $('pdCrumb').textContent = creating ? 'New project' : p.name;
    $('pdTitle').textContent = creating ? 'New project' : p.name;
    $('pdSub').textContent = creating ? 'Name it, then add its site so bugs land in the right place.' : `${p.environment} · ${issues.filter((i) => db.projectOf(i) === p.id).length} issues`;
    $('pdActivate').hidden = creating || p.id === active;
    $('pdCreateFoot').hidden = !creating;
    $('formErr').hidden = true;
    $('pName').value = p ? p.name : '';
    $('pCode').value = p ? p.code : '';
    $('pSite').value = p && p.origin ? p.origin : '';
    setEnv(p ? p.environment : 'UAT');
    updatePreview();
    $('pdHealth').innerHTML = creating ? '' : healthHtml(health(p, c), true);
    $('pdRm').hidden = creating;
    $('pdDanger').hidden = creating;
    if (creating) {
      $('pName').focus();
      return;
    }
    const n = issues.filter((i) => db.projectOf(i) === p.id).length;
    const del = $('pdDelete');
    del.disabled = n > 0 || ps.length < 2;
    $('pdDelWhy').textContent = ps.length < 2 ? 'The only project cannot be deleted.' : n ? `It has ${n} issue${n === 1 ? '' : 's'}. Delete them from the issues panel first.` : 'This cannot be undone.';
    renderProjectRedmine(p, c);
  }

  // Details: create with the button, edit with autosave.
  async function readDetails() {
    const name = $('pName').value.trim();
    if (!name) throw new Error('Give the project a name.');
    let origin = '';
    const site = $('pSite').value.trim();
    if (site) {
      try {
        origin = new URL(/^https?:\/\//.test(site) ? site : 'https://' + site).origin;
      } catch {
        throw new Error('The site is not a valid web address, e.g. https://crm-uat.khda.gov.ae');
      }
    }
    const code = ($('pCode').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || codeFrom(name)).slice(0, 8);
    return { name, code, environment: envValue(), origin };
  }
  const showErr = (m) => {
    $('formErr').textContent = m;
    $('formErr').hidden = !m;
  };
  async function autosaveDetails() {
    if (!cur) return;
    let d;
    try {
      d = await readDetails();
    } catch (e) {
      return showErr(e.message);
    }
    showErr('');
    const ps = await db.getProjects();
    const other = d.origin && ps.find((x) => x.id !== cur && x.origin === d.origin);
    if (other) return showErr(`“${other.name}” already uses this site. Each site should belong to one project.`);
    Object.assign(ps.find((x) => x.id === cur), d);
    await db.saveProjects(ps);
    $('pSite').value = d.origin;
    $('pCode').value = d.code;
    $('pdTitle').textContent = d.name;
    $('pdCrumb').textContent = d.name;
    savedFlash('pdSaved');
    const c = await getRm();
    $('pdHealth').innerHTML = healthHtml(health(ps.find((x) => x.id === cur), c), true);
    renderTop();
  }
  for (const id of ['pName', 'pSite', 'pCode']) {
    $(id).addEventListener('change', autosaveDetails);
    $(id).addEventListener('input', updatePreview);
  }
  $('pEnv').addEventListener('click', (e) => {
    const b = e.target.closest('[data-env]');
    if (!b) return;
    setEnv(b.dataset.env);
    autosaveDetails();
  });
  $('pdForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (cur) return autosaveDetails();
    let d;
    try {
      d = await readDetails();
    } catch (ex) {
      return showErr(ex.message);
    }
    const ps = await db.getProjects();
    const other = d.origin && ps.find((x) => x.origin === d.origin);
    if (other) return showErr(`“${other.name}” already uses this site. Each site should belong to one project.`);
    const p = { id: 'p_' + Math.random().toString(36).slice(2, 9), ...d, createdAt: K.isoLocal() };
    ps.push(p);
    await db.saveProjects(ps);
    await db.setMeta('activeProject', p.id);
    toast(`Project “${p.name}” created`);
    location.hash = '#projects/' + encodeURIComponent(p.id);
  });
  $('pdActivate').onclick = async () => {
    await db.setMeta('activeProject', cur);
    toast('This is now the active project');
    $('pdActivate').hidden = true;
  };
  $('pdDelete').onclick = async () => {
    const ps = await db.getProjects();
    const p = ps.find((x) => x.id === cur);
    if (!p || !confirm(`Delete the project “${p.name}”? This cannot be undone.`)) return;
    await db.saveProjects(ps.filter((x) => x.id !== cur));
    if ((await db.getMeta('activeProject')) === cur) await db.setMeta('activeProject', ps.find((x) => x.id !== cur).id);
    toast('Project deleted');
    location.hash = '#projects';
  };
  $('pdHealth').addEventListener('click', (e) => {
    const b = e.target.closest('[data-fix]');
    if (!b) return;
    if (b.dataset.fix === 'site') {
      $('pSite').focus();
      $('pSite').scrollIntoView({ block: 'center', behavior: 'smooth' });
    } else $('pdRm').scrollIntoView({ block: 'start', behavior: 'smooth' });
  });

  async function setLink(projectId, link) {
    const ps = await db.getProjects();
    const p = ps.find((x) => x.id === projectId);
    if (!p) return;
    p.redmine = link ? { ...(p.redmine || {}), ...link } : null;
    await db.saveProjects(ps);
    savedFlash('pdSaved');
    const c = await getRm();
    if (cur === projectId) $('pdHealth').innerHTML = healthHtml(health(p, c), true);
    renderTop();
  }

  /** The project's Redmine card: project, tracker, assignee, severity values and other required fields. */
  async function renderProjectRedmine(p, c) {
    const body = $('pdRmBody');
    if (!rmConnected(c)) {
      body.innerHTML = `<div class="row"><div><b>Redmine is not connected</b><p class="muted">Connect it once; then link this project here.</p></div><a class="btn" href="#redmine">Connect Redmine</a></div>`;
      return;
    }
    const link = { ...(p.redmine || {}) };
    const save = async (patch) => {
      Object.assign(link, patch);
      await setLink(p.id, patch);
    };
    body.innerHTML = `
      <div class="fgrid">
        <div class="fl">Redmine project</div><div class="fc"><div data-h="proj"></div></div>
      </div>
      <div id="pdRmDetails"></div>`;
    vselect(body.querySelector('[data-h="proj"]'), {
      options: [{ value: '', label: 'Not linked' }, ...(c.projects || []).map((rp) => ({ value: rp.id, label: rp.name, sub: rp.identifier }))],
      value: link.projectId || '',
      placeholder: 'Choose a Redmine project',
      search: (c.projects || []).length > 7,
      onChange: async (v) => {
        const rp = (c.projects || []).find((x) => x.id === v);
        // a different Redmine project has different trackers / fields / members: start fresh
        for (const k of Object.keys(link)) delete link[k];
        await setLink(p.id, null);
        if (v) await save({ projectId: v, projectName: rp && rp.name });
        drawDetails();
      },
    });

    const drawDetails = async () => {
      const box = $('pdRmDetails');
      if (!link.projectId) return (box.innerHTML = `<p class="muted pad">Choose the Redmine project this project's bugs should be created in.</p>`);
      box.innerHTML = `<p class="muted pad"><span class="spin"></span> Reading the project from Redmine…</p>`;
      let setup;
      try {
        setup = await send('redmineProjectSetup', { projectId: link.projectId });
      } catch (err) {
        box.innerHTML = `<div class="err in">${esc(err.message)}</div>`;
        return;
      }
      if (cur !== p.id) return;
      // tracker (default: "Bug")
      const T = setup.trackers;
      const tId = link.trackerId && T.some((t) => t.id === link.trackerId) ? link.trackerId : (T.find((t) => /bug/i.test(t.name)) || T[0] || {}).id;
      if (tId !== link.trackerId) await save({ trackerId: tId || null, trackerName: (T.find((t) => t.id === tId) || {}).name || null });
      // severity field (default: a custom field named "Severity")
      const F = setup.fields.filter((f) => f.values.length);
      if (!link.severityField && !link.severityFieldChosen) {
        const sf = F.find((f) => /severity|criticality|impact/i.test(f.name));
        if (sf) await save({ severityField: { id: sf.id, name: sf.name }, severityMap: setup.severityDefaults[sf.id] });
      }
      const M = setup.members;
      box.innerHTML = `
        <div class="fgrid">
          <div class="fl">Tracker</div><div class="fc"><div data-h="tracker"></div></div>
          <div class="fl">Assign new bugs to<span class="opt">Optional</span></div><div class="fc"><div data-h="assign"></div>${M.length ? '' : '<small class="muted">Project members are not visible to your account.</small>'}</div>
          <div class="fl">Severity field</div><div class="fc"><div data-h="sevf"></div>${F.length ? '' : '<small class="muted">No list fields found yet in Redmine.</small>'}</div>
        </div>
        <div data-h="sevmap"></div>
        <div data-h="extra"></div>`;
      vselect(box.querySelector('[data-h="tracker"]'), { options: T.map((t) => ({ value: t.id, label: t.name })), value: tId, onChange: async (v) => { await save({ trackerId: v, trackerName: (T.find((t) => t.id === v) || {}).name }); drawExtra(true); } });
      vselect(box.querySelector('[data-h="assign"]'), {
        options: [{ value: '', label: 'Nobody — let the team triage' }, ...M.map((m) => ({ value: m.id, label: m.name, sub: m.roles }))],
        value: link.assigneeId || '',
        search: M.length > 7,
        onChange: (v) => save({ assigneeId: v || null, assigneeName: v ? (M.find((m) => m.id === v) || {}).name : null }),
      });
      vselect(box.querySelector('[data-h="sevf"]'), {
        options: [{ value: '', label: "Don't send severity" }, ...F.map((f) => ({ value: f.id, label: f.name, sub: f.values.slice(0, 3).join(' · ') }))],
        value: (link.severityField && link.severityField.id) || '',
        onChange: async (v) => {
          const f = F.find((x) => x.id === v);
          await save(f ? { severityField: { id: f.id, name: f.name }, severityMap: setup.severityDefaults[f.id], severityFieldChosen: true } : { severityField: null, severityMap: null, severityFieldChosen: true });
          drawSev();
          drawExtra();
        },
      });

      // Severity values: one compact row, a value per level.
      const drawSev = () => {
        const el = box.querySelector('[data-h="sevmap"]');
        const f = link.severityField && F.find((x) => x.id === link.severityField.id);
        if (!f) return (el.innerHTML = '');
        el.innerHTML = `<div class="sub"><div class="subh"><b>${esc(f.name)} value for each severity</b><p class="muted">What each severity you pick in the editor becomes in Redmine.</p></div>
          <div class="sevgrid">${SEV_LEVELS()
            .map(({ k, l }) => `<div class="sevc"><span class="sevl"><span class="sd ${k}"></span>${l}</span><div data-sev="${k}"></div></div>`)
            .join('')}</div></div>`;
        for (const { k } of SEV_LEVELS())
          vselect(el.querySelector(`[data-sev="${k}"]`), {
            options: [{ value: '', label: 'Not set' }, ...f.values.map((v) => ({ value: v, label: v }))],
            value: (link.severityMap || {})[k] || '',
            placeholder: 'Not set',
            onChange: (v) => save({ severityMap: { ...(link.severityMap || {}), [k]: v } }),
          });
      };

      // ---- What Redmine requires for this project, and every other field it offers ----
      // Redmine is asked directly (a request with an empty title, which it always refuses, so nothing is
      // created); its answer lists every field it needs. Required fields are set up automatically where
      // possible (severity, a list with one choice, today's date) and otherwise asked for on each bug.
      const optsOf = (f) => (f.values || []).map((x) => (x && typeof x === 'object' ? { v: x.v, label: x.label } : { v: x, label: String(x) }));
      const drawExtra = async (runCheck = true) => {
        const el = box.querySelector('[data-h="extra"]');
        const sevId = link.severityField && link.severityField.id;
        // detected custom fields → entries (first time: filled on ~all recent bugs → "ask")
        const extra = { ...(link.extraFields || {}) };
        let changed = !link.extraFields;
        for (const f of setup.fields.filter((x) => x.id !== sevId)) {
          const was = extra[f.id];
          if (!was) {
            extra[f.id] = { name: f.name, kind: 'custom', type: f.values.length ? 'list' : 'text', mode: !f.elsewhere && f.usedOn >= 0.9 ? 'ask' : 'off', value: '', values: f.values, multiple: f.multiple, elsewhere: !!f.elsewhere };
            changed = true;
          } else if (JSON.stringify(was.values || []) !== JSON.stringify(f.values) || was.name !== f.name) {
            extra[f.id] = { ...was, name: f.name, values: f.values, multiple: f.multiple, type: was.type || (f.values.length ? 'list' : 'text') };
            changed = true;
          }
        }
        if (changed) await save({ extraFields: extra });
        const ck = link.requiredCheck;
        const entries = Object.entries(link.extraFields || {}).filter(([k]) => String(k) !== String(sevId));
        const req = entries.filter(([, f]) => f.required);
        const opt = entries.filter(([, f]) => !f.required && !f.elsewhere);
        const elsewhere = entries.filter(([, f]) => !f.required && f.elsewhere);
        const status = runCheck
          ? '<span class="spin"></span> Asking Redmine what a new bug needs…'
          : !ck
            ? 'Not checked yet.'
            : ck.ok
              ? `<span class="okdot"></span>Redmine accepts bugs from this project with these settings. <span class="muted">Checked ${esc(String(ck.at).slice(0, 16).replace('T', ' '))}</span>`
              : `<span class="wdot"></span>${[
                  ck.unknown.length ? `Redmine also needs ${ck.unknown.map((n) => `“${esc(n)}”`).join(', ')}, which can't be filled in from here.` : '',
                  ck.invalid.length ? `Redmine doesn't accept the value chosen for ${ck.invalid.map((n) => `“${esc(n)}”`).join(', ')}.` : '',
                  ck.other.length ? esc(ck.other.join(' · ')) : '',
                ]
                  .filter(Boolean)
                  .join(' ')}`;
        const rowFor = ([k, f]) =>
          `<div class="fl">${esc(f.name)}${f.required ? '<span class="opt req">Required by Redmine</span>' : ''}${k.startsWith('core:') ? '<span class="opt">Redmine field</span>' : ''}</div><div class="fc"><div data-x="${esc(k)}"></div>${
            !f.required && !k.startsWith('core:') ? `<small class="muted">${f.elsewhere ? 'Used in other Redmine projects' : 'Optional in this project'}</small>` : ''
          }</div>`;
        el.innerHTML = `<div class="sub">
            <div class="subh rq"><div><b>What Redmine needs for a new bug</b><p class="muted">Checked directly with Redmine — no bug is created.</p></div><button type="button" class="btn sm" data-recheck>Check again</button></div>
            <p class="rqstat">${status}</p>
            ${req.length ? `<div class="fgrid">${req.map(rowFor).join('')}</div>` : ck && !runCheck ? '<p class="muted pad" style="padding-top:0">Nothing beyond the title, description and severity.</p>' : ''}
            ${opt.length ? `<details class="more"${req.length ? '' : ' open'}><summary>${opt.length} optional field${opt.length === 1 ? '' : 's'}</summary><div class="fgrid">${opt.map(rowFor).join('')}</div></details>` : ''}
            ${elsewhere.length ? `<details class="more"><summary>${elsewhere.length} field${elsewhere.length === 1 ? '' : 's'} from other projects</summary><div class="fgrid">${elsewhere.map(rowFor).join('')}</div></details>` : ''}
          </div>`;
        for (const [k, f] of entries) {
          const host = el.querySelector(`[data-x="${CSS.escape(k)}"]`);
          if (!host) continue;
          const o = optsOf(f);
          const choices = [];
          if (f.type === 'date') choices.push({ value: 'today', label: 'Today’s date', sub: 'filled in automatically' });
          choices.push({ value: 'ask', label: 'Ask for each bug', sub: 'in the editor' });
          if (!f.required) choices.push({ value: 'off', label: "Don't send" });
          choices.push(...o.map((x) => ({ value: 'v:' + x.v, label: `Always “${x.label}”` })));
          vselect(host, {
            options: choices,
            value: f.mode === 'fixed' ? 'v:' + f.value : f.mode,
            search: o.length > 7,
            onChange: async (v) => {
              const now = { ...(link.extraFields || {}) };
              now[k] = { ...now[k], ...(String(v).startsWith('v:') ? { mode: 'fixed', value: String(v).slice(2) } : { mode: v, value: '' }) };
              await save({ extraFields: now });
            },
          });
        }
        el.querySelector('[data-recheck]').onclick = () => drawExtra(true);
        if (!runCheck) return;
        try {
          await send('redmineCheckProject', { projectId: p.id });
        } catch (err) {
          const st = el.querySelector('.rqstat');
          if (st) st.innerHTML = `<span class="wdot"></span>${esc(err.message)}`;
          return;
        }
        if (cur !== p.id) return;
        const fresh = (await db.getProjects()).find((x) => x.id === p.id);
        Object.assign(link, (fresh && fresh.redmine) || {});
        drawSev();
        drawExtra(false);
        $('pdHealth').innerHTML = healthHtml(health(fresh, c), true);
      };
      drawSev();
      await drawExtra();
    };
    drawDetails();
  }

  // ---------- rounds ----------
  let roundsProject = null;
  const day = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    return isNaN(d) ? String(iso).slice(0, 10) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  };
  async function renderRounds() {
    const ps = await db.getProjects();
    if (!roundsProject || !ps.some((p) => p.id === roundsProject)) roundsProject = await db.getActiveProjectId();
    $('roundProjects').innerHTML =
      ps.length > 1 ? ps.map((p) => `<button class="pchip${p.id === roundsProject ? ' on' : ''}" data-rp="${esc(p.id)}">${esc(p.name)}</button>`).join('') : '';
    const { rounds, events } = await db.getRounds(roundsProject);
    const stats = K.roundStats(rounds, events);
    const cur = stats[stats.length - 1];
    const live = cur && cur.inProgress;
    $('finishRound').hidden = !live;
    const issues = (await db.getAllIssues()).filter((i) => db.projectOf(i) === roundsProject);
    const openNow = issues.filter((i) => ['open', 'reopened'].includes(K.normStatus(i.status))).length;
    const reopenedNow = issues.filter((i) => K.normStatus(i.status) === 'reopened').length;
    roundTexts = Object.fromEntries(stats.map((r) => [r.n, K.roundReport(r, openNow, reopenedNow)]));

    // Current round: the same numbers as the update you send, then the update itself, ready to copy.
    const tile = (label, value, sub = '', dot = '') =>
      `<div class="tile"><div class="tl">${dot ? `<span class="tdot" style="background:${dot}"></span>` : ''}${label}</div><div class="tv">${value}</div>${sub ? `<div class="ts">${sub}</div>` : ''}</div>`;
    if (cur) {
      const head = live ? `Round ${cur.n} — in progress` : `Round ${cur.n} — finished ${day(cur.endedAt)}`;
      const openShown = live ? openNow : cur.openAtEnd ?? openNow;
      const reoShown = live ? reopenedNow : cur.reopenedAtEnd ?? reopenedNow;
      $('roundCurrent').innerHTML = `
        <div class="rhead"><b>${head}</b><span class="muted">started ${day(cur.startedAt)}${cur.backfilled ? ' · includes testing from before rounds were tracked' : ''}</span></div>
        <div class="tiles six">
          ${tile('Total bugs', cur.total)}
          ${tile('Fixed', cur.fixed, cur.devCouldnt ? `${cur.devCouldnt} couldn't fix` : 'by the developer')}
          ${tile('Closed', cur.closed, 'passed retest', '#107D32')}
          ${tile('Reopened', cur.reopened, 'failed retest', '#E5484D')}
          ${tile('New issues', cur.created)}
          ${tile('Open bugs', openShown, reoShown ? `${reoShown} reopened` : live ? 'right now' : 'at the end')}
        </div>
        <div class="card report">
          <div class="rph"><div><b>Round update</b><p class="muted">Paste it into Teams, email or WhatsApp.</p></div><button class="btn primary" data-copy="${cur.n}">Copy</button></div>
          <pre class="rtext" id="roundText">${esc(roundTexts[cur.n])}</pre>
        </div>`;
    } else $('roundCurrent').innerHTML = '';

    // Every round, newest first — each with its own Copy.
    const rows = [...stats].reverse();
    $('roundTable').innerHTML = rows.length
      ? `<table class="rtable">
          <thead><tr><th>Round</th><th>Dates</th><th class="num">Total</th><th class="num">Fixed</th><th class="num">Closed</th><th class="num">Reopened</th><th class="num">New</th><th class="num">Open at end</th><th></th></tr></thead>
          <tbody>${rows
            .map(
              (r) => `<tr>
                <td><b>Round ${r.n}</b>${r.inProgress ? ' <span class="badge">In progress</span>' : ''}</td>
                <td class="muted">${day(r.startedAt)} – ${r.endedAt ? day(r.endedAt) : 'now'}</td>
                <td class="num">${r.total}</td>
                <td class="num">${r.fixed}</td>
                <td class="num">${r.closed}</td>
                <td class="num">${r.reopened}</td>
                <td class="num">${r.created}</td>
                <td class="num">${r.inProgress ? openNow : r.openAtEnd == null ? '—' : r.openAtEnd}</td>
                <td class="num"><button class="btn sm ghost" data-copy="${r.n}" title="Copy Round ${r.n} update">Copy</button></td>
              </tr>`
            )
            .join('')}</tbody>
        </table>`
      : '<div class="empty">No rounds yet.</div>';
  }
  let roundTexts = {};
  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-copy]');
    if (!b) return;
    await copyText(roundTexts[b.dataset.copy] || '');
    const was = b.textContent;
    b.textContent = 'Copied ✓';
    setTimeout(() => (b.textContent = was), 1500);
    toast(`Round ${b.dataset.copy} update copied`);
  });
  $('roundProjects').addEventListener('click', (e) => {
    const b = e.target.closest('[data-rp]');
    if (!b) return;
    roundsProject = b.dataset.rp;
    renderRounds();
  });
  $('finishRound').onclick = async () => {
    if (!confirm('Finish this round now? The next thing you do (report, retest, import) starts a new round. Exporting also finishes a round.')) return;
    const open = (await db.getAllIssues()).filter((i) => db.projectOf(i) === roundsProject && ['open', 'reopened'].includes(K.normStatus(i.status))).length;
    const reopenedAtEnd = (await db.getAllIssues()).filter((i) => db.projectOf(i) === roundsProject && K.normStatus(i.status) === 'reopened').length;
    const n = await db.finishRound(roundsProject, { openAtEnd: open, reopenedAtEnd });
    toast(`Round ${n} finished`);
    renderRounds();
  };

  // ---------- custom dropdown (Vercel style; native <select> menus can't be styled) ----------
  let openV = null;
  function closeV() {
    if (!openV) return;
    openV.menu.remove();
    openV.btn.setAttribute('aria-expanded', 'false');
    openV = null;
  }
  document.addEventListener('pointerdown', (e) => {
    if (openV && !openV.menu.contains(e.target) && !openV.btn.contains(e.target)) closeV();
  });
  window.addEventListener('resize', closeV);
  /** Renders a dropdown button into `host`. options: [{ value, label, sub? }] */
  function vselect(host, { options, value, placeholder = 'Choose…', onChange, search = false }) {
    const cur = options.find((o) => String(o.value) === String(value));
    host.innerHTML = `<button type="button" class="vsel${cur ? '' : ' empty'}" aria-haspopup="listbox" aria-expanded="false"><span class="vl">${esc(cur ? cur.label : placeholder)}</span><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg></button>`;
    const btn = host.querySelector('.vsel');
    btn.onclick = () => {
      if (openV && openV.btn === btn) return closeV();
      closeV();
      const menu = document.createElement('div');
      menu.className = 'vmenu';
      menu.setAttribute('role', 'listbox');
      const draw = (q = '') => {
        const list = options.filter((o) => !q || (o.label + ' ' + (o.sub || '')).toLowerCase().includes(q.toLowerCase()));
        menu.querySelector('.vlist').innerHTML = list.length
          ? list
              .map(
                (o) =>
                  `<button type="button" class="vi" role="option" data-v="${esc(o.value)}" aria-selected="${String(o.value) === String(value)}"><span class="vt">${esc(o.label)}</span>${o.sub ? `<span class="vs">${esc(o.sub)}</span>` : ''}<span class="vc">${String(o.value) === String(value) ? '✓' : ''}</span></button>`
              )
              .join('')
          : '<div class="vnone">No matches</div>';
      };
      menu.innerHTML = `${search ? '<input class="vq" placeholder="Search…">' : ''}<div class="vlist"></div>`;
      document.body.appendChild(menu);
      draw();
      const r = btn.getBoundingClientRect();
      menu.style.minWidth = r.width + 'px';
      const mh = menu.offsetHeight;
      menu.style.left = Math.min(r.left + scrollX, scrollX + innerWidth - menu.offsetWidth - 8) + 'px';
      menu.style.top = (r.bottom + 6 + mh > innerHeight ? r.top + scrollY - mh - 6 : r.bottom + scrollY + 6) + 'px';
      btn.setAttribute('aria-expanded', 'true');
      openV = { btn, menu };
      const q = menu.querySelector('.vq');
      if (q) {
        q.oninput = () => draw(q.value);
        q.focus();
      } else (menu.querySelector('[aria-selected="true"]') || menu.querySelector('.vi') || btn).focus();
      menu.onclick = (e) => {
        const b = e.target.closest('.vi');
        if (!b) return;
        const o = options.find((x) => String(x.value) === b.dataset.v);
        closeV();
        value = o.value;
        host.querySelector('.vl').textContent = o.label;
        btn.classList.remove('empty');
        onChange(o.value);
      };
      menu.onkeydown = (e) => {
        const items = [...menu.querySelectorAll('.vi')];
        const i = items.indexOf(document.activeElement);
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          (items[i + 1] || items[0]).focus();
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          (items[i - 1] || items[items.length - 1]).focus();
        } else if (e.key === 'Escape') {
          closeV();
          btn.focus();
        }
      };
    };
  }

  // ---------- Redmine page ----------
  // Every Redmine status counts in exactly one of these buckets (no "ignore": the list always mirrors Redmine).
  const MEANINGS = [
    { value: 'open', label: 'Open', sub: 'with developer' },
    { value: 'reopened', label: 'Reopened', sub: 'failed retest' },
    { value: 'fixed', label: 'Fixed', sub: 'retest' },
    { value: 'partially-fixed', label: 'Partly fixed', sub: 'retest' },
    { value: 'unresolved', label: "Couldn't fix", sub: 'review' },
    { value: 'closed', label: 'Closed', sub: 'done' },
  ];
  async function saveRm(patchObj) {
    const c = await getRm();
    await db.setMeta('redmine', { ...c, ...patchObj });
    savedFlash('rmSaved');
  }

  async function renderRedmine() {
    const c = await getRm();
    $('rmUrl').value = c.url || '';
    $('rmKey').value = c.key || '';
    $('rmErr').hidden = true;
    const on = rmConnected(c);
    $('rmWho').innerHTML = on ? `<span class="okdot"></span>Connected as <b>${esc(c.user ? c.user.name : '')}</b>${c.projects ? ` · ${c.projects.length} Redmine projects visible` : ''}` : 'Not connected';
    $('rmDisconnect').hidden = !c.key;
    $('rmMore').hidden = !on;
    if (!on) return;

    // Projects: status only — linking happens on each project's page.
    const ps = await db.getProjects();
    $('rmProjects').innerHTML = ps
      .map((p) => {
        const link = p.redmine && p.redmine.projectId ? p.redmine : null;
        return `<a class="row link" href="#projects/${encodeURIComponent(p.id)}">
          <div><b>${esc(p.name)}</b> <span class="tag">${esc(p.environment || '')}</span>
            <p class="muted">${link ? `<span class="ddot on"></span>${esc(link.projectName || '#' + link.projectId)}${link.trackerName ? ' · ' + esc(link.trackerName) : ''}` : '<span class="ddot"></span>Not linked'}</p></div>
          <span class="btn sm">${link ? 'Edit' : 'Link'}</span>
        </a>`;
      })
      .join('');

    // Close / Reopen statuses
    const statusOpts = (c.statuses || []).map((s) => ({ value: s.id, label: s.name, sub: s.isClosed ? 'closed' : '' }));
    $('rmOut').innerHTML = [
      ['open', 'New bugs'],
      ['reopened', 'Reopen'],
      ['closed', 'Close'],
    ]
      .map(([k, l]) => `<div class="fl">${l}</div><div class="fc"><div data-out="${k}"></div></div>`)
      .join('');
    for (const k of ['open', 'reopened', 'closed'])
      vselect($('rmOut').querySelector(`[data-out="${k}"]`), {
        options: [{ value: '', label: "Don't change the status" }, ...statusOpts],
        value: (c.statusOut || {})[k] || '',
        onChange: async (v) => saveRm({ statusOut: { ...((await getRm()).statusOut || {}), [k]: v || null } }),
      });

    // Status buckets: two columns, every Redmine status → one bucket
    const sts = c.statuses || [];
    const bucketOf = (st) => (c.statusIn || {})[st.id] || K.redmine.defaultCategory(st);
    const counts = MEANINGS.map((m) => [m.label, sts.filter((s) => bucketOf(s) === m.value).length]).filter(([, n]) => n);
    $('rmInSum').textContent = `${sts.length} Redmine statuses · ` + counts.map(([l, n]) => `${n} ${l}`).join(' · ');
    $('rmIn').innerHTML = sts.map((s) => `<div class="sc"><span class="sn">${esc(s.name)}${s.isClosed ? '<span class="muted small"> · closed</span>' : ''}</span><div data-in="${s.id}"></div></div>`).join('');
    for (const st of sts)
      vselect($('rmIn').querySelector(`[data-in="${st.id}"]`), {
        options: MEANINGS,
        value: bucketOf(st),
        onChange: async (v) => {
          await saveRm({ statusIn: { ...((await getRm()).statusIn || {}), [st.id]: v } });
          renderRedmine();
        },
      });

    // Severity → priority: one compact row
    const prioOpts = (c.priorities || []).map((p) => ({ value: p.id, label: p.name }));
    const pname = (id) => ((c.priorities || []).find((p) => p.id === id) || {}).name;
    $('rmPrioSum').textContent = prioOpts.length
      ? SEV_LEVELS().map(({ k, l }) => `${l} → ${pname((c.priority || {})[k]) || 'default'}`).join(' · ')
      : 'This Redmine does not share its priority list — bugs get its default priority.';
    $('rmPrio').innerHTML = prioOpts.length
      ? `<div class="sevgrid pad">${SEV_LEVELS().map(({ k, l }) => `<div class="sevc"><span class="sevl"><span class="sd ${k}"></span>${l}</span><div data-pr="${k}"></div></div>`).join('')}</div>`
      : '';
    if (prioOpts.length)
      for (const { k } of SEV_LEVELS())
        vselect($('rmPrio').querySelector(`[data-pr="${k}"]`), {
          options: [{ value: '', label: 'Redmine default' }, ...prioOpts],
          value: (c.priority || {})[k] || '',
          onChange: async (v) => {
            await saveRm({ priority: { ...((await getRm()).priority || {}), [k]: v || null } });
            const cc = await getRm();
            $('rmPrioSum').textContent = SEV_LEVELS().map(({ k: kk, l }) => `${l} → ${((cc.priorities || []).find((p) => p.id === (cc.priority || {})[kk]) || {}).name || 'default'}`).join(' · ');
          },
        });

    for (const [id, key] of [
      ['rmSyncSave', 'syncOnSave'],
      ['rmSyncStatus', 'syncStatus'],
      ['rmAttach', 'attach'],
    ])
      $(id).setAttribute('aria-checked', String(c[key] !== false));
  }

  $('rmShow').onclick = () => {
    const k = $('rmKey');
    k.type = k.type === 'password' ? 'text' : 'password';
    $('rmShow').textContent = k.type === 'password' ? 'Show' : 'Hide';
  };
  $('rmConn').addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('rmUrl').value.trim().replace(/\/+$/, '');
    const key = $('rmKey').value.trim();
    const err = (m) => {
      $('rmErr').textContent = m;
      $('rmErr').hidden = false;
    };
    if (!/^https?:\/\/[^\s/]+/i.test(url)) return err('Enter the full address, starting with https://');
    if (!/^[0-9a-f]{20,}$/i.test(key)) return err('That does not look like a Redmine API key (a long string of letters a–f and digits).');
    $('rmTest').disabled = true;
    $('rmTest').textContent = 'Testing…';
    $('rmErr').hidden = true;
    try {
      const r = await send('redmineTest', { url, key });
      const c = await getRm();
      const first = !c.statuses;
      await saveRm({
        url,
        key,
        enabled: true,
        user: r.user,
        projects: r.meta.projects,
        statuses: r.meta.statuses,
        priorities: r.meta.priorities,
        // keep the tester's choices; fill in defaults only where nothing was chosen yet
        statusOut: first ? r.defaults.statusOut : { ...r.defaults.statusOut, ...(c.statusOut || {}) },
        statusIn: first ? r.defaults.statusIn : { ...r.defaults.statusIn, ...Object.fromEntries(Object.entries(c.statusIn || {}).filter(([, v]) => v)) },
        priority: first ? r.defaults.priority : { ...r.defaults.priority, ...(c.priority || {}) },
        testedAt: K.isoLocal(),
      });
      toast(`Connected as ${r.user.name} · ${r.meta.projects.length} project${r.meta.projects.length === 1 ? '' : 's'} visible`);
      renderRedmine();
      renderTop();
    } catch (ex) {
      err(ex.message);
    } finally {
      $('rmTest').disabled = false;
      $('rmTest').textContent = 'Test & save';
    }
  });
  $('rmDisconnect').onclick = async () => {
    if (!confirm('Remove the Redmine API key from this browser? Links on existing issues are kept.')) return;
    const c = await getRm();
    await db.setMeta('redmine', { ...c, key: '', user: null, enabled: false });
    toast('Redmine disconnected');
    renderRedmine();
    renderTop();
  };
  for (const [id, key] of [
    ['rmSyncSave', 'syncOnSave'],
    ['rmSyncStatus', 'syncStatus'],
    ['rmAttach', 'attach'],
  ])
    $(id).addEventListener('click', () => {
      const b = $(id);
      const on = b.getAttribute('aria-checked') !== 'true';
      b.setAttribute('aria-checked', String(on));
      saveRm({ [key]: on });
    });

  // ---------- preferences (autosave) ----------
  async function renderPrefs() {
    const s = await db.getSettings();
    $('sRep').value = s.reporter || '';
    $('sRedact').setAttribute('aria-checked', String(!!s.autoRedact));
    $('sOutline').setAttribute('aria-checked', String(!!s.outlineElement));
  }
  let savedTimer = 0;
  async function savePrefs() {
    const rep = $('sRep').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!rep) return toast('Your initials are needed for issue IDs.', 'err');
    const s = await db.getSettings();
    await db.saveSettings({ ...s, reporter: rep, autoRedact: $('sRedact').getAttribute('aria-checked') === 'true', outlineElement: $('sOutline').getAttribute('aria-checked') === 'true' });
    $('sRep').value = rep;
    $('savedTag').hidden = false;
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => ($('savedTag').hidden = true), 1600);
  }
  $('sRep').addEventListener('change', savePrefs);
  for (const id of ['sRedact', 'sOutline'])
    $(id).addEventListener('click', () => {
      const b = $(id);
      b.setAttribute('aria-checked', String(b.getAttribute('aria-checked') !== 'true'));
      savePrefs();
    });

  // ---------- backup ----------
  $('doBackup').onclick = async () => {
    $('doBackup').disabled = true;
    try {
      const r = await send('backup');
      toast(`Backup of ${r.count} issue${r.count === 1 ? '' : 's'} saved to Downloads`);
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      $('doBackup').disabled = false;
    }
  };
  $('doRestore').onchange = async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const r = await send('restore', { text: await f.text() });
      toast(`Restored: ${r.added} added, ${r.updated} updated`);
      renderProjects();
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  route();
})();
