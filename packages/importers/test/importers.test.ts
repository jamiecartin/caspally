import { migrate, openPglite } from '@caspally/db';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  activityPercent,
  buildSessions,
  createHubstaffClient,
  importSpreadsheetTasks,
  linkSlots,
  linkTime,
  mapSpreadsheetRows,
  parseCsv,
  parseDate,
  upsertHubstaffActivities,
  windows,
  type HubstaffActivity,
  type IdMaps,
  type Slot,
  type SpreadsheetMap,
} from '../src/index.ts';

describe('CSV', () => {
  test('handles quotes, escaped quotes, commas and line breaks inside fields, CRLF and a BOM', () => {
    const { headers, rows } = parseCsv('﻿Task ID,Note\r\n1,"Said ""fine"", then left"\r\n2,"two\nlines"\r\n\r\n');
    assert.deepEqual(headers, ['Task ID', 'Note']);
    assert.deepEqual(rows, [{ 'Task ID': '1', Note: 'Said "fine", then left' }, { 'Task ID': '2', Note: 'two\nlines' }]);
  });
  test('reports an unterminated quote', () => assert.throws(() => parseCsv('a\n"oops'), /quoted field/));
});

const slot = (over: Partial<Slot>): Slot => ({ id: 1, hubstaffUserId: 10, hubstaffProjectId: 20, hubstaffTaskId: null, startsAt: '2026-12-15T09:00:00.000Z', slotDate: '2026-12-15', trackedSeconds: 600, overallSeconds: 420, ...over });
const maps: IdMaps = { users: new Map([[10, 'C-1']]), projects: new Map([[20, 'atlas']]), tasks: new Map([[99, 'T-2']]) };

describe('linking time to tasks', () => {
  const tasks = [
    { id: 'T-1', contractorId: 'C-1', projectId: 'atlas', workDate: '2026-12-15' },
    { id: 'T-2', contractorId: 'C-1', projectId: 'atlas', workDate: '2026-12-16' },
    { id: 'T-3', contractorId: 'C-1', projectId: 'atlas', workDate: '2026-12-17' },
    { id: 'T-4', contractorId: 'C-1', projectId: 'atlas', workDate: '2026-12-17' },
  ];
  test('links by date, prefers a mapped Hubstaff task, and reports what it cannot link', () => {
    const links = linkSlots(
      [
        slot({ id: 1 }),
        slot({ id: 2, hubstaffTaskId: 99, slotDate: '2026-12-15' }),
        slot({ id: 3, slotDate: '2026-12-17' }),
        slot({ id: 4, slotDate: '2026-12-18' }),
        slot({ id: 5, hubstaffUserId: 11 }),
      ],
      tasks,
      maps,
    );
    assert.deepEqual(links, [
      { slotId: 1, status: 'linked', taskId: 'T-1' },
      { slotId: 2, status: 'linked', taskId: 'T-2' },
      { slotId: 3, status: 'ambiguous' },
      { slotId: 4, status: 'no_task' },
      { slotId: 5, status: 'unmapped' },
    ]);
  });

  test('back-to-back slots form one session; a gap starts a new one; duplicates are ignored', () => {
    const s = buildSessions('T-1', [
      slot({ id: 3, startsAt: '2026-12-15T09:20:00.000Z' }),
      slot({ id: 1, startsAt: '2026-12-15T09:00:00.000Z' }),
      slot({ id: 2, startsAt: '2026-12-15T09:10:00.000Z', trackedSeconds: 300, overallSeconds: 30 }),
      slot({ id: 9, startsAt: '2026-12-15T09:10:00.000Z' }),
      slot({ id: 4, startsAt: '2026-12-15T11:00:00.000Z' }),
    ]);
    assert.equal(s.length, 2);
    assert.deepEqual([s[0]?.startedAt, s[0]?.endedAt, s[0]?.trackedSeconds], ['2026-12-15T09:00:00.000Z', '2026-12-15T09:30:00.000Z', 1500]);
    assert.deepEqual(s[0]?.blocks.map((b) => b.activityPercent), [70, 10, 70]);
    assert.equal(s[1]?.id, 'hs-T-1-4');
  });

  test('activity percent is input seconds over tracked seconds, clamped', () => {
    assert.equal(activityPercent({ trackedSeconds: 600, overallSeconds: 300 }), 50);
    assert.equal(activityPercent({ trackedSeconds: 0, overallSeconds: 0 }), 0);
    assert.equal(activityPercent({ trackedSeconds: 600, overallSeconds: 900 }), 100);
  });
});

