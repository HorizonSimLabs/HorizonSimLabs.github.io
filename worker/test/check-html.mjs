/**
 * 检查 HTML 里所有内联 <script> 的语法，以及引用的本地资源是否存在。
 * 跑法：node worker/test/check-html.mjs
 * （避免改完页面后因为一个反斜杠 / 少个括号整段脚本挂掉，而页面还以为是 200）
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import vm from 'node:vm';

const ROOT = resolve(import.meta.dirname, '..', '..');

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === '.wrangler') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (name.endsWith('.html')) out.push(p);
  }
  return out;
}

const files = walk(ROOT);
let bad = 0;
let checked = 0;

for (const file of files) {
  const html = readFileSync(file, 'utf8');
  const rel = file.slice(ROOT.length + 1);

  // 1) 内联脚本语法
  const re = /<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  let idx = 0;
  while ((m = re.exec(html))) {
    idx += 1;
    const attrs = m[1] || '';
    if (/type\s*=\s*["'](?:application\/(?:ld\+)?json|text\/template)["']/i.test(attrs)) continue;
    const code = m[2];
    if (!code.trim()) continue;
    checked += 1;
    try {
      // 只做语法解析，不执行
      new vm.Script(code, { filename: `${rel}#script${idx}` });
    } catch (e) {
      bad += 1;
      console.log(`✗ ${rel} 第 ${idx} 段内联脚本语法错误：${e.message}`);
    }
  }

  // 2) 本地资源是否存在（href/src 指向本地的）
  const refRe = /(?:src|href)\s*=\s*["']([^"'${}]+)["']/gi;
  let r;
  while ((r = refRe.exec(html))) {
    let target = r[1].trim();
    if (!target || /^(https?:|mailto:|tel:|data:|javascript:|#|\/\/)/i.test(target)) continue;
    target = target.split('?')[0].split('#')[0];
    if (!target || /\/$/.test(target)) continue;   // 目录形式（./image/）在运行时才有意义
    const abs = resolve(dirname(file), target);
    if (!existsSync(abs)) {
      bad += 1;
      console.log(`✗ ${rel} 引用了不存在的文件：${r[1]}`);
    }
  }
}

console.log(`\n检查了 ${files.length} 个 HTML 文件、${checked} 段内联脚本`);
if (bad) {
  console.log(`发现 ${bad} 个问题`);
  process.exit(1);
}
console.log('全部通过 ✅');
