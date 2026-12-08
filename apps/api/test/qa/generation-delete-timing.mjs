// QA timing seed: fills an existing generation (created through the API, so it has its terms,
// programs, classes and grade scale) with GEN2027-sized made-up data. ssrs_test only.
//
//   scripts/db-guard.sh ssrs_test "$TEST_DATABASE_URL" node apps/api/test/qa/generation-delete-timing.mjs <generationCode> <adminUsername>
import { randomUUID } from 'node:crypto';
import { createPrismaClient } from '@ssrs/database';

const url = process.env.DATABASE_URL ?? '';
if (new URL(url).pathname !== '/ssrs_test')
  throw new Error('Refusing: DATABASE_URL must name ssrs_test');
const [code, adminUsername] = process.argv.slice(2);
if (!code || !adminUsername) throw new Error('usage: <generationCode> <adminUsername>');

const STUDENTS = 100;
const SUBJECTS_PER_TERM = 8;
const CRITERIA = 4;
const db = createPrismaClient({ connectionString: url });

async function many(model, rows) {
  for (let i = 0; i < rows.length; i += 2000)
    await db[model].createMany({ data: rows.slice(i, i + 2000) });
}

const gen = await db.generation.findUniqueOrThrow({ where: { code }, include: { terms: true } });
const admin = await db.user.findUniqueOrThrow({ where: { username: adminUsername } });
const prefix = code
  .replace(/[^A-Z0-9]/gi, '')
  .slice(-4)
  .toUpperCase();
const t0 = Date.now();

const users = [];
const students = [];
for (let i = 1; i <= STUDENTS; i++) {
  const sc = `${prefix}-${String(i).padStart(4, '0')}`;
  const userId = randomUUID();
  users.push({
    id: userId,
    username: sc.toLowerCase(),
    role: 'STUDENT',
    status: 'PENDING',
    passwordHash: 'x-not-a-hash',
  });
  students.push({
    id: randomUUID(),
    userId,
    studentCode: sc,
    generationId: gen.id,
    fullName: `Made Up ${i}`,
    firstName: 'Made',
    lastName: `Up ${i}`,
  });
}
await many('user', users);
await many('student', students);

const counts = {
  sources: 0,
  tabMappings: 0,
  columnMappings: 0,
  previews: 0,
  syncJobs: 0,
  syncErrors: 0,
};
const offerings = [];
const criteria = [];
const schemes = [];
const items = [];
const studentTerms = [];
for (const term of gen.terms.toSorted((a, b) => a.number - b.number)) {
  const sourceId = randomUUID();
  await db.googleSheetSource.create({
    data: {
      id: sourceId,
      generationId: gen.id,
      termId: term.id,
      spreadsheetId: `1QaPerf${prefix}Sheet${term.number}${randomUUID().replaceAll('-', '')}`,
      label: `Term ${term.number} scores`,
      createdById: admin.id,
      lastSyncedAt: new Date(),
      lastRosterRecorded: true,
      lastRosterCodes: students.map((s) => s.studentCode),
    },
  });
  counts.sources++;
  if (term.number === 1) {
    await db.googleSheetSource.create({
      data: {
        generationId: gen.id,
        termId: term.id,
        spreadsheetId: `1QaPerf${prefix}Old${randomUUID().replaceAll('-', '')}`,
        label: 'Old sheet',
        status: 'DISABLED',
        createdById: admin.id,
      },
    });
    counts.sources++;
  }
  const jobs = [];
  for (let j = 0; j < 4; j++) {
    jobs.push({
      id: randomUUID(),
      scope: 'SOURCE',
      sourceId,
      termId: term.id,
      generationId: gen.id,
      status: 'SUCCEEDED',
      requestedById: admin.id,
      startedAt: new Date(),
      finishedAt: new Date(),
    });
  }
  await many('syncJob', jobs);
  counts.syncJobs += jobs.length;
  const errors = jobs.flatMap((job) =>
    Array.from({ length: 10 }, (_, k) => ({
      jobId: job.id,
      severity: k % 3 === 0 ? 'ERROR' : 'WARNING',
      code: 'PROFILE_MISMATCH',
      message: 'Made-up warning',
      studentCode: students[k].studentCode,
    })),
  );
  await many('syncError', errors);
  counts.syncErrors += errors.length;
  await many(
    'sheetPreview',
    [0, 1].map((k) => ({
      sourceId,
      fingerprint: String(k).repeat(64),
      mappingVersions: {},
      summary: {},
      runById: admin.id,
    })),
  );
  counts.previews += 2;

  const cls = await db.termClass.findFirstOrThrow({ where: { termId: term.id } });
  for (const s of students) {
    studentTerms.push({
      studentId: s.id,
      termId: term.id,
      generationId: gen.id,
      programId: cls.programId,
      classId: cls.id,
      lastSeenSyncJobId: jobs[3].id,
    });
  }

  for (let k = 1; k <= SUBJECTS_PER_TERM; k++) {
    const key = `${prefix}T${term.number}S${k}`;
    const course = await db.course.upsert({
      where: { code: key },
      update: {},
      create: { code: key, name: `Made-up subject ${k}` },
    });
    const offeringId = randomUUID();
    offerings.push({
      id: offeringId,
      termId: term.id,
      generationId: gen.id,
      courseId: course.id,
      externalKey: key,
      title: `Subject ${term.number}.${k}`,
      credits: 2,
      visibility: 'VISIBLE',
      sourceId,
      sheetTab: `Tab ${k}`,
    });
    const schemeId = randomUUID();
    schemes.push({ id: schemeId, offeringId, version: 1, origin: 'SHEET', totalWeight: 100 });
    for (let c = 1; c <= CRITERIA; c++) {
      const criterionId = randomUUID();
      criteria.push({
        id: criterionId,
        offeringId,
        key: `C${c}`,
        name: `Part ${c}`,
        displayOrder: c,
      });
      items.push({ schemeId, offeringId, criterionId, maxMark: 100, weight: 25 });
    }
    const tabId = randomUUID();
    await db.sheetTabMapping.create({
      data: {
        id: tabId,
        sourceId,
        tabName: `Tab ${k}`,
        proposedTitle: `Subject ${term.number}.${k}`,
        headerRow: 2,
        status: 'CONFIRMED',
        version: 1,
        confirmedAt: new Date(),
        confirmedById: admin.id,
        headerSignature: 'a'.repeat(64),
      },
    });
    counts.tabMappings++;
    await many(
      'sheetColumnMapping',
      Array.from({ length: 6 }, (_, c) => ({
        tabMappingId: tabId,
        columnIndex: c,
        headerLabel: `H${c}`,
        role: c < 2 ? 'IGNORE' : 'CRITERION',
      })),
    );
    counts.columnMappings += 6;
  }
}
await many('courseOffering', offerings);
for (const o of offerings) {
  await db.sheetTabMapping.updateMany({
    where: { sourceId: o.sourceId, tabName: o.sheetTab },
    data: { offeringId: o.id },
  });
}
await many('assessmentCriterion', criteria);
await many('gradingScheme', schemes);
await many('gradingSchemeItem', items);
await db.gradingScheme.updateMany({
  where: { id: { in: schemes.map((s) => s.id) } },
  data: { status: 'PUBLISHED', publishedAt: new Date() },
});
await many('studentTerm', studentTerms);