describe('Hubstaff client', () => {
  test('splits long ranges into 7-day windows', () => {
    const w = windows(new Date('2026-12-01T00:00:00Z'), new Date('2026-12-16T00:00:00Z'));
    assert.deepEqual(w.map(([a, b]) => [a.toISOString().slice(0, 10), b.toISOString().slice(0, 10)]), [['2026-12-01', '2026-12-08'], ['2026-12-08', '2026-12-15'], ['2026-12-15', '2026-12-16']]);
  });

  test('sends the token, follows pages, and retries after a 429', async () => {
    const calls: string[] = [];
    let first = true;
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      calls.push(url);
      assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer tok');
      if (first) {
        first = false;
        return new Response('slow down', { status: 429, headers: { 'retry-after': '1' } });
      }
      const page = new URL(url).searchParams.get('page_start_id');
      const body = page ? { activities: [{ id: 2 }] } : { activities: [{ id: 1 }], pagination: { next_page_start_id: 2 } };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
    const waits: number[] = [];
    const client = createHubstaffClient({ accessToken: 'tok', organizationId: '123', fetch: fakeFetch, sleep: async (ms) => void waits.push(ms) });
    const got: number[] = [];
    for await (const a of client.activities(new Date('2026-12-14T00:00:00Z'), new Date('2026-12-15T00:00:00Z'))) got.push(a.id);
    assert.deepEqual(got, [1, 2]);
    assert.deepEqual(waits, [1000]);
    assert.match(calls[1] ?? '', /\/v2\/organizations\/123\/activities\?time_slot%5Bstart%5D=2026-12-14T00%3A00%3A00\.000Z&time_slot%5Bstop%5D=2026-12-15/);
  });

  test('gives up with a clear error on 401', async () => {
    const client = createHubstaffClient({ accessToken: 'bad', organizationId: '1', fetch: (async () => new Response('nope', { status: 401 })) as typeof fetch });
    await assert.rejects(async () => {
      for await (const _ of client.projects()) void _;
    }, /Hubstaff 401/);
  });
});

const MAP: SpreadsheetMap = {
  columns: { externalRef: 'Task ID', contractorEmail: 'Email', project: 'Project', workDate: 'Date', claimedHours: 'Hours', status: 'Status', reviewer: 'Reviewer', decidedAt: 'Reviewed', reason: 'Reason', note: 'Notes' },
  projects: { 'Atlas Rating': 'atlas' },
  statuses: { approved: ['Approved', 'Paid'], rejected: ['Rejected'], pending: ['', 'Pending'] },
  reasons: { 'Low quality': 'quality' },
  dateFormat: 'MM/DD/YYYY',
};

describe('spreadsheet import', () => {
  test('parses dates in the configured format and rejects impossible ones', () => {
    assert.deepEqual(parseDate('12/15/2026', 'MM/DD/YYYY'), { date: '2026-12-15', time: '00:00:00' });
    assert.deepEqual(parseDate('15/12/2026 14:05', 'DD/MM/YYYY'), { date: '2026-12-15', time: '14:05:00' });
    assert.equal(parseDate('02/30/2026', 'MM/DD/YYYY'), null);
    assert.equal(parseDate('2026-13-01', 'YYYY-MM-DD'), null);
  });

  test('maps rows to tasks and decisions, and lists every problem by row', () => {
    const { rows } = parseCsv(
      [
        'Task ID,Email,Project,Date,Hours,Status,Reviewer,Reviewed,Reason,Notes',
        'A1,ava@example.com,Atlas Rating,12/15/2026,6.5,Approved,rev-ana,12/16/2026 10:00,,',
        'A2,AVA@example.com,Atlas Rating,12/16/2026,2,Rejected,rev-ana,12/17/2026,Low quality,Skipped rules',
        'A3,ava@example.com,Atlas Rating,12/17/2026,,Pending,,,,',
        'A4,who@example.com,Unknown,13/01/2026,30,Maybe,,,,',
        'A1,ava@example.com,Atlas Rating,12/15/2026,1,Approved,,12/16/2026,,',
      ].join('\n'),
    );
    const r = mapSpreadsheetRows(rows, MAP, new Map([['ava@example.com', 'C-1']]));
    assert.equal(r.tasks.length, 3);
    assert.deepEqual(r.tasks[0], { externalRef: 'A1', contractorId: 'C-1', projectId: 'atlas', workDate: '2026-12-15', claimedSeconds: 23400, decision: { decision: 'approved', reviewerId: 'rev-ana', decidedAt: '2026-12-16T10:00:00Z', reasonCode: null, note: null } });
    assert.equal(r.tasks[1]?.decision?.reasonCode, 'quality');
    assert.equal(r.tasks[2]?.decision, undefined);
    assert.deepEqual(r.problems.map((p) => p.row), [5, 5, 5, 5, 5, 6]);
    assert.ok(r.problems.some((p) => p.message.includes('appears more than once')));
  });
});

