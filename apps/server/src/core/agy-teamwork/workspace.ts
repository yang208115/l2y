import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TeamworkAgentNode, TeamworkFilePreview, TeamworkWorkspaceFile } from '@l2y/shared';
import { AGY_UUID_RE, isInsideDir, readRange, safeRealDir, safeRealFileInside } from './io.js';
import { getTopology } from './topology.js';

const MAX_WORKSPACE_FILES = 100;
const MAX_WORKSPACE_FILE_BYTES = 512 * 1024;

async function findCoordinatorDirs(realBrainRoot: string, agents: readonly TeamworkAgentNode[]): Promise<Array<{ convId: string; teamworkDir: string }>> {
  const candidates = agents.filter((a) => a.typeName === 'teamwork');
  const ordered = candidates.length > 0 ? candidates : agents.filter((a) => a.depth === 1);
  const dirs: Array<{ convId: string; teamworkDir: string }> = [];
  for (const node of ordered) {
    const nodeReal = await safeRealDir(path.join(realBrainRoot, node.conversationId));
    if (!nodeReal || !isInsideDir(realBrainRoot, nodeReal)) continue;
    const candidate = path.join(nodeReal, 'scratch', '.agents', 'teamwork');
    const realTeamworkDir = await safeRealDir(candidate);
    if (realTeamworkDir && isInsideDir(nodeReal, realTeamworkDir)) {
      dirs.push({ convId: node.conversationId, teamworkDir: realTeamworkDir });
    }
  }
  return dirs;
}

export async function scanWorkspaceFiles(realBrainRoot: string, agents: readonly TeamworkAgentNode[]): Promise<TeamworkWorkspaceFile[]> {
  const files: TeamworkWorkspaceFile[] = [];
  const coordDirs = await findCoordinatorDirs(realBrainRoot, agents);

  for (const { convId, teamworkDir } of coordDirs) {
    const stack: string[] = [teamworkDir];
    while (stack.length > 0 && files.length < MAX_WORKSPACE_FILES) {
      const currentDir = stack.pop()!;
      let entries: Dirent[];
      try {
        entries = await fs.readdir(currentDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (files.length >= MAX_WORKSPACE_FILES) break;
        const full = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          const realSub = await safeRealDir(full);
          if (realSub && isInsideDir(teamworkDir, realSub)) {
            stack.push(realSub);
          }
        } else if (entry.isFile()) {
          const realFile = await safeRealFileInside(teamworkDir, full);
          if (!realFile) continue;
          const rel = path.relative(teamworkDir, realFile.path).split(path.sep).join('/');
          files.push({
            relativePath: rel,
            byteSize: realFile.size,
            updatedAt: Math.round(realFile.mtimeMs),
            ownerConversationId: convId,
          });
        }
      }
    }
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return files;
}

export async function readTeamworkWorkspaceFile(
  agyHomeDir: string,
  rootSessionId: string | undefined,
  relativePath: string,
): Promise<TeamworkFilePreview | null> {
  if (!rootSessionId || !AGY_UUID_RE.test(rootSessionId)) return null;
  if (!relativePath || relativePath.includes('\0')) return null;
  const normalized = path.posix.normalize(relativePath.replace(/\\/g, '/')).replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized.startsWith('..') || path.isAbsolute(normalized)) {
    return null;
  }

  const topo = await getTopology(agyHomeDir, rootSessionId);
  if (!topo) return null;
  const { realBrainRoot } = topo;

  for (const { teamworkDir } of await findCoordinatorDirs(realBrainRoot, topo.agents)) {
    const candidate = path.join(teamworkDir, ...normalized.split('/'));
    const realFile = await safeRealFileInside(teamworkDir, candidate);
    if (!realFile) continue;

    try {
      const buf = await readRange(realFile, Math.min(realFile.size, MAX_WORKSPACE_FILE_BYTES));
      if (buf.subarray(0, 4096).includes(0)) return null;
      return {
        relativePath: normalized,
        content: buf.toString('utf8'),
        byteSize: realFile.size,
        truncated: realFile.size > MAX_WORKSPACE_FILE_BYTES,
      };
    } catch {
      return null;
    }
  }
  return null;
}
