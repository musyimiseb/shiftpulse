const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const {
  db,
  REPORTS_DIR,
  hashPin,
  verifyPin,
  localDateKey,
  parseTimeToMinutes,
  getSetting,
  setSetting,
  getPublicSettings,
  logAutomation,
} = require('./db');

const {
  csvEscape,
  parseFlags,
  addFlag,
  computeEntryMetrics,
  generateDailyCsvReport,
  listReports,
  dispatchWebhook,
  runAutomationSweep,
  startScheduler,
} = require('./automation');

const PORT = Number(process.env.PORT || 3080);
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

// In-memory admin sessions (token -> { createdAt, expiresAt })
const adminSessions = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function sendError(res, status, message, extra = {}) {
  sendJson(res, status, { error: message, ...extra });
}

function readJsonBody(req, maxBytes = 1024 * 256) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Request payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function getAdminToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookies = parseCookies(req);
  return cookies.sp_admin || '';
}

function isAdminAuthenticated(req) {
  if (getSetting('require_admin_pin', 'true') !== 'true') return true;
  const token = getAdminToken(req);
  if (!token) return false;
  const session = adminSessions.get(token);
  if (!session) return false;
  if (Date.now() > session.expiresAt) {
    adminSessions.delete(token);
    return false;
  }
  return true;
}

function requireAdmin(req, res) {
  if (isAdminAuthenticated(req)) return true;
  sendError(res, 401, 'Admin PIN unlock required for this action', { code: 'ADMIN_AUTH_REQUIRED' });
  return false;
}

function formatEmployee(row, includeStatus = false) {
  const out = {
    id: row.id,
    code: row.code,
    name: row.name,
    email: row.email || '',
    department: row.department,
    role: row.role,
    shift_start: row.shift_start,
    shift_end: row.shift_end,
    grace_minutes: row.grace_minutes,
    hourly_rate: Number(row.hourly_rate),
    active: Boolean(row.active),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (includeStatus) {
    const openEntry = db.prepare(`
      SELECT * FROM time_entries
      WHERE employee_id = ? AND status IN ('open', 'on_break')
      ORDER BY clock_in DESC LIMIT 1
    `).get(row.id);

    const todayKey = localDateKey();
    const todayClosed = db.prepare(`
      SELECT COALESCE(SUM(total_minutes), 0) AS mins
      FROM time_entries
      WHERE employee_id = ? AND work_date = ? AND status IN ('closed', 'auto_closed')
    `).get(row.id, todayKey);

    if (openEntry) {
      out.current_status = openEntry.status === 'on_break' ? 'on_break' : 'clocked_in';
      out.active_entry = formatEntry(openEntry);
    } else {
      const todayLast = db.prepare(`
        SELECT * FROM time_entries
        WHERE employee_id = ? AND work_date = ?
        ORDER BY clock_in DESC LIMIT 1
      `).get(row.id, todayKey);
      out.current_status = todayLast ? 'completed' : 'clocked_out';
      out.active_entry = null;
      out.last_today_entry = todayLast ? formatEntry(todayLast) : null;
    }
    out.today_closed_minutes = todayClosed.mins || 0;
  }
  return out;
}

function formatEntry(row) {
  return {
    id: row.id,
    employee_id: row.employee_id,
    emp_code: row.emp_code || undefined,
    emp_name: row.emp_name || undefined,
    department: row.department || undefined,
    hourly_rate: row.hourly_rate !== undefined ? Number(row.hourly_rate) : undefined,
    work_date: row.work_date,
    clock_in: row.clock_in,
    clock_out: row.clock_out,
    break_start: row.break_start,
    break_seconds: row.break_seconds || 0,
    total_minutes: row.total_minutes,
    overtime_minutes: row.overtime_minutes || 0,
    late_minutes: row.late_minutes || 0,
    source: row.source,
    status: row.status,
    notes: row.notes || '',
    flags: parseFlags(row.flags),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function findEmployeeByCodeOrId(identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) return null;
  // Support exact employee code (case-insensitive)
  let emp = db.prepare(`SELECT * FROM employees WHERE UPPER(code) = UPPER(?)`).get(raw);
  if (emp) return emp;
  // Support numeric ID
  if (/^\d+$/.test(raw)) {
    emp = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(Number(raw));
    if (emp) return emp;
  }
  return null;
}

function handleStatic(req, res, pathname) {
  let reqPath = pathname === '/' ? '/index.html' : pathname;
  reqPath = path.normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.resolve(PUBLIC_DIR, '.' + reqPath);

  if (!fullPath.startsWith(PUBLIC_DIR + path.sep) && fullPath !== path.join(PUBLIC_DIR, 'index.html')) {
    sendError(res, 403, 'Forbidden');
    return;
  }

  let target = fullPath;
  if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    // SPA fallback for extensionless paths
    if (!path.extname(reqPath)) {
      target = path.join(PUBLIC_DIR, 'index.html');
    } else {
      sendError(res, 404, 'Not found');
      return;
    }
  }

  const ext = path.extname(target).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const content = fs.readFileSync(target);
  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': content.length,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-cache',
  });
  res.end(content);
}

