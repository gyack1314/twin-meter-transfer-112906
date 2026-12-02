#!/usr/bin/env node
// npm bin: twin-delivery
import { main } from '../src/cli.mjs';

main().then((code) => { process.exitCode = code ?? 0; }).catch((error) => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
