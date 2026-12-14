import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const tempDirectory = prefix => mkdtemp(join(tmpdir(), prefix));
