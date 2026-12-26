# ShiftPulse — Automated Employee Time Stamp System

A zero-dependency full-stack web application for recording, automating, and auditing employee clock-in/clock-out timestamps using Node.js and built-in SQLite (`node:sqlite`).

## Quick Start

```powershell
cd C:\Users\user\.gemini\antigravity\scratch\shiftpulse-attendance
node server.js
```

Open **http://127.0.0.1:3080** in your browser.

### Demo Credentials
- **Admin PIN** (for editing employees, timesheets, and automation rules): `1234`
- **Seeded Employees**: `EMP-101` through `EMP-106` (Kiosk PINs `1001`–`1006` if Kiosk PIN mode is turned on)

## Key Features
- **Time Stamp Kiosk**: Live digital clock, USB/camera barcode scanner auto-punch input, smart Clock In / Break Start / Break End / Clock Out actions, instant confirmation receipts, optional shift notes.
- **Background Automation Engine** (runs every 30s):
  - **Auto Clock-Out Guard** closes forgotten shifts past the max hours limit and flags `AUTO_CLOSED`.
  - **Duplicate Punch Protection** debounces accidental rapid re-scans (HTTP `429`).
  - **Late Arrival Detector** compares punch-in time against employee shift start + grace period.
  - **Overtime Calculator** flags daily overtime hours (1.5× gross payroll estimate).
  - **Missed Shift Alerts** flags active employees who haven't clocked in past shift start + grace + buffer.
  - **Scheduled Daily CSV Reports** saved automatically under `data/reports/`.
  - **Webhook Notifications** (optional HTTP POST on every punch event).
- **Live Dashboard**: Real-time attendance status, live ticking shift durations, 7-day SVG hours trend chart, recent punch stream, and automation activity feed.
- **Timesheets & Payroll**: Filterable history, audited manual corrections (reason required), and formula-safe CSV export.
- **Employees & Printable ID Badges**: Full employee CRUD, shift schedules, and scannable **Code 39 SVG** ID badges.

## Tests

```powershell
npm test
```
