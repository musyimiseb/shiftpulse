const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, 'data');
const REPORTS_DIR = path.join(DATA_DIR, 'reports');
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'shiftpulse.db');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(REPORTS_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

function hashPin(pin, existingSalt = null) {
  const salt = existingSalt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pin), salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPin(pin, salt, expectedHash) {
  if (!pin || !salt || !expectedHash) return false;
  const candidate = crypto.scryptSync(String(pin), salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function localDateKey(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function parseTimeToMinutes(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return null;
  return hh * 60 + mm;
}

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      email TEXT DEFAULT '',
      department TEXT NOT NULL DEFAULT 'Operations',
      role TEXT NOT NULL DEFAULT 'Staff',
      shift_start TEXT NOT NULL DEFAULT '09:00',
      shift_end TEXT NOT NULL DEFAULT '17:00',
      grace_minutes INTEGER DEFAULT NULL,
      hourly_rate REAL NOT NULL DEFAULT 25.0,
      pin_hash TEXT NOT NULL,
      pin_salt TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS time_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      work_date TEXT NOT NULL,
      clock_in TEXT NOT NULL,
      clock_out TEXT DEFAULT NULL,
      break_start TEXT DEFAULT NULL,
      break_seconds INTEGER NOT NULL DEFAULT 0,
      total_minutes INTEGER DEFAULT NULL,
      overtime_minutes INTEGER NOT NULL DEFAULT 0,
      late_minutes INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'kiosk',
      status TEXT NOT NULL DEFAULT 'open',
      notes TEXT DEFAULT '',
      flags TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_time_entries_emp_date ON time_entries(employee_id, work_date);
    CREATE INDEX IF NOT EXISTS idx_time_entries_status ON time_entries(status);
    CREATE INDEX IF NOT EXISTS idx_time_entries_work_date ON time_entries(work_date);

    CREATE TABLE IF NOT EXISTS punch_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL,
      entry_id INTEGER DEFAULT NULL,
      event_type TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'kiosk',
      ip_address TEXT DEFAULT '',
      note TEXT DEFAULT '',
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE,
      FOREIGN KEY (entry_id) REFERENCES time_entries(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_punch_events_ts ON punch_events(timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_punch_events_emp ON punch_events(employee_id, timestamp DESC);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS automation_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rule_name TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'info',
      message TEXT NOT NULL,
      employee_id INTEGER DEFAULT NULL,
      entry_id INTEGER DEFAULT NULL,
      meta TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE SET NULL,
      FOREIGN KEY (entry_id) REFERENCES time_entries(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_auto_logs_created ON automation_logs(created_at DESC);
  `);
}

const DEFAULT_SETTINGS = {
  company_name: 'ShiftPulse Operations',
  auto_clock_out_enabled: 'true',
  auto_clock_out_hours: '12',
  duplicate_guard_seconds: '60',
  grace_period_minutes: '10',
  overtime_threshold_hours: '8',
  unpaid_break_deduct_enabled: 'true',
  absence_alerts_enabled: 'true',
  absence_alert_buffer_minutes: '30',
  daily_report_enabled: 'true',
  daily_report_time: '18:30',
  last_daily_report_date: '',
  webhook_url: '',
  require_pin_kiosk: 'false',
  require_admin_pin: 'true',
};

function ensureDefaultSettings() {
  const now = new Date().toISOString();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)
  `);
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    insert.run(k, v, now);
  }
  const hasAdminPin = db.prepare(`SELECT value FROM settings WHERE key = 'admin_pin_hash'`).get();
  if (!hasAdminPin) {
    const { salt, hash } = hashPin(process.env.ADMIN_PIN || '1234');
    insert.run('admin_pin_hash', hash, now);
    insert.run('admin_pin_salt', salt, now);
  }
}

function getSetting(key, fallback = '') {
  const row = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO settings (key, value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, String(value), now);
}

function getPublicSettings() {
  const rows = db.prepare(`SELECT key, value FROM settings`).all();
  const map = {};
  for (const r of rows) {
    if (r.key === 'admin_pin_hash' || r.key === 'admin_pin_salt') continue;
    map[r.key] = r.value;
  }
  return {
    company_name: map.company_name || 'ShiftPulse Operations',
    auto_clock_out_enabled: map.auto_clock_out_enabled === 'true',
    auto_clock_out_hours: Number(map.auto_clock_out_hours || 12),
    duplicate_guard_seconds: Number(map.duplicate_guard_seconds || 60),
    grace_period_minutes: Number(map.grace_period_minutes || 10),
    overtime_threshold_hours: Number(map.overtime_threshold_hours || 8),
    unpaid_break_deduct_enabled: map.unpaid_break_deduct_enabled === 'true',
    absence_alerts_enabled: map.absence_alerts_enabled === 'true',
    absence_alert_buffer_minutes: Number(map.absence_alert_buffer_minutes || 30),
    daily_report_enabled: map.daily_report_enabled === 'true',
    daily_report_time: map.daily_report_time || '18:30',
    last_daily_report_date: map.last_daily_report_date || '',
    webhook_url: map.webhook_url || '',
    require_pin_kiosk: map.require_pin_kiosk === 'true',
    require_admin_pin: map.require_admin_pin === 'true',
  };
}

function logAutomation({ rule_name, severity = 'info', message, employee_id = null, entry_id = null, meta = {} }) {
  db.prepare(`
    INSERT INTO automation_logs (rule_name, severity, message, employee_id, entry_id, meta, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(rule_name, severity, message, employee_id, entry_id, JSON.stringify(meta), new Date().toISOString());
}

function seedIfEmpty() {
  const count = db.prepare(`SELECT COUNT(*) AS c FROM employees`).get().c;
  if (count > 0) return;

  const now = new Date();
  const nowIso = now.toISOString();

  const demoEmployees = [
    { code: 'EMP-101', name: 'Amina Patel', email: 'amina.patel@shiftpulse.local', department: 'Engineering', role: 'Lead Developer', shift_start: '09:00', shift_end: '17:00', hourly_rate: 58, pin: '1001' },
    { code: 'EMP-102', name: 'Marcus Chen', email: 'marcus.chen@shiftpulse.local', department: 'Operations', role: 'Shift Supervisor', shift_start: '08:00', shift_end: '16:00', hourly_rate: 42, pin: '1002' },
    { code: 'EMP-103', name: 'Sofia Rodriguez', email: 'sofia.r@shiftpulse.local', department: 'Support', role: 'Customer Success', shift_start: '09:00', shift_end: '17:00', hourly_rate: 31, pin: '1003' },
    { code: 'EMP-104', name: 'David Kim', email: 'david.kim@shiftpulse.local', department: 'Logistics', role: 'Inventory Specialist', shift_start: '07:30', shift_end: '15:30', hourly_rate: 28, pin: '1004' },
    { code: 'EMP-105', name: 'Nadia Al-Mansoor', email: 'nadia.m@shiftpulse.local', department: 'Design', role: 'Product Designer', shift_start: '09:30', shift_end: '17:30', hourly_rate: 48, pin: '1005' },
    { code: 'EMP-106', name: 'Liam O’Connor', email: 'liam.o@shiftpulse.local', department: 'Operations', role: 'Field Technician', shift_start: '08:30', shift_end: '16:30', hourly_rate: 35, pin: '1006' },
  ];

  const insertEmp = db.prepare(`
    INSERT INTO employees (code, name, email, department, role, shift_start, shift_end, grace_minutes, hourly_rate, pin_hash, pin_salt, active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?, ?)
  `);

  const empIds = [];
  for (const e of demoEmployees) {
    const { salt, hash } = hashPin(e.pin);
    const res = insertEmp.run(e.code, e.name, e.email, e.department, e.role, e.shift_start, e.shift_end, e.hourly_rate, hash, salt, nowIso, nowIso);
    empIds.push({ id: Number(res.lastInsertRowid), ...e });
  }

  const insertEntry = db.prepare(`
    INSERT INTO time_entries (employee_id, work_date, clock_in, clock_out, break_start, break_seconds, total_minutes, overtime_minutes, late_minutes, source, status, notes, flags, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertEvent = db.prepare(`
    INSERT INTO punch_events (employee_id, entry_id, event_type, timestamp, source, ip_address, note)
    VALUES (?, ?, ?, ?, ?, '127.0.0.1', ?)
  `);

  // Build past 5 days of realistic closed entries
  for (let daysAgo = 5; daysAgo >= 1; daysAgo--) {
    const day = new Date(now);
    day.setDate(day.getDate() - daysAgo);
    const workDate = localDateKey(day);

    for (let i = 0; i < empIds.length; i++) {
      const emp = empIds[i];
      // Skip one employee on one past day for realism
      if (daysAgo === 3 && i === 4) continue;

      const startMins = parseTimeToMinutes(emp.shift_start) || 540;
      const endMins = parseTimeToMinutes(emp.shift_end) || 1020;

      const lateOffset = (daysAgo === 2 && i === 2) ? 24 : (i === 1 ? -4 : (daysAgo % 2 === 0 ? 3 : -2));
      const overtimeOffset = (daysAgo === 1 && i === 0) ? 75 : (daysAgo === 4 && i === 1 ? 50 : 6);

      const inDate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor((startMins + lateOffset) / 60), (startMins + lateOffset + 60) % 60, 12);
      // Re-compute properly without negative modulo issues
      const clockIn = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, startMins + lateOffset, 15 + i * 7);
      const clockOut = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, endMins + overtimeOffset, 30 + i * 5);

      const breakSec = 1800; // 30 min lunch
      const rawMins = Math.round((clockOut.getTime() - clockIn.getTime()) / 60000);
      const netMins = Math.max(0, rawMins - Math.round(breakSec / 60));
      const lateMins = lateOffset > 10 ? lateOffset : 0;
      const otMins = netMins > 480 ? netMins - 480 : 0;
      const flags = [];
      if (lateMins > 0) flags.push('LATE');
      if (otMins > 0) flags.push('OVERTIME');

      const res = insertEntry.run(
        emp.id,
        workDate,
        clockIn.toISOString(),
        clockOut.toISOString(),
        null,
        breakSec,
        netMins,
        otMins,
        lateMins,
        i % 2 === 0 ? 'kiosk' : 'badge',
        'closed',
        lateMins > 0 ? 'Transit delay' : '',
        JSON.stringify(flags),
        clockIn.toISOString(),
        clockOut.toISOString()
      );
      const entryId = Number(res.lastInsertRowid);
      insertEvent.run(emp.id, entryId, 'CLOCK_IN', clockIn.toISOString(), i % 2 === 0 ? 'kiosk' : 'badge', 'Seeded shift start');
      insertEvent.run(emp.id, entryId, 'CLOCK_OUT', clockOut.toISOString(), i % 2 === 0 ? 'kiosk' : 'badge', 'Seeded shift end');
    }
  }

  // Seed realistic today activity based on current clock time
  const todayKey = localDateKey(now);
  const minsAgo = (m) => new Date(now.getTime() - m * 60000);

  // EMP-101 currently clocked in (~3h 12m ago)
  {
    const emp = empIds[0];
    const inT = minsAgo(192);
    const res = insertEntry.run(emp.id, todayKey, inT.toISOString(), null, null, 0, null, 0, 0, 'kiosk', 'open', 'Sprint deployment review', '[]', inT.toISOString(), inT.toISOString());
    insertEvent.run(emp.id, Number(res.lastInsertRowid), 'CLOCK_IN', inT.toISOString(), 'kiosk', 'Started morning shift');
  }
  // EMP-102 currently on break
  {
    const emp = empIds[1];
    const inT = minsAgo(245);
    const brT = minsAgo(14);
    const res = insertEntry.run(emp.id, todayKey, inT.toISOString(), null, brT.toISOString(), 0, null, 0, 0, 'badge', 'on_break', '', '[]', inT.toISOString(), brT.toISOString());
    const eid = Number(res.lastInsertRowid);
    insertEvent.run(emp.id, eid, 'CLOCK_IN', inT.toISOString(), 'badge', 'Badge scan entry');
    insertEvent.run(emp.id, eid, 'BREAK_START', brT.toISOString(), 'badge', 'Lunch break');
  }
  // EMP-103 clocked in late
  {
    const emp = empIds[2];
    const inT = minsAgo(118);
    const res = insertEntry.run(emp.id, todayKey, inT.toISOString(), null, null, 0, null, 0, 18, 'kiosk', 'open', 'Late arrival (traffic)', JSON.stringify(['LATE']), inT.toISOString(), inT.toISOString());
    insertEvent.run(emp.id, Number(res.lastInsertRowid), 'CLOCK_IN', inT.toISOString(), 'kiosk', 'Auto-flagged 18m late');
  }
  // EMP-104 already completed an early shift today
  {
    const emp = empIds[3];
    const inT = minsAgo(520);
    const outT = minsAgo(40);
    const netMins = Math.round((outT.getTime() - inT.getTime()) / 60000) - 30;
    const res = insertEntry.run(emp.id, todayKey, inT.toISOString(), outT.toISOString(), null, 1800, netMins, 0, 0, 'badge', 'closed', 'Warehouse restock complete', '[]', inT.toISOString(), outT.toISOString());
    const eid = Number(res.lastInsertRowid);
    insertEvent.run(emp.id, eid, 'CLOCK_IN', inT.toISOString(), 'badge', 'Early shift in');
    insertEvent.run(emp.id, eid, 'CLOCK_OUT', outT.toISOString(), 'badge', 'Shift completed');
  }
  // EMP-105 & EMP-106 are clocked out so user can test immediate Clock In!

  logAutomation({
    rule_name: 'SYSTEM_INIT',
    severity: 'info',
    message: 'Initialized ShiftPulse database with 6 demo employees, 5 days of history, and active automation rules.',
  });
  logAutomation({
    rule_name: 'LATE_DETECTOR',
    severity: 'warning',
    message: 'Flagged Sofia Rodriguez (EMP-103) as 18 min late based on 09:00 shift and 10 min grace period.',
    employee_id: empIds[2].id,
  });
}

initSchema();
ensureDefaultSettings();
seedIfEmpty();

module.exports = {
  db,
  DATA_DIR,
  REPORTS_DIR,
  DB_PATH,
  hashPin,
  verifyPin,
  localDateKey,
  parseTimeToMinutes,
  getSetting,
  setSetting,
  getPublicSettings,
  logAutomation,
};
