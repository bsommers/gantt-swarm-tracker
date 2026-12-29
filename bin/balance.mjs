#!/usr/bin/env node
// gantt-balance — recommend the next build-job slots from measured host capacity.
//   node bin/balance.mjs recommend --hosts FILE [--prefs FILE] [--assign N] [--write FILE]
//   node bin/balance.mjs check [--prefs FILE]
import { main } from '../lib/balance.mjs';

process.exit(main());
