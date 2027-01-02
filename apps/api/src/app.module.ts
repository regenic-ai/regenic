import { InferenceResourcesService } from "./inference-resources.service";
import { Module } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import { PluginMutationInterceptor } from "./plugin-mutation.interceptor";
import {
  ChannelDriverRegistry,
  LocalExecutorPluginRegistry,
} from "@regenic/domain";
import {
  createChannelDriverRegistry,
  createExecutorPluginRegistry,
} from "./channel-plugins";
import { DshApiController } from "./dsh-api.controller";
import { DshApiService } from "./dsh-api.service";
import { HealthController } from "./health.controller";
import { PersonalApiKeyService } from "./personal-api-key.service";
import { PersonalConnectController } from "./personal-connect.controller";
import { PersonalConnectorService } from "./personal-connector.service";
import { PersonalApiGuard } from "./personal-api.guard";
import { PersonalPairingService } from "./personal-pairing.service";
import { PersonalContextController } from "./personal-context.controller";
import { PersonalAgentContextController } from "./personal-agent-context.controller";
import { PersonalAgentContextAccessService } from "./personal-agent-context-access.service";
import { ScheduleCommandService } from "./schedule-command.service";
import { ScheduleOperationService } from "./schedule-operation.service";
import { ScheduleQueryService } from "./schedule-query.service";
import { ScheduleToolService } from "./schedule-tool.service";
import { ClientToolService } from "./client-tool.service";
import { PersonalContextService } from "./personal-context.service";
import { PersonalSearchAnswerService } from "./personal-search-answer.service";
import { PersonalConversationLabelsService } from "./personal-conversation-labels.service";
import { PersonalConversationContextService } from "./personal-conversation-context.service";
import { PersonalContextProjectionService } from "./personal-context-projection.service";
import { PersonalController } from "./personal.controller";
import { PersonalInboxService } from "./personal-inbox.service";
import { PersonalForwardService } from "./personal-forward.service";
import { PersonalReplyService } from "./personal-reply.service";
import { PersonalAddressService } from "./personal-address.service";
import { KernelRuntimeService } from "./kernel-runtime.service";
import { PersonalRuntimeService } from "./personal-runtime.service";
import { PersonalPluginService } from "./personal-plugin.service";
import { PersonalConnectorImportService } from "./personal-connector-import.service";
import { PersonalEventsService } from "./personal-events.service";
import { ConnectorMarketService } from "./connector-market.service";
import { PersonalExecutorService } from "./personal-executor.service";
import { PersonalWorkService } from "./personal-work.service";
import { PersonalStoreMaintenanceService } from "./personal-store-maintenance.service";
import { AppHostService } from "./app-host.service";
import { ExtensionRegistry } from "./extension-registry";
import { ExtensionFeedService } from "./extension-feed.service";
import { ExtensionFeedController } from "./extension-feed.controller";
import { ExtensionSourcesController } from "./extension-sources.controller";
import { ExtensionAdminController } from "./extension-admin.controller";
import { AppPageProxyController } from "./app-page-proxy.controller";
import { PluginAdminController, PluginStateController } from "./plugin-admin.controller";
import { PluginLoadBaseline } from "./plugin-load-baseline";
import { PluginApplyRequestGate } from "./plugin-apply-request-gate";
import { PLUGIN_APPLY_RUNTIME } from "./plugin-apply-runtime";
import { PersonalPluginApplyRuntime } from "./personal-plugin-apply-runtime";
import { PluginApplyService } from "./plugin-apply.service";
import { PluginMarketService } from "./plugin-market.service";

@Module({
  controllers: [
    HealthController,
    PersonalConnectController,
    DshApiController,
    PersonalController,
    PersonalContextController,
    PersonalAgentContextController,
    ExtensionFeedController,
    ExtensionSourcesController,
    ExtensionAdminController,
    AppPageProxyController,
    PluginStateController,
    PluginAdminController,
  ],
  providers: [
    DshApiService,
    PersonalApiKeyService,
    PersonalPairingService,
    KernelRuntimeService,
    PersonalRuntimeService,
    PersonalContextService,
    PersonalAgentContextAccessService,
    ScheduleOperationService,
    ScheduleQueryService,
    ScheduleCommandService,
    ScheduleToolService,
    ClientToolService,
    PersonalSearchAnswerService,
    PersonalConversationLabelsService,
    PersonalConversationContextService,
    PersonalContextProjectionService,
    PersonalInboxService,
    PersonalReplyService,
    PersonalAddressService,
    PersonalForwardService,
    PersonalWorkService,
    PersonalStoreMaintenanceService,
    PersonalExecutorService,
    InferenceResourcesService,
    PersonalConnectorService,
    PersonalEventsService,
    PersonalApiGuard,
    PersonalConnectorImportService,
    PersonalPluginService,
    AppHostService,
    ConnectorMarketService,
    PluginMarketService,
    PluginApplyService,
    { provide: APP_INTERCEPTOR, useClass: PluginMutationInterceptor },
    PluginApplyRequestGate,
    PluginLoadBaseline,
    { provide: PLUGIN_APPLY_RUNTIME, useClass: PersonalPluginApplyRuntime },
    ExtensionRegistry,
    ExtensionFeedService,
    {
      provide: ChannelDriverRegistry,
      useFactory: () => createChannelDriverRegistry(),
    },
    {
      provide: LocalExecutorPluginRegistry,
      useFactory: () => createExecutorPluginRegistry(),
    },
  ],
})
export class AppModule {}
