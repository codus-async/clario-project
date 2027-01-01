import { RoleCode } from "@clario/shared-contracts";
import type { Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";

import { createInstitutionController } from "../../../modules/institution/institution.controller.js";
import type { InstitutionService } from "../../../modules/institution/institution.service.js";
import type { InstitutionUserService } from "../../../modules/institution/institution-user.service.js";

const INSTITUTION_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";

function controllerWith(
  listUsers: ReturnType<typeof vi.fn>,
  bulkImportUsers: ReturnType<typeof vi.fn> = vi.fn(),
  updateUserRoles: ReturnType<typeof vi.fn> = vi.fn(),
) {
  return createInstitutionController({
    institutionService: {} as InstitutionService,
    institutionUserService: {
      listUsers,
      bulkImportUsers,
      updateUserRoles,
    } as unknown as InstitutionUserService,
  });
}

function bulkImportRequest(activeRole: RoleCode, dryRun: boolean): Request {
  const req = fakeRequest(activeRole) as unknown as Record<string, unknown>;
  req["validatedQuery"] = { dry_run: dryRun };
  req["file"] = {
    originalname: "users.csv",
    mimetype: "text/csv",
    size: 12,
    buffer: Buffer.from("a,b\n1,2\n"),
  };
  return req as unknown as Request;
}

const INVALID_REPORT = {
  dry_run: false,
  valid: false,
  total_rows: 1,
  valid_rows: 0,
  error_rows: 1,
  errors: [
    { row: 2, field: "email", code: "INVALID_FORMAT", message: "bad" },
  ],
  capacity: { counted_users: 1, limit: 5000, requested_users: 1 },
  import_id: null,
  created_count: 0,
  created_user_ids: [],
};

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


describe("institution controller bulk import (F-13)", () => {
  it("denies a non-IA active role before the import service runs", async () => {
    const bulkImportUsers = vi.fn(async () => INVALID_REPORT);
    const controller = controllerWith(vi.fn(), bulkImportUsers);
    await expect(
      controller.bulkImportUsers(
        bulkImportRequest(RoleCode.PROJECT_SUPERVISOR, true),
        fakeResponse(),
        vi.fn(),
      ),
    ).rejects.toMatchObject({ code: "OUT_OF_ASSIGNMENT_SCOPE" });
    expect(bulkImportUsers).not.toHaveBeenCalled();
  });

  it("returns 200 with the preview report for a dry run", async () => {
    const bulkImportUsers = vi.fn(async () => ({
      ...INVALID_REPORT,
      dry_run: true,
    }));
    const controller = controllerWith(vi.fn(), bulkImportUsers);
    const res = fakeResponse();
    await controller.bulkImportUsers(
      bulkImportRequest(RoleCode.INSTITUTIONAL_ADMIN, true),
      res,
      vi.fn(),
    );
    expect(res.statusCode).toBe(200);
    expect(bulkImportUsers).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: true, institutionId: INSTITUTION_ID }),
    );
  });

  it("rejects an invalid import as RFC 9457 with the import_report extension", async () => {
    const bulkImportUsers = vi.fn(async () => INVALID_REPORT);
    const controller = controllerWith(vi.fn(), bulkImportUsers);
    await expect(
      controller.bulkImportUsers(
        bulkImportRequest(RoleCode.INSTITUTIONAL_ADMIN, false),
        fakeResponse(),
        vi.fn(),
      ),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      status: 400,
      extensions: { import_report: INVALID_REPORT },
    });
  });

  it("returns 201 for a successful import", async () => {
    const bulkImportUsers = vi.fn(async () => ({
      ...INVALID_REPORT,
      valid: true,
      valid_rows: 1,
      error_rows: 0,
      errors: [],
      import_id: "33333333-3333-4333-8333-333333333333",
      created_count: 1,
      created_user_ids: ["44444444-4444-4444-8444-444444444444"],
    }));
    const controller = controllerWith(vi.fn(), bulkImportUsers);
    const res = fakeResponse();
    await controller.bulkImportUsers(
      bulkImportRequest(RoleCode.INSTITUTIONAL_ADMIN, false),
      res,
      vi.fn(),
    );
    expect(res.statusCode).toBe(201);
  });
});

describe("institution controller replace roles (F-14)", () => {
  function rolesRequest(activeRole: RoleCode): Request {
    const req = fakeRequest(activeRole) as unknown as Record<string, unknown>;
    req["validatedParams"] = { user_id: USER_ID };
    req["validatedBody"] = {
      roles: [RoleCode.PROJECT_SUPERVISOR, RoleCode.PROJECT_EXAMINER],
    };
    return req as unknown as Request;
  }

  it("denies a non-IA active role before the role service runs", async () => {
    const updateUserRoles = vi.fn(async () => ({}));
    const controller = controllerWith(vi.fn(), vi.fn(), updateUserRoles);
    await expect(
      controller.updateUserRoles(
        rolesRequest(RoleCode.PROJECT_SUPERVISOR),
        fakeResponse(),
        vi.fn(),
      ),
    ).rejects.toMatchObject({ code: "OUT_OF_ASSIGNMENT_SCOPE" });
    expect(updateUserRoles).not.toHaveBeenCalled();
  });

  it("passes session tenant, actor, target and role set through for an IA", async () => {
    const updateUserRoles = vi.fn(async () => ({
      id: USER_ID,
      roles: [RoleCode.PROJECT_SUPERVISOR, RoleCode.PROJECT_EXAMINER],
    }));
    const controller = controllerWith(vi.fn(), vi.fn(), updateUserRoles);
    const res = fakeResponse();
    await controller.updateUserRoles(
      rolesRequest(RoleCode.INSTITUTIONAL_ADMIN),
      res,
      vi.fn(),
    );
    expect(res.statusCode).toBe(200);
    expect(updateUserRoles).toHaveBeenCalledWith(
      expect.objectContaining({
        institutionId: INSTITUTION_ID,
        userId: USER_ID,
        actor: expect.objectContaining({
          userId: USER_ID,
          activeRole: RoleCode.INSTITUTIONAL_ADMIN,
        }),
        body: {
          roles: [RoleCode.PROJECT_SUPERVISOR, RoleCode.PROJECT_EXAMINER],
        },
      }),
    );
  });
});