function getClientIp(req) {
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function buildDashboardData() {
  const now = new Date();
  const todayKey = localDateKey(now);
  const settings = getPublicSettings();

  const employees = db.prepare(`SELECT * FROM employees WHERE active = 1 ORDER BY code ASC`).all()
    .map((e) => formatEmployee(e, true));

  const presentCount = employees.filter((e) => e.current_status === 'clocked_in').length;
  const onBreakCount = employees.filter((e) => e.current_status === 'on_break').length;
  const completedCount = employees.filter((e) => e.current_status === 'completed').length;
  const clockedOutCount = employees.filter((e) => e.current_status === 'clocked_out').length;

  const todayEntries = db.prepare(`
    SELECT te.*, e.code AS emp_code, e.name AS emp_name, e.department
    FROM time_entries te
    JOIN employees e ON e.id = te.employee_id
    WHERE te.work_date = ?
    ORDER BY te.clock_in DESC
  `).all(todayKey);

  const lateToday = todayEntries.filter((e) => (e.late_minutes || 0) > 0).length;
  const autoClosedToday = todayEntries.filter((e) => e.status === 'auto_closed').length;

  let totalTodayMinutes = 0;
  let totalTodayOvertime = 0;
  for (const te of todayEntries) {
    if (te.status === 'open' || te.status === 'on_break') {
      const startMs = new Date(te.clock_in).getTime();
      let brSec = te.break_seconds || 0;
      if (te.status === 'on_break' && te.break_start) {
        brSec += Math.max(0, Math.round((now.getTime() - new Date(te.break_start).getTime()) / 1000));
      }
      const rawSec = Math.max(0, Math.round((now.getTime() - startMs) / 1000));
      const netSec = settings.unpaid_break_deduct_enabled ? Math.max(0, rawSec - brSec) : rawSec;
      totalTodayMinutes += Math.round(netSec / 60);
    } else {
      totalTodayMinutes += te.total_minutes || 0;
    }
    totalTodayOvertime += te.overtime_minutes || 0;
  }

  // Last 7 days trend
  const dailyTrend = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    const dk = localDateKey(d);
    const agg = db.prepare(`
      SELECT
        COUNT(*) AS shifts,
        COALESCE(SUM(total_minutes), 0) AS mins,
        COALESCE(SUM(CASE WHEN late_minutes > 0 THEN 1 ELSE 0 END), 0) AS late_count,
        COALESCE(SUM(overtime_minutes), 0) AS ot_mins
      FROM time_entries
      WHERE work_date = ?
    `).get(dk);
    const hours = dk === todayKey
      ? Number((totalTodayMinutes / 60).toFixed(1))
      : Number(((agg.mins || 0) / 60).toFixed(1));
    dailyTrend.push({
      date: dk,
      label: d.toLocaleDateString('en-US', { weekday: 'short' }),
      hours,
      shifts: agg.shifts || 0,
      late_count: agg.late_count || 0,
      overtime_hours: Number(((agg.ot_mins || 0) / 60).toFixed(1)),
    });
  }

  const recentPunches = db.prepare(`
    SELECT pe.*, e.code AS emp_code, e.name AS emp_name, e.department
    FROM punch_events pe
    JOIN employees e ON e.id = pe.employee_id
    ORDER BY pe.timestamp DESC
    LIMIT 18
  `).all();

  const recentAutomations = db.prepare(`
    SELECT al.*, e.code AS emp_code, e.name AS emp_name
    FROM automation_logs al
    LEFT JOIN employees e ON e.id = al.employee_id
    ORDER BY al.created_at DESC
    LIMIT 10
  `).all().map((r) => {
    let meta = {};
    try { meta = JSON.parse(r.meta || '{}'); } catch {}
    return { ...r, meta };
  });

  return {
    server_time: now.toISOString(),
    today: todayKey,
    company_name: settings.company_name,
    stats: {
      total_active: employees.length,
      present_now: presentCount,
      on_break: onBreakCount,
      completed_today: completedCount,
      not_clocked_in: clockedOutCount,
      late_today: lateToday,
      auto_closed_today: autoClosedToday,
      total_hours_today: Number((totalTodayMinutes / 60).toFixed(2)),
      overtime_hours_today: Number((totalTodayOvertime / 60).toFixed(2)),
    },
    employees,
    daily_trend: dailyTrend,
    recent_punches: recentPunches,
    recent_automations: recentAutomations,
    settings,
  };
}

function validateEmployeeInput(body, isCreate = true) {
  const errors = [];
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  const email = String(body.email || '').trim();
  const department = String(body.department || 'Operations').trim();
  const role = String(body.role || 'Staff').trim();
  const shift_start = String(body.shift_start || '09:00').trim();
  const shift_end = String(body.shift_end || '17:00').trim();
  const hourly_rate = Number(body.hourly_rate ?? 25);
  const grace_minutes = body.grace_minutes === '' || body.grace_minutes === null || body.grace_minutes === undefined
    ? null
    : Number(body.grace_minutes);
  const pin = body.pin !== undefined && body.pin !== null ? String(body.pin).trim() : '';

  if (isCreate && !/^[A-Z0-9_-]{3,20}$/.test(code)) {
    errors.push('Employee code must be 3-20 characters (letters, numbers, - or _)');
  }
  if (!name || name.length < 2 || name.length > 80) {
    errors.push('Employee name must be 2-80 characters');
  }
  if (parseTimeToMinutes(shift_start) === null) {
    errors.push('Shift start must be in HH:MM (24h) format');
  }
  if (parseTimeToMinutes(shift_end) === null) {
    errors.push('Shift end must be in HH:MM (24h) format');
  }
  if (Number.isNaN(hourly_rate) || hourly_rate < 0 || hourly_rate > 1000) {
    errors.push('Hourly rate must be between 0 and 1000');
  }
  if (grace_minutes !== null && (Number.isNaN(grace_minutes) || grace_minutes < 0 || grace_minutes > 120)) {
    errors.push('Grace minutes must be 0-120 or blank for global default');
  }
  if (isCreate && !/^\d{4,8}$/.test(pin)) {
    errors.push('PIN must be 4-8 digits');
  }
  if (!isCreate && pin && !/^\d{4,8}$/.test(pin)) {
    errors.push('PIN must be 4-8 digits');
  }
  return {
    errors,
    clean: { code, name, email, department, role, shift_start, shift_end, grace_minutes, hourly_rate, pin },
  };
}

