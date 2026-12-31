import { Inject, Injectable } from "@nestjs/common";
import { PersonalConnectorError } from "./personal-connector.service";
import { PersonalInboxService } from "./personal-inbox.service";
import { loadReplyRecovery } from "./personal-reply-recovery";
import { PersonalReplyService } from "./personal-reply.service";
import { PersonalRuntimeService } from "./personal-runtime.service";

export interface AddressAccepts {
  text: true;
  attachments: false;
  structured: null;
}

export interface AddressView {
  id: string;
  label: string;
  accepts: AddressAccepts;
}

export interface AddressReceipt {
  client_request_id: string;
  address_id: string;
  status: "accepted" | "rejected" | "checking" | "missing";
  code?: string;
  external_id?: string;
}

const TEXT_ONLY: AddressAccepts = { text: true, attachments: false, structured: null };
const ADDRESS_DIRECTORY_LIMIT = 50;

/**
 * Platform-neutral writable addresses. Callers see an opaque id, a display
 * name, and the formats that address accepts. Sending reuses the durable
 * reply idempotency key.
 */
@Injectable()
export class PersonalAddressService {
  constructor(
    @Inject(PersonalInboxService)
    private readonly inbox: PersonalInboxService,
    @Inject(PersonalReplyService)
    private readonly replies: PersonalReplyService,
    @Inject(PersonalRuntimeService)
    private readonly runtime: PersonalRuntimeService,
  ) {}

  async list(): Promise<{ addresses: AddressView[] }> {
    const rows = await this.inbox.searchConversationDirectory({
      list: "shown",
      uncapped: true,
    });
    return {
      addresses: rows
        .filter((row) => row.can_send && !row.hidden)
        .slice(0, ADDRESS_DIRECTORY_LIMIT)
        .map((row) => ({
          id: row.id,
          label: displayLabel(row.id, row.label),
          accepts: TEXT_ONLY,
        })),
    };
  }

  async send(input: {
    address_id?: string;
    client_request_id?: string;
    body?: string;
    payload?: unknown;
  }): Promise<AddressReceipt> {
    const addressId = required(input.address_id, "address_id");
    const clientRequestId = required(input.client_request_id, "client_request_id");
    const body = typeof input.body === "string" ? input.body.trim() : "";
    if (!body || body.length > 20000) {
      throw new PersonalConnectorError("invalid_message", "body is required", 400);
    }
    if (input.payload !== undefined && input.payload !== null) {
      throw new PersonalConnectorError("format_unsupported", "This address accepts text only", 422, undefined, {
        field: "payload",
      });
    }

    const prior = await this.attempt(clientRequestId);
    if (prior) {
      if (prior.thread_id !== addressId) {
        throw new PersonalConnectorError(
          "request_conflict",
          "client_request_id was already used for another address",
          409,
        );
      }
      const same = await this.assertSameBody(prior.recovery_hash, body);
      if (same === "checking") {
        return {
          client_request_id: clientRequestId,
          address_id: addressId,
          status: "checking",
          code: "send_recovery_unavailable",
        };
      }
      // A definite rejection with no delivery evidence may be retried with the same id.
      if (prior.status !== "rejected" || hasDeliveryEvidence(prior)) {
        return this.fromAttempt(prior, clientRequestId);
      }
    }

    const directory = await this.inbox.searchConversationDirectory({
      thread_id: addressId,
      list: "shown",
      limit: 1,
    });
    const address = directory.find((row) => row.id === addressId);
    if (!address?.can_send || address.hidden) {
      return {
        client_request_id: clientRequestId,
        address_id: addressId,
        status: "rejected",
        code: "address_unavailable",
      };
    }

    try {
      const sent = await this.replies.send({
        thread_id: addressId,
        text: body,
        client_request_id: clientRequestId,
      });
      return {
        client_request_id: clientRequestId,
        address_id: addressId,
        status: "accepted",
        ...(sent.item?.event.id ? { external_id: sent.item.event.id } : {}),
      };
    } catch (error) {
      if (!(error instanceof PersonalConnectorError)) throw error;
      if (
        (error.code === "invalid_reply" || error.code === "request_conflict") &&
        error.httpStatus === 409
      ) {
        throw new PersonalConnectorError("request_conflict", error.message, 409);
      }
      // Prefer the durable attempt over the thrown code. A new uncertain
      // reply code must not look like a definite rejection.
      const current = await this.attempt(clientRequestId);
      if (current) return this.fromAttempt(current, clientRequestId);
      if (
        error.httpStatus === 501 ||
        (error.httpStatus >= 400 && error.httpStatus < 500 && error.httpStatus !== 409)
      ) {
        return {
          client_request_id: clientRequestId,
          address_id: addressId,
          status: "rejected",
          code: error.code,
        };
      }
      return {
        client_request_id: clientRequestId,
        address_id: addressId,
        status: "checking",
        code: error.code,
      };
    }
  }

  async receipt(clientRequestId: string): Promise<AddressReceipt> {
    const id = required(clientRequestId, "client_request_id");
    const prior = await this.attempt(id);
    if (!prior) return { client_request_id: id, address_id: "", status: "missing" };
    return this.fromAttempt(prior, id);
  }

  private async fromAttempt(
    prior: {
      thread_id: string;
      status: string;
      event_id?: string;
    },
    clientRequestId: string,
  ): Promise<AddressReceipt> {
    if (prior.status === "accepted" || prior.status === "sent") {
      return {
        client_request_id: clientRequestId,
        address_id: prior.thread_id,
        status: "accepted",
        ...(prior.event_id ? { external_id: prior.event_id } : {}),
      };
    }
    if (prior.status === "rejected") {
      return {
        client_request_id: clientRequestId,
        address_id: prior.thread_id,
        status: "rejected",
        code: "send_failed",
      };
    }
    return {
      client_request_id: clientRequestId,
      address_id: prior.thread_id,
      status: "checking",
    };
  }

  private async assertSameBody(recoveryHash: string | undefined, body: string): Promise<"ok" | "checking"> {
    if (!recoveryHash) return "ok";
    try {
      const batch = await loadReplyRecovery(
        this.runtime.requireHost().get("blobs"),
        recoveryHash,
        this.runtime.orgId(),
      );
      const stored = bodyText(batch.records[0]?.content);
      if (stored !== null && stored !== body) {
        throw new PersonalConnectorError(
          "request_conflict",
          "client_request_id was already used with different content",
          409,
        );
      }
      return "ok";
    } catch (error) {
      if (error instanceof PersonalConnectorError) throw error;
      return "checking";
    }
  }

  private async attempt(clientRequestId: string) {
    return this.runtime.requireHost().get("authority").getOutboundAttempt(this.runtime.orgId(), clientRequestId);
  }
}

function displayLabel(id: string, label: string): string {
  const text = label.trim();
  return !text || text === id ? "未命名会话" : text;
}

function hasDeliveryEvidence(prior: {
  event_id?: string | null;
  receipt?: unknown;
  channel_message_ids?: unknown;
}): boolean {
  return prior.event_id != null || prior.receipt != null || prior.channel_message_ids != null;
}

function required(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 256) {
    throw new PersonalConnectorError("invalid_message", name + " is invalid", 400);
  }
  return value.trim();
}

function bodyText(content: Array<{ role?: string; text?: string }> | undefined): string | null {
  const part = content?.find((item) => item.role === "body" && typeof item.text === "string");
  return part?.text?.trim() ?? null;
}
