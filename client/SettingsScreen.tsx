import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import {
  contextShareSettings,
  type ContextShareSettings,
} from "../shared/settings";

export function ContextShareSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(contextShareSettings);
  const toast = useToast();

  if (settings.status === "loading") {
    return <Loading />;
  }

  if (settings.status !== "ready") {
    return (
      <View style={{ flex: 1, padding: 16, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.statusDanger }}>
          Failed to load settings: {settings.error}
        </Text>
      </View>
    );
  }

  const values = settings.values;
  const revision = settings.revision;

  const update = async (patch: Partial<ContextShareSettings>) => {
    const ok = await settings.save({ ...values, ...patch }, revision);
    if (!ok && settings.saveError) {
      toast.error(settings.saveError);
    }
  };

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: 16, gap: 16 }}
    >
      <SettingsSection title="Identity & Defaults">
        <SettingsCard>
          <SettingsInput
            label="Display name"
            hint="Shown to peers when you share or collaborate on a conversation."
            initialValue={values.displayName}
            placeholder="Defaults to machine hostname"
            onChangeText={(displayName) => void update({ displayName })}
          />
          <SettingsSelect
            label="Default share mode"
            value={values.defaultMode}
            options={[
              { label: "Read-only (recommended)", value: "read" },
              { label: "Collaborate (read + send messages)", value: "collaborate" },
            ]}
            onValueChange={(defaultMode) => void update({ defaultMode })}
          />
          <SettingsSwitch
            label="Redact sensitive data by default"
            hint="Masks home paths, common API tokens, and raw tool outputs."
            value={values.defaultRedactSensitive}
            onValueChange={(defaultRedactSensitive) => void update({ defaultRedactSensitive })}
          />
          <SettingsSwitch
            label="Tag collaborator messages"
            hint="Prefixes incoming collaborate messages with [Shared message from Peer]."
            value={values.defaultTagPeerMessages}
            onValueChange={(defaultTagPeerMessages) => void update({ defaultTagPeerMessages })}
          />
          <SettingsSwitch
            label="Expose Agent Tools"
            hint="Lets local agents list, read, and collaborate on imported shared contexts."
            value={values.enableAgentTools}
            onValueChange={(enableAgentTools) => void update({ enableAgentTools })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Direct Network (LAN / Tailscale)">
        <SettingsCard>
          <SettingsSwitch
            label="Enable Direct WebSocket"
            hint="Allows zero-hop peer connections on LAN, Tailscale, or a reverse proxy."
            value={values.directEnabled}
            onValueChange={(directEnabled) => void update({ directEnabled })}
          />
          <SettingsInput
            label="Listen host"
            initialValue={values.listenHost}
            placeholder="0.0.0.0"
            onChangeText={(listenHost) =>
              void update({ listenHost: listenHost.trim() || "0.0.0.0" })
            }
          />
          <SettingsInput
            label="Listen port"
            hint="0 chooses an available ephemeral port automatically."
            initialValue={String(values.listenPort)}
            placeholder="0"
            onChangeText={(text) => {
              const num = Number.parseInt(text, 10);
              if (Number.isInteger(num) && num >= 0 && num <= 65535) {
                void update({ listenPort: num });
              }
            }}
          />
          <SettingsInput
            label="Public direct URL override"
            hint="Optional: e.g. ws://100.x.y.z:47777/ws (Tailscale) or wss://share.example.com/ws"
            initialValue={values.publicDirectUrl}
            placeholder="Auto-detect LAN IP"
            onChangeText={(publicDirectUrl) => void update({ publicDirectUrl })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="E2EE Relay (Cross-NAT)">
        <SettingsCard>
          <SettingsSwitch
            label="Enable E2EE Relay"
            hint="Connects across NAT without opening ports. All traffic is end-to-end encrypted."
            value={values.relayEnabled}
            onValueChange={(relayEnabled) => void update({ relayEnabled })}
          />
          <SettingsInput
            label="Relay endpoint"
            hint="Paseo-compatible Relay v2 host:port (default relay.paseo.sh:443 or self-hosted)."
            initialValue={values.relayEndpoint}
            placeholder="relay.paseo.sh:443"
            onChangeText={(relayEndpoint) =>
              void update({ relayEndpoint: relayEndpoint.trim() || "relay.paseo.sh:443" })
            }
          />
          <SettingsSwitch
            label="Use TLS (wss://)"
            value={values.relayUseTls}
            onValueChange={(relayUseTls) => void update({ relayUseTls })}
          />
          {settings.saveError ? (
            <SettingsRow label="Save error" error={settings.saveError} />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    </ScrollView>
  );
}
