// A stand-in for `age -R <recipients>` in tests. NOT encryption: it writes the age header line,
// then the base64 of its input. Refuses (exit 2) without `-R <existing file>`.
//
// Environment (tests only):
//   FAKE_AGE_COUNTER_FILE  file holding the invocation count (created if missing)
//   FAKE_AGE_FAIL_ON=N     exit 1 after reading its input on the Nth invocation
//   FAKE_AGE_BAD_HEADER=1  write a wrong header (exit 0)
//   FAKE_AGE_FAIL_EARLY=1  exit 1 before reading any input (the writer gets EPIPE)
//   FAKE_AGE_HANG=1        never exit on its own (timeout tests)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const r = args.indexOf('-R');
const recipients = r >= 0 ? args[r + 1] : undefined;
if (!recipients || !existsSync(recipients)) {
  process.stderr.write('fake-age: missing -R <recipients file>\n');
  process.exit(2);
}

let invocation = 1;
const counterFile = process.env.FAKE_AGE_COUNTER_FILE;
if (counterFile) {
  invocation = (existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 0) + 1;
  writeFileSync(counterFile, String(invocation));
}

if (process.env.FAKE_AGE_FAIL_EARLY === '1') {
  process.stderr.write('fake-age: failing before reading input\n');
  process.exit(1);
}
if (process.env.FAKE_AGE_HANG === '1') {
  setInterval(() => undefined, 1000);
  await new Promise(() => undefined);
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks);

if (Number(process.env.FAKE_AGE_FAIL_ON) === invocation) {
  process.stderr.write(`fake-age: failing on invocation ${invocation}\n`);
  process.exit(1);
}
const header = process.env.FAKE_AGE_BAD_HEADER === '1' ? 'not-age\n' : 'age-encryption.org/v1\n';
process.stdout.write(header + input.toString('base64'));
