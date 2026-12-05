import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.svn', 'target', 'out', '.idea', '.vscode', 'coverage']);

/** 探测前后端子目录：package.json -> 前端；pom.xml / build.gradle -> 后端。 */
export async function detectProjects(root) {
  const result = { root, frontend: '', backend: '', candidates: [] };
  if (!root) return result;
  const dirs = ['', ...(await safeReaddir(root, { withFileTypes: true }))
    .filter(d => d.isDirectory() && !d.name.startsWith('.') && !SKIP_DIRS.has(d.name))
    .map(d => d.name)];
  for (const d of dirs) {
    const full = path.join(root, d);
    const isFe = await exists(path.join(full, 'package.json'));
    const isBe = (await exists(path.join(full, 'pom.xml')))
      || (await exists(path.join(full, 'build.gradle')))
      || (await exists(path.join(full, 'build.gradle.kts')));
    if (isFe || isBe) result.candidates.push({ dir: d || '(根目录)', isFe, isBe });
  }
  result.frontend = best(result.candidates.filter(c => c.isFe));
  result.backend = best(result.candidates.filter(c => c.isBe));
  return result;
}

/** 优先子目录，其次根目录。 */
function best(list) {
  if (!list.length) return '';
  return (list.find(c => c.dir !== '(根目录)') || list[0]).dir;
}

async function safeReaddir(p, opt) { try { return await readdir(p, opt); } catch { return []; } }
async function exists(p) { try { await stat(p); return true; } catch { return false; } }
