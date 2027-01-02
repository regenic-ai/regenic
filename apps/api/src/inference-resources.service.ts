import { Inject, Injectable } from "@nestjs/common";
import type { AgentInferenceSource, ChannelDriver } from "@regenic/connector-contract";
import { ChannelDriverRegistry, executorConfigText } from "@regenic/domain";
import type { Host } from "@regenic/plugin-host";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { runInferencePreview, type Resource } from "./inference-preview";

function billingMode(value: unknown): value is Resource["billing"] {
  return value === "paid" || value === "included";
}

function supportsInference(driver: ChannelDriver): driver is ChannelDriver & AgentInferenceSource {
  return "inferenceCapacity" in driver && typeof driver.inferenceCapacity === "function" &&
    "inferenceBilling" in driver && billingMode(driver.inferenceBilling);
}

// Build from existing host bindings only. No mounts, discovery calls or credential reads.
async function agents(host: Host, org: string, drivers: ChannelDriverRegistry, ids?: ReadonlySet<string>) {
  const store = host.get("authority");
  const [rows, installs] = await Promise.all([store.listExecutorInstallations(org), store.listInstallations(org)]);
  const resources: Resource[] = [];
  for (const row of rows) {
    if (ids && !ids.has("agent:" + row.id)) continue;
    if (row.org_id !== org || row.kind !== "local_connector" || row.status !== "enabled") continue;
    const pin = executorConfigText(row.config, "installation_id");
    const install = installs.find(item => item.id === pin && item.org_id === org);
    if (!install || install.status !== "enabled" || install.plugin_mark) continue;
    const driver = drivers.get(install.connector_type);
    if (!driver || !supportsInference(driver) || !driver.capabilities(install).execute ||
        !host.get("executors").get(row.id)?.capabilities().start) continue;
    resources.push({
      id: "agent:" + row.id, kind: "agent", label: row.name, billing: driver.inferenceBilling,
      read: model => driver.inferenceCapacity(install, model),
    });
  }
  return resources;
}

function modelApi(host: Host): Resource[] {
  const provider = host.get("model");
  const model = provider.inferenceModel;
  if (model && provider.inferenceCapacity && billingMode(provider.inferenceBilling)) return [{
    id: "api", kind: "api", label: model, billing: provider.inferenceBilling,
    async read(name) {
      if (model !== name) return { access: "denied", requests: null };
      return provider.inferenceCapacity!();
    },
  }];
  return [];
}

@Injectable()
export class InferenceResourcesService {
  constructor(
    @Inject(PersonalRuntimeService) private readonly runtime: PersonalRuntimeService,
    @Inject(ChannelDriverRegistry) private readonly drivers: ChannelDriverRegistry,
  ) {}

  async inferenceOptions() {
    const resources = await this.resources(this.runtime.orgId());
    return resources.map(({ id, label, kind, billing }) => ({ id, label, kind, billing }));
  }

  previewInference(body: unknown) {
    const org = this.runtime.orgId();
    return runInferencePreview(org, body, ids => this.resources(org, ids));
  }

  private async resources(org: string, ids?: ReadonlySet<string>) {
    const host = this.runtime.requireHost();
    const selected = !ids || [...ids].some(id => id.startsWith("agent:"))
      ? await agents(host, org, this.drivers, ids) : [];
    return !ids || ids.has("api") ? selected.concat(modelApi(host)) : selected;
  }
}