async function handleApi(req, res, urlObj) {
  const { pathname, searchParams } = urlObj;
  const method = req.method.toUpperCase();

  // Health
  if (method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, time: new Date().toISOString(), status: 'running' });
  }

  // Auth status & login
  if (method === 'GET' && pathname === '/api/auth/status') {
    return sendJson(res, 200, {
      authenticated: isAdminAuthenticated(req),
      require_admin_pin: getSetting('require_admin_pin', 'true') === 'true',
    });
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    const body = await readJsonBody(req);
    const pin = String(body.pin || '');
    const hash = getSetting('admin_pin_hash');
    const salt = getSetting('admin_pin_salt');
    if (!verifyPin(pin, salt, hash)) {
      return sendError(res, 401, 'Invalid Admin PIN');
    }
    const token = crypto.randomBytes(24).toString('hex');
    adminSessions.set(token, { createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': `sp_admin=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(JSON.stringify({ ok: true, authenticated: true, token }));
    return;
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    const token = getAdminToken(req);
    if (token) adminSessions.delete(token);
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': 'sp_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Dashboard
  if (method === 'GET' && pathname === '/api/dashboard') {
    return sendJson(res, 200, buildDashboardData());
  }

  // Employees list
  if (method === 'GET' && pathname === '/api/employees') {
    const includeInactive = searchParams.get('include_inactive') === 'true';
    const rows = includeInactive
      ? db.prepare(`SELECT * FROM employees ORDER BY active DESC, code ASC`).all()
      : db.prepare(`SELECT * FROM employees WHERE active = 1 ORDER BY code ASC`).all();
    return sendJson(res, 200, { employees: rows.map((r) => formatEmployee(r, true)) });
  }

  // Lookup single employee by code/id (for kiosk badge scanner)
  const empLookupMatch = /^\/api\/employees\/lookup\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && empLookupMatch) {
    const emp = findEmployeeByCodeOrId(decodeURIComponent(empLookupMatch[1]));
    if (!emp || !emp.active) {
      return sendError(res, 404, 'No active employee found with that ID / badge code');
    }
    return sendJson(res, 200, { employee: formatEmployee(emp, true) });
  }

  // Create employee (admin)
  if (method === 'POST' && pathname === '/api/employees') {
    if (!requireAdmin(req, res)) return;
    const body = await readJsonBody(req);
    const { errors, clean } = validateEmployeeInput(body, true);
    if (errors.length) return sendError(res, 400, errors.join('; '));

    const existing = db.prepare(`SELECT id FROM employees WHERE UPPER(code) = UPPER(?)`).get(clean.code);
    if (existing) return sendError(res, 409, `Employee code ${clean.code} already exists`);

    const { salt, hash } = hashPin(clean.pin);
    const nowIso = new Date().toISOString();
    const resInsert = db.prepare(`
      INSERT INTO employees (code, name, email, department, role, shift_start, shift_end, grace_minutes, hourly_rate, pin_hash, pin_salt, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run(clean.code, clean.name, clean.email, clean.department, clean.role, clean.shift_start, clean.shift_end, clean.grace_minutes, clean.hourly_rate, hash, salt, nowIso, nowIso);

    const created = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(Number(resInsert.lastInsertRowid));
    logAutomation({
      rule_name: 'EMPLOYEE_CREATED',
      severity: 'info',
      message: `Added employee ${created.name} (${created.code}) to ${created.department}.`,
      employee_id: created.id,
    });
    return sendJson(res, 201, { employee: formatEmployee(created, true) });
  }

  // Update employee (admin)
  const empIdMatch = /^\/api\/employees\/(\d+)$/.exec(pathname);
  if (method === 'PUT' && empIdMatch) {
    if (!requireAdmin(req, res)) return;
    const empId = Number(empIdMatch[1]);
    const existing = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(empId);
    if (!existing) return sendError(res, 404, 'Employee not found');

    const body = await readJsonBody(req);
    const { errors, clean } = validateEmployeeInput(body, false);
    if (errors.length) return sendError(res, 400, errors.join('; '));

    const active = body.active === undefined ? existing.active : (body.active ? 1 : 0);
    const nowIso = new Date().toISOString();

    let pinHash = existing.pin_hash;
    let pinSalt = existing.pin_salt;
    if (clean.pin) {
      const hashed = hashPin(clean.pin);
      pinHash = hashed.hash;
      pinSalt = hashed.salt;
    }

    db.prepare(`
      UPDATE employees
      SET name = ?, email = ?, department = ?, role = ?, shift_start = ?, shift_end = ?,
          grace_minutes = ?, hourly_rate = ?, pin_hash = ?, pin_salt = ?, active = ?, updated_at = ?
      WHERE id = ?
    `).run(clean.name, clean.email, clean.department, clean.role, clean.shift_start, clean.shift_end, clean.grace_minutes, clean.hourly_rate, pinHash, pinSalt, active, nowIso, empId);

    const updated = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(empId);
    logAutomation({
      rule_name: 'EMPLOYEE_UPDATED',
      severity: 'info',
      message: `Updated employee record for ${updated.name} (${updated.code})${active ? '' : ' [DEACTIVATED]'}.`,
      employee_id: updated.id,
    });
    return sendJson(res, 200, { employee: formatEmployee(updated, true) });
  }

  // Delete / deactivate employee (admin)
  if (method === 'DELETE' && empIdMatch) {
    if (!requireAdmin(req, res)) return;
    const empId = Number(empIdMatch[1]);
    const existing = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(empId);
    if (!existing) return sendError(res, 404, 'Employee not found');
    const nowIso = new Date().toISOString();
    db.prepare(`UPDATE employees SET active = 0, updated_at = ? WHERE id = ?`).run(nowIso, empId);
    logAutomation({
      rule_name: 'EMPLOYEE_DEACTIVATED',
      severity: 'warning',
      message: `Deactivated employee ${existing.name} (${existing.code}). Historical records preserved.`,
      employee_id: empId,
    });
    return sendJson(res, 200, { ok: true });
  }

  // Smart Timestamp Punch Endpoint (Kiosk / Badge Scanner / Auto)
  if (method === 'POST' && pathname === '/api/punch') {
    const body = await readJsonBody(req);
    const identifier = body.employee_code || body.code || body.employee_id;
    const requestedAction = String(body.action || 'auto').toLowerCase(); // auto | clock_in | clock_out | break_start | break_end
    const source = ['kiosk', 'badge', 'manual', 'api'].includes(body.source) ? body.source : 'kiosk';
    const note = String(body.note || '').trim().slice(0, 280);
    const pin = body.pin !== undefined && body.pin !== null ? String(body.pin).trim() : '';

    const emp = findEmployeeByCodeOrId(identifier);
    if (!emp || !emp.active) {
      return sendError(res, 404, 'Employee not found or inactive. Check your Employee ID / Badge code.');
    }

    const settings = getPublicSettings();

    // Optional Kiosk PIN enforcement
    if (settings.require_pin_kiosk && source !== 'badge') {
      if (!verifyPin(pin, emp.pin_salt, emp.pin_hash)) {
        return sendError(res, 401, 'Invalid employee PIN. Please try again.');
      }
    } else if (pin && !verifyPin(pin, emp.pin_salt, emp.pin_hash)) {
      return sendError(res, 401, 'Invalid employee PIN.');
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const ip = getClientIp(req);

    // Duplicate Punch Guard
    const debounceSec = Math.max(0, Number(settings.duplicate_guard_seconds) || 0);
    if (debounceSec > 0 && requestedAction !== 'break_start' && requestedAction !== 'break_end') {
      const lastPunch = db.prepare(`
        SELECT * FROM punch_events WHERE employee_id = ? ORDER BY timestamp DESC LIMIT 1
      `).get(emp.id);
      if (lastPunch) {
        const diffSec = Math.floor((now.getTime() - new Date(lastPunch.timestamp).getTime()) / 1000);
        if (diffSec >= 0 && diffSec < debounceSec && (lastPunch.event_type === 'CLOCK_IN' || lastPunch.event_type === 'CLOCK_OUT')) {
          logAutomation({
            rule_name: 'DUPLICATE_GUARD',
            severity: 'warning',
            message: `Blocked duplicate ${requestedAction} punch for ${emp.name} (${emp.code}) — only ${diffSec}s since last punch (guard: ${debounceSec}s).`,
            employee_id: emp.id,
          });
          return sendError(
            res,
            429,
            `Duplicate punch protection: please wait ${debounceSec - diffSec}s before punching again.`,
            { retry_after_seconds: debounceSec - diffSec }
          );
        }
      }
    }

    const openEntry = db.prepare(`
      SELECT * FROM time_entries
      WHERE employee_id = ? AND status IN ('open', 'on_break')
      ORDER BY clock_in DESC LIMIT 1
    `).get(emp.id);

    // Resolve action if 'auto'
    let action = requestedAction;
    if (action === 'auto') {
      if (!openEntry) action = 'clock_in';
      else if (openEntry.status === 'on_break') action = 'break_end';
      else action = 'clock_out';
    }

    let resultEntry = null;
    let eventType = '';
    let message = '';

    if (action === 'clock_in') {
      if (openEntry) {
        return sendError(res, 409, `${emp.name} is already clocked in since ${new Date(openEntry.clock_in).toLocaleTimeString()}.`);
      }

      const workDate = localDateKey(now);
      const startMins = parseTimeToMinutes(emp.shift_start);
      const grace = emp.grace_minutes !== null && emp.grace_minutes !== undefined
        ? Number(emp.grace_minutes)
        : Number(settings.grace_period_minutes || 10);

      let lateMinutes = 0;
      let flags = [];
      if (startMins !== null) {
        const nowMins = now.getHours() * 60 + now.getMinutes();
        const diff = nowMins - startMins;
        if (diff > grace) {
          lateMinutes = diff;
          flags.push('LATE');
        }
      }

      const ins = db.prepare(`
        INSERT INTO time_entries (employee_id, work_date, clock_in, clock_out, break_start, break_seconds, total_minutes, overtime_minutes, late_minutes, source, status, notes, flags, created_at, updated_at)
        VALUES (?, ?, ?, NULL, NULL, 0, NULL, 0, ?, ?, 'open', ?, ?, ?, ?)
      `).run(emp.id, workDate, nowIso, lateMinutes, source, note, JSON.stringify(flags), nowIso, nowIso);

      const entryId = Number(ins.lastInsertRowid);
      eventType = 'CLOCK_IN';
      db.prepare(`
        INSERT INTO punch_events (employee_id, entry_id, event_type, timestamp, source, ip_address, note)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(emp.id, entryId, eventType, nowIso, source, ip, note || (lateMinutes > 0 ? `Auto-flagged ${lateMinutes}m late` : 'On time'));

      if (lateMinutes > 0) {
        logAutomation({
          rule_name: 'LATE_DETECTOR',
          severity: 'warning',
          message: `Flagged ${emp.name} (${emp.code}) as ${lateMinutes} min late (shift ${emp.shift_start}, grace ${grace}m).`,
          employee_id: emp.id,
          entry_id: entryId,
        });
      }

      resultEntry = db.prepare(`SELECT te.*, e.code AS emp_code, e.name AS emp_name, e.department FROM time_entries te JOIN employees e ON e.id = te.employee_id WHERE te.id = ?`).get(entryId);
      message = lateMinutes > 0
        ? `Clocked in (${lateMinutes} min late flagged automatically)`
        : `Clocked in on time`;
    } else if (action === 'break_start') {
      if (!openEntry) return sendError(res, 409, `${emp.name} is not currently clocked in.`);
      if (openEntry.status === 'on_break') return sendError(res, 409, `${emp.name} is already on break.`);

      db.prepare(`UPDATE time_entries SET status = 'on_break', break_start = ?, updated_at = ? WHERE id = ?`)
        .run(nowIso, nowIso, openEntry.id);
      eventType = 'BREAK_START';
      db.prepare(`
        INSERT INTO punch_events (employee_id, entry_id, event_type, timestamp, source, ip_address, note)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(emp.id, openEntry.id, eventType, nowIso, source, ip, note || 'Break started');

      resultEntry = db.prepare(`SELECT te.*, e.code AS emp_code, e.name AS emp_name, e.department FROM time_entries te JOIN employees e ON e.id = te.employee_id WHERE te.id = ?`).get(openEntry.id);
      message = 'Break started';
    } else if (action === 'break_end') {
      if (!openEntry || openEntry.status !== 'on_break' || !openEntry.break_start) {
        return sendError(res, 409, `${emp.name} is not currently on break.`);
      }
      const addedBreakSec = Math.max(0, Math.round((now.getTime() - new Date(openEntry.break_start).getTime()) / 1000));
      const totalBreakSec = (openEntry.break_seconds || 0) + addedBreakSec;

      db.prepare(`UPDATE time_entries SET status = 'open', break_start = NULL, break_seconds = ?, updated_at = ? WHERE id = ?`)
        .run(totalBreakSec, nowIso, openEntry.id);
      eventType = 'BREAK_END';
      db.prepare(`
        INSERT INTO punch_events (employee_id, entry_id, event_type, timestamp, source, ip_address, note)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(emp.id, openEntry.id, eventType, nowIso, source, ip, note || `Break ended (+${Math.round(addedBreakSec / 60)}m)`);

      resultEntry = db.prepare(`SELECT te.*, e.code AS emp_code, e.name AS emp_name, e.department FROM time_entries te JOIN employees e ON e.id = te.employee_id WHERE te.id = ?`).get(openEntry.id);
      message = `Break ended (${Math.round(addedBreakSec / 60)} min break recorded)`;
    } else if (action === 'clock_out') {
      if (!openEntry) return sendError(res, 409, `${emp.name} is not currently clocked in.`);

      let totalBreakSec = openEntry.break_seconds || 0;
      if (openEntry.status === 'on_break' && openEntry.break_start) {
        totalBreakSec += Math.max(0, Math.round((now.getTime() - new Date(openEntry.break_start).getTime()) / 1000));
      }

      const { totalMinutes, overtimeMinutes } = computeEntryMetrics({
        clockInIso: openEntry.clock_in,
        clockOutIso: nowIso,
        breakSeconds: totalBreakSec,
        deductBreaks: settings.unpaid_break_deduct_enabled,
        overtimeThresholdHours: settings.overtime_threshold_hours,
      });

      let flags = openEntry.flags;
      if (overtimeMinutes > 0) flags = addFlag(flags, 'OVERTIME');
      const mergedNote = note
        ? (openEntry.notes ? `${openEntry.notes} | ${note}` : note)
        : openEntry.notes;

      db.prepare(`
        UPDATE time_entries
        SET clock_out = ?, break_start = NULL, break_seconds = ?, total_minutes = ?,
            overtime_minutes = ?, status = 'closed', flags = ?, notes = ?, updated_at = ?
        WHERE id = ?
      `).run(nowIso, totalBreakSec, totalMinutes, overtimeMinutes, flags, mergedNote, nowIso, openEntry.id);

      eventType = 'CLOCK_OUT';
      db.prepare(`
        INSERT INTO punch_events (employee_id, entry_id, event_type, timestamp, source, ip_address, note)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(emp.id, openEntry.id, eventType, nowIso, source, ip, note || `Total ${(totalMinutes / 60).toFixed(2)}h`);

      if (overtimeMinutes > 0) {
        logAutomation({
          rule_name: 'OVERTIME_DETECTOR',
          severity: 'info',
          message: `Recorded ${overtimeMinutes} min overtime for ${emp.name} (${emp.code}) — net shift ${(totalMinutes / 60).toFixed(2)}h.`,
          employee_id: emp.id,
          entry_id: openEntry.id,
        });
      }

      resultEntry = db.prepare(`SELECT te.*, e.code AS emp_code, e.name AS emp_name, e.department FROM time_entries te JOIN employees e ON e.id = te.employee_id WHERE te.id = ?`).get(openEntry.id);
      message = overtimeMinutes > 0
        ? `Clocked out (${(totalMinutes / 60).toFixed(2)}h total, ${overtimeMinutes}m overtime)`
        : `Clocked out (${(totalMinutes / 60).toFixed(2)}h total)`;
    } else {
      return sendError(res, 400, `Unsupported punch action: ${action}`);
    }

    const formatted = formatEntry(resultEntry);
    // Fire webhook asynchronously without blocking response
    dispatchWebhook(eventType, {
      employee: { id: emp.id, code: emp.code, name: emp.name, department: emp.department },
      entry: formatted,
      timestamp: nowIso,
      source,
    }).catch(() => {});

    return sendJson(res, 200, {
      ok: true,
      event_type: eventType,
      timestamp: nowIso,
      message,
      employee: formatEmployee(emp, true),
      entry: formatted,
    });
  }

  // Timesheets list with filters
  if (method === 'GET' && pathname === '/api/timesheets') {
    const from = searchParams.get('from') || '';
    const to = searchParams.get('to') || '';
    const empId = searchParams.get('employee_id') || '';
    const department = searchParams.get('department') || '';
    const status = searchParams.get('status') || '';
    const q = (searchParams.get('q') || '').trim().toLowerCase();

    const where = [];
    const params = [];

    if (/^\d{4}-\d{2}-\d{2}$/.test(from)) {
      where.push('te.work_date >= ?');
      params.push(from);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      where.push('te.work_date <= ?');
      params.push(to);
    }
    if (/^\d+$/.test(empId)) {
      where.push('te.employee_id = ?');
      params.push(Number(empId));
    }
    if (department) {
      where.push('e.department = ?');
      params.push(department);
    }
    if (status) {
      where.push('te.status = ?');
      params.push(status);
    }
    if (q) {
      where.push('(LOWER(e.name) LIKE ? OR LOWER(e.code) LIKE ? OR LOWER(te.notes) LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like);
    }

    const sql = `
      SELECT te.*, e.code AS emp_code, e.name AS emp_name, e.department, e.hourly_rate
      FROM time_entries te
      JOIN employees e ON e.id = te.employee_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY te.work_date DESC, te.clock_in DESC
      LIMIT 500
    `;
    const rows = db.prepare(sql).all(...params).map(formatEntry);

    let totalMinutes = 0;
    let totalOvertime = 0;
    let totalPay = 0;
    let lateCount = 0;
    for (const r of rows) {
      const m = r.total_minutes ?? 0;
      const ot = r.overtime_minutes || 0;
      const reg = Math.max(0, m - ot);
      totalMinutes += m;
      totalOvertime += ot;
      totalPay += (reg / 60) * r.hourly_rate + (ot / 60) * r.hourly_rate * 1.5;
      if ((r.late_minutes || 0) > 0) lateCount++;
    }

    return sendJson(res, 200, {
      entries: rows,
      summary: {
        count: rows.length,
        total_hours: Number((totalMinutes / 60).toFixed(2)),
        overtime_hours: Number((totalOvertime / 60).toFixed(2)),
        estimated_payroll: Number(totalPay.toFixed(2)),
        late_count: lateCount,
      },
    });
  }

  // Export Timesheets CSV
  if (method === 'GET' && pathname === '/api/timesheets/export.csv') {
    const from = searchParams.get('from') || '';
    const to = searchParams.get('to') || '';
    const empId = searchParams.get('employee_id') || '';
    const department = searchParams.get('department') || '';
    const status = searchParams.get('status') || '';

    const where = [];
    const params = [];
    if (/^\d{4}-\d{2}-\d{2}$/.test(from)) { where.push('te.work_date >= ?'); params.push(from); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(to)) { where.push('te.work_date <= ?'); params.push(to); }
    if (/^\d+$/.test(empId)) { where.push('te.employee_id = ?'); params.push(Number(empId)); }
    if (department) { where.push('e.department = ?'); params.push(department); }
    if (status) { where.push('te.status = ?'); params.push(status); }

    const rows = db.prepare(`
      SELECT te.*, e.code AS emp_code, e.name AS emp_name, e.department, e.hourly_rate
      FROM time_entries te
      JOIN employees e ON e.id = te.employee_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY te.work_date DESC, te.clock_in DESC
    `).all(...params);

    const headers = ['ID', 'Date', 'Code', 'Employee', 'Department', 'Clock In', 'Clock Out', 'Break (min)', 'Net Hours', 'Overtime (min)', 'Late (min)', 'Est. Pay ($)', 'Source', 'Status', 'Flags', 'Notes'];
    const lines = [headers.map(csvEscape).join(',')];
    for (const r of rows) {
      const mins = r.total_minutes ?? 0;
      const ot = r.overtime_minutes || 0;
      const reg = Math.max(0, mins - ot);
      const estPay = ((reg / 60) * r.hourly_rate + (ot / 60) * r.hourly_rate * 1.5).toFixed(2);
      lines.push([
        r.id, r.work_date, r.emp_code, r.emp_name, r.department,
        r.clock_in, r.clock_out || '', Math.round((r.break_seconds || 0) / 60),
        (mins / 60).toFixed(2), ot, r.late_minutes || 0, estPay,
        r.source, r.status, parseFlags(r.flags).join('|'), r.notes || '',
      ].map(csvEscape).join(','));
    }

    const csv = lines.join('\r\n') + '\r\n';
    const fname = `shiftpulse-timesheets-${localDateKey()}.csv`;
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${fname}"`,
      'Content-Length': Buffer.byteLength(csv),
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(csv);
    return;
  }

  // Manual Entry Create (admin)
  if (method === 'POST' && pathname === '/api/timesheets') {
    if (!requireAdmin(req, res)) return;
    const body = await readJsonBody(req);
    const emp = findEmployeeByCodeOrId(body.employee_id || body.employee_code);
    if (!emp) return sendError(res, 404, 'Employee not found');

    const clockIn = new Date(body.clock_in);
    const clockOut = body.clock_out ? new Date(body.clock_out) : null;
    if (Number.isNaN(clockIn.getTime())) return sendError(res, 400, 'Invalid clock_in timestamp');
    if (clockOut && Number.isNaN(clockOut.getTime())) return sendError(res, 400, 'Invalid clock_out timestamp');
    if (clockOut && clockOut <= clockIn) return sendError(res, 400, 'Clock out must be after clock in');

    const breakMinutes = Math.max(0, Number(body.break_minutes || 0));
    const breakSeconds = Math.round(breakMinutes * 60);
    const note = String(body.notes || 'Manual entry').trim().slice(0, 280);
    const workDate = localDateKey(clockIn);
    const settings = getPublicSettings();
    const nowIso = new Date().toISOString();

    let totalMinutes = null;
    let overtimeMinutes = 0;
    let status = 'open';
    const flags = ['MANUAL'];
    if (clockOut) {
      const m = computeEntryMetrics({
        clockInIso: clockIn.toISOString(),
        clockOutIso: clockOut.toISOString(),
        breakSeconds,
        deductBreaks: settings.unpaid_break_deduct_enabled,
        overtimeThresholdHours: settings.overtime_threshold_hours,
      });
      totalMinutes = m.totalMinutes;
      overtimeMinutes = m.overtimeMinutes;
      status = 'closed';
      if (overtimeMinutes > 0) flags.push('OVERTIME');
    }

    const ins = db.prepare(`
      INSERT INTO time_entries (employee_id, work_date, clock_in, clock_out, break_start, break_seconds, total_minutes, overtime_minutes, late_minutes, source, status, notes, flags, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 0, 'manual', ?, ?, ?, ?, ?)
    `).run(emp.id, workDate, clockIn.toISOString(), clockOut ? clockOut.toISOString() : null, breakSeconds, totalMinutes, overtimeMinutes, status, note, JSON.stringify(flags), nowIso, nowIso);

    const entryId = Number(ins.lastInsertRowid);
    db.prepare(`
      INSERT INTO punch_events (employee_id, entry_id, event_type, timestamp, source, ip_address, note)
      VALUES (?, ?, 'MANUAL_EDIT', ?, 'manual', ?, ?)
    `).run(emp.id, entryId, nowIso, getClientIp(req), `Created manual entry: ${note}`);

    logAutomation({
      rule_name: 'MANUAL_OVERRIDE',
      severity: 'info',
      message: `Admin created manual timesheet entry for ${emp.name} (${emp.code}) on ${workDate}.`,
      employee_id: emp.id,
      entry_id: entryId,
    });

    const row = db.prepare(`SELECT te.*, e.code AS emp_code, e.name AS emp_name, e.department, e.hourly_rate FROM time_entries te JOIN employees e ON e.id = te.employee_id WHERE te.id = ?`).get(entryId);
    return sendJson(res, 201, { entry: formatEntry(row) });
  }

  // Manual Entry Update / Correction (admin)
  const entryIdMatch = /^\/api\/timesheets\/(\d+)$/.exec(pathname);
  if (method === 'PUT' && entryIdMatch) {
    if (!requireAdmin(req, res)) return;
    const entryId = Number(entryIdMatch[1]);
    const existing = db.prepare(`SELECT * FROM time_entries WHERE id = ?`).get(entryId);
    if (!existing) return sendError(res, 404, 'Timesheet entry not found');

    const body = await readJsonBody(req);
    const clockIn = body.clock_in ? new Date(body.clock_in) : new Date(existing.clock_in);
    const clockOut = body.clock_out ? new Date(body.clock_out) : null;
    if (Number.isNaN(clockIn.getTime())) return sendError(res, 400, 'Invalid clock_in timestamp');
    if (clockOut && Number.isNaN(clockOut.getTime())) return sendError(res, 400, 'Invalid clock_out timestamp');
    if (clockOut && clockOut <= clockIn) return sendError(res, 400, 'Clock out must be after clock in');

    const reason = String(body.reason || body.notes || '').trim();
    if (!reason) return sendError(res, 400, 'Please provide a reason note for the audit trail');

    const breakMinutes = body.break_minutes !== undefined
      ? Math.max(0, Number(body.break_minutes))
      : Math.round((existing.break_seconds || 0) / 60);
    const breakSeconds = Math.round(breakMinutes * 60);
    const lateMinutes = body.late_minutes !== undefined ? Math.max(0, Number(body.late_minutes)) : existing.late_minutes;
    const workDate = localDateKey(clockIn);
    const settings = getPublicSettings();
    const nowIso = new Date().toISOString();

    let totalMinutes = null;
    let overtimeMinutes = 0;
    let status = 'open';
    let flags = addFlag(existing.flags, 'EDITED');

    if (clockOut) {
      const m = computeEntryMetrics({
        clockInIso: clockIn.toISOString(),
        clockOutIso: clockOut.toISOString(),
        breakSeconds,
        deductBreaks: settings.unpaid_break_deduct_enabled,
        overtimeThresholdHours: settings.overtime_threshold_hours,
      });
      totalMinutes = m.totalMinutes;
      overtimeMinutes = m.overtimeMinutes;
      status = 'closed';
      if (overtimeMinutes > 0) flags = addFlag(flags, 'OVERTIME');
    }

    db.prepare(`
      UPDATE time_entries
      SET work_date = ?, clock_in = ?, clock_out = ?, break_start = NULL, break_seconds = ?,
          total_minutes = ?, overtime_minutes = ?, late_minutes = ?, status = ?, flags = ?,
          notes = ?, updated_at = ?
      WHERE id = ?
    `).run(workDate, clockIn.toISOString(), clockOut ? clockOut.toISOString() : null, breakSeconds, totalMinutes, overtimeMinutes, lateMinutes, status, flags, reason.slice(0, 280), nowIso, entryId);

    db.prepare(`
      INSERT INTO punch_events (employee_id, entry_id, event_type, timestamp, source, ip_address, note)
      VALUES (?, ?, 'MANUAL_EDIT', ?, 'manual', ?, ?)
    `).run(existing.employee_id, entryId, nowIso, getClientIp(req), `Edited entry #${entryId}: ${reason}`);

    logAutomation({
      rule_name: 'MANUAL_OVERRIDE',
      severity: 'info',
      message: `Admin edited entry #${entryId} (${reason}).`,
      employee_id: existing.employee_id,
      entry_id: entryId,
    });

    const updated = db.prepare(`SELECT te.*, e.code AS emp_code, e.name AS emp_name, e.department, e.hourly_rate FROM time_entries te JOIN employees e ON e.id = te.employee_id WHERE te.id = ?`).get(entryId);
    return sendJson(res, 200, { entry: formatEntry(updated) });
  }

  // Delete entry (admin)
  if (method === 'DELETE' && entryIdMatch) {
    if (!requireAdmin(req, res)) return;
    const entryId = Number(entryIdMatch[1]);
    const existing = db.prepare(`SELECT * FROM time_entries WHERE id = ?`).get(entryId);
    if (!existing) return sendError(res, 404, 'Entry not found');
    db.prepare(`DELETE FROM time_entries WHERE id = ?`).run(entryId);
    logAutomation({
      rule_name: 'MANUAL_OVERRIDE',
      severity: 'warning',
      message: `Admin deleted timesheet entry #${entryId} (${existing.work_date}).`,
      employee_id: existing.employee_id,
    });
    return sendJson(res, 200, { ok: true });
  }

  // Audit punch events
  if (method === 'GET' && pathname === '/api/audit') {
    const limit = Math.min(200, Math.max(10, Number(searchParams.get('limit') || 80)));
    const events = db.prepare(`
      SELECT pe.*, e.code AS emp_code, e.name AS emp_name, e.department
      FROM punch_events pe
      JOIN employees e ON e.id = pe.employee_id
      ORDER BY pe.timestamp DESC
      LIMIT ?
    `).all(limit);
    return sendJson(res, 200, { events });
  }

  // Settings & Automation Rules
  if (method === 'GET' && pathname === '/api/settings') {
    return sendJson(res, 200, {
      settings: getPublicSettings(),
      reports: listReports(),
    });
  }

  if (method === 'PUT' && pathname === '/api/settings') {
    if (!requireAdmin(req, res)) return;
    const body = await readJsonBody(req);

    if (body.company_name !== undefined) {
      setSetting('company_name', String(body.company_name).trim().slice(0, 80) || 'ShiftPulse Operations');
    }
    if (body.auto_clock_out_enabled !== undefined) {
      setSetting('auto_clock_out_enabled', body.auto_clock_out_enabled ? 'true' : 'false');
    }
    if (body.auto_clock_out_hours !== undefined) {
      const v = Math.max(1, Math.min(24, Number(body.auto_clock_out_hours) || 12));
      setSetting('auto_clock_out_hours', v);
    }
    if (body.duplicate_guard_seconds !== undefined) {
      const v = Math.max(0, Math.min(600, Number(body.duplicate_guard_seconds) || 0));
      setSetting('duplicate_guard_seconds', v);
    }
    if (body.grace_period_minutes !== undefined) {
      const v = Math.max(0, Math.min(120, Number(body.grace_period_minutes) || 0));
      setSetting('grace_period_minutes', v);
    }
    if (body.overtime_threshold_hours !== undefined) {
      const v = Math.max(1, Math.min(16, Number(body.overtime_threshold_hours) || 8));
      setSetting('overtime_threshold_hours', v);
    }
    if (body.unpaid_break_deduct_enabled !== undefined) {
      setSetting('unpaid_break_deduct_enabled', body.unpaid_break_deduct_enabled ? 'true' : 'false');
    }
    if (body.absence_alerts_enabled !== undefined) {
      setSetting('absence_alerts_enabled', body.absence_alerts_enabled ? 'true' : 'false');
    }
    if (body.absence_alert_buffer_minutes !== undefined) {
      const v = Math.max(5, Math.min(240, Number(body.absence_alert_buffer_minutes) || 30));
      setSetting('absence_alert_buffer_minutes', v);
    }
    if (body.daily_report_enabled !== undefined) {
      setSetting('daily_report_enabled', body.daily_report_enabled ? 'true' : 'false');
    }
    if (body.daily_report_time !== undefined && parseTimeToMinutes(body.daily_report_time) !== null) {
      setSetting('daily_report_time', body.daily_report_time);
    }
    if (body.webhook_url !== undefined) {
      const u = String(body.webhook_url).trim();
      if (u) {
        try {
          const parsed = new URL(u);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return sendError(res, 400, 'Webhook URL must start with http:// or https://');
          }
          setSetting('webhook_url', parsed.toString());
        } catch {
          return sendError(res, 400, 'Invalid Webhook URL');
        }
      } else {
        setSetting('webhook_url', '');
      }
    }
    if (body.require_pin_kiosk !== undefined) {
      setSetting('require_pin_kiosk', body.require_pin_kiosk ? 'true' : 'false');
    }
    if (body.require_admin_pin !== undefined) {
      setSetting('require_admin_pin', body.require_admin_pin ? 'true' : 'false');
    }
    if (body.new_admin_pin) {
      const p = String(body.new_admin_pin).trim();
      if (!/^\d{4,8}$/.test(p)) return sendError(res, 400, 'New Admin PIN must be 4-8 digits');
      const { salt, hash } = hashPin(p);
      setSetting('admin_pin_salt', salt);
      setSetting('admin_pin_hash', hash);
    }

    logAutomation({
      rule_name: 'SETTINGS_UPDATED',
      severity: 'info',
      message: 'Updated automation engine rules and workspace settings.',
    });

    return sendJson(res, 200, { settings: getPublicSettings() });
  }

  // Automation Logs
  if (method === 'GET' && pathname === '/api/automation/logs') {
    const logs = db.prepare(`
      SELECT al.*, e.code AS emp_code, e.name AS emp_name
      FROM automation_logs al
      LEFT JOIN employees e ON e.id = al.employee_id
      ORDER BY al.created_at DESC
      LIMIT 100
    `).all().map((r) => {
      let meta = {};
      try { meta = JSON.parse(r.meta || '{}'); } catch {}
      return { ...r, meta };
    });
    return sendJson(res, 200, { logs, reports: listReports() });
  }

  // Trigger manual automation sweep
  if (method === 'POST' && pathname === '/api/automation/run') {
    const summary = runAutomationSweep({ manual: true });
    return sendJson(res, 200, { ok: true, summary });
  }

  // Generate report now
  if (method === 'POST' && pathname === '/api/automation/report') {
    const body = await readJsonBody(req);
    const dateKey = /^\d{4}-\d{2}-\d{2}$/.test(body.date || '') ? body.date : localDateKey();
    const report = generateDailyCsvReport(dateKey);
    logAutomation({
      rule_name: 'DAILY_REPORT',
      severity: 'info',
      message: `Manually generated daily snapshot ${report.filename} (${report.entries} entries, ${report.total_hours}h).`,
      meta: report,
    });
    return sendJson(res, 200, { ok: true, report, reports: listReports() });
  }

  // Download generated snapshot report
  const reportDownloadMatch = /^\/api\/automation\/reports\/(attendance-\d{4}-\d{2}-\d{2}\.csv)$/.exec(pathname);
  if (method === 'GET' && reportDownloadMatch) {
    const filename = reportDownloadMatch[1];
    const full = path.resolve(REPORTS_DIR, filename);
    if (!full.startsWith(REPORTS_DIR + path.sep) || !fs.existsSync(full)) {
      return sendError(res, 404, 'Report file not found');
    }
    const content = fs.readFileSync(full);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': content.length,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(content);
    return;
  }

  // Test webhook
  if (method === 'POST' && pathname === '/api/automation/test-webhook') {
    if (!requireAdmin(req, res)) return;
    const result = await dispatchWebhook('TEST_PING', {
      message: 'ShiftPulse automation webhook verification event',
      time: new Date().toISOString(),
    });
    return sendJson(res, 200, result);
  }

  return sendError(res, 404, `API endpoint not found: ${method} ${pathname}`);
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (urlObj.pathname.startsWith('/api/')) {
      await handleApi(req, res, urlObj);
    } else {
      handleStatic(req, res, urlObj.pathname);
    }
  } catch (err) {
    console.error('[server error]', err);
    if (!res.headersSent) {
      sendError(res, 500, err.message || 'Internal server error');
    }
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    startScheduler(30000);
    console.log(`ShiftPulse running at http://${HOST}:${PORT}`);
  });
}

module.exports = { server };
