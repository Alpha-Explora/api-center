import { randomBytes } from "node:crypto";
import { PubSub } from "@google-cloud/pubsub";
import { paymentEventTopicName } from "@payments/features/pubsub-provisioning/payment-pubsub-provisioning.service";

export const TEST_EVENT_TYPE = "webhook.test";

export interface TestEventTarget {
  destinationId: string;
  environment: "test" | "live";
  organizationId: string;
  projectId: string;
  applicationId: string;
}

export interface TestEventMessage {
  event: Record<string, unknown> & { eventId: string; eventType: string; occurredAt: string };
  attributes: Record<string, string>;
}

export function buildTestEvent(target: TestEventTarget, now = new Date(), eventId = `evt_${randomBytes(12).toString("hex")}`): TestEventMessage {
  const event = {
    eventId,
    contractVersion: "2.0",
    eventType: TEST_EVENT_TYPE,
    environment: target.environment,
    organizationId: target.organizationId,
    projectId: target.projectId,
    applicationId: target.applicationId,
    referenceId: "webhook-test",
    aggregateType: "webhook_destination",
    aggregateId: target.destinationId,
    aggregateVersion: 1,
    occurredAt: now.toISOString(),
    data: {
      test: true,
      destinationId: target.destinationId,
      message: "A test event sent from the APICenter console. It is not a payment; acknowledge it and take no action.",
    },
  };
  return {
    event,
    attributes: {
      eventId,
      eventType: TEST_EVENT_TYPE,
      contractVersion: "2.0",
      environment: target.environment,
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      aggregateVersion: "1",
      organizationId: target.organizationId,
      projectId: target.projectId,
      applicationId: target.applicationId,
      consumerServiceId: target.applicationId,
      referenceId: event.referenceId,
      test: "true",
    },
  };
}

export interface TestEventPublisher {
  publish(environment: "test" | "live", message: TestEventMessage): Promise<string>;
}

export const WEBHOOK_TEST_EVENT_PUBLISHER = Symbol("WEBHOOK_TEST_EVENT_PUBLISHER");

export function createPubSubTestEventPublisher(projectId: string, client: Pick<PubSub, "topic"> = new PubSub({ projectId })): TestEventPublisher {
  return {
    publish: (environment, message) =>
      client.topic(paymentEventTopicName(environment)).publishMessage({ json: message.event, attributes: message.attributes }),
  };
}
