import type { AgentService } from "../../backend/agent-service";
import type { IpcGroupHandlers } from "./define-ipc-group";
import {
  parseProactivityAgent,
  parseProactivityDismiss,
  parseProactivityPreferences,
  parseProactivitySourceWatch,
  parseProactivityWatchSource,
} from "./proactivity-inputs";
import { scopedHandler } from "./scoped-handler";

interface ProactivityIpcDependencies {
  service: AgentService;
}

const remoteRefusal = () => {
  throw new Error("Proactivity is managed on the computer that runs this agent.");
};

export function proactivityIpcHandlers({ service }: ProactivityIpcDependencies): Pick<IpcGroupHandlers, "proactivity"> {
  return {
    proactivity: {
      snapshot: scopedHandler(parseProactivityAgent, {
        local: (agentId) => service.proactivitySnapshot(agentId),
        remote: remoteRefusal,
      }),
      setPreferences: scopedHandler(parseProactivityPreferences, {
        local: (input) => service.setProactivityPreferences(input.agentId, input),
        remote: remoteRefusal,
      }),
      setSourceWatch: scopedHandler(parseProactivitySourceWatch, {
        local: (input) => service.setProactivitySourceWatch(input.agentId, input.sourceId, input.watching),
        remote: remoteRefusal,
      }),
      watchSource: scopedHandler(parseProactivityWatchSource, {
        local: (input) => service.watchProactivitySource(input.agentId, input.kind, input.path),
        remote: remoteRefusal,
      }),
      dismiss: scopedHandler(parseProactivityDismiss, {
        local: (input) => service.dismissProactiveCandidate(input.agentId, input.candidateId, input.snoozeUntil),
        remote: remoteRefusal,
      }),
    },
  };
}
