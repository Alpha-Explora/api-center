import { Inject, Injectable } from "@nestjs/common";
import { PrismaService } from "@database/prisma.service";
import type { Prisma } from "@prisma/client";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "@shared/errors";
import {
  ApprovalCheckInput,
  ApprovalRequest,
  ApprovalRequestStatus,
  CreateApprovalRequestInput,
} from "./approval-request.types";

interface ApprovalRequestDelegate {
  create(args: { data: Record<string, unknown> }): Promise<ApprovalRequest>;
  findMany(args: {
    where: Record<string, unknown>;
    orderBy: { createdAt: "desc" } | { updatedAt: "desc" };
    take: number;
  }): Promise<ApprovalRequest[]>;
  findUnique(args: { where: { id: string } }): Promise<ApprovalRequest | null>;
  updateMany(args: {
    where: { id: string; status: ApprovalRequestStatus };
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
}

interface ApprovalPrisma {
  approvalRequest: ApprovalRequestDelegate;
}

/**
 * How long an approval stays usable. An approval vouches for the state its approver saw; after a
 * week the project, its readiness and the approver's own role may all have changed.
 */
export const APPROVAL_VALIDITY_MS = 7 * 24 * 60 * 60 * 1000;

@Injectable()
export class ApprovalRequestService {
  private readonly approvalPrisma: ApprovalPrisma;

  constructor(
    @Inject(PrismaService) prisma: Pick<PrismaService, "approvalRequest">,
  ) {
    this.approvalPrisma = prisma as unknown as ApprovalPrisma;
  }

  /** `transaction`: create it in the caller's transaction, so it commits with whatever else that writes. */
  async createRequest(
    input: CreateApprovalRequestInput,
    transaction?: Prisma.TransactionClient,
  ): Promise<ApprovalRequest> {
    if (transaction) return new ApprovalRequestService(transaction).createRequest(input);
    this.validateCreate(input);
    return this.approvalPrisma.approvalRequest.create({
      data: {
        ...input,
        targetId: input.targetId ?? null,
        status: "pending",
      },
    });
  }

  async listRequests(status?: string): Promise<ApprovalRequest[]> {
    return this.approvalPrisma.approvalRequest.findMany({
      where: {
        ...(status ? { status } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
  }

  /** The latest requests for one action on one target, newest first. */
  async listForTarget(actionType: ApprovalRequest["actionType"], targetId: string): Promise<ApprovalRequest[]> {
    return this.approvalPrisma.approvalRequest.findMany({
      where: { actionType, targetId },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
  }

  /** One request, only when it is for this action and target; otherwise undefined. */
  async findForTarget(
    approvalRequestId: string,
    actionType: ApprovalRequest["actionType"],
    targetId: string,
  ): Promise<ApprovalRequest | undefined> {
    const request = await this.approvalPrisma.approvalRequest.findUnique({ where: { id: approvalRequestId } });
    return request && request.actionType === actionType && request.targetId === targetId ? request : undefined;
  }

  /** Whether an approved request can no longer be used. */
  static isExpired(request: Pick<ApprovalRequest, "status" | "approvedAt">, now = Date.now()): boolean {
    return request.status === "approved" && request.approvedAt != null && now - new Date(request.approvedAt).getTime() > APPROVAL_VALIDITY_MS;
  }

  /** Pending requests for one action, newest first, optionally only for these targets. */
  async listPending(actionType: ApprovalRequest["actionType"], targetIds?: string[]): Promise<ApprovalRequest[]> {
    if (targetIds && targetIds.length === 0) return [];
    return this.approvalPrisma.approvalRequest.findMany({
      where: { actionType, status: "pending", ...(targetIds ? { targetId: { in: targetIds } } : {}) },
      orderBy: { createdAt: "desc" },
      take: 500,
    });
  }

  /** Requests for one action decided since `since` (approved, rejected, applied or cancelled), newest first. */
  async listDecided(actionType: ApprovalRequest["actionType"], since: Date, targetIds?: string[]): Promise<ApprovalRequest[]> {
    if (targetIds && targetIds.length === 0) return [];
    return this.approvalPrisma.approvalRequest.findMany({
      where: {
        actionType,
        status: { in: ["approved", "rejected", "applied", "cancelled"] },
        updatedAt: { gte: since },
        ...(targetIds ? { targetId: { in: targetIds } } : {}),
      },
      orderBy: { updatedAt: "desc" },
      take: 200,
    });
  }

  async findApprovedAction(input: {
    actionType: ApprovalRequest["actionType"];
    targetId: string;
    targetEnvironment: string;
  }): Promise<ApprovalRequest | null> {
    const rows = await this.approvalPrisma.approvalRequest.findMany({
      where: { ...input, status: { in: ["approved", "applied"] } },
      orderBy: { createdAt: "desc" },
      take: 1,
    });
    return rows[0] ?? null;
  }

  async approveRequest(
    approvalRequestId: string,
    approvedBy: string,
    transaction?: Prisma.TransactionClient,
  ): Promise<ApprovalRequest> {
    if (transaction) return new ApprovalRequestService(transaction).approveRequest(approvalRequestId, approvedBy);
    const request = await this.getRequired(approvalRequestId);
    this.assertStatus(request, "pending");
    if (request.requestedBy === approvedBy) {
      throw new ForbiddenError(
        "Requesters cannot approve their own approval request",
      );
    }
    return this.transition(approvalRequestId, "pending", {
      status: "approved",
      approvedBy,
      approvedAt: new Date(),
    });
  }

  async rejectRequest(
    approvalRequestId: string,
    rejectedBy: string,
    rejectionReason: string,
    transaction?: Prisma.TransactionClient,
  ): Promise<ApprovalRequest> {
    if (transaction) return new ApprovalRequestService(transaction).rejectRequest(approvalRequestId, rejectedBy, rejectionReason);
    return this.transition(approvalRequestId, "pending", {
      status: "rejected",
      rejectedBy,
      rejectedAt: new Date(),
      rejectionReason,
    });
  }

  async cancelRequest(
    approvalRequestId: string,
    cancelledBy: string,
    options: { isAdmin: boolean },
  ): Promise<ApprovalRequest> {
    const request = await this.getRequired(approvalRequestId);
    if (!options.isAdmin && request.requestedBy !== cancelledBy) {
      throw new ForbiddenError(
        "Only the requester or an admin can cancel an approval request",
      );
    }
    this.assertStatus(request, "pending");
    return this.transition(approvalRequestId, "pending", {
      status: "cancelled",
      cancelledBy,
      cancelledAt: new Date(),
    });
  }

  async assertApprovedForAction(
    input: ApprovalCheckInput,
    transaction?: Prisma.TransactionClient,
  ): Promise<ApprovalRequest | null> {
    if (transaction) {
      const scoped = new ApprovalRequestService(transaction);
      return scoped.assertApprovedForAction(input);
    }
    if (input.targetEnvironment !== "live") return null;
    if (!input.approvalRequestId) {
      throw new ForbiddenError(
        `${input.actionType} in live requires an approved request`,
      );
    }

    const request = await this.getRequired(input.approvalRequestId);
    if (request.status === "applied") {
      throw new ConflictError("Approval request has already been applied");
    }
    if (request.status !== "approved") {
      throw new ForbiddenError("Approval request is not approved");
    }
    if (ApprovalRequestService.isExpired(request)) {
      throw new ConflictError("Approval request was approved more than 7 days ago; request approval again");
    }
    if (request.actionType !== input.actionType) {
      throw new ForbiddenError("Approval request action type does not match");
    }
    if (request.targetEnvironment !== input.targetEnvironment) {
      throw new ForbiddenError("Approval request environment does not match");
    }
    if (
      input.requireTarget &&
      (!input.targetId || request.targetId !== input.targetId)
    ) {
      throw new ForbiddenError("Approval request target does not match");
    }
    if (
      !input.requireTarget &&
      input.targetId &&
      request.targetId &&
      request.targetId !== input.targetId
    ) {
      throw new ForbiddenError("Approval request target does not match");
    }

    return this.transition(input.approvalRequestId, "approved", {
      status: "applied",
      appliedAt: new Date(),
    });
  }

  private assertStatus(
    request: ApprovalRequest,
    expected: ApprovalRequestStatus,
  ): void {
    if (request.status !== expected) {
      throw new ConflictError(
        `Approval request is ${request.status}, not ${expected}`,
      );
    }
  }

  /**
   * Moves a request out of `fromStatus` in one conditional update. If another
   * request already moved it, the update matches nothing and the caller gets a 409.
   */
  private async transition(
    approvalRequestId: string,
    fromStatus: ApprovalRequestStatus,
    data: Record<string, unknown>,
  ): Promise<ApprovalRequest> {
    const result = await this.approvalPrisma.approvalRequest.updateMany({
      where: { id: approvalRequestId, status: fromStatus },
      data,
    });
    if (result.count === 0) {
      const current = await this.getRequired(approvalRequestId);
      throw new ConflictError(
        `Approval request is ${current.status}, not ${fromStatus}`,
      );
    }
    return this.getRequired(approvalRequestId);
  }

  private async getRequired(approvalRequestId: string) {
    const request = await this.approvalPrisma.approvalRequest.findUnique({
      where: { id: approvalRequestId },
    });
    if (!request) {
      throw new NotFoundError(
        `Approval request '${approvalRequestId}' not found`,
      );
    }
    return request;
  }

  private validateCreate(input: CreateApprovalRequestInput): void {
    if (!input.before || !input.after) {
      throw new ValidationError(
        "before and after preview payloads are required",
      );
    }
    if (!input.reason?.trim()) {
      throw new ValidationError("reason is required");
    }
    if (!input.requestedBy?.trim()) {
      throw new ValidationError("requestedBy is required");
    }
    if (!input.targetEnvironment?.trim()) {
      throw new ValidationError("targetEnvironment is required");
    }
  }
}
