// 命令行入口：node src/cli.mjs [案例文件] [--format json|text] [--out 报告文件]
// 不传案例时使用内置 inputs/case.json（与 inspect-inputs.mjs 同样的内置资料约定）。
import { readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCase } from './service.mjs';
import { renderTextReport } from './render.mjs';

const bundledCase = fileURLToPath(new URL('../inputs/case.json', import.meta.url));

export function parseArgs(argv) {
  const args = { format: 'json', out: null, casePath: null };
  const rest = [...argv];
  while (rest.length) {
    const token = rest.shift();
    if (token === '--format' || token === '-f') {
      args.format = rest.shift() ?? 'json';
    } else if (token.startsWith('--format=')) {
      args.format = token.slice('--format='.length);
    } else if (token === '--out' || token === '-o') {
      args.out = rest.shift() ?? null;
    } else if (token.startsWith('--out=')) {
      args.out = token.slice('--out='.length);
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else if (!token.startsWith('-')) {
      args.casePath = token;
    } else {
      throw new Error(`未知参数：${token}`);
    }
  }
  if (!['json', 'text'].includes(args.format)) throw new Error(`--format 只支持 json|text，收到 ${args.format}`);
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write([
      '用法：node delivery.mjs [案例.json] [--format json|text] [--out report.json]',
      '  不传案例时处理内置 inputs/case.json。',
      '  --format json 输出结构化报告（默认）；--format text 输出中文核对报告。',
    ].join('\n') + '\n');
    return 0;
  }

  const casePath = resolve(args.casePath ?? bundledCase);
  let text;
  try {
    text = await readFile(casePath, 'utf8');
  } catch (error) {
    console.error(`无法读取案例文件 ${casePath}：${error.message}`);
    return 1;
  }
  let input;
  try {
    input = JSON.parse(text);
  } catch (error) {
    console.error(`${basename(casePath)}：JSON 解析失败：${error.message}`);
    return 1;
  }

  let report;
  try {
    report = runCase(input);
  } catch (error) {
    console.error(`${basename(casePath)}：办理失败：${error.message}`);
    return 1;
  }

  const output = args.format === 'text' ? renderTextReport(report) : JSON.stringify(report, null, 2);
  if (args.out) {
    await writeFile(resolve(args.out), output, 'utf8');
    process.stdout.write(`报告已写入 ${resolve(args.out)}\n`);
  } else {
    process.stdout.write(output + (args.format === 'text' ? '\n' : '\n'));
  }

  // 领域错误（异常读数、拒收确认等）不阻断报告；但控制锚点失败时以非零退出提示
  if (report.controlVerification && report.controlVerification.allMatch === false) {
    console.error('警告：资料 control 对照锚点未全部匹配，详见报告 controlVerification。');
    return 2;
  }
  return 0;
}

const invokedDirectly = process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code ?? 0; }).catch((error) => {
    console.error(error.stack ?? error.message);
    process.exitCode = 1;
  });
}
