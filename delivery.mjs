#!/usr/bin/env node
// 仓库根目录 CLI 入口：node delivery.mjs [案例.json] [--format json|text] [--out ...]
import { main } from './src/cli.mjs';

main().then((code) => { process.exitCode = code ?? 0; }).catch((error) => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
