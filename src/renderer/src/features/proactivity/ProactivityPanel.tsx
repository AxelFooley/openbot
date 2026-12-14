import type { ProactivitySnapshot } from "@openbot/contracts/ipc";
import { Button, Input, SwitchField, Text } from "@openbot/ui";
import { useText } from "@openbot/ui/text";
import { createSignal, For, Show } from "solid-js";

/**
 * Two panels in one place: the candidates waiting for this person, and the sources the agent watches.
 * It reads through the proactivity IPC group; every action is a host call, never a local guess.
 */
export function ProactivityPanel(props: { agentId: string }) {
  const { t, errorMessage } = useText();
  const [snapshot, setSnapshot] = createSignal<ProactivitySnapshot | null>(null);
  const [folder, setFolder] = createSignal("");
  const [problem, setProblem] = createSignal<string | null>(null);

  const load = async () => {
    try {
      setSnapshot(await window.openbot.proactivity.snapshot(props.agentId));
      setProblem(null);
    } catch (error) {
      setProblem(errorMessage(error, t("proactivity.loadFailed")));
    }
  };

  void load();

  const act = async (run: () => Promise<ProactivitySnapshot>, fallback: () => Promise<unknown>) => {
    try {
      setSnapshot(await run());
      setProblem(null);
    } catch (error) {
      setProblem(errorMessage(error, t("proactivity.loadFailed")));
      await fallback();
    }
  };

  const candidates = () => (snapshot()?.candidates ?? []).filter((item) => item.status !== "claimed").slice(0, 8);
  const sources = () => snapshot()?.sources ?? [];

  const metricsLine = (value: ProactivitySnapshot["metrics"]): string =>
    value.delivered > 0
      ? t("proactivity.metrics", {
          acted: value.acted,
          delivered: value.delivered,
          precision: Math.round((value.precision ?? 0) * 100),
        })
      : t("proactivity.metricsNoData");

  const statusLabel = (status: string): string => {
    switch (status) {
      case "ready":
        return t("proactivity.statusReady");
      case "delivered":
        return t("proactivity.statusDelivered");
      case "suppressed":
        return t("proactivity.statusSuppressed");
      case "dismissed":
        return t("proactivity.statusDismissed");
      case "expired":
        return t("proactivity.statusExpired");
      default:
        return t("proactivity.statusClaimed");
    }
  };

  return (
    <section class="agent-proactivity" aria-label={t("proactivity.title")}>
      <header class="agent-proactivity-header">
        <h3>{t("proactivity.title")}</h3>
        <Text tone="muted">{t("proactivity.description")}</Text>
      </header>

      <Show when={problem()}>{(message) => <Text tone="danger">{message()}</Text>}</Show>

      <Show when={snapshot()}>
        {(value) => (
          <>
            <div class="agent-proactivity-toggles">
              <SwitchField
                label={t("proactivity.enabled")}
                checked={value().preferences.enabled}
                onChange={(enabled) =>
                  void act(() => window.openbot.proactivity.setPreferences({ agentId: props.agentId, enabled }), load)
                }
              />
              <SwitchField
                label={t("proactivity.autoWatch")}
                checked={value().preferences.autoWatch}
                onChange={(autoWatch) =>
                  void act(() => window.openbot.proactivity.setPreferences({ agentId: props.agentId, autoWatch }), load)
                }
              />
              <SwitchField
                label={t("proactivity.push")}
                checked={value().preferences.pushEnabled}
                onChange={(pushEnabled) =>
                  void act(
                    () => window.openbot.proactivity.setPreferences({ agentId: props.agentId, pushEnabled }),
                    load,
                  )
                }
              />
            </div>

            <Text tone="muted">{metricsLine(value().metrics)}</Text>

            <h4>{t("proactivity.candidates")}</h4>
            <Show when={candidates().length > 0} fallback={<Text tone="muted">{t("proactivity.empty")}</Text>}>
              <ul class="agent-proactivity-list">
                <For each={candidates()}>
                  {(candidate) => (
                    <li class="agent-proactivity-item">
                      <div>
                        <Text>{candidate.title}</Text>
                        <Text tone="muted">
                          {candidate.summary} {statusLabel(candidate.status)} · {candidate.score}
                        </Text>
                      </div>
                      <div class="agent-proactivity-actions">
                        <Button
                          variant="ghost"
                          onClick={() =>
                            void act(
                              () =>
                                window.openbot.proactivity.dismiss({
                                  agentId: props.agentId,
                                  candidateId: candidate.candidateId,
                                  snoozeUntil: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
                                }),
                              load,
                            )
                          }
                        >
                          {t("proactivity.snooze")}
                        </Button>
                        <Button
                          variant="ghost"
                          onClick={() =>
                            void act(
                              () =>
                                window.openbot.proactivity.dismiss({
                                  agentId: props.agentId,
                                  candidateId: candidate.candidateId,
                                }),
                              load,
                            )
                          }
                        >
                          {t("proactivity.dismiss")}
                        </Button>
                      </div>
                    </li>
                  )}
                </For>
              </ul>
            </Show>

            <h4>{t("proactivity.sources")}</h4>
            <Show when={sources().length > 0} fallback={<Text tone="muted">{t("proactivity.sourcesEmpty")}</Text>}>
              <ul class="agent-proactivity-list">
                <For each={sources()}>
                  {(source) => (
                    <li class="agent-proactivity-item">
                      <div>
                        <Text>{source.kind}</Text>
                        <Text tone="muted">
                          {source.lastPolledAt
                            ? t("proactivity.lastPoll", { time: source.lastPolledAt })
                            : t("proactivity.neverRead")}
                        </Text>
                        <Show when={source.lastError}>
                          {(message) => (
                            <Text tone="danger">{t("proactivity.sourceError", { message: message() })}</Text>
                          )}
                        </Show>
                      </div>
                      <SwitchField
                        label={source.watching ? t("proactivity.watching") : t("proactivity.notWatching")}
                        checked={source.watching}
                        onChange={(watching) =>
                          void act(
                            () =>
                              window.openbot.proactivity
                                .setSourceWatch({ agentId: props.agentId, sourceId: source.sourceId, watching })
                                .then(() => window.openbot.proactivity.snapshot(props.agentId)),
                            load,
                          )
                        }
                      />
                    </li>
                  )}
                </For>
              </ul>
            </Show>

            <div class="agent-proactivity-watch">
              <Input
                aria-label={t("proactivity.watchFolder")}
                placeholder={t("proactivity.watchFolderPlaceholder")}
                value={folder()}
                onInput={(event) => setFolder(event.currentTarget.value)}
              />
              <Button
                disabled={!folder().trim()}
                onClick={() => {
                  const path = folder().trim();
                  if (!path) return;
                  void act(
                    () =>
                      window.openbot.proactivity
                        .watchSource({ agentId: props.agentId, kind: "folder", path })
                        .then(() => window.openbot.proactivity.snapshot(props.agentId)),
                    load,
                  );
                  setFolder("");
                }}
              >
                {t("proactivity.watch")}
              </Button>
            </div>

            <Show when={value().quietReasons.length > 0}>
              <h4>{t("proactivity.quiet")}</h4>
              <ul class="agent-proactivity-list">
                <For each={value().quietReasons}>
                  {(entry) => (
                    <li class="agent-proactivity-quiet">
                      <Text tone="muted">
                        {entry.reason} · {entry.claimedAt}
                      </Text>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}
