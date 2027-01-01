import { RoleCode } from "@clario/shared-contracts";
import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";

import { createInstitutionController } from "../../../modules/institution/institution.controller.js";
import type { InstitutionService } from "../../../modules/institution/institution.service.js";
import type { InstitutionUserService } from "../../../modules/institution/institution-user.service.js";

const INSTITUTION_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";

function controllerWith(listUsers: ReturnType<typeof vi.fn>) {
  return createInstitutionController({
    institutionService: {} as InstitutionService,
    institutionUserService: { listUsers } as unknown as InstitutionUserService,
  });
}

function fakeRequest(activeRole: RoleCode): Request {
  return {
    ip: "203.0.113.9",
    validatedQuery: { limit: 25 },
    tenantContext: {
      institutionId: INSTITUTION_ID,
      isPlatformAdmin: false,
      activeRole,
      coordinatorAppointmentId: null,
    },
    authContext: {
      userId: USER_ID,
      activeRole,
      institutionId: INSTITUTION_ID,
    },
  } as unknown as Request;
}

function fakeResponse() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  return res as unknown as Response & typeof res;
}

describe("institution controller IA gate (F-13)", () => {
  it("denies a non-IA active role before the user service runs", async () => {
    const listUsers = vi.fn(async () => ({ items: [] }));
    const controller = controllerWith(listUsers);
    await expect(
      controller.listUsers(
        fakeRequest(RoleCode.PROJECT_SUPERVISOR),
        fakeResponse(),
        vi.fn(),
      ),
    ).rejects.toMatchObject({ code: "OUT_OF_ASSIGNMENT_SCOPE" });
    expect(listUsers).not.toHaveBeenCalled();
  });

  it("denies a request with no PEP context", async () => {
    const listUsers = vi.fn(async () => ({ items: [] }));
    const controller = controllerWith(listUsers);
    await expect(
      controller.listUsers(
        { validatedQuery: { limit: 25 } } as unknown as Request,
        fakeResponse(),
        vi.fn(),
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED_SESSION" });
    expect(listUsers).not.toHaveBeenCalled();
  });

  it("passes the session tenant and actor through for an IA", async () => {
    const listUsers = vi.fn(async () => ({
      items: [],
      next_cursor: null,
      has_more: false,
      limit: 25,
    }));
    const controller = controllerWith(listUsers);
    const res = fakeResponse();
    await controller.listUsers(
      fakeRequest(RoleCode.INSTITUTIONAL_ADMIN),
      res,
      vi.fn(),
    );
    expect(res.statusCode).toBe(200);
    expect(listUsers).toHaveBeenCalledWith(
      expect.objectContaining({
        institutionId: INSTITUTION_ID,
        actor: expect.objectContaining({
          userId: USER_ID,
          activeRole: RoleCode.INSTITUTIONAL_ADMIN,
        }),
        query: { limit: 25 },
      }),
    );
  });
});
