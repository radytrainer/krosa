/**
 * `pnpm --filter @ssrs/api integration:new-key`: prints a new Follow-up integration API key and
 * its SHA-256 hash. Writes nothing anywhere (no database, no file).
 */
import { newKeyText } from '../integration/integration-key.js';

process.stdout.write(newKeyText());
