/* ShiftPulse — Automated Employee Time Stamp & Attendance UI */
(function () {
  const state = {
    view: 'kiosk',
    adminAuthenticated: false,
    requireAdminPin: true,
    settings: null,
    employees: [],
    selectedKioskEmpCode: '',
    lastReceipt: null,
    dashboard: null,
    timesheetFilters: {
      from: '',
      to: '',
      employee_id: '',
      department: '',
      status: '',
      q: '',
    },
    timesheets: [],
    timesheetSummary: null,
    empSearch: '',
    empDept: '',
    empIncludeInactive: false,
    autoTab: 'logs',
    autoLogs: [],
    auditEvents: [],
    reports: [],
    refreshTimer: null,
  };

  const AVATAR_COLORS = [
    '#4f46e5', '#0d9488', '#2563eb', '#7c3aed', '#db2777', '#ea580c', '#059669', '#475569',
  ];

  // Utility helpers
  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function avatarColor(str) {
    let h = 0;
    for (let i = 0; i < String(str).length; i++) {
      h = (h * 31 + String(str).charCodeAt(i)) >>> 0;
    }
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
  }

  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/);
    return (parts[0]?.[0] || '') + (parts[1]?.[0] || parts[0]?.[1] || '');
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function fmtTimeShort(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function fmtDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function fmtDurationFromSeconds(totalSec) {
    const s = Math.max(0, Math.floor(totalSec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }

  function fmtHours(mins) {
    if (mins === null || mins === undefined) return '—';
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `${h}h ${String(m).padStart(2, '0')}m`;
  }

  function toLocalDatetimeInput(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function todayIsoDate(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function statusBadge(status) {
    switch (status) {
      case 'clocked_in':
      case 'open':
        return `<span class="badge badge-green">● Clocked In</span>`;
      case 'on_break':
        return `<span class="badge badge-amber">◐ On Break</span>`;
      case 'completed':
      case 'closed':
        return `<span class="badge badge-blue">✓ Completed</span>`;
      case 'auto_closed':
        return `<span class="badge badge-red">⚡ Auto Closed</span>`;
      default:
        return `<span class="badge badge-slate">○ Clocked Out</span>`;
    }
  }

  function flagBadges(flags) {
    if (!flags || !flags.length) return '';
    return `<div class="flags-row">${flags.map((f) => {
      if (f === 'LATE') return `<span class="badge badge-amber">Late</span>`;
      if (f === 'OVERTIME') return `<span class="badge badge-indigo">OT</span>`;
      if (f === 'AUTO_CLOSED') return `<span class="badge badge-red">Auto</span>`;
      if (f === 'MANUAL') return `<span class="badge badge-slate">Manual</span>`;
      if (f === 'EDITED') return `<span class="badge badge-slate">Edited</span>`;
      return `<span class="badge badge-slate">${esc(f)}</span>`;
    }).join('')}</div>`;
  }

  function eventBadge(type) {
    switch (type) {
      case 'CLOCK_IN': return `<span class="badge badge-green">CLOCK IN</span>`;
      case 'CLOCK_OUT': return `<span class="badge badge-blue">CLOCK OUT</span>`;
      case 'BREAK_START': return `<span class="badge badge-amber">BREAK START</span>`;
      case 'BREAK_END': return `<span class="badge badge-indigo">BREAK END</span>`;
      case 'AUTO_CLOCK_OUT': return `<span class="badge badge-red">AUTO OUT</span>`;
      case 'MANUAL_EDIT': return `<span class="badge badge-slate">MANUAL EDIT</span>`;
      default: return `<span class="badge badge-slate">${esc(type)}</span>`;
    }
  }

  function toast(message, type = 'info') {
    const stack = document.getElementById('toastStack');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s';
      setTimeout(() => el.remove(), 260);
    }, 3800);
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.headers || {}),
      },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  async function ensureAdmin(onSuccess) {
    if (state.adminAuthenticated || !state.requireAdminPin) {
      return onSuccess();
    }
    openAdminLoginModal(onSuccess);
  }

  // Modal helpers
  const modalBackdrop = document.getElementById('modalBackdrop');
  const modalCard = document.getElementById('modalCard');

  function openModal(html) {
    modalCard.innerHTML = html;
    modalBackdrop.classList.remove('hidden');
  }

  function closeModal() {
    modalBackdrop.classList.add('hidden');
    modalCard.innerHTML = '';
  }

  modalBackdrop.addEventListener('click', (e) => {
    if (e.target === modalBackdrop) closeModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !modalBackdrop.classList.contains('hidden')) closeModal();
  });

  // Theme
  function initTheme() {
    const saved = localStorage.getItem('sp_theme');
    if (saved === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    }
    document.getElementById('themeToggleBtn').addEventListener('click', () => {
      const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      if (isDark) {
        document.documentElement.removeAttribute('data-theme');
        localStorage.setItem('sp_theme', 'light');
      } else {
        document.documentElement.setAttribute('data-theme', 'dark');
        localStorage.setItem('sp_theme', 'dark');
      }
    });
  }

  // Clock ticker (1s) — also updates live shift duration cells!
  function updateLiveClocksAndTimers() {
    const now = new Date();
    const topClock = document.getElementById('topbarClock');
    const topDate = document.getElementById('topbarDate');
    if (topClock) {
      topClock.textContent = now.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
    if (topDate) {
      topDate.textContent = now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
    }
    const kClock = document.getElementById('kioskBigClock');
    const kDate = document.getElementById('kioskBigDate');
    if (kClock) {
      kClock.textContent = now.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
    if (kDate) {
      kDate.textContent = now.toLocaleDateString([], { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    }
    // Update any live elapsed duration elements
    document.querySelectorAll('[data-live-start]').forEach((el) => {
      const startMs = new Date(el.dataset.liveStart).getTime();
      const breakSec = Number(el.dataset.breakSec || 0);
      const breakStart = el.dataset.breakStart ? new Date(el.dataset.breakStart).getTime() : 0;
      let extraBreak = 0;
      if (breakStart) {
        extraBreak = Math.max(0, Math.round((now.getTime() - breakStart) / 1000));
      }
      const rawSec = Math.max(0, Math.round((now.getTime() - startMs) / 1000));
      const netSec = Math.max(0, rawSec - breakSec - extraBreak);
      el.textContent = fmtDurationFromSeconds(netSec);
    });
  }

  function startClockTicker() {
    updateLiveClocksAndTimers();
    setInterval(updateLiveClocksAndTimers, 1000);
  }

  // Auth UI
  function updateAdminUi() {
    const label = document.getElementById('adminStatusLabel');
    const icon = document.getElementById('adminIcon');
    if (!state.requireAdminPin) {
      label.textContent = 'Admin Open';
      icon.innerHTML = `<rect x="4" y="11" width="16" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 7.6-1.7"></path>`;
    } else if (state.adminAuthenticated) {
      label.textContent = 'Admin Unlocked';
      icon.innerHTML = `<rect x="4" y="11" width="16" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 7.6-1.7"></path>`;
    } else {
      label.textContent = 'Admin Locked';
      icon.innerHTML = `<rect x="4" y="11" width="16" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 8 0v4"></path>`;
    }
  }

  async function refreshAuthStatus() {
    const data = await api('/api/auth/status');
    state.adminAuthenticated = data.authenticated;
    state.requireAdminPin = data.require_admin_pin;
    updateAdminUi();
  }

  function openAdminLoginModal(onSuccess) {
    openModal(`
      <div class="modal-head">
        <h3>Unlock Admin Mode</h3>
        <button class="icon-btn" id="closeModalBtn" aria-label="Close">✕</button>
      </div>
      <form id="adminLoginForm">
        <div class="modal-body">
          <p style="margin-top:0;color:var(--text-secondary);font-size:13px;">
            Enter the Admin PIN to edit employees, modify timesheets, or update automation rules.
          </p>
          <div class="form-group">
            <label class="form-label" for="adminPinInput">Admin PIN</label>
            <input class="input input-lg" id="adminPinInput" type="password" inputmode="numeric" placeholder="••••" autocomplete="off" required />
          </div>
          <div class="hint-box" style="margin-top:10px;">
            Default demo Admin PIN: <strong class="mono">1234</strong> (changeable in Automations → Security)
          </div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn btn-secondary" id="cancelModalBtn">Cancel</button>
          <button type="submit" class="btn btn-primary">Unlock</button>
        </div>
      </form>
    `);
    document.getElementById('closeModalBtn').onclick = closeModal;
    document.getElementById('cancelModalBtn').onclick = closeModal;
    setTimeout(() => document.getElementById('adminPinInput')?.focus(), 50);
    document.getElementById('adminLoginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = document.getElementById('adminPinInput').value.trim();
      try {
        await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ pin }) });
        state.adminAuthenticated = true;
        updateAdminUi();
        closeModal();
        toast('Admin mode unlocked', 'success');
        if (onSuccess) onSuccess();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  document.getElementById('adminToggleBtn').addEventListener('click', async () => {
    if (state.adminAuthenticated && state.requireAdminPin) {
      await api('/api/auth/logout', { method: 'POST' });
      state.adminAuthenticated = false;
      updateAdminUi();
      toast('Admin mode locked', 'info');
    } else if (state.requireAdminPin) {
      openAdminLoginModal();
    } else {
      toast('Admin PIN lock is currently disabled in Settings', 'info');
    }
  });

  // Navigation
  const VIEW_META = {
    kiosk: {
      title: 'Time Stamp Kiosk',
      subtitle: 'Scan an employee badge or enter an ID to automatically record Clock In, Break, or Clock Out timestamps.',
    },
    dashboard: {
      title: 'Live Attendance Dashboard',
      subtitle: 'Real-time employee status, active shift timers, 7-day hours trend, and automated alerts.',
    },
    timesheets: {
      title: 'Timesheets & Payroll Export',
      subtitle: 'Filter recorded shifts, inspect overtime & late flags, apply audited corrections, or export CSV.',
    },
    employees: {
      title: 'Employees & ID Badges',
      subtitle: 'Manage staff schedules, grace periods, hourly rates, and printable Code 39 barcode badges.',
    },
    automations: {
      title: 'Automation Engine & Audit Log',
      subtitle: 'Configure automatic rules, scheduled daily CSV reports, webhook alerts, and inspect immutable timestamps.',
    },
  };

  function setView(viewName) {
    state.view = viewName;
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });
    const meta = VIEW_META[viewName] || VIEW_META.kiosk;
    document.getElementById('pageTitle').textContent = meta.title;
    document.getElementById('pageSubtitle').textContent = meta.subtitle;
    loadAndRenderCurrentView();
  }

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => setView(btn.dataset.view));
  });

  document.getElementById('refreshViewBtn').addEventListener('click', () => {
    loadAndRenderCurrentView();
  });

  async function loadSharedConfig() {
    const data = await api('/api/settings');
    state.settings = data.settings;
    state.reports = data.reports || [];
    const sc = document.getElementById('sidebarCompany');
    if (sc && data.settings.company_name) sc.textContent = data.settings.company_name;
  }

  async function loadAndRenderCurrentView() {
    try {
      await loadSharedConfig();
      if (state.view === 'kiosk') {
        const res = await api('/api/employees');
        state.employees = res.employees;
        renderKiosk();
      } else if (state.view === 'dashboard') {
        state.dashboard = await api('/api/dashboard');
        state.employees = state.dashboard.employees;
        renderDashboard();
      } else if (state.view === 'timesheets') {
        const empRes = await api('/api/employees?include_inactive=true');
        state.employees = empRes.employees;
        await fetchTimesheets();
        renderTimesheets();
      } else if (state.view === 'employees') {
        const empRes = await api(`/api/employees?include_inactive=${state.empIncludeInactive}`);
        state.employees = empRes.employees;
        renderEmployees();
      } else if (state.view === 'automations') {
        const [autoRes, auditRes] = await Promise.all([
          api('/api/automation/logs'),
          api('/api/audit?limit=80'),
        ]);
        state.autoLogs = autoRes.logs;
        state.reports = autoRes.reports;
        state.auditEvents = auditRes.events;
        renderAutomations();
      }
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // ==================== VIEW 1: KIOSK ====================
  function renderKiosk() {
    const container = document.getElementById('viewContainer');
    const selectedEmp = state.employees.find((e) => e.code === state.selectedKioskEmpCode) || null;
    const requirePin = state.settings?.require_pin_kiosk;

    let actionPanelHtml = '';
    if (selectedEmp) {
      const ae = selectedEmp.active_entry;
      let buttonsHtml = '';
      if (selectedEmp.current_status === 'clocked_in') {
        buttonsHtml = `
          <button class="btn btn-warning btn-lg" data-punch="break_start">Start Break</button>
          <button class="btn btn-danger btn-lg" data-punch="clock_out">Clock Out</button>
        `;
      } else if (selectedEmp.current_status === 'on_break') {
        buttonsHtml = `
          <button class="btn btn-primary btn-lg" data-punch="break_end">End Break</button>
          <button class="btn btn-danger btn-lg" data-punch="clock_out">Clock Out</button>
        `;
      } else {
        buttonsHtml = `
          <button class="btn btn-success btn-lg" data-punch="clock_in">Clock In Now</button>
        `;
      }

      actionPanelHtml = `
        <div class="selected-emp-panel">
          <div class="emp-header">
            <div class="avatar" style="background:${avatarColor(selectedEmp.code)}">${esc(initials(selectedEmp.name))}</div>
            <div style="flex:1;min-width:0;">
              <div style="font-weight:700;font-size:15px;">${esc(selectedEmp.name)}</div>
              <div style="font-size:12px;color:var(--text-muted);">
                <span class="mono">${esc(selectedEmp.code)}</span> · ${esc(selectedEmp.department)} · Shift ${esc(selectedEmp.shift_start)}–${esc(selectedEmp.shift_end)}
              </div>
            </div>
            ${statusBadge(selectedEmp.current_status)}
          </div>
          ${ae ? `
            <div style="display:flex;gap:18px;font-size:12.5px;padding:10px 12px;background:var(--bg-elevated);border-radius:8px;border:1px solid var(--border);margin-bottom:12px;">
              <div><span style="color:var(--text-muted);">Clocked In:</span> <strong class="mono">${fmtTime(ae.clock_in)}</strong></div>
              <div>
                <span style="color:var(--text-muted);">Active Elapsed:</span>
                <strong class="mono" data-live-start="${esc(ae.clock_in)}" data-break-sec="${ae.break_seconds || 0}" data-break-start="${esc(ae.break_start || '')}">--:--:--</strong>
              </div>
            </div>
          ` : ''}
          ${requirePin ? `
            <div class="form-group">
              <label class="form-label" for="kioskPinInput">Employee PIN (Required)</label>
              <input class="input" id="kioskPinInput" type="password" inputmode="numeric" placeholder="Enter 4-digit PIN (demo: 1001–1006)" />
            </div>
          ` : ''}
          <div class="form-group" style="margin-bottom:8px;">
            <label class="form-label" for="kioskNoteInput">Optional Shift Note</label>
            <input class="input" id="kioskNoteInput" type="text" placeholder="e.g. Remote site, client visit, lunch break…" />
          </div>
          <div class="kiosk-action-bar">
            ${buttonsHtml}
          </div>
        </div>
      `;
    }

    const receipt = state.lastReceipt;
    const receiptHtml = receipt ? `
      <div class="receipt-card" id="kioskReceipt">
        <div class="receipt-title">
          <span>✓ Timestamp Recorded — ${esc(receipt.event_type.replace('_', ' '))}</span>
          <span class="badge badge-green">Saved</span>
        </div>
        <div class="receipt-meta">
          <div><span style="color:var(--text-muted);">Employee:</span> <strong>${esc(receipt.employee.name)}</strong> (${esc(receipt.employee.code)})</div>
          <div><span style="color:var(--text-muted);">Exact Time:</span> <strong class="mono">${fmtTime(receipt.timestamp)}</strong></div>
          <div><span style="color:var(--text-muted);">Date:</span> <strong>${esc(receipt.entry.work_date)}</strong></div>
          <div><span style="color:var(--text-muted);">Source:</span> <strong>${esc(receipt.entry.source)}</strong></div>
        </div>
        <div style="margin-top:8px;font-size:12.5px;font-weight:500;">${esc(receipt.message)}</div>
      </div>
    ` : '';

    const quickCards = state.employees.map((e) => {
      const isSelected = e.code === state.selectedKioskEmpCode;
      return `
        <button class="emp-quick-card ${isSelected ? 'selected' : ''}" data-select-emp="${esc(e.code)}">
          <div class="emp-quick-top">
            <div class="avatar avatar-sm" style="background:${avatarColor(e.code)}">${esc(initials(e.name))}</div>
            <div style="min-width:0;">
              <div class="emp-quick-name">${esc(e.name)}</div>
              <div class="emp-quick-code">${esc(e.code)} · ${esc(e.department)}</div>
            </div>
          </div>
          <div class="emp-quick-bottom">
            ${statusBadge(e.current_status)}
            <span class="mono" style="font-size:11px;color:var(--text-muted);">${esc(e.shift_start)}–${esc(e.shift_end)}</span>
          </div>
        </button>
      `;
    }).join('');

    container.innerHTML = `
      <div class="kiosk-layout">
        <section class="card kiosk-terminal">
          <div class="kiosk-clock-block">
            <div class="kiosk-time" id="kioskBigClock">--:--:--</div>
            <div class="kiosk-date" id="kioskBigDate">Loading local time…</div>
          </div>

          <form id="kioskScanForm" class="form-group">
            <label class="form-label" for="badgeInput">Scan Barcode / Type Employee ID &amp; Press Enter (Auto Clock In/Out)</label>
            <div class="scan-row">
              <input class="input input-lg" id="badgeInput" type="text" placeholder="e.g. EMP-105" value="${esc(state.selectedKioskEmpCode)}" autocomplete="off" />
              <button type="submit" class="btn btn-primary">Auto Punch</button>
            </div>
          </form>

          ${actionPanelHtml}
          ${receiptHtml}

          <div class="hint-box">
            <strong>Automated rules active:</strong> Duplicate punches blocked within <strong>${state.settings?.duplicate_guard_seconds ?? 60}s</strong> ·
            Late flag after <strong>${state.settings?.grace_period_minutes ?? 10}m</strong> grace ·
            Auto clock-out after <strong>${state.settings?.auto_clock_out_hours ?? 12}h</strong> ·
            Overtime after <strong>${state.settings?.overtime_threshold_hours ?? 8}h/day</strong>.
          </div>
        </section>

        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">Quick Employee Directory</h2>
              <div class="card-sub">Tap an employee to preview status or record a manual kiosk stamp</div>
            </div>
            <span class="badge badge-indigo">${state.employees.length} Active</span>
          </div>
          <div class="card-body">
            <div class="emp-quick-grid">${quickCards || '<div class="empty-state">No active employees yet.</div>'}</div>
          </div>
        </section>
      </div>
    `;

    // Bind scan form (Auto Punch for real barcode scanners!)
    document.getElementById('kioskScanForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const code = document.getElementById('badgeInput').value.trim().toUpperCase();
      if (!code) return toast('Enter or scan an Employee ID', 'warning');
      state.selectedKioskEmpCode = code;
      const pinVal = document.getElementById('kioskPinInput')?.value?.trim() || '';
      const noteVal = document.getElementById('kioskNoteInput')?.value?.trim() || '';
      await performPunch({
        employee_code: code,
        action: 'auto',
        source: 'badge',
        pin: pinVal,
        note: noteVal,
      });
    });

    // Quick select employee cards
    container.querySelectorAll('[data-select-emp]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedKioskEmpCode = btn.dataset.selectEmp;
        renderKiosk();
      });
    });

    // Explicit action buttons
    container.querySelectorAll('[data-punch]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.dataset.punch;
        const pinVal = document.getElementById('kioskPinInput')?.value?.trim() || '';
        const noteVal = document.getElementById('kioskNoteInput')?.value?.trim() || '';
        await performPunch({
          employee_code: state.selectedKioskEmpCode,
          action,
          source: 'kiosk',
          pin: pinVal,
          note: noteVal,
        });
      });
    });

    updateLiveClocksAndTimers();
  }

  async function performPunch(payload) {
    try {
      const res = await api('/api/punch', { method: 'POST', body: JSON.stringify(payload) });
      state.lastReceipt = res;
      toast(res.message, 'success');
      const empRes = await api('/api/employees');
      state.employees = empRes.employees;
      state.selectedKioskEmpCode = res.employee.code;
      renderKiosk();
    } catch (err) {
      toast(err.message, err.status === 429 ? 'warning' : 'error');
    }
  }

  // ==================== VIEW 2: DASHBOARD ====================
  function renderWeeklyChart(trend) {
    if (!trend || !trend.length) return `<div class="empty-state">No trend data yet</div>`;
    const maxHours = Math.max(10, ...trend.map((d) => d.hours));
    const width = 560;
    const height = 210;
    const padL = 38;
    const padB = 34;
    const padT = 18;
    const padR = 12;
    const chartW = width - padL - padR;
    const chartH = height - padT - padB;
    const step = chartW / trend.length;
    const barW = Math.min(44, step * 0.56);

    const gridLines = [0, 0.25, 0.5, 0.75, 1].map((p) => {
      const y = padT + chartH - p * chartH;
      const val = Math.round(p * maxHours);
      return `
        <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="var(--border)" stroke-dasharray="3 3" />
        <text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="var(--text-muted)" font-size="10.5">${val}h</text>
      `;
    }).join('');

    const bars = trend.map((d, i) => {
      const x = padL + i * step + (step - barW) / 2;
      const bh = Math.max(2, (d.hours / maxHours) * chartH);
      const y = padT + chartH - bh;
      const isToday = i === trend.length - 1;
      const fill = isToday ? 'var(--accent)' : 'var(--blue)';
      return `
        <g>
          <rect x="${x}" y="${y}" width="${barW}" height="${bh}" rx="6" fill="${fill}" opacity="${isToday ? 1 : 0.72}">
            <title>${d.date}: ${d.hours}h (${d.shifts} shifts, ${d.late_count} late)</title>
          </rect>
          <text x="${x + barW / 2}" y="${y - 5}" text-anchor="middle" fill="var(--text-secondary)" font-size="10.5" font-weight="600">${d.hours}h</text>
          <text x="${x + barW / 2}" y="${height - 14}" text-anchor="middle" fill="${isToday ? 'var(--text)' : 'var(--text-muted)'}" font-size="11" font-weight="${isToday ? 700 : 500}">${esc(d.label)}</text>
        </g>
      `;
    }).join('');

    return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet">${gridLines}${bars}</svg>`;
  }

  function renderDashboard() {
    const d = state.dashboard;
    if (!d) return;
    const s = d.stats;
    const container = document.getElementById('viewContainer');

    const liveRows = d.employees.map((e) => {
      const ae = e.active_entry;
      const last = e.last_today_entry;
      let inTime = '—';
      let durationCell = '—';
      if (ae) {
        inTime = `<span class="mono">${fmtTimeShort(ae.clock_in)}</span>`;
        durationCell = `<strong class="mono" data-live-start="${esc(ae.clock_in)}" data-break-sec="${ae.break_seconds || 0}" data-break-start="${esc(ae.break_start || '')}">--:--:--</strong>`;
      } else if (last) {
        inTime = `<span class="mono" title="${esc(fmtTimeShort(last.clock_in))} → ${esc(fmtTimeShort(last.clock_out))}">${fmtTimeShort(last.clock_in)}</span>`;
        durationCell = `<span class="mono">${fmtHours(last.total_minutes)}</span>`;
      }
      return `
        <tr>
          <td>
            <div style="display:flex;align-items:center;gap:9px;min-width:0;">
              <div class="avatar avatar-sm" style="background:${avatarColor(e.code)}">${esc(initials(e.name))}</div>
              <div style="min-width:0;">
                <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(e.name)}</div>
                <div style="font-size:11px;color:var(--text-muted);" class="mono">${esc(e.code)} · ${esc(e.shift_start)}–${esc(e.shift_end)}</div>
              </div>
            </div>
          </td>
          <td>${statusBadge(e.current_status)}</td>
          <td style="font-size:12px;white-space:nowrap;">${inTime}</td>
          <td style="font-size:12.5px;white-space:nowrap;">${durationCell}</td>
          <td style="text-align:right;white-space:nowrap;">
            <button class="btn btn-secondary btn-sm" data-jump-kiosk="${esc(e.code)}">Stamp</button>
          </td>
        </tr>
      `;
    }).join('');

    const punchFeed = d.recent_punches.slice(0, 9).map((p) => `
      <div class="feed-item">
        <div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            ${eventBadge(p.event_type)}
            <span class="feed-title">${esc(p.emp_name)}</span>
          </div>
          <div class="feed-sub">${esc(p.note || p.source)} · ${esc(p.emp_code)}</div>
        </div>
        <div class="feed-time">${fmtTime(p.timestamp)}</div>
      </div>
    `).join('');

    const autoFeed = d.recent_automations.slice(0, 6).map((a) => `
      <div class="feed-item">
        <div>
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="badge ${a.severity === 'warning' ? 'badge-amber' : a.severity === 'action' ? 'badge-red' : 'badge-indigo'}">${esc(a.rule_name)}</span>
          </div>
          <div class="feed-sub" style="color:var(--text-secondary);margin-top:4px;">${esc(a.message)}</div>
        </div>
        <div class="feed-time">${fmtDateTime(a.created_at)}</div>
      </div>
    `).join('');

    container.innerHTML = `
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label"><span>Clocked In Now</span><span class="kpi-dot" style="background:var(--green)"></span></div>
          <div class="kpi-value">${s.present_now}</div>
          <div class="kpi-foot">${s.total_active} active employees</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>On Break</span><span class="kpi-dot" style="background:var(--amber)"></span></div>
          <div class="kpi-value">${s.on_break}</div>
          <div class="kpi-foot">${s.completed_today} finished shift</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Late Arrivals</span><span class="kpi-dot" style="background:var(--red)"></span></div>
          <div class="kpi-value">${s.late_today}</div>
          <div class="kpi-foot">Grace: ${d.settings.grace_period_minutes}m</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Hours Today</span><span class="kpi-dot" style="background:var(--accent)"></span></div>
          <div class="kpi-value">${s.total_hours_today.toFixed(1)}<span style="font-size:15px;font-weight:500;">h</span></div>
          <div class="kpi-foot">${s.overtime_hours_today.toFixed(1)}h overtime</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label"><span>Not Clocked In</span><span class="kpi-dot" style="background:var(--text-muted)"></span></div>
          <div class="kpi-value">${s.not_clocked_in}</div>
          <div class="kpi-foot">${s.auto_closed_today} auto-closed today</div>
        </div>
      </div>

      <div class="dashboard-grid">
        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">Live Employee Attendance</h2>
              <div class="card-sub">Live timers update every second · Server time synced</div>
            </div>
            <button class="btn btn-primary btn-sm" id="dashGoKiosk">Open Kiosk</button>
          </div>
          <div class="table-wrap">
            <table class="compact-table">
              <thead>
                <tr>
                  <th>Employee</th>
                  <th>Status</th>
                  <th>In</th>
                  <th>Net</th>
                  <th style="text-align:right;">Action</th>
                </tr>
              </thead>
              <tbody>${liveRows}</tbody>
            </table>
          </div>
        </section>

        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">Recent Timestamp Feed</h2>
              <div class="card-sub">Immutable stream of employee punches</div>
            </div>
            <button class="btn btn-secondary btn-sm" id="dashViewAudit">View All</button>
          </div>
          <div class="feed-list">${punchFeed || '<div class="empty-state">No punches yet today.</div>'}</div>
        </section>
      </div>

      <div class="dashboard-grid">
        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">7-Day Total Hours Trend</h2>
              <div class="card-sub">Aggregated net worked hours across all shifts</div>
            </div>
            <span class="badge badge-slate">Last 7 Days</span>
          </div>
          <div class="card-body">
            <div class="chart-box">${renderWeeklyChart(d.daily_trend)}</div>
          </div>
        </section>

        <section class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">Automation Activity</h2>
              <div class="card-sub">Latest automated detections &amp; checks</div>
            </div>
            <button class="btn btn-secondary btn-sm" id="dashRunAuto">Run Check</button>
          </div>
          <div class="feed-list">${autoFeed || '<div class="empty-state">No automation logs yet.</div>'}</div>
        </section>
      </div>
    `;

    document.getElementById('dashGoKiosk').onclick = () => setView('kiosk');
    document.getElementById('dashViewAudit').onclick = () => {
      state.autoTab = 'audit';
      setView('automations');
    };
    document.getElementById('dashRunAuto').onclick = async () => {
      try {
        await api('/api/automation/run', { method: 'POST' });
        toast('Automation sweep completed', 'success');
        loadAndRenderCurrentView();
      } catch (err) {
        toast(err.message, 'error');
      }
    };
    container.querySelectorAll('[data-jump-kiosk]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.selectedKioskEmpCode = btn.dataset.jumpKiosk;
        setView('kiosk');
      });
    });

    updateLiveClocksAndTimers();
  }

  // ==================== VIEW 3: TIMESHEETS ====================
  async function fetchTimesheets() {
    const f = state.timesheetFilters;
    const qs = new URLSearchParams();
    Object.entries(f).forEach(([k, v]) => { if (v) qs.set(k, v); });
    const data = await api(`/api/timesheets?${qs.toString()}`);
    state.timesheets = data.entries;
    state.timesheetSummary = data.summary;
  }

  function renderTimesheets() {
    const container = document.getElementById('viewContainer');
    const f = state.timesheetFilters;
    const sum = state.timesheetSummary || { count: 0, total_hours: 0, overtime_hours: 0, estimated_payroll: 0, late_count: 0 };
    const depts = [...new Set(state.employees.map((e) => e.department))].sort();

    const exportQs = new URLSearchParams();
    if (f.from) exportQs.set('from', f.from);
    if (f.to) exportQs.set('to', f.to);
    if (f.employee_id) exportQs.set('employee_id', f.employee_id);
    if (f.department) exportQs.set('department', f.department);
    if (f.status) exportQs.set('status', f.status);

    const rows = state.timesheets.map((r) => `
      <tr>
        <td class="mono" style="font-size:12px;white-space:nowrap;">${esc(r.work_date)}</td>
        <td>
          <div style="font-weight:600;">${esc(r.emp_name)}</div>
          <div style="font-size:11.5px;color:var(--text-muted);" class="mono">${esc(r.emp_code)} · ${esc(r.department)}</div>
        </td>
        <td class="mono">${fmtTimeShort(r.clock_in)}</td>
        <td class="mono">${r.clock_out ? fmtTimeShort(r.clock_out) : '<span style="color:var(--green)">Active</span>'}</td>
        <td class="mono">${Math.round((r.break_seconds || 0) / 60)}m</td>
        <td class="mono"><strong>${r.total_minutes !== null ? fmtHours(r.total_minutes) : 'Open'}</strong></td>
        <td class="mono" style="font-size:12px;">${r.overtime_minutes > 0 ? `+${r.overtime_minutes}m` : '—'}</td>
        <td>${statusBadge(r.status)}</td>
        <td>${flagBadges(r.flags)}</td>
        <td style="text-align:right;white-space:nowrap;">
          <button class="btn btn-secondary btn-sm" data-edit-entry="${r.id}">Edit</button>
        </td>
      </tr>
    `).join('');

    container.innerHTML = `
      <div class="summary-strip">
        <div class="summary-chip"><span>Matching Shifts</span><strong>${sum.count}</strong></div>
        <div class="summary-chip"><span>Total Net Hours</span><strong>${sum.total_hours.toFixed(2)}h</strong></div>
        <div class="summary-chip"><span>Overtime Hours</span><strong>${sum.overtime_hours.toFixed(2)}h</strong></div>
        <div class="summary-chip"><span>Late Arrivals</span><strong>${sum.late_count}</strong></div>
        <div class="summary-chip"><span>Est. Gross Payroll</span><strong>$${sum.estimated_payroll.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></div>
      </div>

      <section class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Recorded Attendance Entries</h2>
            <div class="card-sub">Every manual edit requires a reason and is written to the immutable audit trail.</div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <a class="btn btn-secondary btn-sm" href="/api/timesheets/export.csv?${esc(exportQs.toString())}" download>Export CSV</a>
            <button class="btn btn-primary btn-sm" id="addManualEntryBtn">+ Manual Entry</button>
          </div>
        </div>

        <form class="filters-bar" id="tsFilterForm">
          <div class="filter-field sm">
            <label class="form-label">From</label>
            <input class="input" type="date" id="tsFrom" value="${esc(f.from)}" />
          </div>
          <div class="filter-field sm">
            <label class="form-label">To</label>
            <input class="input" type="date" id="tsTo" value="${esc(f.to)}" />
          </div>
          <div class="filter-field">
            <label class="form-label">Employee</label>
            <select class="select" id="tsEmp">
              <option value="">All Employees</option>
              ${state.employees.map((e) => `<option value="${e.id}" ${String(f.employee_id) === String(e.id) ? 'selected' : ''}>${esc(e.name)} (${esc(e.code)})</option>`).join('')}
            </select>
          </div>
          <div class="filter-field sm">
            <label class="form-label">Department</label>
            <select class="select" id="tsDept">
              <option value="">All Depts</option>
              ${depts.map((d) => `<option value="${esc(d)}" ${f.department === d ? 'selected' : ''}>${esc(d)}</option>`).join('')}
            </select>
          </div>
          <div class="filter-field sm">
            <label class="form-label">Status</label>
            <select class="select" id="tsStatus">
              <option value="">All Status</option>
              <option value="open" ${f.status === 'open' ? 'selected' : ''}>Open</option>
              <option value="on_break" ${f.status === 'on_break' ? 'selected' : ''}>On Break</option>
              <option value="closed" ${f.status === 'closed' ? 'selected' : ''}>Closed</option>
              <option value="auto_closed" ${f.status === 'auto_closed' ? 'selected' : ''}>Auto Closed</option>
            </select>
          </div>
          <div style="display:flex;gap:6px;">
            <button type="submit" class="btn btn-primary btn-sm">Apply</button>
            <button type="button" class="btn btn-secondary btn-sm" id="tsResetBtn">Reset</button>
          </div>
        </form>

        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Date</th>
                <th>Employee</th>
                <th>In</th>
                <th>Out</th>
                <th>Break</th>
                <th>Net</th>
                <th>OT</th>
                <th>Status</th>
                <th>Flags</th>
                <th style="text-align:right;">Actions</th>
              </tr>
            </thead>
            <tbody>${rows || '<tr><td colspan="10"><div class="empty-state">No timesheet entries match your filters.</div></td></tr>'}</tbody>
          </table>
        </div>
      </section>
    `;

    document.getElementById('tsFilterForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      state.timesheetFilters = {
        from: document.getElementById('tsFrom').value,
        to: document.getElementById('tsTo').value,
        employee_id: document.getElementById('tsEmp').value,
        department: document.getElementById('tsDept').value,
        status: document.getElementById('tsStatus').value,
        q: '',
      };
      await fetchTimesheets();
      renderTimesheets();
    });

    document.getElementById('tsResetBtn').onclick = async () => {
      state.timesheetFilters = { from: '', to: '', employee_id: '', department: '', status: '', q: '' };
      await fetchTimesheets();
      renderTimesheets();
    };

    document.getElementById('addManualEntryBtn').onclick = () => {
      ensureAdmin(() => openEntryModal(null));
    };

    container.querySelectorAll('[data-edit-entry]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const entry = state.timesheets.find((x) => x.id === Number(btn.dataset.editEntry));
        if (entry) ensureAdmin(() => openEntryModal(entry));
      });
    });
  }

  function openEntryModal(entry) {
    const isEdit = Boolean(entry);
    const defaultIn = isEdit ? toLocalDatetimeInput(entry.clock_in) : `${todayIsoDate()}T09:00`;
    const defaultOut = isEdit && entry.clock_out ? toLocalDatetimeInput(entry.clock_out) : `${todayIsoDate()}T17:00`;
    openModal(`
      <div class="modal-head">
        <h3>${isEdit ? `Edit Entry #${entry.id} — ${esc(entry.emp_name)}` : 'Add Manual Time Entry'}</h3>
        <button class="icon-btn" id="closeModalBtn">✕</button>
      </div>
      <form id="entryForm">
        <div class="modal-body">
          ${!isEdit ? `
            <div class="form-group">
              <label class="form-label">Employee</label>
              <select class="select" id="efEmp" required>
                ${state.employees.filter((e) => e.active).map((e) => `<option value="${e.id}">${esc(e.name)} (${esc(e.code)})</option>`).join('')}
              </select>
            </div>
          ` : ''}
          <div class="form-grid-2">
            <div class="form-group">
              <label class="form-label">Clock In</label>
              <input class="input" type="datetime-local" id="efIn" value="${esc(defaultIn)}" required />
            </div>
            <div class="form-group">
              <label class="form-label">Clock Out (blank if open)</label>
              <input class="input" type="datetime-local" id="efOut" value="${esc(isEdit ? (entry.clock_out ? toLocalDatetimeInput(entry.clock_out) : '') : defaultOut)}" />
            </div>
          </div>
          <div class="form-grid-2">
            <div class="form-group">
              <label class="form-label">Break Duration (minutes)</label>
              <input class="input" type="number" min="0" max="300" id="efBreak" value="${isEdit ? Math.round((entry.break_seconds || 0) / 60) : 30}" />
            </div>
            ${isEdit ? `
              <div class="form-group">
                <label class="form-label">Late (minutes)</label>
                <input class="input" type="number" min="0" max="600" id="efLate" value="${entry.late_minutes || 0}" />
              </div>
            ` : '<div></div>'}
          </div>
          <div class="form-group">
            <label class="form-label">${isEdit ? 'Reason for Correction (Required for Audit)' : 'Notes'}</label>
            <input class="input" id="efReason" placeholder="${isEdit ? 'e.g. Forgot to clock out at shift end' : 'Manual shift entry'}" value="${isEdit ? esc(entry.notes || '') : ''}" required />
          </div>
        </div>
        <div class="modal-foot" style="justify-content:space-between;">
          <div>
            ${isEdit ? `<button type="button" class="btn btn-danger btn-sm" id="efDeleteBtn">Delete</button>` : ''}
          </div>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn btn-secondary" id="cancelModalBtn">Cancel</button>
            <button type="submit" class="btn btn-primary">${isEdit ? 'Save Correction' : 'Create Entry'}</button>
          </div>
        </div>
      </form>
    `);
    document.getElementById('closeModalBtn').onclick = closeModal;
    document.getElementById('cancelModalBtn').onclick = closeModal;

    if (isEdit) {
      document.getElementById('efDeleteBtn').onclick = async () => {
        if (!confirm(`Delete timesheet entry #${entry.id}? This will be logged.`)) return;
        try {
          await api(`/api/timesheets/${entry.id}`, { method: 'DELETE' });
          closeModal();
          toast('Entry deleted', 'info');
          await fetchTimesheets();
          renderTimesheets();
        } catch (err) {
          toast(err.message, 'error');
        }
      };
    }

    document.getElementById('entryForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const inVal = document.getElementById('efIn').value;
      const outVal = document.getElementById('efOut').value;
      const body = {
        clock_in: new Date(inVal).toISOString(),
        clock_out: outVal ? new Date(outVal).toISOString() : null,
        break_minutes: Number(document.getElementById('efBreak').value || 0),
      };
      try {
        if (isEdit) {
          body.late_minutes = Number(document.getElementById('efLate').value || 0);
          body.reason = document.getElementById('efReason').value.trim();
          await api(`/api/timesheets/${entry.id}`, { method: 'PUT', body: JSON.stringify(body) });
          toast('Timesheet updated & audited', 'success');
        } else {
          body.employee_id = Number(document.getElementById('efEmp').value);
          body.notes = document.getElementById('efReason').value.trim();
          await api('/api/timesheets', { method: 'POST', body: JSON.stringify(body) });
          toast('Manual entry recorded', 'success');
        }
        closeModal();
        await fetchTimesheets();
        renderTimesheets();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  // ==================== VIEW 4: EMPLOYEES ====================
  function renderEmployees() {
    const container = document.getElementById('viewContainer');
    const q = state.empSearch.trim().toLowerCase();
    const filtered = state.employees.filter((e) => {
      if (state.empDept && e.department !== state.empDept) return false;
      if (q && !`${e.name} ${e.code} ${e.role} ${e.department}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const depts = [...new Set(state.employees.map((e) => e.department))].sort();

    const cards = filtered.map((e) => `
      <div class="emp-card ${e.active ? '' : 'inactive'}">
        <div style="display:flex;align-items:center;gap:12px;">
          <div class="avatar" style="background:${avatarColor(e.code)}">${esc(initials(e.name))}</div>
          <div style="flex:1;min-width:0;">
            <div style="font-weight:700;font-size:14.5px;">${esc(e.name)}</div>
            <div style="font-size:12px;color:var(--text-muted);">${esc(e.role)} · <span class="mono">${esc(e.code)}</span></div>
          </div>
          ${e.active ? statusBadge(e.current_status) : `<span class="badge badge-slate">Inactive</span>`}
        </div>
        <div class="emp-card-meta">
          <div><span>Department</span><strong>${esc(e.department)}</strong></div>
          <div><span>Shift Schedule</span><strong class="mono">${esc(e.shift_start)}–${esc(e.shift_end)}</strong></div>
          <div><span>Hourly Rate</span><strong class="mono">$${Number(e.hourly_rate).toFixed(2)}/h</strong></div>
          <div><span>Grace Period</span><strong class="mono">${e.grace_minutes !== null ? e.grace_minutes + 'm' : 'Global (' + (state.settings?.grace_period_minutes ?? 10) + 'm)'}</strong></div>
        </div>
        <div class="emp-card-actions">
          <button class="btn btn-secondary btn-sm" data-badge-emp="${e.id}">ID Badge</button>
          <button class="btn btn-secondary btn-sm" data-edit-emp="${e.id}">Edit</button>
          ${e.active ? `<button class="btn btn-primary btn-sm" data-stamp-emp="${esc(e.code)}">Clock In/Out</button>` : ''}
        </div>
      </div>
    `).join('');

    container.innerHTML = `
      <div class="card" style="margin-bottom:18px;">
        <div class="card-body" style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;">
          <div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;flex:1;">
            <input class="input" style="max-width:260px;" id="empSearchInput" placeholder="Search name, code, role…" value="${esc(state.empSearch)}" />
            <select class="select" style="max-width:180px;" id="empDeptFilter">
              <option value="">All Departments</option>
              ${depts.map((d) => `<option value="${esc(d)}" ${state.empDept === d ? 'selected' : ''}>${esc(d)}</option>`).join('')}
            </select>
            <label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--text-secondary);cursor:pointer;">
              <input type="checkbox" id="empShowInactive" ${state.empIncludeInactive ? 'checked' : ''} /> Show inactive
            </label>
          </div>
          <button class="btn btn-primary btn-sm" id="addEmployeeBtn">+ Add Employee</button>
        </div>
      </div>
      <div class="emp-grid">${cards || '<div class="empty-state">No employees found.</div>'}</div>
    `;

    document.getElementById('empSearchInput').addEventListener('input', (e) => {
      state.empSearch = e.target.value;
      renderEmployees();
    });
    document.getElementById('empDeptFilter').addEventListener('change', (e) => {
      state.empDept = e.target.value;
      renderEmployees();
    });
    document.getElementById('empShowInactive').addEventListener('change', (e) => {
      state.empIncludeInactive = e.target.checked;
      loadAndRenderCurrentView();
    });
    document.getElementById('addEmployeeBtn').onclick = () => ensureAdmin(() => openEmployeeModal(null));

    container.querySelectorAll('[data-edit-emp]').forEach((btn) => {
      btn.onclick = () => {
        const emp = state.employees.find((x) => x.id === Number(btn.dataset.editEmp));
        if (emp) ensureAdmin(() => openEmployeeModal(emp));
      };
    });
    container.querySelectorAll('[data-badge-emp]').forEach((btn) => {
      btn.onclick = () => {
        const emp = state.employees.find((x) => x.id === Number(btn.dataset.badgeEmp));
        if (emp) openBadgeModal(emp);
      };
    });
    container.querySelectorAll('[data-stamp-emp]').forEach((btn) => {
      btn.onclick = () => {
        state.selectedKioskEmpCode = btn.dataset.stampEmp;
        setView('kiosk');
      };
    });
  }

  function openEmployeeModal(emp) {
    const isEdit = Boolean(emp);
    const nextNum = 101 + state.employees.length;
    openModal(`
      <div class="modal-head">
        <h3>${isEdit ? `Edit ${esc(emp.name)}` : 'Add New Employee'}</h3>
        <button class="icon-btn" id="closeModalBtn">✕</button>
      </div>
      <form id="employeeForm">
        <div class="modal-body">
          <div class="form-grid-2">
            <div class="form-group">
              <label class="form-label">Employee Code / Badge ID</label>
              <input class="input mono" id="emCode" value="${isEdit ? esc(emp.code) : `EMP-${nextNum}`}" ${isEdit ? 'disabled' : 'required'} />
            </div>
            <div class="form-group">
              <label class="form-label">Full Name</label>
              <input class="input" id="emName" value="${isEdit ? esc(emp.name) : ''}" required />
            </div>
          </div>
          <div class="form-grid-2">
            <div class="form-group">
              <label class="form-label">Department</label>
              <input class="input" id="emDept" value="${isEdit ? esc(emp.department) : 'Operations'}" required />
            </div>
            <div class="form-group">
              <label class="form-label">Role / Title</label>
              <input class="input" id="emRole" value="${isEdit ? esc(emp.role) : 'Staff'}" required />
            </div>
          </div>
          <div class="form-grid-2">
            <div class="form-group">
              <label class="form-label">Shift Start (24h)</label>
              <input class="input" type="time" id="emStart" value="${isEdit ? esc(emp.shift_start) : '09:00'}" required />
            </div>
            <div class="form-group">
              <label class="form-label">Shift End (24h)</label>
              <input class="input" type="time" id="emEnd" value="${isEdit ? esc(emp.shift_end) : '17:00'}" required />
            </div>
          </div>
          <div class="form-grid-2">
            <div class="form-group">
              <label class="form-label">Hourly Rate ($)</label>
              <input class="input" type="number" step="0.01" min="0" id="emRate" value="${isEdit ? emp.hourly_rate : 30}" required />
            </div>
            <div class="form-group">
              <label class="form-label">Grace Override (min, blank=default)</label>
              <input class="input" type="number" min="0" max="120" id="emGrace" value="${isEdit && emp.grace_minutes !== null ? emp.grace_minutes : ''}" placeholder="Use global default" />
            </div>
          </div>
          <div class="form-grid-2">
            <div class="form-group">
              <label class="form-label">Email</label>
              <input class="input" type="email" id="emEmail" value="${isEdit ? esc(emp.email || '') : ''}" placeholder="name@company.local" />
            </div>
            <div class="form-group">
              <label class="form-label">${isEdit ? 'Reset PIN (optional, 4-8 digits)' : 'Kiosk PIN (4-8 digits)'}</label>
              <input class="input mono" type="password" inputmode="numeric" id="emPin" placeholder="${isEdit ? 'Leave blank to keep' : '1234'}" ${isEdit ? '' : 'required'} />
            </div>
          </div>
          ${isEdit ? `
            <label style="display:inline-flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;">
              <input type="checkbox" id="emActive" ${emp.active ? 'checked' : ''} /> Employee is Active
            </label>
          ` : ''}
        </div>
        <div class="modal-foot">
          <button type="button" class="btn btn-secondary" id="cancelModalBtn">Cancel</button>
          <button type="submit" class="btn btn-primary">${isEdit ? 'Save Changes' : 'Create Employee'}</button>
        </div>
      </form>
    `);
    document.getElementById('closeModalBtn').onclick = closeModal;
    document.getElementById('cancelModalBtn').onclick = closeModal;
    document.getElementById('employeeForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = {
        code: document.getElementById('emCode').value.trim().toUpperCase(),
        name: document.getElementById('emName').value.trim(),
        department: document.getElementById('emDept').value.trim(),
        role: document.getElementById('emRole').value.trim(),
        shift_start: document.getElementById('emStart').value,
        shift_end: document.getElementById('emEnd').value,
        hourly_rate: Number(document.getElementById('emRate').value),
        grace_minutes: document.getElementById('emGrace').value === '' ? null : Number(document.getElementById('emGrace').value),
        email: document.getElementById('emEmail').value.trim(),
        pin: document.getElementById('emPin').value.trim(),
      };
      if (isEdit) body.active = document.getElementById('emActive').checked;
      try {
        if (isEdit) {
          await api(`/api/employees/${emp.id}`, { method: 'PUT', body: JSON.stringify(body) });
          toast('Employee updated', 'success');
        } else {
          await api('/api/employees', { method: 'POST', body: JSON.stringify(body) });
          toast('Employee added', 'success');
        }
        closeModal();
        loadAndRenderCurrentView();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  function openBadgeModal(emp) {
    const svg = window.ShiftPulseBarcode.generateCode39Svg(emp.code, { narrow: 2, wide: 4, height: 56 });
    openModal(`
      <div class="modal-head">
        <h3>Printable Employee ID Badge</h3>
        <button class="icon-btn" id="closeModalBtn">✕</button>
      </div>
      <div class="modal-body">
        <div class="id-badge-card">
          <div class="id-badge-strip"></div>
          <div style="font-size:11px;font-weight:700;letter-spacing:0.1em;color:#4f46e5;text-transform:uppercase;margin-bottom:10px;">
            ${esc(state.settings?.company_name || 'ShiftPulse')}
          </div>
          <div class="avatar" style="margin:0 auto 10px;width:54px;height:54px;font-size:19px;background:${avatarColor(emp.code)}">${esc(initials(emp.name))}</div>
          <div style="font-size:19px;font-weight:700;color:#111827;">${esc(emp.name)}</div>
          <div style="font-size:13px;color:#4b5563;margin-top:2px;">${esc(emp.role)} · ${esc(emp.department)}</div>
          <div style="font-size:12px;color:#6b7280;margin-top:6px;">Shift: <strong>${esc(emp.shift_start)}–${esc(emp.shift_end)}</strong></div>
          <div class="barcode-wrap">
            ${svg}
            <div class="mono" style="font-size:13px;font-weight:700;letter-spacing:0.12em;margin-top:4px;color:#111827;">${esc(emp.code)}</div>
          </div>
          <div style="font-size:10.5px;color:#6b7280;margin-top:8px;">Code 39 — Compatible with USB &amp; camera barcode scanners</div>
        </div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn btn-secondary" id="cancelModalBtn">Close</button>
        <button type="button" class="btn btn-primary" onclick="window.print()">Print Badge</button>
      </div>
    `);
    document.getElementById('closeModalBtn').onclick = closeModal;
    document.getElementById('cancelModalBtn').onclick = closeModal;
  }

  // ==================== VIEW 5: AUTOMATIONS & AUDIT ====================
  function renderAutomations() {
    const container = document.getElementById('viewContainer');
    const st = state.settings;
    if (!st) return;

    const logsHtml = state.autoLogs.map((l) => `
      <div class="feed-item">
        <div>
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="badge ${l.severity === 'warning' ? 'badge-amber' : l.severity === 'action' ? 'badge-red' : 'badge-indigo'}">${esc(l.rule_name)}</span>
          </div>
          <div class="feed-sub" style="color:var(--text-secondary);margin-top:4px;">${esc(l.message)}</div>
        </div>
        <div class="feed-time">${fmtDateTime(l.created_at)}</div>
      </div>
    `).join('');

    const auditHtml = state.auditEvents.map((ev) => `
      <div class="feed-item">
        <div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            ${eventBadge(ev.event_type)}
            <strong>${esc(ev.emp_name)}</strong>
            <span class="mono" style="font-size:11px;color:var(--text-muted);">${esc(ev.emp_code)}</span>
          </div>
          <div class="feed-sub">${esc(ev.note || '')} · via ${esc(ev.source)} (${esc(ev.ip_address || 'local')})</div>
        </div>
        <div class="feed-time">${fmtDateTime(ev.timestamp)}</div>
      </div>
    `).join('');

    const reportsHtml = state.reports.length
      ? state.reports.map((r) => `
          <div class="report-item">
            <div>
              <div class="mono" style="font-size:12.5px;font-weight:600;">${esc(r.filename)}</div>
              <div style="font-size:11px;color:var(--text-muted);">${(r.size_bytes / 1024).toFixed(1)} KB · Updated ${fmtDateTime(r.updated_at)}</div>
            </div>
            <a class="btn btn-secondary btn-sm" href="/api/automation/reports/${esc(r.filename)}" download>Download</a>
          </div>
        `).join('')
      : `<div class="empty-state" style="padding:18px;">No snapshot reports generated yet. Click “Generate Today’s CSV” below.</div>`;

    container.innerHTML = `
      <div class="auto-grid">
        <div style="display:flex;flex-direction:column;gap:20px;">
          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">Automation Rules Engine</h2>
                <div class="card-sub">Background scheduler runs every 30 seconds automatically</div>
              </div>
              <button class="btn btn-secondary btn-sm" id="runSweepBtn">Run Check Now</button>
            </div>
            <form class="card-body" id="settingsForm">
              <div class="form-group">
                <label class="form-label">Organization / Workspace Name</label>
                <input class="input" id="stCompany" value="${esc(st.company_name)}" />
              </div>

              <div class="rule-row">
                <div>
                  <div class="rule-title">Auto Clock-Out Guard</div>
                  <div class="rule-desc">Automatically close forgotten shifts after max hours and flag as AUTO_CLOSED.</div>
                </div>
                <div class="rule-controls">
                  <input class="input mono" style="width:72px;" type="number" min="1" max="24" id="stAutoHours" value="${st.auto_clock_out_hours}" />
                  <span style="font-size:12px;color:var(--text-muted);">h</span>
                  <label class="switch"><input type="checkbox" id="stAutoEnabled" ${st.auto_clock_out_enabled ? 'checked' : ''} /><span class="slider"></span></label>
                </div>
              </div>

              <div class="rule-row">
                <div>
                  <div class="rule-title">Duplicate Punch Protection</div>
                  <div class="rule-desc">Ignore accidental double badge scans within the debounce window.</div>
                </div>
                <div class="rule-controls">
                  <input class="input mono" style="width:72px;" type="number" min="0" max="600" id="stDebounce" value="${st.duplicate_guard_seconds}" />
                  <span style="font-size:12px;color:var(--text-muted);">sec</span>
                </div>
              </div>

              <div class="rule-row">
                <div>
                  <div class="rule-title">Global Late Arrival Grace Period</div>
                  <div class="rule-desc">Employees clocking in past shift start + grace are auto-flagged LATE.</div>
                </div>
                <div class="rule-controls">
                  <input class="input mono" style="width:72px;" type="number" min="0" max="120" id="stGrace" value="${st.grace_period_minutes}" />
                  <span style="font-size:12px;color:var(--text-muted);">min</span>
                </div>
              </div>

              <div class="rule-row">
                <div>
                  <div class="rule-title">Daily Overtime Threshold</div>
                  <div class="rule-desc">Automatically calculate overtime minutes (1.5× rate estimate) past this limit.</div>
                </div>
                <div class="rule-controls">
                  <input class="input mono" style="width:72px;" type="number" min="1" max="16" step="0.5" id="stOt" value="${st.overtime_threshold_hours}" />
                  <span style="font-size:12px;color:var(--text-muted);">h</span>
                </div>
              </div>

              <div class="rule-row">
                <div>
                  <div class="rule-title">Deduct Unpaid Breaks</div>
                  <div class="rule-desc">Subtract recorded break duration from total net shift hours.</div>
                </div>
                <div class="rule-controls">
                  <label class="switch"><input type="checkbox" id="stDeductBreak" ${st.unpaid_break_deduct_enabled ? 'checked' : ''} /><span class="slider"></span></label>
                </div>
              </div>

              <div class="rule-row">
                <div>
                  <div class="rule-title">Missed Shift / Absence Alerts</div>
                  <div class="rule-desc">Log an alert when an active employee misses shift start + grace + buffer.</div>
                </div>
                <div class="rule-controls">
                  <input class="input mono" style="width:68px;" type="number" min="5" max="240" id="stAbsBuffer" value="${st.absence_alert_buffer_minutes}" />
                  <span style="font-size:12px;color:var(--text-muted);">m</span>
                  <label class="switch"><input type="checkbox" id="stAbsEnabled" ${st.absence_alerts_enabled ? 'checked' : ''} /><span class="slider"></span></label>
                </div>
              </div>

              <div class="rule-row">
                <div>
                  <div class="rule-title">Scheduled Daily CSV Snapshot</div>
                  <div class="rule-desc">Auto-generate an attendance CSV report once per day at this time.</div>
                </div>
                <div class="rule-controls">
                  <input class="input mono" style="width:105px;" type="time" id="stReportTime" value="${esc(st.daily_report_time)}" />
                  <label class="switch"><input type="checkbox" id="stReportEnabled" ${st.daily_report_enabled ? 'checked' : ''} /><span class="slider"></span></label>
                </div>
              </div>

              <div class="form-group" style="margin-top:14px;">
                <label class="form-label">Webhook Notification URL (optional — fires JSON POST on every punch)</label>
                <div style="display:flex;gap:8px;">
                  <input class="input mono" id="stWebhook" placeholder="https://hooks.example.com/shiftpulse" value="${esc(st.webhook_url || '')}" />
                  <button type="button" class="btn btn-secondary btn-sm" id="testWebhookBtn">Test</button>
                </div>
              </div>

              <div style="border-top:1px solid var(--border);margin-top:16px;padding-top:14px;">
                <div style="font-weight:650;font-size:13px;margin-bottom:8px;">Security Controls</div>
                <div class="rule-row" style="padding:8px 0;">
                  <div>
                    <div class="rule-title" style="font-size:13px;">Require Employee PIN on Manual Kiosk</div>
                    <div class="rule-desc">USB badge scans still work instantly without PIN.</div>
                  </div>
                  <label class="switch"><input type="checkbox" id="stReqKioskPin" ${st.require_pin_kiosk ? 'checked' : ''} /><span class="slider"></span></label>
                </div>
                <div class="rule-row" style="padding:8px 0;">
                  <div>
                    <div class="rule-title" style="font-size:13px;">Require Admin PIN for Edits &amp; Settings</div>
                    <div class="rule-desc">Protects employee records, manual corrections, and rules.</div>
                  </div>
                  <label class="switch"><input type="checkbox" id="stReqAdminPin" ${st.require_admin_pin ? 'checked' : ''} /><span class="slider"></span></label>
                </div>
                <div class="form-group" style="margin-top:8px;">
                  <label class="form-label">Change Admin PIN (optional, 4–8 digits)</label>
                  <input class="input mono" style="max-width:220px;" type="password" inputmode="numeric" id="stNewAdminPin" placeholder="Leave blank to keep" />
                </div>
              </div>

              <div style="display:flex;justify-content:flex-end;margin-top:16px;">
                <button type="submit" class="btn btn-primary">Save Automation Rules</button>
              </div>
            </form>
          </section>

          <section class="card">
            <div class="card-header">
              <div>
                <h2 class="card-title">Automated Daily Reports</h2>
                <div class="card-sub">Saved under <span class="mono">data/reports/</span></div>
              </div>
              <button class="btn btn-primary btn-sm" id="genReportNowBtn">Generate Today’s CSV</button>
            </div>
            <div class="card-body">${reportsHtml}</div>
          </section>
        </div>

        <section class="card">
          <div class="card-header">
            <h2 class="card-title">${state.autoTab === 'logs' ? 'Automation Logs' : 'Punch Audit Trail'}</h2>
            <div class="tab-bar">
              <button class="tab-btn ${state.autoTab === 'logs' ? 'active' : ''}" id="tabLogsBtn">Automations</button>
              <button class="tab-btn ${state.autoTab === 'audit' ? 'active' : ''}" id="tabAuditBtn">Punch Audit</button>
            </div>
          </div>
          <div class="feed-list" style="max-height:760px;overflow-y:auto;">
            ${state.autoTab === 'logs' ? (logsHtml || '<div class="empty-state">No automation logs yet.</div>') : (auditHtml || '<div class="empty-state">No punch events yet.</div>')}
          </div>
        </section>
      </div>
    `;

    document.getElementById('tabLogsBtn').onclick = () => { state.autoTab = 'logs'; renderAutomations(); };
    document.getElementById('tabAuditBtn').onclick = () => { state.autoTab = 'audit'; renderAutomations(); };

    document.getElementById('runSweepBtn').onclick = async () => {
      try {
        const res = await api('/api/automation/run', { method: 'POST' });
        const sm = res.summary;
        toast(`Check complete: ${sm.auto_clocked_out} auto-closed, ${sm.absence_alerts} alerts`, 'success');
        loadAndRenderCurrentView();
      } catch (err) {
        toast(err.message, 'error');
      }
    };

    document.getElementById('genReportNowBtn').onclick = async () => {
      try {
        const res = await api('/api/automation/report', { method: 'POST', body: JSON.stringify({}) });
        toast(`Generated ${res.report.filename} (${res.report.entries} entries)`, 'success');
        loadAndRenderCurrentView();
      } catch (err) {
        toast(err.message, 'error');
      }
    };

    document.getElementById('testWebhookBtn').onclick = () => ensureAdmin(async () => {
      try {
        const res = await api('/api/automation/test-webhook', { method: 'POST' });
        if (res.skipped) toast('Save a Webhook URL first to send a test ping.', 'warning');
        else if (res.ok) toast(`Webhook responded HTTP ${res.status}`, 'success');
        else toast(`Webhook failed: ${res.error || 'HTTP ' + res.status}`, 'error');
        loadAndRenderCurrentView();
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('settingsForm').addEventListener('submit', (e) => {
      e.preventDefault();
      ensureAdmin(async () => {
        const body = {
          company_name: document.getElementById('stCompany').value.trim(),
          auto_clock_out_enabled: document.getElementById('stAutoEnabled').checked,
          auto_clock_out_hours: Number(document.getElementById('stAutoHours').value),
          duplicate_guard_seconds: Number(document.getElementById('stDebounce').value),
          grace_period_minutes: Number(document.getElementById('stGrace').value),
          overtime_threshold_hours: Number(document.getElementById('stOt').value),
          unpaid_break_deduct_enabled: document.getElementById('stDeductBreak').checked,
          absence_alerts_enabled: document.getElementById('stAbsEnabled').checked,
          absence_alert_buffer_minutes: Number(document.getElementById('stAbsBuffer').value),
          daily_report_enabled: document.getElementById('stReportEnabled').checked,
          daily_report_time: document.getElementById('stReportTime').value,
          webhook_url: document.getElementById('stWebhook').value.trim(),
          require_pin_kiosk: document.getElementById('stReqKioskPin').checked,
          require_admin_pin: document.getElementById('stReqAdminPin').checked,
        };
        const newPin = document.getElementById('stNewAdminPin').value.trim();
        if (newPin) body.new_admin_pin = newPin;
        try {
          await api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
          await refreshAuthStatus();
          toast('Automation rules saved', 'success');
          loadAndRenderCurrentView();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    });
  }

  // Auto-refresh dashboard & kiosk softly every 25s
  function startBackgroundRefresh() {
    if (state.refreshTimer) clearInterval(state.refreshTimer);
    state.refreshTimer = setInterval(() => {
      if (state.view === 'dashboard') {
        api('/api/dashboard').then((data) => {
          state.dashboard = data;
          state.employees = data.employees;
          if (state.view === 'dashboard') renderDashboard();
        }).catch(() => {});
      }
    }, 25000);
  }

  // Boot
  (async function init() {
    initTheme();
    startClockTicker();
    try {
      await refreshAuthStatus();
    } catch {}
    await loadAndRenderCurrentView();
    startBackgroundRefresh();
  })();
})();
