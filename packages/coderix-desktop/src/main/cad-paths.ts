/**
 * CAD paths — resolve the cad plugin source locations reused by the "apps"
 * integration: the viewer runtime (for spawning the 3D viewer) and the Python
 * interpreter (for running the cad skill scripts).
 *
 * Primary source is the registered `cad` plugin dir (listed in
 * `~/.coderix/plugin-registry.json`, checked out under the agentstation hub at
 * `~/Documents/codeagent/agentstudio-hub/plugins/cad`). The hub checkout is the
 * fallback when nothing is registered yet.
 *
 * Resolution order: registry → `CAD_HARNESS_PATH` env → hub checkout.
 *
 * The two layouts differ:
 *   plugin:  <root>/skills, <root>/.env
 *   legacy:  <root>/claude_dir/skills, <root>/.env
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { readPluginRegistry } from '../../../../packages/coderix-core/src/plugins/registry.js';
import { hubPluginDir, readPluginEnvValue } from './plugin-paths.js';

/** The default hub checkout of the cad plugin (`…/plugins/cad`). */
function hubRoot(): string {
  return hubPluginDir('cad');
}

/**
 * The cad plugin root: registered plugin first, then explicit override, then hub.
 * The plugin dir was renamed `cad-harness` → `cad`; accept either the registry
 * name or the directory basename, and ignore stale registry entries that point
 * at a directory that no longer exists (so a renamed checkout still resolves).
 */
export function resolveCadHarnessRoot(): string {
  for (const entry of readPluginRegistry()) {
    const base = path.basename(entry.path);
    const isCad = entry.name === 'cad' || entry.name === 'cad-harness' || base === 'cad' || base === 'cad-harness';
    if (isCad && existsSync(entry.path)) return entry.path;
  }
  const override = process.env.CAD_HARNESS_PATH?.trim();
  if (override) return override;
  return hubRoot();
}

/** True when the root uses the plugin layout (`skills/`) vs legacy (`claude_dir/skills/`). */
function isPluginLayout(root: string): boolean {
  return existsSync(path.join(root, 'skills')) && !existsSync(path.join(root, 'claude_dir'));
}

function skillsRoot(root: string): string {
  return isPluginLayout(root) ? path.join(root, 'skills') : path.join(root, 'claude_dir', 'skills');
}

/** The cad plugin's vendored skills root — every skill is a subdir of it. */
export function resolveCadSkillsRoot(): string {
  return skillsRoot(resolveCadHarnessRoot());
}

/** The cad plugin's vendored `cad` skill (SKILL.md + scripts). */
export function resolveCadSkillDir(): string {
  return path.join(resolveCadSkillsRoot(), 'cad');
}

/** The cad plugin's vendored `cad-viewer` skill (the 3D viewer runtime). */
export function resolveCadViewerDir(): string {
  return path.join(resolveCadSkillsRoot(), 'cad-viewer');
}

/** The scripts/viewer package dir the viewer is launched from. */
export function resolveCadViewerScriptDir(): string {
  return path.join(resolveCadViewerDir(), 'scripts', 'viewer');
}

/**
 * Python interpreter with build123d/OCP/cadgen installed. Prefers an explicit
 * `CAD_PYTHON` env var, then the value recorded in the harness `.env`.
 * Empty string means "let the viewer auto-discover" (the shim does venv +
 * system discovery itself).
 */
export function resolveCadPython(): string {
  const fromEnv = process.env.CAD_PYTHON?.trim();
  if (fromEnv) return fromEnv;
  return readPluginEnvValue(resolveCadHarnessRoot(), 'CAD_PYTHON');
}