describe('writing imports to the database', () => {
  test('stores Hubstaff slots idempotently, links them, and rebuilds sessions for every unpaid task', async () => {
    const db = await openPglite();
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name, work_description, lead_user_id, auto_approve_score, spot_check_percent, escalate_after_days) VALUES ('atlas','Atlas','Rating','lead',90,5,14);
      INSERT INTO contractors (id, display_name, country_code) VALUES ('C-1','Ava','US');
      INSERT INTO tasks (id, project_id, contractor_id, submitted_at, work_date) VALUES ('T-open','atlas','C-1','2026-12-15T20:00Z','2026-12-15'), ('T-done','atlas','C-1','2026-12-16T20:00Z','2026-12-16');
      INSERT INTO review_decisions (task_id, decision, reviewer_id) VALUES ('T-done','approved','rev');
      INSERT INTO external_ids VALUES ('hubstaff','user','10','C-1'), ('hubstaff','project','20','atlas');
    `);
    const a = (id: number, date: string, hhmm: string): HubstaffActivity => ({ id, user_id: 10, project_id: 20, task_id: null, date, starts_at: `${date}T${hhmm}:00Z`, tracked: 600, overall: 300 });
    const acts = [a(1, '2026-12-15', '09:00'), a(2, '2026-12-15', '09:10'), a(3, '2026-12-16', '09:00'), { ...a(4, '2026-12-15', '10:00'), user_id: 77 }];
    await upsertHubstaffActivities(db, acts);
    await upsertHubstaffActivities(db, acts); // re-import is harmless
    const range = { from: new Date('2026-12-14T00:00:00Z'), to: new Date('2026-12-21T00:00:00Z'), startedBy: 'test' };
    const stats = await linkTime(db, range);
    // T-done was approved before its Hubstaff time arrived; it still gets its time, or hourly pay would be $0.
    assert.deepEqual(stats, { slots: 4, linked: 3, noTask: 0, ambiguous: 0, unmapped: 1, tasksRebuilt: 2, changedAfterReview: ['T-done'] });
    const again = await linkTime(db, range); // relinking does not duplicate sessions
    assert.deepEqual(again.changedAfterReview, [], 'nothing changed the second time');
    const sessions = await db.query<{ task_id: string; tracked_seconds: number }>(`SELECT task_id, tracked_seconds FROM work_sessions ORDER BY task_id`);
    assert.deepEqual(sessions.rows, [{ task_id: 'T-done', tracked_seconds: 600 }, { task_id: 'T-open', tracked_seconds: 1200 }]);

    // Once paid, a task's time never changes, even if more slots arrive.
    await db.exec(`INSERT INTO pay_runs (id, period_start, cutoff) VALUES ('2026-W51', '2026-12-14Z', '2026-12-22T23:59:59Z'); UPDATE tasks SET paid_in_run_id = '2026-W51' WHERE id = 'T-done';`);
    await upsertHubstaffActivities(db, [a(5, '2026-12-16', '09:10')]);
    const late = await linkTime(db, range);
    assert.equal(late.tasksRebuilt, 1);
    const paid = await db.query<{ s: number }>(`SELECT sum(tracked_seconds)::int AS s FROM work_sessions WHERE task_id = 'T-done'`);
    assert.equal(paid.rows[0]?.s, 600);
    await db.close();
  });

  test('spreadsheet tasks and decisions import once, even if the file is imported again', async () => {
    const db = await openPglite();
    await migrate(db);
    await db.exec(`
      INSERT INTO projects (id, name, work_description, lead_user_id, auto_approve_score, spot_check_percent, escalate_after_days) VALUES ('atlas','Atlas','Rating','lead',90,5,14);
      INSERT INTO contractors (id, display_name, country_code, email) VALUES ('C-1','Ava','US','ava@example.com');
    `);
    const { rows } = parseCsv('Task ID,Email,Project,Date,Hours,Status,Reviewer,Reviewed,Reason,Notes\nA1,ava@example.com,Atlas Rating,12/15/2026,6.5,Approved,rev-ana,12/16/2026,,\nA2,ava@example.com,Atlas Rating,12/16/2026,2,Rejected,rev-ana,12/17/2026,Low quality,\nA3,ava@example.com,Atlas Rating,12/17/2026,1,Pending,,,,');
    const mapped = mapSpreadsheetRows(rows, MAP, new Map([['ava@example.com', 'C-1']]));
    assert.deepEqual(await importSpreadsheetTasks(db, mapped.tasks, 'test'), { created: 3, skipped: 0, decisions: 2 });
    assert.deepEqual(await importSpreadsheetTasks(db, mapped.tasks, 'test'), { created: 0, skipped: 3, decisions: 0 });
    const status = await db.query<{ task_id: string; status: string }>(`SELECT task_id, status FROM task_review_status ORDER BY task_id`);
    assert.deepEqual(status.rows, [{ task_id: 'ss-A1', status: 'approved' }, { task_id: 'ss-A2', status: 'rejected' }, { task_id: 'ss-A3', status: 'submitted' }]);
    await db.close();
  });
});
