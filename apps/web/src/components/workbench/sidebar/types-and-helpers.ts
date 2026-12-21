import type {
  AgentKind,
  AgyCapabilities,
  Artifact,
  BtwState,
  ChatMessage,
  CodexCapabilities,
  LiveSpeedReading,
  Persona,
  ResolvedPluginPanel,
  Room,
  StreamingDraft,
  TeamworkSnapshot,
} from '@l2y/shared';
import type { WorkbenchFilePayload } from '../../../api/client.js';
import type { ParsedLocalFileUrl } from '../../../localFileUrl.js';
import type { LocalFilePreviewOutcome } from '../../MarkdownContent.js';
import type { WorkbenchTabKind } from '../registry.js';

export interface WorkbenchTab {
  id: string;
  kind: WorkbenchTabKind;
  title: string;
  btwThreadId?: string;
  roomId?: string;
}

export const WIDTH_STORAGE_KEY = 'l2y.workbench.width';
export const DEFAULT_WIDTH = 560;
export const MIN_WIDTH = 380;
export const MAX_WIDTH_RATIO = 0.78;

export function readStoredWidth(): number {
  try {
    const val = Number(localStorage.getItem(WIDTH_STORAGE_KEY));
    if (Number.isFinite(val) && val >= MIN_WIDTH) return val;
  } catch {
    /* Ignore storage access errors. */
  }
  return DEFAULT_WIDTH;
}

let nextTabCounter = 1;
export function makeTabId(): string {
  return `wb-tab-${nextTabCounter++}`;
}

export function isDomTabRendered(isSingleLauncher: boolean): boolean {
  return !isSingleLauncher;
}

export interface WorkbenchOpenRequest {
  seq: number;
  kind: WorkbenchTabKind;
  filePath?: string;
  line?: number;
  endLine?: number;
  payload?: WorkbenchFilePayload;
  btwThreadId?: string;
  artifactId?: string;
  teamworkAgentId?: string;
  title?: string;
}

export interface WorkbenchSidebarProps {
  open: boolean;
  maximized: boolean;
  room?: Room;
  roomId?: string;
  workspacePath: string;
  dark: boolean;
  refreshKey?: number;
  messages: ChatMessage[];
  streaming: StreamingDraft | null;
  artifacts: Artifact[];
  btwThreads?: readonly BtwState[];
  teamwork?: TeamworkSnapshot | null;
  selectedAgent?: AgentKind;
  persona?: Persona;
  agyCaps?: AgyCapabilities;
  codexCaps?: CodexCapabilities;
  liveSpeed?: LiveSpeedReading | null;
  pluginPanels?: readonly ResolvedPluginPanel[];
  openRequest?: WorkbenchOpenRequest | null;
  onToggleMaximize: () => void;
  onClose: () => void;
  onBindWorkspace: () => void;
  onSendArtifactToAgent?: (artifact: Artifact, targetAgent?: AgentKind) => void;
  onOpenPluginSettings?: () => void;
  onRefreshTeamwork?: () => Promise<void>;
  onStopTeamworkSession?: () => Promise<void>;
  onAskBtw?: (question: string, targetAgent: AgentKind, threadId?: string) => Promise<BtwState>;
  onCancelBtw?: (threadId: string) => Promise<void>;
  onDismissBtw?: (threadId: string) => Promise<void>;
  onPromoteBtw?: (threadId: string) => Promise<void>;
  onShowAnchor?: (messageId: string) => void;
  onInsertToMainChat?: (text: string, agent: AgentKind) => void;
  onPreviewLocalFile?: (file: ParsedLocalFileUrl) => Promise<LocalFilePreviewOutcome>;
}