const enrollments = [];
const scores = [];
const revisions = [];
let n = 0;
for (const s of students) {
  for (const o of offerings) {
    const enrollmentId = randomUUID();
    enrollments.push({
      id: enrollmentId,
      studentId: s.id,
      offeringId: o.id,
      teacherComment: n++ % 2 === 0 ? 'Made-up comment.' : null,
    });
    for (const c of criteria.filter((x) => x.offeringId === o.id)) {
      const scoreId = randomUUID();
      const mark = 40 + ((n * 7 + c.displayOrder * 13) % 60);
      scores.push({
        id: scoreId,
        enrollmentId,
        offeringId: o.id,
        criterionId: c.id,
        status: 'RECORDED',
        mark,
      });
      revisions.push({ scoreId, newStatus: 'RECORDED', newMark: mark - 5 });
      if (n % 5 === 0)
        revisions.push({
          scoreId,
          oldStatus: 'RECORDED',
          oldMark: mark - 5,
          newStatus: 'RECORDED',
          newMark: mark,
        });
    }
  }
}
await many('enrollment', enrollments);
await many('assessmentScore', scores);
await many('assessmentScoreRevision', revisions);

const term1 = gen.terms.find((t) => t.number === 1);
await many(
  'studentTermIssue',
  students
    .slice(0, 10)
    .map((s) => ({
      termId: term1.id,
      studentId: s.id,
      studentCode: s.studentCode,
      kind: 'UNKNOWN_CLASS',
    })),
);
await db.transcriptExport.create({
  data: {
    generationId: gen.id,
    format: 'DOCX',
    issueDate: new Date('2026-12-01'),
    status: 'SUCCEEDED',
    finishedAt: new Date(),
  },
});

process.stdout.write(
  `${JSON.stringify({
    generationId: gen.id,
    seconds: (Date.now() - t0) / 1000,
    students: students.length,
    offerings: offerings.length,
    criteria: criteria.length,
    enrollments: enrollments.length,
    comments: enrollments.filter((e) => e.teacherComment).length,
    scores: scores.length,
    revisions: revisions.length,
    studentTerms: studentTerms.length,
    ...counts,
  })}
`,
);
await db.$disconnect();
