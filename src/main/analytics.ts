import type { AgentEvent, AgentSummary, CentralAuthUser } from "@openbot/contracts/ipc";
import { Effect } from "effect";
import type { CreditMediaReport } from "../backend/agent/credit-media-tools";
import type { FailureSignal } from "../backend/agent/failure-signal";
import type { ToolUsageSignal } from "../backend/agent/thread-items";
import type { TurnTiming } from "../backend/agent/turn-lifecycle";
import type { AgentContextCompactionReport } from "../backend/agent-service";
import type { BrowserSiteVisit } from "../backend/browser-host";
import type { TurnModelUsage } from "../backend/database/agent-usage";
import type { WorkflowRunEnd } from "../backend/workflows/workflows";
import type { AnalyticsOperationFailure } from "./analytics-effects";
import type { ProviderAuthKind } from "./analytics-provider-auth";
import type { WebhookDeliveryReport } from "./host-events-service";
import type { RemoteConnectSummary } from "./remote-connect-trace";
import type { MainLoopStallProfile } from "./resource-monitor";
import type { ResourceProperties } from "./resource-summary";
import type { UncleanExitProperties } from "./run-marker";
import type { StartupProperties } from "./startup-timing";

type AnalyticsIdentity = Pick<CentralAuthUser, "id" | "email">;
type HostOpenPanelProperty = string | number | boolean | null;

export interface HostOpenPanelClient {
  setGlobalProperties(properties: Record<string, HostOpenPanelProperty>): void;
  track(name: string, properties?: Record<string, HostOpenPanelProperty>): Promise<void>;
  identify(payload: Record<string, HostOpenPanelProperty>): Promise<void>;
  clear(): void;
}

export interface HostAnalyticsOptions {
  enabled: boolean;
  trackingEnabled?: boolean;
  appVersion: string;
  platform: "darwin" | "win32" | "linux";
  resolveOwner: () => AnalyticsIdentity | null;
  resolveAgent: (agentId: string) => AgentSummary | null;
  resolveProviderAuth?: (agent: AgentSummary) => ProviderAuthKind;
  resolveTurnUsage?: (agentId: string, turnId: string, since: string) => readonly TurnModelUsage[];
  resolveTurnTiming?: (turnId: string) => TurnTiming | null;
  resolveMcpServer?: (name: string) => { slug: string | null } | null;
  resolveRoutineRun?: (agentId: string, routineId: string, runId: string) => AnalyticsRoutineRun | null;
  resolveInventory?: () => Effect.Effect<AnalyticsInventory, AnalyticsOperationFailure>;
  inventoryDay?: AnalyticsInventoryDayStore;
  resources?: AnalyticsResourceSource;
  uncleanExit?: UncleanExitProperties | null;
}

export interface AnalyticsResourceSource {
  previousDay(): { day: string; properties: ResourceProperties } | null;
  clearPreviousDay(day: string): Effect.Effect<void, AnalyticsOperationFailure>;
}

interface AnalyticsRoutineRun {
  runKind: "scheduled" | "manual";
  runSource: string | null;
  triggerType: string;
}

interface AnalyticsInventory {
  agentCount: number;
  enabledRoutineCount: number;
  enabledWebhookRoutineCount: number;
  webhookRouteCount: number;
  workflowCount: number;
  customMcpServerCount: number;
  plugins: string[];
  curatedSkills: string[];
  curatedAgents: string[];
  localSkillCount: number;
  communitySkillCount: number;
  providers: string[];
  computerUseEnabled: boolean;
}

export interface AnalyticsInventoryDayStore {
  read(): Effect.Effect<string | "missing" | "malformed", AnalyticsOperationFailure>;
  write(day: string): Effect.Effect<void, AnalyticsOperationFailure>;
}

export class HostAnalytics {
  constructor(_options: HostAnalyticsOptions, _createClient?: unknown) {}

  handleAgentEvent(_event: AgentEvent): void {}

  handleStartup(_properties: StartupProperties): void {}

  handleMainLoopProfile(_profile: MainLoopStallProfile): void {}

  handleRemoteConnect(_summary: RemoteConnectSummary): void {}

  handleFailure(_failure: FailureSignal): void {}

  handleToolUsage(_usage: ToolUsageSignal): void {}

  handleWorkflowRun(_end: WorkflowRunEnd): void {}

  handleContextCompaction(_report: AgentContextCompactionReport): void {}

  handleCreditMedia(_report: CreditMediaReport): void {}

  handleWebhookDelivery(_report: WebhookDeliveryReport): void {}

  handleSiteVisit(_visit: BrowserSiteVisit): void {}

  flushPending(): void {}

  clear(): void {}

  setTrackingEnabled(_enabled: boolean): void {}

  checkResources(): void {}

  close(): Effect.Effect<void> {
    return Effect.void;
  }
}
