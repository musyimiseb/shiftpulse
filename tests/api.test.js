const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Use isolated temp DB so tests never mutate production/demo data
const tmpDb = path.join(os.tmpdir(), `shiftpulse-test-${Date.now()}.db`);
process.env.DB_PATH = tmpDb;

const { server } = require('../server');
const { runAutomationSweep } = require('../automation');
const { db } = require('../db');

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  let cookie = '';

  async function req(method, url, body) {
    const res = await fetch(base + url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, res };
  }

  try {
    // 1. Health & seeded employees
    const h = await req('GET', '/api/health');
    assert.equal(h.status, 200);
    assert.equal(h.data.ok, true);

    const emps = await req('GET', '/api/employees');
    assert.equal(emps.status, 200);
    assert.equal(emps.data.employees.length, 6);

    // 2. Dashboard loads with live stats & 7-day trend
    const dash = await req('GET', '/api/dashboard');
    assert.equal(dash.status, 200);
    assert.equal(dash.data.daily_trend.length, 7);
    assert.ok(dash.data.stats.total_active >= 6);

    // 3. Punch IN -> duplicate guard blocks rapid second punch
    const pIn = await req('POST', '/api/punch', { employee_code: 'EMP-105', action: 'clock_in', source: 'kiosk', note: 'Test start' });
    assert.equal(pIn.status, 200);
    assert.equal(pIn.data.event_type, 'CLOCK_IN');

    const pDup = await req('POST', '/api/punch', { employee_code: 'EMP-105', action: 'clock_out', source: 'kiosk' });
    assert.equal(pDup.status, 429, 'Duplicate guard should block rapid punch within debounce window');

    // 4. Break start -> Break end (allowed immediately)
    const brStart = await req('POST', '/api/punch', { employee_code: 'EMP-105', action: 'break_start', source: 'kiosk' });
    assert.equal(brStart.status, 200);
    assert.equal(brStart.data.event_type, 'BREAK_START');

    const brEnd = await req('POST', '/api/punch', { employee_code: 'EMP-105', action: 'break_end', source: 'kiosk' });
    assert.equal(brEnd.status, 200);
    assert.equal(brEnd.data.event_type, 'BREAK_END');

    // 5. Admin protection rejects unauthenticated edits
    const unauthCreate = await req('POST', '/api/employees', { code: 'EMP-999', name: 'Blocked User', pin: '1234' });
    assert.equal(unauthCreate.status, 401);

    // 6. Admin login works
    const login = await req('POST', '/api/auth/login', { pin: '1234' });
    assert.equal(login.status, 200);
    assert.equal(login.data.authenticated, true);

    // 7. Create employee as admin & verify duplicate rejected
    const created = await req('POST', '/api/employees', {
      code: 'EMP-201',
      name: 'Elena Vance',
      department: 'Engineering',
      role: 'QA Engineer',
      shift_start: '09:00',
      shift_end: '17:00',
      hourly_rate: 44,
      pin: '2026',
    });
    assert.equal(created.status, 201);
    const dupEmp = await req('POST', '/api/employees', { code: 'EMP-201', name: 'Dup', pin: '2026' });
    assert.equal(dupEmp.status, 409);

    // 8. Auto-clock-out rule closes stale shifts (>12h old)
    const emp201Id = created.data.employee.id;
    const oldStart = new Date(Date.now() - 14 * 3600 * 1000).toISOString();
    db.prepare(`
      INSERT INTO time_entries (employee_id, work_date, clock_in, status, source, flags, created_at, updated_at)
      VALUES (?, '2026-12-22', ?, 'open', 'kiosk', '[]', ?, ?)
    `).run(emp201Id, oldStart, oldStart, oldStart);

    const sweep = runAutomationSweep({ manual: true });
    assert.equal(sweep.auto_clocked_out, 1);

    const staleAfter = db.prepare(`SELECT status, flags, total_minutes FROM time_entries WHERE employee_id = ?`).get(emp201Id);
    assert.equal(staleAfter.status, 'auto_closed');
    assert.ok(staleAfter.total_minutes >= 830);
    assert.ok(staleAfter.flags.includes('AUTO_CLOSED'));

    // 9. Daily CSV snapshot generation & download
    const rep = await req('POST', '/api/automation/report', {});
    assert.equal(rep.status, 200);
    const dl = await fetch(`${base}/api/automation/reports/${rep.data.report.filename}`);
    assert.equal(dl.status, 200);
    const csvText = await dl.text();
    assert.ok(csvText.includes('Employee Code'));

    // 10. Manual edit requires reason note
    const badEdit = await req('PUT', `/api/timesheets/${staleAfter.id || 1}`, { break_minutes: 15 });
    assert.equal(badEdit.status, 400);

    console.log('ALL 10 SHIFTPULSE API & AUTOMATION TESTS PASSED');
  } finally {
    server.close();
    db.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(tmpDb + suffix); } catch {}
    }
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
