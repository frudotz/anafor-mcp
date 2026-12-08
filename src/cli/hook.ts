#!/usr/bin/env node
/**
 * Hafif hook giriş noktası (#111): `node dist/cli/hook.js <olay>`.
 * CLI'nin bütün modüllerini yüklemez; eski `main.js hook <olay>` komutu da çalışmaya devam eder.
 */
import { runHookProcess } from '../hooks/entry.js';

await runHookProcess(process.argv[2] ?? '');
