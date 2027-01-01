import { RoleCode } from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import { serializeInstitutionUser } from "../../../modules/institution/institution-user.serializer.js";

const NOW = new Date("2027-01-01T05:00:00.000Z");

describe("institution user serialiser (F-13 wire shape)", () => {
  it("emits directory metadata without credential material", () => {
    const wire = serializeInstitutionUser(
      {
        id: "22222222-2222-4222-8222-222222222222",
        institution_id: "11111111-1111-4111-8111-111111111111",
        full_name: "Adaeze Okafor",
        email: "adaeze.okafor@example.edu",
        institutional_id_number: "UNILAG/STU/2027/001",
        primary_department_id: "33333333-3333-4333-8333-333333333333",
        account_status: "INVITED",
        is_under_18: true,
        guardian_name: "Ngozi Okafor",
        guardian_email: "ngozi@example.com",
        guardian_consent_status: "PENDING_VERIFICATION",
        mfa_required: false,
        mfa_enrolled: false,
        last_login_at: null,
        invitation_expires_at: NOW,
        created_at: NOW,
        updated_at: NOW,
      },
      {
        roles: [RoleCode.STUDENT],
        primaryDepartmentName: "Computer Science",
      },
    );
    expect(wire).toMatchObject({
      account_status: "INVITED",
      roles: [RoleCode.STUDENT],
      primary_department_name: "Computer Science",
      guardian_consent_status: "PENDING_VERIFICATION",
      mfa_status: "PENDING",
      invitation_expires_at_utc: "2027-01-01T05:00:00.000Z",
      last_login_at_utc: null,
    });
    expect(Object.keys(wire)).not.toContain("password_hash");
    expect(Object.keys(wire)).not.toContain("invitation_token_hash");
    expect(Object.keys(wire)).not.toContain("mfa_secret_encrypted");
  });

  it("reports ENROLLED MFA status once enrolled", () => {
    const wire = serializeInstitutionUser(
      {
        id: "22222222-2222-4222-8222-222222222222",
        institution_id: "11111111-1111-4111-8111-111111111111",
        full_name: "ICT Admin",
        email: "ict@example.edu",
        institutional_id_number: "UNILAG/STAFF/001",
        primary_department_id: null,
        account_status: "ACTIVE",
        is_under_18: false,
        guardian_name: null,
        guardian_email: null,
        guardian_consent_status: "NOT_REQUIRED_ADULT",
        mfa_required: true,
        mfa_enrolled: true,
        last_login_at: NOW,
        invitation_expires_at: null,
        created_at: NOW,
        updated_at: NOW,
      },
      { roles: [RoleCode.INSTITUTIONAL_ADMIN], primaryDepartmentName: null },
    );
    expect(wire.mfa_status).toBe("ENROLLED");
    expect(wire.primary_department_id).toBeNull();
  });
});
