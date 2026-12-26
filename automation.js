const fs = require('node:fs');
const path = require('node:path');
const {
  db,
  REPORTS_DIR,
  localDateKey,
  parseTimeToMinutes,
  getPublicSettings,
  setSetting,
  logAutomation,
} = require('./db');

function csvEscape(val) {
  let s = val === null || val === undefined ? '' : String(val);
  // Mitigate CSV formula injection
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function parseFlags(flagsJson) {
  try {
    const arr = JSON.parse(flagsJson || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function addFlag(flagsJson, flag) {
  const arr = parseFlags(flagsJson);
  if (!arr.includes(flag)) arr.push(flag);
  return JSON.stringify(arr);
}

function computeEntryMetrics({ clockInIso, clockOutIso, breakSeconds, deductBreaks, overtimeThresholdHours }) {
  const startMs = new Date(clockInIso).getTime();
  const endMs = new Date(clockOutIso).getTime();
  const rawSeconds = Math.max(0, Math.round((endMs - startMs) / 1000));
  const netSeconds = deductBreaks ? Math.max(0, rawSeconds - Math.max(0, breakSeconds || 0)) : rawSeconds;
  const totalMinutes = Math.round(netSeconds / 60);
  const thresholdMins = Math.round((Number(overtimeThresholdHours) || 8) * 60);
  const overtimeMinutes = Math.max(0, totalMinutes - thresholdMins);
  return { totalMinutes, overtimeMinutes };
}

function generateDailyCsvReport(dateKey = localDateKey()) {
  const rows = db.prepare(`
    SELECT
      te.id, te.work_date, e.code AS emp_code, e.name AS emp_name, e.department,
      e.hourly_rate, te.clock_in, te.clock_out, te.break_seconds,
      te.total_minutes, te.overtime_minutes, te.late_minutes,
      te.source, te.status, te.flags, te.notes
    FROM time_entries te
    JOIN employees e ON e.id = te.employee_id
    WHERE te.work_date = ?
    ORDER BY te.clock_in ASC
  `).all(dateKey);

  const headers = [
    'Entry ID',
    'Date',
    'Employee Code',
    'Employee Name',
    'Department',
    'Clock In (ISO)',
    'Clock Out (ISO)',
    'Break (min)',
    'Net Hours',
    'Overtime (min)',
    'Late (min)',
    'Est. Pay ($)',
    'Source',
    'Status',
    'Flags',
    'Notes',
  ];

  const lines = [headers.map(csvEscape).join(',')];
  let totalHours = 0;
  let totalLate = 0;
  let totalOt = 0;

  for (const r of rows) {
    const mins = r.total_minutes ?? 0;
    const hrs = Number((mins / 60).toFixed(2));
    const otHrs = Number(((r.overtime_minutes || 0) / 60).toFixed(2));
    const regHrs = Math.max(0, hrs - otHrs);
    const estPay = (regHrs * r.hourly_rate + otHrs * r.hourly_rate * 1.5).toFixed(2);
    totalHours += hrs;
    if ((r.late_minutes || 0) > 0) totalLate++;
    totalOt += r.overtime_minutes || 0;

    lines.push([
      r.id,
      r.work_date,
      r.emp_code,
      r.emp_name,
      r.department,
      r.clock_in,
      r.clock_out || '',
      Math.round((r.break_seconds || 0) / 60),
      hrs.toFixed(2),
      r.overtime_minutes || 0,
      r.late_minutes || 0,
      estPay,
      r.source,
      r.status,
      parseFlags(r.flags).join('|'),
      r.notes || '',
    ].map(csvEscape).join(','));
  }

  const filename = `attendance-${dateKey}.csv`;
  const filePath = path.join(REPORTS_DIR, filename);
  fs.writeFileSync(filePath, lines.join('\r\n') + '\r\n', 'utf8');

  return {
    filename,
    date: dateKey,
    entries: rows.length,
    total_hours: Number(totalHours.toFixed(2)),
    late_count: totalLate,
    overtime_minutes: totalOt,
    generated_at: new Date().toISOString(),
  };
}

function listReports() {
  if (!fs.existsSync(REPORTS_DIR)) return [];
  return fs.readdirSync(REPORTS_DIR)
    .filter((f) => /^attendance-\d{4}-\d{2}-\d{2}\.csv$/.test(f))
    .map((filename) => {
      const stat = fs.statSync(path.join(REPORTS_DIR, filename));
      return {
        filename,
        date: filename.replace(/^attendance-/, '').replace(/\.csv$/, ''),
        size_bytes: stat.size,
        updated_at: stat.mtime.toISOString(),
      };
    })
    .sort((a, b) => b.filename.localeCompare(a.filename));
}

async function dispatchWebhook(eventName, payload) {
  const settings = getPublicSettings();
  const rawUrl = (settings.webhook_url || '').trim();
  if (!rawUrl) return { skipped: true };

  let parsed;
  try {
    parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Only http/https webhook URLs are allowed');
    }
  } catch (err) {
    logAutomation({
      rule_name: 'WEBHOOK',
      severity: 'warning',
      message: `Skipped webhook for ${eventName}: invalid URL (${err.message})`,
    });
    return { ok: false, error: err.message };
  }

  try {
    const res = await fetch(parsed.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ShiftPulse-Event': eventName,
      },
      body: JSON.stringify({
        event: eventName,
        company: settings.company_name,
        sent_at: new Date().toISOString(),
        data: payload,
      }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) {
      logAutomation({
        rule_name: 'WEBHOOK',
        severity: 'warning',
        message: `Webhook ${eventName} returned HTTP ${res.status}`,
      });
      return { ok: false, status: res.status };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    logAutomation({
      rule_name: 'WEBHOOK',
      severity: 'warning',
      message: `Webhook ${eventName} failed: ${err.message}`,
    });
    return { ok: false, error: err.message };
  }
}

function runAutomationSweep({ manual = false } = {}) {
  const now = new Date();
  const nowIso = now.toISOString();
  const todayKey = localDateKey(now);
  const settings = getPublicSettings();

  const summary = {
    ran_at: nowIso,
    manual,
    auto_clocked_out: 0,
    absence_alerts: 0,
    report_generated: null,
  };

  // 1. Auto Clock-Out for stale open / on_break shifts
  if (settings.auto_clock_out_enabled) {
    const maxHours = Math.max(1, Math.min(24, Number(settings.auto_clock_out_hours) || 12));
    const cutoffMs = maxHours * 3600 * 1000;
    const openEntries = db.prepare(`
      SELECT te.*, e.name AS emp_name, e.code AS emp_code
      FROM time_entries te
      JOIN employees e ON e.id = te.employee_id
      WHERE te.status IN ('open', 'on_break')
    `).all();

    for (const entry of openEntries) {
      const clockInMs = new Date(entry.clock_in).getTime();
      if (now.getTime() - clockInMs >= cutoffMs) {
        let breakSec = entry.break_seconds || 0;
        if (entry.status === 'on_break' && entry.break_start) {
          breakSec += Math.max(0, Math.round((now.getTime() - new Date(entry.break_start).getTime()) / 1000));
        }
        const { totalMinutes, overtimeMinutes } = computeEntryMetrics({
          clockInIso: entry.clock_in,
          clockOutIso: nowIso,
          breakSeconds: breakSec,
          deductBreaks: settings.unpaid_break_deduct_enabled,
          overtimeThresholdHours: settings.overtime_threshold_hours,
        });
        let flags = addFlag(entry.flags, 'AUTO_CLOSED');
        if (overtimeMinutes > 0) flags = addFlag(flags, 'OVERTIME');

        db.prepare(`
          UPDATE time_entries
          SET clock_out = ?, break_start = NULL, break_seconds = ?, total_minutes = ?,
              overtime_minutes = ?, status = 'auto_closed', flags = ?, updated_at = ?,
              notes = CASE WHEN notes = '' THEN ? ELSE notes || ' | ' || ? END
          WHERE id = ?
        `).run(
          nowIso,
          breakSec,
          totalMinutes,
          overtimeMinutes,
          flags,
          nowIso,
          `Auto clocked out after ${maxHours}h limit`,
          `Auto clocked out after ${maxHours}h limit`,
          entry.id
        );

        db.prepare(`
          INSERT INTO punch_events (employee_id, entry_id, event_type, timestamp, source, ip_address, note)
          VALUES (?, ?, 'AUTO_CLOCK_OUT', ?, 'auto', 'system', ?)
        `).run(entry.employee_id, entry.id, nowIso, `Exceeded ${maxHours}h max shift rule`);

        logAutomation({
          rule_name: 'AUTO_CLOCK_OUT',
          severity: 'action',
          message: `Auto clocked out ${entry.emp_name} (${entry.emp_code}) after reaching ${maxHours}h open shift limit.`,
          employee_id: entry.employee_id,
          entry_id: entry.id,
          meta: { total_minutes: totalMinutes, max_hours: maxHours },
        });
        summary.auto_clocked_out++;
      }
    }
  }

  // 2. Missed shift / absence alerts (once per employee per day)
  if (settings.absence_alerts_enabled) {
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const buffer = Math.max(0, Number(settings.absence_alert_buffer_minutes) || 30);
    const activeEmps = db.prepare(`SELECT * FROM employees WHERE active = 1`).all();

    for (const emp of activeEmps) {
      const startMins = parseTimeToMinutes(emp.shift_start);
      if (startMins === null) continue;
      const grace = emp.grace_minutes !== null && emp.grace_minutes !== undefined
        ? Number(emp.grace_minutes)
        : Number(settings.grace_period_minutes || 10);

      if (nowMinutes < startMins + grace + buffer) continue;

      const hasEntryToday = db.prepare(`
        SELECT 1 FROM time_entries WHERE employee_id = ? AND work_date = ? LIMIT 1
      `).get(emp.id, todayKey);
      if (hasEntryToday) continue;

      const alreadyAlerted = db.prepare(`
        SELECT 1 FROM automation_logs
        WHERE rule_name = 'ABSENCE_ALERT' AND employee_id = ? AND created_at LIKE ?
        LIMIT 1
      `).get(emp.id, `${todayKey}%`);

      if (!alreadyAlerted) {
        logAutomation({
          rule_name: 'ABSENCE_ALERT',
          severity: 'warning',
          message: `${emp.name} (${emp.code}) has not clocked in for scheduled ${emp.shift_start} shift (+${grace + buffer}m past start).`,
          employee_id: emp.id,
          meta: { work_date: todayKey, shift_start: emp.shift_start },
        });
        summary.absence_alerts++;
      }
    }
  }

  // 3. Scheduled Daily Snapshot CSV Report
  if (settings.daily_report_enabled) {
    const targetMins = parseTimeToMinutes(settings.daily_report_time);
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    if (targetMins !== null && nowMinutes >= targetMins && settings.last_daily_report_date !== todayKey) {
      const report = generateDailyCsvReport(todayKey);
      setSetting('last_daily_report_date', todayKey);
      logAutomation({
        rule_name: 'DAILY_REPORT',
        severity: 'info',
        message: `Generated scheduled daily report ${report.filename} (${report.entries} entries, ${report.total_hours}h total).`,
        meta: report,
      });
      summary.report_generated = report;
    }
  }

  if (manual && summary.auto_clocked_out === 0 && summary.absence_alerts === 0 && !summary.report_generated) {
    logAutomation({
      rule_name: 'MANUAL_SWEEP',
      severity: 'info',
      message: 'Ran manual automation check — all active shifts and schedules are within rules.',
    });
  }

  return summary;
}

let schedulerTimer = null;

function startScheduler(intervalMs = 30000) {
  if (schedulerTimer) return schedulerTimer;
  // Delay initial sweep slightly so server boot is instantaneous
  setTimeout(() => {
    try {
      runAutomationSweep({ manual: false });
    } catch (err) {
      console.error('[automation] initial sweep failed:', err);
    }
  }, 1500);

  schedulerTimer = setInterval(() => {
    try {
      runAutomationSweep({ manual: false });
    } catch (err) {
      console.error('[automation] sweep failed:', err);
    }
  }, intervalMs);

  if (schedulerTimer.unref) schedulerTimer.unref();
  return schedulerTimer;
}

module.exports = {
  csvEscape,
  parseFlags,
  addFlag,
  computeEntryMetrics,
  generateDailyCsvReport,
  listReports,
  dispatchWebhook,
  runAutomationSweep,
  startScheduler,
};
